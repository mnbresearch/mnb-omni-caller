#!/usr/bin/env node
/**
 * Renders the marketing pages that list integrations, from connectors.js:
 *
 *   public/connectors.html   — every connector, searchable
 *   public/platform.html     — how a call moves through the product
 *   public/landing.html      — the block between the connectors markers
 *
 * One list, three surfaces, so they cannot say different things.
 *
 *   node scripts/build-pages.js           write the files
 *   node scripts/build-pages.js --check   exit 1 if any file is out of date
 */
const fs = require('fs');
const path = require('path');
const { CONNECTORS, KIND_LABEL, KIND_ORDER, LOGOS, featured, tileHue, monogram } = require('../connectors');

const ROOT = path.resolve(__dirname, '..');
const PUB = path.join(ROOT, 'public');
const ORIGIN = 'https://omni.mnbresearch.com';
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function tile(c, size = 44) {
  const logo = LOGOS[c.id];
  if (logo) {
    // White chip: the ground every brand kit draws its mark for.
    return `<span class="tile" aria-hidden="true" style="width:${size}px;height:${size}px;background:#fff;box-shadow:inset 0 0 0 1px rgba(15,23,42,.12)"><img src="${esc(logo)}" alt="" loading="lazy" decoding="async" style="width:${Math.round(size * 0.64)}px;height:${Math.round(size * 0.64)}px;object-fit:contain"></span>`;
  }
  const h = tileHue(c.name);
  return `<span class="tile" aria-hidden="true" style="width:${size}px;height:${size}px;font-size:${Math.round(size * 0.34)}px;background:hsl(${h} 30% 16%);color:hsl(${h} 70% 78%);box-shadow:inset 0 0 0 1px hsl(${h} 30% 30%)">${esc(monogram(c.name))}</span>`;
}

