/**
 * MNB Omni Caller \u2014 multi-tenant Voice AI platform by MNB Research.
 * Admin trains agents and delegates them to client organizations.
 * Clients see only their own agents, calls, numbers, and documents.
 * The OmniDim API key lives only on this server.
 */
require('dotenv').config();
const express = require('express');
const path = require('path');
const db = require('./db');
const demo = require('./demo');
const pz = require('./personalization');

const app = express();
const crypto = require('crypto');
const net = require('net');
const dnsp = require('dns').promises;
// Capture the raw request body so we can verify payment-webhook signatures.
// Body limits: only the knowledge-base upload needs a large body (files arrive
// base64-encoded in JSON). Everything else is capped at 1 MB so a single huge
// POST cannot be used to exhaust memory on a serverless instance.
const jsonWithRaw = (limit) => express.json({ limit, verify: (req, _res, buf) => { req.rawBody = buf; } });
app.use('/api/knowledge', jsonWithRaw('30mb'));
app.use(jsonWithRaw('1mb'));

// Baseline security headers on every response.
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=()');
  res.setHeader('Strict-Transport-Security', 'max-age=63072000; includeSubDomains; preload');
  // Content-Security-Policy. The dashboard still uses inline scripts/handlers,
  // so 'unsafe-inline' is required for now - this is therefore a containment
  // measure, not a complete XSS defence: it blocks script loading from any
  // origin we do not use, stops <object>/<embed>, blocks <base> hijacking and
  // restricts who may frame us. Set CSP_DISABLED=1 to turn it off quickly if a
  // third party ever needs a new origin.
  if (!process.env.CSP_DISABLED) {
    res.setHeader('Content-Security-Policy', [
      "default-src 'self'",
      "base-uri 'self'",
      "object-src 'none'",
      "frame-ancestors 'self'",
      "form-action 'self'",
      "img-src 'self' data: blob: https:",
      "media-src 'self' blob: https:",
      "font-src 'self' data:",
      "style-src 'self' 'unsafe-inline'",
      "script-src 'self' 'unsafe-inline' 'unsafe-eval' https://cdnjs.cloudflare.com https://sdk.cashfree.com https://unpkg.com",
      "connect-src 'self' https://backend.omnidim.io https://sdk.cashfree.com https://api.cashfree.com https://sandbox.cashfree.com wss:",
      "frame-src 'self' https://sdk.cashfree.com https://payments.cashfree.com https://payments-test.cashfree.com",
    ].join('; '));
  }
  res.removeHeader('X-Powered-By');
  next();
});

// Session cookies must be Secure in production so the token can never be sent
// over plain HTTP. Local HTTP development still works (flag omitted there).
const COOKIE_SECURE = (process.env.VERCEL || process.env.NODE_ENV === 'production') ? '; Secure' : '';
function sessionCookie(token, maxAgeSec) {
  return `mnb_session=${token}; HttpOnly; Path=/; SameSite=Lax${COOKIE_SECURE}; Max-Age=${maxAgeSec}`;
}

// Per-IP rate limiter for public endpoints (Redis-backed via db, fails open).
function rateLimit(max, windowSec) {
  return async (req, res, next) => {
    try {
      const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || (req.socket && req.socket.remoteAddress) || 'ip';
      const ok = await db.rateHit(req.path + '|' + ip, max, windowSec);
      if (!ok) return res.status(429).json({ error: 'Too many requests. Please wait a minute and try again.' });
    } catch (e) {}
    next();
  };
}

// Serverless-friendly one-time init (Vercel invokes this module per request).
// The database, admin and demo accounts are set up once, then every request
// waits on that promise before proceeding.
let __readyPromise = null;
function ensureReady() {
  if (!__readyPromise) {
    __readyPromise = (async () => {
      await db.init();
      // Admin password: prefer ADMIN_PASSWORD, but fall back to the legacy
      // DASHBOARD_PASSWORD env var so existing deployments keep working.
      db.ensureAdmin(process.env.ADMIN_EMAIL, process.env.ADMIN_PASSWORD || process.env.DASHBOARD_PASSWORD);
      db.ensureDemo(demo.AGENT_ID);
    })();
  }
  return __readyPromise;
}
app.use((req, res, next) => { ensureReady().then(() => next()).catch(next); });

const BASE = process.env.OMNIDIM_API_BASE || 'https://backend.omnidim.io/api/v1';
const KEY = process.env.OMNIDIM_API_KEY;
const BRAND = process.env.BRAND_NAME || 'MNB Omni Caller';
const PORT = process.env.PORT || 3000;

// Treat template placeholders as "not configured". provision.sh writes
// REPLACE_ME values; without this the server would happily boot with a known
// admin password and a dead API key.
const isPlaceholder = (v) => /^(REPLACE_ME|CHANGEME|CHANGE_ME|your[-_ ]?key|your[-_ ]?password|xxx+)$/i.test(String(v || '').trim());
const fatal = (msg) => { console.error(msg); if (!process.env.VERCEL) process.exit(1); };
if (!KEY || isPlaceholder(KEY)) fatal('OMNIDIM_API_KEY is missing or still a placeholder - refusing to start.');
if (isPlaceholder(process.env.ADMIN_PASSWORD)) fatal('ADMIN_PASSWORD is still a placeholder - set a real password before starting.');
if (isPlaceholder(process.env.DASHBOARD_PASSWORD)) fatal('DASHBOARD_PASSWORD is still a placeholder - set a real password before starting.');

/* ================= Auth ================= */
function getToken(req) {
  const m = /mnb_session=([a-f0-9]{64})/.exec(req.headers.cookie || '');
  return m ? m[1] : null;
}
function currentUser(req) {
  const s = db.getSession(getToken(req) || '');
  return s ? db.findUserById(s.userId) : null;
}

// Instant alert to the admin when a new organization requests access.
// Set NTFY_TOPIC to a private topic name; install the free "ntfy" app and
// subscribe to the same topic to get push notifications on your phone.
// PRIVACY: ntfy.sh topics are PUBLIC - anyone who guesses the topic name
// receives every message on it - and CallMeBot takes its payload in a URL query
// string (logged by proxies and their server). Neither is a safe place for a
// lead's name, phone, email or notes. These alerts therefore carry NO personal
// data: they are a "something arrived, go look" ping only. The full lead detail
// goes to the admin by Resend email, which is private and authenticated.
function leadAlertText(u) {
  const org = String(u && u.org ? u.org : '').trim();
  const initial = org ? org.charAt(0).toUpperCase() + '***' : 'a new organization';
  return `New signup from ${initial}. Open the admin dashboard for the details.`;
}
async function notifyNewLead(u) {
  const body = leadAlertText(u);
  const topic = process.env.NTFY_TOPIC;
  if (topic) {
    try {
      await fetch(`https://ntfy.sh/${encodeURIComponent(topic)}`, {
        method: 'POST',
        headers: { Title: 'New MNB Omni Caller signup', Priority: 'high', Tags: 'telephone_receiver' },
        body,
      });
    } catch (e) { console.error('Lead alert failed:', e.message); }
  }
  // Optional WhatsApp ping via CallMeBot (set CALLMEBOT_APIKEY + CALLMEBOT_PHONE).
  const cbKey = process.env.CALLMEBOT_APIKEY;
  const cbPhone = process.env.CALLMEBOT_PHONE;
  if (cbKey && cbPhone) {
    try {
      await fetch(`https://api.callmebot.com/whatsapp.php?phone=${encodeURIComponent(cbPhone)}&text=${encodeURIComponent(body)}&apikey=${encodeURIComponent(cbKey)}`);
    } catch (e) { console.error('WhatsApp alert failed:', e.message); }
  }
}

/* ============ Resend transactional emails (access-request flow) ============
 * On every access request the platform sends two emails via Resend:
 *   1) admin notification (to RESEND_ADMIN_EMAIL) with the requester details
 *   2) a friendly confirmation to the requester
 * The API key lives ONLY in the RESEND_API_KEY server env var - never in the
 * frontend. If the key is absent, sending is skipped silently so nothing breaks.
 * Everything runs fire-and-forget and is wrapped in try/catch.
 */
const RESEND_KEY = process.env.RESEND_API_KEY;
const MAIL_FROM = process.env.RESEND_FROM || 'MNB Omni Caller <hello@updates.mnbresearch.com>';
const MAIL_ADMIN = process.env.RESEND_ADMIN_EMAIL || 'mnbgotyou@gmail.com';
const MAIL_REPLY_TO = process.env.RESEND_REPLY_TO || 'mnbgotyou@gmail.com';
const APP_NAME = 'MNB Omni Caller';
// Single canonical host. Never fall back to a secondary deploy (the old Render
// mirror) - a second live copy means two sets of sessions, two caches and
// payment webhooks that can land on whichever box the provider chose.
const DEMO_URL = process.env.APP_PUBLIC_URL || 'https://omni.mnbresearch.com/';
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const eesc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

const CONTACT_TO = process.env.CONTACT_TO || 'contact@mnbresearch.com';

