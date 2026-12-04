/**
 * Every system MNB Omni Caller works with, and HOW — one list.
 *
 * Read by scripts/build-pages.js, which renders /connectors, /platform and the
 * connectors section of the landing page from it, so the three cannot say
 * different things. Each entry names the file that does the work and a
 * `marker` — the line that acts. tests/connectors.test.js fails when either is
 * gone (matched with comments stripped).
 *
 * WHY THIS LIST EXISTS. The landing page said "Push every lead and outcome to
 * Google Sheets, Slack, WhatsApp or your own webhook" and that a real-estate
 * agent "books the site visit straight into the calendar". The Sheets, Slack
 * and webhook senders fire on one event only — onNewLead(), MNB's own
 * access-request signups — never on a client's calls; and the "calendar"
 * integration is a URL that is only ever sent a test. A client reading that
 * page would connect their Sheet and wait for call outcomes that never come.
 * What is listed here is what a client can actually use.
 *
 * Tiles show each company's own logo (LOGOS, files in public/logos). Pure data.
 */

const KIND_LABEL = {
  numbers: "Gives your agent a number",
  channels: "Puts your agent where customers are",
  knowledge: "Teaches your agent",
  followup: "Follows up after the call",
  developers: "Works with your software",
};

const KIND_ORDER = ["numbers", "channels", "knowledge", "followup", "developers"];

const CONNECTORS = [
  // ── numbers ──
  { id: "india_number", name: "An Indian calling number", kind: "numbers", screen: "Phone Numbers",
    what: "Ask for a number from the dashboard and MNB provisions it and attaches it to your agent, usually within one business day.",
    consumer: "server.js", marker: "app.post('/api/numbers/request'" },
  { id: "twilio", name: "Twilio", kind: "numbers", screen: "Phone Numbers → Import",
    what: "Already on Twilio? Import the number your customers know and your agent answers and calls from it.",
    consumer: "server.js", marker: "doImport(req, res, '/phone_number/import/twilio'" },
  { id: "exotel", name: "Exotel", kind: "numbers", screen: "Phone Numbers → Import",
    what: "Bring an Exotel number across with your Exotel API key, token and app id.",
    consumer: "server.js", marker: "doImport(req, res, '/phone_number/import/exotel'" },
  { id: "sip", name: "Your own SIP trunk", kind: "numbers", screen: "Phone Numbers → Import",
    what: "Connect any SIP trunk — host, port, credentials and dial prefix — and keep your existing telephony.",
    consumer: "server.js", marker: "doImport(req, res, '/phone_number/import/sip'" },

  // ── channels ──
  { id: "widget", name: "Voice widget for your website", kind: "channels", screen: "Voice Widget",
    what: "Paste one script tag and a “Talk to us” button opens a live voice call with your agent, on any site.",
    consumer: "server.js", marker: "app.get('/omni-widget.js'" },

  // ── knowledge ──
  { id: "kb_pdf", name: "PDF documents", kind: "knowledge", screen: "Knowledge Base",
    what: "Upload price lists, brochures and policies as PDFs and tell the agent when to use each one.",
    consumer: "server.js", marker: "app.post('/api/knowledge/upload'" },
  { id: "kb_web", name: "Web pages", kind: "knowledge", screen: "Knowledge Base",
    what: "Point the agent at a page on your site and its text becomes something the agent can answer from.",
    consumer: "server.js", marker: "app.post('/api/knowledge/upload-url'" },

  // ── follow-up ──
  { id: "whatsapp_summary", name: "WhatsApp call summary", kind: "followup", screen: "Call Logs",
    what: "Send the caller the AI summary of their call and the next step on WhatsApp in one click — only ever to the number that was on the call.",
    needsSetup: "Available once WhatsApp is connected for your account",
    consumer: "server.js", marker: "app.post('/api/calls/:id/whatsapp-summary'" },
  { id: "recordings", name: "Call recordings", kind: "followup", screen: "Call Logs",
    what: "Play back any call beside its transcript, summary and sentiment.",
    consumer: "server.js", marker: "app.get('/api/recording/:id'" },
  { id: "csv_export", name: "CSV export", kind: "followup", screen: "Call Logs · Contacts",
    what: "Calls, contacts and follow-ups out to CSV for your own reporting or CRM at any time.",
    consumer: "public/app.js", marker: "dl('mnb-calls-' + stamp() + '.csv'" },

  // ── developers ──
  { id: "rest_api", name: "REST API & OpenAPI", kind: "developers", screen: "Developer API",
    what: "Place calls, read call logs and manage contacts from your own software with scoped, rotatable keys, described in an OpenAPI document.",
    consumer: "server.js", marker: "app.get('/api/v1-openapi.json'" },
];

const FEATURED_IDS = ["india_number", "twilio", "exotel", "sip", "widget", "kb_pdf", "whatsapp_summary", "rest_api"];

function featured() {
  const by = new Map(CONNECTORS.map((c) => [c.id, c]));
  return FEATURED_IDS.map((id) => by.get(id)).filter(Boolean);
}

/**
 * Each tile's mark: the company's own logo, or a plain icon for a capability
 * that is not a company (email, CSV, a QR code). Files live in public/logos,
 * sources in public/logos/SOURCES.md; the connectors test fails when a
 * connector has no logo or its file is missing.
 */
const LOGOS = {
  "csv_export": "/logos/csv_export.svg",
  "exotel": "/logos/exotel.png",
  "india_number": "/logos/india_number.svg",
  "kb_pdf": "/logos/kb_pdf.svg",
  "kb_web": "/logos/kb_web.svg",
  "recordings": "/logos/recordings.svg",
  "rest_api": "/logos/rest_api.svg",
  "sip": "/logos/sip.svg",
  "twilio": "/logos/twilio.svg",
  "whatsapp_summary": "/logos/whatsapp_summary.svg",
  "widget": "/logos/widget.svg",
};

function tileHue(name) {
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) % 360;
  return h;
}

function monogram(name) {
  const words = name.replace(/[^A-Za-z0-9 ]/g, " ").split(/\s+/).filter(Boolean);
  if (!words.length) return "?";
  return (words.length === 1 ? words[0].slice(0, 2) : words[0][0] + words[1][0]).toUpperCase();
}

module.exports = { KIND_LABEL, KIND_ORDER, CONNECTORS, FEATURED_IDS, LOGOS, featured, tileHue, monogram };
