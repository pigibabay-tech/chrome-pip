import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import vm from 'node:vm';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (name) => readFileSync(path.join(root, name), 'utf8');
const manifest = JSON.parse(read('manifest.json'));

test('manifest: MV3, Chrome 136+, базовые поля', () => {
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.minimum_chrome_version, '136');
  assert.match(manifest.name, /\S/);
  assert.equal(manifest.version, '0.2.0');
  assert.match(manifest.description, /\S/);
  assert.deepEqual(manifest.permissions, ['storage']);
  assert.ok(!manifest.host_permissions, 'лишнее host_permissions не нужно: хватает content_scripts');
  assert.equal(manifest.background.service_worker, 'background.js');
});

test('manifest: content scripts в двух мирах на document_start', () => {
  const scripts = manifest.content_scripts;
  assert.equal(scripts.length, 2);
  const bridge = scripts.find((s) => s.js.includes('bridge.js'));
  const pip = scripts.find((s) => s.js.includes('pip.js'));
  assert.ok(bridge, 'bridge.js');
  assert.ok(pip, 'pip.js');
  assert.notEqual(bridge.world, 'MAIN');
  assert.equal(pip.world, 'MAIN');
  for (const s of scripts) {
    assert.equal(s.run_at, 'document_start');
    assert.ok(s.matches.includes('<all_urls>'));
    assert.equal(s.all_frames, false);
  }
});

test('все файлы из manifest существуют', () => {
  const files = new Set([
    manifest.background.service_worker,
    manifest.action.default_popup,
    manifest.options_ui.page,
    ...Object.values(manifest.icons),
    ...Object.values(manifest.action.default_icon),
    ...manifest.content_scripts.flatMap((s) => s.js),
  ]);
  for (const file of files) {
    assert.ok(existsSync(path.join(root, file)), `нет файла: ${file}`);
    assert.ok(statSync(path.join(root, file)).size > 0, `пустой файл: ${file}`);
  }
});

test('иконки — PNG нужных размеров', () => {
  for (const size of [16, 48, 128]) {
    const file = manifest.icons[String(size)];
    const buf = readFileSync(path.join(root, file));
    assert.deepEqual(bufferSignature(buf), [0x89, 0x50, 0x4e, 0x47], `${file}: PNG`);
    assert.equal(buf.readUInt32BE(16), size, `${file}: ширина`);
    assert.equal(buf.readUInt32BE(20), size, `${file}: высота`);
  }
});

function bufferSignature(buf) {
  return [...buf.subarray(0, 4)];
}

test('синтаксис всех JS-файлов', () => {
  const files = [
    'background.js',
    'bridge.js',
    'pip.js',
    'settings.js',
    ...manifest.content_scripts.flatMap((s) => s.js),
  ];
  for (const file of new Set(files)) {
    execFileSync(process.execPath, ['--check', path.join(root, file)], { stdio: 'pipe' });
  }
});

test('мост и страница используют одинаковые метки сообщений', () => {
  const pip = read('pip.js');
  const bridge = read('bridge.js');
  for (const marker of ['auto-pip-page', 'auto-pip-ext']) {
    assert.ok(pip.includes(marker), `pip.js: ${marker}`);
    assert.ok(bridge.includes(marker), `bridge.js: ${marker}`);
  }
  for (const type of ['tab-active', 'focus-tab', 'save-size']) {
    assert.ok(pip.includes(type), `pip.js: ${type}`);
    assert.ok(bridge.includes(type), `bridge.js: ${type}`);
  }
  for (const type of ['ready', 'init', 'settings', 'pip-size', 'tab-active?', 'tab-active']) {
    assert.ok(pip.includes(type), `pip.js: ${type}`);
    assert.ok(bridge.includes(type), `bridge.js: ${type}`);
  }
});

test('настройки синхронизируются между popup и options через storage.onChanged', () => {
  assert.match(read('settings.js'), /chrome\.storage\.onChanged\.addListener/);
  assert.match(read('settings.js'), /chrome\.storage\.local\.set/);
});

