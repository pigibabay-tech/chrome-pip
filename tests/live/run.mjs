// Живая проверка расширения в Chrome for Testing (или Chromium), где можно
// запускать unpacked-расширение из командной строки.
// Запуск:
//   CHROME_PATH=... VIDEO_FILE=... node tests/live/run.mjs
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, existsSync, mkdirSync, writeFileSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from './server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..', '..');
const chromePath = process.env.CHROME_PATH;
const videoPath = process.env.VIDEO_FILE;
if (!chromePath || !existsSync(chromePath)) {
  console.error('CHROME_PATH не задан или не найден');
  process.exit(2);
}
if (!videoPath || !existsSync(videoPath)) {
  console.error('VIDEO_FILE не задан или не найден');
  process.exit(2);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function connect(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let seq = 0;
    const pending = new Map();
    const events = new Map();
    const api = {
      send(method, params = {}) {
        return new Promise((res, rej) => {
          const id = ++seq;
          pending.set(id, { res, rej });
          ws.send(JSON.stringify({ id, method, params }));
        });
      },
      on(method, fn) {
        if (!events.has(method)) events.set(method, []);
        events.get(method).push(fn);
      },
      close() {
        ws.close();
      },
    };
    ws.onopen = () => resolve(api);
    ws.onerror = (e) => reject(new Error('WS error: ' + (e.message || 'unknown')));
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && pending.has(msg.id)) {
        const { res, rej } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) rej(new Error(`${msg.error.message} (${JSON.stringify(msg.error.data || '')})`));
        else res(msg.result);
      } else if (msg.method && events.has(msg.method)) {
        events.get(msg.method).forEach((fn) => fn(msg.params));
      }
    };
  });
}

async function evalIn(cdp, expression, awaitPromise = true, userGesture = false) {
  const r = await cdp.send('Runtime.evaluate', {
    expression,
    awaitPromise,
    returnByValue: true,
    userGesture,
  });
  if (r.exceptionDetails) throw new Error('JS error: ' + JSON.stringify(r.exceptionDetails));
  return r.result.value;
}

async function waitFor(fn, timeoutMs, label) {
  const start = Date.now();
  let last;
  while (Date.now() - start < timeoutMs) {
    try {
      last = await fn();
      if (last) return last;
    } catch (e) {
      last = String(e);
    }
    await sleep(150);
  }
  throw new Error(`Timeout: ${label}; last=${JSON.stringify(last)}`);
}

const userDataDir = mkdtempSync(path.join(tmpdir(), 'opencode-pip-e2e-'));
const EXPECTED_CHECKS = 48;
const LONG_VIDEO_SECONDS = 14;
// Chrome разрешает авто-PiP только для https:// (или file://), поэтому сервер
// поднимаем по HTTPS, если заданы HTTPS_KEY и HTTPS_CERT (PEM-файлы).
const tls =
  process.env.HTTPS_KEY && process.env.HTTPS_CERT && existsSync(process.env.HTTPS_KEY) && existsSync(process.env.HTTPS_CERT)
    ? { key: readFileSync(process.env.HTTPS_KEY), cert: readFileSync(process.env.HTTPS_CERT) }
    : null;
