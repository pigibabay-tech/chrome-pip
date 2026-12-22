// Служебный скрипт расширения: отвечает странице на вопросы о вкладке
// и умеет вернуть пользователя на вкладку с видео (кнопка «назад на вкладку»).

const FOCUS_RETRY_LIMIT = 5;
const FOCUS_RETRY_DELAY_MS = 120;
const RETRYABLE_FOCUS_ERROR = /cannot be edited|dragging|drag/i;

async function focusTab(tab, attempt = 0) {
  try {
    await chrome.windows.update(tab.windowId, { focused: true });
    await chrome.tabs.update(tab.id, { active: true });
  } catch (error) {
    // Клик по вкладке мышью иногда временно блокирует операции с вкладками
    // ("Tabs cannot be edited right now") — пробуем ещё раз чуть позже.
    const message = String((error && error.message) || error);
    if (attempt < FOCUS_RETRY_LIMIT && RETRYABLE_FOCUS_ERROR.test(message)) {
      setTimeout(() => focusTab(tab, attempt + 1), FOCUS_RETRY_DELAY_MS);
    }
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const tab = sender.tab;
  if (!tab || !message) return undefined;

  if (message.type === 'tab-active') {
    chrome.tabs.get(tab.id).then(
      (current) => sendResponse({ active: current.active === true }),
      () => sendResponse({ active: true }),
    );
    return true; // асинхронный ответ
  }

  if (message.type === 'focus-tab') {
    focusTab(tab);
  }

  return undefined;
});

// При установке расширения сразу открываем страницу с настройками и
// напутствием по помощнику (только при установке, не при каждом запуске).
chrome.runtime.onInstalled.addListener((details) => {
  if (!details || details.reason !== 'install') return;
  try {
    Promise.resolve(chrome.runtime.openOptionsPage()).catch(() => {});
  } catch (_) {}
});