async function resendSend({ to, subject, html, replyTo }) {
  if (!RESEND_KEY) return false; // not configured yet -> skip silently
  try {
    const resp = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${RESEND_KEY}` },
      body: JSON.stringify({ from: MAIL_FROM, to: Array.isArray(to) ? to : [to], reply_to: replyTo || MAIL_REPLY_TO, subject, html }),
    });
    if (resp.ok) return true;
    console.error('Resend send failed:', resp.status, await resp.text().catch(() => ''));
    return false;
  } catch (e) { console.error('Resend error:', e.message); return false; }
}

const LOGO_URL = process.env.EMAIL_LOGO_URL || 'https://www.mnbresearch.com/web/image/2429';
const OR_GRAD = 'linear-gradient(135deg,#ee6c0a,#ffab5e)';

function accessEmailShell(inner) {
  return `<div style="background:#f4f4f5;padding:28px 12px;font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif">
    <div style="max-width:580px;margin:0 auto;background:#fff;border-radius:16px;overflow:hidden;border:1px solid #ececec;box-shadow:0 8px 30px rgba(0,0,0,.06)">
      <div style="background:linear-gradient(135deg,#0c0c0d,#1a1310);padding:24px 28px">
        <table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
          <td style="vertical-align:middle"><img src="${LOGO_URL}" width="46" height="46" alt="MNB Omni Caller" style="display:block;border-radius:11px;border:0" /></td>
          <td style="vertical-align:middle;padding-left:14px">
            <div style="color:#fff;font-weight:800;font-size:18px;letter-spacing:-.3px">MNB Omni Caller</div>
            <div style="color:#ff9a4d;font-weight:700;font-size:11px;letter-spacing:1.2px;text-transform:uppercase;margin-top:3px">AI Voice Agents &middot; by MNB Research</div>
          </td>
        </tr></table>
      </div>
      <div style="padding:28px 28px 24px">${inner}</div>
      <div style="border-top:1px solid #eee;padding:20px 28px;background:#fafafa">
        <div style="font-size:13px;color:#666;margin-bottom:10px">
          <a href="${DEMO_URL}" style="color:#ee6c0a;text-decoration:none;font-weight:600">Live demo</a> &nbsp;&middot;&nbsp;
          <a href="https://www.mnbresearch.com/mnb-omni-caller" style="color:#ee6c0a;text-decoration:none;font-weight:600">Product page</a> &nbsp;&middot;&nbsp;
          <a href="https://wa.me/919711488481" style="color:#ee6c0a;text-decoration:none;font-weight:600">WhatsApp</a> &nbsp;&middot;&nbsp;
          <a href="mailto:contact@mnbresearch.com" style="color:#ee6c0a;text-decoration:none;font-weight:600">Email</a>
        </div>
        <div style="font-size:11px;color:#9a9a9a;line-height:1.7">
          MNB Omni Caller &middot; MNB Research &middot; +91 97114 88481<br/>
          <span style="color:#b0b0b0">Shark Tank India featured &middot; DPIIT-recognised</span>
        </div>
      </div>
    </div>
  </div>`;
}

function sendAccessRequestEmails(u) {
  if (!u || !u.email || !EMAIL_RE.test(String(u.email))) return;
  const name = u.contact || u.org || 'there';
  const firstName = String(name).trim().split(/\s+/)[0] || 'there';
  const when = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' });
  const waDigits = (u.phone || '').replace(/[^\d]/g, '');
  const btn = (href, label) => `<a href="${href}" style="display:inline-block;background:${OR_GRAD};color:#111;font-weight:700;font-size:14px;text-decoration:none;padding:12px 24px;border-radius:8px">${label}</a>`;

  // 1) Admin notification
  const row = (k, v) => v ? `<tr><td style="padding:8px 0;color:#888;font-size:13px;width:130px;vertical-align:top">${k}</td><td style="padding:8px 0;font-size:14px;color:#1a1a1a">${v}</td></tr>` : '';
  const adminInner = `
    <div style="display:inline-block;background:rgba(238,108,10,.1);color:#c25a08;font-weight:700;font-size:11px;letter-spacing:.6px;text-transform:uppercase;padding:5px 12px;border-radius:20px;margin-bottom:14px">New access request</div>
    <p style="margin:0 0 18px;font-size:15px;color:#1a1a1a;line-height:1.6">A new organization just requested access to <b>${APP_NAME}</b>. Here are their details:</p>
    <table style="width:100%;border-collapse:collapse;border-top:1px solid #f0f0f0">
      ${row('Name', eesc(u.contact || ''))}
      ${row('Organization', eesc(u.org || ''))}
      ${row('Email', `<a href="mailto:${eesc(u.email)}" style="color:#ee6c0a;text-decoration:none">${eesc(u.email)}</a>`)}
      ${row('Phone', eesc(u.phone || ''))}
      ${row('Looking for', eesc(u.note || ''))}
      ${row('Requested', eesc(when) + ' IST')}
    </table>
    <div style="margin-top:22px">
      ${btn('mailto:' + eesc(u.email), 'Reply to ' + eesc(firstName))}
      ${waDigits ? '&nbsp;&nbsp;<a href="https://wa.me/' + waDigits + '" style="display:inline-block;border:1px solid #25D366;color:#128C4B;font-weight:700;font-size:14px;text-decoration:none;padding:11px 22px;border-radius:8px">WhatsApp</a>' : ''}
    </div>`;
  resendSend({ to: MAIL_ADMIN, subject: `New access request \u2014 ${APP_NAME}: ${u.contact || u.org || u.email}`, html: accessEmailShell(adminInner) });

  // 2) Requester confirmation
  const step = (n, t) => `<tr><td style="vertical-align:top;padding:5px 12px 5px 0"><div style="width:24px;height:24px;border-radius:50%;background:${OR_GRAD};color:#111;font-weight:800;font-size:12px;text-align:center;line-height:24px">${n}</div></td><td style="vertical-align:middle;font-size:14px;color:#3a3a3a;padding:5px 0">${t}</td></tr>`;
  const reqInner = `
    <p style="margin:0 0 14px;font-size:16px;color:#1a1a1a">Hi ${eesc(firstName)},</p>
    <p style="margin:0 0 18px;font-size:15px;color:#3a3a3a;line-height:1.65">Welcome to <b>MNB Omni Caller</b> &mdash; MNB Research's human-sounding AI voice-agent platform. Your account is ready to use right now. Sign in with the email and password you just created, add a prepaid minute pack, and your agent can start placing real calls in minutes.</p>
    <div style="background:#faf7f3;border:1px solid #f0e6da;border-radius:12px;padding:16px 18px;margin:0 0 22px">
      <div style="font-weight:700;font-size:12px;letter-spacing:.6px;text-transform:uppercase;color:#c25a08;margin-bottom:10px">Getting started</div>
      <table style="border-collapse:collapse">
        ${step(1, 'Sign in to your dashboard')}
        ${step(2, 'Buy a prepaid minute pack from the Billing tab')}
        ${step(3, "Set up your agent and start calling")}
      </table>
    </div>
    <div>${btn(eesc((DEMO_URL || '').replace(/\/$/, '') + '/app'), 'Sign in to your account')}</div>
    <p style="margin:26px 0 0;font-size:14px;color:#3a3a3a">Warm regards,<br/><b>The MNB Research team</b></p>`;
  resendSend({ to: u.email, subject: 'Your MNB Omni Caller account is ready', html: accessEmailShell(reqInner) });
}

// Contact-form email: notify contact@mnbresearch.com and acknowledge the sender.
async function sendContactEmail(m) {
  const when = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' });
  const firstName = String(m.name || 'there').trim().split(/\s+/)[0] || 'there';
  const waDigits = (m.phone || '').replace(/[^\d]/g, '');
  const btn = (href, label) => `<a href="${href}" style="display:inline-block;background:${OR_GRAD};color:#111;font-weight:700;font-size:14px;text-decoration:none;padding:12px 24px;border-radius:8px">${label}</a>`;
  const row = (k, v) => v ? `<tr><td style="padding:8px 0;color:#888;font-size:13px;width:130px;vertical-align:top">${k}</td><td style="padding:8px 0;font-size:14px;color:#1a1a1a">${v}</td></tr>` : '';

  // 1) Notification to contact@mnbresearch.com (reply-to goes straight to the sender)
  const adminInner = `
    <div style="display:inline-block;background:rgba(238,108,10,.1);color:#c25a08;font-weight:700;font-size:11px;letter-spacing:.6px;text-transform:uppercase;padding:5px 12px;border-radius:20px;margin-bottom:14px">New contact message</div>
    <p style="margin:0 0 18px;font-size:15px;color:#1a1a1a;line-height:1.6">Someone just sent a message through the website contact form:</p>
    <table style="width:100%;border-collapse:collapse;border-top:1px solid #f0f0f0">
      ${row('Name', eesc(m.name || ''))}
      ${row('Email', `<a href="mailto:${eesc(m.email)}" style="color:#ee6c0a;text-decoration:none">${eesc(m.email)}</a>`)}
      ${row('Phone', eesc(m.phone || ''))}
      ${row('Subject', eesc(m.subject || ''))}
      ${row('Received', eesc(when) + ' IST')}
    </table>
    <div style="margin-top:16px;background:#faf7f3;border:1px solid #f0e6da;border-radius:12px;padding:16px 18px">
      <div style="font-weight:700;font-size:12px;letter-spacing:.6px;text-transform:uppercase;color:#c25a08;margin-bottom:8px">Message</div>
      <div style="font-size:14px;color:#1a1a1a;line-height:1.65;white-space:pre-wrap">${eesc(m.message || '')}</div>
    </div>
    <div style="margin-top:22px">
      ${btn('mailto:' + eesc(m.email), 'Reply to ' + eesc(firstName))}
      ${waDigits ? '&nbsp;&nbsp;<a href="https://wa.me/' + waDigits + '" style="display:inline-block;border:1px solid #25D366;color:#128C4B;font-weight:700;font-size:14px;text-decoration:none;padding:11px 22px;border-radius:8px">WhatsApp</a>' : ''}
    </div>`;
  const ok = await resendSend({ to: CONTACT_TO, subject: `New contact message \u2014 ${APP_NAME}: ${m.name || m.email}`, html: accessEmailShell(adminInner), replyTo: m.email });

  // 2) Acknowledgement to the sender
  const ackInner = `
    <p style="margin:0 0 14px;font-size:16px;color:#1a1a1a">Hi ${eesc(firstName)},</p>
    <p style="margin:0 0 18px;font-size:15px;color:#3a3a3a;line-height:1.65">Thanks for reaching out to <b>MNB Research</b>. We have received your message and a member of our team will get back to you shortly (usually within one business day).</p>
    <div style="background:#faf7f3;border:1px solid #f0e6da;border-radius:12px;padding:16px 18px;margin:0 0 22px">
      <div style="font-weight:700;font-size:12px;letter-spacing:.6px;text-transform:uppercase;color:#c25a08;margin-bottom:8px">Your message</div>
      <div style="font-size:14px;color:#3a3a3a;line-height:1.65;white-space:pre-wrap">${eesc(m.message || '')}</div>
    </div>
    <p style="margin:0 0 16px;font-size:15px;color:#3a3a3a;line-height:1.65">In the meantime, feel free to explore the platform live:</p>
    <div>${btn(eesc(DEMO_URL), '&#9654; View the live demo')}</div>
    <p style="margin:26px 0 0;font-size:14px;color:#3a3a3a">Warm regards,<br/><b>The MNB Research team</b></p>`;
  resendSend({ to: m.email, subject: 'We received your message \u2014 MNB Research', html: accessEmailShell(ackInner) });

  return ok;
}

app.post('/api/auth/signup', rateLimit(5, 3600), async (req, res) => {
  const { org, email, password, contact, phone, note } = req.body || {};
  if (!org || !email || !password) return res.status(400).json({ error: 'Organization, email and password are required' });
  if (!EMAIL_RE.test(String(email).trim())) return res.status(400).json({ error: 'Please enter a valid email address.' });
  if (String(org).length > 200 || String(email).length > 254) return res.status(400).json({ error: 'That organization name or email is too long.' });
  if (String(password).length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });
  if (String(password).length > 200) return res.status(400).json({ error: 'That password is too long.' });
  if (db.findUserByEmail(email)) return res.status(409).json({ error: 'An account with this email already exists' });
  // Self-serve: account is active immediately with a zero minute balance so the
  // customer can sign in and buy a prepaid pack right away.
  const user = db.createUser({ email, password, org, contact, phone, note, status: 'active' });
  const token = db.createSession(user.id); // log them straight in
  // Durability: on serverless the instance can freeze right after the response,
  // so await the shared-store write before replying or the new user + session
  // would not exist on the next request (which may hit another instance).
  await db.flush().catch(() => {});
  db.trackEvent('auth.signup', { userId: user.id, props: { org: !!user.org } });
  notifyNewLead(user);            // fire-and-forget push alert (ntfy)
  sendAccessRequestEmails(user);  // fire-and-forget Resend emails (admin + welcome)
  onNewLead(user);                // fire-and-forget integration fan-out (Sheets/webhook/Slack/WhatsApp)
  res.setHeader('Set-Cookie', sessionCookie(token, 1209600));
  res.json({ ok: true, activated: true, message: 'Your account is ready! Taking you to your dashboard...' });
});

// Public contact form -> emails contact@mnbresearch.com (reply-to the sender) + acks the sender.
app.post('/api/contact', rateLimit(5, 3600), async (req, res) => {
  const b = req.body || {};
  // Honeypot: bots fill hidden "website" field; pretend success and drop.
  if (b.website) return res.json({ ok: true });
  const name = String(b.name || '').trim();
  const email = String(b.email || '').trim();
  const phone = String(b.phone || '').trim();
  const subject = String(b.subject || '').trim();
  const message = String(b.message || '').trim();
  if (!name || !email || !message) return res.status(400).json({ error: 'Please provide your name, email and a message.' });
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'Please enter a valid email address.' });
  if (message.length > 5000 || name.length > 200) return res.status(400).json({ error: 'That message is too long.' });
  if (!RESEND_KEY) return res.status(503).json({ error: 'Email is not configured yet. Please email contact@mnbresearch.com directly.' });
  try {
    const sent = await sendContactEmail({ name, email, phone, subject, message });
    if (!sent) return res.status(502).json({ error: 'We could not send your message right now. Please try again or email contact@mnbresearch.com.' });
    res.json({ ok: true, message: 'Thanks! Your message has been sent. We will get back to you shortly.' });
  } catch (e) {
    console.error('Contact form error:', e.message);
    res.status(500).json({ error: 'Something went wrong. Please try again in a moment.' });
  }
});

/* ===================== Cashfree Payments =====================
 * Secure server-side checkout. The secret key lives ONLY in the
 * CASHFREE_SECRET_KEY env var - never in client code or the repo.
 * The per-minute rate and minimum reload are set server-side per account,
 * and minutes credited are computed from the paid amount server-side, so a
 * client can never choose their own rate. Payments are confirmed server-side
 * (order status +
 * HMAC-signed webhook) before minutes are credited, and crediting happens
 * exactly once per order. No card data is ever handled by this server. */
const CF_APP_ID = process.env.CASHFREE_APP_ID || '';
const CF_SECRET = process.env.CASHFREE_SECRET_KEY || '';
const CF_ENV = (process.env.CASHFREE_ENV || 'production').toLowerCase();
const CF_BASE = CF_ENV === 'sandbox' ? 'https://sandbox.cashfree.com/pg' : 'https://api.cashfree.com/pg';
const CF_API_VERSION = process.env.CASHFREE_API_VERSION || '2023-08-01';
const CF_READY = !!(CF_APP_ID && CF_SECRET);

// Pricing model: PREPAID CREDITS. A client buys a pack of call minutes; the
// minutes are added to their balance (user.minuteCap = total prepaid minutes)
// and consumed as they call. Nothing resets monthly. The per-minute price is
// OmniDim's rate plus a fixed markup, so every minute sold is above cost.
// Client price per minute (INR). Override anytime with the CLIENT_RATE_INR
// env var - no code change needed. Defaults to Rs 6/min.
const RATE_INR = Math.max(0.5, Number(process.env.CLIENT_RATE_INR || 12));
// Foreign (USD) default per-minute price. Override with CLIENT_RATE_USD.
// Defaults to $0.60/min so overseas clients can be billed in dollars while
// Indian clients stay in rupees - a currency the admin sets per account.
const RATE_USD = Math.max(0.05, Number(process.env.CLIENT_RATE_USD || 0.6));
// Minimum top-up (floor) so nobody buys a tiny pack. Override via env.
// India: Rs 600 (=100 min at Rs 6). Foreign: $10. The effective minimum is the
// larger of this floor and 10x the account's per-minute rate.
const MIN_RELOAD_INR = Math.max(1, Number(process.env.MIN_RELOAD_INR || 600));
const MIN_RELOAD_USD = Math.max(1, Number(process.env.MIN_RELOAD_USD || 10));
// Per-account pricing: admin sets each client's CURRENCY (INR or USD), a custom
// rate/min, and a minimum reload. Rate falls back to the global rate for that
// currency. Minimum reload defaults to 10x the rate. Balances warn at 10%
// remaining and hard-block at 5% remaining.
function userCurrency(u) { return (u && String(u.currency).toUpperCase() === 'USD') ? 'USD' : 'INR'; }
function curSymbol(cur) { return cur === 'USD' ? '$' : 'Rs '; }
function roundAmt(cur, n) { const x = Number(n) || 0; return cur === 'USD' ? Math.round(x * 100) / 100 : Math.round(x); }
function userRate(u) { const r = Number(u && u.ratePerMin) || 0; if (r > 0) return r; return userCurrency(u) === 'USD' ? RATE_USD : RATE_INR; }
function userMinReload(u) { const m = Number(u && u.minReloadInr) || 0; if (m > 0) return m; const cur = userCurrency(u); const floor = cur === 'USD' ? MIN_RELOAD_USD : MIN_RELOAD_INR; return roundAmt(cur, Math.max(floor, userRate(u) * 10)); }
const WARN_PCT = 10, BLOCK_PCT = 5;
function reloadState(cap, used) {
  cap = Number(cap) || 0; used = Number(used) || 0;
  if (cap <= 0) return { blocked: true, low: true, remaining: 0, pctLeft: 0 };
  const remaining = Math.max(0, cap - used);
  const pctLeft = (remaining / cap) * 100;
  return { blocked: pctLeft <= BLOCK_PCT, low: pctLeft <= WARN_PCT, remaining, pctLeft: Math.round(pctLeft) };
}

function cfHeaders() {
  return {
    'Content-Type': 'application/json',
    'x-api-version': CF_API_VERSION,
    'x-client-id': CF_APP_ID,
    'x-client-secret': CF_SECRET,
  };
}

// Credit a paid reload to the buyer's minute balance exactly once.
function creditOrderOnce(order) {
  if (!order || order.credited) return order;
  const user = db.findUserById(order.userId);
  if (!user) return order;
  const addMin = Number(order.minutes) || 0;
  const amt = Number(order.amount) || 0;
  const cur = order.currency || 'INR';
  db.updateUser(user.id, {
    minuteCap: (Number(user.minuteCap) || 0) + addMin,
    lastPaymentAt: new Date().toISOString(),
    status: user.status === 'pending' ? 'active' : user.status,
  });
  order.credited = true;
  order.status = 'PAID';
  db.trackEvent('payment.succeeded', { userId: order.userId, props: { amount: order.amount, currency: order.currency, minutes: addMin } });
  order.creditedAt = new Date().toISOString();
  db.saveOrder(order);
  try {
    resendSend({
      to: MAIL_ADMIN,
      subject: `Payment received - ${cur} ${amt}: ${user.contact || user.org || user.email}`,
      html: accessEmailShell(`<p style="font-size:15px;color:#1a1a1a">A reload payment was completed on ${APP_NAME}.</p>
        <p style="font-size:14px;color:#1a1a1a">Amount: <b>${eesc(cur)} ${eesc(String(amt))}</b><br>
        Minutes added: <b>${addMin}</b> (at ${eesc(cur)} ${eesc(String(order.rate || ''))}/min)<br>
        Customer: ${eesc(user.contact || '')} &lt;${eesc(user.email)}&gt;<br>
        New balance: <b>${eesc(String(Number(user.minuteCap) || 0))}</b> minutes<br>
        Order: ${eesc(order.orderId)}</p>`),
    });
  } catch (e) {}
  try {
    resendSend({
      to: user.email,
      subject: `Payment received - ${addMin} minutes added | MNB Omni Caller`,
      html: accessEmailShell(`<p style="font-size:16px;color:#1a1a1a">Thank you for your reload!</p>
        <p style="font-size:14px;color:#3a3a3a;line-height:1.65">Your payment was successful and <b>${addMin} calling minutes</b> have been added to your MNB Omni Caller account.</p>
        <table style="width:100%;border-collapse:collapse;border-top:1px solid #f0f0f0;margin-top:8px">
          <tr><td style="padding:8px 0;color:#888;font-size:13px;width:150px">Amount paid</td><td style="padding:8px 0;font-size:14px;color:#1a1a1a">${eesc(cur)} ${eesc(String(amt))}</td></tr>
          <tr><td style="padding:8px 0;color:#888;font-size:13px">Rate</td><td style="padding:8px 0;font-size:14px;color:#1a1a1a">${eesc(cur)} ${eesc(String(order.rate || ''))} / min</td></tr>
          <tr><td style="padding:8px 0;color:#888;font-size:13px">Minutes added</td><td style="padding:8px 0;font-size:14px;color:#1a1a1a">${addMin}</td></tr>
          <tr><td style="padding:8px 0;color:#888;font-size:13px">Order ID</td><td style="padding:8px 0;font-size:14px;color:#1a1a1a">${eesc(order.orderId)}</td></tr>
        </table>
        <p style="font-size:13px;color:#9a9a9a;margin-top:16px">This is your receipt. For any billing question, reply to this email or write to contact@mnbresearch.com.</p>`),
    });
  } catch (e) {}
  return order;
}

// Reload catalog: the caller's per-account rate, minimum reload, and a few
// suggested top-up amounts (each shown with the minutes it buys).
app.get('/api/pay/plans', (req, res) => {
  const user = currentUser(req) || {};
  const cur = userCurrency(user);
  const rate = userRate(user);
  const minReload = userMinReload(user);
  const presets = [minReload, minReload * 3, minReload * 5, minReload * 10].map((a) => ({ amount: roundAmt(cur, a), minutes: Math.floor(roundAmt(cur, a) / rate) }));
  res.json({ ready: CF_READY, mode: CF_ENV, ratePerMin: rate, minReload, currency: cur, symbol: curSymbol(cur), presets });
});

// A client's own purchase history (receipts).
app.get('/api/pay/orders', (req, res) => {
  const user = currentUser(req);
  if (!user) return res.status(401).json({ error: 'Please sign in.' });
  const orders = db.listOrdersByUser(user.id)
    .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0))
    .map((o) => ({ orderId: o.orderId, amount: o.amount, currency: o.currency || 'INR', minutes: o.minutes, rate: o.rate, status: o.status, credited: !!o.credited, createdAt: o.createdAt }));
  res.json({ orders });
});

// Create a Cashfree order for the logged-in user. Amount is set server-side.
app.post('/api/pay/create-order', rateLimit(20, 3600), async (req, res) => {
  const user = currentUser(req);
  if (!user) return res.status(401).json({ error: 'Please sign in to make a purchase.' });
  if (user.demo) return res.status(403).json({ error: 'The demo account cannot make purchases.' });
  if (!CF_READY) return res.status(503).json({ error: 'Payments are not configured yet. Please contact support.' });
  const cur = userCurrency(user);
  const sym = curSymbol(cur);
  const rate = userRate(user);
  const minReload = userMinReload(user);
  const amount = roundAmt(cur, Number((req.body || {}).amount || 0));
  if (!Number.isFinite(amount) || amount <= 0) return res.status(400).json({ error: 'Please enter a reload amount.' });
  if (amount < minReload) return res.status(400).json({ error: `The minimum reload is ${sym}${minReload}.` });
  if (amount > 1000000) return res.status(400).json({ error: 'That amount is too large. Please contact us for large reloads.' });
  const minutes = Math.floor(amount / rate);
  if (minutes < 1) return res.status(400).json({ error: 'That amount is too small for any minutes.' });

  const phone = String((req.body || {}).phone || user.phone || '').replace(/[^\d]/g, '').slice(-10);
  const orderId = 'mnb_' + Date.now() + '_' + crypto.randomBytes(4).toString('hex');
  const base = (DEMO_URL || '').replace(/\/$/, '');
  const payload = {
    order_id: orderId,
    order_amount: amount,
    order_currency: cur,
    customer_details: {
      customer_id: 'u_' + user.id,
      customer_name: String(user.contact || user.org || 'MNB Customer').slice(0, 100),
      customer_email: user.email,
      customer_phone: phone.length >= 10 ? phone : '9999999999',
    },
    order_meta: {
      return_url: `${base}/app?order_id={order_id}`,
      notify_url: `${base}/api/pay/webhook`,
    },
    order_note: `Reload ${minutes} min at ${sym}${rate}/min`,
  };
  try {
    const resp = await fetch(`${CF_BASE}/orders`, { method: 'POST', headers: cfHeaders(), body: JSON.stringify(payload) });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || !data.payment_session_id) {
      console.error('Cashfree create-order failed:', resp.status, data && data.message);
      return res.status(502).json({ error: (data && data.message) || 'Could not start the payment. Please try again.' });
    }
    db.saveOrder({ orderId, userId: user.id, amount, currency: cur, minutes, rate, status: 'CREATED', credited: false, createdAt: new Date().toISOString() });
    db.trackEvent('checkout.started', { userId: user.id, props: { amount, currency: cur, minutes } });
    await db.flush().catch(() => {}); // order must be durable so the webhook (another instance) can find + credit it
    res.json({ ok: true, order_id: orderId, payment_session_id: data.payment_session_id, mode: CF_ENV });
  } catch (e) {
    console.error('Cashfree create-order error:', e.message);
    res.status(500).json({ error: 'Payment service is unavailable right now. Please try again.' });
  }
});

// Verify an order server-side and credit minutes if paid (idempotent).
app.get('/api/pay/status/:orderId', async (req, res) => {
  const user = currentUser(req);
  if (!user) return res.status(401).json({ error: 'Please sign in.' });
  const order = db.getOrder(req.params.orderId);
  if (!order || order.userId !== user.id) return res.status(404).json({ error: 'Order not found.' });
  if (!CF_READY) return res.status(503).json({ error: 'Payments are not configured.' });
  try {
    const resp = await fetch(`${CF_BASE}/orders/${encodeURIComponent(order.orderId)}`, { headers: cfHeaders() });
    const data = await resp.json().catch(() => ({}));
    const paid = !!(data && data.order_status === 'PAID');
    if (paid) { creditOrderOnce(order); await db.flush().catch(() => {}); }
    res.json({ ok: true, status: paid ? 'PAID' : (data && data.order_status) || order.status, credited: !!order.credited, minutes: order.minutes });
  } catch (e) {
    console.error('Cashfree status error:', e.message);
    res.status(500).json({ error: 'Could not check payment status.' });
  }
});

// Cashfree webhook - HMAC-signature verified, credits idempotently.
app.post('/api/pay/webhook', async (req, res) => {
  try {
    if (!CF_SECRET) return res.status(503).end();
    const signature = req.get('x-webhook-signature') || '';
    const timestamp = req.get('x-webhook-timestamp') || '';
    const raw = req.rawBody ? req.rawBody.toString('utf8') : JSON.stringify(req.body || {});
    const expected = crypto.createHmac('sha256', CF_SECRET).update(timestamp + raw).digest('base64');
    const a = Buffer.from(signature); const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      console.error('Cashfree webhook: signature mismatch');
      return res.status(401).end();
    }
    const body = req.body || {};
    const orderId = body && body.data && body.data.order && body.data.order.order_id;
    if (orderId && /PAYMENT_SUCCESS/i.test(String(body.type || ''))) {
      const order = db.getOrder(orderId);
      if (order) { creditOrderOnce(order); await db.flush().catch(() => {}); }
    }
    res.status(200).json({ ok: true });
  } catch (e) {
    console.error('Cashfree webhook error:', e.message);
    res.status(200).json({ ok: true });
  }
});

app.post('/api/auth/login', rateLimit(20, 900), async (req, res) => {
  const { email, password } = req.body || {};
  const user = email && db.findUserByEmail(email);
  if (!user || !db.verifyPassword(password || '', user.passHash)) {
    return res.status(401).json({ error: 'Wrong email or password' });
  }
  if (user.status === 'pending') return res.status(403).json({ error: 'Your access request is still pending approval' });
  if (user.status !== 'active') return res.status(403).json({ error: 'Your access has been revoked' });
  const token = db.createSession(user.id);
  await db.flush().catch(() => {}); // durable write before responding (serverless-safe)
  db.trackEvent('auth.login', { userId: user.id, props: {} });
  res.setHeader('Set-Cookie', sessionCookie(token, 1209600));
  res.json({ ok: true });
});

app.post('/api/auth/logout', (req, res) => {
  db.destroySession(getToken(req) || '');
  res.setHeader('Set-Cookie', sessionCookie('', 0));
  res.json({ ok: true });
});

// One-click read-only demo login (no password) \u2014 powers "View live demo".
app.post('/api/auth/demo', rateLimit(30, 3600), async (req, res) => {
  const u = db.getDemoUser();
  if (!u) return res.status(503).json({ error: 'Demo is warming up, please try again in a moment.' });
  const token = db.createSession(u.id);
  await db.flush().catch(() => {}); // durable write before responding (serverless-safe)
  res.setHeader('Set-Cookie', sessionCookie(token, 86400));
  res.json({ ok: true });
});

// Change password (signed-in users).
app.post('/api/auth/change-password', rateLimit(10, 900), (req, res) => {
  const user = currentUser(req);
  if (!user) return res.status(401).json({ error: 'Please sign in.' });
  if (user.demo) return res.status(403).json({ error: 'The demo account password cannot be changed.' });
  const { currentPassword, newPassword } = req.body || {};
  if (!db.verifyPassword(currentPassword || '', user.passHash)) return res.status(403).json({ error: 'Your current password is incorrect.' });
  if (String(newPassword || '').length < 8) return res.status(400).json({ error: 'New password must be at least 8 characters.' });
  db.updateUser(user.id, { passHash: db.hashPassword(newPassword) });
  res.json({ ok: true, message: 'Password updated successfully.' });
});

// Forgot password - emails a single-use reset link. Never reveals whether an
// account exists (no email enumeration).
app.post('/api/auth/forgot-password', rateLimit(5, 3600), (req, res) => {
  const email = String((req.body || {}).email || '').trim();
  const generic = { ok: true, message: 'If an account exists for that email, a password reset link is on its way.' };
  if (!EMAIL_RE.test(email)) return res.json(generic);
  const token = db.createResetToken(email);
  if (token) {
    const base = (DEMO_URL || '').replace(/\/$/, '');
    const link = `${base}/reset.html?token=${token}`;
    const inner = `<p style="margin:0 0 14px;font-size:16px;color:#1a1a1a">Reset your password</p>
      <p style="margin:0 0 18px;font-size:15px;color:#3a3a3a;line-height:1.65">We received a request to reset your MNB Omni Caller password. Click the button below to choose a new one. This link expires in 30 minutes. If you did not request this, you can safely ignore this email.</p>
      <div style="margin:0 0 18px"><a href="${link}" style="display:inline-block;background:${OR_GRAD};color:#111;font-weight:700;font-size:14px;text-decoration:none;padding:12px 24px;border-radius:8px">Reset password</a></div>
      <p style="margin:0;font-size:12px;color:#9a9a9a;word-break:break-all">Or paste this link into your browser: ${eesc(link)}</p>`;
    resendSend({ to: email, subject: 'Reset your MNB Omni Caller password', html: accessEmailShell(inner) });
  }
  res.json(generic);
});

// Reset password with a valid token.
app.post('/api/auth/reset-password', rateLimit(10, 3600), (req, res) => {
  const { token, newPassword } = req.body || {};
  if (String(newPassword || '').length < 8) return res.status(400).json({ error: 'New password must be at least 8 characters.' });
  const email = db.consumeResetToken(token);
  if (!email) return res.status(400).json({ error: 'This reset link is invalid or has expired. Please request a new one.' });
  const user = db.findUserByEmail(email);
  if (!user) return res.status(400).json({ error: 'Account not found.' });
  db.updateUser(user.id, { passHash: db.hashPassword(newPassword) });
  db.destroyUserSessions(user.id); // sign out everywhere after a reset
  res.json({ ok: true, message: 'Your password has been reset. You can now sign in with your new password.' });
});

app.get('/api/me', async (req, res) => {
  const user = currentUser(req);
  if (!user) return res.json({ authed: false, brand: BRAND });
  let usage = null;
  if (user.demo) usage = 372;
  else if (user.role === 'client') usage = await getUsageMinutes(user).catch(() => null);
  res.json({
    authed: true, brand: BRAND,
    user: {
      email: user.email, org: user.org, role: user.role, demo: !!user.demo,
      minuteCap: user.minuteCap, usedMinutes: usage,
      remainingMinutes: (usage != null) ? Math.max(0, (Number(user.minuteCap) || 0) - usage) : null,
      ratePerMin: userRate(user), minReload: userMinReload(user),
      currency: userCurrency(user), symbol: curSymbol(userCurrency(user)),
      lowBalance: (usage != null) ? reloadState(user.minuteCap, usage).low : false,
      reloadNeeded: (usage != null) ? reloadState(user.minuteCap, usage).blocked : false,
      agentIds: user.agentIds || [], numberIds: user.numberIds || [],
      businessType: user.businessType || 'general',
      agentCap: user.role === 'admin' ? 0 : (user.agentCap || 5),
    },
  });
});

/* ================= Public web voice widget (no login required) =================
 * A visitor on the OWNER's own website talks to the owner's AI agent in the
 * browser. No MNB account is needed by the visitor. The widget key maps to one
 * owner + one agent; the owner's prepaid minute balance is enforced here, so a
 * public page can never spend beyond what the owner has paid for. Registered
 * before the auth guard so it stays public; CORS-open because it is embedded on
 * third-party sites and returns only a single-use, expiring ws_url. */
function widgetCors(res) {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Headers', 'Content-Type');
  res.set('Access-Control-Allow-Methods', 'POST, OPTIONS');
}
app.options('/api/widget/:key/session', (req, res) => { widgetCors(res); res.status(204).end(); });
app.post('/api/widget/:key/session', rateLimit(20, 600), async (req, res) => {
  widgetCors(res);
  try {
    const w = db.getWidget(req.params.key);
    if (!w || w.disabled) return res.status(404).json({ error: 'This voice widget is not available.' });
    const owner = db.findUserById(w.userId);
    if (!owner || owner.status !== 'active') return res.status(403).json({ error: 'This voice widget is currently unavailable.' });
    const cap = Number(owner.minuteCap) || 0;
    const used = await getUsageMinutes(owner).catch(() => 0);
    if (reloadState(cap, used).blocked) return res.status(402).json({ error: 'This voice assistant is temporarily offline. Please try again later.' });
    const body = { agent_id: Number(w.agentId), type: 'voice' };
    if (req.body && req.body.custom_variables && typeof req.body.custom_variables === 'object') body.custom_variables = req.body.custom_variables;
    const { status, data } = await omni('POST', '/sessions/create', { body });
    if (status < 200 || status >= 300 || !data || !data.ws_url) return res.status(502).json({ error: 'Could not start the voice session.' });
    invalidateUsage(owner.id);
    res.json({ ws_url: data.ws_url, expires_at: data.expires_at || null });
  } catch (e) { res.status(502).json({ error: 'Could not start the voice session.' }); }
});

/* Hosted embed loader. The client pastes one <script> tag on their site; this
 * file injects a floating "Talk to us" button that opens a live voice call with
 * their agent. Served publicly with CORS so it loads on any domain. */
app.get('/omni-widget.js', (req, res) => {
  res.set('Content-Type', 'application/javascript; charset=utf-8');
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Cache-Control', 'public, max-age=300');
  res.end(WIDGET_LOADER_JS);
});
const WIDGET_LOADER_JS = [
  '(function(){',
  '  var s=document.currentScript;',
  '  if(!s){var ss=document.getElementsByTagName("script");s=ss[ss.length-1];}',
  '  var key=s.getAttribute("data-mnb-widget");if(!key)return;',
  '  var base=s.src.replace(/\\/omni-widget\\.js.*/,"");',
  '  var label=s.getAttribute("data-label")||"Talk to us";',
  '  var color=s.getAttribute("data-color")||"#ff7a18";',
  '  var css="#mnbw-btn{position:fixed;bottom:22px;right:22px;z-index:2147483000;border:none;border-radius:40px;padding:14px 20px;font:600 15px system-ui,sans-serif;color:#111;background:"+color+";box-shadow:0 10px 30px rgba(0,0,0,.25);cursor:pointer;display:flex;gap:9px;align-items:center}"',
  '   +"#mnbw-btn.live{background:#e5484d;color:#fff}#mnbw-dot{width:9px;height:9px;border-radius:50%;background:#111}#mnbw-btn.live #mnbw-dot{background:#fff;animation:mnbwp 1s infinite}@keyframes mnbwp{0%,100%{opacity:1}50%{opacity:.3}}";',
  '  var st=document.createElement("style");st.textContent=css;document.head.appendChild(st);',
  '  var btn=document.createElement("button");btn.id="mnbw-btn";btn.innerHTML=\'<span id="mnbw-dot"></span><span id="mnbw-lbl"></span>\';',
  '  document.body.appendChild(btn);btn.querySelector("#mnbw-lbl").textContent=label;',
  '  var session=null,sdkReady=null;',
  '  function loadSdk(){if(sdkReady)return sdkReady;sdkReady=new Promise(function(res,rej){if(window.OmnidimensionClient)return res();var x=document.createElement("script");x.src="https://unpkg.com/@omnidim-ai/client";x.onload=function(){res();};x.onerror=function(){rej();};document.head.appendChild(x);});return sdkReady;}',
  '  function setLive(v){btn.classList.toggle("live",v);btn.querySelector("#mnbw-lbl").textContent=v?"End call":label;}',
  '  function stop(){try{session&&session.stop();}catch(e){}session=null;setLive(false);}',
  '  btn.addEventListener("click",function(){',
  '    if(session){stop();return;}',
  '    btn.querySelector("#mnbw-lbl").textContent="Connecting...";',
  '    fetch(base+"/api/widget/"+key+"/session",{method:"POST",headers:{"Content-Type":"application/json"},body:"{}"})',
  '      .then(function(r){return r.json();}).then(function(j){',
  '        if(!j||!j.ws_url){btn.querySelector("#mnbw-lbl").textContent=(j&&j.error)||"Unavailable";setTimeout(function(){setLive(false);},2500);return;}',
  '        return loadSdk().then(function(){session=new window.OmnidimensionClient.WebSession();',
  '          session.on&&session.on("status",function(x){if(x&&(x.state==="ended"||x==="ended"))stop();});',
  '          session.on&&session.on("error",function(){stop();});',
  '          return session.start({wsUrl:j.ws_url}).then(function(){setLive(true);});});',
  '      }).catch(function(){btn.querySelector("#mnbw-lbl").textContent="Unavailable";setTimeout(function(){setLive(false);},2500);});',
  '  });',
  '})();'
].join('\n');

/* =======================================================================
 * PUBLIC VERSIONED API  -  /api/v1
 *
 * Authenticated by customer API key (not the dashboard session cookie), so it
 * is mounted BEFORE the cookie gate below. Every route is scoped to the key
 * owner's own agents/data and gated on an explicit scope. The router ends in
 * its own 404 so a bad v1 path never falls through to the cookie gate.
 *
 * Keys are accepted in a header only - never in the query string, which would
 * leak the secret into access logs, proxies and browser history.
 * ===================================================================== */
// Whitelabel guard: never let the upstream provider's name reach a customer
// through our own API responses.
const scrub = (v) => String(v == null ? '' : v).replace(/omni\s?dimension|omnidim/gi, BRAND);

// Per-key rate limit for the public API (declared before use by apiKeyAuth).
const API_RATE_MAX = Number(process.env.API_RATE_MAX || 120);
const API_RATE_WINDOW = Number(process.env.API_RATE_WINDOW || 60);

const v1 = express.Router();

function apiErr(res, status, code, message, extra) {
  return res.status(status).json({ error: Object.assign({ code, message }, extra || {}) });
}

async function apiKeyAuth(req, res, next) {
  const hdr = String(req.get('authorization') || '');
  const presented = hdr.toLowerCase().startsWith('bearer ')
    ? hdr.slice(7).trim()
    : String(req.get('x-api-key') || '').trim();
  // Check this BEFORE "missing credentials": someone who put the key in the URL
  // did supply one, and needs to be told where it belongs rather than that it
  // is absent. (Keys in query strings leak into access logs and proxies.)
  if (req.query.api_key || req.query.key) {
    return apiErr(res, 400, 'key_in_query', 'API keys must be sent in a header ("Authorization: Bearer ..." or "X-API-Key"), never in the query string.');
  }
  if (!presented) {
    return apiErr(res, 401, 'missing_credentials', 'Provide your key as "Authorization: Bearer mnb_sk_..." or an X-API-Key header.');
  }
  const rec = db.verifyApiKey(presented);
  if (!rec) return apiErr(res, 401, 'invalid_key', 'That API key is invalid, expired or revoked.');
  const owner = db.findUserById(rec.userId);
  if (!owner || owner.status !== 'active') return apiErr(res, 403, 'account_inactive', 'The account that owns this key is not active.');

  // Per-key rate limit (separate from the per-IP limiter on public forms).
  const ok = await db.rateHit('apikey:' + rec.id, API_RATE_MAX, API_RATE_WINDOW);
  if (!ok) {
    res.setHeader('Retry-After', String(API_RATE_WINDOW));
    return apiErr(res, 429, 'rate_limited', `Rate limit exceeded: ${API_RATE_MAX} requests per ${API_RATE_WINDOW}s for this key.`);
  }
  req.apiKey = rec;
  req.user = owner;          // lets existing ownership helpers work unchanged
  db.touchApiKey(rec.id);
  next();
}
function requireScope(scope) {
  return (req, res, next) => {
    if (!req.apiKey || !req.apiKey.scopes.includes(scope)) {
      return apiErr(res, 403, 'insufficient_scope', `This key is missing the "${scope}" scope.`, { required: scope, granted: (req.apiKey && req.apiKey.scopes) || [] });
    }
    next();
  };
}

function pageParams(req) {
  const page = Math.max(1, Number(req.query.page) || 1);
  const size = Math.min(100, Math.max(1, Number(req.query.page_size) || 25));
  return { page, size };
}

v1.use(express.json({ limit: '256kb' }));
v1.use(apiKeyAuth);

// Identity / health - any valid key, no scope needed.
v1.get('/ping', (req, res) => res.json({
  ok: true, product: 'MNB Omni Caller', version: 'v1',
  key: { id: req.apiKey.id, name: req.apiKey.name, scopes: req.apiKey.scopes },
  org: req.user.org || null,
  server_time: new Date().toISOString(),
}));

// Agents assigned to this account.
v1.get('/agents', requireScope('agents:read'), async (req, res) => {
  try {
    const { data } = await omni('GET', '/agents');
    const all = data.bots || data.agents || [];
    const mine = isAdmin(req) ? all : all.filter((a) => req.user.agentIds.includes(Number(a.id)));
    const { page, size } = pageParams(req);
    res.json({
      data: mine.slice((page - 1) * size, page * size).map((a) => ({
        id: a.id, name: scrub(a.name), voice: a.voice_name || null, model: a.llm_service || null, languages: a.language || null,
      })),
      pagination: { page, page_size: size, total: mine.length },
    });
  } catch (e) { apiErr(res, 502, 'upstream_error', 'Could not load agents right now.'); }
});

// Call history, scoped to this account's agents.
v1.get('/calls', requireScope('calls:read'), async (req, res) => {
  try {
    const { page, size } = pageParams(req);
    const rows = await recentLogs(req, 100);
    const slice = rows.slice((page - 1) * size, page * size);
    res.json({
      data: slice.map((l) => ({
        id: l.id, agent: scrub(l.bot_name), to: l.to_number, from: l.from_number,
        direction: l.call_direction, status: l.call_status, duration: l.call_duration,
        sentiment: l.sentiment_score || null, started_at: l.time_of_call,
      })),
      pagination: { page, page_size: size, total: rows.length },
    });
  } catch (e) { apiErr(res, 502, 'upstream_error', 'Could not load calls right now.'); }
});

v1.get('/calls/:id', requireScope('calls:read'), async (req, res) => {
  try {
    const log = await fetchLog(req, req.params.id); // enforces tenant ownership
    if (!log) return apiErr(res, 404, 'not_found', 'No call with that id on your account.');
    res.json({ data: { id: log.id, agent: scrub(log.bot_name), to: log.to_number, status: log.call_status, duration: log.call_duration, sentiment: log.sentiment_score || null, started_at: log.time_of_call, transcript: log.conversation || null } });
  } catch (e) { apiErr(res, 502, 'upstream_error', 'Could not load that call.'); }
});

// Place a call. Honours the same minute balance and Do-Not-Call rules as the UI.
v1.post('/calls', requireScope('calls:write'), async (req, res) => {
  const b = req.body || {};
  const agentId = Number(b.agent_id);
  const to = String(b.to_number || '').trim();
  if (!agentId || !to) return apiErr(res, 400, 'invalid_request', 'agent_id and to_number are required.');
  if (!/^\+?[\d\s()-]{6,20}$/.test(to)) return apiErr(res, 400, 'invalid_number', 'to_number must be a phone number including country code.');
  if (!ownsAgent(req, agentId)) return apiErr(res, 403, 'forbidden', 'That agent is not assigned to your account.');
  if (isBlocked(req.user.id, to)) return apiErr(res, 403, 'do_not_call', 'That number is on your Do-Not-Call list.');
  if (!isAdmin(req)) {
    const cap = Number(req.user.minuteCap) || 0;
    const used = await getUsageMinutes(req.user).catch(() => 0);
    const st = reloadState(cap, used);
    if (st.blocked) return apiErr(res, 402, 'insufficient_minutes', 'Not enough calling minutes. Reload from the dashboard.', { remaining: st.remaining });
  }
  try {
    const { status, data } = await omni('POST', '/calls/dispatch', { body: { agent_id: agentId, to_number: to, call_context: b.context || undefined } });
    invalidateUsage(req.user.id);
    db.trackEvent('api.call_dispatched', { userId: req.user.id, props: { keyId: req.apiKey.id, agentId } });
    if (status >= 400) return apiErr(res, 502, 'dispatch_failed', 'The call could not be placed.');
    res.status(202).json({ data: { accepted: true, request_id: data.requestId || data.request_id || null } });
  } catch (e) { apiErr(res, 502, 'upstream_error', 'The call could not be placed.'); }
});

v1.get('/contacts', requireScope('contacts:read'), (req, res) => {
  const d = db.getUserData(req.user.id);
  const all = Array.isArray(d.contacts) ? d.contacts : [];
  const { page, size } = pageParams(req);
  res.json({ data: all.slice((page - 1) * size, page * size), pagination: { page, page_size: size, total: all.length } });
});

v1.put('/contacts', requireScope('contacts:write'), async (req, res) => {
  const list = (req.body || {}).contacts;
  if (!Array.isArray(list)) return apiErr(res, 400, 'invalid_request', 'Send { "contacts": [...] }.');
  db.setUserBucket(req.user.id, 'contacts', list.slice(0, 2000));
  await db.flush().catch(() => {});
  res.json({ data: { saved: Math.min(list.length, 2000) } });
});

v1.get('/analytics/summary', requireScope('analytics:read'), async (req, res) => {
  try {
    const rows = await recentLogs(req, 100);
    const done = rows.filter((l) => String(l.call_status || '').toLowerCase() === 'completed');
    const pos = rows.filter((l) => /positive/i.test(l.sentiment_score || '')).length;
    res.json({ data: { calls: rows.length, connected: done.length, connect_rate_pct: rows.length ? Math.round(done.length / rows.length * 100) : 0, positive: pos } });
  } catch (e) { apiErr(res, 502, 'upstream_error', 'Could not build the summary.'); }
});

v1.use((req, res) => apiErr(res, 404, 'unknown_endpoint', `No such v1 endpoint: ${req.method} ${req.path}. See /api/v1-openapi.json`));

app.use('/api/v1', v1);

// OpenAPI document (public - describes the surface, grants nothing).
app.get('/api/v1-openapi.json', (req, res) => {
  const base = (process.env.APP_PUBLIC_URL || 'https://omni.mnbresearch.com').replace(/\/+$/, '');
  const scopeList = db.ALL_SCOPES;
  const page = [
    { name: 'page', in: 'query', schema: { type: 'integer', minimum: 1, default: 1 } },
    { name: 'page_size', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100, default: 25 } },
  ];
  res.json({
    openapi: '3.0.3',
    info: { title: 'MNB Omni Caller API', version: '1.0.0', description: 'Authenticated with a customer API key. Send it as "Authorization: Bearer mnb_sk_..." or "X-API-Key". Keys are never accepted in the query string. Scopes: ' + scopeList.join(', ') },
    servers: [{ url: base + '/api/v1' }],
    components: {
      securitySchemes: {
        bearerAuth: { type: 'http', scheme: 'bearer' },
        apiKeyHeader: { type: 'apiKey', in: 'header', name: 'X-API-Key' },
      },
      schemas: {
        Error: { type: 'object', properties: { error: { type: 'object', properties: { code: { type: 'string' }, message: { type: 'string' } } } } },
        Pagination: { type: 'object', properties: { page: { type: 'integer' }, page_size: { type: 'integer' }, total: { type: 'integer' } } },
      },
    },
    security: [{ bearerAuth: [] }, { apiKeyHeader: [] }],
    paths: {
      '/ping': { get: { summary: 'Verify a key and see its scopes', responses: { 200: { description: 'OK' }, 401: { description: 'Invalid key' } } } },
      '/agents': { get: { summary: 'List agents on your account', parameters: page, responses: { 200: { description: 'OK' }, 403: { description: 'Missing agents:read' } } } },
      '/calls': {
        get: { summary: 'List recent calls', parameters: page, responses: { 200: { description: 'OK' }, 403: { description: 'Missing calls:read' } } },
        post: { summary: 'Place an outbound call', responses: { 202: { description: 'Accepted' }, 402: { description: 'Out of minutes' }, 403: { description: 'Do-Not-Call or missing calls:write' } } },
      },
      '/calls/{id}': { get: { summary: 'Fetch one call with transcript', parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }], responses: { 200: { description: 'OK' }, 404: { description: 'Not on your account' } } } },
      '/contacts': {
        get: { summary: 'List saved contacts', parameters: page, responses: { 200: { description: 'OK' } } },
        put: { summary: 'Replace saved contacts', responses: { 200: { description: 'OK' } } },
      },
      '/analytics/summary': { get: { summary: 'Call volume and connect rate', responses: { 200: { description: 'OK' } } } },
    },
  });
});

app.use('/api', (req, res, next) => {
  if (req.path.startsWith('/auth/') || req.path === '/me') return next();
  const user = currentUser(req);
  if (!user || user.status !== 'active') return res.status(401).json({ error: 'Not authenticated' });
  req.user = user;
  next();
});

// Demo users: read-only. Serve realistic sample data for reads; block every write.
const DEMO_WRITE_MSG = 'This is a read-only live demo. Request access to place real calls, train agents and manage your own clients.';
app.use('/api', (req, res, next) => {
  if (!req.user || !req.user.demo) return next();
  if (req.method !== 'GET') return res.status(403).json({ error: DEMO_WRITE_MSG });
  const p = req.path;
  // v6 + personalization read endpoints serve sample/catalog data -> let them through
  if (p === '/verticals' || p === '/analytics/overview' || p === '/calls/live' ||
      p === '/personalization' || p === '/modules' ||
      p.startsWith('/analytics/call/') || p.endsWith('/transcript')) return next();
  if (p === '/agents') return res.json({ bots: [demo.agent], total_records: 1 });
  if (p.startsWith('/agents/')) return res.json(demo.agent);
  if (p === '/calls/logs') return res.json(demo.pagedLogs(Number(req.query.pageno) || 1, Number(req.query.pagesize) || 20, req.query.call_status || ''));
  if (p.startsWith('/calls/logs/')) { const id = Number(p.split('/').pop()); return res.json(demo.logs.find((l) => l.id === id) || {}); }
  if (p === '/knowledge') return res.json({ success: true, files: demo.knowledge });
  if (p === '/numbers') return res.json({ success: true, phone_numbers: demo.numbers });
  if (p === '/campaigns') return res.json({ records: demo.campaigns, bulk_calls: demo.campaigns });
  if (p === '/voices') return res.json({ voices: [] });
  if (p === '/llms') return res.json({ llms: [] });
  return res.json({});
});

function adminOnly(req, res, next) {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'Admin access required' });
  next();
}
const isAdmin = (req) => req.user.role === 'admin';
const ownsAgent = (req, agentId) => isAdmin(req) || req.user.agentIds.includes(Number(agentId));

/* ================= OmniDim proxy helpers ================= */
// The OmniDim key + base can be changed at runtime by a super-admin from the
// dashboard (stored server-side in settings) and otherwise fall back to env.
// This lets you rotate the OmniDim API key without a redeploy.
function omniKey() { try { return pref('omnidim', 'apiKey', 'OMNIDIM_API_KEY') || ''; } catch (e) { return process.env.OMNIDIM_API_KEY || ''; } }
function omniBase() { try { return pref('omnidim', 'apiBase', 'OMNIDIM_API_BASE') || BASE; } catch (e) { return BASE; } }

async function omni(method, upstreamPath, { query, body } = {}) {
  const qs = query ? '?' + new URLSearchParams(query).toString() : '';
  const resp = await fetch(omniBase() + upstreamPath + qs, {
    method,
    headers: { Authorization: `Bearer ${omniKey()}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await resp.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { raw: text }; }
  return { status: resp.status, data };
}