test('настройки: одинаковые id в popup и options', () => {
  for (const file of ['popup.html', 'options.html']) {
    const html = read(file);
    for (const id of ['enabled', 'hoverButton', 'modeCustom', 'modeNative']) {
      assert.ok(html.includes(`id="${id}"`), `${file}: id="${id}"`);
    }
    assert.ok(html.includes('settings.js'), `${file}: settings.js`);
  }
  const js = read('settings.js');
  for (const id of ['enabled', 'hoverButton', 'modeCustom', 'modeNative']) {
    assert.ok(js.includes(`'${id}'`), `settings.js: ${id}`);
  }
  for (const mode of ['custom', 'native']) {
    assert.ok(js.includes(`mode: '${mode}'`), `settings.js: ${mode}`);
  }
});

test('pip.js: ключевые точки авто-PiP на месте', () => {
  const pip = read('pip.js');
  assert.ok(pip.includes("MediaSession.prototype.setActionHandler"));
  assert.ok(pip.includes("'enterpictureinpicture'"));
  assert.ok(pip.includes('documentPictureInPicture.requestWindow'));
  assert.ok(pip.includes('requestPictureInPicture'));
  assert.ok(pip.includes('stopImmediatePropagation'));
  assert.ok(pip.includes('visibilitychange'));
});

test('страница не может открыть PiP или менять размер через мост', () => {
  const pip = read('pip.js');
  const bridge = read('bridge.js');
  assert.ok(!pip.includes('openManual'), 'openManual убран из __autoPip');
  assert.ok(!pip.includes('openAuto'), 'openAuto убран из __autoPip');
  assert.ok(pip.includes('siteEnterHandler'), 'сайтовый обработчик сохраняется');
  assert.ok(pip.includes('callSiteHandler'), 'есть fallback на обработчик сайта');
  assert.ok(pip.includes("data-auto-pip"), 'наше окно PiP помечается data-auto-pip');
  assert.ok(bridge.includes('hasOpenPipWindow'), 'мост проверяет открытое окно PiP');
  assert.ok(bridge.includes('hasAttribute(\'data-auto-pip\')'), 'мост проверяет метку нашего окна');
  assert.ok(pip.includes("callSiteHandler({ action: 'enterpictureinpicture' }, true)"), 'при auto-no-handler вызывается обработчик сайта');
});

