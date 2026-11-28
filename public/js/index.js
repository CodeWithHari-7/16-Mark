import { analyze } from './analyzer.js';
import { stripMetadataViaCanvas } from './validator.js';

const GAUGE_CIRCUMFERENCE = 2 * Math.PI * 56; // 351.858...

const weightInput = document.getElementById('weight-input');
const weightError = document.getElementById('weight-error');
const uploadSection = document.getElementById('upload-section');
const uploadError = document.getElementById('upload-error');

const tabs = [...document.querySelectorAll('[role="tab"]')];
const panels = new Map([
  ['tab-wifi', document.getElementById('panel-wifi')],
  ['tab-pendrive', document.getElementById('panel-pendrive')],
  ['tab-drop', document.getElementById('panel-drop')],
]);

const wifiQrImg = document.getElementById('wifi-qr-img');
const wifiQrPlaceholder = document.getElementById('wifi-qr-placeholder');
const wifiUrlText = document.getElementById('wifi-url-text');
const wifiTimerEl = document.getElementById('wifi-timer');
const wifiStatusEl = document.getElementById('wifi-status');
const wifiRefreshBtn = document.getElementById('wifi-refresh-btn');
const wifiCopyBtn = document.getElementById('wifi-copy-btn');

const pendriveInput = document.getElementById('pendrive-input');
const dropZone = document.getElementById('drop-zone');
const dropInput = document.getElementById('drop-input');

const analysisSection = document.getElementById('analysis-section');
const previewRow = document.getElementById('preview-row');
const previewImg = document.getElementById('preview-img');
const previewMeta = document.getElementById('preview-meta');
const analyzingBox = document.getElementById('analyzing-box');
const resultBox = document.getElementById('result-box');
const gaugeProgress = document.getElementById('gauge-progress');
const gaugeValue = document.getElementById('gauge-value');
const gaugeLabel = document.getElementById('gauge-label');
const analysisNotes = document.getElementById('analysis-notes');
const nextBtn = document.getElementById('next-btn');

let activeWeight = null;
let sanitizedFile = null;
let latestConfidence = null;
let analysisSeq = 0;
let currentPreviewUrl = null;

let pollToken = null;
let currentUploadUrl = '';
let sessionExpiresAt = 0;
let pollIntervalId = null;
let countdownIntervalId = null;

function parseWeight(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, error: '' };
  if (!/^\d+(\.\d{1,2})?$/.test(trimmed)) {
    return { ok: false, error: 'Enter a valid number up to 2 decimal places.' };
  }
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < 0.01 || value > 10000) {
    return { ok: false, error: 'Weight must be between 0.01 g and 10000 g.' };
  }
  return { ok: true, value };
}

function setGauge(percent) {
  const clamped = Math.max(0, Math.min(100, Math.round(percent)));
  const offset = GAUGE_CIRCUMFERENCE * (1 - clamped / 100);
  gaugeProgress.setAttribute('stroke-dashoffset', offset.toFixed(2));
  gaugeValue.textContent = `${clamped}%`;
}

function revokePreviewUrl() {
  if (currentPreviewUrl) {
    URL.revokeObjectURL(currentPreviewUrl);
    currentPreviewUrl = null;
  }
}

function clearAnalysisState() {
  analysisSeq += 1;
  sanitizedFile = null;
  latestConfidence = null;
  revokePreviewUrl();
  previewImg.removeAttribute('src');
  previewMeta.textContent = '';
  previewRow.hidden = true;
  analyzingBox.hidden = true;
  resultBox.hidden = true;
  analysisSection.hidden = true;
  nextBtn.disabled = true;
  setGauge(0);
}

function stopWifiTimers() {
  if (pollIntervalId) {
    clearInterval(pollIntervalId);
    pollIntervalId = null;
  }
  if (countdownIntervalId) {
    clearInterval(countdownIntervalId);
    countdownIntervalId = null;
  }
}

async function cancelWifiSession(useBeacon = false) {
  stopWifiTimers();
  const token = pollToken;
  pollToken = null;
  currentUploadUrl = '';
  sessionExpiresAt = 0;
  wifiCopyBtn.disabled = true;
  if (!token) return;

  if (useBeacon && navigator.sendBeacon) {
    navigator.sendBeacon(`/api/wifi-session/${encodeURIComponent(token)}/cancel`);
    return;
  }
  try {
    await fetch(`/api/wifi-session/${encodeURIComponent(token)}`, { method: 'DELETE', keepalive: true });
  } catch {
    // Best-effort session cleanup.
  }
}

function formatCountdown(ms) {
  const totalSec = Math.max(0, Math.ceil(ms / 1000));
  const mins = String(Math.floor(totalSec / 60)).padStart(2, '0');
  const secs = String(totalSec % 60).padStart(2, '0');
  return `${mins}:${secs}`;
}

