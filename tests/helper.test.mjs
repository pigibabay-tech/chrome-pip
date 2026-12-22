// Проверка помощника AutoPiP-Setup.exe на временных профилях Chrome.
// Собирает helper/build.ps1 и запускает готовый exe в CLI-режиме; настоящий
// профиль пользователя и запущенный Chrome не затрагиваются.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const exePath = path.join(root, 'dist', 'AutoPiP-Setup.exe');
const buildScript = path.join(root, 'helper', 'build.ps1');
const isWindows = process.platform === 'win32';
const skip = isWindows ? false : 'помощник собирается только под Windows';

let tempRoot;
let resultCounter = 0;

before(() => {
  if (!isWindows) return;
  execFileSync(
    'powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', buildScript],
    { cwd: root, stdio: 'pipe', windowsHide: true, timeout: 60000 },
  );
  assert.ok(existsSync(exePath), 'после сборки должен появиться dist/AutoPiP-Setup.exe');
});

after(() => {
  if (tempRoot) {
    try {
      rmSync(tempRoot, { recursive: true, force: true });
    } catch (_) {}
  }
});

function newTempDir(prefix) {
  if (!tempRoot) {
    tempRoot = mkdtempSync(path.join(tmpdir(), 'auto-pip-helper-test-'));
  }
  const dir = path.join(tempRoot, `${prefix}-${resultCounter++}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function chromeProfilePath(localAppData, userData, profile) {
  return path.join(localAppData, ...userData.split('/'), profile, 'Preferences');
}

function makePrefs(autoValue, extra = {}) {
  const defaults = { notifications: 2, media_stream: 1 };
  if (autoValue !== 'absent') defaults.auto_picture_in_picture = autoValue;
  return {
    profile: {
      name: extra.name || 'Тестовый профиль',
      default_content_setting_values: defaults,
      content_settings: {
        exceptions: {
          auto_picture_in_picture: {
            'https://www.youtube.com:443,*': { setting: 1 },
          },
        },
      },
    },
    browser: { has_seen_welcome_page: true },
    unicode: 'Привет, мир',
    numbers: [0, 1, 2, 1.5, -7, true, false, null],
    nested: { a: { b: 'строка' }, list: ['раз', 'два'] },
  };
}

function writeProfile(localAppData, userData, profile, prefs) {
  const file = chromeProfilePath(localAppData, userData, profile);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(prefs, null, 2), 'utf8');
  return file;
}

function readProfile(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

function runHelper(localAppData, command, options = {}) {
  const { expectedStatus = 0, extra = [], skipChromeCheck = true } = options;
  const resultDir = newTempDir('result');
  const resultPath = path.join(resultDir, 'result.json');
  const args = [
    '--cli',
    '--command',
    command,
    '--local-appdata',
    localAppData,
    ...(skipChromeCheck ? ['--skip-chrome-check'] : []),
    '--result',
    resultPath,
    ...extra,
  ];
  const run = spawnSync(exePath, args, { windowsHide: true, timeout: 30000 });
  assert.equal(run.error, undefined, `ошибка запуска: ${run.error && run.error.message}`);
  assert.equal(
    run.status,
    expectedStatus,
    `${command}: код выхода ${run.status}, ожидался ${expectedStatus}; ${run.stderr || ''}`,
  );
  assert.ok(existsSync(resultPath), `${command}: результат не записан`);
  return JSON.parse(readFileSync(resultPath, 'utf8'));
}

test('apply/rollback на нескольких профилях: бэкапы, сохранение данных, идемпотентность', { skip }, () => {
  const localAppData = newTempDir('multi');
  const defaultFile = writeProfile(
    localAppData,
    'Google/Chrome/User Data',
    'Default',
    makePrefs('absent', { name: 'Default' }),
  );
  const profile1File = writeProfile(
    localAppData,
    'Google/Chrome/User Data',
    'Profile 1',
    makePrefs(2, { name: 'Profile 1' }),
  );
  const profile2File = writeProfile(
    localAppData,
    'Google/Chrome/User Data',
    'Profile 2',
    makePrefs(1, { name: 'Profile 2' }),
  );
  const betaFile = writeProfile(
    localAppData,
    'Google/Chrome Beta/User Data',
    'Default',
    makePrefs('absent', { name: 'Beta' }),
  );

  const originalDefaultText = readFileSync(defaultFile, 'utf8');
  const originalDefault = readProfile(defaultFile);
  const originalP1 = readProfile(profile1File);
  const originalP2 = readProfile(profile2File);
  const originalBeta = readProfile(betaFile);

  const status0 = runHelper(localAppData, 'status');
  assert.equal(status0.ok, true);
  assert.equal(status0.chromeRunning, false);
  assert.equal(status0.rollbackAvailable, false);
  assert.equal(status0.profiles.length, 4);
  assert.deepEqual(
    status0.profiles.map((p) => p.label),
    ['Chrome — Default', 'Chrome — Profile 1', 'Chrome — Profile 2', 'Chrome Beta — Default'],
  );
  assert.equal(status0.profiles.find((p) => p.label === 'Chrome — Profile 2').enabled, true);

  const applied = runHelper(localAppData, 'apply');
  assert.equal(applied.ok, true);
  assert.equal(applied.errorCode, 0);
  assert.equal(applied.changed, 3, 'Profile 2 уже был включён и не должен меняться');
  assert.equal(applied.backups.length, 3);
  for (const backup of applied.backups) {
    assert.ok(existsSync(backup), `бэкап не найден: ${backup}`);
    assert.ok(statSync(backup).size > 0, 'пустой бэкап');
  }
  const defaultBackup = applied.backups.find((b) => readFileSync(b, 'utf8') === originalDefaultText);
  assert.ok(defaultBackup, 'бэкап Default содержит исходный Preferences');

  const afterDefault = readProfile(defaultFile);
  const afterP1 = readProfile(profile1File);
  const afterP2 = readProfile(profile2File);
  const afterBeta = readProfile(betaFile);
  assert.equal(afterDefault.profile.default_content_setting_values.auto_picture_in_picture, 1);
  assert.equal(afterP1.profile.default_content_setting_values.auto_picture_in_picture, 1);
  assert.equal(afterP2.profile.default_content_setting_values.auto_picture_in_picture, 1);
  assert.equal(afterBeta.profile.default_content_setting_values.auto_picture_in_picture, 1);

  // Остальные данные профиля не потеряны, включая юникод, вложенность и исключения.
  for (const [after, before] of [
    [afterDefault, originalDefault],
    [afterP1, originalP1],
    [afterP2, originalP2],
    [afterBeta, originalBeta],
  ]) {
    const normalized = JSON.parse(JSON.stringify(after));
    normalized.profile.default_content_setting_values.auto_picture_in_picture = 1;
    const expected = JSON.parse(JSON.stringify(before));
    expected.profile.default_content_setting_values.auto_picture_in_picture = 1;
    assert.deepEqual(normalized, expected);
  }

  const statePath = path.join(localAppData, 'AutoPiP-Setup', 'state.json');
  assert.ok(existsSync(statePath), 'state.json сохранён');
  const state = JSON.parse(readFileSync(statePath, 'utf8'));
  const tracked = Object.values(state.profiles);
  assert.equal(tracked.length, 3, 'Profile 2 не должен попасть в откат');
  const absentEntry = tracked.find((e) => e.name === 'Default' && e.channel === 'Chrome');
  assert.equal(absentEntry.hadKey, false);
  assert.equal(absentEntry.previousValue, null);
  const previous2 = tracked.find((e) => e.name === 'Profile 1');
  assert.equal(previous2.hadKey, true);
  assert.equal(previous2.previousValue, 2);

  const status1 = runHelper(localAppData, 'status');
  assert.equal(status1.ok, true);
  assert.equal(status1.rollbackAvailable, true);
  assert.ok(status1.profiles.every((p) => p.enabled === true));

  const stateBefore = readFileSync(statePath, 'utf8');
  const appliedAgain = runHelper(localAppData, 'apply');
  assert.equal(appliedAgain.ok, true);
  assert.equal(appliedAgain.changed, 0);
  assert.equal(appliedAgain.backups.length, 0);
  assert.match(appliedAgain.message, /Уже включено/);
  assert.equal(readFileSync(statePath, 'utf8'), stateBefore, 'повторное применение не меняет откат');

  const rolledBack = runHelper(localAppData, 'rollback');
  assert.equal(rolledBack.ok, true);
  assert.equal(rolledBack.errorCode, 0);
  assert.equal(rolledBack.changed, 3);
  assert.equal(rolledBack.rollbackAvailable, false);
  assert.equal(readProfile(defaultFile).profile.default_content_setting_values.auto_picture_in_picture, undefined);
  assert.equal(readProfile(profile1File).profile.default_content_setting_values.auto_picture_in_picture, 2);
  assert.equal(readProfile(profile2File).profile.default_content_setting_values.auto_picture_in_picture, 1);
  assert.equal(readProfile(betaFile).profile.default_content_setting_values.auto_picture_in_picture, undefined);
  assert.deepEqual(readProfile(defaultFile), originalDefault, 'откат вернул Default как было');
  assert.deepEqual(readProfile(profile1File), originalP1, 'откат вернул Profile 1 как было');
  assert.deepEqual(readProfile(profile2File), originalP2, 'Profile 2 не тронут');
  assert.deepEqual(readProfile(betaFile), originalBeta, 'откат вернул Beta как было');

  const status2 = runHelper(localAppData, 'status');
  assert.equal(status2.rollbackAvailable, false);
  assert.deepEqual(
    status2.profiles.filter((p) => p.enabled).map((p) => p.label),
    ['Chrome — Profile 2'],
    'после отката включён только профиль, где разрешение уже стояло до помощника',
  );

  const rolledBackAgain = runHelper(localAppData, 'rollback', { expectedStatus: 5 });
  assert.equal(rolledBackAgain.ok, false);
  assert.equal(rolledBackAgain.errorCode, 5);
  assert.match(rolledBackAgain.message, /Откатывать нечего/);
});

test('сортировка профилей: Default, Profile 2, Profile 10; каталоги без Preferences игнорируются', { skip }, () => {
  const localAppData = newTempDir('sort');
  writeProfile(localAppData, 'Google/Chrome/User Data', 'Default', makePrefs('absent', { name: 'Default' }));
  writeProfile(localAppData, 'Google/Chrome/User Data', 'Profile 10', makePrefs('absent', { name: 'Profile 10' }));
  writeProfile(localAppData, 'Google/Chrome/User Data', 'Profile 2', makePrefs('absent', { name: 'Profile 2' }));
  mkdirSync(path.join(localAppData, 'Google/Chrome/User Data', 'Profile 3'), { recursive: true });
  mkdirSync(path.join(localAppData, 'Google/Chrome/User Data', 'Guest Profile'), { recursive: true });

  const status = runHelper(localAppData, 'status');
  assert.equal(status.ok, true);
  assert.deepEqual(status.profiles.map((p) => p.name), ['Default', 'Profile 2', 'Profile 10']);
});

test('откат при удалённом Preferences одного профиля: остальные восстановлены, состояние очищено', { skip }, () => {
  const localAppData = newTempDir('missing-prefs');
  const defaultFile = writeProfile(
    localAppData,
    'Google/Chrome/User Data',
    'Default',
    makePrefs('absent', { name: 'Default' }),
  );
  const originalDefault = readProfile(defaultFile);
  const removedFile = writeProfile(
    localAppData,
    'Google/Chrome/User Data',
    'Profile 1',
    makePrefs(2, { name: 'Profile 1' }),
  );
  const statePath = path.join(localAppData, 'AutoPiP-Setup', 'state.json');

  assert.equal(runHelper(localAppData, 'apply').ok, true);
  rmSync(removedFile);

  const rolledBack = runHelper(localAppData, 'rollback');
  assert.equal(rolledBack.ok, true);
  assert.equal(rolledBack.changed, 1);
  assert.equal(rolledBack.rollbackAvailable, false);
  assert.deepEqual(readProfile(defaultFile), originalDefault);
  const state = JSON.parse(readFileSync(statePath, 'utf8'));
  assert.deepEqual(Object.keys(state.profiles), [], 'запись удалённого профиля убрана из состояния');

  const again = runHelper(localAppData, 'rollback', { expectedStatus: 5 });
  assert.equal(again.errorCode, 5);
});

test('запущенный Chrome блокирует apply и rollback, ничего не меняя', { skip }, () => {
  const localAppData = newTempDir('running');
  const prefsFile = writeProfile(
    localAppData,
    'Google/Chrome/User Data',
    'Default',
    makePrefs('absent'),
  );
  const beforeText = readFileSync(prefsFile, 'utf8');
  const statePath = path.join(localAppData, 'AutoPiP-Setup', 'state.json');

  const blocked = runHelper(localAppData, 'apply', {
    expectedStatus: 3,
    extra: ['--force-chrome-running'],
  });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.errorCode, 3);
  assert.equal(blocked.chromeRunning, true);
  assert.match(blocked.message, /закрыт|закройте|Chrome/i);
  assert.equal(readFileSync(prefsFile, 'utf8'), beforeText);
  assert.equal(existsSync(statePath), false);

  const applied = runHelper(localAppData, 'apply');
  assert.equal(applied.ok, true);
  assert.equal(readProfile(prefsFile).profile.default_content_setting_values.auto_picture_in_picture, 1);

  const blockedRollback = runHelper(localAppData, 'rollback', {
    expectedStatus: 3,
    extra: ['--force-chrome-running'],
  });
  assert.equal(blockedRollback.errorCode, 3);
  assert.equal(
    readProfile(prefsFile).profile.default_content_setting_values.auto_picture_in_picture,
    1,
    'при запущенном Chrome откат не должен выполняться',
  );

  const rolledBack = runHelper(localAppData, 'rollback');
  assert.equal(rolledBack.ok, true);
  assert.equal(readProfile(prefsFile).profile.default_content_setting_values.auto_picture_in_picture, undefined);
});

test('хук --chrome-running-file: статус «запущен», пока файл существует', { skip }, () => {
  const localAppData = newTempDir('flag');
  const prefsFile = writeProfile(
    localAppData,
    'Google/Chrome/User Data',
    'Default',
    makePrefs('absent'),
  );
  const beforeText = readFileSync(prefsFile, 'utf8');
  const flag = path.join(newTempDir('flag-file'), 'chrome-running');
  writeFileSync(flag, '', 'utf8');
  const flagArgs = ['--chrome-running-file', flag];

  const statusRun = runHelper(localAppData, 'status', {
    skipChromeCheck: false,
    extra: flagArgs,
  });
  assert.equal(statusRun.ok, true);
  assert.equal(statusRun.chromeRunning, true);

  const blocked = runHelper(localAppData, 'apply', {
    expectedStatus: 3,
    skipChromeCheck: false,
    extra: flagArgs,
  });
  assert.equal(blocked.errorCode, 3);
  assert.equal(blocked.chromeRunning, true);
  assert.equal(readFileSync(prefsFile, 'utf8'), beforeText);

  rmSync(flag);
  const statusClosed = runHelper(localAppData, 'status', {
    skipChromeCheck: false,
    extra: flagArgs,
  });
  assert.equal(statusClosed.chromeRunning, false);

  const applied = runHelper(localAppData, 'apply', {
    skipChromeCheck: false,
    extra: flagArgs,
  });
  assert.equal(applied.ok, true);
  assert.equal(applied.changed, 1);
  assert.equal(readProfile(prefsFile).profile.default_content_setting_values.auto_picture_in_picture, 1);

  writeFileSync(flag, '', 'utf8');
  const blockedRollback = runHelper(localAppData, 'rollback', {
    expectedStatus: 3,
    skipChromeCheck: false,
    extra: flagArgs,
  });
  assert.equal(blockedRollback.errorCode, 3);
  assert.equal(readProfile(prefsFile).profile.default_content_setting_values.auto_picture_in_picture, 1);

  rmSync(flag);
  const rolledBack = runHelper(localAppData, 'rollback', {
    skipChromeCheck: false,
    extra: flagArgs,
  });
  assert.equal(rolledBack.ok, true);
  assert.equal(readProfile(prefsFile).profile.default_content_setting_values.auto_picture_in_picture, undefined);
});

test('битый Preferences или неверная структура: ни один профиль не меняется', { skip }, () => {
  const localAppData = newTempDir('invalid');
  const defaultFile = writeProfile(
    localAppData,
    'Google/Chrome/User Data',
    'Default',
    makePrefs('absent'),
  );
  const brokenFile = chromeProfilePath(localAppData, 'Google/Chrome/User Data', 'Profile 1');
  mkdirSync(path.dirname(brokenFile), { recursive: true });
  writeFileSync(brokenFile, '{ это не JSON', 'utf8');
  const brokenText = readFileSync(brokenFile, 'utf8');
  const defaultText = readFileSync(defaultFile, 'utf8');
  const statePath = path.join(localAppData, 'AutoPiP-Setup', 'state.json');
  const backupDir = path.join(localAppData, 'AutoPiP-Setup', 'backups');

  const result = runHelper(localAppData, 'apply', { expectedStatus: 1 });
  assert.equal(result.ok, false);
  assert.match(result.message, /ничего не изменено/);
  assert.equal(readFileSync(defaultFile, 'utf8'), defaultText);
  assert.equal(readFileSync(brokenFile, 'utf8'), brokenText);
  assert.equal(existsSync(statePath), false, 'состояние не сохранено при ошибке чтения');
  assert.equal(existsSync(backupDir), false, 'бэкапы не создавались');

  const badStructureFile = writeProfile(
    localAppData,
    'Google/Chrome/User Data',
    'Profile 1',
    { profile: 'не объект' },
  );
  const result2 = runHelper(localAppData, 'apply', { expectedStatus: 1 });
  assert.equal(result2.ok, false);
  assert.match(result2.message, /ничего не изменено/);
  assert.equal(readFileSync(defaultFile, 'utf8'), defaultText, 'Default не тронут из-за Profile 1');
  assert.equal(readFileSync(badStructureFile, 'utf8'), JSON.stringify({ profile: 'не объект' }, null, 2));
  assert.equal(existsSync(statePath), false);
});

test('нет профилей Chrome и повреждённый state.json', { skip }, () => {
  const localAppData = newTempDir('empty');
  const noProfiles = runHelper(localAppData, 'apply', { expectedStatus: 4 });
  assert.equal(noProfiles.ok, false);
  assert.equal(noProfiles.errorCode, 4);
  assert.match(noProfiles.message, /Профиль Chrome не найден/);
  assert.equal(existsSync(path.join(localAppData, 'AutoPiP-Setup')), false);

  const status = runHelper(localAppData, 'status', { expectedStatus: 1 });
  assert.equal(status.ok, false);
  assert.equal(status.profiles.length, 0);

  const withProfile = newTempDir('bad-state');
  const prefsFile = writeProfile(
    withProfile,
    'Google/Chrome/User Data',
    'Default',
    makePrefs('absent'),
  );
  const beforeText = readFileSync(prefsFile, 'utf8');
  mkdirSync(path.join(withProfile, 'AutoPiP-Setup'), { recursive: true });
  writeFileSync(path.join(withProfile, 'AutoPiP-Setup', 'state.json'), '{битый', 'utf8');
  const result = runHelper(withProfile, 'apply', { expectedStatus: 1 });
  assert.equal(result.ok, false);
  assert.match(result.message, /состояни/i);
  assert.equal(readFileSync(prefsFile, 'utf8'), beforeText);
});

test('status валидирует структуру Preferences и повреждённый state.json', { skip }, () => {
  const localAppData = newTempDir('status-errors');
  const goodFile = writeProfile(
    localAppData,
    'Google/Chrome/User Data',
    'Default',
    makePrefs('absent', { name: 'Default' }),
  );
  const badFile = writeProfile(
    localAppData,
    'Google/Chrome/User Data',
    'Profile 1',
    { profile: 'не объект' },
  );
  const statusBadStructure = runHelper(localAppData, 'status', { expectedStatus: 1 });
  assert.equal(statusBadStructure.ok, false);
  assert.equal(statusBadStructure.errorCode, 1);
  assert.equal(statusBadStructure.profiles.length, 2);
  const badRow = statusBadStructure.profiles.find((p) => p.name === 'Profile 1');
  const goodRow = statusBadStructure.profiles.find((p) => p.name === 'Default');
  assert.ok(badRow && badRow.error.length > 0, 'ошибка структуры должна попасть в профиль');
  assert.equal(goodRow && goodRow.error, '');
  assert.ok(statusBadStructure.errors.length >= 1);

  for (const stateText of [
    '{битый',
    JSON.stringify({ version: 1, profiles: [] }),
    JSON.stringify({ version: 1, profiles: 'нет' }),
    JSON.stringify([1, 2]),
  ]) {
    const local = newTempDir('status-state');
    const prefsFile = writeProfile(local, 'Google/Chrome/User Data', 'Default', makePrefs('absent'));
    const before = readFileSync(prefsFile, 'utf8');
    mkdirSync(path.join(local, 'AutoPiP-Setup'), { recursive: true });
    writeFileSync(path.join(local, 'AutoPiP-Setup', 'state.json'), stateText, 'utf8');
    const status = runHelper(local, 'status', { expectedStatus: 1 });
    assert.equal(status.ok, false, stateText);
    assert.equal(status.errorCode, 1, stateText);
    assert.ok(status.errors.length >= 1, stateText);
    assert.equal(status.rollbackAvailable, false, stateText);
    const applied = runHelper(local, 'apply', { expectedStatus: 1 });
    assert.equal(applied.errorCode, 1, stateText);
    assert.equal(readFileSync(prefsFile, 'utf8'), before, stateText);
  }
  assert.ok(existsSync(goodFile) && existsSync(badFile));
});

test('rollback при удалении всех Preferences отслеживаемых профилей проходит успешно', { skip }, () => {
  const localAppData = newTempDir('all-missing');
  const file1 = writeProfile(localAppData, 'Google/Chrome/User Data', 'Default', makePrefs('absent'));
  const file2 = writeProfile(localAppData, 'Google/Chrome/User Data', 'Profile 1', makePrefs(2));
  const statePath = path.join(localAppData, 'AutoPiP-Setup', 'state.json');
  assert.equal(runHelper(localAppData, 'apply').ok, true);
  const backupsBefore = readdirSync(path.join(localAppData, 'AutoPiP-Setup', 'backups')).length;
  rmSync(file1);
  rmSync(file2);

  const rolledBack = runHelper(localAppData, 'rollback');
  assert.equal(rolledBack.ok, true);
  assert.equal(rolledBack.errorCode, 0);
  assert.equal(rolledBack.changed, 0);
  assert.equal(rolledBack.backups.length, 0);
  assert.equal(rolledBack.rollbackAvailable, false);
  assert.deepEqual(rolledBack.errors, []);
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(statePath, 'utf8')).profiles), []);
  assert.equal(readdirSync(path.join(localAppData, 'AutoPiP-Setup', 'backups')).length, backupsBefore);

  const again = runHelper(localAppData, 'rollback', { expectedStatus: 5 });
  assert.equal(again.errorCode, 5);
});

test('rollback минимального Preferences убирает созданные пустые контейнеры', { skip }, () => {
  for (const initial of [
    {},
    { profile: { name: 'X' } },
    { profile: { name: 'X', default_content_setting_values: {} }, other: 1 },
  ]) {
    const localAppData = newTempDir('minimal');
    const file = writeProfile(localAppData, 'Google/Chrome/User Data', 'Default', initial);
    const applied = runHelper(localAppData, 'apply');
    assert.equal(applied.ok, true, JSON.stringify(initial));
    assert.equal(applied.changed, 1);
    assert.equal(readProfile(file).profile.default_content_setting_values.auto_picture_in_picture, 1);

    const rolledBack = runHelper(localAppData, 'rollback');
    assert.equal(rolledBack.ok, true, JSON.stringify(initial));
    assert.equal(rolledBack.changed, 1);
    assert.deepEqual(readProfile(file), initial, `после отката структура должна совпасть: ${JSON.stringify(initial)}`);
  }
});

test('приоритет тестовых хуков Chrome и JSON в stdout без --result', { skip }, () => {
  const localAppData = newTempDir('hooks-stdout');
  writeProfile(localAppData, 'Google/Chrome/User Data', 'Default', makePrefs('absent', { name: 'Проверка' }));
  const flag = path.join(newTempDir('hook-flag'), 'chrome-running');
  writeFileSync(flag, '', 'utf8');

  const statusSkip = runHelper(localAppData, 'status', { extra: ['--chrome-running-file', flag] });
  assert.equal(statusSkip.chromeRunning, false, '--skip-chrome-check сильнее файла');
  const statusFlag = runHelper(localAppData, 'status', {
    skipChromeCheck: false,
    extra: ['--chrome-running-file', flag],
  });
  assert.equal(statusFlag.chromeRunning, true);
  const statusForce = runHelper(localAppData, 'status', {
    extra: ['--force-chrome-running', '--chrome-running-file', flag],
  });
  assert.equal(statusForce.chromeRunning, true, '--force-chrome-running сильнее skip');

  const run = spawnSync(
    exePath,
    ['--cli', '--command', 'status', '--local-appdata', localAppData, '--skip-chrome-check'],
    { encoding: 'utf8', windowsHide: true, timeout: 30000 },
  );
  assert.equal(run.status, 0, run.stderr);
  const stdoutJson = JSON.parse(run.stdout);
  assert.equal(stdoutJson.ok, true);
  assert.equal(stdoutJson.profiles.length, 1);
  const runUnknown = spawnSync(
    exePath,
    ['--cli', '--command', 'неизвестная', '--local-appdata', localAppData, '--skip-chrome-check'],
    { encoding: 'utf8', windowsHide: true, timeout: 30000 },
  );
  assert.equal(runUnknown.status, 2);
  const unknownJson = JSON.parse(runUnknown.stdout);
  assert.match(unknownJson.message, /Неизвестная команда/, 'stdout должен быть в UTF-8');
});

test('ошибка создания бэкапа не переписывает Preferences', { skip }, () => {
  const localAppData = newTempDir('backup-fail');
  const file = writeProfile(localAppData, 'Google/Chrome/User Data', 'Default', makePrefs('absent'));
  const before = readFileSync(file, 'utf8');
  mkdirSync(path.join(localAppData, 'AutoPiP-Setup'), { recursive: true });
  writeFileSync(path.join(localAppData, 'AutoPiP-Setup', 'backups'), 'занято файлом', 'utf8');

  const result = runHelper(localAppData, 'apply', { expectedStatus: 1 });
  assert.equal(result.ok, false);
  assert.equal(result.errorCode, 1);
  assert.ok(result.errors.length >= 1);
  assert.equal(readFileSync(file, 'utf8'), before);
});

test('фоновый Chrome без окон: статус «в фоне», apply закрывает его и применяет', { skip }, async () => {
  const localAppData = newTempDir('bg-chrome');
  const prefsFile = writeProfile(
    localAppData,
    'Google/Chrome/User Data',
    'Default',
    makePrefs('absent', { name: 'Background' }),
  );
  const dummyDir = newTempDir('bg-dummy');
  const dummyExe = path.join(dummyDir, 'chrome.exe');
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  copyFileSync(path.join(systemRoot, 'System32', 'ping.exe'), dummyExe);
  const child = spawn(dummyExe, ['-n', '60', '127.0.0.1'], { windowsHide: true, stdio: 'ignore' });
  try {
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(child.exitCode, null, 'тестовый фоновый chrome.exe должен работать');
    const extra = ['--background-test-pid', String(child.pid)];

    const status = runHelper(localAppData, 'status', { skipChromeCheck: false, extra });
    assert.equal(status.ok, true);
    assert.equal(status.chromeRunning, false);
    assert.equal(status.chromeBackground, true);

    const applied = runHelper(localAppData, 'apply', { skipChromeCheck: false, extra });
    assert.equal(applied.ok, true);
    assert.equal(applied.errorCode, 0);
    assert.equal(applied.changed, 1);
    assert.equal(applied.chromeBackground, false);
    assert.equal(readProfile(prefsFile).profile.default_content_setting_values.auto_picture_in_picture, 1);

    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.notEqual(child.exitCode, null, 'фоновый процесс должен быть закрыт помощником');
    const after = runHelper(localAppData, 'status', { skipChromeCheck: false, extra });
    assert.equal(after.chromeRunning, false);
    assert.equal(after.chromeBackground, false);
  } finally {
    if (child.exitCode === null) child.kill();
  }
});

test('неизвестная CLI-команда завершается кодом 2 и пишет JSON', { skip }, () => {
  const localAppData = newTempDir('unknown');
  const result = runHelper(localAppData, 'unknown', { expectedStatus: 2 });
  assert.equal(result.ok, false);
  assert.equal(result.errorCode, 2);
  assert.match(result.message, /Неизвестная команда/);
});
