# Security Architecture — 16mark

## Overview

`16mark` processes images entirely on the client with zero database, zero analytics, zero external CDNs, and zero persistent client storage.

## Implemented Controls

1. **Strict Content Security Policy (CSP)**
   - HTTP header and `<meta>` enforce:
     `default-src 'self'; img-src 'self' blob: data:; script-src 'self'; style-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'`
   - Zero inline `<script>` or `<style>` blocks, zero `style="..."` attributes, zero `eval()`, and zero `innerHTML` with user-controlled data (`textContent` only).

2. **HTTP Security Headers (Express + Helmet)**
   - `X-Content-Type-Options: nosniff`
   - `Referrer-Policy: no-referrer`
   - `X-Frame-Options: DENY`
   - `Permissions-Policy: camera=(self), microphone=(), geolocation=()`
   - `Cross-Origin-Resource-Policy: same-origin`
   - Production-only (`NODE_ENV=production`): HTTPS enforcement + `Strict-Transport-Security`.

3. **Same-Network & CORS Lockdown**
   - `Host` header is checked against local loopback and active local network interfaces to prevent DNS rebinding.
   - `Origin` header must strictly match the local origin; cross-origin requests receive `403`.
   - Client socket IP must be loopback or inside an active local network interface subnet (`server/network.js`).

4. **Ephemeral Wi-Fi Token Upload (`POST /api/upload`)**
   - Separate 128-bit CSPRNG `uploadToken` (QR/phone) and `pollToken` (desktop) with a hard 5-minute TTL.
   - Token validity and single-use lock are checked before `multer` buffers the request body.
   - `multer.memoryStorage()` ensures no uploaded bytes touch disk; buffers are zeroed (`Buffer.fill(0)`) immediately after desktop pickup, expiry, or shutdown.
   - Enforces rate limits (`express-rate-limit`), 5 MB size cap, MIME check, and PNG/JPEG magic-byte verification.

5. **Client-Side Image Sanitization & Memory Hygiene**
   - Every image (Wi-Fi, Pendrive, Drag & Drop) is checked for MIME + magic bytes (`PNG`/`JPEG`) and 5 MB max size, then re-encoded through `<canvas>` to strip EXIF/GPS/XMP metadata.
   - No `localStorage`, `sessionStorage`, or cookies are used; weight and confidence pass between pages via client-only URL hash (`#weight=...&confidence=...`).
   - Object URLs are revoked on image load/error (`URL.revokeObjectURL`), camera tracks are stopped immediately on capture/leave, and canvases are cleared (`width = 0; height = 0`) right after PDF export.

6. **Supply Chain Hygiene**
   - All npm dependencies in `package.json` are pinned to exact versions with `package-lock.json` and audited via `npm audit`.
   - `jsPDF` (`4.2.1`, MIT) and `Cinzel` (`5.3.0`, OFL) are vendored locally under `assets/`.