async function fetchWifiUploadedFile(token) {
  const res = await fetch(`/api/wifi-session/${encodeURIComponent(token)}/file`, { cache: 'no-store' });
  if (!res.ok) {
    throw new Error('Could not retrieve uploaded image from Wi-Fi session.');
  }
  const mime = res.headers.get('content-type')?.split(';')[0] || 'image/jpeg';
  const blob = await res.blob();
  const ext = mime === 'image/png' ? 'png' : 'jpg';
  return new File([blob], `wifi-capture.${ext}`, { type: mime });
}

async function startWifiSession() {
  await cancelWifiSession();
  wifiQrImg.hidden = true;
  wifiQrImg.removeAttribute('src');
  wifiQrPlaceholder.hidden = false;
  wifiQrPlaceholder.textContent = 'Generating QR…';
  wifiUrlText.textContent = 'Generating session…';
  wifiStatusEl.textContent = 'Creating one-time 128-bit session…';
  wifiTimerEl.textContent = '05:00';

  try {
    const res = await fetch('/api/wifi-session', { method: 'POST', cache: 'no-store' });
    const data = await res.json();
    if (!res.ok) {
      // Serverless environments (Vercel) cannot hold Wi-Fi sessions — guide user to other tabs.
      if (data.serverless) {
        wifiQrPlaceholder.textContent = 'Wi-Fi QR unavailable here';
        wifiUrlText.textContent = 'This deployment is stateless — Wi-Fi upload requires a local server.';
        wifiStatusEl.textContent = 'Switch to the Pendrive or Drag & Drop tab to continue.';
        return;
      }
      throw new Error(data.error || 'Failed to create Wi-Fi session.');
    }

    pollToken = data.pollToken;
    currentUploadUrl = data.uploadUrl;
    sessionExpiresAt = data.expiresAt;

    wifiQrImg.src = data.qrDataUrl;
    wifiQrImg.hidden = false;
    wifiQrPlaceholder.hidden = true;
    wifiUrlText.textContent = data.uploadUrl;
    wifiStatusEl.textContent = 'Waiting for phone upload…';
    wifiCopyBtn.disabled = false;

    countdownIntervalId = setInterval(() => {
      const remaining = sessionExpiresAt - Date.now();
      wifiTimerEl.textContent = formatCountdown(remaining);
      if (remaining <= 0) {
        stopWifiTimers();
        pollToken = null;
        wifiCopyBtn.disabled = true;
        wifiStatusEl.textContent = 'Session expired. Click Regenerate QR for a new link.';
      }
    }, 500);

    pollIntervalId = setInterval(async () => {
      if (!pollToken) return;
      try {
        const statusRes = await fetch(`/api/wifi-session/${encodeURIComponent(pollToken)}`, { cache: 'no-store' });
        if (!statusRes.ok) {
          stopWifiTimers();
          pollToken = null;
          wifiCopyBtn.disabled = true;
          wifiStatusEl.textContent = 'Session expired. Click Regenerate QR.';
          return;
        }
        const statusData = await statusRes.json();
        if (statusData.status === 'ready') {
          const activeToken = pollToken;
          stopWifiTimers();
          pollToken = null;
          wifiCopyBtn.disabled = true;
          wifiStatusEl.textContent = 'Image received! Validating locally…';
          const file = await fetchWifiUploadedFile(activeToken);
          await processUploadedFile(file);
          wifiStatusEl.textContent = 'One-time transfer complete.';
        }
      } catch (err) {
        stopWifiTimers();
        wifiStatusEl.textContent = err.message || 'Wi-Fi polling interrupted.';
      }
    }, 1500);
  } catch (err) {
    wifiQrPlaceholder.textContent = 'Unavailable';
    wifiUrlText.textContent = 'Could not start Wi-Fi session.';
    wifiStatusEl.textContent = err.message || 'Error creating QR.';
  }
}

function showUploadError(message) {
  if (!message) {
    uploadError.hidden = true;
    uploadError.textContent = '';
  } else {
    uploadError.hidden = false;
    uploadError.textContent = message;
  }
}

async function runAnalysisForCurrentFile() {
  if (!sanitizedFile || activeWeight === null) return;
  const seq = ++analysisSeq;

  analysisSection.hidden = false;
  analyzingBox.hidden = false;
  resultBox.hidden = true;
  nextBtn.disabled = true;
  setGauge(0);

  try {
    const result = await analyze(sanitizedFile, activeWeight);
    if (seq !== analysisSeq) return;

    analyzingBox.hidden = true;
    resultBox.hidden = false;
    latestConfidence = result.confidence;
    gaugeLabel.textContent = result.assumptionLabel;
    analysisNotes.textContent = result.notes;
    requestAnimationFrame(() => setGauge(result.confidence));
    nextBtn.disabled = false;
  } catch (err) {
    if (seq !== analysisSeq) return;
    analyzingBox.hidden = true;
    showUploadError(err.message || 'Analysis failed.');
  }
}