const CSS = `
:root{--bg:#0b0b0c;--panel:#141416;--panel2:#1c1c20;--border:#2a2a2f;--text:#f4f2ee;--muted:#9a958c;--accent:#ff7a18;--accent2:#ffab5e;--grad:linear-gradient(135deg,#ff7a18,#ffb347);--ok:#43b97f;--warn:#e7a44a}
*{box-sizing:border-box;margin:0;padding:0}
html{scroll-behavior:smooth;overflow-x:clip}
body{background:var(--bg);color:var(--text);font-family:"Segoe UI",system-ui,-apple-system,sans-serif;line-height:1.6;overflow-x:clip}
a{color:inherit;text-decoration:none}
.wrap{max-width:1160px;margin:0 auto;padding:0 24px}
.grad-text{background:var(--grad);-webkit-background-clip:text;background-clip:text;color:transparent}
.btn{display:inline-block;padding:12px 22px;border-radius:10px;font-weight:700;font-size:.95rem;border:1px solid var(--border);transition:.2s}
.btn.primary{background:var(--grad);border:none;color:#111}
.btn.ghost:hover{border-color:var(--accent);color:var(--accent2)}
.eyebrow{color:var(--accent2);font-size:.76rem;letter-spacing:.18em;text-transform:uppercase;font-weight:800;margin-bottom:14px}
.sub{color:var(--muted);max-width:660px}
h1{font-size:3rem;line-height:1.08;letter-spacing:-.03em}
h2{font-size:2.1rem;line-height:1.2;letter-spacing:-.02em}
nav{position:sticky;top:0;z-index:50;backdrop-filter:blur(12px);background:rgba(11,11,12,.85);border-bottom:1px solid var(--border)}
nav .wrap{display:flex;align-items:center;justify-content:space-between;gap:16px;height:66px}
nav .links{display:flex;gap:20px}
nav .links a{color:var(--muted);font-weight:600;font-size:.9rem}
nav .links a:hover,nav .links a.on{color:var(--text)}
.logo{font-weight:800}
.hero{padding:80px 0 56px;border-bottom:1px solid var(--border)}
.hero .sub{font-size:1.08rem;margin-top:18px}
.pad{padding:72px 0}
.tile{display:inline-flex;align-items:center;justify-content:center;border-radius:12px;font-weight:800;flex-shrink:0}
.grid{display:grid;grid-template-columns:repeat(3,1fr);gap:16px}
.card{background:var(--panel);border:1px solid var(--border);border-radius:16px;padding:20px;display:flex;flex-direction:column;transition:.25s}
.card:hover{border-color:rgba(255,122,24,.45)}
.card .head{display:flex;align-items:center;gap:12px}
.card b{display:block;font-size:1rem}
.card .kind{font-size:.68rem;letter-spacing:.14em;text-transform:uppercase;color:var(--accent2);font-weight:800}
.card p{color:var(--muted);font-size:.88rem;margin-top:12px;flex:1}
.card .where{margin-top:14px;font-size:.7rem;letter-spacing:.12em;text-transform:uppercase;color:var(--muted)}
.pill{display:inline-block;margin-top:12px;padding:4px 10px;border-radius:20px;font-size:.72rem;font-weight:700;border:1px solid rgba(231,164,74,.45);color:var(--warn)}
.tools{display:flex;gap:14px;align-items:center;justify-content:space-between;flex-wrap:wrap;margin-bottom:26px}
.tools input{background:var(--panel);border:1px solid var(--border);color:var(--text);border-radius:30px;padding:11px 18px;width:100%;max-width:360px;font:inherit;font-size:.92rem}
.tabs{display:flex;gap:8px;flex-wrap:wrap}
.tab{padding:8px 16px;border-radius:30px;border:1px solid var(--border);background:transparent;color:var(--muted);font-weight:700;font-size:.84rem;cursor:pointer;font-family:inherit}
.tab.on{background:var(--grad);border-color:transparent;color:#111}
.feat{display:grid;grid-template-columns:repeat(2,1fr);gap:12px}
.feat a{display:flex;align-items:center;gap:12px;background:var(--panel);border:1px solid var(--border);border-radius:14px;padding:13px}
.feat a:hover{border-color:rgba(255,122,24,.45)}
.feat b{display:block;font-size:.92rem}
.feat small{display:block;color:var(--muted);font-size:.78rem;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.feat span.t{min-width:0}
.split{display:grid;grid-template-columns:2fr 3fr;gap:40px;align-items:center}
.split>*,.feat>a,.grid>*{min-width:0}
.story{display:grid;grid-template-columns:1fr 1fr;gap:56px}
.story ol{list-style:none}
.story li{margin-bottom:26vh;transition:opacity .5s}
.story li.dim{opacity:.4}
.story li:last-child{margin-bottom:12vh}
.story .n{font-family:ui-monospace,monospace;font-size:.78rem;color:var(--accent2);font-weight:800}
.story h3{font-size:1.5rem;margin:6px 0 8px;letter-spacing:-.01em}
.story p{color:var(--muted)}
.story .scr{margin-top:8px;font-size:.7rem;letter-spacing:.12em;text-transform:uppercase;color:var(--muted)}
.win{background:linear-gradient(160deg,var(--panel),#0e0e10);border:1px solid var(--border);border-radius:20px;padding:10px;box-shadow:0 30px 80px rgba(0,0,0,.5)}
.win .bar{display:flex;justify-content:space-between;align-items:center;padding:6px 10px 10px}
.win .dots i{display:inline-block;width:9px;height:9px;border-radius:50%;background:#333;margin-right:5px}
.win .ill{font-size:.62rem;letter-spacing:.18em;text-transform:uppercase;color:var(--muted)}
.win .body{background:var(--panel2);border-radius:14px;padding:20px}
.win .scrn{font-size:.66rem;letter-spacing:.16em;text-transform:uppercase;color:var(--accent2);font-weight:800}
.win .t{font-size:1.1rem;font-weight:800;margin-top:4px}
.win .row{display:flex;justify-content:space-between;gap:14px;padding:10px 0;border-bottom:1px solid var(--border);font-size:.88rem}
.win .row span:first-child{color:var(--muted)}
.win .ok{color:var(--ok)} .win .warn{color:var(--warn)}
.win .foot{margin-top:12px;font-size:.78rem;color:var(--muted)}
.sticky{position:sticky;top:96px}
.inline-win{display:none;margin-top:18px}
.final{background:linear-gradient(160deg,rgba(255,122,24,.12),transparent);border-top:1px solid var(--border);padding:80px 0;text-align:center}
footer{border-top:1px solid var(--border);padding:40px 0 28px;color:var(--muted);font-size:.88rem}
footer .row{display:flex;gap:18px;flex-wrap:wrap}
footer a:hover{color:var(--accent2)}
@media(max-width:940px){h1{font-size:2.2rem}h2{font-size:1.7rem}.grid,.feat,.split{grid-template-columns:1fr}.story{grid-template-columns:1fr}.story .sticky-col{display:none}.story li{margin-bottom:40px}.story li.dim{opacity:1}.inline-win{display:block}nav .links{display:none}}
`;

