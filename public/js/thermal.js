import { clearCanvas } from './validator.js';

const summaryWeightEl = document.getElementById('summary-weight');
const summaryConfidenceEl = document.getElementById('summary-confidence');
const backLink = document.getElementById('back-link');

const cameraVideo = document.getElementById('camera-video');
const thermalCanvas = document.getElementById('thermal-canvas');
const cameraStatus = document.getElementById('camera-status');
const cameraError = document.getElementById('camera-error');

const retryCameraBtn = document.getElementById('retry-camera-btn');
const clickPhotoBtn = document.getElementById('click-photo-btn');
const retakeBtn = document.getElementById('retake-btn');
const downloadPdfBtn = document.getElementById('download-pdf-btn');
const exportStatus = document.getElementById('export-status');

let activeStream = null;
let hasCapturedFrame = false;

// Precompute 256-entry RGB Ironbow false-color thermal LUT.
const THERMAL_LUT = (() => {
  const stops = [
    { at: 0, r: 12, g: 8, b: 38 },
    { at: 64, r: 96, g: 16, b: 138 },
    { at: 132, r: 204, g: 48, b: 72 },
    { at: 198, r: 246, g: 178, b: 24 },
    { at: 255, r: 255, g: 250, b: 220 },
  ];
  const lut = new Uint8Array(256 * 3);
  for (let i = 0; i < 256; i += 1) {
    let s0 = stops[0];
    let s1 = stops[stops.length - 1];
    for (let k = 0; k < stops.length - 1; k += 1) {
      if (i >= stops[k].at && i <= stops[k + 1].at) {
        s0 = stops[k];
        s1 = stops[k + 1];
        break;
      }
    }
    const span = Math.max(1, s1.at - s0.at);
    const t = (i - s0.at) / span;
    const idx = i * 3;
    lut[idx] = Math.round(s0.r + (s1.r - s0.r) * t);
    lut[idx + 1] = Math.round(s0.g + (s1.g - s0.g) * t);
    lut[idx + 2] = Math.round(s0.b + (s1.b - s0.b) * t);
  }
  return lut;
})();

function readMetricsFromHash() {
  const params = new URLSearchParams(window.location.hash.replace(/^#/, ''));
  const w = Number(params.get('weight'));
  const c = Number(params.get('confidence'));
  const weight = Number.isFinite(w) && w >= 0.01 && w <= 10000 ? `${w.toFixed(2)} g` : 'N/A';
  const confidence = Number.isFinite(c) && c >= 0 && c <= 100 ? `${Math.round(c)}%` : 'N/A';
  return { weight, confidence };
}

const metrics = readMetricsFromHash();
summaryWeightEl.textContent = metrics.weight;
summaryConfidenceEl.textContent = metrics.confidence;

function showCameraError(msg) {
  cameraError.hidden = !msg;
  cameraError.textContent = msg || '';
}

function stopCameraTracks() {
  if (activeStream) {
    for (const track of activeStream.getTracks()) {
      track.stop();
    }
    activeStream = null;
  }
  if (cameraVideo.srcObject) {
    cameraVideo.srcObject = null;
  }
}

function formatCameraError(err) {
  const name = err?.name || '';
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
    return 'Camera permission denied. Allow camera access in your browser settings and click Retry Camera.';
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return 'No camera device detected on this system. Connect a camera and click Retry Camera.';
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return 'Camera is in use by another application or could not be opened.';
  }
  if (name === 'OverconstrainedError') {
    return 'Requested rear/environment camera constraint could not be satisfied.';
  }
  if (name === 'SecurityError') {
    return 'Camera access requires a secure context (HTTPS or localhost).';
  }
  return 'Unable to access the system camera.';
}

async function startCamera() {
  stopCameraTracks();
  clearCanvas(thermalCanvas);
  hasCapturedFrame = false;

  cameraVideo.hidden = false;
  thermalCanvas.hidden = true;
  retakeBtn.hidden = true;
  retryCameraBtn.hidden = true;
  clickPhotoBtn.disabled = true;
  downloadPdfBtn.disabled = true;
  exportStatus.hidden = true;
  showCameraError('');
  cameraStatus.textContent = 'Requesting system camera (video only)…';

  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
    cameraStatus.textContent = 'Camera API unavailable.';
    showCameraError('Camera access requires HTTPS or localhost in a supported browser.');
    retryCameraBtn.hidden = false;
    return;
  }

  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' } },
      audio: false,
    });
    activeStream = stream;
    cameraVideo.srcObject = stream;
    await cameraVideo.play();
    cameraStatus.textContent = 'Camera active. Frame subject and click "Click Photo".';
    clickPhotoBtn.disabled = false;
  } catch (err) {
    stopCameraTracks();
    cameraStatus.textContent = 'Camera inactive.';
    showCameraError(formatCameraError(err));
    retryCameraBtn.hidden = false;
  }
}

