import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { Adb } from './adb.js';
import { Session, screenInfo, stamp } from './session.js';
import { lineProcess } from './logcatParser.js';
import { readSpec, groupByEvent, isGlobalGroup, isNotApplicable, sheetSaysNA, isUserPropsGroup, USER_PROP_HINT } from './specReader.js';
import { evaluate, checkOccurrence, globalParamsOf, markedIssues, normalizeOverride, eventNoteOnFirstParam, AUTO_EVENTS, TESTER_CONSIDERATION, EVENT_STATUSES } from './validator.js';
import { writeReport, DEFAULT_STYLE } from './reportWriter.js';
import { neededPng, sideBySidePng } from './neededImage.js';
import { firebaseErrorsOf, rejectionOf, isErrorEvent, errorText } from './firebaseErrors.js';
import { startProxy, lanAddresses, networkProfiles, isMeasurementHost, CERT_HOST } from './iosProxy.js';
import { decodeUpload } from './measurementProto.js';
import { normalizePush } from './dataLayer.js';
import { startBrowser as defaultStartBrowser, findChrome } from './webBrowser.js';
import { createGoogleDrive, GoogleError } from './googleDrive.js';
const loadSharp = async () => (await import('sharp')).default;

/** The site address the tester typed, as a full http(s) URL. Throws when it isn't one. */
export function cleanUrl(input) {
  let s = String(input ?? '').trim();
  if (!s) throw new Error('Enter the website address (for example https://www.company.com).');
  if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) s = `https://${s}`;
  let u;
  try { u = new URL(s); } catch { throw new Error(`"${input}" is not a website address.`); }
  if (!/^https?:$/.test(u.protocol) || !u.hostname) throw new Error(`"${input}" is not a website address (http or https).`);
  return u.href;
}

/** An Android package name (com.company.app). Checked before it reaches `adb shell`, which runs it in the phone's shell. */
export const isPackageName = (s) => typeof s === 'string' && s.length <= 255 && /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/.test(s);

/** adb pair / connect address: an IPv4 address or host name, and a port. */
export function cleanAdbHost(input) {
  const s = String(input ?? '').trim();
  const m = /^([A-Za-z0-9.-]+):(\d{1,5})$/.exec(s);
  if (!m || !(+m[2] >= 1 && +m[2] <= 65535)) throw new Error(`"${s}" is not an address and port (for example 192.168.1.20:37000).`);
  if (/^\d+(\.\d+){3}$/.test(m[1]) && m[1].split('.').some((n) => +n > 255)) throw new Error(`"${m[1]}" is not an IP address.`);
  return s;
}

/** The uploaded sheet's name, as a plain file name (no folders), so the report is always written inside the session. */
export function cleanFileName(raw, fallback = 'spec.xlsx') {
  let s = String(raw ?? '');
  try { s = decodeURIComponent(s); } catch { /* keep as sent */ }
  s = path.basename(s.replace(/\\/g, '/')).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '').trim();
  return (s && !/^\.+$/.test(s) ? s : fallback).slice(0, 200);
}

/** Largest request bodies accepted: a QA sheet or a screenshot, and anything else (JSON). */
const MAX_UPLOAD = 25 * 1024 * 1024;
const MAX_JSON = 1024 * 1024;
const UPLOAD_PATHS = new Set(['/api/spec', '/api/shot-upload', '/api/ext/shot']);
/** A request the screen should explain (bad input): answered 400 with its message. */
class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
/** PNG or JPEG, by the file's first bytes. */
const isPngOrJpeg = (buf) => buf.length > 3 && ((buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) || (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff));
/** This tool's own page (or a tool such as curl with no Origin): anything else is another website in the browser. */
const LOCAL_HOST = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i;
const sameOrigin = (req) => {
  const o = req.headers.origin;
  if (!o || o === 'null') return req.headers['sec-fetch-site'] !== 'cross-site';
  try { return LOCAL_HOST.test(new URL(o).host) && new URL(o).host === req.headers.host; } catch { return false; }
};

/** Extra Firebase upload hosts (server-side GTM, e.g. sgtm.client.com), cleaned from the screen's text. */
export function cleanHosts(input) {
  const list = Array.isArray(input) ? input : String(input ?? '').split(/[\s,;]+/);
  const out = [];
  for (const raw of list) {
    let h = String(raw).trim().toLowerCase();
    if (!h) continue;
    h = h.replace(/^https?:\/\//, '').replace(/[/:].*$/, '');
    if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(h)) throw new Error(`"${raw}" is not a host name (for example sgtm.company.com).`);
    if (!isMeasurementHost(h) && !out.includes(h)) out.push(h);
  }
  return out;
}

const WEB_DIR = fileURLToPath(new URL('../web/', import.meta.url));
/** Sample of the Data Layer QA sheet format, offered on the upload step for reference. */
const SAMPLE_FILE = fileURLToPath(new URL('../Data Layer QA Sample/Datalayer QA Sample.xlsx', import.meta.url));
const STATIC = { '/': 'index.html', '/ext-probe.html': 'ext-probe.html', '/app.js': 'app.js', '/style.css': 'style.css', '/favicon.png': 'favicon.png', '/favicon-32.png': 'favicon-32.png', '/daam.png': 'daam.png' };
/** Welcome-screen illustrations, served straight from illustrations/ (dark and light theme). */
const ILLUS_DIR = fileURLToPath(new URL('../illustrations/', import.meta.url));
/** The Chrome extension (Website: "My Chrome (extension)"), loaded unpacked from here by the tester. */
const EXTENSION_DIR = fileURLToPath(new URL('../extension/', import.meta.url));
/** "Send to Google Sheets": the Desktop-app client made in Google Cloud, kept in the tool's folder (not in git). */
// DLQA_GOOGLE_CLIENT: set by the Windows app (a file next to the .exe, else the one built into it).
const GOOGLE_CLIENT_FILE = process.env.DLQA_GOOGLE_CLIENT || fileURLToPath(new URL('../google-oauth-client.json', import.meta.url));
/** The Google Sheet a session was sent to, kept in that session's folder: { id, url, name, sentAt }. */
const GOOGLE_SHEET_FILE = 'google-sheet.json';
/** Website capture: the panel (a Chrome the tool runs, streamed here) or the tester's own Chrome (the extension). */
const WEB_MODES = new Set(['embedded', 'extension']);
const ILLUSTRATIONS = { '/illustration-dark.svg': 'datalayer-qa-illustration.svg', '/illustration-light.svg': 'datalayer-qa-illustration-light.svg' };
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml' };
/** Colour from the settings screen ("#rrggbb", "rrggbb" or ARGB) as ARGB, or null if it isn't one. */
function argb(v) {
  const hex = String(v ?? '').trim().replace(/^#/, '');
  if (/^[0-9a-f]{6}$/i.test(hex)) return `FF${hex.toUpperCase()}`;
  if (/^[0-9a-f]{8}$/i.test(hex)) return hex.toUpperCase();
  return null;
}

/** Report settings as sent by the screen, checked and filled from the defaults. Throws on bad values. */
export function cleanReportSettings(input = {}) {
  const fontName = String(input.fontName ?? '').trim();
  if (fontName.length > 64 || /[<>"]/.test(fontName)) throw new Error('Font family must be a plain font name (64 characters at most).');
  let fontSize = null;
  if (input.fontSize !== null && input.fontSize !== undefined && input.fontSize !== '') {
    fontSize = Number(input.fontSize);
    if (!Number.isFinite(fontSize) || fontSize < 6 || fontSize > 36) throw new Error('Font size must be between 6 and 36.');
  }
  const colors = {};
  for (const [status, def] of Object.entries(DEFAULT_STYLE.colors)) {
    const c = input.colors?.[status];
    if (c === undefined) { colors[status] = def ? { ...def } : null; continue; }
    if (c === null) { colors[status] = null; continue; }
    const fill = argb(c.fill);
    const font = argb(c.font);
    if (!fill || !font) throw new Error(`Pick a cell and text colour for ${status}.`);
    colors[status] = { fill, font };
  }
  return { fontName, fontSize, colors };
}

/** iPhone proxy counters shown on the screen (reset for each session). */
// uploads / lastUploadAt: uploads read for the app being tested. apps: every app seen uploading [{ id, uploads, lastAt }].
const freshIos = () => ({ uploads: 0, lastUploadAt: null, tlsErrorAt: null, tlsHost: null, apps: [], unread: 0, sites: [],
  // iOS setup checklist: the iPhone seen on the proxy, the certificate served and accepted.
  phoneIp: null, phoneSeenAt: null, localSeenAt: null, certPageAt: null, certDownloadAt: null, tlsOkAt: null, tlsOkHost: null,
  // Every iPhone (or other device) seen on the proxy, and the one captured: deviceIp. The rest pass through, unread.
  devices: [], deviceIp: null });
/** Website browser status shown on the screen (reset for each session). */
const freshWeb = () => ({ pushes: 0, events: 0, lastPushAt: null, lastEvent: null, url: null, title: null, canGoBack: false, canGoForward: false, version: null, error: null, layer: null, select: null });
/** Android setup status shown on the setup checklist (reset for each session). */
const freshAndroid = () => ({ debugMode: false, startedAt: null });

/** Columns the screen lists on the sheet check: key in spec.cols → header name. Required ones are enforced by readSpec. */
const SHEET_COLUMNS = [
  ['event', 'Event Name', true], ['param', 'Parameter Name', true], ['status', 'QA Status', true], ['notes', 'Auditors Notes', true],
  ['type', 'Parameter Type', false], ['level', 'Parameter Level', false], ['description', 'Description', false],
  ['value', 'Parameter Value', false], ['trigger', 'Event Trigger', false], ['received', 'Received Value', false], ['steps', 'Screenshot', false],
];
const nameKey = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
/** Edit distance, capped: enough to say "did you mean". */
function editDistance(a, b, cap = 3) {
  if (Math.abs(a.length - b.length) > cap) return cap + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}
/** The sheet event a captured name was probably meant to be (case, separators or a typo away), or null. */
export function closestEvent(name, sheetEvents) {
  const k = nameKey(name);
  let best = null, bestD = 3;
  for (const ev of sheetEvents) {
    const d = nameKey(ev) === k ? 0 : editDistance(k, nameKey(ev), 2);
    if (d < bestD || (d === 0 && best == null)) { best = ev; bestD = d; }
  }
  return bestD <= 2 ? best : null;
}

/**
 * What the screen tells the tester about an uploaded sheet before testing: columns found, counts, things to fix,
 * and how it lines up with what was already captured during setup.
 */
export function sheetCheck(spec, groups, session, { sheetStatus = () => null } = {}) {
  const columns = SHEET_COLUMNS.map(([key, label, required]) => ({ key, label, required, found: !!spec.cols[key] }));
  const params = spec.rows.filter((r) => r.param);
  const warnings = [];
  const badTypes = params.filter((r) => r.rawType && !r.type);
  if (badTypes.length) warnings.push({ kind: 'type', text: `${badTypes.length} parameter${badTypes.length === 1 ? ' has' : 's have'} a Parameter Type the tool doesn't know (use string, number, date, boolean or array).`, items: badTypes.slice(0, 20).map((r) => `Row ${r.row}: ${r.event} · ${r.param} ("${r.rawType}")`) });
  const noType = spec.cols.type ? params.filter((r) => !r.rawType) : [];
  if (noType.length) warnings.push({ kind: 'notype', text: `${noType.length} parameter${noType.length === 1 ? ' has' : 's have'} no Parameter Type, so only presence is checked.`, items: noType.slice(0, 20).map((r) => `Row ${r.row}: ${r.event} · ${r.param}`) });
  const events = [...groups.keys()];
  const noTrigger = events.filter((e) => !spec.triggers.get(e)?.length && !/global|user\s*propert/i.test(e));
  if (spec.cols.trigger && noTrigger.length) warnings.push({ kind: 'trigger', text: `${noTrigger.length} event${noTrigger.length === 1 ? ' has' : 's have'} no Event Trigger steps for the tester to follow.`, items: noTrigger.slice(0, 20) });
  const seenRows = new Map();
  const dups = [];
  for (const r of params) {
    const k = `${r.event}|${r.param}|${r.level}`;
    if (seenRows.has(k)) dups.push(`Rows ${seenRows.get(k)} and ${r.row}: ${r.event} · ${r.param}`); else seenRows.set(k, r.row);
  }
  if (dups.length) warnings.push({ kind: 'dup', text: `${dups.length} parameter${dups.length === 1 ? ' is' : 's are'} listed twice for the same event.`, items: dups.slice(0, 20) });
  const withResult = [...groups.values()].filter((g) => sheetStatus(g)).map((g) => g.event);
  if (withResult.length) warnings.push({ kind: 'result', level: 'info', text: `${withResult.length} event${withResult.length === 1 ? ' already has' : 's already have'} a result in the sheet and start as Done (Reopen one to test it again).`, items: withResult.slice(0, 20) });

  const capturedSet = new Set(session.events.map((e) => e.name));
  const captured = [...capturedSet];
  const seen = events.filter((e) => capturedSet.has(e));
  const notInSheet = captured.filter((n) => !groups.has(n)).map((n) => ({ name: n, suggest: closestEvent(n, events) }));
  return {
    columns,
    counts: { events: groups.size, params: params.length, itemParams: params.filter((r) => r.level === 'item').length, optional: params.filter((r) => r.optional).length },
    warnings,
    captured: { total: session.events.length, seen, notInSheet },
  };
}

/** Site names that look like analytics / server-side GTM (worth reading when no Firebase upload arrives). */
export const looksLikeAnalytics = (host) => /(^|[.-])(sgtm|ss|gtm|tag|tags|tagging|measure|measurement|metrics|analytics|collect|stape|track|tracking|data)([.-]|$)|app-measurement|google-analytics|firebase/i.test(host);

// Session folder names: stamp(), with "-2", "-3"… when two sessions start in the same second.
const SESSION_ID = /^\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}(-\d+)?$/;
// Event states other than open: signed off here, result kept from the uploaded sheet, Not Applicable, Not Tested.
const CLOSED_STATES = new Set(['done', 'sheet', 'na', 'nt']);
const NOT_APPLICABLE = 'Not Applicable';
const NOT_TESTED = 'Not Tested';
// Event statuses that close the event at once: every row of it goes into the report with that status.
const WHOLE_EVENT = { [NOT_APPLICABLE]: 'na', [NOT_TESTED]: 'nt' };
const WHOLE_EVENT_STATUS = { na: NOT_APPLICABLE, nt: NOT_TESTED };

/** Files of a folder and its subfolders (dotfiles skipped), as [path relative to dir, full path]. */
function filesIn(dir, rel = '') {
  return fs.readdirSync(dir, { withFileTypes: true }).filter((d) => !d.name.startsWith('.')).flatMap((d) => {
    const full = path.join(dir, d.name);
    const r = rel ? `${rel}/${d.name}` : d.name;
    return d.isDirectory() ? filesIn(full, r) : [[r, full]];
  });
}
/** The extension folder zipped as one folder for Load unpacked. Re-zipped only when a file in it changes. */
let extZip = null; // { key, buf }
async function extensionZip() {
  const files = filesIn(EXTENSION_DIR);
  const key = files.map(([r, full]) => { const s = fs.statSync(full); return `${r}:${s.size}:${s.mtimeMs}`; }).join('|');
  if (extZip?.key === key) return extZip.buf;
  const { default: JSZip } = await import('jszip');
  const zip = new JSZip();
  const folder = zip.folder('datalayer-qa-extension');
  for (const [r, full] of files) folder.file(r, fs.readFileSync(full));
  extZip = { key, buf: await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }) };
  return extZip.buf;
}

