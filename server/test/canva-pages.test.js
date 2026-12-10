import { test } from 'node:test';
import assert from 'node:assert/strict';
import { canvaPageValues, renderCanvaPage } from '../lib/canva-pages.js';

test('canva pages: missing support contact is shown as a marker, never invented', () => {
  const html = renderCanvaPage('support.html', 'Support', {});
  assert.match(html, /\[not configured\]/);
  assert.doesNotMatch(html, /\{\{/);
});

test('canva pages: env values are used and escaped', () => {
  const html = renderCanvaPage('support.html', 'Support', {
    SUPPORT_CONTACT_NAME: 'Test <b>Person</b>',
    SUPPORT_CONTACT_EMAIL: 'test@example.org',
  });
  assert.match(html, /test@example\.org/);
  assert.match(html, /Test &lt;b&gt;Person&lt;\/b&gt;/);
});

test('canva pages: defaults use Simer brand and the controller name', () => {
  const v = canvaPageValues({});
  assert.equal(v.BRAND_NAME, 'Simer');
  assert.equal(v.CONTROLLER_NAME, 'Riihimäen seurakunta');
});

test('canva pages: all three templates render without leftover placeholders', () => {
  for (const f of ['tos.html', 'privacy.html', 'support.html']) {
    const html = renderCanvaPage(f, 'x', {});
    assert.doesNotMatch(html, /\{\{[A-Z_]+\}\}/, f);
  }
});