function shell({ title, description, pathName, body, script = '' }) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<!-- Generated by scripts/build-pages.js from connectors.js. Edit those, not this file. -->
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}" />
<link rel="canonical" href="${ORIGIN}${pathName}" />
<meta name="theme-color" content="#0b0b0c" />
<meta property="og:type" content="website" />
<meta property="og:site_name" content="MNB Omni Caller" />
<meta property="og:title" content="${esc(title)}" />
<meta property="og:description" content="${esc(description)}" />
<meta property="og:url" content="${ORIGIN}${pathName}" />
<style>${CSS}</style>
</head>
<body>
<nav><div class="wrap">
  <a class="logo" href="/">MNB Research <span class="grad-text">Omni Caller</span></a>
  <div class="links">
    <a href="/platform"${pathName === '/platform' ? ' class="on"' : ''}>Platform</a>
    <a href="/connectors"${pathName === '/connectors' ? ' class="on"' : ''}>Connectors</a>
    <a href="/#capabilities">Capabilities</a>
    <a href="/#pricing">Pricing</a>
    <a href="/contact.html">Contact</a>
  </div>
  <div><a class="btn primary" href="/app#signup">Get started free</a></div>
</div></nav>
${body}
<footer><div class="wrap">
  <div class="row">
    <a href="/">Home</a><a href="/platform">Platform</a><a href="/connectors">Connectors</a><a href="/app">Sign in</a>
    <a href="/contact.html">Contact</a><a href="/privacy.html">Privacy Policy</a><a href="/terms.html">Terms &amp; Conditions</a><a href="/refund.html">Refund &amp; Cancellation</a>
  </div>
  <p style="margin-top:18px">MNB Omni Caller by MNB Research. Operated by Abrobot Technologies Private Limited.</p>
</div></footer>
${script}
</body>
</html>
`;
}

function card(c) {
  return `<article class="card" data-kind="${c.kind}" data-text="${esc(`${c.name} ${c.what} ${KIND_LABEL[c.kind]}`.toLowerCase())}">
  <div class="head">${tile(c)}<div><b>${esc(c.name)}</b><span class="kind">${esc(KIND_LABEL[c.kind])}</span></div></div>
  <p>${esc(c.what)}</p>
  ${c.needsSetup ? `<span class="pill">${esc(c.needsSetup)}</span>` : ''}
  <div class="where">In the dashboard: ${esc(c.screen)}</div>
</article>`;
}

function connectorsPage() {
  const tabs = ['all', ...KIND_ORDER].map((k) =>
    `<button type="button" class="tab${k === 'all' ? ' on' : ''}" data-k="${k}">${k === 'all' ? `All (${CONNECTORS.length})` : esc(KIND_LABEL[k])}</button>`).join('');
  const body = `
<header class="hero"><div class="wrap">
  <div class="eyebrow">Connectors</div>
  <h1>Your agent, on your numbers, <span class="grad-text">your website and your systems.</span></h1>
  <p class="sub">${CONNECTORS.length} ways MNB Omni Caller connects to what you already use — each one tied to the code that performs it.</p>
</div></header>
<section class="pad"><div class="wrap">
  <div class="tools"><input id="q" type="search" placeholder="Search — Twilio, Exotel, widget, WhatsApp…" aria-label="Search connectors" /><div class="tabs" role="tablist">${tabs}</div></div>
  <div class="grid" id="grid">${CONNECTORS.map(card).join('\n')}</div>
  <p id="none" class="sub" style="display:none;margin-top:20px">Nothing matches. The Developer API connects anything that speaks HTTPS.</p>
</div></section>
<section class="final"><div class="wrap">
  <h2>See how it fits together.</h2>
  <p style="margin-top:22px"><a class="btn primary" href="/platform">Tour the platform</a> &nbsp; <a class="btn ghost" href="/app#signup">Build my agent free</a></p>