function relay(method, upstreamPathFn, opts = {}) {
  return async (req, res) => {
    try {
      const upstreamPath = typeof upstreamPathFn === 'function' ? upstreamPathFn(req) : upstreamPathFn;
      const { status, data } = await omni(method, upstreamPath, {
        query: opts.passQuery ? req.query : undefined,
        body: ['POST', 'PUT', 'PATCH'].includes(method) ? req.body : undefined,
      });
      res.status(status).json(data);
    } catch (err) {
      console.error(err);
      res.status(502).json({ error: 'Upstream request failed', detail: String(err.message || err) });
    }
  };
}

/* ================= Multi-tenant ownership guards =================
 * The whole platform shares ONE OmniDim account, so every call log, recording
 * and campaign lives in the same upstream namespace. Without an explicit
 * per-tenant check, any signed-in client could read (or edit/delete) another
 * client's data just by changing an id in the URL. These helpers scope access
 * to the agents each client actually owns (req.user.agentIds). Admins bypass.
 */

// The client's own agents as {id, name}, cached briefly. Used to scope campaigns.
const _agentsCache = new Map(); // userId -> {at, agents}
async function ownedAgents(req) {
  const c = _agentsCache.get(req.user.id);
  if (c && Date.now() - c.at < 60000) return c.agents;
  let agents = [];
  try {
    const { status, data } = await omni('GET', '/agents', { query: { pageno: 1, pagesize: 150 } });
    if (status === 200) {
      const ids = new Set((req.user.agentIds || []).map(Number));
      agents = ((data && data.bots) || [])
        .filter((b) => ids.has(Number(b.id)))
        .map((b) => ({ id: Number(b.id), name: String(b.name || '').trim().toLowerCase() }));
    }
  } catch (e) {}
  _agentsCache.set(req.user.id, { at: Date.now(), agents });
  return agents;
}
function _objAgentId(o) {
  return Number((o && (o.bot_id ?? o.agent_id ?? o.agentid ?? o.botId ?? o.agentId)) ?? NaN);
}
// Does a campaign/record object belong to this client? (by agent id or bot_name)
async function campaignOwned(req, obj) {
  if (isAdmin(req)) return true;
  if (!obj) return false;
  const id = _objAgentId(obj);
  if (id && (req.user.agentIds || []).map(Number).includes(id)) return true;
  const name = String(obj.bot_name || obj.agent_name || '').trim().toLowerCase();
  if (!name) return false;
  return (await ownedAgents(req)).some((a) => a.name === name);
}