const results = [];
const check = (name, ok, extra = '') => {
  results.push({ name, ok, extra });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? ' — ' + extra : ''}`);
};

// Разрешаем авто-PiP в тестовом профиле (в обычной жизни это делает
// пользователь в настройках сайта или Chrome спрашивает сам).
mkdirSync(path.join(userDataDir, 'Default'), { recursive: true });
writeFileSync(
  path.join(userDataDir, 'Default', 'Preferences'),
  JSON.stringify({
    profile: {
      default_content_setting_values: { auto_picture_in_picture: 1 },
    },
  }),
);

let chrome;
let server = null;
let longServer = null;
let url = '';
try {
  const started = await startServer(videoPath, 0, tls);
  server = started.server;
  url = started.url;
  chrome = spawn(
    chromePath,
    [
      // По умолчанию headless: тесты не открывают окна и не мешают работе за ПК.
      ...(process.env.HEADLESS === '0' ? [] : ['--headless=new']),
      `--user-data-dir=${userDataDir}`,
      '--remote-debugging-port=0',
      '--no-first-run',
      '--no-default-browser-check',
      '--ignore-certificate-errors',
      // --mute-audio глушит и внутренний признак «звук играет», поэтому для
      // тихих тестов используется видео с инфразвуком (30 Гц); этот флаг —
      // только для отладки, когда звук не важен.
      ...(process.env.MUTE_AUDIO === '1' ? ['--mute-audio'] : []),
      // Временный Chrome для теста: в %TEMP% песочница Windows иногда не может
      // прочитать сам chrome.exe; на проверяемую функциональность это не влияет.
      '--no-sandbox',
      // Окно автоматического Chrome может быть перекрыто другими окнами —
      // отключаем оконную окклюзию, иначе вкладка считается hidden ещё до теста.
      '--disable-features=CalculateNativeWinOcclusion',
      `--disable-extensions-except=${projectRoot}`,
      `--load-extension=${projectRoot}`,
      '--window-size=1200,800',
      '--autoplay-policy=document-user-activation-required',
      url,
    ],
    { stdio: 'ignore' },
  );

  const portFile = path.join(userDataDir, 'DevToolsActivePort');
  const debugPort = await waitFor(() => {
    if (!existsSync(portFile)) return null;
    const port = Number(readFileSync(portFile, 'utf8').split(/\r?\n/)[0]);
    return Number.isFinite(port) && port > 0 ? port : null;
  }, 30000, 'DevToolsActivePort');
  const version = await waitFor(async () => {
    const r = await fetch(`http://127.0.0.1:${debugPort}/json/version`);
    return r.ok ? r.json() : null;
  }, 30000, 'CDP version');

  const browser = await connect(version.webSocketDebuggerUrl);
  const targetsList = async () => {
    const r = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
    return r.json();
  };

  // Открывает новую вкладку и ждёт, пока на ней выполнится waitExpr.
  const openTab = async (tabUrl, waitExpr) => {
    const { targetId } = await browser.send('Target.createTarget', { url: tabUrl });
    const target = await waitFor(async () => (await targetsList()).find((t) => t.id === targetId), 10000, 'tab target');
    const cdp = await connect(target.webSocketDebuggerUrl);
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');
    try {
      await waitFor(() => evalIn(cdp, waitExpr), 15000, 'tab ready: ' + tabUrl);
    } catch (error) {
      cdp.close();
      throw error;
    }
    return { targetId, cdp };
  };

  // Длинное видео (14 с, тон 30 Гц) для точных проверок ±10 с и клампов.
  // Можно задать LONG_VIDEO_FILE; иначе один раз генерируется MediaRecorder'ом
  // в headless Chrome и кэшируется во временной папке ОС.
  const ensureLongVideo = async () => {
    const envFile = process.env.LONG_VIDEO_FILE;
    if (envFile && existsSync(envFile)) return envFile;
    const cacheDir = path.join(tmpdir(), 'chrome-pip-live-media');
    const cacheMp4 = path.join(cacheDir, 'long-14s.mp4');
    const cacheWebm = path.join(cacheDir, 'long-14s.webm');
    for (const file of [cacheMp4, cacheWebm]) {
      if (existsSync(file) && statSync(file).size > 15000) {
        console.log('длинное видео из кэша:', file);
        return file;
      }
    }
    mkdirSync(cacheDir, { recursive: true });
    const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank' });
    const target = await waitFor(async () => (await targetsList()).find((t) => t.id === targetId), 10000, 'video generator target');
    const gen = await connect(target.webSocketDebuggerUrl);
    try {
      console.log(`генерация длинного видео (${LONG_VIDEO_SECONDS} с) во временной папке...`);
      const res = await evalIn(
        gen,
        `(async () => {
          const SECONDS = ${LONG_VIDEO_SECONDS};
          const canvas = document.createElement('canvas');
          canvas.width = 320; canvas.height = 180;
          const ctx = canvas.getContext('2d');
          const stream = canvas.captureStream(25);
          const ac = new AudioContext({ sampleRate: 48000 });
          await ac.resume();
          const osc = ac.createOscillator();
          osc.frequency.value = 30;
          const gain = ac.createGain();
          gain.gain.value = 0.15;
          const dest = ac.createMediaStreamDestination();
          osc.connect(gain); gain.connect(dest); osc.start();
          dest.stream.getAudioTracks().forEach((t) => stream.addTrack(t));
          const mime = MediaRecorder.isTypeSupported('video/mp4')
            ? 'video/mp4'
            : MediaRecorder.isTypeSupported('video/webm;codecs=vp8,opus') ? 'video/webm;codecs=vp8,opus' : 'video/webm';
          const rec = new MediaRecorder(stream, { mimeType: mime });
          const chunks = [];
          rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
          const stopped = new Promise((r) => { rec.onstop = r; });
          rec.start(250);
          const t0 = performance.now();
          let frame = 0;
          const iv = setInterval(() => {
            const elapsed = (performance.now() - t0) / 1000;
            ctx.fillStyle = (frame % 20) < 10 ? '#123456' : '#654321';
            ctx.fillRect(0, 0, 320, 180);
            ctx.fillStyle = '#fff';
            ctx.font = 'bold 48px sans-serif';
            ctx.fillText(elapsed.toFixed(1), 20, 110);
            ctx.fillRect(20, 150, Math.min(280, (elapsed / SECONDS) * 280), 12);
            frame += 1;
          }, 40);
          await new Promise((r) => setTimeout(r, SECONDS * 1000));
          rec.stop();
          await stopped;
          clearInterval(iv);
          osc.stop();
          await ac.close();
          const blob = new Blob(chunks, { type: mime });
          const buf = new Uint8Array(await blob.arrayBuffer());
          let bin = '';
          for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
          return { b64: btoa(bin), mime };
        })()`,
        true,
        true,
      );
      const outFile = /mp4/.test(res.mime) ? cacheMp4 : cacheWebm;
      writeFileSync(outFile, Buffer.from(res.b64, 'base64'));
      console.log('длинное видео сгенерировано:', outFile);
      return outFile;
    } finally {
      await browser.send('Target.closeTarget', { targetId }).catch(() => {});
      gen.close();
    }
  };

  const findExtensionWorker = async () => {
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const list = await targetsList();
      for (const t of list.filter((x) => x.type === 'service_worker' && x.url.startsWith('chrome-extension://'))) {
        let c;
        try {
          c = await connect(t.webSocketDebuggerUrl);
          const r = await c.send('Runtime.evaluate', {
            expression: 'chrome.runtime.getManifest().name',
            returnByValue: true,
          });
          if (r.result && /PiP/i.test(String(r.result.value))) return c;
        } catch (_) {
          /* не наш worker */
        }
        if (c) c.close();
      }
      await sleep(300);
    }
    return null;
  };

  // ждём появления вкладки с тестовой страницей
  let pageTarget;
  await waitFor(async () => {
    const list = await targetsList();
    pageTarget = list.find((t) => t.type === 'page' && t.url === url);
    return !!pageTarget;
  }, 15000, 'test page target');

  const page = await connect(pageTarget.webSocketDebuggerUrl);
  await page.send('Runtime.enable');
  await page.send('Log.enable');
  await page.send('Page.enable');

  // Даём расширению установиться и перезагружаем страницу, чтобы content scripts
  // точно выполнились на уже загруженном расширении.
  await sleep(800);
  await page.send('Page.reload');
  await sleep(500);

  // расширение загрузилось и MAIN-world скрипт отработал
  const extReady = await waitFor(() => evalIn(page, 'Boolean(window.__autoPip && window.__autoPip.getState)'), 10000, 'extension loaded');
  check('Расширение загружено, MAIN-world скрипт активен', extReady === true);
  const surface = await evalIn(
    page,
    `({ openManual: typeof window.__autoPip.openManual, openAuto: typeof window.__autoPip.openAuto, getState: typeof window.__autoPip.getState })`,
  );
  check(
    'Страница не может открыть PiP через __autoPip (только чтение состояния)',
    surface.openManual === 'undefined' && surface.openAuto === 'undefined' && surface.getState === 'function',
    JSON.stringify(surface),
  );

  // разрешение сайта на авто-PiP уже заложено в Preferences тестового профиля
  await waitFor(() => evalIn(page, `typeof window.testState === 'function'`), 5000, 'test page ready');
  const initialDom = await evalIn(
    page,
    `({ parentId: document.getElementById('v').parentNode.id, nextId: document.getElementById('v').nextElementSibling && document.getElementById('v').nextElementSibling.id })`,
  );
  // Сайт регистрирует свой обработчик enterpictureinpicture: при включённом
  // расширении он вызываться не должен, при выключенном — должен.
  await evalIn(
    page,
    `(() => { window.siteAuto = 0; navigator.mediaSession.setActionHandler('enterpictureinpicture', () => { window.siteAuto++; }); return true; })()`,
  );
  // Сайт, который ставит паузу из blur/таймера ещё до visibilitychange(hidden).
  await evalIn(
    page,
    `(() => {
      window.__blurPause = () => { setTimeout(() => document.getElementById('v').pause(), 0); };
      window.addEventListener('blur', window.__blurPause);
      return true;
    })()`,
  );
  try {
    const win = await browser.send('Browser.getWindowForTarget', { targetId: pageTarget.id });
    await browser.send('Browser.setWindowBounds', { windowId: win.windowId, bounds: { windowState: 'normal' } });
  } catch (e) {
    console.log('window bounds:', e.message);
  }
  await browser.send('Target.activateTarget', { targetId: pageTarget.id });
  await page.send('Page.bringToFront').catch(() => {});
  await sleep(300);
  console.log('перед play:', JSON.stringify(await evalIn(page, '({vis: document.visibilityState, ready: document.getElementById("v").readyState})')));

  // клик по Play с жестом пользователя (userGesture даёт user activation и запускает звук)
  await evalIn(page, `document.getElementById('play').click()`, false, true);

  let afterPlay;
  try {
    await waitFor(async () => {
      const s = await evalIn(page, 'window.testState()');
      return !s.paused && s.readyState >= 2 ? s : null;
    }, 10000, 'video playing');
    await sleep(1200);
    afterPlay = await evalIn(page, 'window.testState()');
  } catch (e) {
    afterPlay = await evalIn(page, '({...window.testState(), playError: window.playError})');
    console.log('видео не заиграло:', JSON.stringify(afterPlay));
    throw e;
  }
  check('Видео играет, звук декодируется', !afterPlay.paused && afterPlay.audioBytes > 0, `audioBytes=${afterPlay.audioBytes}`);

  // вторая вкладка и переключение на неё
  const second = await browser.send('Target.createTarget', { url: 'about:blank' });
  await evalIn(page, 'window.siteVisibility = []; true');
  await browser.send('Target.activateTarget', { targetId: second.targetId });
  await sleep(500);

  const hiddenState = await evalIn(page, 'window.testState()');
  check('Вкладка с видео стала hidden', hiddenState.visibility === 'hidden', `visibility=${hiddenState.visibility}`);

  let autoState = null;
  try {
    autoState = await waitFor(async () => {
      const s = await evalIn(page, 'window.testState()');
      return s.docPipWindow || s.pipElement ? s : null;
    }, 6000, 'auto PiP opened');
  } catch (e) {
    const s = await evalIn(page, 'window.testState()');
    console.log('авто-PiP не открылся, состояние:', JSON.stringify(s));
    check('Авто-PiP открылся при переходе на другую вкладку', false, JSON.stringify({ pipState: s.pipState, paused: s.paused, audioBytes: s.audioBytes, hidden: s.visibility }));
  }
  if (autoState) {
    check(
      'В режиме «свой плеер» открылся именно Document PiP, а не fallback',
      autoState.docPipWindow === true,
      autoState.docPipWindow ? 'Document PiP' : 'открылся нативный PiP',
    );
    check(
      'Обработчик сайта не вызывается, пока расширение включено',
      autoState.siteAuto === 0,
      `siteAuto=${autoState.siteAuto}`,
    );
    check(
      'visibilitychange(hidden) не доходит до сайта, пока открыт авто-PiP; autoCalls=1',
      !autoState.siteVisibility.includes('hidden') && autoState.pipState && autoState.pipState.debug.autoCalls === 1,
      JSON.stringify({ visibility: autoState.siteVisibility, debug: autoState.pipState && autoState.pipState.debug }),
    );

    if (autoState.docPipWindow) {
      const details = await evalIn(
        page,
        `(() => {
          const w = documentPictureInPicture.window;
          const d = w.document;
          const v = d.querySelector('video');
          const buttons = [...d.querySelectorAll('.yp-bar button')].map(b => b.textContent);
          return {
            sameVideo: !!v && v.id === 'v' && !document.getElementById('v'),
            hasBar: !!d.querySelector('.yp-bar'),
            hasSeek: !!d.querySelector('input[type=range]'),
            buttons,
            playing: !!v && !v.paused,
            title: d.querySelector('.yp-title') && d.querySelector('.yp-title').textContent,
            pipSize: [w.innerWidth, w.innerHeight], pageSize: [innerWidth, innerHeight],
          };
        })()`,
      );
      check('Видео перенесено в своё окно PiP с контролами', details.sameVideo && details.hasBar && details.hasSeek && details.playing, JSON.stringify(details));

      // пауза сайтом из blur/таймера до visibilitychange(hidden) не мешает авто-PiP
      await sleep(350);
      const blurPauseState = await evalIn(
        page,
        `(() => {
          const w = documentPictureInPicture.window;
          const v = w && w.document.querySelector('video');
          return { playing: !!(v && !v.paused), debug: window.__autoPip.getState().debug };
        })()`,
      );
      check(
        'Пауза сайтом из blur/таймера при уходе с вкладки не мешает авто-PiP',
        blurPauseState.playing === true && blurPauseState.debug.pausesIgnored >= 1,
        JSON.stringify(blurPauseState),
      );
      await evalIn(
        page,
        `(() => {
          if (window.__blurPause) {
            window.removeEventListener('blur', window.__blurPause);
            delete window.__blurPause;
          }
          return true;
        })()`,
      );

      // пауза/плей кнопкой в окне PiP
      const paused = await evalIn(
        page,
        `(async () => {
          const w = documentPictureInPicture.window, d = w.document, v = d.querySelector('video');
          const playBtn = [...d.querySelectorAll('.yp-bar button')].find(b => b.textContent === '❚❚' || b.textContent === '▶');
          playBtn.click();
          await new Promise(r => setTimeout(r, 150));
          const p = v.paused;
          playBtn.click();
          await new Promise(r => setTimeout(r, 250));
          return { pausedAfterClick: p, playingAfterSecond: !v.paused };
        })()`,
        true,
        true,
      );
      check('Кнопка плей/пауза в окне PiP работает', paused.pausedAfterClick && paused.playingAfterSecond, JSON.stringify(paused));

      // перемотка
      const seeked = await evalIn(
        page,
        `(async () => {
          const w = documentPictureInPicture.window, d = w.document, v = d.querySelector('video');
          const seek = d.querySelector('input[type=range]');
          const before = v.currentTime;
          seek.value = '500';
          seek.dispatchEvent(new Event('input', { bubbles: true }));
          seek.dispatchEvent(new Event('change', { bubbles: true }));
          await new Promise(r => setTimeout(r, 150));
          return { before, after: v.currentTime, duration: v.duration };
        })()`,
      );
      check('Перемотка в окне PiP работает', Math.abs(seeked.after - seeked.duration / 2) < 1.5, JSON.stringify(seeked));

      // кнопки ±10 с на коротком видео: проверяем клампы у границ (на паузе,
      // чтобы loop не сбросил время в 0); точные ±10 — на длинном видео ниже.
      const skipState = await evalIn(
        page,
        `(async () => {
          const w = documentPictureInPicture.window, d = w.document, v = d.querySelector('video');
          const playBtn = [...d.querySelectorAll('.yp-bar button')].find(b => b.textContent === '❚❚' || b.textContent === '▶');
          if (!v.paused) { playBtn.click(); await new Promise(r => setTimeout(r, 150)); }
          v.currentTime = 2;
          await new Promise(r => setTimeout(r, 80));
          [...d.querySelectorAll('.yp-bar button')].find(b => b.textContent === '+10').click();
          await new Promise(r => setTimeout(r, 100));
          const afterPlus = v.currentTime;
          [...d.querySelectorAll('.yp-bar button')].find(b => b.textContent === '−10').click();
          await new Promise(r => setTimeout(r, 100));
          const afterMinus = v.currentTime;
          playBtn.click();
          await new Promise(r => setTimeout(r, 150));
          return { duration: v.duration, afterPlus, afterMinus, playing: !v.paused };
        })()`,
        true,
        true,
      );
      check(
        'Кнопки +10 / −10 с: клампы у границ (короткое видео), воспроизведение продолжается',
        skipState.afterPlus >= skipState.duration - 0.1 && skipState.afterMinus <= 0.05 && skipState.playing === true,
        JSON.stringify(skipState),
      );

      // клавиатура в окне PiP
      const keyboard = await evalIn(
        page,
        `(async () => {
          const w = documentPictureInPicture.window, d = w.document, v = d.querySelector('video');
          v.currentTime = 0.5;
          w.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', code: 'ArrowRight', bubbles: true }));
          await new Promise(r => setTimeout(r, 80));
          const afterRight = v.currentTime;
          const mutedBefore = v.muted;
          w.dispatchEvent(new KeyboardEvent('keydown', { key: 'm', code: 'KeyM', bubbles: true }));
          await new Promise(r => setTimeout(r, 80));
          const mutedAfter = v.muted;
          v.muted = false;
          return { afterRight, mutedBefore, mutedAfter };
        })()`,
      );
      check(
        'Клавиатура в окне PiP (→ и M) работает',
        keyboard.afterRight > 4.5 && keyboard.mutedBefore !== keyboard.mutedAfter,
        JSON.stringify(keyboard),
      );

      // громкость/скорость
      const media = await evalIn(
        page,
        `(async () => {
          const w = documentPictureInPicture.window, d = w.document, v = d.querySelector('video');
          const mutedBefore = v.muted;
          [...d.querySelectorAll('.yp-bar button')].find(b => /🔊|🔇/.test(b.textContent)).click();
          await new Promise(r => setTimeout(r, 80));
          const mutedAfter = v.muted;
          [...d.querySelectorAll('.yp-bar button')].find(b => /×/.test(b.textContent)).click();
          await new Promise(r => setTimeout(r, 80));
          const rate = v.playbackRate;
          // возвращаем звук и скорость для следующих проверок
          v.muted = false;
          v.volume = 1;
          v.playbackRate = 1;
          return { mutedBefore, mutedAfter, rate };
        })()`,
      );
      check('Звук и скорость в окне PiP работают', media.mutedBefore !== media.mutedAfter && media.rate === 1.25, JSON.stringify(media));

      // пауза, поставленная сайтом при открытом PiP, не останавливает видео
      const sitePause = await evalIn(
        page,
        `(async () => {
          const w = documentPictureInPicture.window, d = w.document, v = d.querySelector('video');
          v.pause();
          await new Promise((r) => setTimeout(r, 250));
          return { paused: v.paused, playing: !v.paused, pausesIgnored: window.__autoPip.getState().debug.pausesIgnored };
        })()`,
        true,
        true,
      );
      check(
        'Пауза сайтом при открытом PiP не останавливает видео',
        sitePause.playing === true && sitePause.pausesIgnored >= 1,
        JSON.stringify(sitePause),
      );

      // возврат на вкладку: окно закрывается, видео возвращается и играет
      await browser.send('Target.activateTarget', { targetId: pageTarget.id });
      await sleep(500);
      const backState = await waitFor(async () => {
        const s = await evalIn(page, 'window.testState()');
        return !s.docPipWindow && s.inDom && !s.paused ? s : null;
      }, 5000, 'PiP closed after returning to tab');
      check('При возврате на вкладку PiP закрылся, видео на странице и играет', !!backState, JSON.stringify({ paused: backState.paused, inDom: backState.inDom }));
      check(
        'Видео вернулось на прежнее место в DOM (между before и after)',
        backState.parentId === initialDom.parentId && backState.nextId === initialDom.nextId,
        JSON.stringify({ parentId: backState.parentId, nextId: backState.nextId, expected: initialDom }),
      );

      // ---- отказ Chrome по звуку (muted): причина должна быть в debug ----
      await evalIn(page, `(() => { const v = document.getElementById('v'); v.muted = true; v.volume = 1; return true; })()`);
      // Chrome помнит «недавно было слышно» около 2 с — ждём, чтобы отказ был именно из-за mute.
      await sleep(2600);
      await evalIn(page, 'window.siteVisibility = []; true');
      await browser.send('Target.activateTarget', { targetId: second.targetId });
      await sleep(1800);
      const mutedRefusal = await evalIn(page, 'window.testState()');
      check(
        'Отказ Chrome (muted): окно не открыто, hidden доходит до сайта, причина в debug',
        !mutedRefusal.docPipWindow &&
          !mutedRefusal.pipElement &&
          mutedRefusal.pipState &&
          mutedRefusal.pipState.debug.lastAction === 'auto-muted' &&
          mutedRefusal.pipState.debug.lastError.length > 0 &&
          mutedRefusal.siteVisibility.includes('hidden'),
        JSON.stringify({ debug: mutedRefusal.pipState && mutedRefusal.pipState.debug, paused: mutedRefusal.paused, vis: mutedRefusal.visibility, siteVisibility: mutedRefusal.siteVisibility }),
      );
      await browser.send('Target.activateTarget', { targetId: pageTarget.id });
      await waitFor(async () => (await evalIn(page, 'document.visibilityState')) === 'visible', 3000, 'page visible after muted refusal');
      await evalIn(page, `(() => { const v = document.getElementById('v'); v.muted = false; v.volume = 1; v.play().catch(() => {}); return true; })()`);
      await sleep(500);

      // ---- нативный PiP, открытый самим пользователем (не расширением), не закрываем ----
      await waitFor(async () => (await evalIn(page, 'document.visibilityState')) === 'visible', 3000, 'page visible before user PiP');
      await evalIn(page, `(() => { const v = document.getElementById('v'); v.muted = false; v.volume = 1; return true; })()`);
      const userPipReq = await evalIn(
        page,
        `document.getElementById('v').requestPictureInPicture().then(() => 'ok', (e) => 'err ' + e)`,
        true,
        true,
      );
      let userNativeKept = false;
      let userNativeVisibilitySeen = false;
      if (userPipReq === 'ok') {
        await waitFor(async () => (await evalIn(page, '!!document.pictureInPictureElement')), 3000, 'user native PiP opened');
        await evalIn(page, 'window.siteVisibility = []; true');
        await browser.send('Target.activateTarget', { targetId: second.targetId });
        await sleep(300);
        await browser.send('Target.activateTarget', { targetId: pageTarget.id });
        await sleep(500);
        userNativeKept = await evalIn(page, '!!document.pictureInPictureElement');
        const userNativeVisibility = await evalIn(page, 'window.siteVisibility.slice()');
        userNativeVisibilitySeen = userNativeVisibility.includes('hidden');
        await evalIn(page, `Promise.race([document.exitPictureInPicture().catch(() => {}), new Promise(r => setTimeout(r, 1000))])`);
        await sleep(200);
      }
      const userNativeExited = await evalIn(page, '!document.pictureInPictureElement');
      check(
        'Пользовательский нативный PiP Chrome не закрывается расширением',
        userNativeKept && userNativeExited,
        JSON.stringify({ userPipReq, userNativeKept, userNativeExited }),
      );
      check(
        'При чужом нативном PiP visibilitychange(hidden) доходит до сайта',
        userNativeVisibilitySeen,
        JSON.stringify({ userNativeVisibilitySeen, userPipReq }),
      );

      // ---- кнопка ⧉ при наведении: ручной PiP, остаётся при возврате на вкладку ----
      const rect = await evalIn(
        page,
        `(() => {
          const v = document.getElementById('v');
          v.pause();
          window.siteClicks = 0;
          const r = v.getBoundingClientRect();
          return { left: r.left, top: r.top, right: r.right, bottom: r.bottom,
            bw: innerWidth, bh: innerHeight };
        })()`,
      );
      const hoverX = Math.max(4, Math.min(rect.right - 42, rect.bw - 42)) + 17;
      const hoverY = Math.max(4, Math.min(rect.top + 8, rect.bh - 42)) + 17;
      await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: (rect.left + rect.right) / 2, y: (rect.top + rect.bottom) / 2 });
      await sleep(250);
      await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: hoverX, y: hoverY });
      await sleep(250);
      await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: hoverX, y: hoverY, button: 'left', clickCount: 1 });
      await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: hoverX, y: hoverY, button: 'left', clickCount: 1 });
      let manualState = null;
      try {
        manualState = await waitFor(async () => {
          const s = await evalIn(page, 'window.testState()');
          return s.docPipWindow ? s : null;
        }, 4000, 'manual PiP via hover button');
      } catch (_) {}
      check('Кнопка ⧉ открывает PiP на паузе', !!manualState && manualState.paused === true, manualState ? 'manual PiP' : 'не открылся');
      const hoverSiteClicks = await evalIn(page, 'window.siteClicks || 0');
      check('Клик по кнопке ⧉ не всплывает к сайту', !!manualState && hoverSiteClicks === 0, `siteClicks=${hoverSiteClicks}`);

      if (manualState) {
        await browser.send('Target.activateTarget', { targetId: second.targetId });
        await sleep(400);
        await browser.send('Target.activateTarget', { targetId: pageTarget.id });
        await sleep(500);
        const stillOpen = await evalIn(page, 'window.testState()');
        check('Ручное окно PiP не закрывается при смене вкладки', stillOpen.docPipWindow === true, JSON.stringify({ docPipWindow: stillOpen.docPipWindow }));

        const closed = await evalIn(
          page,
          `(async () => {
            const w = documentPictureInPicture.window, d = w.document, v = d.querySelector('video');
            const before = { paused: v.paused, controls: v.controls };
            [...d.querySelectorAll('.yp-bar button')].find(b => b.textContent === '✕').click();
            await new Promise(r => setTimeout(r, 300));
            const pageVideo = document.getElementById('v');
            return { before, inDom: !!pageVideo, samePaused: !!pageVideo && pageVideo.paused,
              pipState: window.__autoPip.getState() };
          })()`,
        );
        check('Кнопка ✕ закрывает PiP и возвращает видео на страницу', closed.inDom && closed.samePaused && !closed.pipState.pip, JSON.stringify(closed));
      }

      // ---- перенос <video> в окно PiP ставит паузу (моделирование) ----
      // В Chrome 159 перенос видео в Document PiP паузу не ставит, поэтому
      // защитную ветку `if (wasPlaying && video.paused) video.play()` проверяем,
      // подменив append у тела окна PiP: он ставит паузу сразу после переноса.
      // Окно открываем настоящим кликом по кнопке ⧉ (ручной API убран из
      // window.__autoPip). В документе окна PiP нет пользовательской активации:
      // для видео без звука Chrome разрешает play() и воспроизведение реально
      // возобновляется, а для видео со звуком play() отклоняется
      // (NotAllowedError) — проверяем, что расширение хотя бы пытается возобновить.
      const hoverClick = async (rect) => {
        const hoverX = Math.max(4, Math.min(rect.right - 42, rect.bw - 42)) + 17;
        const hoverY = Math.max(4, Math.min(rect.top + 8, rect.bh - 42)) + 17;
        await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: (rect.left + rect.right) / 2, y: (rect.top + rect.bottom) / 2 });
        await sleep(250);
        await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: hoverX, y: hoverY });
        await sleep(250);
        await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: hoverX, y: hoverY, button: 'left', clickCount: 1 });
        await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: hoverX, y: hoverY, button: 'left', clickCount: 1 });
      };
      const videoRect = () =>
        evalIn(
          page,
          `(() => { const r = document.getElementById('v').getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, bw: innerWidth, bh: innerHeight }; })()`,
        );
      const closeTransfer = async (label) => {
        if (!(await evalIn(page, 'Boolean(documentPictureInPicture.window)'))) return;
        await evalIn(
          page,
          `(() => {
            const d = documentPictureInPicture.window.document;
            [...d.querySelectorAll('.yp-bar button')].find((b) => (b.title || '').startsWith('Закрыть')).click();
            return true;
          })()`,
          false,
          true,
        );
        await waitFor(async () => {
          const s = await evalIn(page, 'window.testState()');
          return !s.docPipWindow && s.inDom ? s : null;
        }, 3000, label);
        await sleep(150);
      };
      const installTransferPatch = `
        const v = document.getElementById('v');
        const dp = documentPictureInPicture;
        const origRW = dp.requestWindow;
        const state = { pauses: 0, playLog: [], base: 0 };
        dp.requestWindow = async function (...args) {
          const win = await origRW.apply(dp, args);
          const proto = win.Element.prototype;
          const origAppend = proto.append;
          proto.append = function (...nodes) {
            const res = origAppend.apply(this, nodes);
            if (nodes.includes(v) && !v.paused) { state.pauses += 1; v.pause(); }
            return res;
          };
          return win;
        };
        const origPlay = v.play.bind(v);
        v.play = function () {
          const p = origPlay();
          state.playLog.push('call');
          p.catch((e) => state.playLog.push('reject:' + (e && e.name)));
          return p;
        };
        window.__transferPatch = { state, v, origPlay };
      `;
      const finishTransfer = () =>
        evalIn(
          page,
          `(() => {
            const m = window.__transferPatch;
            const w = documentPictureInPicture.window;
            const pv = w && w.document.querySelector('video');
            const out = {
              pauses: m.state.pauses,
              open: !!w,
              pipPlaying: !!(pv && !pv.paused),
              pipPaused: !!(pv && pv.paused),
              resumeCalls: m.state.playLog.length - m.state.base,
              playCalls: m.state.playLog.length,
              playLog: m.state.playLog.slice(),
            };
            delete documentPictureInPicture.requestWindow;
            m.v.play = m.origPlay;
            delete window.__transferPatch;
            return out;
          })()`,
          true,
          true,
        );

      const tpMutedPrep = await evalIn(
        page,
        `(async () => {
          ${installTransferPatch};
          try {
            v.pause();
            v.muted = true;
            await new Promise((r) => setTimeout(r, 100));
            await v.play().catch(() => {});
            await new Promise((r) => setTimeout(r, 200));
            state.base = state.playLog.length;
            const r = v.getBoundingClientRect();
            return { playingBefore: !v.paused, rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom, bw: innerWidth, bh: innerHeight } };
          } catch (e) {
            return { error: String(e), playingBefore: !v.paused };
          }
        })()`,
        true,
        true,
      );
      await hoverClick(tpMutedPrep.rect);
      await sleep(600);
      const tpMuted = { playingBefore: tpMutedPrep.playingBefore, ...(await finishTransfer()) };
      check(
        'пауза при переносе <video> без звука — защитное возобновление (wasPlaying) реально запускает видео',
        tpMuted.playingBefore === true &&
          tpMuted.pauses === 1 &&
          tpMuted.open === true &&
          tpMuted.resumeCalls >= 1 &&
          tpMuted.pipPlaying === true,
        JSON.stringify(tpMuted),
      );
      await closeTransfer('muted PiP closed');
      await evalIn(page, `(() => { document.getElementById('v').muted = false; return true; })()`);

      const tpSoundPrep = await evalIn(
        page,
        `(async () => {
          ${installTransferPatch};
          try {
            v.pause();
            v.muted = false;
            await new Promise((r) => setTimeout(r, 100));
            await v.play().catch(() => {});
            await new Promise((r) => setTimeout(r, 200));
            state.base = state.playLog.length;
            const r = v.getBoundingClientRect();
            return { playingBefore: !v.paused, rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom, bw: innerWidth, bh: innerHeight } };
          } catch (e) {
            return { error: String(e), playingBefore: !v.paused };
          }
        })()`,
        true,
        true,
      );
      await hoverClick(tpSoundPrep.rect);
      await sleep(600);
      const tpSound = { playingBefore: tpSoundPrep.playingBefore, ...(await finishTransfer()) };
      check(
        'пауза при переносе <video> со звуком — расширение вызывает play() для возобновления',
        tpSound.playingBefore === true && tpSound.pauses === 1 && tpSound.open === true && tpSound.resumeCalls >= 1,
        JSON.stringify(tpSound),
      );
      await closeTransfer('sound PiP closed');

      const tpPausedPrep = await evalIn(
        page,
        `(async () => {
          ${installTransferPatch};
          v.pause();
          await new Promise((r) => setTimeout(r, 150));
          const r = v.getBoundingClientRect();
          return { pausedBefore: v.paused, rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom, bw: innerWidth, bh: innerHeight } };
        })()`,
        true,
        true,
      );
      await hoverClick(tpPausedPrep.rect);
      await sleep(500);
      const tpPaused = { pausedBefore: tpPausedPrep.pausedBefore, ...(await finishTransfer()) };
      check(
        'если видео было на паузе, перенос в окно PiP его не запускает (play() не вызывается)',
        tpPaused.pausedBefore === true &&
          tpPaused.pauses === 0 &&
          tpPaused.open === true &&
          tpPaused.pipPaused === true &&
          tpPaused.playCalls === 0,
        JSON.stringify(tpPaused),
      );
      await closeTransfer('paused PiP closed');

      // ---- параллельное открытие: второе окно не создаётся ----
      // Второй клик по кнопке ⧉ во время первого (ещё не открывшегося) окна
      // должен быть проигнорирован.
      await evalIn(page, `(() => { document.getElementById('v').pause(); return true; })()`);
      await sleep(150);
      const concPrep = await evalIn(
        page,
        `(() => {
          const dp = documentPictureInPicture;
          const orig = dp.requestWindow;
          let calls = 0;
          window.__concCalls = () => calls;
          dp.requestWindow = function countedRequestWindow(...args) {
            calls += 1;
            // Придерживаем реальное открытие окна, чтобы второй клик успел
            // пройти проверки до появления documentPictureInPicture.window.
            return new Promise((resolve, reject) => {
              setTimeout(() => {
                try {
                  Promise.resolve(orig.apply(dp, args)).then(resolve, reject);
                } catch (error) {
                  reject(error);
                }
              }, 1500);
            });
          };
          const r = document.getElementById('v').getBoundingClientRect();
          return { rect: { left: r.left, top: r.top, right: r.right, bottom: r.bottom, bw: innerWidth, bh: innerHeight } };
        })()`,
      );
      await hoverClick(concPrep.rect);
      await sleep(200);
      await hoverClick(concPrep.rect);
      let concOpen = false;
      try {
        await waitFor(async () => (await evalIn(page, 'Boolean(documentPictureInPicture.window)')), 5000, 'concurrent PiP opened');
        concOpen = true;
      } catch (_) {}
      await sleep(200);
      const concurrent = await evalIn(
        page,
        `(() => {
          const calls = window.__concCalls();
          delete documentPictureInPicture.requestWindow;
          delete window.__concCalls;
          return { calls, open: !!documentPictureInPicture.window };
        })()`,
      );
      check(
        'Параллельное открытие PiP создаёт только одно окно',
        concurrent.calls === 1 && concurrent.open === true && concOpen,
        JSON.stringify(concurrent),
      );
      if (concurrent.open) {
        await evalIn(
          page,
          `(() => {
            const d = documentPictureInPicture.window.document;
            [...d.querySelectorAll('.yp-bar button')].find((b) => (b.title || '').startsWith('Закрыть')).click();
            return true;
          })()`,
          false,
          true,
        );
        await waitFor(async () => {
          const s = await evalIn(page, 'window.testState()');
          return !s.docPipWindow && s.inDom ? s : null;
        }, 3000, 'concurrent PiP closed');
        await sleep(150);
      }

      // ---- fallback: documentPictureInPicture.requestWindow отказал → нативный PiP ----
      const fbRect = await evalIn(
        page,
        `(() => { const r = document.getElementById('v').getBoundingClientRect(); return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, bw: innerWidth, bh: innerHeight }; })()`,
      );
      const fbX = Math.max(4, Math.min(fbRect.right - 42, fbRect.bw - 42)) + 17;
      const fbY = Math.max(4, Math.min(fbRect.top + 8, fbRect.bh - 42)) + 17;
      await evalIn(
        page,
        `(() => {
          const dp = documentPictureInPicture;
          window.__restoreRW = () => { delete dp.requestWindow; };
          dp.requestWindow = () => Promise.reject(new Error('test docPiP rejected'));
          return true;
        })()`,
      );
      await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: (fbRect.left + fbRect.right) / 2, y: (fbRect.top + fbRect.bottom) / 2 });
      await sleep(250);
      await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: fbX, y: fbY });
      await sleep(250);
      await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: fbX, y: fbY, button: 'left', clickCount: 1 });
      await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: fbX, y: fbY, button: 'left', clickCount: 1 });
      let fallbackNative = null;
      try {
        fallbackNative = await waitFor(async () => {
          const s = await evalIn(page, 'window.testState()');
          return s.pipElement && s.pipState && s.pipState.debug.lastAction === 'doc-pip-failed-native-fallback' ? s : null;
        }, 4000, 'fallback to native PiP');
      } catch (_) {}
      check(
        'При отказе Document PiP открывается нативный PiP (fallback)',
        !!fallbackNative && fallbackNative.pipElement && !fallbackNative.docPipWindow && !!fallbackNative.pipState,
        fallbackNative ? JSON.stringify({ debug: fallbackNative.pipState.debug }) : 'не открылся',
      );
      if (fallbackNative) {
        await evalIn(page, 'document.exitPictureInPicture().catch(() => {}); true', false, true);
        await waitFor(async () => (await evalIn(page, '!document.pictureInPictureElement')), 3000, 'fallback native closed');
        await sleep(200);
      }
      await evalIn(page, 'if (window.__restoreRW) { window.__restoreRW(); delete window.__restoreRW; } true');

      // ---- режим «Стандартное окно Chrome» ----
      const worker = await findExtensionWorker();
      if (!worker) {
        check('Service worker расширения найден', false, 'не найден среди целей CDP');
      } else {
        const setStorage = (obj) =>
          worker.send('Runtime.evaluate', {
            expression: `chrome.storage.local.set(${JSON.stringify(obj)})`,
            awaitPromise: true,
            returnByValue: true,
          });
        await setStorage({ mode: 'native' });
        await waitFor(async () => (await evalIn(page, 'window.__autoPip.getState().mode')) === 'native', 3000, 'mode=native applied');

        await evalIn(page, `(() => { const v = document.getElementById('v'); v.muted = false; v.volume = 1; v.playbackRate = 1; v.disablePictureInPicture = true; v.play().catch(() => {}); return true; })()`, false, true);
        await waitFor(async () => {
          const s = await evalIn(page, 'window.testState()');
          return !s.paused && s.audioBytes > 0 ? s : null;
        }, 5000, 'video resumed');
        // Даём Chrome зафиксировать «недавно был звук» перед переключением вкладки.
        await sleep(600);
        await browser.send('Target.activateTarget', { targetId: second.targetId });
        let nativeState = null;
        try {
          nativeState = await waitFor(async () => {
            const s = await evalIn(page, 'window.testState()');
            return s.pipElement ? s : null;
          }, 5000, 'native PiP opened');
        } catch (_) {}
        if (!nativeState) console.log('native не открылся:', JSON.stringify(await evalIn(page, 'window.testState()')));
        check('Режим «нативный» открывает стандартное окно Chrome', !!nativeState && nativeState.pipElement && !nativeState.docPipWindow, nativeState ? 'native PiP' : 'не открылся');

        await browser.send('Target.activateTarget', { targetId: pageTarget.id });
        let nativeBack = null;
        try {
          nativeBack = await waitFor(async () => {
            const s = await evalIn(page, 'window.testState()');
            return !s.pipElement && s.inDom ? s : null;
          }, 5000, 'native PiP closed after return');
        } catch (_) {
          console.log('nativeBack не закрылся:', JSON.stringify(await evalIn(page, 'window.testState()')));
        }
        check('Нативный PiP закрывается при возврате на вкладку', !!nativeBack);
        const disableAfterClose = await evalIn(page, 'document.getElementById("v").disablePictureInPicture');
        check(
          'disablePictureInPicture снимается на время нативного PiP и возвращается после',
          !!nativeState && nativeState.disablePip === false && disableAfterClose === true,
          JSON.stringify({ opened: !!nativeState, disableWhileOpen: nativeState && nativeState.disablePip, disableAfterClose }),
        );
        await evalIn(page, 'document.getElementById("v").disablePictureInPicture = false; true');

        // ---- сайт получает обработчик, если расширение не смогло открыть авто-PiP ----
        await setStorage({ mode: 'custom', enabled: true });
        await waitFor(async () => {
          const st = await evalIn(page, 'window.__autoPip.getState()');
          return st.mode === 'custom' && st.enabled === true;
        }, 3000, 'custom mode restored for site fallback');
        await evalIn(
          page,
          `(() => {
            const v = document.getElementById('v');
            v.muted = false; v.volume = 1; v.playbackRate = 1;
            v.disablePictureInPicture = false;
            v.play().catch(() => {});
            window.siteAuto = 0;
            const dp = documentPictureInPicture;
            window.__fbOrigReq = v.requestPictureInPicture;
            dp.requestWindow = () => Promise.reject(new Error('test docPiP rejected'));
            v.requestPictureInPicture = () => Promise.reject(new Error('test native PiP rejected'));
            return true;
          })()`,
          false,
          true,
        );
        await waitFor(async () => {
          const s = await evalIn(page, 'window.testState()');
          return !s.paused && s.audioBytes > 0 ? s : null;
        }, 5000, 'video playing before site fallback');
        await sleep(600);
        await browser.send('Target.activateTarget', { targetId: second.targetId });
        let fallbackSite = null;
        try {
          fallbackSite = await waitFor(async () => {
            const s = await evalIn(page, '({ ...window.testState(), siteAuto: window.siteAuto || 0 })');
            return s.siteAuto > 0 ? s : null;
          }, 6000, 'site handler called on extension failure');
        } catch (_) {}
        await browser.send('Target.activateTarget', { targetId: pageTarget.id });
        await sleep(400);
        await evalIn(
          page,
          `(() => {
            const v = document.getElementById('v');
            delete documentPictureInPicture.requestWindow;
            delete v.requestPictureInPicture;
            delete window.__fbOrigReq;
            return true;
          })()`,
        );
        check(
          'Если расширение не смогло открыть авто-PiP, вызывается обработчик сайта',
          !!fallbackSite &&
            fallbackSite.siteAuto > 0 &&
            !fallbackSite.docPipWindow &&
            !fallbackSite.pipElement &&
            fallbackSite.pipState &&
            fallbackSite.pipState.debug.siteFallbacks >= 1,
          JSON.stringify({
            siteAuto: fallbackSite && fallbackSite.siteAuto,
            debug: fallbackSite && fallbackSite.pipState && fallbackSite.pipState.debug,
            docPipWindow: fallbackSite && fallbackSite.docPipWindow,
            pipElement: fallbackSite && fallbackSite.pipElement,
          }),
        );

        // ---- отказ Chrome (auto-no-handler): событие уходит обработчику сайта ----
        await evalIn(
          page,
          `(() => {
            const v = document.getElementById('v');
            v.muted = false; v.volume = 1;
            v.play().catch(() => {});
            window.siteAuto = 0;
            window.siteVisibility = [];
            navigator.mediaSession.setActionHandler('enterpictureinpicture', () => { window.siteAuto++; });
            return true;
          })()`,
          false,
          true,
        );
        await waitFor(async () => {
          const s = await evalIn(page, 'window.testState()');
          return !s.paused && s.audioBytes > 0 ? s : null;
        }, 5000, 'video playing before auto-no-handler');
        await sleep(600);
        const fallbacksBeforeNoHandler = await evalIn(page, 'window.__autoPip.getState().debug.siteFallbacks');
        // Синтетическое скрытие: реальная вкладка остаётся видимой, поэтому Chrome
        // не вызывает enterpictureinpicture. Через 1.5 с расширение само отдаёт
        // событие обработчику сайта (fallback при отказе Chrome).
        await evalIn(page, `(() => {
          Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
          window.dispatchEvent(new Event('visibilitychange'));
          return true;
        })()`);
        let noHandler = null;
        try {
          noHandler = await waitFor(async () => {
            const s = await evalIn(page, '({ ...window.testState(), siteAuto: window.siteAuto || 0 })');
            return s.pipState && s.pipState.debug.lastAction === 'auto-no-handler' && s.siteAuto > 0 ? s : null;
          }, 4000, 'auto-no-handler site fallback');
        } catch (_) {}
        const noHandlerCleanup = await evalIn(page, `(() => {
          delete document.visibilityState;
          return { siteAuto: window.siteAuto || 0, debug: window.__autoPip.getState().debug, docPipWindow: !!documentPictureInPicture.window, pipElement: !!document.pictureInPictureElement };
        })()`);
        check(
          'Отказ Chrome (auto-no-handler) отдаёт событие обработчику сайта',
          !!noHandler &&
            noHandler.siteAuto > 0 &&
            noHandler.pipState.debug.siteFallbacks >= fallbacksBeforeNoHandler + 1 &&
            !noHandler.docPipWindow &&
            !noHandler.pipElement,
          JSON.stringify({
            siteAuto: noHandlerCleanup.siteAuto,
            fallbacksBefore: fallbacksBeforeNoHandler,
            debug: noHandlerCleanup.debug,
            docPipWindow: noHandlerCleanup.docPipWindow,
            pipElement: noHandlerCleanup.pipElement,
          }),
        );

        // ---- выключение авто-PiP: обработчик сайта получает управление ----
        await setStorage({ mode: 'custom', enabled: false });
        await waitFor(async () => (await evalIn(page, 'window.__autoPip.getState().enabled')) === false, 3000, 'enabled=false applied');
        await evalIn(
          page,
          `(() => { window.siteAuto = 0; window.siteVisibility = []; navigator.mediaSession.setActionHandler('enterpictureinpicture', () => { window.siteAuto++; }); return true; })()`,
        );
        await browser.send('Target.activateTarget', { targetId: second.targetId });
        await sleep(1200);
        const disabledState = await evalIn(page, '({ ...window.testState(), siteAuto: window.siteAuto || 0 })');
        check(
          'При выключенном авто-PiP окно не открывается, hidden доходит до сайта, обработчик сайта вызывается',
          !disabledState.docPipWindow && !disabledState.pipElement && disabledState.siteAuto > 0 && disabledState.siteVisibility.includes('hidden'),
          JSON.stringify({ siteAuto: disabledState.siteAuto, docPipWindow: disabledState.docPipWindow, pipElement: disabledState.pipElement, paused: disabledState.paused, siteVisibility: disabledState.siteVisibility, debug: disabledState.pipState && disabledState.pipState.debug }),
        );
        // кнопка ⧉ не зависит от настройки авто-PiP, но слушается своей галочки
        await browser.send('Target.activateTarget', { targetId: pageTarget.id });
        await sleep(300);
        const rect2 = await evalIn(
          page,
          `(() => { const r = document.getElementById('v').getBoundingClientRect(); return { cx: (r.left + r.right) / 2, cy: (r.top + r.bottom) / 2 }; })()`,
        );
        await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rect2.cx, y: rect2.cy });
        await sleep(300);
        const hostVisible = () =>
          evalIn(
            page,
            `[...document.querySelectorAll('div')].some(d => d.style && d.style.zIndex === '2147483647' && d.style.display !== 'none')`,
          );
        const visibleWhenAutoOff = await hostVisible();
        await setStorage({ hoverButton: false });
        await waitFor(async () => (await evalIn(page, 'window.__autoPip.getState().hoverButton')) === false, 3000, 'hoverButton=false');
        await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: rect2.cx + 3, y: rect2.cy + 3 });
        await sleep(300);
        const hiddenWhenOff = !(await hostVisible());
        check(
          'Кнопка ⧉ работает при выключенном авто-PiP и скрывается своей галочкой',
          visibleWhenAutoOff && hiddenWhenOff,
          JSON.stringify({ visibleWhenAutoOff, hiddenWhenOff }),
        );
        await setStorage({ enabled: true, hoverButton: true });
        await waitFor(async () => {
          const st = await evalIn(page, 'window.__autoPip.getState()');
          return st.enabled && st.hoverButton;
        }, 3000, 'settings restored');

        // ---- мост: дебаунс ready (500 мс) и лимит частоты save-size (1.5 с) ----
        await sleep(600);
        const readyReplies = await evalIn(
          page,
          `(async () => {
            let count = 0;
            const onMsg = (e) => {
              if (e.data && e.data.source === 'auto-pip-ext' && e.data.type === 'init') count += 1;
            };
            window.addEventListener('message', onMsg);
            for (let i = 0; i < 5; i += 1) window.postMessage({ source: 'auto-pip-page', type: 'ready' }, '*');
            await new Promise((r) => setTimeout(r, 350));
            window.removeEventListener('message', onMsg);
            return count;
          })()`,
          true,
        );
        check(
          'Мост: частые ready не заваливают страницу настройками (дебаунс 500 мс)',
          readyReplies === 1,
          `initReplies=${readyReplies}`,
        );

        const postBridge = (type, payload = {}) =>
          evalIn(page, `window.postMessage(${JSON.stringify({ source: 'auto-pip-page', type, ...payload })}, '*'); true`);

        // Без открытого окна PiP сообщения страницы игнорируются.
        await evalIn(page, `(() => { document.getElementById('v').pause(); return true; })()`);
        await sleep(200);
        const sizeBefore = await evalIn(page, 'window.__autoPip.getState().savedSize');
        await postBridge('save-size', { width: 410, height: 310 });
        await sleep(300);
        const sizeNoPip = await evalIn(page, 'window.__autoPip.getState().savedSize');
        await browser.send('Target.activateTarget', { targetId: second.targetId });
        await sleep(200);
        await postBridge('focus-tab');
        await sleep(300);
        const stillHidden = await evalIn(page, 'document.visibilityState');
        await browser.send('Target.activateTarget', { targetId: pageTarget.id });
        await sleep(300);
        check(
          'Мост: без открытого окна PiP save-size и focus-tab от страницы игнорируются',
          JSON.stringify(sizeNoPip) === JSON.stringify(sizeBefore) && stillHidden === 'hidden',
          JSON.stringify({ sizeBefore, sizeNoPip, stillHidden }),
        );

        // С открытым окном PiP save-size принимается и ограничен по частоте.
        const szRect = await videoRect();
        await hoverClick(szRect);
        await waitFor(async () => (await evalIn(page, 'window.testState()')).docPipWindow, 4000, 'PiP opened for save-size');
        // При открытии окно присылает свой resize и занимает лимит частоты моста
        // (1.5 с) — ждём окно лимита перед первым ручным save-size.
        await sleep(1700);
        await postBridge('save-size', { width: 400, height: 300 });
        await waitFor(async () => {
          const s = await evalIn(page, 'window.__autoPip.getState().savedSize');
          return s && s.width === 400 && s.height === 300;
        }, 3000, 'save-size first accepted');
        await postBridge('save-size', { width: 500, height: 400 });
        await sleep(400);
        const sizeAfterBurst = await evalIn(page, 'window.__autoPip.getState().savedSize');
        await sleep(1600);
        await postBridge('save-size', { width: 500, height: 400 });
        await waitFor(async () => {
          const s = await evalIn(page, 'window.__autoPip.getState().savedSize');
          return s && s.width === 500 && s.height === 400;
        }, 3000, 'save-size accepted after rate window');
        check(
          'Мост: save-size ограничен по частоте (1.5 с), затем снова принимается',
          !!sizeAfterBurst && sizeAfterBurst.width === 400 && sizeAfterBurst.height === 300,
          JSON.stringify({ sizeAfterBurst }),
        );

        // ---- реальный путь: resize окна PiP сохраняется, пока окно открыто,
        // и переживает закрытие + перезагрузку страницы ----
        await sleep(1700);
        const pipWinSize = await evalIn(
          page,
          `(() => {
            const w = documentPictureInPicture.window;
            w.dispatchEvent(new Event('resize'));
            return { width: w.innerWidth, height: w.innerHeight };
          })()`,
        );
        await waitFor(async () => {
          const s = await evalIn(page, 'window.__autoPip.getState().savedSize');
          return s && s.width === pipWinSize.width && s.height === pipWinSize.height;
        }, 3000, 'resize saved while PiP open');
        await closeTransfer('PiP for resize save closed');
        await page.send('Page.reload');
        await waitFor(async () => {
          const s = await evalIn(page, 'window.__autoPip && window.__autoPip.getState ? window.__autoPip.getState() : null');
          return s && s.savedSize && s.savedSize.width === pipWinSize.width && s.savedSize.height === pipWinSize.height ? s : null;
        }, 6000, 'savedSize restored after reload');
        const sizeAfterReload = await evalIn(page, 'window.__autoPip.getState().savedSize');
        check(
          'Размер окна PiP сохраняется при реальном закрытии и переживает перезагрузку',
          !!sizeAfterReload && sizeAfterReload.width === pipWinSize.width && sizeAfterReload.height === pipWinSize.height,
          JSON.stringify({ pipWinSize, sizeAfterReload }),
        );

        // ---- чужое Document PiP-окно, открытое страницей, не открывает доступ
        // к focus-tab/save-size (B: гейт проверяет именно наше окно) ----
        await evalIn(page, `(() => { const v = document.getElementById('v'); if (v) { v.pause(); v.muted = true; } return true; })()`);
        const ownPip = await evalIn(
          page,
          `(async () => {
            try {
              const w = await documentPictureInPicture.requestWindow({ width: 300, height: 200 });
              window.__ownPip = w;
              return { open: true, marker: w.document.documentElement.hasAttribute('data-auto-pip') };
            } catch (e) {
              return { open: false, error: String(e) };
            }
          })()`,
          true,
          true,
        );
        let foreign = { open: false };
        if (ownPip && ownPip.open) {
          const savedBefore = await evalIn(page, 'window.__autoPip.getState().savedSize');
          await postBridge('save-size', { width: 410, height: 310 });
          await sleep(300);
          const savedAfter = await evalIn(page, 'window.__autoPip.getState().savedSize');
          await browser.send('Target.activateTarget', { targetId: second.targetId });
          await sleep(250);
          await postBridge('focus-tab');
          await sleep(400);
          const visAfterFocus = await evalIn(page, 'document.visibilityState');
          await browser.send('Target.activateTarget', { targetId: pageTarget.id });
          await sleep(300);
          foreign = {
            open: true,
            marker: ownPip.marker,
            savedUnchanged: JSON.stringify(savedBefore) === JSON.stringify(savedAfter),
            visAfterFocus,
          };
          await evalIn(page, `(() => { try { window.__ownPip.close(); } catch (_) {} delete window.__ownPip; return true; })()`);
          await sleep(300);
        }
        check(
          'Мост: чужое Document PiP-окно страницы не даёт доступа к save-size/focus-tab',
          foreign.open === true &&
            foreign.marker === false &&
            foreign.savedUnchanged === true &&
            foreign.visAfterFocus === 'hidden',
          JSON.stringify(foreign),
        );
        worker.close();
      }
    }
  }

  // ---- длинное видео: точные ±10 с и клампы, скорость, громкость, кнопка ↩ ----
  // Основное видео главной вкладки ставим на паузу, чтобы при открытии новых
  // вкладок оно не ушло в авто-PiP и не мешало сценариям.
  await evalIn(page, `(() => { const v = document.getElementById('v'); v.pause(); return true; })()`);
  await sleep(200);
  const longVideoFile = await ensureLongVideo();
  longServer = await startServer(videoPath, 0, tls, { longVideo: longVideoFile });
  const longAutoChecks = [
    'Длинное видео: ±10 с точны, с клампами у границ',
    'Скорость 0.5×–3×: кнопка и клавиши ,/. работают',
    'Ползунок громкости меняет громкость',
    'Кнопка ↩ возвращает на вкладку и закрывает PiP',
  ];
  const longTab = await openTab(
    `${longServer.origin}/long.html`,
    `typeof window.testState === 'function' && Boolean(window.__autoPip && window.__autoPip.getState)`,
  );
  const pageLong = longTab.cdp;
  let longChecksDone = 0;
  try {
    await evalIn(pageLong, `document.getElementById('play').click()`, false, true);
    await waitFor(async () => {
      const s = await evalIn(pageLong, 'window.testState()');
      return !s.paused && s.readyState >= 2 && s.audioBytes > 0 ? s : null;
    }, 10000, 'long video playing');
    await sleep(1200);
    await browser.send('Target.activateTarget', { targetId: second.targetId });
    let longAuto = null;
    try {
      longAuto = await waitFor(async () => {
        const s = await evalIn(pageLong, 'window.testState()');
        return s.docPipWindow ? s : null;
      }, 6000, 'long auto PiP');
    } catch (_) {}
    if (!longAuto) console.log('длинное видео: авто-PiP не открылся:', JSON.stringify(await evalIn(pageLong, 'window.testState()')));
    if (longAuto) {
      await sleep(250);
      const controls = await evalIn(pageLong, `(async () => {
        const w = documentPictureInPicture.window;
        const d = w.document;
        const v = d.querySelector('video');
        const btn = (title) => [...d.querySelectorAll('.yp-bar button')].find((b) => (b.title || '').startsWith(title));
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        const playBtn = btn('Пауза');
        if (!v.paused) { playBtn.click(); await wait(150); }
        const paused = v.paused;
        const dur = v.duration;
        v.currentTime = 2; await wait(80);
        btn('Вперёд на 10').click(); await wait(100);
        const plus = v.currentTime;
        btn('Назад на 10').click(); await wait(100);
        const minus = v.currentTime;
        v.currentTime = 1; await wait(80);
        btn('Назад на 10').click(); await wait(100);
        const clampStart = v.currentTime;
        v.currentTime = Math.max(0, dur - 2); await wait(80);
        btn('Вперёд на 10').click(); await wait(100);
        const clampEnd = v.currentTime;
        v.currentTime = 2; await wait(80);
        const speedBtn = btn('Скорость');
        const rates = [];
        for (let i = 0; i < 3; i += 1) { speedBtn.click(); await wait(60); rates.push(v.playbackRate); }
        w.dispatchEvent(new KeyboardEvent('keydown', { key: ',', code: 'Comma', bubbles: true }));
        await wait(60);
        const rateAfterComma = v.playbackRate;
        w.dispatchEvent(new KeyboardEvent('keydown', { key: '.', code: 'Period', bubbles: true }));
        await wait(60);
        const rateAfterPeriod = v.playbackRate;
        v.playbackRate = 1;
        const volSlider = d.querySelector('input.yp-vol');
        volSlider.value = '30';
        volSlider.dispatchEvent(new Event('input', { bubbles: true }));
        await wait(80);
        const volAfter = v.volume;
        const mutedAfterVol = v.muted;
        v.volume = 1;
        v.muted = false;
        playBtn.click();
        await wait(200);
        return { paused, dur, plus, minus, clampStart, clampEnd, rates, rateAfterComma, rateAfterPeriod, volAfter, mutedAfterVol, playing: !v.paused };
      })()`, true, true);
      check(
        longAutoChecks[0],
        controls.paused && controls.dur >= 12 &&
          Math.abs(controls.plus - 12) < 0.4 && Math.abs(controls.minus - 2) < 0.4 &&
          controls.clampStart <= 0.05 && controls.clampEnd >= controls.dur - 0.2,
        JSON.stringify(controls),
      );
      longChecksDone += 1;
      check(
        longAutoChecks[1],
        Math.abs(controls.rates[0] - 1.25) < 0.01 && Math.abs(controls.rates[1] - 1.5) < 0.01 &&
          Math.abs(controls.rates[2] - 1.75) < 0.01 && Math.abs(controls.rateAfterComma - 1.5) < 0.01 &&
          Math.abs(controls.rateAfterPeriod - 1.75) < 0.01,
        JSON.stringify(controls),
      );
      longChecksDone += 1;
      check(
        longAutoChecks[2],
        Math.abs(controls.volAfter - 0.3) < 0.02 && controls.mutedAfterVol === false,
        JSON.stringify({ volAfter: controls.volAfter, mutedAfterVol: controls.mutedAfterVol }),
      );
      longChecksDone += 1;
      await evalIn(
        pageLong,
        `(() => {
          const d = documentPictureInPicture.window.document;
          [...d.querySelectorAll('.yp-bar button')].find((b) => (b.title || '').startsWith('Назад на вкладку')).click();
          return true;
        })()`,
        false,
        true,
      );
      let longBack = null;
      try {
        longBack = await waitFor(async () => {
          const s = await evalIn(pageLong, 'window.testState()');
          return s.visibility === 'visible' && !s.docPipWindow && s.inDom && !s.paused ? s : null;
        }, 4000, 'back to tab via ↩');
      } catch (_) {}
      check(longAutoChecks[3], !!longBack, JSON.stringify(longBack && { vis: longBack.visibility, paused: longBack.paused, inDom: longBack.inDom }));
      longChecksDone += 1;
    }
    for (const name of longAutoChecks.slice(longChecksDone)) check(name, false, 'авто-PiP на длинном видео не открылся');
  } finally {
    await browser.send('Target.closeTarget', { targetId: longTab.targetId }).catch(() => {});
    pageLong.close();
  }

  // ---- видео только в shadow DOM: кнопка ⧉ и авто-PiP ----
  const shadowTab = await openTab(
    `${started.origin}/shadow.html`,
    `typeof window.shadowTestState === 'function' && Boolean(window.__autoPip && window.__autoPip.getState)`,
  );
  const pageShadow = shadowTab.cdp;
  try {
    await evalIn(pageShadow, `document.getElementById('play').click()`, false, true);
    await waitFor(async () => {
      const s = await evalIn(pageShadow, 'window.shadowTestState()');
      return !s.paused && s.readyState >= 2 && s.audioBytes > 0 ? s : null;
    }, 10000, 'shadow video playing');
    await sleep(900);
    const srect = await evalIn(
      pageShadow,
      `(() => {
        const v = document.getElementById('host').shadowRoot.getElementById('sv');
        const r = v.getBoundingClientRect();
        return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, bw: innerWidth, bh: innerHeight };
      })()`,
    );
    const sx = Math.max(4, Math.min(srect.right - 42, srect.bw - 42)) + 17;
    const sy = Math.max(4, Math.min(srect.top + 8, srect.bh - 42)) + 17;
    await pageShadow.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: (srect.left + srect.right) / 2, y: (srect.top + srect.bottom) / 2 });
    await sleep(250);
    await pageShadow.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: sx, y: sy });
    await sleep(250);
    await pageShadow.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: sx, y: sy, button: 'left', clickCount: 1 });
    await pageShadow.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: sx, y: sy, button: 'left', clickCount: 1 });
    let shadowManual = null;
    try {
      shadowManual = await waitFor(async () => {
        const s = await evalIn(pageShadow, 'window.shadowTestState()');
        return s.docPipWindow ? s : null;
      }, 4000, 'shadow manual PiP');
    } catch (_) {}
    const shadowManualOpened = !!(shadowManual && shadowManual.pipVideoId === 'sv');
    if (shadowManualOpened) {
      await evalIn(
        pageShadow,
        `(() => {
          const d = documentPictureInPicture.window.document;
          [...d.querySelectorAll('.yp-bar button')].find((b) => (b.title || '').startsWith('Закрыть')).click();
          return true;
        })()`,
        false,
        true,
      );
      try {
        await waitFor(async () => {
          const s = await evalIn(pageShadow, 'window.shadowTestState()');
          return !s.docPipWindow && s.inShadow ? s : null;
        }, 4000, 'shadow manual closed');
      } catch (_) {}
    }
    const afterShadowManual = await evalIn(pageShadow, 'window.shadowTestState()');
    check(
      'Видео только в shadow DOM: кнопка ⧉ открывает PiP и возвращает видео в shadow root',
      shadowManualOpened && afterShadowManual.inShadow && afterShadowManual.nextId === 'after' && !afterShadowManual.paused,
      JSON.stringify({ opened: shadowManualOpened, inShadow: afterShadowManual.inShadow, nextId: afterShadowManual.nextId, paused: afterShadowManual.paused }),
    );

    await evalIn(pageShadow, `document.getElementById('host').shadowRoot.getElementById('sv').play().catch(() => {}); true`, false, true);
    await sleep(1100);
    await browser.send('Target.activateTarget', { targetId: second.targetId });
    let shadowAuto = null;
    try {
      shadowAuto = await waitFor(async () => {
        const s = await evalIn(pageShadow, 'window.shadowTestState()');
        return s.docPipWindow ? s : null;
      }, 6000, 'shadow auto PiP');
    } catch (_) {}
    const shadowAutoOpened = !!(shadowAuto && shadowAuto.pipVideoId === 'sv' && shadowAuto.pipPlaying);
    let shadowBack = null;
    if (shadowAutoOpened) {
      await browser.send('Target.activateTarget', { targetId: shadowTab.targetId });
      try {
        shadowBack = await waitFor(async () => {
          const s = await evalIn(pageShadow, 'window.shadowTestState()');
          return !s.docPipWindow && s.inShadow && s.visibility === 'visible' && !s.paused ? s : null;
        }, 5000, 'shadow auto return');
      } catch (_) {}
    }
    check(
      'Видео только в shadow DOM: авто-PiP переносит видео и возвращает в shadow root',
      shadowAutoOpened && !!shadowBack && shadowBack.nextId === 'after',
      JSON.stringify({ opened: shadowAutoOpened, back: shadowBack && { inShadow: shadowBack.inShadow, paused: shadowBack.paused, nextId: shadowBack.nextId } }),
    );
  } finally {
    await browser.send('Target.closeTarget', { targetId: shadowTab.targetId }).catch(() => {});
    pageShadow.close();
  }

  // ---- смена поколения видимости во время запроса окна: visibilityGen ----
  // requestWindow придерживается после реального открытия окна; пока оно ждёт,
  // вкладка дважды меняет видимость (скрыта → показана → снова скрыта). Возврат
  // на вкладку должен отменить открытие, даже если она опять скрыта.
  const raceTab = await openTab(
    `${started.origin}/test.html`,
    `typeof window.testState === 'function' && Boolean(window.__autoPip && window.__autoPip.getState)`,
  );
  const pageRace = raceTab.cdp;
  try {
    await evalIn(pageRace, `document.getElementById('play').click()`, false, true);
    await waitFor(async () => {
      const s = await evalIn(pageRace, 'window.testState()');
      return !s.paused && s.readyState >= 2 && s.audioBytes > 0 ? s : null;
    }, 10000, 'race video playing');
    await sleep(1100);
    await evalIn(pageRace, `(() => {
      const dp = documentPictureInPicture;
      const orig = dp.requestWindow;
      dp.requestWindow = (...args) => {
        const p = orig.apply(dp, args);
        return p.then((win) => new Promise((resolve) => {
          window.__releaseRaceWindow = () => resolve(win);
        }));
      };
      return true;
    })()`);
    await browser.send('Target.activateTarget', { targetId: second.targetId });
    let raceWindowOpened = false;
    try {
      raceWindowOpened = await waitFor(
        async () => evalIn(pageRace, `!!(documentPictureInPicture && documentPictureInPicture.window)`),
        4000,
        'held PiP window opened',
      );
    } catch (_) {}
    // Имитируем возврат и повторное скрытие вкладки, не давая Chrome закрыть окно.
    await evalIn(pageRace, `(() => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
      window.dispatchEvent(new Event('visibilitychange'));
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
      window.dispatchEvent(new Event('visibilitychange'));
      return true;
    })()`);
    await evalIn(pageRace, `if (window.__releaseRaceWindow) { window.__releaseRaceWindow(); delete window.__releaseRaceWindow; } true`);
    await sleep(700);
    const raceState = await evalIn(pageRace, 'window.testState()');
    await evalIn(pageRace, `(() => {
      delete document.visibilityState;
      try { delete documentPictureInPicture.requestWindow; } catch (_) {}
      return true;
    })()`);
    check(
      'Смена видимости во время запроса окна отменяет открытие PiP (visibilityGen, I9)',
      raceWindowOpened && !raceState.docPipWindow && raceState.inDom && raceState.pipState && raceState.pipState.pip === false,
      JSON.stringify({ raceWindowOpened, docPipWindow: raceState.docPipWindow, inDom: raceState.inDom, pip: raceState.pipState && raceState.pipState.pip, debug: raceState.pipState && raceState.pipState.debug }),
    );
    if (raceState.docPipWindow) {
      try {
        await evalIn(
          pageRace,
          `(() => {
            const d = documentPictureInPicture.window.document;
            const b = [...d.querySelectorAll('.yp-bar button')].find((x) => (x.title || '').startsWith('Закрыть'));
            if (b) b.click();
            return true;
          })()`,
          false,
          true,
        );
      } catch (_) {}
      await sleep(300);
    }
    await evalIn(pageRace, `(() => { const v = document.querySelector('video'); if (v) v.pause(); return true; })()`);
  } finally {
    await browser.send('Target.closeTarget', { targetId: raceTab.targetId }).catch(() => {});
    pageRace.close();
  }

  await browser.send('Browser.close').catch(() => {});
  browser.close();
  page.close();
} finally {
  try {
    if (chrome && !chrome.killed) execFileSync('taskkill', ['/PID', String(chrome.pid), '/T', '/F'], { stdio: 'ignore' });
  } catch (_) {}
  try {
    if (server) server.close();
  } catch (_) {}
  try {
    if (longServer) longServer.server.close();
  } catch (_) {}
  try {
    rmSync(userDataDir, { recursive: true, force: true });
  } catch (_) {}
}

if (results.length !== EXPECTED_CHECKS) {
  const extra = { name: `Количество проверок (ожидалось ${EXPECTED_CHECKS})`, ok: false, extra: `выполнено ${results.length}` };
  results.push(extra);
  console.log(`FAIL  ${extra.name} — ${extra.extra}`);
}
const failed = results.filter((r) => !r.ok);
console.log(`\nИтог: ${results.length - failed.length}/${results.length} проверок пройдено`);
process.exit(failed.length ? 1 : 0);
