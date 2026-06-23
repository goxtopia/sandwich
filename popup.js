// Default Configuration Constants
const DEFAULTS = {
  apiUrl: 'http://localhost:8080/v1',
  apiKey: '',
  apiModel: 'qwen2.5',
  apiTemp: 0.2,
  userLevel: 'cet4',
  explainLang: 'zh',
  renderMode: 'inline'
};

// UI Elements
const els = {
  apiUrl: document.getElementById('api-url'),
  apiKey: document.getElementById('api-key'),
  apiModel: document.getElementById('api-model'),
  apiTemp: document.getElementById('api-temp'),
  userLevel: document.getElementById('user-level'),
  explainLang: document.getElementById('explain-lang'),
  renderMode: document.getElementById('render-mode'),
  btnTest: document.getElementById('btn-test-connection'),
  testSpinner: document.getElementById('test-spinner'),
  testStatus: document.getElementById('test-status'),
  btnStart: document.getElementById('btn-start-reading'),
  btnReset: document.getElementById('btn-reset-page'),
  progressContainer: document.getElementById('progress-container'),
  progressFill: document.getElementById('progress-fill'),
  progressText: document.getElementById('progress-text')
};

// Load settings and initialize
document.addEventListener('DOMContentLoaded', async () => {
  chrome.storage.local.get(DEFAULTS, (settings) => {
    els.apiUrl.value = settings.apiUrl;
    els.apiKey.value = settings.apiKey;
    els.apiModel.value = settings.apiModel;
    els.apiTemp.value = settings.apiTemp;
    els.userLevel.value = settings.userLevel;
    els.explainLang.value = settings.explainLang;
    els.renderMode.value = settings.renderMode;
  });

  // Track if progress is happening
  checkActiveTabProgress();
});

// Auto-save settings when inputs change
const saveSettings = () => {
  const settings = {
    apiUrl: els.apiUrl.value.trim() || DEFAULTS.apiUrl,
    apiKey: els.apiKey.value.trim(),
    apiModel: els.apiModel.value.trim() || DEFAULTS.apiModel,
    apiTemp: parseFloat(els.apiTemp.value) || DEFAULTS.apiTemp,
    userLevel: els.userLevel.value,
    explainLang: els.explainLang.value,
    renderMode: els.renderMode.value
  };
  chrome.storage.local.set(settings);
};

[els.apiUrl, els.apiKey, els.apiModel, els.apiTemp].forEach(el => {
  el.addEventListener('input', saveSettings);
});

[els.userLevel, els.explainLang, els.renderMode].forEach(el => {
  el.addEventListener('change', saveSettings);
});

// Test Connection
els.btnTest.addEventListener('click', () => {
  saveSettings();
  els.testSpinner.classList.add('show');
  els.testStatus.className = 'status-msg';
  els.testStatus.textContent = '';
  els.btnTest.disabled = true;

  chrome.runtime.sendMessage({
    type: 'test_connection',
    config: {
      apiUrl: els.apiUrl.value.trim() || DEFAULTS.apiUrl,
      apiKey: els.apiKey.value.trim(),
      apiModel: els.apiModel.value.trim() || DEFAULTS.apiModel,
      apiTemp: parseFloat(els.apiTemp.value) || DEFAULTS.apiTemp
    }
  }, (response) => {
    els.testSpinner.classList.remove('show');
    els.btnTest.disabled = false;
    
    if (chrome.runtime.lastError) {
      els.testStatus.className = 'status-msg error';
      els.testStatus.textContent = '连接失败: Background service worker offline.';
      return;
    }

    if (response && response.success) {
      els.testStatus.className = 'status-msg success';
      els.testStatus.textContent = `连接成功! 响应时间: ${response.latency}ms`;
    } else {
      els.testStatus.className = 'status-msg error';
      els.testStatus.textContent = `连接失败: ${response ? response.error : '未知错误'}`;
    }
  });
});

// Start Reading
els.btnStart.addEventListener('click', async () => {
  saveSettings();
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) return;

  // Show visual start cue
  els.btnStart.style.transform = 'scale(0.98)';
  setTimeout(() => els.btnStart.style.transform = 'none', 100);

  // Send start command to content script
  chrome.tabs.sendMessage(tab.id, { action: 'start_reading' }, (response) => {
    if (chrome.runtime.lastError) {
      // Content script not loaded (e.g. chrome:// URL or needs reload)
      alert('无法在此页面运行插件。请刷新页面后重试，或确保页面不是浏览器系统页面(chrome://)。');
      return;
    }
    // Listen for progress from this tab
    checkActiveTabProgress();
  });
});

// Reset Page
els.btnReset.addEventListener('click', async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) return;

  chrome.tabs.sendMessage(tab.id, { action: 'reset_page' }, (response) => {
    if (chrome.runtime.lastError) {
      console.log('Reset failed or page was not initialized.');
    }
    els.progressContainer.classList.add('hide');
  });
});

// Check if active tab has progress and display it
async function checkActiveTabProgress() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab) return;

  chrome.tabs.sendMessage(tab.id, { action: 'get_progress' }, (response) => {
    if (!chrome.runtime.lastError && response && response.running) {
      updateProgressUI(response.percentage, response.statusText);
    } else {
      els.progressContainer.classList.add('hide');
    }
  });
}

// Receive progress updates from content scripts
chrome.runtime.onMessage.addListener((message) => {
  if (message.type === 'progress_update') {
    updateProgressUI(message.percentage, message.statusText);
  }
});

function updateProgressUI(percentage, statusText) {
  els.progressContainer.classList.remove('hide');
  els.progressFill.style.width = `${percentage}%`;
  els.progressText.textContent = `${statusText} (${Math.round(percentage)}%)`;
  if (percentage >= 100) {
    setTimeout(() => {
      els.progressContainer.classList.add('hide');
    }, 2000);
  }
}