/**
 * How a fire's manual screenshot goes in the report: { mode: 'code' | 'screen', items: [open item indices] }.
 * 'code' = the screenshot with "Needed by the sheet" beside it (the default); 'screen' = the screenshot alone.
 * Indices outside the fire's items are dropped. null if `raw` is not a layout.
 */
function normalizeLayout(raw, occ) {
  if (!raw || typeof raw !== 'object' || !['code', 'screen'].includes(raw.mode)) return null;
  const count = Array.isArray(occ?.params?.items) ? occ.params.items.length : 0;
  const items = Array.isArray(raw.items) ? raw.items : [0];
  return { mode: raw.mode, items: [...new Set(items.map(Number))].filter((i) => Number.isInteger(i) && i >= 0 && i < Math.max(count, 1)).sort((a, b) => a - b) };
}
/** A fire's layout; without one, today's picture: screen + code with the first item open. */
const shotLayout = (occ) => occ?.shot?.layout ?? { mode: 'code', items: [0] };
/** The tester's mark on one row of one fire (or an older session's shared mark for the row), normalized. */
const markOf = (s, occId) => (row) => normalizeOverride(s.fireOverrides[occId]?.[row] ?? s.overrides[row]);

/** Total size of a folder and its subfolders, in bytes (async: a session's Chrome profile can hold thousands of files). */
async function folderSize(dir) {
  const entries = await fs.promises.readdir(dir, { withFileTypes: true });
  const sizes = await Promise.all(entries.map(async (e) => {
    const p = path.join(dir, e.name);
    try { return e.isDirectory() ? await folderSize(p) : (await fs.promises.stat(p)).size; } catch { return 0; } // e.g. a file Chrome just removed
  }));
  return sizes.reduce((a, b) => a + b, 0);
}

/**
 * Local QA server for testers. One QA session at a time.
 * State lives in memory and is mirrored to sessions/<ts>/ (spec, session.json, ui-state.json, logcat.txt).
 */
