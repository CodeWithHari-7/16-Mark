/**
 * Swappable inference interface for Page 1 engraving verification.
 * Replace the body of `analyze(file, weightGrams)` with a real local model
 * (e.g., WebGPU/ONNX/WASM) while preserving the return contract.
 *
 * @param {File} file - Metadata-stripped PNG or JPEG image file.
 * @param {number} weightGrams - Validated gold weight in grams (0.01 - 10000).
 * @returns {Promise<{ confidence: number, assumptionLabel: string, notes: string }>}
 */
export async function analyze(file, weightGrams) {
  if (!(file instanceof Blob)) {
    throw new Error('Valid image file is required for analysis.');
  }
  if (!Number.isFinite(weightGrams) || weightGrams < 0.01 || weightGrams > 10000) {
    throw new Error('Valid gold weight is required for analysis.');
  }

  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  await new Promise((resolve) => setTimeout(resolve, reducedMotion ? 350 : 1100));

  // Deterministic heuristic over sanitized bytes + weight so output is repeatable.
  const sample = new Uint8Array(await file.slice(0, 2048).arrayBuffer());
  let acc = Math.round(weightGrams * 100);
  for (let i = 0; i < sample.length; i += 1) {
    acc = (acc * 31 + sample[i]) % 1000003;
  }

  const confidence = 65 + (acc % 32); // 65%..96%
  return {
    confidence,
    assumptionLabel: 'Estimated confidence (assumption)',
    notes: `Simulated check for ${weightGrams.toFixed(2)} g (${(file.size / 1024).toFixed(1)} KB sanitized image).`,
  };
}