</div></section>`;
  const script = `<script>
(function(){var q=document.getElementById('q'),k='all',cards=[].slice.call(document.querySelectorAll('#grid .card')),none=document.getElementById('none');
function f(){var n=q.value.trim().toLowerCase(),shown=0;cards.forEach(function(c){var ok=(k==='all'||c.getAttribute('data-kind')===k)&&(!n||c.getAttribute('data-text').indexOf(n)>-1);c.style.display=ok?'':'none';if(ok)shown++;});none.style.display=shown?'none':'';}
q.addEventListener('input',f);[].slice.call(document.querySelectorAll('.tab')).forEach(function(b){b.addEventListener('click',function(){k=b.getAttribute('data-k');[].slice.call(document.querySelectorAll('.tab')).forEach(function(x){x.classList.toggle('on',x===b);});f();});});})();
</script>`;
  return shell({
    title: 'Connectors — Twilio, Exotel, SIP, website widget, WhatsApp, API | MNB Omni Caller',
    description: 'Every way MNB Omni Caller connects: an Indian number or your own Twilio, Exotel or SIP line, a website voice widget, PDFs and web pages, WhatsApp summaries and an API.',
    pathName: '/connectors', body, script,
  });
}

const STEPS = [
  { n: '01', t: 'Describe your business. Get an agent.', b: 'Tell it what you sell and how you want calls handled; edit the welcome message and every section of its instructions, and every save applies to the very next call.', s: 'Agent Studio',
    w: { t: 'Agent · Front desk', rows: [['Welcome message', 'Edited'], ['Instructions', 'Saved as a version', 'ok'], ['Next call uses it', 'Yes', 'ok']], foot: 'Restore any earlier version in one click' } },
  { n: '02', t: 'Teach it what you know.', b: 'Upload PDFs — price lists, brochures, policies — or point it at a page on your site, and tell it when to use each one.', s: 'Knowledge Base',
    w: { t: 'Knowledge · 4 sources', rows: [['Price list (PDF)', 'Attached', 'ok'], ['Returns policy page', 'Attached', 'ok'], ['When to use', 'Written by you']], foot: 'Detach a source and the agent stops using it' } },
  { n: '03', t: 'Give it a number.', b: 'Ask for an Indian calling number, or import the one your customers already know from Twilio, Exotel or your own SIP trunk.', s: 'Phone Numbers',
    w: { t: 'Numbers', rows: [['Indian number', 'Requested'], ['Twilio number', 'Imported', 'ok'], ['SIP trunk', 'Connected', 'ok']], foot: 'Keep your existing telephony' } },
  { n: '04', t: 'Answer, call and talk on your website.', b: 'Your agent answers inbound calls, places outbound calls one at a time or as a campaign, and takes live voice calls from a button on your website.', s: 'Place a Call · Campaigns · Voice Widget',
    w: { t: 'Today', rows: [['Inbound answered', '24/7'], ['Campaign', 'Calling the list', 'ok'], ['Website button', 'Live', 'ok']], foot: 'Test with a simulated caller before going live' } },
  { n: '05', t: 'Every call, written up.', b: 'Each call arrives with its transcript, summary, sentiment, outcome and recording, and the analytics show what is working across all of them.', s: 'Call Logs · Call Analytics',
    w: { t: 'Call · +91 98•• ••• •21', rows: [['Outcome', 'Visit requested', 'ok'], ['Sentiment', 'Positive', 'ok'], ['Recording', 'Ready']], foot: 'Transcript, summary and score on every call' } },
  { n: '06', t: 'Follow up, and take it with you.', b: 'Send the caller the AI summary on WhatsApp in one click, export calls and contacts to CSV, or pull everything into your own systems through the API.', s: 'Call Logs · Developer API',
    w: { t: 'After the call', rows: [['WhatsApp summary', 'To the caller only', 'ok'], ['CSV export', 'Calls · contacts'], ['API', 'Scoped keys', 'ok']], foot: 'Nothing is sent to a number that was not on the call' } },
];

function win(st) {
  const rows = st.w.rows.map(([k, v, tone]) => `<div class="row"><span>${esc(k)}</span><span${tone ? ` class="${tone}"` : ''}>${esc(v)}</span></div>`).join('');
  return `<div class="win"><div class="bar"><span class="dots"><i></i><i></i><i></i></span><span class="ill">Illustration</span></div>