test('в коде расширения нет внешних сетевых запросов', () => {
  for (const file of ['pip.js', 'bridge.js', 'background.js', 'settings.js']) {
    const src = read(file);
    assert.doesNotMatch(src, /\bfetch\s*\(/, `${file}: fetch`);
    assert.doesNotMatch(src, /XMLHttpRequest|WebSocket|sendBeacon/, `${file}: сеть`);
    assert.doesNotMatch(src, /https?:\/\//, `${file}: внешний URL`);
  }
  for (const file of ['popup.html', 'options.html']) {
    const html = read(file);
    assert.doesNotMatch(html, /<script[^>]+src=["']https?:/i, `${file}: внешний script`);
    assert.doesNotMatch(html, /(?:href|src)=["']https?:/i, `${file}: внешний ресурс`);
  }
  const css = read('ui.css');
  assert.doesNotMatch(css, /url\s*\(\s*["']?https?:/i, 'ui.css: внешний url()');
  assert.doesNotMatch(css, /@import/i, 'ui.css: @import');
});

test('страница настроек объясняет помощника, а установка открывает её', () => {
  const options = read('options.html');
  for (const text of ['AutoPiP-Setup.exe', 'Применить', 'Откатить', 'helper']) {
    assert.ok(options.includes(text), `options.html: ${text}`);
  }
  const popup = read('popup.html');
  assert.match(popup, /помощник/i);
  const background = read('background.js');
  assert.match(background, /chrome\.runtime\.onInstalled\.addListener/);
  assert.match(background, /openOptionsPage/);
});

test('background.js: onInstalled открывает настройки только при установке', () => {
  const onMessage = [];
  const onInstalled = [];
  let openCalls = 0;
  const chrome = {
    runtime: {
      onMessage: { addListener: (fn) => onMessage.push(fn) },
      onInstalled: { addListener: (fn) => onInstalled.push(fn) },
      openOptionsPage: () => {
        openCalls += 1;
        return Promise.resolve();
      },
    },
    windows: { update: () => Promise.resolve() },
    tabs: {
      get: () => Promise.resolve({ active: true }),
      update: () => Promise.resolve(),
    },
  };
  vm.runInNewContext(read('background.js'), { chrome, Promise, setTimeout, String, console });
  assert.equal(onMessage.length, 1);
  assert.equal(onInstalled.length, 1);
  for (const reason of ['update', 'chrome_update', 'shared_module_update', undefined]) {
    onInstalled[0]({ reason });
  }
  assert.equal(openCalls, 0, 'не install — страницу настроек не открываем');
  onInstalled[0]({ reason: 'install' });
  assert.equal(openCalls, 1, 'при установке открывается страница настроек');
});

test('settings.js: значения по умолчанию, сохранение и синхронизация', async () => {
  const loadSettings = async (initialStore) => {
    const controls = {};
    for (const id of ['enabled', 'hoverButton', 'modeCustom', 'modeNative', 'openOptions']) {
      const listeners = {};
      controls[id] = {
        id,
        checked: false,
        listeners,
        addEventListener: (type, fn) => {
          listeners[type] = listeners[type] || [];
          listeners[type].push(fn);
        },
      };
    }
    const store = { ...initialStore };
    const onChanged = [];
    let openOptionsCalls = 0;
    let getCalls = 0;
    const chrome = {
      storage: {
        local: {
          get: (defaults) => {
            getCalls += 1;
            return Promise.resolve({ ...defaults, ...store });
          },
          set: (patch) => {
            Object.assign(store, patch);
            return Promise.resolve();
          },
        },
        onChanged: { addListener: (fn) => onChanged.push(fn) },
      },
      runtime: {
        openOptionsPage: () => {
          openOptionsCalls += 1;
        },
      },
    };
    const document = { getElementById: (id) => controls[id] || null };
    vm.runInNewContext(read('settings.js'), { chrome, document, Promise, console });
    await new Promise((resolve) => setImmediate(resolve));
    return {
      controls,
      store,
      onChanged,
      openOptionsCount: () => openOptionsCalls,
      getCount: () => getCalls,
    };
  };

  const defaultsRun = await loadSettings({});
  assert.equal(defaultsRun.controls.enabled.checked, true);
  assert.equal(defaultsRun.controls.hoverButton.checked, true);
  assert.equal(defaultsRun.controls.modeCustom.checked, true);
  assert.equal(defaultsRun.controls.modeNative.checked, false);

  const storedRun = await loadSettings({ enabled: false, hoverButton: false, mode: 'native' });
  assert.equal(storedRun.controls.enabled.checked, false);
  assert.equal(storedRun.controls.hoverButton.checked, false);
  assert.equal(storedRun.controls.modeNative.checked, true);
  assert.equal(storedRun.controls.modeCustom.checked, false);

  storedRun.controls.enabled.listeners.change[0]({ target: { checked: true } });
  storedRun.controls.hoverButton.listeners.change[0]({ target: { checked: true } });
  storedRun.controls.modeNative.listeners.change[0]({ target: { checked: true } });
  assert.equal(storedRun.store.mode, 'native');
  storedRun.controls.modeCustom.listeners.change[0]({ target: { checked: true } });
  assert.deepEqual(storedRun.store, { enabled: true, hoverButton: true, mode: 'custom' });

  const getsBefore = storedRun.getCount();
  storedRun.onChanged[0]({ enabled: { newValue: false } }, 'sync');
  await Promise.resolve();
  assert.equal(storedRun.getCount(), getsBefore, 'sync не должен перерисовывать');
  storedRun.controls.enabled.checked = false;
  storedRun.onChanged[0]({ enabled: { newValue: true } }, 'local');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(storedRun.getCount(), getsBefore + 1);
  assert.equal(storedRun.controls.enabled.checked, true);

  storedRun.controls.openOptions.listeners.click[0]();
  assert.equal(storedRun.openOptionsCount(), 1);
});

test('background.js: tab-active, focus-tab и ретраи', async () => {
  const onMessage = [];
  const onInstalled = [];
  const calls = { windows: [], tabsUpdate: [], timers: [], tabsGet: [] };
  let tabGetImpl = () => Promise.resolve({ active: true });
  let windowUpdateImpl = () => Promise.resolve();
  const chrome = {
    runtime: {
      onMessage: { addListener: (fn) => onMessage.push(fn) },
      onInstalled: { addListener: (fn) => onInstalled.push(fn) },
      openOptionsPage: () => Promise.resolve(),
    },
    windows: {
      update: (id, options) => {
        calls.windows.push([id, options]);
        return windowUpdateImpl();
      },
    },
    tabs: {
      get: (id) => {
        calls.tabsGet.push(id);
        return tabGetImpl();
      },
      update: (id, options) => {
        calls.tabsUpdate.push([id, options]);
        return Promise.resolve();
      },
    },
  };
  const context = vm.createContext({
    chrome,
    Promise,
    String,
    console,
    setTimeout: (fn, ms) => calls.timers.push({ fn, ms }),
  });
  vm.runInContext(read('background.js'), context);
  assert.equal(onMessage.length, 1);
  assert.equal(onInstalled.length, 1);
  const handler = onMessage[0];

  let response;
  assert.equal(handler({ type: 'tab-active' }, { tab: { id: 5 } }, (r) => { response = r; }), true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(response.active, true);
  assert.deepEqual(calls.tabsGet, [5]);

  tabGetImpl = () => Promise.resolve({ active: false });
  response = undefined;
  handler({ type: 'tab-active' }, { tab: { id: 6 } }, (r) => { response = r; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(response.active, false);

  tabGetImpl = () => Promise.reject(new Error('нет вкладки'));
  response = undefined;
  handler({ type: 'tab-active' }, { tab: { id: 7 } }, (r) => { response = r; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(response.active, true);

  let attempts = 0;
  windowUpdateImpl = () => {
    attempts += 1;
    if (attempts === 1) return Promise.reject(new Error('Tabs cannot be edited right now'));
    return Promise.resolve();
  };
  handler({ type: 'focus-tab' }, { tab: { id: 5, windowId: 7 } }, () => {});
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(attempts, 1);
  assert.equal(calls.timers.length, 1);
  assert.equal(calls.timers[0].ms, 120);
  calls.timers[0].fn();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(attempts, 2);
  assert.equal(calls.tabsUpdate.length, 1);
  assert.equal(calls.tabsUpdate[0][0], 5);
  assert.equal(calls.tabsUpdate[0][1].active, true);
});

test('исходники помощника на месте, без сети и без прав администратора', () => {
  for (const file of [
    'helper/Core.cs',
    'helper/MainForm.cs',
    'helper/Program.cs',
    'helper/app.manifest',
    'helper/app.ico',
    'helper/build.ps1',
  ]) {
    assert.ok(existsSync(path.join(root, file)), `нет файла: ${file}`);
    assert.ok(statSync(path.join(root, file)).size > 0, `пустой файл: ${file}`);
  }
  for (const file of ['helper/Core.cs', 'helper/MainForm.cs', 'helper/Program.cs']) {
    const src = read(file);
    assert.doesNotMatch(src, /HttpClient|WebClient|WebRequest|HttpWebRequest|Socket|TcpClient/i, `${file}: сеть`);
  }
  const manifest = read('helper/app.manifest');
  assert.match(manifest, /requestedExecutionLevel level="asInvoker"/);
  assert.doesNotMatch(manifest, /requireAdministrator/i);
  const build = read('helper/build.ps1');
  assert.match(build, /\/target:winexe/);
  assert.match(build, /AutoPiP-Setup\.exe/);
});

test('README и служебные файлы на месте', () => {
  for (const file of ['README.md', 'DEVELOPMENT.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md']) {
    assert.ok(existsSync(path.join(root, file)), file);
  }
  const readme = read('README.md');
  assert.match(readme, /Chrome 136/);
  assert.match(readme, /Разрешить/);
  assert.match(readme, /AutoPiP-Setup\.exe/);
  assert.doesNotMatch(readme, /https?:\/\/(?:vk|youtube)\.com\/(?:watch|video)/i, 'личные ссылки');
});
