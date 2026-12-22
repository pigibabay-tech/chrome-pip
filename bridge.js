// Изолированный мир расширения: связывает страницу (pip.js) с chrome.* API.
// Страница не имеет доступа к API расширения, поэтому общается через postMessage.
(() => {
  'use strict';

  const MSG_PAGE = 'auto-pip-page';
  const MSG_EXT = 'auto-pip-ext';
  const DEFAULTS = {
    enabled: true,
    mode: 'custom',
    hoverButton: true,
  };
  const SIZE_KEY = 'pipSize';
  const MIN_WIDTH = 380;
  const MIN_HEIGHT = 200;
  const FOCUS_RATE_LIMIT_MS = 1500;
  const SIZE_RATE_LIMIT_MS = 1500;

  const toPage = (type, payload = {}) => {
    try {
      window.postMessage({ source: MSG_EXT, type, ...payload }, '*');
    } catch (_) {
      /* страница закрывается */
    }
  };

  const settingsFrom = (s) => ({
    enabled: s.enabled !== false,
    mode: s.mode === 'native' ? 'native' : 'custom',
    hoverButton: s.hoverButton !== false,
  });

  const validSize = (size) => {
    if (!size || typeof size !== 'object') return null;
    const width = Number(size.width);
    const height = Number(size.height);
    if (!Number.isFinite(width) || !Number.isFinite(height)) return null;
    if (width < MIN_WIDTH || height < MIN_HEIGHT || width > 4000 || height > 4000) return null;
    return { width: Math.round(width), height: Math.round(height) };
  };

  const sendState = async () => {
    try {
      const stored = await chrome.storage.local.get({ ...DEFAULTS, [SIZE_KEY]: null });
      toPage('init', { settings: settingsFrom(stored), size: validSize(stored[SIZE_KEY]) });
    } catch (_) {
      // Не навязываем странице DEFAULTS (например, enabled=true), если storage
      // временно недоступен: пусть остаются прежние настройки страницы.
      toPage('init', { settings: null, size: null });
    }
  };

  sendState();

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.enabled || changes.mode || changes.hoverButton) {
      chrome.storage.local.get({ ...DEFAULTS }).then(
        (stored) => toPage('settings', { settings: settingsFrom(stored) }),
        () => {},
      );
    }
    if (changes[SIZE_KEY]) {
      toPage('pip-size', { size: validSize(changes[SIZE_KEY].newValue) });
    }
  });

  let lastFocusRequest = 0;
  let lastSizeSave = 0;
  let lastReady = 0;
  let pendingTabActive = null;

  const requestTabActive = () => {
    if (!pendingTabActive) {
      pendingTabActive = chrome.runtime
        .sendMessage({ type: 'tab-active' })
        .then(
          (response) => (response ? response.active !== false : true),
          () => true,
        )
        .finally(() => {
          pendingTabActive = null;
        });
    }
    return pendingTabActive;
  };

  const hasOpenPipWindow = () => {
    try {
      const win = window.documentPictureInPicture && documentPictureInPicture.window;
      if (!win) return false;
      const doc = win.document;
      // Только наше окно PiP: pip.js помечает свой документ атрибутом
      // data-auto-pip. Чужое Document PiP-окно, открытое страницей, не считается.
      return !!(doc && doc.documentElement && doc.documentElement.hasAttribute('data-auto-pip'));
    } catch (_) {
      return false;
    }
  };

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== MSG_PAGE) return;

    if (data.type === 'ready') {
      const now = Date.now();
      if (now - lastReady < 500) return;
      lastReady = now;
      sendState();
      return;
    }

    if (data.type === 'tab-active?') {
      const id = data.id;
      requestTabActive().then((active) => toPage('tab-active', { id, active }));
      return;
    }

    if (data.type === 'focus-tab') {
      // Принимаем только пока открыто наше окно PiP: иначе любой скрипт
      // страницы мог бы переключать вкладку по своему желанию.
      if (!hasOpenPipWindow()) return;
      const now = Date.now();
      if (now - lastFocusRequest < FOCUS_RATE_LIMIT_MS) return;
      lastFocusRequest = now;
      chrome.runtime.sendMessage({ type: 'focus-tab' }).catch(() => {});
      return;
    }

    if (data.type === 'save-size') {
      // Размер окна сохраняем только от открытого окна PiP, а не по запросу
      // произвольного скрипта страницы.
      if (!hasOpenPipWindow()) return;
      const now = Date.now();
      if (now - lastSizeSave < SIZE_RATE_LIMIT_MS) return;
      const size = validSize({ width: data.width, height: data.height });
      if (!size) return;
      lastSizeSave = now;
      chrome.storage.local.set({ [SIZE_KEY]: size }).catch(() => {});
    }
  });
})();
