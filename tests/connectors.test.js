/**
 * Every connector on /connectors, /platform and the landing page is something
 * the product performs, and the generated pages are current.
 *
 * Each entry in connectors.js names a file and a `marker` — the line that acts —
 * matched against that file with comments stripped, so a comment describing a
 * removed integration cannot keep its tile alive.
 *
 *   node --test tests/connectors.test.js   (also part of npm test)
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const ROOT = path.resolve(__dirname, '..');
const { CONNECTORS, FEATURED_IDS, KIND_LABEL, KIND_ORDER, LOGOS, featured, monogram } = require('../connectors');
const { staleFiles, START, END } = require('../scripts/build-pages');

function stripComments(src) {
  let out = '', i = 0, quote = null;
  while (i < src.length) {
    const ch = src[i], next = src[i + 1];
    if (quote) {
      out += ch;
      if (ch === '\\') { out += next || ''; i += 2; continue; }
      if (ch === quote) quote = null;
      i++; continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; out += ch; i++; continue; }
    if (ch === '/' && next === '/') { while (i < src.length && src[i] !== '\n') { out += ' '; i++; } continue; }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) { out += src[i] === '\n' ? '\n' : ' '; i++; }
      i += 2; continue;
    }
    out += ch; i++;
  }
  return out;
}
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');

test('the stripper refuses a marker that lives only in a comment', () => {
  assert.ok(!stripComments("// app.get('/omni-widget.js'\nx();").includes("app.get('/omni-widget.js'"));
  assert.ok(stripComments("const a = 'https://x'; // y").includes('https://x'));
});

test('a real list with unique ids', () => {
  assert.ok(CONNECTORS.length >= 8);
  assert.equal(new Set(CONNECTORS.map((c) => c.id)).size, CONNECTORS.length);
  assert.equal(featured().length, FEATURED_IDS.length);
  assert.equal(monogram('Your own SIP trunk'), 'YO');
});

for (const c of CONNECTORS) {
  test(`${c.id} is performed by ${c.consumer}`, () => {
    assert.ok(fs.existsSync(path.join(ROOT, c.consumer)), c.consumer);
    assert.ok(stripComments(read(c.consumer)).includes(c.marker), `"${c.marker}" not in live code`);
    assert.ok(c.marker.length >= 8);
    assert.ok(KIND_ORDER.includes(c.kind) && KIND_LABEL[c.kind]);
    assert.ok(c.what.length >= 30);
  });
}

test('Sheets, Slack, the generic webhook and calendar are not offered to clients', () => {
  // They fire only on onNewLead() — MNB's own signups — never on a client's calls.
  for (const c of CONNECTORS) assert.ok(!/sheets|slack|calendar|zapier|webhook/i.test(c.name), c.name);
});

test('the landing page no longer promises what clients cannot use', () => {
  const landing = read('public/landing.html');
  assert.ok(!/Push every lead and outcome/i.test(landing));
  assert.ok(!/straight into the calendar/i.test(landing));
  assert.ok(!/Search and purchase 79/i.test(landing), 'buying numbers is admin-only; clients request one');
});

test('generated pages are current', () => {
  assert.deepEqual(staleFiles(), [], 'run node scripts/build-pages.js');
  const landing = read('public/landing.html');
  assert.ok(landing.includes(START) && landing.includes(END));
});

test('pages are routed, linked, listed and labelled', () => {
  const server = read('server.js');
  const landing = read('public/landing.html');
  const sitemap = read('public/sitemap.xml');
  for (const p of ['/platform', '/connectors']) {
    assert.ok(server.includes(`app.get('${p}'`), `${p} not routed`);
    assert.ok(landing.includes(`href="${p}"`), `${p} not linked from the landing page`);
    assert.ok(sitemap.includes(`omni.mnbresearch.com${p}</loc>`), `${p} not in the sitemap`);
  }
  assert.ok(read('public/platform.html').includes('>Illustration<'));
  assert.ok(server.indexOf("app.get('/platform'") < server.indexOf("app.get('*'"), 'must come before the SPA catch-all');
});

test('every connector shows a logo whose file is shipped', () => {
  for (const c of CONNECTORS) {
    assert.ok(LOGOS[c.id], `${c.id} has no logo`);
    assert.ok(fs.existsSync(path.join(ROOT, 'public', LOGOS[c.id])), LOGOS[c.id]);
  }
  assert.ok(fs.existsSync(path.join(ROOT, 'public/logos/SOURCES.md')));
});
