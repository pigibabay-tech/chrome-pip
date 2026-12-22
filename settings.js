const DEFAULTS = {
  enabled: true,
  mode: 'custom',
  hoverButton: true,
};

const el = (id) => document.getElementById(id);

function render(stored) {
  el('enabled').checked = stored.enabled !== false;
  el('hoverButton').checked = stored.hoverButton !== false;
  el(stored.mode === 'native' ? 'modeNative' : 'modeCustom').checked = true;
}

async function initSettings() {
  try {
    render(await chrome.storage.local.get(DEFAULTS));
  } catch (_) {
    render(DEFAULTS);
  }

  const save = (patch) => {
    chrome.storage.local.set(patch).catch(() => {});
  };

  el('enabled').addEventListener('change', (event) => save({ enabled: event.target.checked }));
  el('hoverButton').addEventListener('change', (event) => save({ hoverButton: event.target.checked }));
  el('modeCustom').addEventListener('change', (event) => {
    if (event.target.checked) save({ mode: 'custom' });
  });
  el('modeNative').addEventListener('change', (event) => {
    if (event.target.checked) save({ mode: 'native' });
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    if (changes.enabled || changes.hoverButton || changes.mode) {
      chrome.storage.local.get(DEFAULTS).then(render, () => {});
    }
  });

  const openOptions = el('openOptions');
  if (openOptions) {
    openOptions.addEventListener('click', () => chrome.runtime.openOptionsPage());
  }
}

initSettings();