async function processUploadedFile(rawFile) {
  showUploadError('');
  if (activeWeight === null) {
    showUploadError('Enter a valid gold weight first.');
    return;
  }

  try {
    const { file, width, height, mime } = await stripMetadataViaCanvas(rawFile);
    sanitizedFile = file;

    // Display clean preview and immediately revoke temporary blob URL on load.
    revokePreviewUrl();
    const previewUrl = URL.createObjectURL(file);
    currentPreviewUrl = previewUrl;
    previewImg.onload = () => revokePreviewUrl();
    previewImg.onerror = () => revokePreviewUrl();
    previewImg.src = previewUrl;
    previewMeta.textContent = `${mime === 'image/png' ? 'PNG' : 'JPEG'} · ${width}×${height} px · ${(file.size / 1024).toFixed(1)} KB`;
    previewRow.hidden = false;

    await runAnalysisForCurrentFile();
  } catch (err) {
    clearAnalysisState();
    showUploadError(err.message || 'File rejected.');
  }
}

function activateTab(tab) {
  const targetId = tab.id;
  for (const t of tabs) {
    const selected = t.id === targetId;
    t.setAttribute('aria-selected', String(selected));
    t.tabIndex = selected ? 0 : -1;
    const panel = panels.get(t.id);
    if (panel) panel.hidden = !selected;
  }

  if (targetId === 'tab-wifi') {
    if (!pollToken && !uploadSection.hidden) {
      startWifiSession();
    }
  } else {
    cancelWifiSession();
  }
}

// Weight input handling
let reanalyzeTimer = null;
weightInput.addEventListener('input', () => {
  clearTimeout(reanalyzeTimer);
  const parsed = parseWeight(weightInput.value);

  if (!parsed.ok) {
    activeWeight = null;
    weightInput.setAttribute('aria-invalid', parsed.error ? 'true' : 'false');
    weightError.hidden = !parsed.error;
    weightError.textContent = parsed.error;
    uploadSection.hidden = true;
    cancelWifiSession();
    clearAnalysisState();
    return;
  }

  const wasHidden = uploadSection.hidden;
  activeWeight = parsed.value;
  weightInput.setAttribute('aria-invalid', 'false');
  weightError.hidden = true;
  weightError.textContent = '';
  uploadSection.hidden = false;

  if (wasHidden) {
    const activeTab = tabs.find((t) => t.getAttribute('aria-selected') === 'true') || tabs[0];
    if (activeTab.id === 'tab-wifi') startWifiSession();
  } else if (sanitizedFile) {
    nextBtn.disabled = true;
    reanalyzeTimer = setTimeout(() => {
      runAnalysisForCurrentFile();
    }, 300);
  }
});

// Accessible tablist navigation
tabs.forEach((tab, idx) => {
  tab.addEventListener('click', () => activateTab(tab));
  tab.addEventListener('keydown', (e) => {
    let nextIdx = null;
    if (e.key === 'ArrowRight') nextIdx = (idx + 1) % tabs.length;
    else if (e.key === 'ArrowLeft') nextIdx = (idx - 1 + tabs.length) % tabs.length;
    else if (e.key === 'Home') nextIdx = 0;
    else if (e.key === 'End') nextIdx = tabs.length - 1;

    if (nextIdx !== null) {
      e.preventDefault();
      tabs[nextIdx].focus();
      activateTab(tabs[nextIdx]);
    }
  });
});

wifiRefreshBtn.addEventListener('click', () => {
  if (activeWeight !== null) startWifiSession();
});

wifiCopyBtn.addEventListener('click', async () => {
  if (!currentUploadUrl) return;
  try {
    await navigator.clipboard.writeText(currentUploadUrl);
    wifiStatusEl.textContent = 'Upload URL copied to clipboard.';
  } catch {
    wifiStatusEl.textContent = 'Copy unavailable; scan the QR or copy the URL manually.';
  }
});

// Pendrive picker
pendriveInput.addEventListener('change', () => {
  const file = pendriveInput.files?.[0];
  pendriveInput.value = '';
  if (file) processUploadedFile(file);
});

// Keyboard-accessible Drag & Drop zone
dropZone.addEventListener('click', () => dropInput.click());
dropZone.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    dropInput.click();
  }
});

dropInput.addEventListener('change', () => {
  const file = dropInput.files?.[0];
  dropInput.value = '';
  if (file) processUploadedFile(file);
});

dropZone.addEventListener('dragover', (e) => {
  e.preventDefault();
  dropZone.classList.add('is-dragover');
});

dropZone.addEventListener('dragleave', () => {
  dropZone.classList.remove('is-dragover');
});

dropZone.addEventListener('drop', (e) => {
  e.preventDefault();
  dropZone.classList.remove('is-dragover');
  const file = e.dataTransfer?.files?.[0];
  if (file) processUploadedFile(file);
});

nextBtn.addEventListener('click', () => {
  if (activeWeight === null || latestConfidence === null) return;
  cancelWifiSession(true);
  revokePreviewUrl();
  previewImg.removeAttribute('src');
  const hash = new URLSearchParams({
    weight: activeWeight.toFixed(2),
    confidence: String(Math.round(latestConfidence)),
  }).toString();
  window.location.assign(`/thermal.html#${hash}`);
});

window.addEventListener('pagehide', () => {
  cancelWifiSession(true);
  revokePreviewUrl();
  previewImg.removeAttribute('src');
});
