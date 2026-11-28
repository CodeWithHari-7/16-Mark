# 16mark

Secure, dark-gold themed, 2-page web app for **Laser Engraving** verification and **Thermal Image Processing** PDF export. Built with vanilla HTML/CSS/JS (ES modules), vendored jsPDF, self-hosted Cinzel serif font, and an ephemeral local Node/Express Wi-Fi bridge.

## Folder Structure

```text
16mark/
├── assets/
│   ├── fonts/
│   │   ├── cinzel-latin-600-normal.woff2
│   │   ├── cinzel-latin-700-normal.woff2
│   │   └── cinzel.LICENSE.txt
│   └── vendor/
│       ├── jspdf.LICENSE.txt
│       └── jspdf.umd.min.js
├── public/
│   ├── js/
│   │   ├── analyzer.js
│   │   ├── index.js
│   │   ├── thermal.js
│   │   ├── upload.js
│   │   └── validator.js
│   ├── index.html
│   ├── styles.css
│   ├── thermal.html
│   └── upload.html
├── server/
│   ├── index.js
│   ├── network.js
│   └── sessions.js
├── package.json
├── package-lock.json
├── README.md
└── SECURITY.md
```

## Prerequisites

- Node.js `>= 20.0.0`

## Run

```bash
npm i && npm start
```

Open `http://localhost:3000` in a modern browser.

### Production HTTPS

When running with `NODE_ENV=production`:
- Set `TLS_KEY_PATH` and `TLS_CERT_PATH` for native HTTPS (or set `TRUST_PROXY=1` behind a TLS-terminating reverse proxy).
- Plain HTTP requests are rejected/redirected, and HSTS is enabled.

## Swapping the Confidence Model

Page 1 calls `analyze(file, weightGrams)` from `public/js/analyzer.js`. Replace the mock heuristic inside `analyze()` with a real local inference model while preserving its `{ confidence, assumptionLabel, notes }` return shape.