// Definitive index of the call ids + recording ids that belong to this client,
// built by listing the logs of each of their agents (a call is owned iff it
// appears under one of the client's agents). Cached briefly; cleared on dispatch.
const _callIndexCache = new Map(); // userId -> {at, callIds, recIds}
async function ownedCallIndex(req) {
  const c = _callIndexCache.get(req.user.id);
  if (c && Date.now() - c.at < 60000) return c;
  const callIds = new Set(), recIds = new Set();
  for (const agentId of (req.user.agentIds || [])) {
    for (let page = 1; page <= 20; page++) {
      let rows = [];
      try {
        const { data } = await omni('GET', '/calls/logs', { query: { pageno: page, pagesize: 100, agentid: agentId } });
        rows = (data && data.call_log_data) || [];
      } catch (e) { break; }
      for (const l of rows) {
        if (l && l.id != null) callIds.add(String(l.id));
        const m = /\/recording\/([^/?]+)/.exec(String((l && l.recording_url) || ''));
        if (m) recIds.add(m[1]);
        if (l && l.recording_id != null) recIds.add(String(l.recording_id));
      }
      if (rows.length < 100) break; // last page
    }
  }
  const idx = { at: Date.now(), callIds, recIds };
  _callIndexCache.set(req.user.id, idx);
  return idx;
}
async function userOwnsCall(req, id) {
  if (isAdmin(req)) return true;
  try { return (await ownedCallIndex(req)).callIds.has(String(id)); } catch (e) { return false; }
}
async function userOwnsRecording(req, id) {
  if (isAdmin(req)) return true;
  try { return (await ownedCallIndex(req)).recIds.has(String(id)); } catch (e) { return false; }
}

/* ================= Usage tracking (minutes per client, current month) ================= */
const usageCache = new Map(); // userId -> {at, minutes}
function parseDur(d) {
  if (!d || typeof d !== 'string') return 0;
  const p = d.split(':').map((x) => parseFloat(x) || 0);
  return p.length === 2 ? p[0] * 60 + p[1] : p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : 0;
}
// Lifetime minutes used by this tenant (prepaid model). Paginates through all
// call logs for each of the user's agents so heavy users can't slip past the
// cap. Cached briefly; invalidated right after a call is dispatched.
async function getUsageMinutes(user) {
  const cached = usageCache.get(user.id);
  if (cached && Date.now() - cached.at < 30000) return cached.minutes;
  let seconds = 0;
  for (const agentId of (user.agentIds || [])) {
    for (let page = 1; page <= 50; page++) {
      const { data } = await omni('GET', '/calls/logs', { query: { pageno: page, pagesize: 100, agentid: agentId } });
      const rows = (data && data.call_log_data) || [];
      for (const log of rows) seconds += parseDur(log.call_duration);
      if (rows.length < 100) break; // last page
    }
  }
  const minutes = Math.round(seconds / 60);
  usageCache.set(user.id, { at: Date.now(), minutes });
  return minutes;
}
function invalidateUsage(userId) { try { usageCache.delete(userId); _callIndexCache.delete(userId); } catch (e) {} }
// Clear ALL cached usage/agent/call data - used after the OmniDim key changes,
// since a new key may point at a different OmniDim account.
function invalidateAllUsage() { try { usageCache.clear(); _callIndexCache.clear(); _agentsCache.clear(); aggUsageCache = { at: 0, minutes: 0 }; } catch (e) {} }

// Express guard: block calls when a client's prepaid minute balance is used up.
async function requireMinutes(req, res, next) {
  try {
    if (isAdmin(req)) return next();
    const cap = Number(req.user.minuteCap) || 0;
    const used = await getUsageMinutes(req.user).catch(() => 0);
    const st = reloadState(cap, used);
    if (st.blocked) {
      return res.status(403).json({ reloadRequired: true, error: cap <= 0 ? 'You have no calling minutes yet. Please reload from the Billing tab to start calling.' : `Reload required: only ${st.remaining} of ${cap} minutes left (below ${BLOCK_PCT}%). Please reload from the Billing tab to keep calling.` });
    }
    checkOmniBudget(); // fire-and-forget low-balance watch on the OmniDim account
    next();
  } catch (e) { next(); }
}

// Do-Not-Call: compare on digits only so +91 98xxx, 098xxx and 98xxx all match
// the same person. Returns true when this account has blocked that number.
function isBlocked(userId, number) {
  const d = String(number || '').replace(/\D/g, '');
  if (!d) return false;
  const tail = d.slice(-10); // Indian subscriber number, ignoring country/trunk prefix
  const list = (db.getUserData(userId) || {}).blocklist || [];
  return list.some((b) => {
    const bd = String(b || '').replace(/\D/g, '');
    return bd && (bd === d || (bd.length >= 10 && tail && bd.slice(-10) === tail));
  });
}

// A bulk campaign can burn the whole pooled OmniDim wallet in one shot, so the
// SIZE of the campaign is checked against the remaining balance - not just
// "are you above the block threshold". Budget at least one minute per contact.
const CAMPAIGN_MIN_PER_CALL = Number(process.env.CAMPAIGN_MIN_PER_CALL || 1);
function countCampaignContacts(body) {
  const b = body || {};
  for (const k of ['contacts', 'contact_list', 'numbers', 'records', 'rows', 'data']) {
    if (Array.isArray(b[k])) return b[k].length;
  }
  const n = Number(b.contact_count || b.total_contacts || 0);
  return Number.isFinite(n) && n > 0 ? n : 1;
}
async function requireBulkMinutes(req, res, next) {
  try {
    if (isAdmin(req)) return next();
    const cap = Number(req.user.minuteCap) || 0;
    const used = await getUsageMinutes(req.user).catch(() => 0);
    const st = reloadState(cap, used);
    const contacts = countCampaignContacts(req.body);
    const needed = Math.max(1, contacts * CAMPAIGN_MIN_PER_CALL);
    if (st.remaining < needed) {
      return res.status(403).json({
        reloadRequired: true,
        needed,
        remaining: st.remaining,
        error: `This campaign needs about ${needed} minute(s) for ${contacts} contact(s) but only ${st.remaining} remain. Please reload from the Billing tab.`,
      });
    }
    next();
  } catch (e) { next(); }
}

// Low-balance alert for YOUR pooled OmniDim account. Opt-in: set the total
// minutes you have pre-funded in OMNIDIM_MINUTES_BUDGET. When aggregate client
// usage crosses 80% / 95%, the admin is emailed once per threshold.
const OMNIDIM_MINUTES_BUDGET = Number(process.env.OMNIDIM_MINUTES_BUDGET || 0);
let aggUsageCache = { at: 0, minutes: 0 };
async function aggregateUsedMinutes() {
  if (Date.now() - aggUsageCache.at < 600000) return aggUsageCache.minutes;
  let total = 0;
  for (const u of db.listUsers()) {
    if (u.role === 'admin' || u.demo) continue;
    if (!(u.agentIds && u.agentIds.length)) continue;
    total += await getUsageMinutes(u).catch(() => 0);
  }
  aggUsageCache = { at: Date.now(), minutes: total };
  return total;
}
async function checkOmniBudget() {
  if (!OMNIDIM_MINUTES_BUDGET) return;
  try {
    const used = await aggregateUsedMinutes();
    const pct = used / OMNIDIM_MINUTES_BUDGET;
    const level = pct >= 0.95 ? 95 : pct >= 0.8 ? 80 : 0;
    const s = db.getSettings(); s.omnibudget = s.omnibudget || {};
    if (level && s.omnibudget.level !== level) {
      s.omnibudget.level = level; db.setSettings(s);
      resendSend({
        to: MAIL_ADMIN,
        subject: `OmniDim balance alert: ${Math.round(pct * 100)}% of your minute budget used`,
        html: accessEmailShell(`<p style="font-size:15px;color:#1a1a1a">Heads up - aggregate client usage has reached <b>${used}</b> of your OmniDim budget of <b>${OMNIDIM_MINUTES_BUDGET}</b> minutes (${Math.round(pct * 100)}%).</p><p style="font-size:14px;color:#3a3a3a">Top up your OmniDim balance soon so client calling is not interrupted.</p>`),
      });
    } else if (!level && s.omnibudget.level) { s.omnibudget.level = 0; db.setSettings(s); }
  } catch (e) {}
}

/* ================= Admin: user management ================= */
app.get('/api/admin/users', adminOnly, async (req, res) => {
  const users = await Promise.all(db.listUsers().filter((u) => !u.demo).map(async (u) => ({
    id: u.id, email: u.email, org: u.org, role: u.role, status: u.status,
    contact: u.contact || '', phone: u.phone || '', note: u.note || '', businessType: u.businessType || 'general',
    agentIds: u.agentIds, numberIds: u.numberIds, minuteCap: u.minuteCap, agentCap: u.agentCap || 5, createdAt: u.createdAt,
    ratePerMin: Number(u.ratePerMin) || 0, minReloadInr: Number(u.minReloadInr) || 0, currency: userCurrency(u),
    usedMinutes: u.role === 'client' && u.status === 'active' ? await getUsageMinutes(u).catch(() => null) : null,
  })));
  res.json({ users });
});
app.post('/api/admin/users/:id/update', adminOnly, (req, res) => {
  const { status, agentIds, numberIds, minuteCap, agentCap, ratePerMin, minReloadInr, currency } = req.body || {};
  const patch = {};
  if (status) patch.status = status;
  if (Array.isArray(agentIds)) patch.agentIds = agentIds.map(Number);
  if (Array.isArray(numberIds)) patch.numberIds = numberIds.map(Number);
  if (minuteCap !== undefined) patch.minuteCap = Number(minuteCap) || 0;
  if (agentCap !== undefined) patch.agentCap = Number(agentCap) || 0;
  if (ratePerMin !== undefined) patch.ratePerMin = Math.max(0, Number(ratePerMin) || 0);
  if (minReloadInr !== undefined) patch.minReloadInr = Math.max(0, Number(minReloadInr) || 0);
  if (currency !== undefined) patch.currency = (String(currency).toUpperCase() === 'USD') ? 'USD' : 'INR';
  const u = db.updateUser(req.params.id, patch);
  if (!u) return res.status(404).json({ error: 'User not found' });
  usageCache.delete(u.id);
  res.json({ ok: true });
});
app.delete('/api/admin/users/:id', adminOnly, (req, res) => {
  db.deleteUser(req.params.id);
  res.json({ ok: true });
});