<div class="body"><div class="scrn">${esc(st.s)}</div><div class="t">${esc(st.w.t)}</div>${rows}<div class="foot">${esc(st.w.foot)}</div></div></div>`;
}

const CONTROLS = [
  ['Every version kept', 'Save, compare, rename and restore earlier versions of your agent’s instructions.', 'Agent Studio'],
  ['Test before customers hear it', 'Run simulated calls against your agent and improve the prompt before it goes live.', 'Agent Studio'],
  ['Numbers it must never call', 'Keep a blocklist of numbers your agent will not dial.', 'Campaigns'],
  ['Spend you can see', 'Minutes used against your plan, and calling pauses rather than running past it.', 'Plan & Usage'],
  ['Keys with limits', 'API keys with scopes and an expiry, rotated or revoked any time, with an audit trail.', 'Developer API'],
  ['Summaries go to the caller only', 'A WhatsApp summary can only be sent to the number that was on that call.', 'Call Logs'],
  ['A widget you can switch off', 'Delete a website widget and the button stops working everywhere it was pasted.', 'Voice Widget'],
  ['Your data, out', 'Export calls, contacts and follow-ups to CSV whenever you like.', 'Call Logs · Contacts'],
  ['Your workspace only', 'You see your own agents, numbers and calls — never another client’s.', 'Every screen'],
];

function platformPage() {
  const steps = STEPS.map((st, i) => `<li data-i="${i}"${i ? ' class="dim"' : ''}><div class="n">Step ${st.n}</div><h3>${esc(st.t)}</h3><p>${esc(st.b)}</p><div class="scr">In the dashboard: ${esc(st.s)}</div><div class="inline-win">${win(st)}</div></li>`).join('\n');
  const wins = STEPS.map((st, i) => `<div class="w" data-i="${i}"${i ? ' hidden' : ''}>${win(st)}</div>`).join('');
  const feat = featured().map((c) => `<a href="/connectors">${tile(c, 40)}<span class="t"><b>${esc(c.name)}</b><small>${esc(c.what)}</small></span></a>`).join('');
  const controls = CONTROLS.map(([t, b, w]) => `<div class="card"><b>${esc(t)}</b><p>${esc(b)}</p><div class="where">${esc(w)}</div></div>`).join('');
  const body = `
<header class="hero"><div class="wrap">
  <div class="eyebrow">The platform</div>
  <h1>From “describe your business” <span class="grad-text">to calls that convert.</span></h1>
  <p class="sub">How an agent is built, taught, given a number and put to work — and what stays under your control along the way.</p>
  <p style="margin-top:28px"><a class="btn primary" href="/app#signup">Build my agent free</a> &nbsp; <a class="btn ghost" href="/contact.html">Talk to our team</a></p>
</div></header>
<section class="pad"><div class="wrap">
  <div class="eyebrow">How it works</div>
  <h2>Six steps, from a description to a follow-up.</h2>
  <div class="story" style="margin-top:44px"><ol id="steps">${steps}</ol><div class="sticky-col"><div class="sticky">${wins}</div></div></div>
</div></section>
<section class="pad" style="border-top:1px solid var(--border);border-bottom:1px solid var(--border);background:#0e0e10"><div class="wrap split">
  <div><div class="eyebrow">Connectors</div><h2>Works with your numbers and your site.</h2>
  <p class="sub" style="margin-top:12px">Twilio, Exotel, SIP, your website and WhatsApp — ${CONNECTORS.length} connections, each tied to the code that performs it.</p>
  <p style="margin-top:18px"><a class="grad-text" style="font-weight:800" href="/connectors">See every connector →</a></p></div>
  <div class="feat">${feat}</div>
</div></section>
<section class="pad"><div class="wrap">
  <div class="eyebrow">All under your control</div>
  <h2>Your agent, your rules.</h2>
  <div class="grid" style="margin-top:34px">${controls}</div>
</div></section>
<section class="final"><div class="wrap">
  <h2>Hear it on your own business.</h2>
  <p style="margin-top:22px"><a class="btn primary" href="/app#signup">Build my agent free</a> &nbsp; <a class="btn ghost" href="/connectors">See connectors</a></p>
