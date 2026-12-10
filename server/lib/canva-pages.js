// Public listing pages for the Canva app: /canva/tos, /canva/privacy, /canva/support.
//
// Mounted before the tunnel router, because nginx sends all of /canva/ to the
// relay and the tunnel router would otherwise forward these paths to the Pi.
//
// Text lives in server/lib/canva-content/*.html (placeholders in {{NAME}} form).
// Values come from env, so the text can be changed without touching code:
//   BRAND_NAME              default "Simer"
//   CONTROLLER_NAME         default "Riihimäen seurakunta"
//   SUPPORT_CONTACT_NAME    person to name in the support line (required for a real listing)
//   SUPPORT_CONTACT_EMAIL   email address in the support line (required for a real listing)

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONTENT_DIR = path.join(__dirname, 'canva-content');

const PAGES = {
  '/canva/tos': { file: 'tos.html', title: 'Terms of use' },
  '/canva/privacy': { file: 'privacy.html', title: 'Privacy policy' },
  '/canva/support': { file: 'support.html', title: 'Support' },
};

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Values for the {{PLACEHOLDER}} tokens. Missing support contact values are
 * shown as an explicit marker rather than a made-up name or address.
 */
export function canvaPageValues(env = process.env) {
  const missing = '[not configured]';
  return {
    BRAND_NAME: env.BRAND_NAME || 'Simer',
    CONTROLLER_NAME: env.CONTROLLER_NAME || 'Riihimäen seurakunta',
    SUPPORT_CONTACT_NAME: env.SUPPORT_CONTACT_NAME || missing,
    SUPPORT_CONTACT_EMAIL: env.SUPPORT_CONTACT_EMAIL || missing,
  };
}

export function renderCanvaPage(fileName, title, env = process.env) {
  const body = fs.readFileSync(path.join(CONTENT_DIR, fileName), 'utf8');
  const values = canvaPageValues(env);
  const filled = body.replace(/\{\{([A-Z_]+)\}\}/g, (match, key) =>
    Object.prototype.hasOwnProperty.call(values, key) ? escapeHtml(values[key]) : match);
  const brand = escapeHtml(values.BRAND_NAME);
  return `<!DOCTYPE html>
<html lang="fi">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} · ${brand}</title>
<style>
  body { font-family: system-ui, sans-serif; line-height: 1.5; max-width: 46rem; margin: 2rem auto; padding: 0 1rem; color: #1a1a1a; }
  h1 { font-size: 1.6rem; }
  h2 { font-size: 1.1rem; margin-top: 1.5rem; }
  a { color: #1b5e9b; }
</style>
</head>
<body>
<main>
${filled}
</main>
</body>
</html>
`;
}

/**
 * Router for the three listing pages. Responds only to GET/HEAD on the exact paths,
 * so every other /canva/* request still reaches the tunnel router.
 */
export function createCanvaPagesRouter({ env = process.env } = {}) {
  const router = express.Router();
  for (const [route, page] of Object.entries(PAGES)) {
    router.get(route, (_req, res) => {
      res.type('html').set('Cache-Control', 'public, max-age=300').send(renderCanvaPage(page.file, page.title, env));
    });
  }
  return router;
}