/* ================= Agents (scoped) ================= */
app.get('/api/agents', async (req, res) => {
  try {
    const { status, data } = await omni('GET', '/agents', { query: { pageno: 1, pagesize: 150 } });
    if (status !== 200) return res.status(status).json(data);
    let bots = data.bots || [];
    if (!isAdmin(req)) bots = bots.filter((b) => req.user.agentIds.includes(b.id));
    res.json({ bots, total_records: bots.length });
  } catch (e) { res.status(502).json({ error: 'Upstream request failed' }); }
});
app.get('/api/agents/:id', (req, res, next) => {
  if (!ownsAgent(req, req.params.id)) return res.status(403).json({ error: 'This agent is not assigned to your organization' });
  next();
}, relay('GET', (r) => `/agents/${r.params.id}`));
app.put('/api/agents/:id', (req, res, next) => {
  if (!ownsAgent(req, req.params.id)) return res.status(403).json({ error: 'This agent is not assigned to your organization' });
  next();
}, relay('PUT', (r) => `/agents/${r.params.id}`));
// Self-service agent creation. Any active (non-demo) account can create its
// own AI agent; the new agent is auto-assigned to that account so the client
// can train, dispatch, and manage it. Clients are capped by agentCap (admins
// are unlimited). Demo writes are already blocked upstream.
// Hybrid model: a client can ask MNB to build/customize an agent for them
// (as an alternative to self-serve creation). Emails the admin.
app.post('/api/agents/request', rateLimit(5, 3600), (req, res) => {
  const user = currentUser(req);
  if (!user) return res.status(401).json({ error: 'Please sign in.' });
  if (user.demo) return res.status(403).json({ error: 'The demo account cannot request an agent.' });
  const note = String((req.body || {}).note || '').slice(0, 2000);
  const row = (k, v) => v ? `<tr><td style="padding:8px 0;color:#888;font-size:13px;width:130px;vertical-align:top">${k}</td><td style="padding:8px 0;font-size:14px;color:#1a1a1a">${v}</td></tr>` : '';
  try {
    resendSend({
      to: MAIL_ADMIN,
      subject: `Agent build request - ${user.contact || user.org || user.email}`,
      html: accessEmailShell(`<div style="display:inline-block;background:rgba(238,108,10,.1);color:#c25a08;font-weight:700;font-size:11px;letter-spacing:.6px;text-transform:uppercase;padding:5px 12px;border-radius:20px;margin-bottom:14px">Agent build request</div>
        <p style="margin:0 0 16px;font-size:15px;color:#1a1a1a">A client wants MNB to build an AI agent for them. Create it and delegate it to their organization from the Admin tab.</p>
        <table style="width:100%;border-collapse:collapse;border-top:1px solid #f0f0f0">
          ${row('Organization', eesc(user.org || ''))}
          ${row('Contact', eesc(user.contact || ''))}
          ${row('Email', eesc(user.email))}
          ${row('Phone', eesc(user.phone || ''))}
          ${row('What they want', eesc(note))}
        </table>`),
    });
  } catch (e) {}
  res.json({ ok: true, message: 'Request received. Our team will build your agent and add it to your dashboard, usually within one business day.' });
});

app.post('/api/agents', async (req, res) => {
  try {
    if (!isAdmin(req)) {
      const cap = req.user.agentCap || 5;
      const owned = (req.user.agentIds || []).length;
      if (owned >= cap) {
        return res.status(403).json({ error: `Agent limit reached (${owned}/${cap}). Contact MNB Research to raise your plan.` });
      }
    }
    const { status, data } = await omni('POST', '/agents/create', { body: req.body });
    if (status >= 200 && status < 300) {
      const newId = data && (data.id || data.bot_id || data.agent_id || (data.bot && data.bot.id) || (data.agent && data.agent.id));
      if (newId && !isAdmin(req)) {
        const ids = Array.from(new Set([...(req.user.agentIds || []), Number(newId)]));
        db.updateUser(req.user.id, { agentIds: ids });
        req.user.agentIds = ids;
        db.trackEvent('agent.created', { userId: req.user.id, props: {} }); // activation milestone
      }
      if (newId && !data.id) data.id = Number(newId);
    }
    res.status(status).json(data);
  } catch (err) {
    console.error(err);
    res.status(502).json({ error: 'Could not create agent', detail: String(err.message || err) });
  }
});

// Owners (and admins) may delete their own agent; ownership record is cleaned up.
app.delete('/api/agents/:id', async (req, res) => {
  if (!ownsAgent(req, req.params.id)) return res.status(403).json({ error: 'This agent is not assigned to your organization' });
  try {
    const { status, data } = await omni('DELETE', `/agents/${req.params.id}`);
    if (status >= 200 && status < 300 && !isAdmin(req)) {
      const ids = (req.user.agentIds || []).filter((x) => Number(x) !== Number(req.params.id));
      db.updateUser(req.user.id, { agentIds: ids });
      req.user.agentIds = ids;
    }
    res.status(status).json(data);
  } catch (err) {
    res.status(502).json({ error: 'Could not delete agent', detail: String(err.message || err) });
  }
});

/* ================= Calls (scoped + caps) ================= */
app.post('/api/calls/dispatch', async (req, res) => {
  const agentId = Number((req.body || {}).agent_id);
  if (!ownsAgent(req, agentId)) return res.status(403).json({ error: 'This agent is not assigned to your organization' });
  // Do-not-call is enforced on the SERVER. A browser-only blocklist can be
  // bypassed by clearing localStorage or calling the API directly, which would
  // dial a number the customer asked never to be called again.
  const target = (req.body || {}).to_number || (req.body || {}).phone_number || (req.body || {}).to;
  if (isBlocked(req.user.id, target)) {
    return res.status(403).json({ error: 'That number is on your Do-Not-Call list and cannot be dialled.' });
  }
  if (!isAdmin(req)) {
    const cap = Number(req.user.minuteCap) || 0;
    const used = await getUsageMinutes(req.user).catch(() => 0);
    const st = reloadState(cap, used);
    if (st.blocked) {
      return res.status(403).json({ reloadRequired: true, error: cap <= 0 ? 'You have no calling minutes yet. Please reload from the Billing tab to start calling.' : `Reload required: only ${st.remaining} of ${cap} minutes left (below ${BLOCK_PCT}%). Please reload from the Billing tab to keep calling.` });
    }
    checkOmniBudget();
  }
  invalidateUsage(req.user.id); // count this call fresh on the next check
  return relay('POST', '/calls/dispatch')(req, res);
});

app.get('/api/calls/logs', async (req, res) => {
  try {
    if (isAdmin(req)) return relay('GET', '/calls/logs', { passQuery: true })(req, res);
    // Clients: merge logs across their assigned agents only
    let all = [];
    for (const agentId of req.user.agentIds) {
      const q = { pageno: 1, pagesize: 100, agentid: agentId };
      if (req.query.call_status) q.call_status = req.query.call_status;
      const { data } = await omni('GET', '/calls/logs', { query: q });
      all = all.concat(data.call_log_data || []);
    }
    all.sort((a, b) => new Date(b.time_of_call) - new Date(a.time_of_call));
    const page = Number(req.query.pageno) || 1;
    const size = Number(req.query.pagesize) || 20;
    res.json({ call_log_data: all.slice((page - 1) * size, page * size), total_records: all.length });
  } catch (e) { res.status(502).json({ error: 'Upstream request failed' }); }
});
app.get('/api/calls/logs/:id', async (req, res) => {
  const log = await fetchLog(req, req.params.id); // ownership enforced inside fetchLog
  if (!log) return res.status(404).json({ error: 'Call not found' });
  res.json(log);
});

/* ================= Campaigns (scoped) ================= */
// List: admins see everything; clients see only campaigns run by their agents.
app.get('/api/campaigns', async (req, res) => {
  try {
    const { status, data } = await omni('GET', '/calls/bulk_call', { query: req.query });
    if (status !== 200) return res.status(status).json(data);
    if (isAdmin(req)) return res.json(data);
    const list = data.records || data.bulk_calls || [];
    const kept = [];
    for (const c of list) if (await campaignOwned(req, c)) kept.push(c);
    res.json(Object.assign({}, data, { records: kept, bulk_calls: kept }));
  } catch (e) { res.status(502).json({ error: 'Upstream request failed' }); }
});
// Guard every by-id campaign action so a client can't read/edit/delete another's.
async function campaignGuard(req, res, next) {
  if (isAdmin(req)) return next();
  try {
    const { status, data } = await omni('GET', `/calls/bulk_call/${req.params.id}`);
    if (status !== 200 || !data) return res.status(404).json({ error: 'Campaign not found' });
    const camp = data.bulk_call || data.record || data.data || data;
    if (!(await campaignOwned(req, camp))) {
      return res.status(403).json({ error: 'This campaign is not assigned to your organization' });
    }
    next();
  } catch (e) { res.status(502).json({ error: 'Upstream request failed' }); }
}
app.post('/api/campaigns', requireMinutes, requireBulkMinutes, (req, res, next) => {
  if (!isAdmin(req)) {
    const numId = Number((req.body || {}).phone_number_id);
    if (!req.user.numberIds.includes(numId)) return res.status(403).json({ error: 'This phone number is not assigned to your organization' });
  }
  next();
}, relay('POST', '/calls/bulk_call/create'));
app.get('/api/campaigns/:id', campaignGuard, relay('GET', (r) => `/calls/bulk_call/${r.params.id}`));
app.put('/api/campaigns/:id', campaignGuard, relay('PUT', (r) => `/calls/bulk_call/${r.params.id}`));
app.delete('/api/campaigns/:id', campaignGuard, relay('DELETE', (r) => `/calls/bulk_call/${r.params.id}`));
app.post('/api/campaigns/:id/contact', campaignGuard, requireMinutes, requireBulkMinutes, (req, res, next) => {
  // Same Do-Not-Call rule as single dials: a blocked number must not be added
  // to a bulk campaign either, or the blocklist is trivially sidestepped.
  const b = req.body || {};
  const list = [b.contacts, b.contact_list, b.numbers, b.records, b.rows, b.data].find(Array.isArray) || [];
  const candidates = list.length
    ? list.map((c) => (c && typeof c === 'object' ? (c.phone_number || c.number || c.to_number || c.phone) : c))
    : [b.phone_number || b.number || b.to_number || b.phone];
  const hit = candidates.find((n) => isBlocked(req.user.id, n));
  if (hit) return res.status(403).json({ error: `${hit} is on your Do-Not-Call list and cannot be added to a campaign.` });
  next();
}, relay('POST', (r) => `/calls/bulk_call/${r.params.id}/add_contact`));
app.get('/api/campaigns/:id/live', campaignGuard, relay('GET', (r) => `/bulk-call/${r.params.id}/live-status`));

/* ================= Knowledge base (per-tenant ownership) ================= */
app.get('/api/knowledge', async (req, res) => {
  try {
    const { status, data } = await omni('GET', '/knowledge_base/list');
    if (status !== 200) return res.status(status).json(data);
    let files = data.files || [];
    if (!isAdmin(req)) files = files.filter((f) => db.getKbOwner(f.id) === req.user.id);
    res.json({ success: true, files });
  } catch (e) { res.status(502).json({ error: 'Upstream request failed' }); }
});

async function forwardKbUpload(req, res, filename, base64) {
  const { status, data } = await omni('POST', '/knowledge_base/create', { body: { file: base64, filename } });
  if (status === 200 && data.file && data.file.id) db.setKbOwner(data.file.id, req.user.id);
  res.status(status).json(data);
}
app.post('/api/knowledge/upload', async (req, res) => {
  try { await forwardKbUpload(req, res, (req.body || {}).filename, (req.body || {}).file); }
  catch (e) { res.status(502).json({ error: 'Upload failed' }); }
});