function applyThermalLut(ctx, width, height) {
  const imageData = ctx.getImageData(0, 0, width, height);
  const data = imageData.data;

  for (let i = 0; i < data.length; i += 4) {
    const luma = Math.min(
      255,
      Math.max(0, Math.round(0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2]))
    );
    const lutIdx = luma * 3;
    data[i] = THERMAL_LUT[lutIdx];
    data[i + 1] = THERMAL_LUT[lutIdx + 1];
    data[i + 2] = THERMAL_LUT[lutIdx + 2];
    data[i + 3] = 255;
  }

  ctx.putImageData(imageData, 0, 0);
}

function captureAndProcessThermal() {
  const width = cameraVideo.videoWidth;
  const height = cameraVideo.videoHeight;
  if (!width || !height) {
    showCameraError('Camera frame not ready yet. Please wait a moment and retry.');
    return;
  }

  thermalCanvas.width = width;
  thermalCanvas.height = height;
  const ctx = thermalCanvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    clearCanvas(thermalCanvas);
    showCameraError('Canvas 2D context is unavailable.');
    return;
  }

  ctx.drawImage(cameraVideo, 0, 0, width, height);
  // Immediately release camera hardware after capturing the frame.
  stopCameraTracks();

  applyThermalLut(ctx, width, height);
  hasCapturedFrame = true;

  cameraVideo.hidden = true;
  thermalCanvas.hidden = false;
  clickPhotoBtn.disabled = true;
  retakeBtn.hidden = false;
  downloadPdfBtn.disabled = false;
  cameraStatus.textContent = 'Thermal LUT applied. Ready to export PDF or Retake.';
}

function buildFileTimestamp(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

function exportPdfReport() {
  if (!hasCapturedFrame || thermalCanvas.width === 0 || thermalCanvas.height === 0) {
    return;
  }

  const JsPDF = window.jspdf?.jsPDF;
  if (typeof JsPDF !== 'function') {
    showCameraError('Vendored jsPDF library failed to load.');
    return;
  }

  const now = new Date();
  const fileStamp = buildFileTimestamp(now);
  const filename = `16mark_${fileStamp}.pdf`;
  const displayTimestamp = now.toISOString();

  const imgWidth = thermalCanvas.width;
  const imgHeight = thermalCanvas.height;
  const imgDataUrl = thermalCanvas.toDataURL('image/png');

  const doc = new JsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  const pageWidth = doc.internal.pageSize.getWidth();
  const margin = 16;

  // Dark-gold header band
  doc.setFillColor(11, 11, 13);
  doc.rect(0, 0, pageWidth, 34, 'F');
  doc.setDrawColor(201, 151, 28);
  doc.setLineWidth(0.8);
  doc.line(margin, 33, pageWidth - margin, 33);

  doc.setTextColor(245, 215, 122);
  doc.setFont('times', 'bold');
  doc.setFontSize(20);
  doc.text('16mark — Thermal Image Report', margin, 17);

  doc.setTextColor(242, 234, 211);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(10);
  doc.text(`Generated: ${displayTimestamp}`, margin, 26);

  // Report metadata
  doc.setTextColor(21, 21, 26);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(12);
  doc.text('Inspection Parameters', margin, 46);

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(11);
  doc.text(`Gold Weight: ${metrics.weight}`, margin, 55);
  doc.text(`Estimated confidence (assumption): ${metrics.confidence}`, margin, 62);
  doc.text(`Timestamp (UTC): ${displayTimestamp}`, margin, 69);

  // Aspect-fitted false-color thermal image
  const maxBoxW = pageWidth - margin * 2;
  const maxBoxH = 165;
  const scale = Math.min(maxBoxW / imgWidth, maxBoxH / imgHeight);
  const drawW = imgWidth * scale;
  const drawH = imgHeight * scale;
  const drawX = (pageWidth - drawW) / 2;

  doc.setDrawColor(201, 151, 28);
  doc.setLineWidth(0.4);
  doc.rect(drawX - 1, 78, drawW + 2, drawH + 2);
  doc.addImage(imgDataUrl, 'PNG', drawX, 79, drawW, drawH);

  doc.setFontSize(9);
  doc.setTextColor(110, 110, 120);
  doc.text('Processed strictly client-side in 16mark. No image data persisted.', margin, 282);

  doc.save(filename);

  // Clear canvas buffer immediately after export.
  clearCanvas(thermalCanvas);
  hasCapturedFrame = false;
  thermalCanvas.hidden = true;
  downloadPdfBtn.disabled = true;
  cameraStatus.textContent = 'Export complete. Canvas buffer cleared.';
  exportStatus.textContent = `Downloaded ${filename} and cleared thermal canvas.`;
  exportStatus.hidden = false;
}

clickPhotoBtn.addEventListener('click', captureAndProcessThermal);
retakeBtn.addEventListener('click', startCamera);
retryCameraBtn.addEventListener('click', startCamera);
downloadPdfBtn.addEventListener('click', exportPdfReport);
backLink.addEventListener('click', () => {
  stopCameraTracks();
  clearCanvas(thermalCanvas);
});

window.addEventListener('pagehide', () => {
  stopCameraTracks();
  clearCanvas(thermalCanvas);
});
window.addEventListener('beforeunload', () => {
  stopCameraTracks();
  clearCanvas(thermalCanvas);
});

startCamera();