</div></section>`;
  const script = `<script>
(function(){if(!('IntersectionObserver' in window))return;var items=[].slice.call(document.querySelectorAll('#steps li')),ws=[].slice.call(document.querySelectorAll('.sticky .w'));
var io=new IntersectionObserver(function(es){es.forEach(function(e){if(!e.isIntersecting)return;var i=e.target.getAttribute('data-i');items.forEach(function(li){li.classList.toggle('dim',li.getAttribute('data-i')!==i);});ws.forEach(function(w){w.hidden=w.getAttribute('data-i')!==i;});});},{rootMargin:'-40% 0px -45% 0px'});
items.forEach(function(li){io.observe(li);});})();
</script>`;
  return shell({
    title: 'The MNB Omni Caller platform — AI voice agents, end to end',
    description: 'How MNB Omni Caller works: describe your business, teach the agent, give it a number, answer and place calls, get every call written up, and follow up on WhatsApp.',
    pathName: '/platform', body, script,
  });
}

const START = '<!-- connectors:start (generated by scripts/build-pages.js from connectors.js) -->';
const END = '<!-- connectors:end -->';

function landingSection() {
  const feat = featured().map((c) => `<a href="/connectors" class="cfeat">${tile(c, 40)}<span><b>${esc(c.name)}</b><small>${esc(c.what)}</small></span></a>`).join('\n      ');
  return `${START}
<section class="pad" id="connectors">
  <div class="wrap">
    <div class="center">
      <div class="eyebrow">Connectors</div>
      <h2>Works with your numbers, your site and your systems</h2>
      <p class="sub" style="margin-top:12px">Twilio, Exotel, SIP, a website voice button, WhatsApp summaries and an API — ${CONNECTORS.length} connections, each tied to the code that performs it.</p>
    </div>
    <style>
      .cgrid2{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin-top:34px}
      .cfeat{display:flex;align-items:center;gap:12px;background:var(--panel);border:1px solid var(--border);border-radius:14px;padding:13px;min-width:0}
      .cfeat:hover{border-color:rgba(255,122,24,.45)}
      .cfeat .tile{display:inline-flex;align-items:center;justify-content:center;border-radius:12px;font-weight:800;flex-shrink:0}
      .cfeat span{min-width:0}.cfeat b{display:block;font-size:.9rem}.cfeat small{display:block;color:var(--muted);font-size:.76rem;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
      @media(max-width:940px){.cgrid2{grid-template-columns:1fr}}
    </style>
    <div class="cgrid2">
      ${feat}
    </div>
    <p class="center" style="margin-top:24px"><a class="btn ghost" href="/connectors">See every connector</a> &nbsp; <a class="btn ghost" href="/platform">Tour the platform</a></p>
  </div>
</section>
${END}`;
}

function withLanding(src) {
  const a = src.indexOf(START), b = src.indexOf(END);
  if (a < 0 || b < 0) throw new Error('landing.html has lost its connectors markers');
  return src.slice(0, a) + landingSection() + src.slice(b + END.length);
}

const outputs = [
  [path.join(PUB, 'connectors.html'), () => connectorsPage()],
  [path.join(PUB, 'platform.html'), () => platformPage()],
  [path.join(PUB, 'landing.html'), (cur) => withLanding(cur)],
];

/** Which generated files differ from what connectors.js would produce. */
function staleFiles() {
  return outputs.filter(([file, make]) => {
    const cur = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    return make(cur) !== cur;
  }).map(([file]) => path.relative(ROOT, file));
}

if (require.main === module) {
  if (process.argv.includes('--check')) {
    const stale = staleFiles();
    for (const f of stale) console.error(`stale: ${f} — run node scripts/build-pages.js`);
    if (stale.length) process.exit(1);
    console.log('pages are up to date');
  } else {
    for (const [file, make] of outputs) {
      const cur = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
      const next = make(cur);
      if (cur !== next) { fs.writeFileSync(file, next); console.log(`wrote ${path.relative(ROOT, file)}`); }
    }
  }
}

module.exports = { connectorsPage, platformPage, landingSection, staleFiles, STEPS, CONTROLS, START, END };
