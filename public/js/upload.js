import { stripMetadataViaCanvas } from './validator.js';

const form = document.getElementById('phone-form');
const fileInput = document.getElementById('phone-file');
const submitBtn = document.getElementById('phone-submit');
const statusEl = document.getElementById('upload-status');
const errorEl = document.getElementById('upload-error');

const params = new URLSearchParams(window.location.search);
const token = params.get('token') || '';
const isValidToken = /^[a-f0-9]{32}$/.test(token);

function setError(msg) {
  errorEl.hidden = !msg;
  errorEl.textContent = msg || '';
}

function setStatus(msg) {
  statusEl.hidden = !msg;
  statusEl.textContent = msg || '';
}

if (!isValidToken) {
  fileInput.disabled = true;
  submitBtn.disabled = true;
  setError('Invalid or missing Wi-Fi upload token. Rescan the QR code on desktop.');
}

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  setError('');
  setStatus('');

  if (!isValidToken) return;
  const rawFile = fileInput.files?.[0];
  if (!rawFile) {
    setError('Select a PNG or JPEG image first.');
    return;
  }

  submitBtn.disabled = true;
  setStatus('Validating & stripping metadata locally…');

  try {
    const { file } = await stripMetadataViaCanvas(rawFile);
    setStatus('Uploading securely over local Wi-Fi…');

    const body = new FormData();
    body.append('image', file);

    const res = await fetch('/api/upload', {
      method: 'POST',
      headers: { 'X-Upload-Token': token },
      body,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || 'Upload failed.');
    }

    fileInput.value = '';
    fileInput.disabled = true;
    setStatus('Image sent to desktop! This one-time token is now closed.');
  } catch (err) {
    setStatus('');
    setError(err.message || 'Upload failed.');
    submitBtn.disabled = false;
  }
});
