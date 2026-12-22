// Auto PiP — MAIN-world скрипт страницы.
// Регистрирует обработчик Media Session "enterpictureinpicture": Chrome сам
// вызывает его при уходе с вкладки (без жеста пользователя, без флагов, Chrome 136+).
// В ответ открываем Document Picture-in-Picture со своими кнопками либо
// стандартное окно Chrome — в зависимости от настройки.
(() => {
  'use strict';

  if (window.__autoPipLoaded) return;
  window.__autoPipLoaded = true;

  if (window.top !== window) return; // только основной фрейм: Chrome авто-PiP там и работает
  if (location.protocol === 'about:' || location.href === 'about:blank') return;
  if (!('mediaSession' in navigator) || typeof MediaSession === 'undefined') return;

  const MSG_PAGE = 'auto-pip-page';
  const MSG_EXT = 'auto-pip-ext';
  const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3];
  const IDLE_HIDE_MS = 2500;
  const AUTO_CLOSE_AFTER_END_MS = 20000;
  const TAB_ACTIVE_TIMEOUT_MS = 1000;
  const MIN_VIDEO_WIDTH = 120;
  const MIN_VIDEO_HEIGHT = 70;

  // ---------- настройки из расширения ----------

  const state = {
    enabled: true,
    mode: 'custom', // 'custom' = Document PiP со своими кнопками, 'native' = окно Chrome
    hoverButton: true,
    savedSize: null,
  };
  const debug = {
    autoCalls: 0,
    lastAction: '',
    lastError: '',
    hoverShows: 0,
    hoverHides: 0,
    lastHover: '',
    pausesIgnored: 0,
    pausesDeferred: 0,
    siteFallbacks: 0,
  };

  const sendToExtension = (type, payload = {}) => {
    try {
      window.postMessage({ source: MSG_PAGE, type, ...payload }, '*');
    } catch (_) {
      /* ignore */
    }
  };

  const applySettings = (raw) => {
    if (!raw || typeof raw !== 'object') return;
    if (typeof raw.enabled === 'boolean') state.enabled = raw.enabled;
    if (raw.mode === 'custom' || raw.mode === 'native') state.mode = raw.mode;
    if (typeof raw.hoverButton === 'boolean') state.hoverButton = raw.hoverButton;
  };

  const activeWaiters = new Map();
  let activeRequestId = 0;

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== MSG_EXT) return;

    if (data.type === 'init') {
      applySettings(data.settings);
      if (data.size) state.savedSize = data.size;
    } else if (data.type === 'settings') {
      applySettings(data.settings);
      if (!state.hoverButton) hideHover();
    } else if (data.type === 'pip-size') {
      state.savedSize = data.size || null;
    } else if (data.type === 'tab-active') {
      const waiter = activeWaiters.get(data.id);
      if (waiter) {
        clearTimeout(waiter.timer);
        activeWaiters.delete(data.id);
        waiter.resolve(data.active !== false);
      }
    }
  });

  const isTabStillActive = () =>
    new Promise((resolve) => {
      const id = ++activeRequestId;
      const timer = setTimeout(() => {
        if (activeWaiters.delete(id)) resolve(true);
      }, TAB_ACTIVE_TIMEOUT_MS);
      activeWaiters.set(id, { resolve, timer });
      sendToExtension('tab-active?', { id });
    });

  // ---------- Media Session: перехватываем enterpictureinpicture ----------

  const origSetActionHandler = MediaSession.prototype.setActionHandler;
  let siteEnterHandler = null;

  MediaSession.prototype.setActionHandler = function patchedSetActionHandler(action, handler) {
    if (action === 'enterpictureinpicture') {
      // У сайта (YouTube и др.) может быть свой обработчик — запоминаем,
      // но наш остаётся главным, пока расширение включено.
      siteEnterHandler = handler;
      return;
    }
    return origSetActionHandler.call(this, action, handler);
  };

  function callSiteHandler(details, fallback = false) {
    if (typeof siteEnterHandler !== 'function') return;
    if (fallback) debug.siteFallbacks += 1;
    try {
      siteEnterHandler(details);
    } catch (_) {
      /* ignore */
    }
  }

  function onEnterPictureInPicture(details) {
    // autoCalls — число срабатываний авто-PiP (одно на скрытие вкладки, даже
    // если Chrome отказал и обработчик не вызвал).
    if (autoCountedGen !== visibilityGen) debug.autoCalls += 1;
    clearAutoPending();
    if (!state.enabled) {
      debug.lastAction = 'disabled-site-handler';
      callSiteHandler(details);
      return undefined;
    }
    if (document.visibilityState === 'visible') {
      debug.lastAction = 'auto-skip-visible';
      return undefined;
    }
    if (
      opening ||
      pipSession ||
      document.pictureInPictureElement ||
      (window.documentPictureInPicture && documentPictureInPicture.window)
    ) {
      // Наше окно уже открывается или открыто — сайту второй PiP не нужен.
      return undefined;
    }
    const video = pickVideo();
    if (!video) {
      debug.lastAction = 'auto-no-video';
      debug.lastError = 'no playing video when tab became hidden';
      callSiteHandler(details, true);
      return undefined;
    }
    debug.lastAction = 'enter-auto';
    enterAuto(details, video);
    return undefined;
  }

  // Регистрируем свой обработчик в обход перехвата.
  const registerAutoPiP = () => {
    try {
      origSetActionHandler.call(navigator.mediaSession, 'enterpictureinpicture', onEnterPictureInPicture);
      return true;
    } catch (_) {
      return false; // API недоступен (Chrome < 120)
    }
  };
  registerAutoPiP();

  // ---------- поиск видео ----------

  function collectVideos(root, out) {
    if (!root) return;
    try {
      if (root instanceof HTMLVideoElement) out.push(root);
      if (root.querySelectorAll) {
        root.querySelectorAll('video').forEach((video) => {
          if (!out.includes(video)) out.push(video);
        });
        root.querySelectorAll('*').forEach((element) => {
          if (element && element.shadowRoot) collectVideos(element.shadowRoot, out);
        });
      }
    } catch (_) {
      /* ignore */
    }
  }

  function allVideos() {
    const out = [];
    collectVideos(document, out);
    return out;
  }

  function isPlaying(video) {
    return !!video && !video.paused && !video.ended && video.readyState > 2;
  }

  function videoArea(video) {
    const rect = video.getBoundingClientRect();
    return Math.max(0, rect.width) * Math.max(0, rect.height);
  }

  function videoScore(video) {
    const audible = !video.muted && video.volume > 0 ? 1 : 0;
    const hasPicture = video.videoWidth > 0 && video.videoHeight > 0 ? 1 : 0;
    const connected = video.isConnected ? 1 : 0;
    return audible * 4 + hasPicture * 2 + connected * 2 + Math.min(1, videoArea(video) / 1e6);
  }

  function pickVideo() {
    const playing = allVideos().filter((video) => video.isConnected && video.parentNode && isPlaying(video));
    if (!playing.length) return null;
    playing.sort((a, b) => videoScore(b) - videoScore(a));
    return playing[0];
  }

  // ---------- защита от реакции сайта на скрытие вкладки ----------

  let hiddenAt = 0;
  let pipSession = null;
  let opening = false;
  let openingVideo = null;
  let visibilityGen = 0;
  let autoPendingTimer = 0;
  let autoPendingGen = -1;
  let autoCountedGen = -1;
  let autoIntentVideo = null;
  let blurAt = 0;
  const BLUR_PAUSE_GRACE_MS = 250;
  // Нативный PiP, открытый расширением (а не самим пользователем кнопкой Chrome).
  let nativeManaged = false;
  let nativeManual = false;
  let nativeVideo = null;

  function clearAutoPending() {
    if (autoPendingTimer) clearTimeout(autoPendingTimer);
    autoPendingTimer = 0;
    autoPendingGen = -1;
    autoIntentVideo = null;
  }

  // Chrome запускает авто-PiP только для видео со звуком (в пределах последних
  // 2 секунд). Проверка нужна, чтобы не глушить visibilitychange сайта для
  // заведомо «неподходящего» видео и записать причину отказа в debug.
  function audibleForAutoPip(video) {
    if (!video || video.muted || !(video.volume > 0)) return false;
    const decoded = video.webkitAudioDecodedByteCount;
    if (typeof decoded === 'number' && decoded <= 0) return false;
    return true;
  }

  // Пауза сайта, которую нельзя пропускать: вкладка скрыта, а видео либо
  // собирается уйти в авто-PiP, либо переносится в наше окно Document PiP,
  // либо уже в нём. Свои паузы (кнопка PiP, возврат на вкладку) помечены
  // userPaused/internalPause и проходят.
  function sitePauseProtected(video) {
    if (!video || !video.isConnected || video.ended) return false;
    if (document.visibilityState !== 'hidden') return false;
    const inPip = pipSession && pipSession.video === video && !pipSession.userPaused && !pipSession.internalPause;
    const openingNow = opening && openingVideo === video;
    const autoWanted = autoIntentVideo === video;
    return !!(inPip || openingNow || autoWanted);
  }

  const deferredPauses = new Map();
  function cancelDeferredPauses() {
    for (const timer of deferredPauses.values()) clearTimeout(timer);
    deferredPauses.clear();
  }

  // Сайт может поставить видео на паузу не только в visibilitychange, но и
  // раньше — в blur или setTimeout(0) при уходе с вкладки. Такую паузу
  // придерживаем на BLUR_PAUSE_GRACE_MS: если следом приходит
  // visibilitychange(hidden), её отменит защита авто-PiP (sitePauseProtected);
  // если вкладка осталась видимой (ушли в другое окно/приложение) — применим,
  // чтобы не менять поведение сайтов, ставящих паузу по blur.
  const origPause = HTMLMediaElement.prototype.pause;
  function deferSitePause(video) {
    if (deferredPauses.has(video)) return;
    debug.pausesDeferred += 1;
    const timer = setTimeout(() => {
      deferredPauses.delete(video);
      if (sitePauseProtected(video)) {
        debug.pausesIgnored += 1;
        return;
      }
      origPause.call(video);
    }, BLUR_PAUSE_GRACE_MS);
    deferredPauses.set(video, timer);
  }
  HTMLMediaElement.prototype.pause = function patchedPause() {
    try {
      if (this.isConnected && !this.ended) {
        if (document.visibilityState === 'hidden' && sitePauseProtected(this)) {
          debug.pausesIgnored += 1;
          return undefined;
        }
        if (state.enabled && !this.paused && Date.now() - blurAt < BLUR_PAUSE_GRACE_MS) {
          deferSitePause(this);
          return undefined;
        }
      }
    } catch (_) {
      /* ignore */
    }
    return origPause.call(this);
  };

  // capture-фаза на window: наш обработчик blur срабатывает раньше обработчика
  // сайта и успевает запомнить момент потери фокуса.
  window.addEventListener(
    'blur',
    () => {
      blurAt = Date.now();
    },
    true,
  );
  window.addEventListener(
    'focus',
    () => {
      blurAt = 0;
      cancelDeferredPauses();
    },
    true,
  );

  window.addEventListener(
    'visibilitychange',
    (event) => {
      visibilityGen += 1;
      clearAutoPending();
      if (document.visibilityState === 'hidden') {
        hiddenAt = Date.now();
        const ownNative = !!(nativeManaged && nativeVideo && document.pictureInPictureElement === nativeVideo);
        if (pipSession || ownNative) {
          // Наше окно PiP уже открыто — сайт не должен узнать о скрытии вкладки.
          event.stopImmediatePropagation();
          return;
        }
        // Чужой (пользовательский) PiP и выключенное расширение не трогаем.
        if (
          document.pictureInPictureElement ||
          (window.documentPictureInPicture && documentPictureInPicture.window) ||
          !state.enabled
        ) {
          return;
        }
        debug.autoCalls += 1;
        autoCountedGen = visibilityGen;
        const video = pickVideo();
        if (!video) {
          debug.lastAction = 'auto-no-video';
          debug.lastError = 'no playing video when tab became hidden';
          return;
        }
        if (video.muted) {
          debug.lastAction = 'auto-muted';
          debug.lastError = 'video is muted';
          return;
        }
        if (!(video.volume > 0)) {
          debug.lastAction = 'auto-volume-zero';
          debug.lastError = 'video volume is 0';
          return;
        }
        if (!audibleForAutoPip(video)) {
          debug.lastAction = 'auto-no-audio';
          debug.lastError = 'video has no decoded audio';
          return;
        }
        // Собираемся открыть авто-PiP. Не отдаём сайту visibilitychange(hidden),
        // иначе он успеет поставить видео на паузу до вызова обработчика Chrome.
        event.stopImmediatePropagation();
        debug.lastAction = 'auto-requested';
        debug.lastError = '';
        autoIntentVideo = video;
        const gen = visibilityGen;
        autoPendingGen = gen;
        autoPendingTimer = setTimeout(() => {
          autoPendingTimer = 0;
          if (autoPendingGen !== gen) return;
          autoPendingGen = -1;
          autoIntentVideo = null;
          if (document.visibilityState !== 'hidden' || visibilityGen !== gen) return;
          if (pipSession || opening || nativeManaged) return;
          if (document.pictureInPictureElement) return;
          if (window.documentPictureInPicture && documentPictureInPicture.window) return;
          if (debug.lastAction !== 'auto-requested') return;
          // Chrome не вызвал обработчик enterpictureinpicture: обычно нет
          // разрешения/MEI, либо видео не прошло проверку звука Chrome.
          // Расширение не смогло открыть PiP — отдаём событие обработчику сайта.
          debug.lastAction = 'auto-no-handler';
          debug.lastError = 'Chrome did not request auto-PiP (permission, MEI or audio eligibility)';
          callSiteHandler({ action: 'enterpictureinpicture' }, true);
        }, 1500);
        return;
      }
      // Вернулись на вкладку: авто-PiP закрывается, ручной (кнопкой ⧉) остаётся.
      cancelDeferredPauses();
      if (pipSession) {
        if (!pipSession.manual) pipSession.win.close();
      } else if (nativeManaged && !nativeManual && document.pictureInPictureElement === nativeVideo) {
        // Нативное авто-PiP Chrome закрывает сам при возврате на вкладку.
        // Синхронный вызов exitPictureInPicture() прямо внутри visibilitychange
        // ломает это закрытие (промис зависает, окно остаётся) — поэтому
        // ждём и закрываем сами только если Chrome не справился.
        setTimeout(() => {
          if (nativeManaged && !nativeManual && document.pictureInPictureElement === nativeVideo) {
            debug.lastAction = 'exit-native-on-visible';
            document.exitPictureInPicture().catch((error) => {
              debug.lastAction = 'exit-native-failed';
              debug.lastError = String((error && error.message) || error);
            });
          }
        }, 150);
      }
    },
    true,
  );

  // ---------- стандартное окно Chrome (fallback и режим «нативный») ----------

  async function openNative(video, manual = false, gen = null) {
    if (!video || !video.isConnected) return false;
    const wasDisabled = video.disablePictureInPicture;
    try {
      if (wasDisabled) video.disablePictureInPicture = false;
      await video.requestPictureInPicture();
    } catch (error) {
      debug.lastAction = 'native-failed';
      debug.lastError = String((error && error.message) || error);
      if (wasDisabled) video.disablePictureInPicture = true;
      return false;
    }
    if (!manual && (visibilityGen !== gen || document.visibilityState !== 'hidden')) {
      // Пользователь успел вернуться на вкладку, пока нативное окно открывалось.
      debug.lastAction = 'native-fast-return-exit';
      document.exitPictureInPicture().catch(() => {});
      if (wasDisabled) video.disablePictureInPicture = true;
      return false;
    }
    if (document.pictureInPictureElement !== video) {
      if (wasDisabled) video.disablePictureInPicture = true;
      return false;
    }

    nativeManaged = true;
    nativeManual = manual;
    nativeVideo = video;
    hideHover();

    // В нативном окне кнопка паузы неотличима от паузы сайта: возвращаем
    // воспроизведение, только если сайт поставил паузу сразу после скрытия
    // вкладки, и не больше одного раза за сеанс — паузу пользователя не трогаем.
    let resumeTimer = 0;
    let resumeUsed = false;
    const onPause = () => {
      if (resumeUsed || video.ended || Date.now() - hiddenAt > 500) return;
      resumeUsed = true;
      resumeTimer = setTimeout(() => {
        resumeTimer = 0;
        if (nativeManaged && document.pictureInPictureElement === video && video.paused && !video.ended) {
          video.play().catch(() => {});
        }
      }, 0);
    };
    const onLeave = () => {
      if (resumeTimer) clearTimeout(resumeTimer);
      video.removeEventListener('pause', onPause);
      // Запрет сайта на PiP снимался только на время запуска — возвращаем его.
      if (wasDisabled) video.disablePictureInPicture = true;
      if (nativeVideo === video) {
        nativeManaged = false;
        nativeManual = false;
        nativeVideo = null;
      }
    };
    video.addEventListener('pause', onPause);
    video.addEventListener('leavepictureinpicture', onLeave, { once: true });
    return true;
  }

  // ---------- своё окно Document Picture-in-Picture ----------

  const PIP_CSS = `
    html, body {
      margin: 0; height: 100%; background: #000; overflow: hidden;
      font-family: system-ui, -apple-system, "Segoe UI", sans-serif;
      color: #fff; user-select: none;
    }
    video {
      position: absolute !important; inset: 0 !important; left: 0 !important; top: 0 !important;
      right: auto !important; bottom: auto !important;
      width: 100% !important; height: 100% !important;
      max-width: none !important; max-height: none !important;
      min-width: 0 !important; min-height: 0 !important;
      margin: 0 !important; padding: 0 !important;
      transform: none !important; object-fit: contain !important; background: #000 !important;
    }
    .yp-bar {
      position: absolute; left: 0; right: 0; bottom: 0;
      padding: 10px 12px 12px; display: flex; flex-direction: column; gap: 6px;
      background: linear-gradient(transparent, rgba(0, 0, 0, .82));
      transition: opacity .25s;
    }
    .yp-title {
      position: absolute; left: 0; top: 0; right: 0;
      padding: 10px 12px 24px; font-size: 14px; font-weight: 600;
      background: linear-gradient(rgba(0, 0, 0, .78), transparent);
      white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
      transition: opacity .25s; pointer-events: none;
    }
    .yp-idle .yp-bar, .yp-idle .yp-title { opacity: 0; }
    .yp-idle .yp-bar { pointer-events: none; }
    .yp-idle { cursor: none; }
    .yp-row { display: flex; align-items: center; gap: 6px; }
    .yp-spacer { flex: 1; }
    .yp-bar button {
      background: rgba(255, 255, 255, .14); border: 0; color: #fff; border-radius: 6px;
      padding: 5px 9px; font-size: 13px; line-height: 1.2; cursor: pointer; min-width: 34px;
    }
    .yp-bar button:hover { background: rgba(255, 255, 255, .3); }
    .yp-bar input[type=range] { width: 100%; margin: 0; accent-color: #fff; cursor: pointer; }
    .yp-volwrap { position: relative; display: flex; }
    .yp-volpop {
      position: absolute; left: 50%; bottom: 100%; transform: translateX(-50%);
      padding: 0 0 6px; display: none;
    }
    .yp-volwrap:hover .yp-volpop, .yp-volwrap:focus-within .yp-volpop { display: block; }
    .yp-bar button:focus-visible, .yp-bar input:focus-visible { outline: 2px solid #fff; outline-offset: 1px; }
    .yp-volpop-box { background: rgba(20, 22, 28, .94); border-radius: 6px; padding: 10px 6px; display: flex; }
    input.yp-vol {
      writing-mode: vertical-lr; direction: rtl; width: 16px; height: 90px; margin: 0; accent-color: #fff;
    }
  `;

  function makeEl(doc, tag, attrs = {}, ...children) {
    const el = doc.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) {
      if (key === 'text') el.textContent = value;
      else if (key === 'class') el.className = value;
      else if (key.startsWith('on') && typeof value === 'function') el.addEventListener(key.slice(2), value);
      else el.setAttribute(key, value);
    }
    children.forEach((child) => el.append(child));
    return el;
  }

  async function openCustom(rawVideo, manual) {
    if (opening || pipSession || document.pictureInPictureElement) return false;
    if (window.documentPictureInPicture && documentPictureInPicture.window) return false;
    if (!rawVideo || !rawVideo.isConnected || !rawVideo.parentNode) return false;
    const video = rawVideo;

    let win = null;
    const gen = visibilityGen;
    opening = true;
    openingVideo = video;
    try {
      if (!manual) {
        if (document.visibilityState !== 'hidden') return false;
        if (await isTabStillActive()) {
          debug.lastAction = 'auto-skip-tab-active';
          debug.lastError = 'tab is still active or bridge did not answer';
          return false;
        }
        if (pipSession || document.pictureInPictureElement || opening !== true) return false;
        if (visibilityGen !== gen || document.visibilityState !== 'hidden') return false;
        if (!video.isConnected || !video.parentNode) return false;
        if (window.documentPictureInPicture && documentPictureInPicture.window) return false;
      }

      if (state.mode === 'native' || !window.documentPictureInPicture) {
        return await openNative(video, manual, gen);
      }

      const rect = video.getBoundingClientRect();
      const width = Math.max(380, Math.min(720, Math.round(rect.width || 480)));
      const ratio =
        video.videoWidth && video.videoHeight
          ? video.videoHeight / video.videoWidth
          : rect.width && rect.height
            ? rect.height / rect.width
            : 9 / 16;
      const savedOk = state.savedSize && state.savedSize.width >= 380 && state.savedSize.height >= 200;
      const size = savedOk ? state.savedSize : { width, height: Math.max(220, Math.round(width * ratio)) };

      try {
        win = await documentPictureInPicture.requestWindow(size);
      } catch (error) {
        debug.lastAction = 'doc-pip-failed-native-fallback';
        debug.lastError = String((error && error.message) || error);
        if (!manual && (visibilityGen !== gen || document.visibilityState !== 'hidden')) return false;
        if (pipSession || document.pictureInPictureElement) return false;
        if (window.documentPictureInPicture && documentPictureInPicture.window) return false;
        return await openNative(video, manual, gen);
      }
      if (!manual && (visibilityGen !== gen || document.visibilityState !== 'hidden')) {
        win.close();
        win = null;
        return false;
      }
      if (
        pipSession ||
        document.pictureInPictureElement ||
        (window.documentPictureInPicture && documentPictureInPicture.window && documentPictureInPicture.window !== win)
      ) {
        win.close();
        win = null;
        return false;
      }
      if (!video.isConnected || !video.parentNode) {
        win.close();
        win = null;
        return false;
      }
    } finally {
      opening = false;
      if (openingVideo === video) openingVideo = null;
    }
    if (!win) return false;

    const doc = win.document;
    doc.title = 'PiP';
    // Метка нашего окна: по ней мост (bridge.js) отличает наше окно PiP от
    // чужого Document PiP, открытого самой страницей.
    doc.documentElement.setAttribute('data-auto-pip', '1');
    const style = doc.createElement('style');
    style.textContent = PIP_CSS;
    (doc.head || doc.documentElement).append(style);

    const wasPlaying = !video.paused;
    let wantPlay = wasPlaying;
    let userPaused = false;
    let moving = true;
    const settle = () => setTimeout(() => (moving = false), 150);

    const trackPlay = () => {
      if (!moving) wantPlay = true;
    };
    const trackPause = () => {
      if (moving) return;
      if (!userPaused && !video.ended) {
        // Сайт поставил паузу из-за ухода видео/скрытия вкладки — возвращаем.
        setTimeout(() => {
          if (pipSession && pipSession.video === video && video.paused && !userPaused && !video.ended) {
            video.play().catch(() => {});
          }
        }, 0);
        return;
      }
      wantPlay = false;
    };
    const trackEnded = () => {
      wantPlay = false;
    };
    video.addEventListener('play', trackPlay);
    video.addEventListener('pause', trackPause);
    video.addEventListener('ended', trackEnded);

    const saved = {
      style: video.getAttribute('style'),
      controls: video.controls,
      parent: video.parentNode,
      next: video.nextSibling,
    };
    const placeholder = document.createComment('auto-pip-placeholder');

    // ---- элементы управления ----
    const playBtn = makeEl(doc, 'button', { text: '❚❚', title: 'Пауза / плей (Пробел)', 'aria-label': 'Пауза / плей' });
    const speedBtn = makeEl(doc, 'button', { text: '1×', title: 'Скорость (клик или < >)', 'aria-label': 'Скорость воспроизведения' });
    const seek = makeEl(doc, 'input', { type: 'range', min: '0', max: '1000', value: '0', title: 'Перемотка', 'aria-label': 'Перемотка' });
    let seeking = false;
    const muteBtn = makeEl(doc, 'button', { text: '🔊', title: 'Звук (M)', 'aria-label': 'Выключить или включить звук' });
    const vol = makeEl(doc, 'input', {
      type: 'range',
      min: '0',
      max: '100',
      value: '100',
      class: 'yp-vol',
      title: 'Громкость (↑ ↓)',
      'aria-label': 'Громкость',
    });

    muteBtn.addEventListener('click', () => {
      video.muted = !video.muted;
    });
    vol.addEventListener('input', () => {
      video.volume = Number(vol.value) / 100;
      if (video.muted && video.volume > 0) video.muted = false;
    });

    const togglePlay = () => {
      userPaused = !video.paused;
      return video.paused ? video.play().catch(() => {}) : video.pause();
    };
    const skip = (seconds) => {
      if (Number.isFinite(video.duration)) {
        video.currentTime = Math.max(0, Math.min(video.duration, video.currentTime + seconds));
      }
    };
    const setSpeed = (direction) => {
      let index = SPEEDS.findIndex((s) => Math.abs(s - video.playbackRate) < 0.01);
      if (index < 0) index = SPEEDS.indexOf(1);
      video.playbackRate = SPEEDS[(index + direction + SPEEDS.length) % SPEEDS.length];
    };

    const focusTab = () => sendToExtension('focus-tab');

    const toggleFs = () => {
      focusTab();
      win.close();
      setTimeout(() => {
        if (document.fullscreenElement) return;
        video.requestFullscreen().catch(() => {
          // Если Chrome не дал включить полный экран сразу — ждём один клик/
          // клавишу на странице, но не дольше 2 с, чтобы не оставлять «мину».
          let done = false;
          const cleanup = () => {
            clearTimeout(timer);
            ['pointerdown', 'keydown'].forEach((ev) => document.removeEventListener(ev, onUser, true));
          };
          const onUser = () => {
            if (done) return;
            done = true;
            cleanup();
            if (!document.fullscreenElement) video.requestFullscreen().catch(() => {});
          };
          const timer = setTimeout(() => {
            done = true;
            cleanup();
          }, 2000);
          ['pointerdown', 'keydown'].forEach((ev) => document.addEventListener(ev, onUser, true));
        });
      }, 150);
    };
    const backToTab = () => {
      focusTab();
      win.close();
    };

    playBtn.addEventListener('click', togglePlay);
    speedBtn.addEventListener('click', () => setSpeed(1));
    seek.addEventListener('input', () => {
      seeking = true;
      if (Number.isFinite(video.duration)) {
        video.currentTime = (Number(seek.value) / 1000) * video.duration;
      }
    });
    seek.addEventListener('change', () => {
      seeking = false;
    });

    const bar = makeEl(
      doc,
      'div',
      { class: 'yp-bar', role: 'group', 'aria-label': 'Управление видео' },
      seek,
      makeEl(
        doc,
        'div',
        { class: 'yp-row' },
        makeEl(doc, 'button', { text: '−10', title: 'Назад на 10 с', 'aria-label': 'Назад на 10 секунд', onclick: () => skip(-10) }),
        playBtn,
        makeEl(doc, 'button', { text: '+10', title: 'Вперёд на 10 с', 'aria-label': 'Вперёд на 10 секунд', onclick: () => skip(10) }),
        speedBtn,
        makeEl(
          doc,
          'div',
          { class: 'yp-volwrap' },
          muteBtn,
          makeEl(doc, 'div', { class: 'yp-volpop' }, makeEl(doc, 'div', { class: 'yp-volpop-box' }, vol)),
        ),
        makeEl(doc, 'div', { class: 'yp-spacer' }),
        makeEl(doc, 'button', { text: '⛶', title: 'Во весь экран (F)', 'aria-label': 'Во весь экран', onclick: toggleFs }),
        makeEl(doc, 'button', { text: '↩', title: 'Назад на вкладку', 'aria-label': 'Назад на вкладку', onclick: backToTab }),
        makeEl(doc, 'button', { text: '✕', title: 'Закрыть (видео продолжит играть)', 'aria-label': 'Закрыть окно', onclick: () => win.close() }),
      ),
    );

    const titleEl = makeEl(doc, 'div', { class: 'yp-title' });
    const updateTitle = () => {
      const metadata = navigator.mediaSession && navigator.mediaSession.metadata;
      titleEl.textContent = (metadata && metadata.title) || document.title || '';
    };
    updateTitle();

    // ---- переносим настоящее <video> в окно PiP ----
    try {
      saved.parent.insertBefore(placeholder, video);
      video.controls = false;
      video.style.cssText = '';
      const body = doc.body || doc.documentElement;
      body.append(video, titleEl, bar);
    } catch (error) {
      debug.lastAction = 'move-video-failed';
      debug.lastError = String((error && error.message) || error);
      if (placeholder.parentNode) placeholder.remove();
      if (saved.parent && saved.parent.isConnected && video.parentNode !== saved.parent) {
        const next = saved.next && saved.next.parentNode === saved.parent ? saved.next : null;
        saved.parent.insertBefore(video, next);
      }
      if (saved.style === null) video.removeAttribute('style');
      else video.setAttribute('style', saved.style);
      video.controls = saved.controls;
      try {
        win.close();
      } catch (_) {
        /* ignore */
      }
      return false;
    }
    if (wasPlaying && video.paused) video.play().catch(() => {});
    settle();

    const sync = () => {
      playBtn.textContent = video.paused ? '▶' : '❚❚';
      speedBtn.textContent = `${Number(video.playbackRate.toFixed(2))}×`;
      muteBtn.textContent = video.muted || video.volume === 0 ? '🔇' : '🔊';
      vol.value = String(video.muted ? 0 : Math.round(video.volume * 100));
      if (!seeking && Number.isFinite(video.duration) && video.duration > 0) {
        seek.value = String(Math.round((video.currentTime / video.duration) * 1000));
      }
    };
    const syncEvents = ['play', 'pause', 'ratechange', 'timeupdate', 'durationchange', 'volumechange'];
    syncEvents.forEach((ev) => video.addEventListener(ev, sync));
    sync();

    // Видео закончилось и ничего нового не запустилось — закрываем окно.
    // Ручную паузу не считаем окончанием.
    let stopTimer = 0;
    const armStop = () => {
      clearTimeout(stopTimer);
      if (!manual && video.ended) {
        stopTimer = setTimeout(() => win.close(), AUTO_CLOSE_AFTER_END_MS);
      }
    };
    const stopEvents = ['play', 'playing', 'ended'];
    stopEvents.forEach((ev) => video.addEventListener(ev, armStop));
    armStop();

    // ---- мышь и клавиатура в окне PiP ----
    let clickTimer = 0;
    let singleFired = false;
    const onVideoClick = (event) => {
      if (event.detail > 1) return;
      singleFired = false;
      clearTimeout(clickTimer);
      clickTimer = setTimeout(() => {
        clickTimer = 0;
        singleFired = true;
        togglePlay();
      }, 300);
    };
    const onVideoDblClick = () => {
      if (clickTimer) {
        clearTimeout(clickTimer);
        clickTimer = 0;
      } else if (singleFired) {
        // Первый клик уже успел переключить play/pause (порог ОС больше
        // нашей задержки) — возвращаем как было перед полным экраном.
        togglePlay();
      }
      singleFired = false;
      toggleFs();
    };
    video.addEventListener('click', onVideoClick);
    video.addEventListener('dblclick', onVideoDblClick);
    doc.addEventListener(
      'pointerdown',
      (event) => {
        if (event.target !== video && clickTimer) {
          clearTimeout(clickTimer);
          clickTimer = 0;
          singleFired = false;
        }
      },
      true,
    );
    doc.body.classList.add('yp-idle');
    let idleTimer = 0;
    const wake = () => {
      updateTitle();
      doc.body.classList.remove('yp-idle');
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => doc.body.classList.add('yp-idle'), IDLE_HIDE_MS);
    };
    doc.addEventListener('mousemove', wake);
    ['pointerdown', 'mousedown', 'touchstart'].forEach((ev) => doc.addEventListener(ev, wake, { passive: true }));
    doc.addEventListener('mousedown', () => win.focus());
    wake();

    win.addEventListener('keydown', (event) => {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      wake();
      const target = event.target;
      if (target && /^(INPUT|BUTTON|TEXTAREA|SELECT)$/.test(target.tagName)) {
        if (event.key === ' ' || event.key === 'Enter' || event.key.startsWith('Arrow')) return;
      }
      const step = event.shiftKey ? 10 : 5;
      const code = event.code;
      if (event.key === ' ' || code === 'KeyK') togglePlay();
      else if (event.key === 'ArrowLeft') skip(-step);
      else if (event.key === 'ArrowRight') skip(step);
      else if (event.key === 'ArrowUp') video.volume = Math.min(1, video.volume + 0.05);
      else if (event.key === 'ArrowDown') video.volume = Math.max(0, video.volume - 0.05);
      else if (code === 'KeyF') toggleFs();
      else if (code === 'KeyM') video.muted = !video.muted;
      else if (code === 'Period') setSpeed(1);
      else if (code === 'Comma') setSpeed(-1);
      else return;
      event.preventDefault();
    });

    // ---- закрытие: возвращаем видео обратно в страницу ----
    // Размер сохраняем, пока окно ещё открыто: в pagehide postMessage доходит до
    // моста уже после закрытия окна (documentPictureInPicture.window === null),
    // и гейт моста его отбрасывает. Поэтому отправляем на resize (сразу и
    // добором после паузы, с запасом к лимиту моста 1.5 с), а pagehide оставлен
    // как best-effort.
    let lastSize = null;
    let sizeTimer = 0;
    let lastSizeSentAt = 0;
    const readSize = () => {
      if (!doc.fullscreenElement && win.innerWidth > 0 && win.innerHeight > 0) {
        lastSize = { width: win.innerWidth, height: win.innerHeight };
      }
    };
    const sendSizeNow = () => {
      if (!lastSize) return;
      lastSizeSentAt = Date.now();
      state.savedSize = lastSize;
      sendToExtension('save-size', lastSize);
    };
    const scheduleSizeSave = () => {
      clearTimeout(sizeTimer);
      const wait = Math.max(200, 1600 - (Date.now() - lastSizeSentAt));
      sizeTimer = setTimeout(() => {
        sizeTimer = 0;
        if (!lastSize) return;
        if (Date.now() - lastSizeSentAt < 1500) {
          scheduleSizeSave();
          return;
        }
        sendSizeNow();
      }, wait);
    };
    win.addEventListener('resize', () => {
      if (doc.fullscreenElement || win.innerWidth <= 0 || win.innerHeight <= 0) return;
      lastSize = { width: win.innerWidth, height: win.innerHeight };
      if (Date.now() - lastSizeSentAt >= 1600) sendSizeNow();
      else scheduleSizeSave();
    });
    readSize();

    const session = {
      win,
      video,
      manual,
      internalPause: false,
      get userPaused() {
        return userPaused;
      },
    };
    pipSession = session;

    win.addEventListener('pagehide', () => {
      if (pipSession !== session) return;
      pipSession = null;
      if (lastSize) {
        state.savedSize = lastSize;
        sendToExtension('save-size', lastSize);
      }
      clearTimeout(sizeTimer);
      clearTimeout(idleTimer);
      clearTimeout(stopTimer);
      clearTimeout(clickTimer);
      stopEvents.forEach((ev) => video.removeEventListener(ev, armStop));
      syncEvents.forEach((ev) => video.removeEventListener(ev, sync));
      video.removeEventListener('click', onVideoClick);
      video.removeEventListener('dblclick', onVideoDblClick);

      moving = true;
      const shouldPlay = wantPlay && !video.ended && !userPaused;
      video.removeEventListener('play', trackPlay);
      video.removeEventListener('pause', trackPause);
      video.removeEventListener('ended', trackEnded);

      if (placeholder.parentNode) {
        placeholder.parentNode.insertBefore(video, placeholder);
      } else if (saved.parent && saved.parent.isConnected) {
        const next = saved.next && saved.next.parentNode === saved.parent ? saved.next : null;
        saved.parent.insertBefore(video, next);
      } else {
        (document.body || document.documentElement).append(video);
      }
      placeholder.remove();
      if (saved.style === null) video.removeAttribute('style');
      else video.setAttribute('style', saved.style);
      video.controls = saved.controls;

      if (shouldPlay && video.paused) video.play().catch(() => {});
      else if (!shouldPlay && !video.paused) {
        session.internalPause = true;
        video.pause();
        session.internalPause = false;
      }
    });

    hideHover();
    try {
      win.focus();
    } catch (_) {
      /* ignore */
    }
    return true;
  }

  // ---------- авто-запуск при уходе с вкладки ----------

  async function enterAuto(details, presetVideo) {
    if (opening || pipSession || document.pictureInPictureElement) return false;
    if (window.documentPictureInPicture && documentPictureInPicture.window) return false;
    if (document.visibilityState === 'visible') {
      debug.lastAction = 'auto-skip-visible';
      return false;
    }

    const video = presetVideo || pickVideo();
    if (!video) {
      debug.lastAction = 'auto-no-video';
      debug.lastError = 'no playing video when tab became hidden';
      return false;
    }
    debug.lastAction = 'auto-open';
    const opened = await openCustom(video, false);
    if (!opened && document.visibilityState === 'hidden' && debug.lastAction !== 'auto-skip-tab-active') {
      // Расширение не смогло открыть PiP — отдаём событие обработчику сайта.
      callSiteHandler(details, true);
    }
    return opened;
  }

  // ---------- кнопка ⧉ при наведении на видео ----------

  let hoverHost = null;
  let hoverBtn = null;
  let hoverVideo = null;
  let hoverHideTimer = 0;
  let hoverTimer = 0;
  let lastHoverRun = 0;
  let lastX = 0;
  let lastY = 0;
  const HOVER_THROTTLE_MS = 100;

  function hideHover(reason = '') {
    clearTimeout(hoverHideTimer);
    hoverHideTimer = 0;
    if (hoverHost && hoverHost.style.display !== 'none') {
      debug.hoverHides += 1;
      if (reason) debug.lastHover = 'hide:' + reason;
    }
    if (hoverHost) hoverHost.style.display = 'none';
    hoverVideo = null;
  }

  function ensureHoverButton() {
    if (hoverBtn) return;
    hoverHost = document.createElement('div');
    hoverHost.style.cssText =
      'all:initial;position:fixed;z-index:2147483647;left:0;top:0;display:none;pointer-events:auto;';
    const root = hoverHost.attachShadow({ mode: 'closed' });
    const st = document.createElement('style');
    st.textContent = `
      button {
        all: initial; box-sizing: border-box; width: 34px; height: 34px;
        display: flex; align-items: center; justify-content: center;
        background: rgba(20, 22, 28, .8); color: #fff; border-radius: 8px;
        cursor: pointer; font: 16px system-ui, sans-serif;
        box-shadow: 0 2px 8px rgba(0, 0, 0, .45);
      }
      button:hover { background: rgba(60, 64, 78, .95); }
    `;
    hoverBtn = document.createElement('button');
    hoverBtn.type = 'button';
    hoverBtn.textContent = '⧉';
    hoverBtn.title = 'Картинка в картинке';
    hoverBtn.setAttribute('aria-label', 'Открыть картинку в картинке');
    const swallow = (event) => {
      event.stopPropagation();
      event.preventDefault();
    };
    // На pointerdown только останавливаем всплытие: preventDefault здесь
    // отменил бы последующий click по кнопке.
    hoverBtn.addEventListener('pointerdown', (event) => event.stopPropagation());
    ['mousedown', 'mouseup', 'dblclick', 'contextmenu'].forEach((type) => {
      hoverBtn.addEventListener(type, swallow);
    });
    hoverBtn.addEventListener('click', (event) => {
      swallow(event);
      const video = hoverVideo;
      hideHover();
      if (video && video.isConnected && video.parentNode) openCustom(video, true);
    });
    root.append(st, hoverBtn);
    (document.documentElement || document.body).append(hoverHost);
  }

  function videosNearPointer() {
    const light = Array.from(document.querySelectorAll('video'));
    if (light.length) return light;
    // Страницы, где <video> живёт только в shadow DOM: ищем по shadowRoot,
    // но только если в обычном DOM видео нет (не нагружаем обычные сайты).
    const shadow = [];
    const walk = (root) => {
      try {
        root.querySelectorAll('*').forEach((element) => {
          if (!element || !element.shadowRoot) return;
          element.shadowRoot.querySelectorAll('video').forEach((video) => {
            if (!shadow.includes(video)) shadow.push(video);
          });
          walk(element.shadowRoot);
        });
      } catch (_) {
        /* ignore */
      }
    };
    walk(document);
    return shadow;
  }

  function updateHover() {
    if (!state.hoverButton) return hideHover('setting-off');
    if (pipSession || document.pictureInPictureElement || document.fullscreenElement) return hideHover('pip-active');
    if (hoverVideo && !hoverVideo.isConnected) hideHover('video-gone');

    let best = null;
    let bestArea = Infinity;
    for (const video of videosNearPointer()) {
      if (!video.isConnected) continue;
      const rect = video.getBoundingClientRect();
      if (rect.width < MIN_VIDEO_WIDTH || rect.height < MIN_VIDEO_HEIGHT) continue;
      if (lastX < rect.left || lastX > rect.right || lastY < rect.top || lastY > rect.bottom) continue;
      const area = rect.width * rect.height;
      if (area < bestArea) {
        best = video;
        bestArea = area;
      }
    }

    if (!best) {
      debug.lastHover = 'no-video-at-point';
      if (hoverVideo && !hoverHideTimer) {
        hoverHideTimer = setTimeout(() => {
          hoverHideTimer = 0;
          hideHover('mouse-moved-away');
        }, 350);
      }
      return;
    }

    clearTimeout(hoverHideTimer);
    hoverHideTimer = 0;
    ensureHoverButton();
    hoverVideo = best;
    debug.hoverShows += 1;
    debug.lastHover = `show@${Math.round(lastX)},${Math.round(lastY)}`;
    const rect = best.getBoundingClientRect();
    const left = Math.max(4, Math.min(rect.right - 42, window.innerWidth - 42));
    const top = Math.max(4, Math.min(rect.top + 8, window.innerHeight - 42));
    hoverHost.style.left = `${left}px`;
    hoverHost.style.top = `${top}px`;
    hoverHost.style.display = 'block';
  }

  document.addEventListener(
    'mousemove',
    (event) => {
      if (!state.hoverButton) return;
      if (pipSession || document.pictureInPictureElement || document.fullscreenElement) {
        if (hoverVideo) hideHover();
        return;
      }
      lastX = event.clientX;
      lastY = event.clientY;
      if (hoverTimer) return;
      const wait = Math.max(0, HOVER_THROTTLE_MS - (performance.now() - lastHoverRun));
      hoverTimer = setTimeout(() => {
        hoverTimer = 0;
        lastHoverRun = performance.now();
        updateHover();
      }, wait);
    },
    { capture: true, passive: true },
  );

  document.addEventListener(
    'fullscreenchange',
    () => {
      if (document.fullscreenElement) hideHover();
    },
    true,
  );

  document.addEventListener(
    'scroll',
    () => {
      if (hoverVideo) hideHover();
    },
    { capture: true, passive: true },
  );

  document.addEventListener('mouseleave', (event) => {
    if (!event.relatedTarget) hideHover('mouseleave-doc');
  });
  window.addEventListener('blur', () => hideHover('window-blur'));

  // Просим мост прислать настройки ещё раз (на случай, если его первый init
  // пришёл раньше, чем мы установили слушатель).
  sendToExtension('ready');

  // Сообщаем странице/расширению, что скрипт готов (для отладки в консоли).
  // Только чтение состояния: открыть PiP через страницу нельзя.
  window.__autoPip = {
    version: '0.1.0',
    getState: () => ({ ...state, pip: !!pipSession, native: !!document.pictureInPictureElement, debug: { ...debug } }),
  };
})();