const PDFDocument = require('pdfkit');
function textToPdfBase64(title, text) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 50 });
    const chunks = [];
    doc.on('data', (c) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks).toString('base64')));
    doc.on('error', reject);
    doc.fontSize(16).text(title, { underline: true });
    doc.moveDown();
    doc.fontSize(11).text(text, { lineGap: 3 });
    doc.end();
  });
}
function safePdfName(title) {
  const base = String(title).replace(/\.(txt|md|markdown|text)$/i, '')
    .replace(/[^a-zA-Z0-9 _-]/g, '').trim().slice(0, 60) || 'document';
  return base + '.pdf';
}
app.post('/api/knowledge/upload-text', async (req, res) => {
  try {
    const { title, text } = req.body || {};
    if (!text || !String(text).trim()) return res.status(400).json({ error: 'No text provided' });
    const b64 = await textToPdfBase64(title || 'Document', String(text));
    await forwardKbUpload(req, res, safePdfName(title || 'document'), b64);
  } catch (err) { res.status(500).json({ error: 'Conversion failed', detail: String(err.message || err) }); }
});
// SSRF guard: reject URLs that resolve to private / link-local / loopback /
// cloud-metadata addresses, so the "import a web page" feature can never be
// used to read internal services (e.g. 169.254.169.254) from the server.
function isPrivateIp(ip) {
  if (net.isIP(ip) === 4) {
    const p = ip.split('.').map(Number);
    if (p[0] === 10 || p[0] === 127 || p[0] === 0) return true;
    if (p[0] === 169 && p[1] === 254) return true;
    if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
    if (p[0] === 192 && p[1] === 168) return true;
    if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return true; // CGNAT
    if (p[0] >= 224) return true; // multicast / reserved
    return false;
  }
  const l = String(ip).toLowerCase();
  if (l === '::1' || l === '::' || l.startsWith('fc') || l.startsWith('fd') || l.startsWith('fe80')) return true;
  if (l.startsWith('::ffff:')) return isPrivateIp(l.replace('::ffff:', ''));
  return false;
}
async function assertPublicUrl(raw) {
  let u; try { u = new URL(raw); } catch (e) { throw new Error('That does not look like a valid URL.'); }
  if (!/^https?:$/.test(u.protocol)) throw new Error('Only http and https links can be imported.');
  if (u.username || u.password) throw new Error('URLs with embedded credentials are not allowed.');
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.localhost')) throw new Error('That address is not allowed.');
  let addrs = [];
  if (net.isIP(host)) addrs = [host];
  else { try { addrs = (await dnsp.lookup(host, { all: true })).map((a) => a.address); } catch (e) { throw new Error('Could not resolve that website address.'); } }
  if (!addrs.length || addrs.some(isPrivateIp)) throw new Error('That URL points to a private or internal address and cannot be imported.');
  return u.toString();
}
app.post('/api/knowledge/upload-url', async (req, res) => {
  try {
    let { url } = req.body || {};
    if (!url) return res.status(400).json({ error: 'No URL provided' });
    if (!/^https?:\/\//i.test(url)) url = 'https://' + url;
    try { url = await assertPublicUrl(url); } catch (e) { return res.status(400).json({ error: e.message }); }
    const ctrl = new AbortController(); const _t = setTimeout(() => ctrl.abort(), 12000);
    const page = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (MNB Omni Caller KB fetcher)' }, redirect: 'follow', signal: ctrl.signal }).finally(() => clearTimeout(_t));
    if (!page.ok) return res.status(400).json({ error: `Could not fetch page (HTTP ${page.status})` });
    const html = await page.text();
    const text = html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
      .replace(/<\/(p|div|li|h[1-6]|tr|br)>/gi, '\n').replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
      .replace(/[ \t]+/g, ' ').replace(/\n\s*\n\s*\n+/g, '\n\n').trim();
    if (text.length < 50) return res.status(400).json({ error: 'Page had no readable text (it may need JavaScript to render)' });
    const host = new URL(url).hostname.replace(/^www\./, '');
    const b64 = await textToPdfBase64(`Source: ${url}`, text.slice(0, 200000));
    await forwardKbUpload(req, res, safePdfName(host), b64);
  } catch (err) { res.status(500).json({ error: 'URL import failed', detail: String(err.message || err) }); }
});

function kbFileGuard(req, res, next) {
  const ids = (req.body || {}).file_ids || [(req.body || {}).file_id].filter(Boolean);
  if (!isAdmin(req)) {
    for (const id of ids) {
      if (db.getKbOwner(id) !== req.user.id) return res.status(403).json({ error: 'One of these documents does not belong to your organization' });
    }
    if ((req.body || {}).agent_id && !ownsAgent(req, req.body.agent_id)) {
      return res.status(403).json({ error: 'This agent is not assigned to your organization' });
    }
  }
  next();
}
app.post('/api/knowledge/attach', kbFileGuard, relay('POST', '/knowledge_base/attach'));
app.post('/api/knowledge/detach', kbFileGuard, relay('POST', '/knowledge_base/detach'));
app.post('/api/knowledge/delete', kbFileGuard, (req, res, next) => {
  db.removeKbOwner((req.body || {}).file_id);
  next();
}, relay('POST', '/knowledge_base/delete'));

/* ================= Recordings ================= */
app.get('/api/recording/:id', async (req, res) => {
  try {
    // Tenant isolation: only stream recordings that belong to the client's own calls.
    if (!req.user.demo && !(await userOwnsRecording(req, req.params.id))) {
      return res.status(403).json({ error: 'This recording is not part of your account' });
    }
    const qs = new URLSearchParams(req.query).toString();
    const upstream = await fetch(`${omniBase()}/recording/${req.params.id}${qs ? '?' + qs : ''}`, {
      headers: { Authorization: `Bearer ${omniKey()}` },
    });
    if (!upstream.ok) return res.status(upstream.status).end();
    res.setHeader('Content-Type', upstream.headers.get('content-type') || 'audio/mpeg');
    res.end(Buffer.from(await upstream.arrayBuffer()));
  } catch { res.status(502).json({ error: 'Recording fetch failed' }); }
});

/* ================= Phone numbers & providers (scoped) ================= */
app.get('/api/numbers', async (req, res) => {
  try {
    const { status, data } = await omni('GET', '/phone_number/list');
    if (status !== 200) return res.status(status).json(data);
    let numbers = data.phone_numbers || data.numbers || [];
    if (!isAdmin(req)) numbers = numbers.filter((n) => req.user.numberIds.includes(n.id));
    res.json({ success: true, phone_numbers: numbers });
  } catch (e) { res.status(502).json({ error: 'Upstream request failed' }); }
});
// A client requests a calling number; MNB provisions and attaches it for them.
app.post('/api/numbers/request', rateLimit(5, 3600), (req, res) => {
  const user = currentUser(req);
  if (!user) return res.status(401).json({ error: 'Please sign in.' });
  if (user.demo) return res.status(403).json({ error: 'The demo account cannot request a number.' });
  const note = String((req.body || {}).note || '').slice(0, 500);
  const row = (k, v) => v ? `<tr><td style="padding:8px 0;color:#888;font-size:13px;width:130px">${k}</td><td style="padding:8px 0;font-size:14px;color:#1a1a1a">${v}</td></tr>` : '';
  try {
    resendSend({
      to: MAIL_ADMIN,
      subject: `Number request - ${user.contact || user.org || user.email}`,
      html: accessEmailShell(`<div style="display:inline-block;background:rgba(238,108,10,.1);color:#c25a08;font-weight:700;font-size:11px;letter-spacing:.6px;text-transform:uppercase;padding:5px 12px;border-radius:20px;margin-bottom:14px">Phone number request</div>
        <p style="margin:0 0 16px;font-size:15px;color:#1a1a1a">A client has requested a calling number. Assign one to their organization from the Admin tab, then attach it to their agent.</p>
        <table style="width:100%;border-collapse:collapse;border-top:1px solid #f0f0f0">
          ${row('Organization', eesc(user.org || ''))}
          ${row('Contact', eesc(user.contact || ''))}
          ${row('Email', eesc(user.email))}
          ${row('Phone', eesc(user.phone || ''))}
          ${row('Note', eesc(note))}
        </table>`),
    });
  } catch (e) {}
  res.json({ ok: true, message: 'Request received. We will provision your calling number and email you when it is ready, usually within one business day.' });
});
app.post('/api/numbers/attach', adminOnly, relay('POST', '/phone_number/attach'));
app.post('/api/numbers/detach', adminOnly, relay('POST', '/phone_number/detach'));
// Admin number-shop tools: search, buy (spends YOUR OmniDim wallet) and release.
// Admin-only so number cost stays controlled by MNB. Use these to fulfil a
// client's number request, then delegate the number from the Admin panel.
app.get('/api/admin/numbers/search', adminOnly, relay('GET', '/phone_number/search', { passQuery: true }));
// Buy a number from the OmniDim shop (region IN or US). Spends the pooled
// OmniDim wallet, so admin-only. Sends an Idempotency-Key so a timed-out retry
// never double-charges. India numbers need a one-time Aadhaar eKYC on the
// OmniDim account first (done in the OmniDim dashboard).
app.post('/api/admin/numbers/purchase', adminOnly, async (req, res) => {
  try {
    const body = req.body || {};
    if (!body.phone_number || !body.region) return res.status(400).json({ error: 'region and phone_number are required.' });
    const resp = await fetch(omniBase() + '/phone_number/purchase', {
      method: 'POST',
      headers: { Authorization: `Bearer ${omniKey()}`, 'Content-Type': 'application/json', 'Idempotency-Key': crypto.randomUUID() },
      body: JSON.stringify({ region: body.region, phone_number: body.phone_number }),
    });
    const data = await resp.json().catch(() => ({}));
    res.status(resp.status).json(data);
  } catch (e) { res.status(502).json({ error: 'Could not complete the purchase. Please try again.' }); }
});
app.post('/api/admin/numbers/release', adminOnly, relay('POST', '/phone_number/release'));
app.get('/api/voices', relay('GET', '/providers/voices', { passQuery: true }));
app.get('/api/voices/:id', relay('GET', (r) => `/providers/voices/${r.params.id}`));
app.get('/api/llms', relay('GET', '/providers/llms'));
// Fuller provider catalog for agent customization (speech-to-text, text-to-speech, all).
app.get('/api/providers/stt', relay('GET', '/providers/stt'));
app.get('/api/providers/tts', relay('GET', '/providers/tts'));
app.get('/api/providers/all', relay('GET', '/providers/all'));

/* ========================================================================
 * v7 PLATFORM LAYER - full OmniDim feature parity
 * (1) Web voice sessions + embeddable widgets, (2) agent testing via
 * simulations + AI prompt enhancement, (3) bring-your-own-number import
 * (Twilio / Exotel / SIP), and (4) agent version history. Everything is
 * proxied through the pooled OmniDim account with per-tenant ownership
 * checks, so clients never see or hold an OmniDim key. Minute-consuming
 * actions are gated by the same prepaid reload balance as phone calls.
 * ==================================================================== */

// A simulation belongs to a tenant iff its agent (bot_id) is one they own.
async function simOwned(req, simId) {
  if (isAdmin(req)) return true;
  try {
    const { status, data } = await omni('GET', `/simulations/${simId}`);
    if (status !== 200) return false;
    const sim = (data && (data.simulation || data)) || {};
    const bid = sim.bot_id;
    const botId = Number(bid && typeof bid === 'object' ? bid.id : bid);
    return (req.user.agentIds || []).map(Number).includes(botId);
  } catch (e) { return false; }
}

/* ---- (1a) Web voice sessions: test one of YOUR OWN agents in the browser ---- */
app.post('/api/sessions', requireMinutes, async (req, res) => {
  const agentId = Number((req.body || {}).agent_id);
  if (!agentId) return res.status(400).json({ error: 'agent_id is required' });
  if (!ownsAgent(req, agentId)) return res.status(403).json({ error: 'This agent is not assigned to your organization' });
  try {
    const body = { agent_id: agentId, type: 'voice' };
    if (req.body.custom_variables && typeof req.body.custom_variables === 'object') body.custom_variables = req.body.custom_variables;
    if (req.body.metadata && typeof req.body.metadata === 'object') body.metadata = req.body.metadata;
    const { status, data } = await omni('POST', '/sessions/create', { body });
    if (status >= 200 && status < 300) invalidateUsage(req.user.id);
    res.status(status).json(data);
  } catch (e) { res.status(502).json({ error: 'Could not start web session' }); }
});

/* ---- (1b) Embeddable widgets: put "talk to your agent" on your own site ---- */
app.get('/api/widgets', (req, res) => {
  const base = (process.env.APP_PUBLIC_URL || 'https://omni.mnbresearch.com').replace(/\/+$/, '');
  const rows = db.listWidgetsByUser(req.user.id).map((w) => ({
    key: w.key, agentId: w.agentId, label: w.label || '', disabled: !!w.disabled, createdAt: w.createdAt,
    embed: `<script src="${base}/omni-widget.js" data-mnb-widget="${w.key}" data-label="Talk to us" async></script>`,
  }));
  res.json({ widgets: rows, base });
});
app.post('/api/widgets', (req, res) => {
  if (req.user.demo) return res.status(403).json({ error: DEMO_WRITE_MSG });
  const agentId = Number((req.body || {}).agent_id);
  if (!agentId) return res.status(400).json({ error: 'agent_id is required' });
  if (!ownsAgent(req, agentId)) return res.status(403).json({ error: 'This agent is not assigned to your organization' });
  const w = db.createWidget(req.user.id, agentId, { label: String((req.body || {}).label || '') });
  res.json({ ok: true, key: w.key });
});
app.delete('/api/widgets/:key', (req, res) => {
  const w = db.getWidget(req.params.key);
  if (!w || (w.userId !== req.user.id && !isAdmin(req))) return res.status(404).json({ error: 'Widget not found' });
  db.deleteWidget(req.params.key);
  res.json({ ok: true });
});

/* ---- (2) Agent testing: simulations + AI prompt enhancement ---- */
app.get('/api/simulations', async (req, res) => {
  try {
    const { status, data } = await omni('GET', '/simulations', { query: req.query });
    if (status !== 200) return res.status(status).json(data);
    if (isAdmin(req)) return res.json(data);
    const ids = (req.user.agentIds || []).map(Number);
    const own = (arr) => (Array.isArray(arr) ? arr.filter((s) => {
      const bid = s && s.bot_id; const botId = Number(bid && typeof bid === 'object' ? bid.id : bid);
      return ids.includes(botId);
    }) : arr);
    const out = Object.assign({}, data);
    if (Array.isArray(data.simulations)) out.simulations = own(data.simulations);
    else if (Array.isArray(data.records)) out.records = own(data.records);
    else if (Array.isArray(data.data)) out.data = own(data.data);
    res.json(out);
  } catch (e) { res.status(502).json({ error: 'Upstream request failed' }); }
});
app.post('/api/simulations', async (req, res) => {
  const agentId = Number((req.body || {}).agent_id);
  if (!agentId) return res.status(400).json({ error: 'agent_id is required' });
  if (!ownsAgent(req, agentId)) return res.status(403).json({ error: 'This agent is not assigned to your organization' });
  const { status, data } = await omni('POST', '/simulations', { body: req.body });
  res.status(status).json(data);
});
app.get('/api/simulations/:id', async (req, res, next) => {
  if (!(await simOwned(req, req.params.id))) return res.status(403).json({ error: 'This simulation is not part of your account' });
  next();
}, relay('GET', (r) => `/simulations/${r.params.id}`));
app.put('/api/simulations/:id', async (req, res, next) => {
  if (!(await simOwned(req, req.params.id))) return res.status(403).json({ error: 'This simulation is not part of your account' });
  next();
}, relay('PUT', (r) => `/simulations/${r.params.id}`));
app.delete('/api/simulations/:id', async (req, res, next) => {
  if (!(await simOwned(req, req.params.id))) return res.status(403).json({ error: 'This simulation is not part of your account' });
  next();
}, relay('DELETE', (r) => `/simulations/${r.params.id}`));
app.post('/api/simulations/:id/start', requireMinutes, async (req, res) => {
  if (!(await simOwned(req, req.params.id))) return res.status(403).json({ error: 'This simulation is not part of your account' });
  try {
    const { status, data } = await omni('POST', `/simulations/${req.params.id}/start`, { body: req.body || {} });
    if (status >= 200 && status < 300) invalidateUsage(req.user.id);
    res.status(status).json(data);
  } catch (e) { res.status(502).json({ error: 'Could not start simulation' }); }
});
app.post('/api/simulations/:id/stop', async (req, res, next) => {
  if (!(await simOwned(req, req.params.id))) return res.status(403).json({ error: 'This simulation is not part of your account' });
  next();
}, relay('POST', (r) => `/simulations/${r.params.id}/stop`));
app.post('/api/simulations/:id/enhance-prompt', async (req, res, next) => {
  if (!(await simOwned(req, req.params.id))) return res.status(403).json({ error: 'This simulation is not part of your account' });
  next();
}, relay('POST', (r) => `/simulations/${r.params.id}/enhance-prompt`));

/* ---- (3) Bring-your-own-number import (Twilio / Exotel / SIP) ----
 * The client enters their OWN carrier credentials, which we forward to OmniDim
 * over HTTPS and never store. On success the number is auto-scoped to the
 * importing client so only they (and admins) can use it. */
function pickFields(src, keys) {
  const out = {}; for (const k of keys) if (src && src[k] !== undefined && src[k] !== '') out[k] = src[k]; return out;
}
async function doImport(req, res, upstreamPath, fields) {
  if (req.user.demo) return res.status(403).json({ error: DEMO_WRITE_MSG });
  const body = pickFields(req.body || {}, fields);
  if (!body.phone_number && !body.exotel_phone_number) return res.status(400).json({ error: 'A phone number in E.164 format (e.g. +15551234567) is required.' });
  try {
    const { status, data } = await omni('POST', upstreamPath, { body });
    if (status >= 200 && status < 300) {
      const newId = data && (data.id || data.phone_number_id || data.number_id);
      if (newId && !isAdmin(req)) {
        const ids = Array.from(new Set([...(req.user.numberIds || []), Number(newId)]));
        db.updateUser(req.user.id, { numberIds: ids });
        req.user.numberIds = ids;
      }
    }
    res.status(status).json(data);
  } catch (e) { res.status(502).json({ error: 'Could not import the number. Please check your credentials and try again.' }); }
}
app.post('/api/numbers/import/twilio', (req, res) =>
  doImport(req, res, '/phone_number/import/twilio', ['phone_number', 'account_sid', 'account_token', 'name']));
app.post('/api/numbers/import/exotel', (req, res) =>
  doImport(req, res, '/phone_number/import/exotel', ['exotel_phone_number', 'exotel_api_key', 'exotel_api_token', 'exotel_subdomain', 'exotel_account_sid', 'exotel_app_id', 'name']));
app.post('/api/numbers/import/sip', (req, res) =>
  doImport(req, res, '/phone_number/import/sip', ['phone_number', 'sip_host', 'sip_trunk_name', 'name', 'sip_port', 'sip_username', 'sip_password', 'sip_dial_prefix', 'sip_strip_plus']));

/* ---- (4) Agent version history (save / list / diff / restore / rename / delete) ---- */
function guardAgent(req, res, next) {
  if (!ownsAgent(req, req.params.id)) return res.status(403).json({ error: 'This agent is not assigned to your organization' });
  next();
}
app.get('/api/agents/:id/versions', guardAgent, relay('GET', (r) => `/agents/${r.params.id}/versions`, { passQuery: true }));
app.post('/api/agents/:id/versions', guardAgent, async (req, res) => {
  const b = pickFields(req.body || {}, ['name', 'note']);
  if (!b.name) return res.status(400).json({ error: 'A version name is required.' });
  const { status, data } = await omni('POST', `/agents/${req.params.id}/versions`, { body: b });
  res.status(status).json(data);
});
app.get('/api/agents/:id/versions/:vid/diff', guardAgent, relay('GET', (r) => `/agents/${r.params.id}/versions/${r.params.vid}/diff`, { passQuery: true }));
app.post('/api/agents/:id/versions/:vid/restore', guardAgent, relay('POST', (r) => `/agents/${r.params.id}/versions/${r.params.vid}/restore`));
app.patch('/api/agents/:id/versions/:vid', guardAgent, relay('PATCH', (r) => `/agents/${r.params.id}/versions/${r.params.vid}`));
app.delete('/api/agents/:id/versions/:vid', guardAgent, relay('DELETE', (r) => `/agents/${r.params.id}/versions/${r.params.vid}`));

/* ========================================================================
 * v6 PLATFORM LAYER
 * Business verticals, live-call AI analytics, and the India-first
 * integrations layer. Every secret lives ONLY on this server. Non-admin
 * clients never receive any key. Analytics works even with zero keys
 * configured (built-in heuristic engine) and upgrades automatically to a
 * free-tier LLM (Groq / Google Gemini) the moment a key is set.
 * ===================================================================== */

/* ---------------- Business verticals (India-first templates) ---------- */
const VERTICALS = {
  general: {
    id: 'general', name: 'General Business', icon: 'briefcase',
    goal: 'qualify the lead and book a follow-up',
    fields: [
      { key: 'interest', label: 'Primary interest', type: 'text' },
      { key: 'budget', label: 'Budget (INR)', type: 'number' },
      { key: 'timeline', label: 'Timeline', type: 'text' },
      { key: 'followup', label: 'Follow-up booked?', type: 'bool' },
    ],
    kpis: [
      { key: 'conversion', label: 'Conversion rate' },
      { key: 'followups', label: 'Follow-ups booked' },
      { key: 'avg_score', label: 'Avg call score' },
    ],
    outcomes: ['interested', 'not_interested', 'callback', 'booked', 'complaint'],
  },
  restaurant: {
    id: 'restaurant', name: 'Restaurant & Cafe', icon: 'utensils',
    goal: 'take a reservation or an order and capture guest details',
    fields: [
      { key: 'party_size', label: 'Party size', type: 'number' },
      { key: 'reservation_time', label: 'Reservation date/time', type: 'text' },
      { key: 'order_value', label: 'Order value (INR)', type: 'number' },
      { key: 'occasion', label: 'Occasion', type: 'text' },
      { key: 'special_requests', label: 'Special requests', type: 'text' },
    ],
    kpis: [
      { key: 'reservations', label: 'Reservations' },
      { key: 'avg_order_value', label: 'Avg order value' },
      { key: 'no_show_rate', label: 'No-show rate' },
      { key: 'repeat_guests', label: 'Repeat guests' },
    ],
    outcomes: ['reservation_booked', 'order_placed', 'enquiry', 'no_availability', 'complaint'],
  },
  clinic: {
    id: 'clinic', name: 'Clinic & Hospital', icon: 'stethoscope',
    goal: 'book or reschedule an appointment and triage urgency',
    fields: [
      { key: 'appointment_time', label: 'Appointment date/time', type: 'text' },
      { key: 'department', label: 'Department / specialty', type: 'text' },
      { key: 'patient_type', label: 'New or returning patient', type: 'text' },
      { key: 'urgency', label: 'Urgency', type: 'text' },
      { key: 'insurance', label: 'Insurance / payment', type: 'text' },
    ],
    kpis: [
      { key: 'appointments', label: 'Appointments booked' },
      { key: 'reschedules', label: 'Reschedules' },
      { key: 'no_show_rate', label: 'No-show rate' },
      { key: 'urgent_flagged', label: 'Urgent cases flagged' },
    ],
    outcomes: ['appointment_booked', 'rescheduled', 'enquiry', 'urgent_referral', 'cancelled'],
  },
  realestate: {
    id: 'realestate', name: 'Real Estate', icon: 'home',
    goal: 'qualify the buyer/renter and book a site visit',
    fields: [
      { key: 'budget', label: 'Budget (INR)', type: 'number' },
      { key: 'locality', label: 'Preferred locality', type: 'text' },
      { key: 'config', label: 'Configuration (BHK)', type: 'text' },
      { key: 'buy_or_rent', label: 'Buy or rent', type: 'text' },
      { key: 'site_visit', label: 'Site visit booked?', type: 'bool' },
    ],
    kpis: [
      { key: 'site_visits', label: 'Site visits booked' },
      { key: 'hot_leads', label: 'Hot leads' },
      { key: 'avg_budget', label: 'Avg budget' },
      { key: 'conversion', label: 'Conversion rate' },
    ],
    outcomes: ['site_visit_booked', 'hot_lead', 'warm_lead', 'not_interested', 'callback'],
  },
  ecommerce: {
    id: 'ecommerce', name: 'E-commerce / D2C', icon: 'shopping-cart',
    goal: 'confirm the order, recover the cart or resolve the query',
    fields: [
      { key: 'order_id', label: 'Order ID', type: 'text' },
      { key: 'cod_confirmed', label: 'COD confirmed?', type: 'bool' },
      { key: 'issue_type', label: 'Issue type', type: 'text' },
      { key: 'cart_value', label: 'Cart value (INR)', type: 'number' },
      { key: 'resolution', label: 'Resolution', type: 'text' },
    ],
    kpis: [
      { key: 'cod_confirmed', label: 'COD confirmed' },
      { key: 'carts_recovered', label: 'Carts recovered' },
      { key: 'returns', label: 'Returns handled' },
      { key: 'csat', label: 'CSAT' },
    ],
    outcomes: ['confirmed', 'cart_recovered', 'return_initiated', 'resolved', 'escalated'],
  },
  education: {
    id: 'education', name: 'Education & Coaching', icon: 'graduation-cap',
    goal: 'capture course interest and book a counselling / demo session',
    fields: [
      { key: 'course', label: 'Course of interest', type: 'text' },
      { key: 'stage', label: 'Admission stage', type: 'text' },
      { key: 'demo_booked', label: 'Demo/counselling booked?', type: 'bool' },
      { key: 'fee_query', label: 'Fee query', type: 'text' },
      { key: 'city', label: 'City', type: 'text' },
    ],
    kpis: [
      { key: 'demos_booked', label: 'Demos booked' },
      { key: 'applications', label: 'Applications' },
      { key: 'fee_queries', label: 'Fee queries' },
      { key: 'conversion', label: 'Conversion rate' },
    ],
    outcomes: ['demo_booked', 'application_started', 'enquiry', 'not_interested', 'callback'],
  },
  lending: {
    id: 'lending', name: 'Lending & Financial Services', icon: 'landmark',
    goal: 'qualify eligibility and progress the loan / collection',
    fields: [
      { key: 'loan_type', label: 'Loan / product type', type: 'text' },
      { key: 'ticket_size', label: 'Ticket size (INR)', type: 'number' },
      { key: 'kyc_stage', label: 'KYC stage', type: 'text' },
      { key: 'emi_status', label: 'EMI / collection status', type: 'text' },
      { key: 'eligible', label: 'Eligible?', type: 'bool' },
    ],
    kpis: [
      { key: 'qualified', label: 'Qualified leads' },
      { key: 'kyc_done', label: 'KYC completed' },
      { key: 'promise_to_pay', label: 'Promise-to-pay' },
      { key: 'avg_ticket', label: 'Avg ticket size' },
    ],
    outcomes: ['qualified', 'kyc_pending', 'promise_to_pay', 'not_eligible', 'callback'],
  },
};
function verticalOf(user) { return VERTICALS[(user && user.businessType) || 'general'] || VERTICALS.general; }

/* ---------------- Integration config resolver (env OR admin-set) ------ */
function integCfg() { const s = db.getSettings(); return s.integrations || (s.integrations = {}); }
function cfg(section) { return integCfg()[section] || {}; }
function saveIntegSection(section, values) {
  const all = integCfg();
  all[section] = Object.assign({}, all[section] || {}, values || {});
  db.setSettings(Object.assign({}, db.getSettings(), { integrations: all }));
  return all[section];
}
function pref(section, field, envName) {
  const c = cfg(section);
  if (c[field] !== undefined && c[field] !== '') return c[field];
  return envName ? (process.env[envName] || '') : '';
}
const mask = (s) => { s = String(s || ''); return s ? '****' + s.slice(-4) : ''; };

/* ---------------- Free-tier LLM (Groq primary, Gemini fallback) ------- */
function aiProvider() {
  const c = cfg('ai');
  if (c.provider) return c.provider;
  if (pref('ai', 'groqKey', 'GROQ_API_KEY')) return 'groq';
  if (pref('ai', 'geminiKey', 'GEMINI_API_KEY')) return 'gemini';
  return 'none';
}
async function callLLM(system, user) {
  const provider = aiProvider();
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 14000);
  try {
    if (provider === 'groq') {
      const key = pref('ai', 'groqKey', 'GROQ_API_KEY');
      if (!key) return null;
      const model = cfg('ai').model || 'llama-3.3-70b-versatile';
      const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST', signal: ctrl.signal,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        body: JSON.stringify({
          model, temperature: 0.2, response_format: { type: 'json_object' },
          messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
        }),
      });
      if (!r.ok) return null;
      const j = await r.json();
      return j.choices && j.choices[0] && j.choices[0].message ? j.choices[0].message.content : null;
    }
    if (provider === 'gemini') {
      const key = pref('ai', 'geminiKey', 'GEMINI_API_KEY');
      if (!key) return null;
      const model = cfg('ai').model || 'gemini-1.5-flash';
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${key}`, {
        method: 'POST', signal: ctrl.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: system + '\n\n' + user }] }],
          generationConfig: { temperature: 0.2, responseMimeType: 'application/json' },
        }),
      });
      if (!r.ok) return null;
      const j = await r.json();
      return j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts
        ? j.candidates[0].content.parts.map((p) => p.text).join('') : null;
    }
    return null;
  } catch (e) { return null; } finally { clearTimeout(t); }
}

/* ---------------- Transcript parsing + heuristic analytics ------------ */
function convToText(log) {
  const raw = log.call_conversation || log.transcript || log.call_transcript || log.conversation || '';
  return String(raw).replace(/<br\s*\/?>/gi, '\n').replace(/\s+\n/g, '\n').trim();
}
function turns(text) {
  return text.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
    const m = /^(LLM|assistant|agent|bot|user|customer|caller)\s*[:\-]\s*(.*)$/i.exec(l);
    if (m) { const who = /user|customer|caller/i.test(m[1]) ? 'user' : 'agent'; return { who, text: m[2] }; }
    return { who: 'agent', text: l };
  });
}
const POS = ['yes', 'sure', 'great', 'perfect', 'interested', 'book', 'booked', 'sounds good', 'go for it', 'definitely', 'useful', 'relief', 'works'];
const NEG = ['no', 'not interested', 'do not call', "don't call", 'busy', 'stop', 'remove', 'angry', 'refund', 'complaint', 'unhappy', 'never'];
function heuristicAnalyze(log, vertical) {
  const text = convToText(log);
  const low = text.toLowerCase();
  const ts = turns(text);
  let sentiment = (log.sentiment_score || '').toLowerCase() || 'neutral';
  if (!['positive', 'neutral', 'negative'].includes(sentiment)) {
    const pos = POS.filter((w) => low.includes(w)).length;
    const neg = NEG.filter((w) => low.includes(w)).length;
    sentiment = neg > pos ? 'negative' : pos > 0 ? 'positive' : 'neutral';
  }
  let outcome = 'enquiry', intent = 'general enquiry';
  if (/\b(book|booked|schedule|set up|site visit|appointment|demo)\b/.test(low)) { outcome = 'booked'; intent = 'booking'; }
  else if (/\b(price|pricing|quote|cost|fee|email me)\b/.test(low)) { intent = 'pricing enquiry'; }
  else if (/\b(call me|callback|next week|later)\b/.test(low)) { outcome = 'callback'; intent = 'callback requested'; }
  else if (NEG.some((w) => low.includes(w))) { outcome = 'not_interested'; intent = 'not interested'; }
  else if (sentiment === 'positive') { outcome = 'interested'; intent = 'interested'; }
  const dur = parseDur(log.call_duration);
  let score = 40;
  if (sentiment === 'positive') score += 30; if (sentiment === 'negative') score -= 20;
  if (outcome === 'booked') score += 25; if (outcome === 'callback') score += 8;
  if (dur > 90) score += 10; if (dur > 0 && dur < 20) score -= 10;
  if (log.call_status && log.call_status !== 'completed') score = Math.min(score, 25);
  score = Math.max(0, Math.min(100, score));
  const userTurns = ts.filter((t) => t.who === 'user').length;
  const agentTurns = ts.filter((t) => t.who === 'agent').length;
  const talkRatio = agentTurns + userTurns ? Math.round((agentTurns / (agentTurns + userTurns)) * 100) : 0;
  const fields = {};
  const money = low.match(/(?:rs\.?|inr|\u20B9)\s*([\d,]+)/i);
  if (money) fields.budget = money[1].replace(/,/g, '');
  const party = low.match(/\b(\d{1,2})\s*(?:people|pax|guests|persons?)\b/);
  if (party) fields.party_size = party[1];
  const coaching = [];
  if (talkRatio > 70) coaching.push('Agent dominated the conversation - ask more open questions and let the customer talk.');
  if (outcome === 'booked') coaching.push('Strong close. Confirm the details over WhatsApp/email to lock it in.');
  if (intent === 'pricing enquiry') coaching.push('Pricing interest detected - send the price sheet immediately while intent is warm.');
  if (sentiment === 'negative') coaching.push('Negative sentiment - suppress from re-dial list and log a do-not-call note.');
  if (!coaching.length) coaching.push('Solid call. A quick follow-up message will keep momentum.');
  const summary = log.sentiment_analysis_details || (ts.find((t) => t.who === 'user') ? 'Customer: ' + ts.find((t) => t.who === 'user').text : 'Call completed.');
  return { engine: 'heuristic', summary, sentiment, intent, outcome, score, talkRatio, fields, coaching };
}
async function analyzeCall(log, vertical) {
  const text = convToText(log);
  if (!text || text.length < 12) return heuristicAnalyze(log, vertical);
  if (aiProvider() === 'none') return heuristicAnalyze(log, vertical);
  const fieldList = vertical.fields.map((f) => `"${f.key}" (${f.label})`).join(', ');
  const sys = 'You are a call-analytics engine for a voice-AI platform. Analyze the sales/support call transcript. Respond ONLY with a compact JSON object, no prose.';
  const usr = `Business type: ${vertical.name}. Goal of the call: ${vertical.goal}.
Extract these vertical fields if present: ${fieldList}.
Return JSON with keys: summary (1-2 sentences), sentiment ("positive"|"neutral"|"negative"), intent (short phrase), outcome (one of ${JSON.stringify(vertical.outcomes)}), score (0-100 integer for call quality/likelihood to convert), talkRatio (0-100 integer, percent the agent spoke), fields (object of the extracted vertical fields, omit unknown), coaching (array of 1-3 short coaching tips).
Transcript:
${text.slice(0, 6000)}`;
  const out = await callLLM(sys, usr);
  if (!out) return heuristicAnalyze(log, vertical);
  try {
    const j = JSON.parse(out);
    j.engine = 'ai'; j.score = Math.max(0, Math.min(100, Math.round(Number(j.score) || 0)));
    if (!j.coaching) j.coaching = [];
    if (!j.fields) j.fields = {};
    return j;
  } catch (e) { return heuristicAnalyze(log, vertical); }
}

/* ---------------- Analytics endpoints --------------------------------- */
const analysisCache = new Map(); // callId -> {at, analysis}
async function fetchLog(req, id) {
  if (req.user.demo) return demo.logs.find((l) => l.id === Number(id)) || null;
  if (!(await userOwnsCall(req, id))) return null; // tenant isolation: only the owning client (or admin)
  const { status, data } = await omni('GET', `/calls/logs/${id}`);
  return status === 200 ? data : null;
}
async function recentLogs(req, limit) {
  if (req.user.demo) return demo.logs.slice(0, limit);
  if (isAdmin(req)) {
    const { data } = await omni('GET', '/calls/logs', { query: { pageno: 1, pagesize: limit } });
    return data.call_log_data || [];
  }
  let all = [];
  for (const agentId of req.user.agentIds) {
    const { data } = await omni('GET', '/calls/logs', { query: { pageno: 1, pagesize: 100, agentid: agentId } });
    all = all.concat(data.call_log_data || []);
  }
  all.sort((a, b) => new Date(b.time_of_call) - new Date(a.time_of_call));
  return all.slice(0, limit);
}

app.get('/api/verticals', (req, res) => {
  res.json({ verticals: VERTICALS, current: (req.user && req.user.businessType) || 'general' });
});
app.post('/api/my/vertical', (req, res) => {
  const bt = String((req.body || {}).businessType || '');
  if (!VERTICALS[bt]) return res.status(400).json({ error: 'Unknown business type' });
  db.updateUser(req.user.id, { businessType: bt });
  res.json({ ok: true, businessType: bt, vertical: VERTICALS[bt] });
});
app.post('/api/admin/org/:id/vertical', adminOnly, (req, res) => {
  const bt = String((req.body || {}).businessType || '');
  if (!VERTICALS[bt]) return res.status(400).json({ error: 'Unknown business type' });
  const u = db.updateUser(req.params.id, { businessType: bt });
  if (!u) return res.status(404).json({ error: 'Org not found' });
  res.json({ ok: true });
});

app.get('/api/analytics/call/:id', async (req, res) => {
  try {
    // Tenant isolation: the cache key is scoped to the requesting account, so a
    // cached summary can only ever be served back to the account that already
    // passed fetchLog()'s ownership check. Never key the cache on call id alone
    // or one client could read another client's AI summary by guessing an id.
    const cacheKey = req.user.id + ':' + String(req.params.id);
    const cached = analysisCache.get(cacheKey);
    if (cached && Date.now() - cached.at < 3600000) return res.json({ analysis: cached.analysis, cached: true });
    const log = await fetchLog(req, req.params.id);
    if (!log) return res.status(404).json({ error: 'Call not found' });
    const analysis = await analyzeCall(log, verticalOf(req.user));
    analysisCache.set(cacheKey, { at: Date.now(), analysis });
    res.json({ analysis });
  } catch (e) { res.status(502).json({ error: 'Analysis failed' }); }
});

app.get('/api/analytics/overview', async (req, res) => {
  try {
    const vertical = verticalOf(req.user);
    const logs = await recentLogs(req, 60);
    const done = logs.filter((l) => convToText(l).length > 12);
    const analyses = done.map((l) => heuristicAnalyze(l, vertical)); // fast, no external call
    const n = analyses.length || 1;
    const sent = { positive: 0, neutral: 0, negative: 0 };
    const outcomes = {}; const intents = {};
    let scoreSum = 0, talkSum = 0, booked = 0;
    for (const a of analyses) {
      sent[a.sentiment] = (sent[a.sentiment] || 0) + 1;
      outcomes[a.outcome] = (outcomes[a.outcome] || 0) + 1;
      intents[a.intent] = (intents[a.intent] || 0) + 1;
      scoreSum += a.score; talkSum += a.talkRatio;
      if (['booked', 'reservation_booked', 'appointment_booked', 'site_visit_booked', 'demo_booked', 'qualified', 'order_placed', 'confirmed'].includes(a.outcome)) booked++;
    }
    const total = logs.length;
    const connected = logs.filter((l) => l.call_status === 'completed').length;
    res.json({
      vertical: { id: vertical.id, name: vertical.name, kpis: vertical.kpis },
      totals: { calls: total, connected, analyzed: analyses.length },
      avgScore: Math.round(scoreSum / n),
      avgTalkRatio: Math.round(talkSum / n),
      conversion: total ? Math.round((booked / total) * 100) : 0,
      booked,
      sentiment: sent,
      outcomes: Object.entries(outcomes).sort((a, b) => b[1] - a[1]),
      topIntents: Object.entries(intents).sort((a, b) => b[1] - a[1]).slice(0, 6),
      aiEngine: aiProvider() === 'none' ? 'heuristic' : aiProvider(),
    });
  } catch (e) { res.status(502).json({ error: 'Overview failed' }); }
});

/* ---------------- Live calls (near-real-time via polling) ------------- */
const LIVE_STATES = ['in-progress', 'in_progress', 'ongoing', 'ringing', 'initiated', 'live', 'active'];
app.get('/api/calls/live', async (req, res) => {
  try {
    if (req.user.demo) {
      // Synthesize a believable live call that grows over a ~90s loop.
      const script = [
        { who: 'agent', text: 'Hi, this is Riya from MNB Research. Am I speaking with Aditya?' },
        { who: 'user', text: 'Yes, that is me.' },
        { who: 'agent', text: 'You had enquired about AI voice agents for your clinic. What takes up most of your front-desk time?' },
        { who: 'user', text: 'Honestly, appointment calls all day long.' },
        { who: 'agent', text: 'Our AI can answer and book those 24/7 in Hindi and English. Shall I set up a quick demo?' },
        { who: 'user', text: 'Yes, that would really help us.' },
        { who: 'agent', text: 'Wonderful. Booking you for Thursday at 4 PM. Confirmation on WhatsApp now.' },
      ];
      const secs = Math.floor((Date.now() / 1000) % 90);
      const shown = Math.max(1, Math.min(script.length, Math.floor(secs / 12) + 1));
      return res.json({
        live: [{
          id: 999001, bot_name: demo.agent.name, to_number: '+91 98111 45522',
          call_status: 'in-progress', started_secs_ago: secs,
          transcript: script.slice(0, shown),
          done: shown >= script.length,
        }],
      });
    }
    const logs = await recentLogs(req, 40);
    const live = logs.filter((l) => LIVE_STATES.includes(String(l.call_status || '').toLowerCase()))
      .map((l) => ({ id: l.id, bot_name: l.bot_name, to_number: l.to_number, call_status: l.call_status, transcript: turns(convToText(l)) }));
    res.json({ live });
  } catch (e) { res.status(502).json({ error: 'Live fetch failed' }); }
});
app.get('/api/calls/:id/transcript', async (req, res) => {
  try {
    const log = await fetchLog(req, req.params.id);
    if (!log) return res.status(404).json({ error: 'Call not found' });
    res.json({ id: log.id, call_status: log.call_status, transcript: turns(convToText(log)), duration: log.call_duration });
  } catch (e) { res.status(502).json({ error: 'Transcript fetch failed' }); }
});

/* ---------------- Integration send helpers (all guarded, fail-safe) --- */
async function sendWhatsApp(to, text) {
  const c = cfg('whatsapp');
  const token = pref('whatsapp', 'token', 'WHATSAPP_TOKEN');
  const phoneId = pref('whatsapp', 'phoneId', 'WHATSAPP_PHONE_ID');
  if (!c.enabled || !token || !phoneId) return { ok: false, skipped: true };
  const digits = String(to || '').replace(/[^\d]/g, '');
  if (!digits) return { ok: false, error: 'no number' };
  try {
    const r = await fetch(`https://graph.facebook.com/v20.0/${phoneId}/messages`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ messaging_product: 'whatsapp', to: digits, type: 'text', text: { body: text } }),
    });
    const j = await r.json().catch(() => ({}));
    return r.ok ? { ok: true, id: (j.messages && j.messages[0] && j.messages[0].id) || '' } : { ok: false, error: (j.error && j.error.message) || r.status };
  } catch (e) { return { ok: false, error: String(e.message || e) }; }
}
async function postJson(url, payload) {
  if (!url) return { ok: false, skipped: true };
  try {
    const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    return { ok: r.ok, status: r.status };
  } catch (e) { return { ok: false, error: String(e.message || e) }; }
}
async function pushToSheet(obj) { const c = cfg('sheets'); if (!c.enabled || !c.webhookUrl) return { ok: false, skipped: true }; return postJson(c.webhookUrl, obj); }
async function fireWebhook(payload) { const c = cfg('webhook'); if (!c.enabled || !c.url) return { ok: false, skipped: true }; return postJson(c.url, payload); }
async function sendSlack(text) { const c = cfg('slack'); if (!c.enabled || !c.webhookUrl) return { ok: false, skipped: true }; return postJson(c.webhookUrl, { text }); }
async function razorpayOrder(amountPaise, receipt) {
  const c = cfg('razorpay');
  const keyId = pref('razorpay', 'keyId', 'RAZORPAY_KEY_ID');
  const keySecret = pref('razorpay', 'keySecret', 'RAZORPAY_KEY_SECRET');
  if (!c.enabled || !keyId || !keySecret) return { ok: false, skipped: true };
  try {
    const auth = Buffer.from(`${keyId}:${keySecret}`).toString('base64');
    const r = await fetch('https://api.razorpay.com/v1/orders', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Basic ${auth}` },
      body: JSON.stringify({ amount: amountPaise, currency: 'INR', receipt: receipt || ('mnb_' + Date.now()) }),
    });
    const j = await r.json().catch(() => ({}));
    return r.ok ? { ok: true, order: j } : { ok: false, error: (j.error && j.error.description) || r.status };
  } catch (e) { return { ok: false, error: String(e.message || e) }; }
}

// Fan out a new access-request lead to whichever integrations are enabled.
function onNewLead(u) {
  try {
    const row = { event: 'new_lead', org: u.org, name: u.contact || '', email: u.email, phone: u.phone || '', looking_for: u.note || '', at: new Date().toISOString() };
    pushToSheet(row).catch(() => {});
    fireWebhook(row).catch(() => {});
    sendSlack(`New MNB Omni Caller lead: *${u.org}* (${u.contact || u.email})${u.phone ? ' - ' + u.phone : ''}${u.note ? '\nWants: ' + u.note : ''}`).catch(() => {});
    if (cfg('whatsapp').welcomeLeads && u.phone) {
      sendWhatsApp(u.phone, `Hi ${(u.contact || '').split(' ')[0] || 'there'}, thanks for requesting access to MNB Omni Caller. Our team will reach out shortly. - MNB Research`).catch(() => {});
    }
  } catch (e) { /* never block signup */ }
}

/* ---------------- Admin: integrations control center ------------------ */
const FREE_CATALOG = [
  { key: 'ai', name: 'AI Call Analytics', tier: 'Groq free tier (very generous) or Google Gemini free tier', setup: 'Create a free key at console.groq.com or aistudio.google.com and paste it here. Until then, the built-in heuristic engine runs free with no key.' },
  { key: 'whatsapp', name: 'WhatsApp Business', tier: 'Meta WhatsApp Cloud API - 1,000 free service conversations/month', setup: 'Create a Meta app, get a permanent token + phone number ID, paste below.' },
  { key: 'razorpay', name: 'Razorpay Billing (INR)', tier: 'No monthly fee - pay only per transaction; Test mode is free', setup: 'Use Test keys from Razorpay Dashboard > Settings > API Keys to try it free.' },
  { key: 'sheets', name: 'Google Sheets / CRM sync', tier: '100% free via a Google Apps Script Web App (no OAuth needed)', setup: 'Create a Sheet, add an Apps Script doPost that appends rows, Deploy as Web App, paste the URL.' },
  { key: 'calendar', name: 'Calendar booking', tier: 'Free via Google Apps Script or Cal.com free tier', setup: 'Deploy an Apps Script that creates a Calendar event, paste the webhook URL.' },
  { key: 'webhook', name: 'Generic Webhook / Zapier / Make', tier: 'Free - Zapier and Make both have free tiers; raw webhooks are free', setup: 'Paste any URL. We POST every lead and call event to it as JSON.' },
  { key: 'slack', name: 'Slack / Discord alerts', tier: 'Free incoming webhooks', setup: 'Create an Incoming Webhook in Slack or Discord and paste the URL.' },
];
function maskedConfig() {
  const c = integCfg();
  const secretFields = { ai: ['groqKey', 'geminiKey'], whatsapp: ['token'], razorpay: ['keyId', 'keySecret'], sheets: ['webhookUrl'], calendar: ['webhookUrl'], webhook: ['url'], slack: ['webhookUrl'] };
  const out = {};
  for (const [sec, fields] of Object.entries(secretFields)) {
    const s = c[sec] || {};
    out[sec] = Object.assign({}, s);
    for (const f of fields) if (s[f]) out[sec][f] = mask(s[f]);
  }
  return out;
}
function envPresence() {
  const names = ['GROQ_API_KEY', 'GEMINI_API_KEY', 'WHATSAPP_TOKEN', 'WHATSAPP_PHONE_ID', 'RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET'];
  const o = {}; for (const n of names) o[n] = !!process.env[n]; return o;
}
app.get('/api/admin/integrations', adminOnly, (req, res) => {
  res.json({ config: maskedConfig(), env: envPresence(), catalog: FREE_CATALOG, aiProvider: aiProvider(), verticals: VERTICALS });
});
app.post('/api/admin/integrations', adminOnly, (req, res) => {
  const { section, values } = req.body || {};
  const allowed = ['ai', 'whatsapp', 'razorpay', 'sheets', 'calendar', 'webhook', 'slack'];
  if (!allowed.includes(section)) return res.status(400).json({ error: 'Unknown section' });
  // Do not overwrite a stored secret with a masked placeholder coming back from the UI.
  const clean = {};
  for (const [k, v] of Object.entries(values || {})) {
    if (typeof v === 'string' && v.startsWith('****')) continue;
    clean[k] = v;
  }
  saveIntegSection(section, clean);
  res.json({ ok: true, config: maskedConfig(), aiProvider: aiProvider() });
});

/* ===== Super-admin: OmniDim master API key (rotate without redeploy) =====
 * The OmniDim key powers every client's calls. Only an admin can view its
 * status (masked) or replace it. A new key is validated against OmniDim BEFORE
 * it is saved, so a typo can never take the whole platform offline. */
async function testOmniKey(key, base) {
  if (!key) return { ok: false, status: 0, error: 'no key' };
  try {
    const ctrl = new AbortController(); const t = setTimeout(() => ctrl.abort(), 10000);
    const r = await fetch((base || BASE) + '/agents?pageno=1&pagesize=1', { headers: { Authorization: 'Bearer ' + key }, signal: ctrl.signal });
    clearTimeout(t);
    return { ok: r.status >= 200 && r.status < 300, status: r.status };
  } catch (e) { return { ok: false, status: 0, error: String(e.message || e) }; }
}
app.get('/api/admin/omnidim', adminOnly, async (req, res) => {
  const key = omniKey(); const base = omniBase();
  const source = (cfg('omnidim').apiKey) ? 'dashboard' : (process.env.OMNIDIM_API_KEY ? 'env' : 'none');
  const health = key ? await testOmniKey(key, base) : { ok: false, status: 0, error: 'no key' };
  res.json({ configured: !!key, masked: mask(key), base, source, health });
});
app.post('/api/admin/omnidim', adminOnly, rateLimit(10, 900), async (req, res) => {
  const body = req.body || {};
  const patch = {};
  if (typeof body.apiKey === 'string' && body.apiKey.trim() && !body.apiKey.startsWith('****')) patch.apiKey = body.apiKey.trim();
  if (typeof body.apiBase === 'string' && body.apiBase.trim()) patch.apiBase = body.apiBase.trim();
  if (!Object.keys(patch).length) return res.status(400).json({ error: 'Nothing to update. Paste a new key (or base URL) to change it.' });
  // Validate the new key against OmniDim before saving, so a bad key can't break calling.
  if (patch.apiKey) {
    const t = await testOmniKey(patch.apiKey, patch.apiBase || omniBase());
    if (!t.ok) return res.status(400).json({ error: `That OmniDim key failed validation (HTTP ${t.status || 'no response'}). Nothing was changed.`, health: t });
  }
  saveIntegSection('omnidim', patch);
  await db.flush().catch(() => {});
  invalidateAllUsage();
  res.json({ ok: true, masked: mask(omniKey()), base: omniBase(), health: await testOmniKey(omniKey(), omniBase()) });
});
app.post('/api/admin/omnidim/test', adminOnly, async (req, res) => {
  res.json(await testOmniKey(omniKey(), omniBase()));
});
// Clear a stored (dashboard) key so it falls back to the OMNIDIM_API_KEY env var.
app.delete('/api/admin/omnidim', adminOnly, async (req, res) => {
  saveIntegSection('omnidim', { apiKey: '', apiBase: '' });
  await db.flush().catch(() => {});
  res.json({ ok: true, source: process.env.OMNIDIM_API_KEY ? 'env' : 'none', masked: mask(omniKey()) });
});
app.post('/api/admin/integrations/test/:name', adminOnly, async (req, res) => {
  const name = req.params.name;
  const to = (req.body || {}).to || '';
  try {
    if (name === 'ai') {
      const out = await callLLM('Respond only with JSON.', 'Return {"ok":true,"engine":"live"} as JSON.');
      return res.json({ ok: !!out, provider: aiProvider(), sample: out ? out.slice(0, 120) : 'No key set - heuristic engine active (free).' });
    }
    if (name === 'whatsapp') return res.json(await sendWhatsApp(to, 'Test message from MNB Omni Caller. Your WhatsApp integration works.'));
    if (name === 'sheets') return res.json(await pushToSheet({ event: 'test', at: new Date().toISOString(), note: 'MNB Omni Caller test row' }));
    if (name === 'webhook') return res.json(await fireWebhook({ event: 'test', at: new Date().toISOString() }));
    if (name === 'slack') return res.json(await sendSlack('Test alert from MNB Omni Caller. Integration works.'));
    if (name === 'calendar') { const c = cfg('calendar'); return res.json(await postJson(c.webhookUrl, { event: 'test', title: 'MNB Omni Caller test event' })); }
    if (name === 'razorpay') return res.json(await razorpayOrder(100, 'mnb_test_' + Date.now()));
    return res.status(400).json({ error: 'Unknown integration' });
  } catch (e) { res.status(500).json({ ok: false, error: 'Request failed' }); }
});

/* ================= CRM sync (contacts + follow-ups, per user) ========= */
/* =======================================================================
 * API-key management (dashboard, session-authenticated)
 * The plaintext secret is returned exactly once, by create and rotate.
 * ===================================================================== */
app.get('/api/keys', (req, res) => {
  res.json({ keys: db.listApiKeys(req.user.id), scopes: db.ALL_SCOPES, rateLimit: { max: API_RATE_MAX, windowSec: API_RATE_WINDOW } });
});

app.post('/api/keys', async (req, res) => {
  const b = req.body || {};
  const mine = db.listApiKeys(req.user.id).filter((k) => k.status === 'active');
  if (mine.length >= 20) return res.status(400).json({ error: 'You already have 20 active keys. Revoke one first.' });
  const scopes = Array.isArray(b.scopes) ? b.scopes.filter((s) => db.ALL_SCOPES.includes(s)) : [];
  if (!scopes.length) return res.status(400).json({ error: 'Pick at least one scope: ' + db.ALL_SCOPES.join(', ') });
  const days = b.expiresInDays === null || b.expiresInDays === undefined || b.expiresInDays === '' ? null : Number(b.expiresInDays);
  if (days !== null && (!Number.isFinite(days) || days < 1 || days > 730)) return res.status(400).json({ error: 'expiresInDays must be between 1 and 730, or null for no expiry.' });
  const out = db.createApiKey(req.user.id, { name: b.name, scopes, expiresInDays: days });
  await db.flush().catch(() => {});
  db.trackEvent('apikey.created', { userId: req.user.id, props: { scopes } });
  // "secret" is shown once and never retrievable again.
  res.status(201).json({ key: out.record, secret: out.secret, notice: 'Copy this key now - it will not be shown again.' });
});

app.post('/api/keys/:id/rotate', async (req, res) => {
  const existing = db.getApiKey(req.params.id);
  if (!existing || existing.userId !== req.user.id) return res.status(404).json({ error: 'Key not found on your account' });
  const overlap = Number((req.body || {}).overlapMinutes || 0);
  if (!Number.isFinite(overlap) || overlap < 0 || overlap > 1440) return res.status(400).json({ error: 'overlapMinutes must be between 0 and 1440.' });
  const out = db.rotateApiKey(req.params.id, { overlapMinutes: overlap, byUserId: req.user.id });
  if (!out) return res.status(409).json({ error: 'That key is not active and cannot be rotated.' });
  await db.flush().catch(() => {});
  res.json({ key: out.record, secret: out.secret, replaced: req.params.id, overlapMinutes: overlap, notice: 'Copy this key now - it will not be shown again.' });
});

app.delete('/api/keys/:id', async (req, res) => {
  const existing = db.getApiKey(req.params.id);
  if (!existing || existing.userId !== req.user.id) return res.status(404).json({ error: 'Key not found on your account' });
  db.revokeApiKey(req.params.id, req.user.id);
  await db.flush().catch(() => {});
  res.json({ ok: true, revoked: req.params.id });
});

app.get('/api/keys/audit', (req, res) => res.json({ entries: db.listAudit(100, req.user.id) }));

/* ---------- Product analytics (admin dashboard) ---------- */
app.get('/api/analytics/product', adminOnly, (req, res) => {
  const days = Math.min(365, Math.max(1, Number(req.query.days) || 30));
  const totals = db.eventTotals(days);
  const n = (k) => totals[k] || 0;
  const pct = (a, b) => (b ? Math.round((a / b) * 100) : 0);
  const visits = n('landing.view');
  const signups = n('auth.signup');
  const activated = n('agent.created');
  const checkout = n('checkout.started');
  const paid = n('payment.succeeded');
  res.json({
    days,
    totals,
    daily: db.eventDaily(days),
    funnel: [
      { stage: 'Landing views', count: visits },
      { stage: 'Signups', count: signups, convFromPrev: pct(signups, visits) },
      { stage: 'Created an agent', count: activated, convFromPrev: pct(activated, signups) },
      { stage: 'Started checkout', count: checkout, convFromPrev: pct(checkout, activated) },
      { stage: 'Paid', count: paid, convFromPrev: pct(paid, checkout) },
    ],
    abandonedCheckouts: Math.max(0, checkout - paid),
  });
});

// First-party landing beacon. No cookies, no third party, no PII.
app.post('/api/track', rateLimit(240, 3600), (req, res) => {
  const allowed = ['landing.view', 'pricing.view', 'demo.started'];
  const name = String((req.body || {}).event || '');
  if (!allowed.includes(name)) return res.status(400).json({ error: 'Unknown event' });
  db.trackEvent(name, { props: {} });
  res.json({ ok: true });
});

/* ---------- Backup export (admin) ----------
 * The whole datastore is a single JSON blob in Redis with no provider-side
 * backup, so an authenticated admin can pull a point-in-time snapshot. Password
 * hashes, API-key hashes and session tokens are stripped from the export so the
 * file cannot be replayed to impersonate an account. */
app.get('/api/admin/backup', adminOnly, (req, res) => {
  const snap = db.exportSnapshot();
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Disposition', `attachment; filename="omni-caller-backup-${new Date().toISOString().slice(0, 10)}.json"`);
  res.end(JSON.stringify(snap, null, 2));
});

/* ---------- Do-Not-Call list (server-side, enforced on dial) ---------- */
app.get('/api/blocklist', (req, res) => {
  const d = db.getUserData(req.user.id);
  res.json({ blocked: Array.isArray(d.blocklist) ? d.blocklist : [] });
});
app.put('/api/blocklist', async (req, res) => {
  const list = (req.body || {}).blocked;
  if (!Array.isArray(list)) return res.status(400).json({ error: 'Send { blocked: [numbers] }' });
  const clean = list.map((n) => String(n || '').trim()).filter(Boolean).slice(0, 5000);
  db.setUserBucket(req.user.id, 'blocklist', clean);
  await db.flush().catch(() => {});
  res.json({ ok: true, count: clean.length });
});

app.get('/api/crm', (req, res) => {
  const d = db.getUserData(req.user.id);
  res.json({ contacts: d.contacts || [], followups: d.followups || {} });
});
app.put('/api/crm', (req, res) => {
  const { contacts, followups } = req.body || {};
  if (Array.isArray(contacts)) db.setUserBucket(req.user.id, 'contacts', contacts.slice(0, 2000));
  if (followups && typeof followups === 'object') db.setUserBucket(req.user.id, 'followups', followups);
  res.json({ ok: true });
});

/* ================= AI call summary -> WhatsApp ======================== */
app.post('/api/calls/:id/whatsapp-summary', async (req, res) => {
  try {
    const log = await fetchLog(req, req.params.id);
    if (!log) return res.status(404).json({ error: 'Call not found' });
    const a = await analyzeCall(log, verticalOf(req.user));
    const lines = [
      'MNB Omni Caller - Call summary',
      log.to_number ? ('Number: ' + log.to_number) : '',
      'Outcome: ' + String(a.outcome || '').replace(/_/g, ' ') + '  |  Sentiment: ' + (a.sentiment || '') + '  |  Score: ' + (a.score || 0) + '/100',
      '',
      a.summary || '',
      (a.coaching && a.coaching.length) ? ('Next step: ' + a.coaching[0]) : '',
    ].filter(Boolean);
    const text = lines.join('\n');
    // Abuse guard: the summary may ONLY go to the number that was actually on
    // this call. Taking the recipient from the request body would let any
    // signed-in client send arbitrary WhatsApp messages from the business
    // number (spam/phishing from a trusted sender, and a fast way to get the
    // WhatsApp Business account banned). Admins may override for support.
    const requested = String(((req.body || {}).to) || '').trim();
    const callNumber = String(log.to_number || '').trim();
    const digits = (v) => String(v || '').replace(/\D/g, '');
    let to = callNumber;
    if (requested && isAdmin(req)) to = requested;
    else if (requested && digits(requested) !== digits(callNumber)) {
      return res.status(403).json({ error: 'The summary can only be sent to the number that was on this call.' });
    }
    if (!to) return res.status(400).json({ error: 'This call has no destination number to send the summary to.' });
    const r = await sendWhatsApp(to, text);
    if (r.skipped) return res.status(400).json({ error: 'WhatsApp is not configured. Add it in Integrations first.', summary: text });
    if (!r.ok) return res.status(502).json({ error: r.error || 'WhatsApp send failed', summary: text });
    res.json({ ok: true, summary: text, to: to });
  } catch (e) { res.status(500).json({ error: 'Could not send the WhatsApp summary.' }); }
});

/* ================= Personalisation Engine & Module Registry ================= */
// Implements the 4-Level Configuration Hierarchy & Central Feature Catalogue
app.get('/api/personalization', (req, res) => {
  const d = db.getUserData(req.user.id);
  const orgSettings = db.getSettings() || {};
  let p = d.personalization;
  if (!p || typeof p !== 'object' || !p.version) {
    p = pz.getDefaultPersonalization(req.user.role === 'admin' ? 'executive' : 'sales_leader', req.user);
    db.setUserBucket(req.user.id, 'personalization', p);
  }
  const moduleStates = pz.calculateModuleStates(req.user, orgSettings, p);
  res.json({
    ok: true,
    personalization: p,
    personas: pz.PERSONAS,
    widgetsCatalog: pz.WIDGETS_CATALOG,
    modules: moduleStates,
    orgModules: orgSettings.modules || {}
  });
});

app.put('/api/personalization', async (req, res) => {
  const d = db.getUserData(req.user.id);
  const existing = d.personalization;
  const sanitized = pz.sanitizePersonalization(req.body || {}, existing, req.user);
  db.setUserBucket(req.user.id, 'personalization', sanitized);
  await db.flush().catch(() => {});
  db.trackEvent('personalization.updated', {
    userId: req.user.id,
    props: { role: sanitized.role, layoutPreset: sanitized.layoutPreset, widgetCount: sanitized.widgets.length }
  });
  const orgSettings = db.getSettings() || {};
  const moduleStates = pz.calculateModuleStates(req.user, orgSettings, sanitized);
  res.json({ ok: true, personalization: sanitized, modules: moduleStates });
});

app.post('/api/personalization/reset', async (req, res) => {
  const targetRole = String((req.query && req.query.role) || (req.body && req.body.role) || (req.user.role === 'admin' ? 'executive' : 'sales_leader'));
  const fresh = pz.getDefaultPersonalization(targetRole, req.user);
  db.setUserBucket(req.user.id, 'personalization', fresh);
  await db.flush().catch(() => {});
  db.trackEvent('personalization.reset', { userId: req.user.id, props: { role: fresh.role } });
  const orgSettings = db.getSettings() || {};
  const moduleStates = pz.calculateModuleStates(req.user, orgSettings, fresh);
  res.json({ ok: true, personalization: fresh, modules: moduleStates });
});

app.get('/api/modules', (req, res) => {
  const d = db.getUserData(req.user.id);
  const p = d.personalization || pz.getDefaultPersonalization(req.user.role === 'admin' ? 'executive' : 'sales_leader', req.user);
  const orgSettings = db.getSettings() || {};
  const modules = pz.calculateModuleStates(req.user, orgSettings, p);
  res.json({ ok: true, modules, orgModules: orgSettings.modules || {} });
});

app.put('/api/admin/org/modules', adminOnly, async (req, res) => {
  const { modules } = req.body || {};
  if (!modules || typeof modules !== 'object') {
    return res.status(400).json({ error: 'modules object required' });
  }
  const clean = {};
  const validIds = new Set(pz.MODULES_REGISTRY.map((m) => m.id));
  for (const [k, v] of Object.entries(modules)) {
    if (validIds.has(k)) clean[k] = Boolean(v);
  }
  db.patchSettings('modules', clean);
  await db.flush().catch(() => {});
  db.audit(req.user.id, 'admin.modules.update', null, { modules: clean });
  res.json({ ok: true, orgModules: db.getSettings().modules || {} });
});

/* ================= Static frontend ================= */
// Public marketing site at the root; the dashboard SPA lives at /app.
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'landing.html')));
// Generated from connectors.js by scripts/build-pages.js. Named routes so the
// clean URLs resolve; without them the SPA catch-all below would answer both.
app.get('/platform', (req, res) => res.sendFile(path.join(__dirname, 'public', 'platform.html')));
app.get('/connectors', (req, res) => res.sendFile(path.join(__dirname, 'public', 'connectors.html')));
app.use(express.static(path.join(__dirname, 'public'), { index: false }));
app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

// Only start a long-running server when NOT on a serverless platform (Vercel).
// On Vercel the app is exported and invoked per request instead.
if (!process.env.VERCEL) {
  ensureReady().then(() => app.listen(PORT, () => console.log(`${BRAND} running at http://localhost:${PORT}`)));
}
module.exports = app;

// Flush the last write to Redis before Render stops the instance.
process.on('SIGTERM', async () => { await db.flush(); process.exit(0); });
process.on('SIGINT', async () => { await db.flush(); process.exit(0); });