// DLQA_SESSIONS: set by the Windows app (DataLayer-QA.exe) to the sessions folder beside it.
export const SESSIONS_ROOT = process.env.DLQA_SESSIONS || 'sessions';
export function createQaServer({ adbPath, sessionsRoot = SESSIONS_ROOT, resumeDir = null, proxyPort = 8888, addrCheckMs = 3000, netCheckMs = 10000, getNetworkProfiles = networkProfiles, certDir, proxyUpstream, chromePath, startBrowser = defaultStartBrowser,
  createAdb = (opts) => new Adb(opts), locateChrome = findChrome, googleClientFile = GOOGLE_CLIENT_FILE, google = null } = {}) {
  // Google sign-in is kept next to report-settings.json (sessions/ is not in git).
  google ??= createGoogleDrive({ clientFile: googleClientFile, tokenFile: path.join(path.resolve(sessionsRoot), 'google-token.json') });
  const st = {
    dir: null, specName: null, spec: null, groups: null,
    // stage (Android flow): null (no platform chosen / older flow) | 'setup' | 'sheet' | 'testing'
    stage: null, android: freshAndroid(), sheetCheck: null,
    // sheetRejected: the last sheet uploaded could not be read ({ name, error }). The sheet before it stays loaded,
    // but the sheet step shows the rejected file and Start testing waits for a valid sheet (or "Keep using").
    sheetRejected: null,
    session: new Session(), adb: createAdb({ adbPath }),
    proc: null, logStream: null, capturing: false,
    // platform: how events come in. android = adb logcat; ios = the Wi-Fi proxy reading Firebase uploads;
    // web = a Chrome the tool drives, reading window.dataLayer pushes.
    platform: 'android', iosHosts: [], proxy: null, proxyClosing: null, ios: freshIos(),
    browser: null, browserClosing: null, web: freshWeb(), webUrl: '', webMode: 'embedded',
    device: null, serial: '', pkg: '', appVersion: '',
    // eventState: event -> 'done' (signed off here) | 'sheet' (result kept from the uploaded sheet)
    // | 'na' (Not Applicable) | 'nt' (Not Tested); unset = open. eventMarks: event -> the tester's call on the event as a whole.
    eventState: {}, eventMarks: {}, eventShots: {}, overrides: {}, fireOverrides: {}, chosen: {}, selected: null, message: null, sheetApplied: false,
  };
  const clients = new Set();
  const isDone = (name, s = st) => s.eventState[name] === 'done';
  /** Done, from sheet, Not Applicable or Not Tested: tables and marks can't change until the event is reopened. */
  const isLocked = (name, s = st) => CLOSED_STATES.has(s.eventState[name]);

  // ---------- persistence ----------
  // Report settings (font, QA Status colours): one set for every session and report.
  const reportSettingsPath = () => path.join(path.resolve(sessionsRoot), 'report-settings.json');
  // Kept in memory once read: the screen colours the Event status dropdown with them on every update.
  let reportSettings = null;
  function loadReportSettings() {
    if (!reportSettings) {
      try { reportSettings = cleanReportSettings(JSON.parse(fs.readFileSync(reportSettingsPath(), 'utf8'))); } catch { reportSettings = cleanReportSettings(); }
    }
    return reportSettings;
  }
  function saveReportSettings(input) {
    const settings = cleanReportSettings(input);
    fs.mkdirSync(path.resolve(sessionsRoot), { recursive: true });
    fs.writeFileSync(reportSettingsPath(), JSON.stringify(settings, null, 2));
    reportSettings = settings;
    return settings;
  }
  /** The Google Sheet a session folder was sent to, or null. */
  // Read once per session folder (it is asked on every screen update); writeSheetOf keeps it current.
  const sheetCache = new Map();
  function sheetOf(dir) {
    if (!dir) return null;
    if (!sheetCache.has(dir)) {
      let v = null;
      try { v = JSON.parse(fs.readFileSync(path.join(dir, GOOGLE_SHEET_FILE), 'utf8')); } catch { /* not sent yet */ }
      sheetCache.set(dir, v);
    }
    return sheetCache.get(dir);
  }
  function writeSheetOf(dir, sheet) {
    fs.writeFileSync(path.join(dir, GOOGLE_SHEET_FILE), JSON.stringify(sheet, null, 2));
    sheetCache.set(dir, sheet);
  }
  const uiStatePath = () => path.join(st.dir, 'ui-state.json');
  // Saved on every click: the file is only rewritten when its content changed.
  let lastUi = null;
  const writeIfChanged = (file, text) => {
    if (lastUi?.file === file && lastUi.text === text && fs.existsSync(file)) return;
    fs.writeFileSync(file, text);
    lastUi = { file, text };
  };
  function save() {
    if (!st.dir || !fs.existsSync(st.dir)) return; // no session, or its folder was deleted (abandoned setup)
    st.session.save(path.join(st.dir, 'session.json'));
    writeIfChanged(uiStatePath(), JSON.stringify({
      specName: st.specName, platform: st.platform, stage: st.stage, iosHosts: st.iosHosts, webUrl: st.webUrl, webMode: st.webMode, serial: st.serial, pkg: st.pkg, appVersion: st.appVersion, device: st.device, sheetApplied: st.sheetApplied, eventState: st.eventState, eventMarks: st.eventMarks, eventShots: st.eventShots, overrides: st.overrides, fireOverrides: st.fireOverrides, chosen: st.chosen, selected: st.selected, sheetRejected: st.sheetRejected,
      eventCount: st.groups?.size ?? null, // for the Sessions list ("3/28 done")
    }, null, 2));
  }

  /** Clears the tool back to "no sheet loaded" (the session folder on disk is left as it is). */
  function resetState() {
    Object.assign(st, {
      dir: null, specName: null, spec: null, groups: null, session: new Session(), ios: freshIos(), web: freshWeb(),
      stage: null, android: freshAndroid(), sheetCheck: null, sheetRejected: null, sheetReview: false,
      device: null, serial: '', pkg: '', appVersion: '', webUrl: '',
      // Every platform's setup starts from its defaults (a reopened session restores its own from ui-state.json).
      iosHosts: [], webMode: 'embedded',
      eventState: {}, eventMarks: {}, eventShots: {}, overrides: {}, fireOverrides: {}, chosen: {}, selected: null, sheetApplied: false,
    });
  }

  // ---------- saved sessions ----------
  /** Folder of a saved session from its id, or an error for anything that isn't one (no path tricks). */
  function sessionDir(id) {
    const name = String(id ?? '');
    const root = path.resolve(sessionsRoot);
    const dir = path.join(root, name);
    if (!SESSION_ID.test(name) || path.dirname(dir) !== root || !fs.existsSync(path.join(dir, 'ui-state.json'))) {
      throw new Error('That session was not found. It may have been deleted.');
    }
    return dir;
  }

  /** Sessions the screen can open (folders with a sheet and saved state), newest first. */
  async function listSessions() {
    const root = path.resolve(sessionsRoot);
    if (!fs.existsSync(root)) return [];
    const read = (f) => fs.promises.readFile(f, 'utf8');
    const rows = await Promise.all((await fs.promises.readdir(root)).map(async (name) => {
      const dir = path.join(root, name);
      try {
        if (!SESSION_ID.test(name) || !fs.existsSync(path.join(dir, 'spec.xlsx')) || !fs.existsSync(path.join(dir, 'ui-state.json'))) return null;
        const ui = JSON.parse(await read(path.join(dir, 'ui-state.json')));
        let started = null;
        let events = 0;
        try {
          const sess = JSON.parse(await read(path.join(dir, 'session.json')));
          started = sess.startedAt ?? null;
          events = sess.events?.length ?? 0;
        } catch { /* no events saved yet */ }
        if (!started) { // folder names are UTC: 2026-11-16-12-58-42
          const [y, mo, d, h, mi, s] = name.split('-');
          started = `${y}-${mo}-${d}T${h}:${mi}:${s}Z`;
        }
        return {
          id: name, startedAt: started, specName: ui.specName ?? null, pkg: ui.pkg ?? '', platform: ui.platform ?? 'android',
          done: Object.values(ui.eventState ?? {}).filter((x) => CLOSED_STATES.has(x)).length,
          total: ui.eventCount ?? null, events,
          hasReport: (await fs.promises.readdir(dir)).some((f) => /QA results\.xlsx$/i.test(f)),
          googleSheet: sheetOf(dir), // Send to Google Sheets: the Sheet this session was sent to
          sizeBytes: await sessionSize(dir),
          current: st.dir === dir,
        };
      } catch { return null; } // unreadable folder: leave it out
    }));
    return rows.filter(Boolean).sort((a, b) => b.id.localeCompare(a.id, 'en', { numeric: true }));
  }
  // A closed session's size is worked out once (its folder no longer changes); the open one every time.
  const sizeCache = new Map(); // dir -> { mtime, size }
  async function sessionSize(dir) {
    if (dir === st.dir) return folderSize(dir);
    const mtime = (await fs.promises.stat(dir)).mtimeMs;
    const hit = sizeCache.get(dir);
    if (hit?.mtime === mtime) return hit.size;
    const size = await folderSize(dir);
    sizeCache.set(dir, { mtime, size });
    return size;
  }
  let saveTimer = null;
  const saveSoon = () => { clearTimeout(saveTimer); saveTimer = setTimeout(save, 500); };

  /**
   * A saved session's state, read from its folder without opening it: the same shape as `st`
   * (used to open a session, and to build the report of one that isn't open).
   */
  async function loadSavedState(dir) {
    dir = path.resolve(dir);
    const ui = JSON.parse(fs.readFileSync(path.join(dir, 'ui-state.json'), 'utf8'));
    const s = {
      dir, specName: ui.specName, platform: ui.platform ?? 'android', iosHosts: ui.iosHosts ?? [],
      webUrl: ui.webUrl ?? '', webMode: WEB_MODES.has(ui.webMode) ? ui.webMode : 'embedded', serial: ui.serial ?? '', pkg: ui.pkg ?? '', appVersion: ui.appVersion ?? '', device: ui.device ?? null,
      eventState: ui.eventState ?? {}, eventMarks: ui.eventMarks ?? {}, eventShots: ui.eventShots ?? {}, overrides: ui.overrides ?? {}, fireOverrides: ui.fireOverrides ?? {},
      chosen: ui.chosen ?? {}, selected: ui.selected ?? null, sheetApplied: !!ui.sheetApplied, sheetRejected: ui.sheetRejected ?? null, session: new Session(),
    };
    const sessFile = path.join(dir, 'session.json');
    if (fs.existsSync(sessFile)) s.session = Session.load(sessFile);
    s.spec = await readSpec(path.join(dir, 'spec.xlsx'));
    s.groups = groupByEvent(s.spec.rows);
    // Older sessions: "testing"/"skipped" states no longer exist, and the
    // tester's call on the event used to be stored as a mark on the sheet's event row.
    for (const [name, v] of Object.entries(s.eventState)) if (!CLOSED_STATES.has(v)) delete s.eventState[name];
    for (const g of s.groups.values()) {
      const legacy = g.eventRows.map((r) => s.overrides[r.row]).find(Boolean);
      if (legacy && !s.eventMarks[g.event]) s.eventMarks[g.event] = normalizeOverride(legacy);
      for (const r of g.eventRows) delete s.overrides[r.row];
    }
    // Sessions saved before sheet results loaded as Done: apply it once, to events not worked on yet.
    if (!s.sheetApplied) applySheetStates(s);
    return s;
  }

  /** Events the uploaded sheet already has a result for start as Done ("from sheet"); Reopen to test them again. */
  function applySheetStates(s) {
    let n = 0;
    for (const g of s.groups.values()) {
      if (s.eventState[g.event] || s.chosen[g.event] != null || s.eventMarks[g.event] || !sheetStatus(g)) continue;
      s.eventState[g.event] = 'sheet';
      n++;
    }
    s.sheetApplied = true;
    return n;
  }

  async function resume(dir) {
    Object.assign(st, await loadSavedState(dir));
    // Sessions open on the setup step: connect the phone or open the site, then Continue goes straight to testing.
    st.stage = 'setup';
  }

  /** A session folder that never got a sheet or an event (setup abandoned) is removed instead of left behind. */
  function dropEmptySession() {
    if (!st.dir || st.spec || st.session.events.length) return;
    // Website: Chrome's profile and a log of pushes that were not events (gtm.js…) don't make a session worth keeping.
    // iOS: the proxy's connection log and uploads that could not be read are diagnostics, not a session either.
    const unreadOnly = (d) => fs.readdirSync(d).every((x) => x.startsWith('unread-'));
    const left = fs.existsSync(st.dir) ? fs.readdirSync(st.dir).filter((f) => !/^(ui-state|session)\.json$|^logcat\.txt$|^datalayer\.jsonl$|^browser-profile$|^proxy\.log$/.test(f)
      && !(f === 'uploads' && unreadOnly(path.join(st.dir, f)))) : [];
    const log = path.join(st.dir, 'logcat.txt');
    if (left.length || (fs.existsSync(log) && fs.statSync(log).size > 0)) return;
    const dir = st.dir;
    // Chrome may still be closing and holding its profile: remove what can be removed now, and the rest once it has closed.
    const rm = () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* still in use */ } };
    rm();
    if (fs.existsSync(dir)) Promise.resolve(st.browserClosing).then(rm, rm);
  }

  // ---------- evaluation ----------
  /**
   * Options for evaluate(). The screen shows every event's current state (open events evaluated as they fire);
   * the report (forReport) writes only events the tester marked Done, leaving the rest blank.
   */
  function evalOpts(s, forReport = false) {
    const overrides = new Map(Object.entries(s.overrides).map(([k, v]) => [Number(k), v]));
    // The tester's call on the event goes onto the sheet's event-level row(s), where the report writes it.
    for (const [name, mark] of Object.entries(s.eventMarks)) {
      for (const r of s.groups.get(name)?.eventRows ?? []) overrides.set(r.row, mark);
    }
    return {
      // The report re-reads the sheet (its own rows), so only the screen reuses the grouping held in memory.
      groups: forReport ? undefined : s.groups,
      triggers: s.spec.triggers,
      overrides,
      fireOverrides: s.fireOverrides,
      chosen: new Map(Object.entries(s.chosen).map(([k, v]) => [k, Number(v)])),
      eventMarks: new Map(Object.entries(s.eventMarks)),
      // Done without a chosen table = signed off as never fired: fires captured after that don't change it.
      notFired: new Set(Object.keys(s.eventState).filter((n) => isDone(n, s) && s.chosen[n] == null)),
      eventMode: (e) => {
        if (isDone(e, s)) return 'require';
        return forReport ? 'skip' : 'optional';
      },
    };
  }

  function snapshot() {
    const base = {
      specName: st.specName, dir: st.dir, capturing: st.capturing, device: st.device, serial: st.serial,
      pkg: st.pkg, appVersion: st.appVersion, selected: st.selected, message: st.message,
      platform: st.platform,
      stage: st.stage,
      android: (() => {
        const last = st.platform === 'android' ? st.session.events.at(-1) : null;
        return { ...st.android, eventsSeen: st.platform === 'android' ? st.session.events.length : 0, lastEvent: last ? { name: last.name, time: last.time } : null };
      })(),
      // Sheet step: what the uploaded sheet looks like and how it lines up with what was captured so far.
      sheetCheck: st.spec && st.stage === 'sheet' ? sheetCheck(st.spec, st.groups, st.session, { sheetStatus }) : null,
      sheetRejected: st.sheetRejected,
      sheetReview: !!st.sheetReview, // after Change app: Continue goes to the QA sheet step first
      statusColors: loadReportSettings().colors, // Report settings: colours of the Event status dropdown
      // Send to Google Sheets: set up here, who is signed in, and the Sheet this session was sent to.
      google: { ...google.status(), sheet: sheetOf(st.dir) },
      ios: {
        ...st.ios, port: st.proxy?.port ?? proxyPort, running: !!st.proxy, hosts: st.iosHosts, certHost: CERT_HOST,
        // "reading" follows the current list, not what it was when the site was first opened.
        sites: st.ios.sites.map((s) => ({ ...s, read: isMeasurementHost(s.host) || st.iosHosts.includes(s.host) })),
        addresses: lanAddresses().map((a) => a.address),
      },
      web: {
        ...st.web, running: extensionLive() || (!!st.browser && !st.browser.closed), startUrl: st.webUrl, mode: st.webMode,
      },
      totalCaptured: st.session.events.length,
      userProps: st.session.userProps,
      sessionsDir: path.resolve(sessionsRoot), // where Sessions are kept, shown in the Sessions panel
    };
    if (!st.spec) return { ...base, events: [], feed: [] };
    const ev = evaluate(st.spec.rows, st.session, evalOpts(st));
    const ctx = { session: st.session, globalParams: globalParamsOf(st.groups) };
    // Type hints ("event|level|param" -> type), grouped by event name in one pass when first needed.
    let typesByEvent = null;
    const typesFor = (name) => {
      if (name.includes('|')) { // rare: a name that itself has "|" can't be split off the key, so match the prefix
        const prefix = `${name}|`;
        return Object.fromEntries([...st.session.hints].filter(([k]) => k.startsWith(prefix)).map(([k, v]) => [k.slice(prefix.length), v]));
      }
      if (!typesByEvent) {
        typesByEvent = new Map();
        for (const [k, v] of st.session.hints) {
          const cut = k.indexOf('|');
          if (cut < 0) continue;
          const ev = k.slice(0, cut);
          if (!typesByEvent.has(ev)) typesByEvent.set(ev, {});
          typesByEvent.get(ev)[k.slice(cut + 1)] = v;
        }
      }
      return typesByEvent.get(name) ?? {};
    };
    const events = [...st.groups.values()].map((g) => { const na = st.eventState[g.event] === 'na'; const whole = WHOLE_EVENT_STATUS[st.eventState[g.event]]; return {
      name: g.event,
      userPropFallback: isGlobalGroup(g.event), // global parameters may also be set as user properties (setUserId)
      userProps: isUserPropsGroup(g.event), // the sheet's "User Properties": each fire = the properties sent with one event
      trigger: st.spec.triggers.get(g.event) ?? [],
      state: st.eventState[g.event] ?? 'open', // open | done | sheet | na | nt
      fired: ev.fired.get(g.event) ?? 0,
      status: whole ?? ev.eventStatus.get(g.event) ?? null,
      chosen: st.chosen[g.event] ?? null,
      eventMark: normalizeOverride(st.eventMarks[g.event]),
      // The tester's screenshot for the event itself (when it never fired).
      eventShot: st.eventShots[g.event] ? { url: `/api/event-shot?name=${encodeURIComponent(g.event)}&v=${encodeURIComponent(st.eventShots[g.event].at)}`, kind: 'manual', at: st.eventShots[g.event].at } : null,
      sheetStatus: sheetStatus(g),
      // Firebase errors for the event as a whole: rejected-event "error" events + errors not tied to a sheet row.
      firebaseErrors: (ev.eventErrors.get(g.event) ?? []).map(({ occ, ...e }) => e),
      // One table per fire of the event (newest first) for the tester to compare and choose from.
      occurrences: st.session.occurrencesFor(g.event).slice(-20).reverse().map((o, i, arr) => {
        const res = checkOccurrence(o, g, { ...ctx, global: isGlobalGroup(g.event) });
        // Item issues as the tester's marks leave them (the badges in Needed by the sheet, the header chip).
        const marked = markedIssues(o, res, markOf(st, o.id), shotLayout(o).items);
        const marksSig = JSON.stringify(st.fireOverrides[o.id] ?? {});
        return {
          id: o.id, n: arr.length - i, name: o.name, time: o.time, screen: screenInfo(o.sourceParams ?? o.params, o.trail, o.page), status: res.status, items: marked.items, extras: res.extras,
          source: o.userPropsOf ? o.name : null, // "User Properties": the event these properties came with
          // The tester's marks on this fire only.
          rows: res.rows.map((r) => ({ ...r, override: normalizeOverride(st.fireOverrides[o.id]?.[r.row]) })),
          firebaseErrors: res.firebaseErrors, warnings: res.warnings,
          params: o.params, parseError: o.parseError, completedFromUpload: !!o.completedFromUpload,
          // Real value types: { "event|user_id": "string", … } from Firebase's upload log; a website fire's own types win.
          types: o.types && !o.userPropsOf ? { ...typesFor(o.name), ...o.types } : typesFor(o.userPropsOf ? USER_PROP_HINT : o.name),
          shot: o.shot ? {
            url: `/api/shot/${o.id}?v=${encodeURIComponent(o.shot.at)}`, kind: o.shot.kind, at: o.shot.at,
            layout: shotLayout(o),
            // The tester's own screenshot enlarges to the report's picture (as its layout says).
            // event: the table it is shown on (User Properties tables re-use the ids of the events they came with).
            reportUrl: o.shot.kind === 'manual' ? `/api/shot/${o.id}/report?event=${encodeURIComponent(g.event)}&v=${encodeURIComponent(`${o.shot.at}|${shotLayout(o).mode}|${shotLayout(o).items.join('.')}|${marksSig}`)}` : null,
          } : null,
        };
      }),
      rows: [...g.eventRows, ...g.paramRows].map((r) => ({
        row: r.row, param: r.param, type: r.rawType, level: r.level, description: r.description, optional: !!r.optional,
        na: na || sheetSaysNA(r, (ev.counted.get(g.event) ?? 0) > 0), result: ev.results.get(r.row) ?? null, override: normalizeOverride(st.overrides[r.row]),
      })),
    }; });
    const feed = st.session.events.slice(-60).reverse().map((e) => ({
      id: e.id, time: e.time, name: e.name, origin: e.origin, screen: screenInfo(e.params, e.trail, e.page).label,
      inSpec: st.groups.has(e.name) && e.frame !== 'iframe', params: e.params, frame: e.frame ?? null,
      firebaseError: e.origin === 'web' ? null : isErrorEvent(e) ? errorText(rejectionOf(e)) : firebaseErrorsOf(e).map(errorText).join('; ') || null,
    }));
    return { ...base, events, feed, summary: ev.summary };
  }

  // Updates are sent 150 ms after the last change, but at least every 500 ms while changes keep coming
  // (a busy site pushing faster than every 150 ms would otherwise get no update until it paused).
  let pushTimer = null;
  let pushPendingSince = null;
  function broadcast() {
    clearTimeout(pushTimer);
    pushPendingSince ??= Date.now();
    const wait = Math.max(0, Math.min(150, pushPendingSince + 500 - Date.now()));
    pushTimer = setTimeout(() => {
      pushPendingSince = null;
      if (!clients.size) return; // nobody is looking: nothing to work out
      let data;
      try { data = `data: ${JSON.stringify(snapshot())}\n\n`; } catch (e) { data = `data: ${JSON.stringify({ message: { type: 'error', text: e.message } })}\n\n`; }
      for (const res of clients) res.write(data);
    }, wait);
  }
  const notify = (type, text) => { st.message = { type, text, at: Date.now() }; broadcast(); };

  // ---------- phone screenshots ----------
  /** Saves a PNG in the session's shots/ folder; returns its path relative to the session. */
  function writeShot(file, png) {
    fs.mkdirSync(path.join(st.dir, 'shots'), { recursive: true });
    const rel = `shots/${file}`;
    fs.writeFileSync(path.join(st.dir, rel), png);
    return rel;
  }
  /**
   * A fire by id. Ids are looked up in an index instead of scanning every event; the index is rebuilt
   * whenever it is out of date (events added, removed or a new session), checked on each hit.
   */
  let occIndex = new Map();
  function occById(id) {
    const events = st.session.events;
    const hit = (i) => (i !== undefined && events[i]?.id === id ? events[i] : null);
    const found = hit(occIndex.get(id));
    if (found) return found;
    occIndex = new Map();
    events.forEach((e, i) => { if (!occIndex.has(e.id)) occIndex.set(e.id, i); });
    return hit(occIndex.get(id)) ?? undefined;
  }
  /** layout (manual shots): how the report shows it, see shotLayout. A new capture keeps the fire's earlier choice unless given. */
  function storeShot(id, png, kind, layout = null) {
    const occ = occById(id);
    if (!occ || !st.dir) return;
    const rel = writeShot(`${id}.png`, png);
    // Only a mode given (Take screenshot ▾): the items chosen earlier for this fire stay.
    const keep = (layout && normalizeLayout({ ...layout, items: layout.items ?? occ.shot?.layout?.items }, occ)) || occ.shot?.layout || null;
    occ.shot = { file: rel, kind, at: new Date().toISOString(), ...(keep ? { layout: keep } : {}) };
  }
  /** The tester's screenshot for an event that never fired (the screen where it should have): used in its report row. */
  function storeEventShot(name, png) {
    if (!st.groups?.has(name)) throw new Error(`Unknown event "${name}".`);
    if (!st.dir) throw new Error('No session is open.');
    assertOpen(name); // part of the sign-off: locked once the event is Done
    const rel = writeShot(`event-${name.replace(/[^\w-]/g, '_')}.png`, png);
    st.eventShots[name] = { file: rel, kind: 'manual', at: new Date().toISOString() };
  }
  /** Event name from a header (sent URI-encoded, since headers can't carry every character). */
  const headerEvent = (req) => { try { return decodeURIComponent(req.headers['x-event'] || ''); } catch { return ''; } };

  // One capture at a time; fires that arrive while it runs share the same picture.
  let shotJob = null;
  let lastShotError = 0;
  /** The current screen: the website's visible page, or the phone's screen. */
  function captureScreen({ fullPage = false } = {}) {
    if (st.platform === 'web') {
      if (!st.browser || st.browser.closed) return Promise.reject(new Error('The website browser is closed. Press Start capture to open it again'));
      return st.browser.screenshot({ fullPage });
    }
    return st.adb.screencap();
  }

  function autoShot(id) {
    if (shotJob) { shotJob.ids.push(id); return; }
    const job = { ids: [id] };
    shotJob = job;
    captureScreen()
      .then((png) => { for (const i of job.ids) storeShot(i, png, 'auto'); saveSoon(); broadcast(); })
      .catch((e) => {
        if (Date.now() - lastShotError > 60000) { lastShotError = Date.now(); notify('error', `${e.message}. Use "Take screenshot" on the table to try again.`); }
      })
      .finally(() => { if (shotJob === job) shotJob = null; });
  }

  /** Handles one logcat line: record the event, screenshot sheet events, refresh the screen. */
  function onLine(line) {
    const occ = st.session.feedLine(line);
    const changed = st.session.takeChanged(); // e.g. a cut-off event was completed from the upload dump
    if (!occ && !changed) return;
    if (occ && st.capturing && st.groups?.has(occ.name) && !AUTO_EVENTS.has(occ.name)) autoShot(occ.id);
    saveSoon();
    broadcast();
  }

  /**
   * Screenshot used in the report for each Done event, from its chosen ("Use for report") fire:
   * A) the screenshot the tester took with "Take screenshot", with that fire's "Needed by the sheet" data
   * next to it (one picture); else B) the "Needed by the sheet" picture alone, drawn here; else C) none.
   */
  async function reportShots(s) {
    const shots = new Map();
    for (const g of s.groups.values()) {
      if (!isDone(g.event, s)) continue; // only Done events are written to the report
      const occs = s.session.occurrencesFor(g.event);
      const chosen = occs.find((o) => o.id === s.chosen[g.event]);
      if (!chosen) {
        // Signed off as never fired: the tester's screenshot of the screen where it should have fired.
        const own = s.chosen[g.event] == null && s.eventShots?.[g.event] && path.join(s.dir, s.eventShots[g.event].file);
        if (own && fs.existsSync(own)) shots.set(g.event, own);
        continue;
      }
      const manual = manualShot(s, chosen);
      if (manual) shots.set(g.event, manual); // kept if the combined picture can't be made
      try {
        shots.set(g.event, await firePicture(s, g, chosen));
      } catch (e) {
        notify('error', `Could not draw the "Needed by the sheet" picture for ${g.event}: ${e.message}`);
      }
    }
    return shots;
  }

  /** The tester's own screenshot file for a fire ("Take screenshot" / added), or null. */
  const manualShot = (s, occ) => {
    const file = occ.shot?.kind === 'manual' && path.join(s.dir, occ.shot.file);
    return file && fs.existsSync(file) ? file : null;
  };

  /**
   * A fire's picture as it goes in the report, drawn fresh (its Needed data can change, e.g. when Firebase's upload
   * log adds types): the manual screenshot with "Needed by the sheet" beside it, else the Needed picture alone.
   * Returns the file written in the session's shots folder.
   */
  async function firePicture(s, g, occ) {
    const layout = shotLayout(occ);
    const manual = manualShot(s, occ);
    // "Screen only": the tester's screenshot as it is.
    if (layout.mode === 'screen' && manual) return manual;
    // The items the tester chose are open; items and values with problems are marked in red.
    const res = checkOccurrence(occ, g, { session: s.session, global: isGlobalGroup(g.event), globalParams: globalParamsOf(s.groups) });
    // As the tester's marks leave them: Passed / N/A rows are no issue, a Failed mark on a passed row is one.
    const marked = markedIssues(occ, res, markOf(s, occ.id), layout.items);
    const issues = new Map((marked.items?.bad ?? []).map((b) => [b.index, b.problems]));
    const failed = marked.failed;
    // Only the object tree: no caption line above it.
    const png = await neededPng(g, occ, {
      userProps: s.session.userProps, hint: (ev, level, param) => s.session.hint(ev, level, param),
      openItems: layout.items, issues, failed, extras: res.extras,
    });
    fs.mkdirSync(path.join(s.dir, 'shots'), { recursive: true });
    const file = path.join(s.dir, 'shots', `${occ.id}-${manual ? 'both' : 'needed'}.png`);
    await fs.promises.writeFile(file, manual ? await sideBySidePng(manual, png) : png);
    return file;
  }

  /** The uploaded sheet's own result for an event (e.g. from an earlier QA round): 'Passed' | 'Failed' | null. */
  function sheetStatus(g) {
    const known = (s) => (/^passed$/i.test(s) ? 'Passed' : /^failed$/i.test(s) ? 'Failed' : null);
    const ev = g.eventRows.map((r) => known(r.existingStatus)).find(Boolean);
    if (ev) return ev;
    const params = g.paramRows.filter((r) => !isNotApplicable(r.existingStatus)).map((r) => known(r.existingStatus));
    if (params.includes('Failed')) return 'Failed';
    return params.length && params.every((x) => x === 'Passed') ? 'Passed' : null;
  }

  // ---------- website ----------
  /** A sheet event fired while capturing: it gets an automatic screenshot. */
  const needsShot = (occ) => !!(occ && st.capturing && !occ.frame && st.groups?.has(occ.name));

  /**
   * One window.dataLayer push from the browser: record it (events become fires, pushes without an event are kept
   * as the values later events carry), screenshot sheet events, refresh the screen. Every push is also appended
   * to datalayer.jsonl in the session folder (the website counterpart of logcat.txt).
   */
  function onPush(payload = {}) {
    const { entry, url, title, ts, top = true, layer } = payload;
    st.web.pushes++;
    st.web.lastPushAt = Date.now();
    if (st.dir) fs.appendFile(path.join(st.dir, 'datalayer.jsonl'), `${JSON.stringify({ ts, url, title, top, layer, entry })}\n`, () => {});
    const norm = normalizePush(entry, { keep: new Set(st.groups?.keys() ?? []) });
    const occ = st.session.feedPush(norm, { url, title, ts, top });
    if (occ) {
      st.web.events++;
      st.web.lastEvent = occ.name;
      // Extension: the screenshot is taken in the tester's Chrome instead (see /api/ext/push).
      if (needsShot(occ) && !extensionLive()) autoShot(occ.id);
    }
    if (norm.kind !== 'skip') saveSoon();
    broadcast();
    return occ;
  }

  // Live screen of the website (embedded mode): each JPEG frame as one server-sent event (base64), which the
  // screen puts on its <img>. (MJPEG would be lighter, but not every Chrome draws it in an <img>.)
  // A viewer still receiving the previous frame skips to the newest one once it has caught up (a page that stops
  // changing sends no further frame, so the newest must never be dropped).
  const frameClients = new Set();
  const pendingFrame = new WeakMap();
  function writeFrame(res, jpeg) {
    if (res.writableNeedDrain) {
      if (!pendingFrame.has(res)) {
        res.once('drain', () => { const next = pendingFrame.get(res); pendingFrame.delete(res); if (next && !res.writableEnded) writeFrame(res, next); });
      }
      pendingFrame.set(res, jpeg);
      return;
    }
    res.write(frameText(jpeg));
  }
  // Each frame is encoded once, however many viewers it goes to.
  const frameTexts = new WeakMap();
  const frameText = (jpeg) => {
    let t = frameTexts.get(jpeg);
    if (!t) frameTexts.set(jpeg, (t = `data: ${jpeg.toString('base64')}\n\n`));
    return t;
  };
  const onFrame = (jpeg) => { for (const res of frameClients) writeFrame(res, jpeg); };

  // Mouse and keyboard from the screen, applied one at a time in the order they came.
  let inputChain = Promise.resolve();
  const queueInput = (fn) => { const p = inputChain.then(fn); inputChain = p.catch(() => {}); return p; };

  /** Website captured by the Chrome extension in the tester's own Chrome (no browser run by the tool). */
  const extensionLive = () => st.platform === 'web' && st.webMode === 'extension' && st.capturing;

  function browserNeeded() {
    if (st.platform !== 'web' || !st.browser || st.browser.closed) throw new Error('The website is not open. Choose Website and press Start capture.');
    return st.browser;
  }

  /**
   * Shortly after each page load: does the page have a dataLayer, and which GTM / Google tag containers run on it
   * (the Website setup checklist). Waits a moment so GTM has loaded.
   */
  let inspectTimer = null;
  function scheduleInspect(delay = 1500) {
    clearTimeout(inspectTimer);
    inspectTimer = setTimeout(async () => {
      const b = st.browser;
      if (!b?.inspect || b.closed) return;
      try {
        const r = await b.inspect();
        if (st.browser !== b) return;
        st.web.layer = { ...r, checked: true, url: st.web.url };
        broadcast();
      } catch { /* navigating again: the next load checks */ }
    }, delay);
  }

  let selectSeq = 0;
  async function startWebCapture({ url, mode, login = null } = {}) {
    // The sheet can come later (Website flow: open the site first); the session folder starts with the capture.
    if (!st.spec && st.stage == null) throw new Error('Upload the QA sheet first.');
    const target = cleanUrl(url ?? st.webUrl);
    if (!st.dir) st.dir = newSessionDir(); // Chrome's profile (cookies, logins) lives in the session folder
    const m = WEB_MODES.has(mode) ? mode : st.webMode ?? 'embedded';
    stopCapture();
    await st.proxyClosing;
    await st.browserClosing;
    st.web.error = null;
    st.web.select = null;
    if (m === 'extension') {
      // The tester's own Chrome: the tool's page asks the extension to open the site; pushes come to /api/ext/*.
      Object.assign(st.web, { url: null, title: null, canGoBack: false, canGoForward: false, version: null, layer: null });
      st.platform = 'web';
      st.webUrl = url ? target : st.webUrl || target;
      st.webMode = m;
      st.pkg = new URL(target).hostname;
      st.session.pkg = st.pkg;
      st.device = { serial: 'Chrome', model: 'Your Chrome · extension' };
      st.appVersion = '';
      st.capturing = true;
      save();
      notify('ok', `Capturing ${st.pkg} in your Chrome. Use the site in the tab the extension opened.`);
      return;
    }
    let browser;
    try {
      browser = await startBrowser({
        url: target, chromePath,
        profileDir: path.join(st.dir, 'browser-profile'),
        login,
        onPush,
        onFrame,
        onNav: (n) => { Object.assign(st.web, n, { select: null }); broadcast(); scheduleInspect(); },
        // A dropdown clicked in the panel: its options are shown in the tool (Chrome draws none without a window).
        onSelect: (info) => {
          if (st.browser !== browser) return;
          st.web.select = { id: ++selectSeq, options: Array.isArray(info?.options) ? info.options.slice(0, 1000) : [], selectedIndex: info?.selectedIndex ?? -1 };
          broadcast();
        },
        onClose: () => {
          if (st.browser !== browser) return;
          st.browser = null;
          st.capturing = false;
          notify('error', 'The website browser was closed. Press Open site to open it again.');
        },
      });
    } catch (e) {
      st.web.error = e.message;
      broadcast();
      throw e;
    }
    st.browser = browser;
    st.platform = 'web';
    st.webUrl = url ? target : st.webUrl || target;
    st.webMode = m;
    st.web.version = browser.version;
    st.pkg = new URL(target).hostname;
    st.session.pkg = st.pkg;
    st.device = { serial: 'Chrome', model: browser.version ?? 'Chrome' };
    st.appVersion = '';
    st.capturing = true;
    scheduleInspect();
    save();
    const took = browser.login;
    const signIn = took
      ? took.cookies || took.storage
        ? ` Your Chrome's sign-in came along (${took.cookies} cookie${took.cookies === 1 ? '' : 's'}${took.storage ? `, ${took.storage} saved item${took.storage === 1 ? '' : 's'}` : ''}).`
        : ' Your Chrome had no sign-in for this site to bring along.'
      : '';
    notify('ok', `Capturing from ${st.pkg}. Use the site in the browser panel.${signIn}`);
  }

  /** Is `host` the site being captured, or one of its subdomains (www. dropped)? */
  const onSite = (host) => {
    const base = String(st.pkg || '').replace(/^www\./, '');
    const h = String(host || '').toLowerCase();
    return !!base && (h === base || h === `www.${base}` || h.endsWith(`.${base}`));
  };
  /**
   * The tester's sign-in from their own Chrome, sent by the extension just before switching back to the panel:
   * only the site's cookies (its domain and subdomains, plus parent-domain cookies the site's pages receive) and its
   * localStorage. Kept in memory for a short while, for the next switch only.
   */
  function takeLogin(b) {
    const cookies = (Array.isArray(b.cookies) ? b.cookies : [])
      .filter((c) => c && typeof c.name === 'string' && typeof c.value === 'string' && typeof c.domain === 'string')
      .filter((c) => { const d = c.domain.replace(/^\./, '').toLowerCase(); return onSite(d) || String(st.pkg).toLowerCase().endsWith(`.${d}`); })
      .slice(0, 3000)
      .map((c) => ({
        name: c.name, value: c.value, domain: c.domain, path: typeof c.path === 'string' ? c.path : '/',
        hostOnly: !!c.hostOnly, secure: !!c.secure, httpOnly: !!c.httpOnly, session: !!c.session,
        sameSite: typeof c.sameSite === 'string' ? c.sameSite : undefined,
        expirationDate: Number.isFinite(c.expirationDate) ? c.expirationDate : undefined,
      }));
    let storage = null;
    const s = b.storage;
    if (s && typeof s.origin === 'string' && s.items && typeof s.items === 'object') {
      let origin = null;
      try { const u = new URL(s.origin); if (/^https?:$/.test(u.protocol) && onSite(u.hostname)) origin = u.origin; } catch { /* not an address */ }
      if (origin) storage = { origin, items: Object.fromEntries(Object.entries(s.items).filter(([k, v]) => typeof k === 'string' && typeof v === 'string').slice(0, 5000)) };
    }
    return { cookies, storage, at: Date.now() };
  }
  const LOGIN_FRESH_MS = 2 * 60 * 1000;

  // ---------- capture ----------
  function stopCapture() {
    stopProcFilter();
    if (st.proc) { st.proc.removeAllListeners('exit'); st.proc.kill(); }
    st.proc = null;
    st.logStream?.end();
    st.logStream = null;
    clearInterval(st.addrWatch);
    st.addrWatch = null;
    clearInterval(st.netWatch);
    st.netWatch = null;
    if (st.proxy) { st.proxyClosing = st.proxy.close(); st.proxy = null; }
    if (st.browser) { st.browserClosing = st.browser.close(); st.browser = null; }
    st.capturing = false;
  }

  /**
   * While the iPhone proxy runs: this computer's address can change (another Wi-Fi, a new DHCP lease).
   * Nothing else would push that to the page, so check every few seconds.
   */
  function checkAddresses() {
    const list = lanAddresses().map((a) => a.address);
    const key = list.join(',');
    if (key === st.ios.addrKey) return;
    if (st.ios.addrKey == null) { st.ios.addrKey = key; return; } // iOS state was reset (new session): nothing to compare
    const before = st.ios.addrKey.split(',')[0];
    st.ios.addrKey = key;
    checkNetwork(); // another network: Public or Private may have changed too
    if ((list[0] ?? '') === before) { broadcast(); return; } // only an extra adapter changed
    // The iPhone still points at the old address: its "using the proxy" check starts over.
    st.ios.phoneSeenAt = null;
    st.ios.phoneIp = null;
    const port = st.proxy?.port ?? proxyPort;
    notify('error', list[0]
      ? `This computer's address changed to ${list[0]}:${port}. Update the proxy Server on the iPhone (Settings → Wi-Fi → ⓘ → Configure Proxy).`
      : 'This computer is not on a network any more. Connect it to the same Wi-Fi as the iPhone.');
  }

  /**
   * Is the network the iPhone connects through (the adapter of the address shown) Public? Firewalls usually block
   * the iPhone there, so the setup page warns. Re-checked while the proxy runs, so the warning goes once it's fixed.
   */
  async function checkNetwork() {
    const main = lanAddresses()[0];
    let profiles = [];
    try { profiles = await getNetworkProfiles(); } catch { /* unknown: no warning */ }
    if (!st.proxy) return;
    const p = main && profiles.find((x) => x.alias === main.name);
    const next = p ? { name: p.name, category: p.category } : null;
    const prev = st.ios.network ?? null;
    if (next?.name === prev?.name && next?.category === prev?.category) return;
    st.ios.network = next;
    broadcast();
  }

  /** A new, empty session folder: sessions/<UTC time>[-n]. */
  function newSessionDir() {
    const base = path.resolve(sessionsRoot, stamp());
    let dir = base;
    for (let n = 2; fs.existsSync(dir); n++) dir = `${base}-${n}`;
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  async function startCapture(body) {
    if (body?.platform === 'web') return startWebCapture(body);
    return body?.platform === 'ios' ? startIosCapture(body) : startAndroidCapture(body);
  }

  /**
   * Saves a raw upload body in the session folder: uploads/<time>.bin, or uploads/unread-<time>.bin when it
   * could not be read (the iPhone counterpart of logcat.txt; `npm run qa -- decode <file>` shows one).
   */
  let lastUploadName = 0;
  function keepUpload(buf, unread) {
    if (!st.dir) return;
    if (unread && ++st.ios.unread > 50) return;
    const dir = path.join(st.dir, 'uploads');
    fs.mkdirSync(dir, { recursive: true });
    lastUploadName = Math.max(Date.now(), lastUploadName + 1);
    fs.writeFileSync(path.join(dir, `${unread ? 'unread-' : ''}${lastUploadName}.bin`), buf);
  }

  // ---------- iPhones on the proxy ----------
  // This computer's own addresses, read at most every 3 s (asked on every request through the iPhone proxy).
  let ownIps = null;
  let ownIpsAt = 0;
  const isLocalIp = (ip) => {
    if (!ip || ip === '::1' || ip.startsWith('127.')) return true;
    if (!ownIps || Date.now() - ownIpsAt > 3000) { ownIps = new Set(lanAddresses().map((a) => a.address)); ownIpsAt = Date.now(); }
    return ownIps.has(ip);
  };
  const modelLabel = (m) => (m?.device_model ? `${m.device_model}${m.os_version ? ` · iOS ${m.os_version}` : ''}` : null);

  /**
   * A device seen on the proxy: listed, and the first one becomes the iPhone captured. Another one is only listed
   * (its traffic still passes through) until it's picked in step 2. null for this computer.
   */
  function noteDevice(ip) {
    if (isLocalIp(ip)) return null;
    let d = st.ios.devices.find((x) => x.ip === ip);
    if (!d) {
      d = { ip, firstSeenAt: Date.now(), lastSeenAt: 0, model: null, ignored: 0 };
      st.ios.devices.push(d);
      if (!st.ios.deviceIp) st.ios.deviceIp = ip;
      else notify('ok', `Another device is using the proxy (${ip}). Its traffic passes through but isn't captured. To capture it instead, pick it in step 2.`);
    }
    return d;
  }

  /** Any request through the proxy: who is using it (setup checklist, device picker). */
  function onClient(ip) {
    const now = Date.now();
    const dev = noteDevice(ip);
    if (!dev) { // this computer
      const fresh = !st.ios.localSeenAt || now - st.ios.localSeenAt > 2000;
      st.ios.localSeenAt = now;
      if (fresh) broadcast();
      return;
    }
    // Every device's "last seen" is shown in the picker; only the captured one ticks the checklist.
    let fresh = now - dev.lastSeenAt > 2000;
    dev.lastSeenAt = now;
    if (ip === st.ios.deviceIp) {
      fresh ||= st.ios.phoneIp !== ip;
      st.ios.phoneSeenAt = now;
      st.ios.phoneIp = ip;
    }
    if (fresh) broadcast();
  }

  /** From the iPhone being captured? This computer (the setup page, tests) always counts. */
  const fromCaptured = (ip) => isLocalIp(ip) || !st.ios.deviceIp || ip === st.ios.deviceIp;

  /** Capture another device from now on. Its setup checklist starts over: the certificate is per iPhone. */
  function selectDevice(ip) {
    const d = st.ios.devices.find((x) => x.ip === ip);
    if (!d) throw new Error('That device is not on the list any more.');
    if (ip === st.ios.deviceIp) return;
    st.ios.deviceIp = ip;
    Object.assign(st.ios, { phoneIp: ip, phoneSeenAt: d.lastSeenAt || null, certPageAt: null, certDownloadAt: null,
      tlsOkAt: null, tlsOkHost: null, tlsErrorAt: null, tlsHost: null, sites: [] });
    if (d.model) st.device = { serial: 'iPhone', model: d.model };
    const had = st.session.events.length;
    notify('ok', `Capturing ${d.model ?? 'the device'} at ${ip} now.${had ? ` The ${had} event${had === 1 ? '' : 's'} already captured stay in this session.` : ''}`);
  }

  /** One Firebase upload from the iPhone proxy: decode it, record its events, refresh the screen. */
  function onUpload({ host, path: reqPath = '/a', body, client }) {
    // Firebase's own hosts also get other POSTs (e.g. /sdk-exp diagnostics); event uploads go to /a.
    if (isMeasurementHost(host) && !/^\/a(\?|$)/.test(String(reqPath))) return;
    let decoded;
    try {
      decoded = decodeUpload(body, { learned: st.session.aliases });
    } catch (e) {
      if (!fromCaptured(client)) return; // another device: not ours to keep or report
      keepUpload(body, true);
      // Server-side GTM hosts also get requests that are not uploads; only complain about Firebase's own host.
      if (isMeasurementHost(host)) notify('error', `Could not read an upload from ${host}: ${e.message}. It was saved in the session's uploads folder.`);
      return;
    }
    const uploadModel = modelLabel(decoded.bundles.map((b) => b.meta).find((m) => m?.device_model));
    const dev = noteDevice(client);
    if (dev && uploadModel) dev.model = uploadModel; // names the device in the picker
    if (!fromCaptured(client)) {
      if (dev) dev.ignored++;
      broadcast();
      return;
    }
    keepUpload(body, false);
    // Which apps send from this iPhone: the tester chooses one in step 4.
    const now = Date.now();
    for (const id of new Set(decoded.bundles.map((b) => b.meta.app_id).filter(Boolean))) {
      let a = st.ios.apps.find((x) => x.id === id);
      if (!a) st.ios.apps.push(a = { id, uploads: 0, lastAt: null });
      a.uploads++;
      a.lastAt = now;
    }
    if (uploadModel) st.device = { serial: 'iPhone', model: uploadModel };
    // Kept until the QA sheet is in, so choosing (or switching) the app brings in its events from before the choice.
    const buf = uploadBuffer();
    buf.push(decoded);
    if (buf.length > 300) buf.shift();
    if (st.session.pkg) feedApp(decoded); // no app chosen yet: nothing goes into the session
    saveSoon();
    broadcast();
  }

  // Uploads read in this session (any app), per session: replaced together with st.ios.
  const buffers = new WeakMap();
  const uploadBuffer = () => {
    let b = buffers.get(st.ios);
    if (!b) buffers.set(st.ios, b = []);
    return b;
  };

  /** Feeds an upload to the session, which keeps only the chosen app's bundles (Session.feedUpload). */
  function feedApp(decoded) {
    const { meta } = st.session.feedUpload(decoded);
    if (!meta) return; // another app's upload, or a resend
    st.ios.uploads++;
    st.ios.lastUploadAt = Date.now();
    if (meta.app_version) st.appVersion = meta.app_version;
  }

  /**
   * Step 4: the app to test. Only its events go into the session, including those uploaded before the choice.
   * Before the QA sheet is in use it can be switched (the session starts over for the new app); after, it's locked.
   */
  function selectApp(pkg) {
    pkg = String(pkg ?? '').trim();
    if (!/^[A-Za-z0-9][\w.-]*$/.test(pkg)) throw new Error('Enter the app\'s bundle ID, for example sa.com.company.app.');
    if (pkg === st.session.pkg) return;
    const had = st.session.events.length;
    if (had && st.spec) throw new Error(`This session is testing ${st.session.pkg} with the QA sheet. To test another app, start a new session.`);
    if (had) st.session = new Session({ pkg }); // nothing refers to these events yet: no QA sheet
    st.session.pkg = pkg;
    st.pkg = pkg;
    st.appVersion = null;
    st.ios.uploads = 0;
    st.ios.lastUploadAt = null;
    for (const d of uploadBuffer()) feedApp(d);
    save();
    const n = st.session.events.length;
    notify('ok', `Testing ${pkg}.${n ? ` ${n} event${n === 1 ? '' : 's'} from it so far.` : ' Use the app, then send it to the background: iOS uploads in batches.'}`);
  }

  /** Server-side GTM hosts to read, changed while the proxy runs (no restart: the iPhone stays connected). */
  function setIosHosts(hosts) {
    const list = cleanHosts(hosts);
    st.iosHosts = list;
    st.proxy?.setHosts(list);
    save();
    notify('ok', list.length
      ? `Reading ${list.join(', ')} too. Use the app again and send it to the background.`
      : 'Only Firebase\'s own hosts are read.');
  }

  async function startIosCapture({ pkg, hosts } = {}) {
    // The sheet can come later (iOS flow: connect the iPhone first); the session folder starts with the capture.
    if (!st.spec && st.stage == null) throw new Error('Upload the QA sheet first.');
    if (!st.dir) st.dir = newSessionDir(); // uploads and proxy.log are kept there
    const extra = cleanHosts(hosts ?? st.iosHosts);
    stopCapture();
    await st.proxyClosing;
    st.proxy = await startProxy({
      port: proxyPort, hosts: extra, certDir, upstream: proxyUpstream,
      onUpload,
      // Names of the sites the iPhone opens (no content): shows whether the app talks to Firebase at all,
      // or to its own server-side GTM host instead.
      // Diagnostics for the read connections (no content): sessions/<ts>/proxy.log.
      onLog: (line) => { if (st.dir) fs.appendFile(path.join(st.dir, 'proxy.log'), `${line}\n`, () => {}); },
      onHost: (host, read, ip) => {
        if (!fromCaptured(ip)) return; // another device's sites would only confuse the list
        const name = String(host).toLowerCase();
        let site = st.ios.sites.find((s) => s.host === name);
        if (!site) {
          site = { host: name, count: 0, read, analytics: looksLikeAnalytics(name) };
          st.ios.sites.unshift(site);
          if (st.ios.sites.length > 80) st.ios.sites.pop();
        }
        site.count++;
        site.last = Date.now();
        site.read = read;
        broadcast();
      },
      // Setup checklist: is the iPhone (not this computer) using the proxy, was the certificate fetched and accepted.
      onClient,
      onCert: (what, ip) => {
        if (!fromCaptured(ip)) return;
        st.ios[what === 'download' ? 'certDownloadAt' : 'certPageAt'] = Date.now();
        broadcast();
      },
      onTlsOk: (host, ip) => {
        if (!fromCaptured(ip)) return;
        const first = !st.ios.tlsOkAt;
        const wasRefused = st.ios.tlsErrorAt && (!st.ios.tlsOkAt || st.ios.tlsErrorAt > st.ios.tlsOkAt);
        st.ios.tlsOkAt = Date.now();
        st.ios.tlsOkHost = host;
        // Replaces the "refused the certificate" message, which stays up until something else is shown.
        if (wasRefused) notify('ok', 'The iPhone trusts the certificate now.');
        else if (first || host === CERT_HOST) broadcast();
      },
      onTlsError: (host, ip) => {
        if (!fromCaptured(ip)) return;
        const first = !st.ios.tlsErrorAt || Date.now() - st.ios.tlsErrorAt > 60000;
        st.ios.tlsErrorAt = Date.now();
        st.ios.tlsHost = host;
        if (first) notify('error', `The iPhone refused the certificate for ${host}. Install it from http://${CERT_HOST} in Safari and turn it on in Settings → General → About → Certificate Trust Settings.`);
        else broadcast();
      },
    });
    st.platform = 'ios';
    st.iosHosts = extra;
    // The app is chosen in step 4, once uploads show which apps send. A resumed iPhone session keeps its app;
    // pkg (the CLI, tests) chooses it up front.
    const app = String(pkg ?? '').trim() || (st.platform === 'ios' ? st.session.pkg : null) || null;
    st.pkg = app ?? '';
    st.session.pkg = app;
    st.capturing = true;
    save();
    st.ios.addrKey = lanAddresses().map((a) => a.address).join(',');
    st.addrWatch = setInterval(checkAddresses, addrCheckMs);
    st.addrWatch.unref?.();
    checkNetwork();
    st.netWatch = setInterval(checkNetwork, netCheckMs);
    st.netWatch.unref?.();
    const ip = lanAddresses()[0]?.address ?? 'this computer\'s IP';
    notify('ok', `iPhone proxy running on ${ip}:${st.proxy.port}. Set it as the iPhone's Wi-Fi proxy, then use the app.`);
  }

  /**
   * Change app: test another app (Android: or phone) with the same sheet. A new session folder with the sheet copied
   * in, every result and every captured event gone (Live events starts empty). The old session stays in Sessions.
   * iPhone: the proxy keeps running and the iPhone stays connected; only the app to test is chosen again.
   */
  function startOverForApp() {
    const ios = st.platform === 'ios';
    if (!ios) stopCapture();
    save();
    dropEmptySession();
    const oldDir = st.dir;
    st.dir = newSessionDir();
    if (st.spec && oldDir && fs.existsSync(path.join(oldDir, 'spec.xlsx'))) {
      fs.copyFileSync(path.join(oldDir, 'spec.xlsx'), path.join(st.dir, 'spec.xlsx'));
      st.spec.file = path.join(st.dir, 'spec.xlsx');
    }
    Object.assign(st, {
      session: new Session(), pkg: '', appVersion: '',
      eventState: {}, eventMarks: {}, eventShots: {}, overrides: {}, fireOverrides: {}, chosen: {}, selected: null,
      sheetApplied: false, sheetRejected: null, stage: 'setup', sheetReview: true,
    });
    if (ios) {
      Object.assign(st.ios, { uploads: 0, lastUploadAt: null });
      buffers.delete(st.ios); // uploads from before: choosing the app again must not bring the old events back
    }
    else Object.assign(st, { android: freshAndroid(), device: null, serial: '' });
    if (st.groups) {
      st.selected = [...st.groups.keys()].find((n) => !isGlobalGroup(n) && !isUserPropsGroup(n)) ?? null;
      applySheetStates(st);
    }
    save();
    broadcast();
  }

  // ---------- Android: only the chosen app's process ----------
  // Firebase's verbose log is phone-wide: another app with Firebase (open in the background) logs its events too.
  // FA lines carry the process id, so only those of the app being tested are read. pids null = no filtering
  // (the phone has no pidof). FA-SVC lines come from Play services (upload dumps for type hints) and always pass.
  const pf = { gen: 0, adb: null, pkg: null, pids: null, foreign: new Set(), queue: [], timer: null, inflight: null, warned: false };

  function startProcFilter(adb, pkg) {
    stopProcFilter();
    Object.assign(pf, { adb, pkg, pids: typeof adb.pidof === 'function' ? new Set() : null, foreign: new Set(), queue: [] });
    if (!pf.pids) return;
    const gen = pf.gen;
    refreshPids();
    pf.timer = setInterval(() => { if (pf.gen === gen) refreshPids(); }, 2000);
  }

  function stopProcFilter() {
    pf.gen++;
    clearInterval(pf.timer);
    Object.assign(pf, { timer: null, inflight: null, queue: [], adb: null });
  }

  /** Reads the app's process ids again. Resolves false when adb could not answer (lines are then kept, not dropped). */
  function refreshPids() {
    if (pf.inflight) return pf.inflight;
    const gen = pf.gen;
    pf.inflight = pf.adb.pidof(pf.pkg).then((list) => {
      if (pf.gen !== gen) return false;
      const next = new Set(list);
      if ([...next].some((x) => !pf.pids?.has(x)) || next.size !== pf.pids?.size) pf.foreign.clear(); // a restart: new ids
      pf.pids = next;
      return true;
    }, (e) => {
      if (pf.gen !== gen) return false;
      if (/not available/.test(e.message)) {
        pf.pids = null;
        if (!pf.warned) { pf.warned = true; notify('error', 'This phone cannot list app processes, so events from other apps with Firebase may show up too. Close other apps while testing.'); }
      }
      return false;
    }).finally(() => { if (pf.gen === gen) pf.inflight = null; });
    return pf.inflight;
  }

  /** 'keep' | 'drop' | 'unknown' (a process not seen yet: maybe the app just restarted). */
  function lineVerdict(line) {
    if (!pf.pids) return 'keep';
    const { tag, pid } = lineProcess(line);
    if (tag !== 'FA' || pid == null || pf.pids.has(pid)) return 'keep';
    return pf.foreign.has(pid) ? 'drop' : 'unknown';
  }

  /** Each logcat line of an Android capture, in order: lines from an unknown process wait for the process ids. */
  function onLogcatLine(line) {
    if (pf.queue.length) { pf.queue.push(line); return; }
    const v = lineVerdict(line);
    if (v === 'keep') onLine(line);
    if (v !== 'unknown') return;
    pf.queue.push(line);
    const gen = pf.gen;
    refreshPids().then((ok) => {
      if (pf.gen !== gen) return;
      const lines = pf.queue.splice(0);
      for (const l of lines) {
        const verdict = ok ? lineVerdict(l) : 'keep';
        if (verdict === 'keep') onLine(l);
        else if (verdict === 'unknown') pf.foreign.add(lineProcess(l).pid); // still not the app: another app's process
      }
    });
  }

  async function startAndroidCapture({ serial, pkg, launch = true }) {
    // The sheet can come later (Android flow: setup first); the session folder starts with the capture.
    if (!st.spec && st.stage == null) throw new Error('Upload the QA sheet first.');
    if (!pkg) throw new Error('Enter the app package name (for example com.company.app).');
    if (!isPackageName(pkg)) throw new Error(`"${pkg}" is not a package name (for example com.company.app).`);
    stopCapture();
    // Another app than the one captured so far: its events must not mix with the new app's (Live events starts empty).
    if (st.session.pkg && st.session.pkg !== pkg && st.session.events.length) {
      if (st.spec) startOverForApp();
      else st.session = new Session();
    }
    st.adb = createAdb({ adbPath, serial: serial || null });
    const dev = await st.adb.resolveDevice();
    if (!(await st.adb.isInstalled(pkg))) throw new Error(`"${pkg}" is not installed on ${dev.serial}.`);
    if (!st.dir) st.dir = newSessionDir();
    await st.adb.enableFirebaseDebug(pkg);
    // Read it back: some phones (or a typo'd package) don't take the property.
    st.android.debugMode = (await st.adb.getprop('debug.firebase.analytics.app').catch(() => '')) === pkg;
    st.android.startedAt = Date.now();
    st.appVersion = await st.adb.appVersion(pkg).catch(() => '');
    st.device = { serial: dev.serial, model: dev.model };
    st.platform = 'android';
    st.serial = dev.serial;
    st.pkg = pkg;
    st.session.pkg = pkg;
    await st.adb.clearLog();

    st.logStream = fs.createWriteStream(path.join(st.dir, 'logcat.txt'), { flags: 'a' });
    const proc = st.adb.logcat();
    st.proc = proc;
    startProcFilter(st.adb, pkg);
    readline.createInterface({ input: proc.stdout, crlfDelay: Infinity }).on('line', (line) => {
      st.logStream?.write(`${line}\n`); // the raw log keeps every line (diagnostics)
      onLogcatLine(line);
    });
    proc.on('exit', (code) => {
      st.capturing = false;
      st.proc = null;
      notify('error', `Capture stopped (logcat exited with code ${code}). Check the device connection, then Start capture again.`);
    });
    st.capturing = true;
    if (launch) await st.adb.relaunch(pkg);
    save();
    notify('ok', `Capturing from ${dev.model || dev.serial}. ${launch ? 'App restarted with Firebase debug mode on.' : ''}`);
  }

  // ---------- actions ----------
  /** Event lifecycle: open ⇄ done. Done is a sign-off, so it needs a chosen table and the tester's call on the event. */
  function eventAction(name, action) {
    if (!st.groups?.has(name)) throw new Error(`Unknown event "${name}".`);
    const fires = () => st.session.occurrencesFor(name);
    switch (action) {
      case 'done': {
        const missing = [];
        // Never fired + Event status Failed: signed off as "Event not triggered" (every row Failed), no table needed.
        const notFired = !fires().length && normalizeOverride(st.eventMarks[name])?.status === 'Failed';
        if (!notFired && !fires().some((o) => o.id === st.chosen[name])) missing.push('a table chosen with "Use for report"');
        if (!st.eventMarks[name]) missing.push('the Event status');
        if (missing.length) throw new Error(`Cannot mark "${name}" as Done. Missing: ${missing.join(' and ')}.`);
        st.eventState[name] = 'done';
        break;
      }
      case 'reopen':
        // Leaving Not Applicable / Not Tested: that call no longer holds, so the Event status starts empty.
        if (WHOLE_EVENT_STATUS[st.eventState[name]]) delete st.eventMarks[name];
        delete st.eventState[name];
        break;
      case 'na':
      case 'nt':
        // Not Applicable / Not Tested: the event and all its rows go into the report with that status.
        // Fires, the chosen table and row marks are kept, so Reopen brings them back.
        assertOpen(name);
        st.eventMarks[name] = { status: WHOLE_EVENT_STATUS[action], note: normalizeOverride(st.eventMarks[name])?.note ?? '' };
        st.eventState[name] = action;
        break;
      case 'refresh': {
        // Start the event over: drop its fires, the chosen table and every mark made on them.
        // Only this event's rows: a "User Properties" fire shares its id with the event it came with.
        const rows = [...st.groups.get(name).eventRows, ...st.groups.get(name).paramRows].map((r) => r.row);
        for (const o of fires()) {
          const marks = st.fireOverrides[o.id];
          if (!marks) continue;
          for (const r of rows) delete marks[r];
          if (!Object.keys(marks).length) delete st.fireOverrides[o.id];
        }
        for (const r of rows) delete st.overrides[r];
        st.session.beginEvent(name);
        delete st.chosen[name];
        delete st.eventMarks[name];
        delete st.eventShots[name];
        delete st.eventState[name];
        break;
      }
      case 'select':
        st.selected = name;
        break;
      default:
        throw new Error(`Unknown action "${action}".`);
    }
    save();
    broadcast();
  }

  /** Event that owns a sheet row (for locking marks on Done events). */
  function eventOfRow(row) {
    return st.spec?.rows.find((r) => r.row === Number(row))?.event ?? null;
  }
  function assertOpen(name) {
    if (name && isLocked(name)) throw new Error(`"${name}" is marked as ${WHOLE_EVENT_STATUS[st.eventState[name]] ?? 'Done'}. Press Reopen to change its tables or marks.`);
  }

  /** Builds the report of a session (`st`, or a saved one from loadSavedState) into its folder. */
  async function buildReport(s) {
    const fresh = await readSpec(path.join(s.dir, 'spec.xlsx'));
    const evaluation = evaluate(fresh.rows, s.session, evalOpts(s, true));
    // Not Applicable / Not Tested events: every row of the event (event row and parameters) is written with that
    // status. The auditor's note goes on the event row (no event row: on the first parameter, as "Event: <note>").
    const whole = new Set([...s.groups.keys()].filter((n) => WHOLE_EVENT_STATUS[s.eventState[n]]));
    for (const g of groupByEvent(fresh.rows).values()) {
      if (!whole.has(g.event)) continue;
      const status = WHOLE_EVENT_STATUS[s.eventState[g.event]];
      const note = normalizeOverride(s.eventMarks[g.event])?.note ?? '';
      for (const r of g.paramRows) evaluation.results.set(r.row, { status, reason: TESTER_CONSIDERATION, tester: true });
      for (const r of g.eventRows) evaluation.results.set(r.row, { status, reason: note ? `${TESTER_CONSIDERATION}: ${note}` : TESTER_CONSIDERATION, tester: true });
      eventNoteOnFirstParam(g, s.eventMarks[g.event], evaluation.results);
    }
    const base = (s.specName || 'QA').replace(/\.xlsx$/i, '');
    const out = path.join(s.dir, `${base} - QA results.xlsx`);
    await writeReport({
      spec: fresh, evaluation, session: s.session, out, shots: await reportShots(s), style: loadReportSettings(),
      // Download gives only the main sheet; the QA Run Info / Raw Events / Unexpected tabs are left out for now.
      extraSheets: false,
      // Only Done and Not Applicable events are rewritten; every other event keeps what the uploaded sheet already had.
      rewritten: new Set([...s.groups.keys()].filter((n) => isDone(n, s) || whole.has(n))),
    });
    return out;
  }

  const sendReport = (res, out) => {
    res.writeHead(200, {
      'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'content-disposition': `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(out))}`,
    });
    fs.createReadStream(out).pipe(res);
  };

  // ---------- http ----------
  const readBody = (req) => new Promise((resolve, reject) => {
    const max = UPLOAD_PATHS.has(new URL(req.url, 'http://localhost').pathname) ? MAX_UPLOAD : MAX_JSON;
    if (Number(req.headers['content-length']) > max) return reject(new HttpError(413, `The file is too large (over ${Math.round(max / 1048576)} MB).`));
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > max) { req.destroy(); reject(new HttpError(413, `The file is too large (over ${Math.round(max / 1048576)} MB).`)); } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
  /** The JSON body of a screen request, always an object. */
  const readJson = async (req) => {
    const raw = (await readBody(req)).toString();
    let b;
    try { b = JSON.parse(raw || '{}'); } catch { throw new HttpError(400, 'The request was not understood (invalid JSON). Reload the page and try again.'); }
    if (!b || typeof b !== 'object' || Array.isArray(b)) throw new HttpError(400, 'The request was not understood. Reload the page and try again.');
    return b;
  };
  const json = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
  /** Session folder a Google call is about: a saved session's id (from Sessions), or the open session. */
  const googleDir = (id) => (id ? sessionDir(id) : st.dir);
  /** A Google call's answer; its errors carry a code (needs_sign_in, sheet_gone…) so the screen offers the next step. */
  async function googleReply(res, fn) {
    try { return json(res, 200, await fn()); } catch (e) {
      if (!(e instanceof GoogleError)) throw e;
      if (e.code === 'needs_sign_in') broadcast(); // the screen shows "not signed in"
      return json(res, e.code === 'needs_sign_in' ? 401 : e.code === 'sheet_gone' ? 409 : 400, { error: e.message, code: e.code });
    }
  }

  /**
   * Android flow: the sheet joins the session that is already capturing. Events captured during setup are kept
   * (the screen checks them against the sheet as soon as it is in). A sheet uploaded again replaces the first one,
   * and the tester's work on the old sheet's events starts over.
   */
  async function attachSpec(res, buf, name) {
    if (!st.dir) st.dir = newSessionDir();
    // The latest upload is what the sheet step shows: a file that can't be used is recorded, so every screen
    // (and a reload) shows it as rejected and Start testing waits. The sheet loaded before it is kept.
    const reject = (error) => {
      st.sheetRejected = { name, error };
      save();
      broadcast();
      return json(res, 400, { error });
    };
    if (!/\.xlsx$/i.test(name)) return reject(`"${name}" is not an .xlsx file. In Google Sheets: File → Download → Microsoft Excel (.xlsx).`);
    if (!buf.length) return reject(`"${name}" is empty.`);
    const tmp = path.join(st.dir, `spec-upload-${Date.now()}.xlsx`);
    await fs.promises.writeFile(tmp, buf);
    let spec;
    try {
      spec = await readSpec(tmp);
    } catch (e) {
      fs.rmSync(tmp, { force: true });
      return reject(`Could not read "${name}": ${e.message}`);
    }
    fs.renameSync(tmp, path.join(st.dir, 'spec.xlsx'));
    spec.file = path.join(st.dir, 'spec.xlsx');
    Object.assign(st, {
      specName: name, spec, groups: groupByEvent(spec.rows),
      eventState: {}, eventMarks: {}, eventShots: {}, overrides: {}, fireOverrides: {}, chosen: {}, selected: null, sheetApplied: false,
      sheetRejected: null,
    });
    st.selected = [...st.groups.keys()].find((n) => !isGlobalGroup(n) && !isUserPropsGroup(n)) ?? null;
    applySheetStates(st);
    if (st.stage === 'setup') st.stage = 'sheet';
    save();
    broadcast();
    return json(res, 200, { ok: true, check: sheetCheck(st.spec, st.groups, st.session, { sheetStatus }) });
  }

  const STAGES = new Set(['setup', 'sheet', 'testing']);
  function setStage(stage) {
    if (!STAGES.has(stage)) throw new Error(`Unknown step "${stage}".`);
    if (!st.stage) throw new Error('Choose a platform first.');
    if (stage === 'testing' && !st.spec) throw new Error('Upload the QA sheet first.');
    if (stage === 'testing' && st.sheetRejected) throw new Error(`"${st.sheetRejected.name}" could not be used. Upload a valid sheet, or keep using "${st.specName}".`);
    if (stage === 'sheet' && !st.capturing && !st.spec) throw new Error('Start capture on the phone first.');
    st.stage = stage;
    if (stage === 'testing') st.sheetReview = false;
    save();
    broadcast();
  }

  /** Setup checklist for Android: adb, the devices it sees, and (with a device and package) whether the app is installed. */
  async function androidChecks({ serial, pkg, withList = false }) {
    const adb = createAdb({ adbPath, serial: serial || null });
    // `packages` is only present when the list was read (withList), so a poll never looks like "no apps installed".
    const out = { adb: { ok: false, version: null, error: null }, devices: [], package: null };
    try {
      out.adb.version = await adb.version();
      out.devices = await adb.devices();
      out.adb.ok = true;
    } catch (e) {
      out.adb.error = e.message;
      return out;
    }
    const dev = out.devices.find((d) => d.serial === serial && d.state === 'device');
    if (dev) {
      if (withList) {
        // A phone that just appeared (e.g. right after "Allow USB debugging") can fail the first read: try once more.
        try {
          out.packages = await adb.packages();
        } catch {
          await new Promise((r) => setTimeout(r, 1000));
          try {
            out.packages = await adb.packages();
          } catch (e) {
            out.packagesError = e.message;
          }
        }
      }
      if (pkg) {
        const installed = await adb.isInstalled(pkg).catch(() => false);
        out.package = { name: pkg, installed, version: installed ? await adb.appVersion(pkg).catch(() => '') : '' };
      }
    }
    return out;
  }

  async function handle(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;
    // Only this tool's own page may use it: another site open in the browser can't post to it (CSRF), and a site
    // whose name points at this computer can't read it (DNS rebinding). The extension has its own check below.
    if (!LOCAL_HOST.test(req.headers.host ?? '')) return json(res, 403, { error: 'Open the tool at http://localhost.' });
    if (req.method === 'POST' && !p.startsWith('/api/ext/') && !sameOrigin(req)) return json(res, 403, { error: 'Only the DataLayer QA page can send this.' });

    if (req.method === 'GET' && STATIC[p]) {
      const file = path.join(WEB_DIR, STATIC[p]);
      res.writeHead(200, { 'content-type': MIME[path.extname(file)], 'cache-control': 'no-store' });
      return fs.createReadStream(file).pipe(res);
    }
    if (req.method === 'GET' && ILLUSTRATIONS[p]) {
      const file = path.join(ILLUS_DIR, ILLUSTRATIONS[p]);
      if (!fs.existsSync(file)) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'content-type': MIME['.svg'], 'cache-control': 'no-store' });
      return fs.createReadStream(file).pipe(res);
    }

    if (req.method === 'GET' && p === '/api/stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
      res.write(`data: ${JSON.stringify(snapshot())}\n\n`);
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }

    const shotMatch = /^\/api\/shot\/(\d+)$/.exec(p);
    if (req.method === 'GET' && shotMatch) {
      const occ = occById(Number(shotMatch[1]));
      const file = occ?.shot && path.join(st.dir, occ.shot.file);
      if (!file || !fs.existsSync(file)) return json(res, 404, { error: 'No screenshot for this event.' });
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
      return fs.createReadStream(file).pipe(res);
    }
    // A fire's picture as in the report (manual screenshot + "Needed by the sheet"), for the enlarged view.
    const reportShotMatch = /^\/api\/shot\/(\d+)\/report$/.exec(p);
    if (req.method === 'GET' && reportShotMatch) {
      const id = Number(reportShotMatch[1]);
      // The table's event (?event=), else the event the fire is named after, else any table showing it.
      // Not just the first match: a User Properties table re-uses the ids of the events it came with.
      const fireName = occById(id)?.name;
      const named = [url.searchParams.get('event'), fireName].filter((n) => n && st.groups?.has(n)).map((n) => st.groups.get(n));
      let g = null;
      let occ = null;
      for (const x of [...named, ...(st.groups?.values() ?? [])]) {
        occ = st.session.occurrencesFor(x.event).find((o) => o.id === id);
        if (occ) { g = x; break; }
      }
      if (!occ || !manualShot(st, occ)) return json(res, 404, { error: 'No screenshot taken for this event.' });
      try {
        const file = await firePicture(st, g, occ);
        res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
        return fs.createReadStream(file).pipe(res);
      } catch (e) {
        return json(res, 500, { error: `Could not draw the picture: ${e.message}` });
      }
    }
    if (req.method === 'GET' && p === '/api/extension.zip') {
      // The DataLayer QA extension, zipped from this tool's own extension folder (always the version this tool needs).
      // Unzipped, it is one folder to choose with Load unpacked in chrome://extensions.
      const buf = await extensionZip();
      res.writeHead(200, {
        'content-type': 'application/zip', 'content-length': buf.length, 'cache-control': 'no-store',
        'content-disposition': 'attachment; filename="datalayer-qa-extension.zip"',
      });
      return res.end(buf);
    }
    if (req.method === 'GET' && p === '/api/event-shot') {
      const name = url.searchParams.get('name') ?? '';
      const shot = Object.hasOwn(st.eventShots, name) ? st.eventShots[name] : null;
      const file = shot && st.dir && path.join(st.dir, shot.file);
      if (!file || !fs.existsSync(file)) return json(res, 404, { error: 'No screenshot for this event.' });
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
      return fs.createReadStream(file).pipe(res);
    }

    if (req.method === 'GET' && p === '/api/web/frames') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
      const last = st.browser?.lastFrame;
      if (last) writeFrame(res, last.jpeg);
      frameClients.add(res);
      req.on('close', () => frameClients.delete(res));
      return;
    }

    if (req.method === 'GET' && p === '/api/sample') {
      if (!fs.existsSync(SAMPLE_FILE)) return json(res, 404, { error: 'The sample sheet is missing from the "Data Layer QA Sample" folder.' });
      return sendReport(res, SAMPLE_FILE);
    }

    if (req.method === 'GET' && p === '/api/sessions') return json(res, 200, { sessions: await listSessions() });

    if (req.method === 'GET' && p === '/api/web/checks') {
      const found = locateChrome(chromePath);
      // The Windows app replaces its own folder with each new version: there, only the downloaded copy is offered.
      const out = { extension: { dir: process.env.DLQA_PACKED ? null : EXTENSION_DIR.replace(/[\\/]$/, '') }, chrome: { ok: !!found, path: found, error: found ? null : (chromePath ? `Chrome was not found at "${chromePath}".` : 'Google Chrome was not found in the usual places. Install it, or start the tool with --chrome "<path to chrome.exe>".') } };
      // The address the tester is typing, checked with the same rule Start capture uses.
      const raw = url.searchParams.get('url');
      if (raw != null && raw.trim()) {
        try { out.url = { ok: true, value: cleanUrl(raw) }; } catch (e) { out.url = { ok: false, error: e.message }; }
      }
      return json(res, 200, out);
    }
    if (req.method === 'GET' && p === '/api/android/checks') {
      const pkg = (url.searchParams.get('pkg') || '').trim();
      // A half-typed package is simply not looked up yet (it only goes to adb once it is a package name).
      return json(res, 200, await androidChecks({ serial: url.searchParams.get('serial'), pkg: isPackageName(pkg) ? pkg : '', withList: url.searchParams.get('list') === '1' }));
    }

    if (req.method === 'GET' && p === '/api/report-settings') return json(res, 200, { settings: loadReportSettings(), defaults: cleanReportSettings() });

    if (req.method === 'GET' && p === '/api/report') {
      if (!st.spec) return json(res, 400, { error: 'Upload the QA sheet first.' });
      return sendReport(res, await buildReport(st));
    }

    // Report of any saved session, without opening it (the open session stays as it is).
    if (req.method === 'GET' && p === '/api/sessions/report') {
      const dir = sessionDir(url.searchParams.get('id'));
      if (dir === st.dir) save();
      return sendReport(res, await buildReport(dir === st.dir ? st : await loadSavedState(dir)));
    }

    // Google sends the browser back here after the tester allows (or cancels) the sign-in.
    if (req.method === 'GET' && p === '/api/google/callback') {
      let ok = true;
      let text;
      try {
        const email = await google.finishSignIn({ code: url.searchParams.get('code'), state: url.searchParams.get('state'), error: url.searchParams.get('error') });
        text = `Signed in to Google${email ? ` as ${email}` : ''}. You can close this tab and go back to DataLayer QA.`;
      } catch (e) { ok = false; text = e.message; }
      broadcast(); // the screen carries on with the send
      const safe = text.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
      res.writeHead(ok ? 200 : 400, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(`<!doctype html><meta charset="utf-8"><title>DataLayer QA · Google</title><body style="font:16px system-ui;margin:48px;max-width:560px"><h2>${ok ? 'Signed in' : 'Sign-in did not finish'}</h2><p>${safe}</p>${ok ? '<script>setTimeout(() => window.close(), 1500)</script>' : ''}</body>`);
    }
    if (req.method === 'GET' && p === '/api/google/access') {
      const sheet = sheetOf(googleDir(url.searchParams.get('id')));
      if (!sheet) return json(res, 400, { error: 'This session has not been sent to Google Sheets yet.' });
      return googleReply(res, async () => ({ access: await google.access(sheet.id) }));
    }

    if (req.method !== 'POST') return json(res, 404, { error: 'Not found' });

    if (p === '/api/spec') {
      const buf = await readBody(req);
      const name = cleanFileName(req.headers['x-filename']);
      if (req.headers['x-attach'] === '1' && st.stage) return attachSpec(res, buf, name);
      if (!buf.length) return json(res, 400, { error: 'The uploaded file is empty.' });
      const dir = newSessionDir();
      await fs.promises.writeFile(path.join(dir, 'spec.xlsx'), buf);
      try {
        const spec = await readSpec(path.join(dir, 'spec.xlsx'));
        stopCapture();
        const plat0 = req.headers['x-platform'];
        // Another platform than before: its app or site (st.pkg) doesn't carry over.
        if (plat0 && plat0 !== st.platform) st.pkg = '';
        Object.assign(st, {
          dir, specName: name, spec, groups: groupByEvent(spec.rows),
          session: new Session({ pkg: st.pkg || null }), ios: freshIos(), eventState: {}, eventMarks: {}, eventShots: {}, overrides: {}, fireOverrides: {}, chosen: {}, selected: null, sheetApplied: false,
        });
        st.selected = [...st.groups.keys()].find((n) => !isGlobalGroup(n) && !isUserPropsGroup(n)) ?? null;
        // iPhone / Website (sheet first): remember the platform chosen on the picker, so a reload keeps it.
        const plat = req.headers['x-platform'];
        if (plat === 'ios' || plat === 'web') { st.platform = plat; st.stage = null; }
        const fromSheet = applySheetStates(st);
        save();
        notify('ok', `Loaded "${name}": ${st.groups.size} events, ${spec.rows.filter((r) => r.param).length} parameters.${fromSheet ? ` ${fromSheet} event${fromSheet === 1 ? ' already has' : 's already have'} a result in the sheet and ${fromSheet === 1 ? 'is' : 'are'} marked Done (Reopen to test again).` : ''}`);
        return json(res, 200, { ok: true });
      } catch (e) {
        fs.rmSync(dir, { recursive: true, force: true });
        return json(res, 400, { error: `Could not read "${name}": ${e.message}` });
      }
    }

    if (p === '/api/shot-upload') {
      // A screenshot the tester adds from a file (iPhone: taken on the phone). Body = the image itself.
      // For one fire (x-occ-id), or for an event that never fired (x-event).
      const event = headerEvent(req);
      const id = Number(req.headers['x-occ-id']);
      if (event) {
        if (!st.groups?.has(event)) return json(res, 400, { error: `Unknown event "${event}".` });
      } else if (!st.dir || !occById(id)) return json(res, 400, { error: 'That event is no longer in this session.' });
      const buf = await readBody(req);
      if (!buf.length) return json(res, 400, { error: 'The image is empty.' });
      if (!isPngOrJpeg(buf)) return json(res, 400, { error: 'Use a PNG or JPEG screenshot (iPhone screenshots are PNG; HEIC photos are not supported).' });
      let png;
      try {
        png = await (await loadSharp())(buf).rotate().png().toBuffer();
      } catch {
        return json(res, 400, { error: 'Could not read that image. Use a PNG or JPEG (iPhone screenshots are PNG; HEIC photos are not supported).' });
      }
      if (event) storeEventShot(event, png);
      else storeShot(id, png, 'manual');
      save();
      broadcast();
      return json(res, 200, { ok: true });
    }

    // ---------- Chrome extension (Website: "My Chrome (extension)") ----------
    // Only the extension may call these: Chrome sends Origin chrome-extension://<id> with its requests, which a web
    // page cannot fake, so no other site open in the tester's browser can feed pushes or pictures to the tool.
    if (p.startsWith('/api/ext/')) {
      if (!/^chrome-extension:\/\/[a-p]{32}$/.test(req.headers.origin || '')) return json(res, 403, { error: 'Only the DataLayer QA extension can send this.' });
      const raw = await readBody(req);
      if (!extensionLive()) return json(res, 409, { error: 'The tool is not capturing a website with the extension. Press Open site in the tool.' });
      if (p === '/api/ext/shot') {
        // The visible part of the site tab (PNG), for one event: automatic, or the tester's "Take screenshot".
        // x-event instead: the tester's screenshot for an event that never fired.
        const event = headerEvent(req);
        const id = Number(req.headers['x-occ-id']);
        if (event) {
          if (!st.groups?.has(event)) return json(res, 400, { error: `Unknown event "${event}".` });
        } else if (!Number.isFinite(id)) {
          // An older copy of the extension drops the event name of an event-level screenshot.
          return json(res, 400, { error: 'The DataLayer QA extension is out of date: reload it in chrome://extensions, then try again.' });
        } else if (!st.dir || !occById(id)) return json(res, 400, { error: 'That event is no longer in this session.' });
        let png;
        try { png = await (await loadSharp())(raw).png().toBuffer(); } catch { return json(res, 400, { error: 'Could not read the screenshot.' }); }
        if (event) storeEventShot(event, png);
        else {
          const manual = req.headers['x-shot-kind'] === 'manual';
          const mode = req.headers['x-shot-mode']; // Take screenshot ▾ Screen only / Screen + code
          storeShot(id, png, manual ? 'manual' : 'auto', manual && mode ? { mode } : null);
        }
        save();
        broadcast();
        return json(res, 200, { ok: true });
      }
      let b;
      try { b = JSON.parse(raw.toString() || '{}'); } catch { return json(res, 400, { error: 'Not JSON.' }); }
      if (p === '/api/ext/push') {
        // One dataLayer push, exactly as the tool's own Chrome reports it. shot: the event to screenshot now.
        if (!b.entry || typeof b.entry !== 'object') return json(res, 400, { error: 'No dataLayer push in the request.' });
        const occ = onPush({ entry: b.entry, layer: b.layer, url: b.url, title: b.title, ts: Number(b.ts) || Date.now(), top: b.top !== false });
        return json(res, 200, { ok: true, shot: needsShot(occ) ? occ.id : null });
      }
      if (p === '/api/ext/nav') {
        // The site tab's address and title, and (shortly after load) whether it has a dataLayer: the setup checklist.
        if (typeof b.url === 'string') st.web.url = b.url;
        if (typeof b.title === 'string') st.web.title = b.title;
        if (b.layer && typeof b.layer === 'object') {
          const containers = Array.isArray(b.layer.containers) ? b.layer.containers.map(String).slice(0, 20) : [];
          st.web.layer = { found: !!b.layer.found, length: Number(b.layer.length) || 0, containers, checked: true, url: st.web.url };
        }
        broadcast();
        return json(res, 200, { ok: true });
      }
      if (p === '/api/ext/login') {
        // Use My Chrome → back to the panel: the site's sign-in from the tester's Chrome, for the panel's Chrome.
        st.pendingLogin = takeLogin(b);
        return json(res, 200, { ok: true, cookies: st.pendingLogin.cookies.length, storage: Object.keys(st.pendingLogin.storage?.items ?? {}).length });
      }
      return json(res, 404, { error: 'Not found' });
    }

    const body = await readJson(req);
    if (p === '/api/report-settings') {
      // Empty body: back to the defaults.
      let settings;
      try { settings = saveReportSettings(body); } catch (e) { return json(res, 400, { error: e.message }); }
      broadcast(); // the Event status dropdown takes the new colours
      return json(res, 200, { settings });
    }
    if (p === '/api/google/connect') {
      // Google sends the browser back to this tool (loopback, allowed for Desktop-app clients).
      const m = /^(?:localhost|127\.0\.0\.1)(?::(\d+))?$/i.exec(req.headers.host ?? '');
      if (!m) return json(res, 400, { error: 'Open the tool at http://localhost to sign in with Google.' });
      return googleReply(res, async () => ({ url: google.authUrl(`http://127.0.0.1${m[1] ? `:${m[1]}` : ''}/api/google/callback`) }));
    }
    if (p === '/api/google/signout') {
      await google.signOut();
      broadcast();
      return json(res, 200, { ok: true });
    }
    if (p === '/api/google/send') {
      // id: a saved session from Sessions, sent without opening it (the open session stays as it is).
      const dir = googleDir(body.id);
      if (dir === st.dir ? !st.spec : !fs.existsSync(path.join(dir, 'spec.xlsx'))) return json(res, 400, { error: 'Upload the QA sheet first.' });
      const send = async (step = () => {}) => {
        const before = body.fresh ? null : sheetOf(dir); // fresh: the Sheet sent before is gone, make a new one
        step({ step: 'build' });
        if (dir === st.dir) save();
        const out = await buildReport(dir === st.dir ? st : await loadSavedState(dir));
        step({ step: before ? 'update' : 'upload' });
        const sheet = before ? await google.updateSheet(before.id, out) : await google.createSheet(out, path.basename(out, '.xlsx'));
        const saved = { id: sheet.id, url: sheet.url ?? before?.url, name: sheet.name ?? path.basename(out, '.xlsx'), sentAt: new Date().toISOString() };
        writeSheetOf(dir, saved);
        broadcast();
        return { sheet: saved, updated: !!before };
      };
      // The screen asks for the steps as they happen (one JSON line each), to show progress in the Sheet window.
      if (/application\/x-ndjson/.test(req.headers.accept ?? '')) {
        try { await google.check(); } catch (e) { return googleReply(res, () => { throw e; }); } // sign in: answered at once
        res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store' });
        const line = (o) => res.write(`${JSON.stringify(o)}\n`);
        try { line({ done: await send(line) }); } catch (e) {
          if (e instanceof GoogleError && e.code === 'needs_sign_in') broadcast();
          line({ error: e.message, code: e instanceof GoogleError ? e.code : null });
        }
        return res.end();
      }
      return googleReply(res, async () => {
        await google.check(); // answer "sign in" at once, while the browser still lets the screen open Google's page
        return send();
      });
    }
    if (p === '/api/google/unshare') {
      const sheet = sheetOf(googleDir(body.id));
      if (!sheet) return json(res, 400, { error: 'This session has not been sent to Google Sheets yet.' });
      return googleReply(res, async () => {
        await google.unshare(sheet.id, String(body.permissionId ?? ''));
        return { ok: true, access: await google.access(sheet.id) };
      });
    }
    if (p === '/api/google/share') {
      const sheet = sheetOf(googleDir(body.id));
      if (!sheet) return json(res, 400, { error: 'Send this session to Google Sheets first.' });
      return googleReply(res, async () => {
        if (body.anyone) {
          await google.share(sheet.id, { anyone: true });
          return { ok: true, shared: [], failed: [], access: await google.access(sheet.id) };
        }
        // people: [{ email, role }] (one email each); a single { email, role } still works.
        const people = (Array.isArray(body.people) ? body.people : [{ email: body.email, role: body.role }]).filter((x) => x && typeof x === 'object');
        if (people.length > 50) return { ok: false, shared: [], failed: [{ email: '', error: 'Share with at most 50 emails at a time.' }], access: await google.access(sheet.id) };
        if (!people.length) return { ok: false, shared: [], failed: [{ email: '', error: 'Add at least one email.' }], access: await google.access(sheet.id) };
        const shared = [];
        const failed = [];
        for (const p of people) { // one at a time: Google refuses bursts of sharing
          try { await google.share(sheet.id, { email: p.email, role: p.role }); shared.push({ email: String(p.email).trim(), role: p.role }); } catch (e) {
            if (!(e instanceof GoogleError) || e.code === 'needs_sign_in') throw e;
            failed.push({ email: String(p.email ?? '').trim(), role: p.role, error: e.message });
          }
        }
        return { ok: !failed.length, shared, failed, access: await google.access(sheet.id) };
      });
    }
    if (p === '/api/connect') return json(res, 200, { output: await createAdb({ adbPath }).connect(cleanAdbHost(body.host)) });
    if (p === '/api/pair') {
      const code = String(body.code ?? '').trim();
      if (!/^\d{6}$/.test(code)) throw new HttpError(400, 'Enter the 6-digit pairing code shown on the phone.');
      return json(res, 200, { output: await createAdb({ adbPath }).pair(cleanAdbHost(body.host), code) });
    }
    if (p === '/api/start') { await startCapture(body); return json(res, 200, { ok: true }); }
    if (p === '/api/restart') {
      // Start over from the platform choice. The old session folder stays resumable (one with no sheet and no events is removed).
      stopCapture();
      save();
      dropEmptySession();
      resetState();
      notify('ok', 'Debugging restarted. Choose what to debug.');
      return json(res, 200, { ok: true });
    }
    if (p === '/api/change-app') {
      if (!st.stage || !['android', 'ios'].includes(st.platform)) throw new Error('Change app is for Android and iPhone sessions.');
      startOverForApp();
      notify('ok', st.platform === 'ios'
        ? 'Choose the app to test in step 4. The proxy is still running; the previous session is kept in Sessions.'
        : 'Choose the device and the app to debug. The previous session is kept in Sessions.');
      return json(res, 200, { ok: true });
    }
    if (p === '/api/platform') {
      // A new session starts at the platform's setup step (the sheet comes after the phone or site is connected).
      if (!['android', 'ios', 'web'].includes(body.platform)) throw new Error('Choose Android, iOS or Website.');
      stopCapture();
      save();
      dropEmptySession();
      resetState();
      st.platform = body.platform;
      st.stage = 'setup';
      st.dir = newSessionDir();
      save();
      broadcast();
      return json(res, 200, { ok: true });
    }
    if (p === '/api/stage') { setStage(body.stage); return json(res, 200, { ok: true }); }
    if (p === '/api/spec/keep') {
      // Sheet step: drop the rejected upload and go on with the sheet that is loaded.
      if (!st.spec) throw new Error('No sheet is loaded yet. Upload the QA sheet.');
      st.sheetRejected = null;
      save();
      broadcast();
      return json(res, 200, { ok: true });
    }
    if (p === '/api/sessions/open') {
      const dir = sessionDir(body.id);
      if (dir === st.dir) return json(res, 200, { ok: true });
      stopCapture();
      save();
      resetState();
      try {
        await resume(dir);
      } catch (e) {
        resetState();
        broadcast();
        throw new Error(`Could not open session ${body.id}: ${e.message}`);
      }
      notify('ok', `Opened session "${st.specName}". ${st.platform === 'web' ? 'Press Start capture to open the website' : 'Connect the phone and press Start capture'} to continue.`);
      return json(res, 200, { ok: true });
    }
    if (p === '/api/sessions/delete') {
      // { id } for one session, { ids: [...] } for several. Nothing is deleted if any id is invalid or open.
      const ids = Array.isArray(body.ids) ? body.ids : [body.id];
      if (!ids.length) throw new Error('No sessions selected.');
      if (ids.length > 500) throw new Error('Delete at most 500 sessions at a time.');
      const dirs = ids.map((id) => sessionDir(id));
      if (dirs.includes(st.dir)) throw new Error('This session is open. Restart or open another session first.');
      for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
      return json(res, 200, { ok: true, deleted: dirs.length });
    }
    if (p === '/api/ios/app') { selectApp(body.pkg); return json(res, 200, { ok: true }); }
    if (p === '/api/ios/hosts') { setIosHosts(body.hosts ?? ''); return json(res, 200, { ok: true }); }
    if (p === '/api/ios/device') { selectDevice(String(body.ip ?? '')); return json(res, 200, { ok: true }); }
    if (p === '/api/stop') { stopCapture(); save(); notify('ok', 'Capture stopped.'); return json(res, 200, { ok: true }); }
    if (p === '/api/event') { eventAction(body.name, body.action); return json(res, 200, { ok: true }); }
    if (p === '/api/shot-layout') {
      // { id, mode: 'code' | 'screen', items: [indices] }: how this fire's screenshot goes in the report.
      const occ = occById(Number(body.id));
      if (!occ) throw new Error('That event is no longer in this session.');
      if (occ.shot?.kind !== 'manual') throw new Error('Take a screenshot of this table first.');
      assertOpen(occ.name);
      const layout = normalizeLayout(body, occ);
      if (!layout) throw new Error('Choose "Screen only" or "Screen + code".');
      occ.shot.layout = layout;
      save();
      broadcast();
      return json(res, 200, { ok: true, layout });
    }
    if (p === '/api/choose') {
      if (!st.groups?.has(body.name)) throw new Error(`Unknown event "${body.name}".`);
      assertOpen(body.name);
      if (body.id == null) delete st.chosen[body.name];
      else {
        const id = Number(body.id);
        if (!Number.isInteger(id) || !occById(id)) throw new Error('That table is no longer in this session.');
        st.chosen[body.name] = id;
      }
      save();
      broadcast();
      return json(res, 200, { ok: true });
    }
    if (p === '/api/override') {
      // { row, status: 'Passed' } | { row, status: 'Failed', note } | { row } to undo
      // With occ (an occurrence id), the mark applies to that fire only; without, to the row as a whole.
      // With event (a name) instead of row, it is the tester's call on the event as a whole.
      const perFire = body.occ != null;
      const perEvent = body.event != null;
      if (body.note != null && String(body.note).length > 2000) throw new Error('The note is too long (2000 characters at most).');
      if (perFire && !(Number.isInteger(Number(body.occ)) && occById(Number(body.occ)))) throw new Error('That table is no longer in this session.');
      if (!perEvent && !st.spec?.rows.some((r) => r.row === Number(body.row))) throw new Error('That row is not in the QA sheet.');
      if (perEvent && !st.groups?.has(body.event)) throw new Error(`Unknown event "${body.event}".`);
      if (perEvent) {
        // The Event status: any of EVENT_STATUSES with an optional auditor's note; no status = clear it.
        // Not Applicable / Not Tested close the event at once (every row of it goes into the report with that status).
        assertOpen(body.event);
        const note = String(body.note ?? '').trim();
        if (WHOLE_EVENT[body.status]) {
          st.eventMarks[body.event] = { status: body.status, note };
          eventAction(body.event, WHOLE_EVENT[body.status]);
          return json(res, 200, { ok: true });
        }
        if (EVENT_STATUSES.includes(body.status)) st.eventMarks[body.event] = { status: body.status, note };
        else delete st.eventMarks[body.event];
        save();
        broadcast();
        return json(res, 200, { ok: true });
      }
      // A fire mark belongs to the event that owns the row (a "User Properties" fire carries another event's id).
      assertOpen(perEvent ? body.event : eventOfRow(body.row));
      const target = perEvent ? st.eventMarks : perFire ? (st.fireOverrides[body.occ] ??= {}) : st.overrides;
      const key = perEvent ? body.event : body.row;
      if (body.status === 'Passed') target[key] = { status: 'Passed' };
      // A parameter the developer can't provide (agreed with the team).
      else if (body.status === NOT_APPLICABLE) target[key] = { status: NOT_APPLICABLE };
      else if (body.status === 'Failed') {
        const note = String(body.note ?? '').trim();
        if (!note) throw new Error('Write a short note explaining why this failed.');
        target[key] = { status: 'Failed', note };
      } else delete target[key];
      if (perFire) {
        delete st.overrides[body.row]; // retire any shared mark older sessions stored for this row
        if (!Object.keys(st.fireOverrides[body.occ]).length) delete st.fireOverrides[body.occ];
      }
      save();
      broadcast();
      return json(res, 200, { ok: true });
    }
    if (p === '/api/web/input') {
      const b = browserNeeded();
      if (body.type === 'text' && String(body.text ?? '').length > 10000) throw new Error('Paste at most 10,000 characters at a time.');
      if (body.clickCount != null) body.clickCount = Math.min(3, Math.max(1, Number(body.clickCount) || 1));
      // { type: 'mouse', action: 'down'|'up'|'move', x, y, button, clickCount } | { type: 'wheel', x, y, dx, dy }
      // | { type: 'key', action: 'down'|'up', key, ctrl, meta, alt } | { type: 'text', text }
      // | { type: 'select', index } (the panel's dropdown list: index picked, or null when closed)
      await queueInput(() => {
        switch (body.type) {
          case 'select':
            st.web.select = null;
            broadcast();
            return b.pickSelect(body.index);
          case 'mouse': return b.mouse({ ...body, type: body.action });
          case 'wheel': return b.wheel(body);
          case 'key': return b.key({ ...body, type: body.action });
          case 'text': return b.text(body.text);
          default: throw new Error(`Unknown input "${body.type}".`);
        }
      });
      return json(res, 200, { ok: true });
    }
    if (p === '/api/web/nav') {
      const b = browserNeeded();
      switch (body.action) {
        case 'goto': await b.goto(cleanUrl(body.url)); break;
        case 'back': await b.back(); break;
        case 'forward': await b.forward(); break;
        case 'reload': await b.reload(); break;
        case 'newVisitor': await b.newVisitor(); notify('ok', 'Cookies and site storage cleared: the page reloaded as a first-time visitor.'); break;
        default: throw new Error(`Unknown action "${body.action}".`);
      }
      return json(res, 200, { ok: true });
    }
    if (p === '/api/web/mode') {
      // Panel ↔ extension: capture moves to the other browser on the current page (the panel's Chrome keeps its own profile).
      if (st.platform !== 'web') throw new Error('Choose Website and press Start capture first.');
      const here = st.browser && !st.browser.closed ? st.browser.url : extensionLive() ? st.web.url : null;
      const start = st.webUrl;
      // Back to the panel from the tester's Chrome: their sign-in (sent by the extension just before) comes along.
      const pending = st.pendingLogin;
      st.pendingLogin = null;
      const login = body.mode === 'embedded' && pending && Date.now() - pending.at < LOGIN_FRESH_MS ? pending : null;
      await startWebCapture({ url: here && /^https?:/.test(here) ? here : start, mode: body.mode, login });
      st.webUrl = start || st.webUrl;
      save();
      return json(res, 200, { ok: true });
    }
    if (p === '/api/shot') {
      if (st.platform === 'ios') throw new Error('On iPhone, take the screenshot on the phone and use "Add screenshot" (or drop or paste it on the table).');
      if (!st.capturing) throw new Error(st.platform === 'web' ? 'Start capture first, so the website is open.' : 'Start capture first, so the tool is connected to the phone.');
      // { id }: for one fire; { event }: for an event that never fired (the screen where it should have).
      const event = body.event != null ? String(body.event) : null;
      const id = Number(body.id);
      if (event != null) {
        if (!st.groups?.has(event)) throw new Error(`Unknown event "${event}".`);
      } else if (!occById(id)) throw new Error('That event is no longer in this session.');
      if (extensionLive()) throw new Error('The site is open in your Chrome: the extension takes this screenshot. Reload this page if the button did not work.');
      const png = await captureScreen({ fullPage: !!body.fullPage });
      if (event != null) storeEventShot(event, png);
      else storeShot(id, png, 'manual', body.layout);
      save();
      broadcast();
      return json(res, 200, { ok: true });
    }
    return json(res, 404, { error: 'Not found' });
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      // A bug (not a message for the tester) is logged here and answered 500; every other error is the tester's to fix.
      const bug = e instanceof TypeError || e instanceof ReferenceError || e instanceof RangeError;
      if (bug) console.error(`${req.method} ${req.url}:`, e);
      if (!res.headersSent) json(res, e.status ?? (bug ? 500 : 400), { error: bug ? `Something went wrong in the tool: ${e.message}` : e.message });
      else res.end();
    });
  });
  server.on('close', () => { stopCapture(); save(); });

  return {
    server,
    state: st,
    async init() { if (resumeDir) await resume(resumeDir); },
    shutdown() { stopCapture(); save(); for (const res of clients) res.end(); for (const res of frameClients) res.end(); return st.browserClosing; },
    feedLine: onLine, // used by tests
    feedUpload: onUpload, // used by tests: ({ host, body, client })
    feedClient: onClient, // used by tests: a device's IP making a request through the proxy
    feedPush: onPush, // used by tests: ({ entry, url, title, ts, top })
    clientCount: () => clients.size, // screens connected (the app window closing is noticed from this)
    whenShotsDone: () => new Promise((r) => { const t = setInterval(() => { if (!shotJob) { clearInterval(t); r(); } }, 10); }),
  };
}
