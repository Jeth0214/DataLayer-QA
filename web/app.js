// DataLayer QA — tester screen. State comes from the local server via Server-Sent Events.
const $ = (sel) => document.querySelector(sel);
/** Sets an element's HTML only when it changed: an update with nothing new leaves the page (hover, focus, scroll) alone. */
const lastHtml = new WeakMap();
function setHtml(el, html) {
  if (!el || (lastHtml.get(el) === html && el.innerHTML)) return;
  el.innerHTML = html;
  lastHtml.set(el, html);
}
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

let S = null;                   // latest server snapshot
const checks = {};              // event -> Set of ticked trigger step indexes (local only)
const drafts = {};              // sheet row -> unsaved failure note
const openPayloads = new Set(); // occurrence ids whose event data is expanded
const openShots = new Set();    // Website: occurrence ids whose screenshot panel is open (hidden by default)
const occToggled = new Map();   // occurrence id -> open? (only once the tester toggles it; otherwise only the latest fire is open)
const nodeState = new Map();    // "<occId>|<column>|<path>" -> open?  (event data tree)
const expandAll = {};           // occId -> true (expand all) | false (collapse all), until a node is toggled
let editing = null;             // "<occurrenceId>:<row>" whose "Mark failed" editor is open
let markMenu = null;            // "<occurrenceId>:<row>" whose Mark As ⋮ menu is open (Website)
let lastMessageAt = 0;

// ---------- server calls ----------
async function post(path, body) {
  const res = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `Request failed (${res.status})`), { code: data.code, status: res.status });
  return data;
}

/** Fades the message out, then hides it. */
function hideMessage() {
  const el = $('#message');
  if (el.hidden) return;
  el.classList.add('leaving');
  clearTimeout(hideMessage.t);
  hideMessage.t = setTimeout(() => { el.hidden = true; el.classList.remove('leaving'); }, reducedMotion.matches ? 0 : 200);
}

function showMessage(text, type = 'ok') {
  const el = $('#message');
  clearTimeout(hideMessage.t);
  el.textContent = text;
  el.className = `message ${type === 'error' ? 'error' : type === 'warn' ? 'warn' : ''}`;
  el.hidden = false;
  // Re-open as a popover so it lands on top of any dialog that is open (top layer, newest on top).
  try { if (el.matches(':popover-open')) el.hidePopover(); el.showPopover(); } catch { /* no popover support: stays a fixed box */ }
  clearTimeout(showMessage.t);
  if (type === 'ok') showMessage.t = setTimeout(hideMessage, 6000);
}

// The control the tester just used (button, submit, radio). run() shows it as busy while its work runs and ignores
// a second press meanwhile, so every action gets a spinner without each handler managing one.
let trigger = null;
let pressId = 0; // one per press: several run() calls from the same press all go ahead
function pickTrigger(e) {
  const el = e.type === 'submit' ? (e.submitter ?? e.target.querySelector('[type=submit]')) : e.target.closest?.('button, .btn, [role="button"], input[type="radio"], input[type="checkbox"], .sess');
  if (trigger?.el === el && trigger.type !== e.type) return; // the click and change of one press
  const t = el ? { el, id: ++pressId, type: e.type } : null;
  trigger = t;
  setTimeout(() => { if (trigger === t) trigger = null; }, 0);
}
for (const type of ['click', 'submit', 'change']) document.addEventListener(type, pickTrigger, true);
const busyTarget = (el) => (el.matches('input') ? el.closest('label') ?? el : el);
function setBusy(el, on) {
  const t = busyTarget(el);
  t.classList.toggle('busy', on);
  t.toggleAttribute('aria-busy', on);
}

const runningPress = new WeakMap(); // control -> { id, n }: its press still being worked on, and how many run() calls
/** fn, called once typing pauses for ms. */
const debounce = (fn, ms) => { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; };

async function run(fn, press = trigger) {
  const el = press?.el;
  const cur = el && runningPress.get(el);
  if (cur && cur.id !== press.id) return; // still working on the last press
  if (el) {
    if (cur) cur.n++;
    // Quick actions finish before the spinner shows, so it never flickers.
    else runningPress.set(el, { id: press.id, n: 1, timer: setTimeout(() => setBusy(el, true), 150) });
  }
  try { await fn(); } catch (e) { showMessage(e.message, e.warn ? 'warn' : 'error'); } finally {
    const r = el && runningPress.get(el);
    if (r && --r.n === 0) { clearTimeout(r.timer); runningPress.delete(el); setBusy(el, false); }
  }
}

// ---------- input checks ----------
// A field with data-rule="<name>" is checked as the tester types (once it has shown an error) and when it loses
// focus; its form is not sent while a field is wrong. The message shows under the field, not as a toast.
const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const HOST = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i;
const RULES = {
  ip: (v) => (/^[\d.]+$/.test(v) ? IPV4.test(v) : HOST.test(v)) || 'Enter the IP address shown on the phone, e.g. 192.168.1.50.',
  port: (v) => (/^\d{1,5}$/.test(v) && +v >= 1 && +v <= 65535) || 'Enter the port shown on the phone (1–65535).',
  code6: (v) => /^\d{6}$/.test(v) || 'Enter the 6-digit pairing code shown on the phone.',
  bundle: (v) => /^[A-Za-z0-9][\w-]*(\.[\w-]+)+$/.test(v) || 'Enter a bundle ID such as sa.com.company.app.',
  hosts: (v) => v.split(/[\s,;]+/).filter(Boolean).every((h) => HOST.test(h.replace(/^https?:\/\//i, '').replace(/[/:].*$/, ''))) || 'Enter host names such as sgtm.company.com, separated by commas.',
  fontSize: (v) => (/^\d+$/.test(v) && +v >= 6 && +v <= 36) || 'Use a size from 6 to 36, or leave it empty to match the sheet.',
  address: (v) => !/\s/.test(v) || 'An address has no spaces, e.g. https://www.company.com/page.',
};
/** Shows (msg) or clears (null) a field's error under it. */
function fieldError(input, msg) {
  const box = input.closest('label') ?? input.parentElement;
  let el = box.querySelector(':scope > .field-error');
  if (!msg) { input.removeAttribute('aria-invalid'); el?.remove(); return; }
  input.setAttribute('aria-invalid', 'true');
  if (!el) { el = document.createElement('span'); el.className = 'field-error'; el.setAttribute('role', 'alert'); box.append(el); }
  el.textContent = msg;
}
/** Checks a data-rule field; empty fields pass unless required. Returns whether it is fine. */
function checkField(input) {
  const v = input.value.trim();
  const verdict = !v ? (input.required ? 'This is needed.' : true) : RULES[input.dataset.rule]?.(v) ?? true;
  fieldError(input, verdict === true ? null : verdict);
  return verdict === true;
}
document.addEventListener('input', (e) => {
  if (!e.target.hasAttribute?.('aria-invalid')) return;
  if (e.target.dataset.rule) checkField(e.target);
  else fieldError(e.target, null); // a field checked by its own handler: the error goes once the tester edits it
});
document.addEventListener('focusout', (e) => { if (e.target.dataset?.rule && e.target.value.trim()) checkField(e.target); });
document.addEventListener('submit', (e) => {
  if (e.submitter?.formNoValidate || e.submitter?.value === 'cancel') return;
  const bad = [...e.target.querySelectorAll('[data-rule]')].filter((i) => !i.closest('[hidden]') && !checkField(i));
  if (!bad.length) return;
  e.preventDefault();
  e.stopImmediatePropagation(); // the form's own handler never sends it
  bad[0].focus();
}, true);

$('#message').addEventListener('click', hideMessage);
$('#message').title = 'Click to close';

// ---------- layout ----------
// The header wraps on narrow windows: the sticky columns under it (--top-h in style.css) follow its real height.
{
  const top = document.querySelector('.top');
  if (top && 'ResizeObserver' in window) {
    new ResizeObserver(() => document.documentElement.style.setProperty('--top-h', `${top.offsetHeight}px`)).observe(top);
  }
}

// ---------- theme ----------
// One sun/moon button. Until the tester picks a theme, the page follows Windows (dark system → dark).
const SUN_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>';
const MOON_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>';
const systemDark = matchMedia('(prefers-color-scheme: dark)');
const currentTheme = () => document.documentElement.dataset.theme || (systemDark.matches ? 'dark' : 'light');
function paintThemeButton() {
  const dark = currentTheme() === 'dark';
  const btn = $('#btn-theme');
  btn.innerHTML = dark ? SUN_ICON : MOON_ICON; // shows what a click switches to
  btn.title = dark ? 'Switch to light theme' : 'Switch to dark theme';
  btn.setAttribute('aria-label', btn.title);
}
$('#btn-theme').addEventListener('click', () => {
  const next = currentTheme() === 'dark' ? 'light' : 'dark';
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem('qa-theme', next); } catch { /* storage blocked: still applies for this visit */ }
  paintThemeButton();
});
systemDark.addEventListener('change', paintThemeButton);
paintThemeButton();

// ---------- intro: welcome screen + platform picker ----------
// Every load opens on the welcome screen. It shows real progress (server connected, illustration ready) and then
// "Start Debugging": that goes to the platform picker, or straight to the workspace if a sheet is already loaded.
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Resolves once the server's state matches (the snapshot arrives a moment after a POST), or after `ms` anyway. */
async function until(pred, ms = 3000) {
  const end = Date.now() + ms;
  while (!pred() && Date.now() < end) await sleep(30);
}
let introScreen = 'splash'; // 'splash' | 'picker' | 'app'
let gotFirstSnapshot;
const firstSnapshot = new Promise((r) => { gotFirstSnapshot = r; });

/** Shows `next` with an animated hand-over: a View Transition where supported, CSS classes otherwise. */
function goTo(next) {
  if (next === introScreen) return;
  const prev = introScreen;
  introScreen = next;
  const apply = () => {
    $('#splash').hidden = next !== 'splash';
    $('#picker').hidden = next !== 'picker';
    document.body.classList.toggle('intro-active', next !== 'app');
    if (next === 'app') window.scrollTo(0, 0);
  };
  const focusNext = () => {
    if (next === 'picker') $('#picker-title').focus({ preventScroll: true }); // keyboard users Tab straight into the cards
    else if (next === 'splash' && !$('#btn-start-debug').hidden) $('#btn-start-debug').focus({ preventScroll: true });
  };
  if (reducedMotion.matches) { apply(); focusNext(); return; }
  if (document.startViewTransition) {
    document.startViewTransition(apply).finished.then(focusNext, focusNext);
    return;
  }
  const out = prev === 'app' ? null : $(`#${prev}`);
  const show = () => {
    out?.classList.remove('screen-out');
    apply();
    const el = next === 'app' ? document.body : $(`#${next}`);
    const cls = next === 'app' ? 'app-in' : 'screen-in';
    el.classList.remove(cls);
    void el.offsetWidth; // restart the animation
    el.classList.add(cls);
    if (next === 'app') setTimeout(() => document.body.classList.remove('app-in'), 900);
    focusNext();
  };
  if (out) { out.classList.add('screen-out'); setTimeout(show, 340); } else show();
}

function introProgress(pct, text, waiting = false) {
  if (pct != null) {
    $('#intro-bar').style.width = `${pct}%`;
    $('#intro-progress').setAttribute('aria-valuenow', String(pct));
  }
  if (text) {
    const st = $('#intro-status');
    st.textContent = text;
    st.classList.toggle('waiting', waiting);
  }
}

(async function runSplash() {
  const started = performance.now();
  let pct = 12;
  introProgress(pct, 'Connecting to the QA tool…');
  const step = (by, text) => { pct = Math.min(95, pct + by); introProgress(pct, text); };
  // The illustration shown for the current theme (the other one is display:none).
  const art = [...document.querySelectorAll('.intro-art')].find((img) => getComputedStyle(img).display !== 'none');
  const artReady = (art?.decode ? art.decode() : Promise.resolve()).catch(() => {}).then(() => step(30, null));
  const slow = setTimeout(() => introProgress(null, 'Waiting for the QA tool… is it still running? Start DataLayer-QA.exe again if it was closed.', true), 8000);
  await firstSnapshot;
  clearTimeout(slow);
  step(45, 'Connected. Getting the workspace ready…');
  await artReady;
  const left = 1600 - (performance.now() - started); // let the intro animation play out
  if (left > 0 && !reducedMotion.matches) await sleep(left);
  introProgress(100, S?.specName ? `Ready: ${S.specName}` : 'Ready');
  await sleep(reducedMotion.matches ? 0 : 450);
  $('#intro-progress').classList.add('leaving');
  const btn = $('#btn-start-debug');
  btn.hidden = false;
  if (introScreen === 'splash') btn.focus({ preventScroll: true });
  setTimeout(() => { $('#intro-progress').hidden = true; }, 400);
})();

$('#btn-start-debug').addEventListener('click', () => goTo(S?.specName || S?.stage ? 'app' : 'picker'));
$('#picker-back').addEventListener('click', () => goTo('splash'));
document.addEventListener('keydown', (e) => {
  if (introScreen === 'picker' && e.key === 'Escape') goTo('splash');
});
for (const card of document.querySelectorAll('[data-pick]')) {
  card.addEventListener('click', async () => {
    if (introScreen !== 'picker' || document.querySelector('[data-pick].picked')) return; // one pick at a time
    const pick = card.dataset.pick;
    card.classList.add('picked');
    const slow = setTimeout(() => card.classList.add('loading'), 300); // a spinner if the new session is slow to start
    try {
      // A new session that starts on the platform's setup step.
      resetLocalState();
      resetSetupFields();
      await post('/api/platform', { platform: pick });
      await until(() => S?.stage === 'setup' && S.platform === pick);
      if (!reducedMotion.matches) await sleep(220);
      goTo('app');
      render();
    } catch (err) {
      showMessage(err.message, 'error');
    } finally {
      clearTimeout(slow);
      setTimeout(() => card.classList.remove('picked', 'loading'), 600);
    }
  });
}

// ---------- report settings ----------
// Font and QA Status colours of the downloaded report. Saved on the server, used for every report.
const RS_STATUSES = ['Passed', 'Partial Passed', 'Partial Failed', 'Failed', 'Not Applicable', 'Not Tested'];
const RS_FALLBACK = { fill: 'FFFFFFFF', font: 'FF000000' }; // starting colours when a status gets one for the first time
const toHex = (a) => `#${String(a || '').slice(-6).toLowerCase()}`;
const toArgb = (hex) => `FF${hex.replace('#', '').toUpperCase()}`;
let rsDefaults = null;

function rsFill(settings) {
  const fonts = [...$('#rs-font').options].map((o) => o.value);
  const name = settings.fontName ?? '';
  const known = fonts.includes(name) && name !== '__custom';
  $('#rs-font').value = known ? name : '__custom';
  $('#rs-font-custom').value = known ? '' : name;
  $('#rs-font-custom-wrap').hidden = known;
  $('#rs-size').value = settings.fontSize ?? '';
  $('#rs-color-rows').innerHTML = RS_STATUSES.map((s) => {
    const c = settings.colors?.[s];
    const on = !!c;
    const { fill, font } = c ?? rsDefaults?.colors?.[s] ?? RS_FALLBACK;
    return `<div class="rs-row" data-status="${esc(s)}">
      <label class="rs-name"><input type="checkbox" class="rs-on"${on ? ' checked' : ''}${s === 'Not Tested' ? '' : ' hidden'}> ${esc(s)}</label>
      <input type="color" class="rs-fill" value="${toHex(fill)}" aria-label="${esc(s)} cell colour"${on ? '' : ' disabled'}>
      <input type="color" class="rs-text" value="${toHex(font)}" aria-label="${esc(s)} text colour"${on ? '' : ' disabled'}>
      <span class="rs-preview">${esc(s)}</span>
    </div>`;
  }).join('');
  rsPreview();
}

function rsPreview() {
  const font = $('#rs-font').value === '__custom' ? $('#rs-font-custom').value.trim() : $('#rs-font').value;
  for (const row of document.querySelectorAll('.rs-row')) {
    const on = row.querySelector('.rs-on').checked || row.dataset.status !== 'Not Tested';
    row.querySelector('.rs-fill').disabled = !on;
    row.querySelector('.rs-text').disabled = !on;
    const p = row.querySelector('.rs-preview');
    p.style.background = on ? row.querySelector('.rs-fill').value : '';
    p.style.color = on ? row.querySelector('.rs-text').value : '';
    p.classList.toggle('off', !on);
    p.style.fontFamily = font ? `"${font.replace(/"/g, '')}", var(--sans)` : '';
  }
}

function rsRead() {
  const custom = $('#rs-font').value === '__custom';
  const colors = {};
  for (const row of document.querySelectorAll('.rs-row')) {
    const on = row.dataset.status !== 'Not Tested' || row.querySelector('.rs-on').checked;
    colors[row.dataset.status] = on ? { fill: toArgb(row.querySelector('.rs-fill').value), font: toArgb(row.querySelector('.rs-text').value) } : null;
  }
  return { fontName: custom ? $('#rs-font-custom').value.trim() : $('#rs-font').value, fontSize: $('#rs-size').value || null, colors };
}

$('#btn-report-settings').addEventListener('click', () => run(async () => {
  const res = await fetch('/api/report-settings');
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Could not load the report settings');
  rsDefaults = data.defaults;
  rsFill(data.settings);
  $('#report-settings').showModal();
}));
$('#rs-font').addEventListener('change', () => {
  $('#rs-font-custom-wrap').hidden = $('#rs-font').value !== '__custom';
  if (!$('#rs-font-custom-wrap').hidden) $('#rs-font-custom').focus();
  rsPreview();
});
$('#rs-form').addEventListener('input', rsPreview);
$('#rs-reset').addEventListener('click', () => { if (rsDefaults) rsFill(rsDefaults); });
$('#rs-form').addEventListener('submit', (e) => {
  if (e.submitter?.value !== 'save') return; // Cancel just closes
  e.preventDefault();
  run(async () => {
    const values = rsRead();
    if ($('#rs-font').value === '__custom' && !values.fontName) {
      fieldError($('#rs-font-custom'), 'Type a font name, or pick one from the list.');
      $('#rs-font-custom').focus();
      return;
    }
    await post('/api/report-settings', values);
    $('#report-settings').close();
    showMessage('Report settings saved. They apply to the next report you download.');
  });
});

// ---------- local state ----------
/** Forget what this page remembers about the previous sheet (ticked steps, open panels, drafts…). */
function resetLocalState() {
  for (const o of [checks, drafts, expandAll]) for (const k of Object.keys(o)) delete o[k];
  openPayloads.clear();
  openShots.clear();
  occToggled.clear();
  nodeState.clear();
  editing = null;
  markMenu = null;
  doneWarning = null;
}

// ---------- confirmation modal ----------
/** Asks before something hard to undo. Resolves true on OK; Cancel, Esc and the backdrop resolve false. */
function confirmModal({ title, text, ok, danger = false }) {
  const dlg = $('#confirm-dialog');
  $('#confirm-title').textContent = title;
  $('#confirm-text').textContent = text;
  const okBtn = $('#confirm-ok');
  okBtn.textContent = ok;
  okBtn.className = `btn ${danger ? 'danger-solid' : 'primary'}`;
  dlg.returnValue = '';
  dlg.showModal();
  return new Promise((resolve) => dlg.addEventListener('close', () => resolve(dlg.returnValue === 'ok'), { once: true }));
}

// ---------- event notes modal ----------
/** The auditor's notes on an event. Resolves the new text on Save; null on Cancel / Esc (or always, read-only). */
function noteModal({ event, status, note = '', readOnly = false }) {
  const dlg = $('#note-dialog');
  $('#note-title').textContent = `${readOnly ? 'Notes' : note ? 'Edit note' : 'Add notes'} · ${event}`;
  $('#note-status').innerHTML = statusChip(status);
  const box = $('#note-text');
  box.value = note;
  box.readOnly = readOnly;
  $('#note-save').hidden = readOnly;
  $('#note-cancel').textContent = readOnly ? 'Close' : 'Cancel';
  dlg.returnValue = '';
  dlg.showModal();
  if (!readOnly) { box.focus(); box.setSelectionRange(box.value.length, box.value.length); }
  return new Promise((resolve) => dlg.addEventListener('close', () => resolve(dlg.returnValue === 'ok' ? box.value.trim() : null), { once: true }));
}
// Ctrl/Cmd+Enter saves.
$('#note-text').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.target.readOnly) { e.preventDefault(); $('#note-dialog').close('ok'); }
});

// ---------- change platform ----------
// Stops capture and starts over from the platform choice. The old session stays in sessions/.
$('#btn-restart').addEventListener('click', () => run(async () => {
  const yes = await confirmModal({
    title: 'Change platform?',
    text: 'Capture stops and every platform starts again from the first step: Android, iOS and Website. This session is kept and can be opened again from Sessions.',
    ok: 'Change platform', danger: true,
  });
  if (!yes) return;
  await post('/api/restart');
  resetLocalState();
  resetSetupFields(); // a fresh start: the tester enters the package or site again
  goTo('picker');
}));

// ---------- sessions off-canvas ----------
const sessionsPanel = $('#sessions-panel');
const TRASH_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3"/></svg>';
const DOWNLOAD_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12M7 10l5 5 5-5"/><path d="M4 19h16"/></svg>';
const SHARE_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="18" cy="5" r="2.5"/><circle cx="6" cy="12" r="2.5"/><circle cx="18" cy="19" r="2.5"/><path d="M8.2 10.8l7.6-4.4M8.2 13.2l7.6 4.4"/></svg>';
let sessionsCache = [];
const selected = new Set(); // ids ticked for bulk delete
const OPEN_SESSION_TIP = 'This session is open. Restart or open another session first.';

/** Each platform's icon and colour, taken from its card on the platform choice so they always match. */
const PLATFORM_LOOK = Object.fromEntries(['android', 'ios', 'web'].map((p) => {
  const card = document.querySelector(`[data-pick="${p}"]`);
  return [p, { icon: card.querySelector('.plat-icon svg').outerHTML, tone: card.style.getPropertyValue('--tone').trim(), name: card.querySelector('.plat-name').textContent.trim() }];
}));
const fmtSize = (b) => (b >= 1024 ** 3 ? `${(b / 1024 ** 3).toFixed(1)} GB` : b >= 1024 ** 2 ? `${(b / 1024 ** 2).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`);
const fmtWhen = (iso) => new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });

async function loadSessions() {
  const res = await fetch('/api/sessions');
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Could not list the sessions');
  sessionsCache = data.sessions;
  const total = sessionsCache.reduce((n, x) => n + x.sizeBytes, 0);
  $('#sessions-note').textContent = sessionsCache.length
    ? `${sessionsCache.length} saved · ${fmtSize(total)} on disk. Click one to open it.`
    : `Saved in ${S?.sessionsDir ?? 'the sessions folder'}. Click one to open it.`;
  $('#sessions-list').innerHTML = sessionsCache.length ? sessionsCache.map((x) => {
    const progress = x.total != null ? `${x.done}/${x.total} done` : `${x.done} done`;
    const plat = PLATFORM_LOOK[x.platform] ? x.platform : 'android';
    const look = PLATFORM_LOOK[plat];
    const meta = [x.pkg || (x.platform === 'web' ? 'no website yet' : 'no package yet'), progress, `${x.events} event${x.events === 1 ? '' : 's'}`, fmtSize(x.sizeBytes)];
    return `<li class="sess${x.current ? ' current' : ''}" data-sess="${esc(x.id)}" tabindex="0" role="button" style="--tone:${look.tone}"
        aria-label="${x.current ? 'Current session' : 'Open session'}: ${look.name}, ${esc(x.specName ?? '')} from ${esc(fmtWhen(x.startedAt))}">
      <input type="checkbox" class="sess-check" data-check="${esc(x.id)}" ${x.current ? `disabled title="${OPEN_SESSION_TIP}"` : 'title="Select for delete"'} aria-label="Select session">
      <span class="sess-plat" title="${look.name}">${look.icon}</span>
      <div class="sess-main">
        <div class="sess-when"><span class="sess-plat-name">${look.name}</span>${esc(fmtWhen(x.startedAt))}${x.current ? '<span class="sess-tag cur">Current</span>' : ''}${x.hasReport ? '<span class="sess-tag rep">Report</span>' : ''}${x.googleSheet ? `<span class="sess-tag gs" title="Sent to Google Sheets ${esc(fmtWhen(x.googleSheet.sentAt))}">Google Sheet</span>` : ''}</div>
        <div class="sess-sheet" title="${esc(x.specName ?? '')}">${esc(x.specName ?? 'Untitled sheet')}</div>
        <div class="sess-meta" title="${esc(meta.join(' · '))}">${esc(meta.join(' · '))}</div>
      </div>
      <span class="sess-actions">
        <button type="button" class="icon-btn" data-dl="${esc(x.id)}" title="Download this session's report" aria-label="Download report">${DOWNLOAD_ICON}</button>
        ${S?.google?.configured ? `<button type="button" class="icon-btn" data-gs="${esc(x.id)}" title="${x.googleSheet ? 'Share this session\'s Google Sheet' : 'Send this session\'s report to Google Sheets and share it'}" aria-label="Share Google Sheet">${SHARE_ICON}</button>` : ''}
        <button type="button" class="icon-btn danger" data-del="${esc(x.id)}" ${x.current ? `disabled title="${OPEN_SESSION_TIP}"` : 'title="Delete this session"'} aria-label="Delete session">${TRASH_ICON}</button>
      </span>
    </li>`;
  }).join('') : '<li class="empty">No saved sessions yet.</li>';
  // Keep only selections that still exist and can be deleted.
  const selectable = new Set(sessionsCache.filter((x) => !x.current).map((x) => x.id));
  for (const id of [...selected]) if (!selectable.has(id)) selected.delete(id);
  $('#sessions-bar').hidden = !sessionsCache.length;
  syncSelection();
}

/** Reflects `selected` in the row checkboxes, the Select all box, the count and the bulk button. */
function syncSelection() {
  const boxes = [...document.querySelectorAll('#sessions-list .sess-check:not(:disabled)')];
  for (const b of boxes) b.checked = selected.has(b.dataset.check);
  const all = $('#sessions-all');
  const n = selected.size;
  all.disabled = !boxes.length;
  all.checked = boxes.length > 0 && n === boxes.length;
  all.indeterminate = n > 0 && n < boxes.length;
  $('#sessions-selcount').textContent = n ? `${n} selected` : '';
  $('#sessions-del-selected').disabled = !n;
}

$('#sessions-all').addEventListener('change', (e) => {
  selected.clear();
  if (e.target.checked) sessionsCache.filter((x) => !x.current).forEach((x) => selected.add(x.id));
  syncSelection();
});

$('#sessions-del-selected').addEventListener('click', () => run(async () => {
  const ids = [...selected];
  if (!ids.length) return;
  const size = sessionsCache.filter((x) => selected.has(x.id)).reduce((t, x) => t + x.sizeBytes, 0);
  const many = ids.length > 1;
  const yes = await confirmModal({
    title: `Delete ${ids.length} session${many ? 's' : ''}?`,
    text: `The selected session${many ? 's' : ''}, with ${many ? 'their' : 'its'} sheet copies, captured events, screenshots and reports (${fmtSize(size)}), are removed from disk. This can't be undone.`,
    ok: 'Delete', danger: true,
  });
  if (!yes) return;
  await post('/api/sessions/delete', { ids });
  selected.clear();
  showMessage(`${ids.length} session${many ? 's' : ''} deleted.`);
  await loadSessions();
}));

$('#btn-sessions').addEventListener('click', () => run(async () => {
  $('#sessions-list').innerHTML = '<li class="empty">Loading…</li>';
  selected.clear();
  $('#sessions-bar').hidden = true;
  sessionsPanel.showModal();
  await loadSessions();
}));
$('#sessions-close').addEventListener('click', () => sessionsPanel.close());
// Click on the backdrop (outside the panel) closes it.
sessionsPanel.addEventListener('click', (e) => { if (e.target === sessionsPanel) sessionsPanel.close(); });

async function openSession(id) {
  const x = sessionsCache.find((s) => s.id === id);
  if (!x || x.current) { sessionsPanel.close(); return; }
  if (S?.capturing && !(await confirmModal({
    title: 'Open another session?',
    text: 'Capture stops. The current session is saved and can be opened again from Sessions.',
    ok: 'Open session',
  }))) return;
  await post('/api/sessions/open', { id });
  resetLocalState();
  resetSetupFields(); // refilled from the session (package, site)
  sessionsPanel.close();
}

async function deleteSession(id) {
  const x = sessionsCache.find((s) => s.id === id);
  if (!x) return;
  const yes = await confirmModal({
    title: 'Delete this session?',
    text: `"${x.specName ?? 'Untitled sheet'}" from ${fmtWhen(x.startedAt)}: its sheet copy, captured events, screenshots and report (${fmtSize(x.sizeBytes)}) are removed from disk. This can't be undone.`,
    ok: 'Delete', danger: true,
  });
  if (!yes) return;
  await post('/api/sessions/delete', { id });
  showMessage('Session deleted.');
  await loadSessions();
}

/** Report of a saved session without opening it: the current session stays as it is. */
async function downloadSessionReport(id, btn) {
  if (btn.disabled) return;
  btn.disabled = true;
  btn.classList.add('busy');
  try {
    const name = await downloadReport(`/api/sessions/report?id=${encodeURIComponent(id)}`);
    showMessage(`Report downloaded: ${name}.`);
    await loadSessions(); // shows the "Report" tag
  } finally {
    btn.disabled = false;
    btn.classList.remove('busy');
  }
}

/** Share icon: a session already sent opens its Sheet window; otherwise its report is sent first. The open session stays as it is. */
async function shareSessionSheet(id, btn) {
  if (btn.disabled) return;
  const x = sessionsCache.find((s) => s.id === id);
  if (x?.googleSheet) { await openSheetDialog(x.googleSheet, id); return; }
  await sendSessionToSheets(id); // the window shows the progress; the list gets the "Google Sheet" tag when done
}

$('#sessions-list').addEventListener('click', (e) => {
  const check = e.target.closest('[data-check]');
  if (check) {
    if (!check.disabled) {
      if (check.checked) selected.add(check.dataset.check); else selected.delete(check.dataset.check);
      syncSelection();
    }
    return; // ticking a box never opens the session
  }
  const dl = e.target.closest('[data-dl]');
  if (dl) { run(() => downloadSessionReport(dl.dataset.dl, dl)); return; }
  const gs = e.target.closest('[data-gs]');
  if (gs) { run(() => shareSessionSheet(gs.dataset.gs, gs)); return; }
  const del = e.target.closest('[data-del]');
  if (del) { run(() => deleteSession(del.dataset.del)); return; }
  const row = e.target.closest('[data-sess]');
  if (row) run(() => openSession(row.dataset.sess));
});
$('#sessions-list').addEventListener('keydown', (e) => {
  const row = e.target.closest('[data-sess]');
  if (row && e.target === row && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); run(() => openSession(row.dataset.sess)); }
});

// ---------- iOS: Connect iPhone (the iPhone's Wi-Fi proxy) ----------
const ago = (ms) => { const s = Math.round((Date.now() - ms) / 1000); return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`; };
const is = { busy: false };
const iosAddr = () => ({ ip: S.ios?.addresses?.[0] ?? 'no network found', port: S.ios?.port ?? 8888 });
const iosRunning = () => !!(S?.platform === 'ios' && S.capturing && S.ios?.running);
const tick = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';

async function startIosProxy() {
  is.busy = true;
  renderIos();
  try {
    await post('/api/start', { platform: 'ios' }); // the app is chosen in step 4; hosts are kept by the server
  } finally {
    is.busy = false;
    renderIos();
  }
}

/** Step 4: the app to test. Switching after events were captured removes them, so ask first. */
async function chooseApp(pkg) {
  const n = S.totalCaptured ?? 0;
  const press = trigger;
  if (S.pkg && pkg !== S.pkg && n && !(await confirmModal({
    title: `Test ${pkg} instead?`,
    text: `The ${n} event${n === 1 ? '' : 's'} captured from ${S.pkg} will be removed from this session.`,
    ok: 'Switch app', danger: true,
  }))) {
    renderIosSetup();
    return;
  }
  run(async () => { await post('/api/ios/app', { pkg }); $('#is-pkg').value = ''; }, press);
}

/** Status strip above the events while testing, and the Connect iPhone step (unless setup: false, when the caller draws it). */
function renderIos({ setup = true } = {}) {
  const ios = S.ios ?? {};
  const { ip, port } = iosAddr();
  const flow = inStagedFlow();
  // Status strip (testing).
  const bar = $('#ios-bar');
  bar.hidden = !(S.capturing && S.platform === 'ios') || (flow && S.stage !== 'testing');
  if (!bar.hidden) {
    $('#ios-bar-addr').textContent = `${ip}:${port}`;
    let status;
    let state;
    if (ios.tlsErrorAt && (!ios.lastUploadAt || ios.tlsErrorAt > ios.lastUploadAt) && (!ios.tlsOkAt || ios.tlsErrorAt > ios.tlsOkAt)) {
      state = 'bad';
      status = `The iPhone refused the certificate (${ago(ios.tlsErrorAt)}). Press Setup and check step 3.`;
    } else if (!ios.uploads) {
      state = 'wait';
      status = 'Waiting for the first Firebase upload. Open the app on the iPhone; send it to the background once to make it upload.';
    } else {
      state = 'ok';
      status = `${ios.uploads} upload${ios.uploads === 1 ? '' : 's'} read · last ${ago(ios.lastUploadAt)}`;
    }
    $('#ios-bar-status').textContent = status;
    $('#ios-dot').className = `ios-dot ${state}`;
  }
  if (setup && flow && S.platform === 'ios' && S.stage === 'setup') renderIosSetup();
}

function renderIosSetup() {
  const ios = S.ios ?? {};
  const { ip, port } = iosAddr();
  const live = iosRunning();
  // Hosts field (step 4): the proxy's list, until the tester edits it.
  const hostsIn = $('#is-hosts');
  if (!hostsIn.dataset.touched && document.activeElement !== hostsIn) {
    hostsIn.value = (ios.hosts ?? []).join(', ');
    if (ios.hosts?.length) $('#is-advanced').open = true;
  }
  const apps = ios.apps ?? [];

  // Start / Stop
  const btn = $('#is-start');
  btn.querySelector('span').textContent = is.busy ? 'Starting…' : !live ? 'Start proxy' : 'Restart proxy';
  btn.disabled = is.busy;
  btn.classList.toggle('primary', !live);
  $('#is-stop').hidden = !live;
  $('#is-live').hidden = !live;
  if (live) $('#is-live-text').textContent = `Proxy running · ${ip}:${port}`;

  // 2. Wi-Fi proxy
  $('#is-proxy-block').hidden = !live;
  $('#is-ip').textContent = ip;
  $('#is-port').textContent = port;
  for (const el of document.querySelectorAll('.is-ip-inline')) el.textContent = ip;
  for (const el of document.querySelectorAll('.is-port-inline')) el.textContent = port;
  $('#is-other-ips').textContent = ios.addresses?.length > 1 ? `Not working? This computer also has ${ios.addresses.slice(1).join(', ')}` : '';
  // A Public network: firewalls (Windows, Norton, …) usually block the iPhone. Gone once the iPhone gets through.
  const netWarn = $('#is-net-warn');
  const pub = ios.network?.category === 'Public' && !ios.phoneSeenAt;
  netWarn.hidden = !pub;
  if (pub) {
    const net = esc(ios.network.name);
    netWarn.innerHTML = `<span>⚠</span><span><b>This computer's network “${net}” is set to Public.</b> Firewalls (Windows, Norton and other antivirus) usually block the iPhone from connecting on Public networks. `
      + `Fix: on this computer, <b>Settings → Network &amp; internet → Wi-Fi → ${net} → Network profile type → Private</b>. `
      + `With Norton, also <b>Norton → Settings → Firewall → General Settings → Network Trust</b> → set this network to <b>Private</b>.</span>`;
  }
  const phone = $('#is-phone-sig');
  phone.className = `sig ${ios.phoneSeenAt ? 'ok' : 'wait'}`;
  phone.innerHTML = ios.phoneSeenAt
    ? `${tick}<span><b>The iPhone is using the proxy</b> · ${esc(ios.phoneIp)} · ${ago(ios.phoneSeenAt)}</span>`
    : '<span class="spin"></span><span>Waiting for the iPhone… Save the proxy on it, then open any app or web page.</span>';

  // More than one device on the proxy: pick the one to capture (the first one is, until another is picked).
  const devs = live ? (ios.devices ?? []) : [];
  const pick = $('#is-devices');
  pick.hidden = devs.length < 2;
  if (devs.length > 1 && !pick.contains(document.activeElement)) {
    pick.innerHTML = `<div class="devices-head">${devs.length} devices are using the proxy. Only the selected one is captured; the others' traffic passes through unread.</div>`
      + devs.map((d) => {
        const on = d.ip === ios.deviceIp;
        const ignored = !on && d.ignored ? ` · ${d.ignored} upload${d.ignored === 1 ? '' : 's'} ignored` : '';
        return `<label class="device${on ? ' on' : ''}"><input type="radio" name="is-device" value="${esc(d.ip)}"${on ? ' checked' : ''}>`
          + `<span><b>${esc(d.model ?? 'Model not known yet')}</b> · ${esc(d.ip)} · seen ${ago(d.lastSeenAt)}${ignored}</span>`
          + `${on ? '<span class="tag">CAPTURING</span>' : ''}</label>`;
      }).join('')
      + (devs.some((d) => !d.model) ? '<div class="muted small">A device’s model shows after its first Firebase upload. Not sure which is which? Check the IP on the iPhone: Settings → Wi-Fi → ⓘ.</div>' : '');
  }

  // 3. Certificate
  // qa.cert exists only through the proxy: the step stays hidden until the iPhone has reached it (step 2), so a proxy
  // problem isn't mistaken for a certificate problem. Already fetched or trusted counts as reached.
  const reached = !!(ios.phoneSeenAt || ios.certPageAt || ios.certDownloadAt || ios.tlsOkAt);
  $('#is-cert-block').hidden = !live || !reached;
  for (const el of document.querySelectorAll('.cert-host')) el.textContent = ios.certHost ?? 'qa.cert';
  const refused = !!(ios.tlsErrorAt && (!ios.tlsOkAt || ios.tlsErrorAt > ios.tlsOkAt));
  const trusted = !!ios.tlsOkAt && !refused;
  const steps = [
    { ok: !!ios.certPageAt || trusted, html: 'Open <b>http://qa.cert</b> in <b>Safari</b> (not Chrome).' },
    { ok: !!ios.certDownloadAt || trusted, html: 'Tap <b>1. Install certificate</b>, then <b>Allow</b>.' },
    { ok: trusted, html: '<b>Settings → General → VPN &amp; Device Management</b> → <b>DataLayer QA Proxy CA</b> → <b>Install</b>.' },
    { ok: trusted, html: '<b>Settings → General → About → Certificate Trust Settings</b> → turn on <b>DataLayer QA Proxy CA</b>.' },
    { ok: trusted, html: 'Back on the qa.cert page, tap <b>2. Test the certificate</b>. It should say <b>Certificate trusted</b>.' },
  ];
  $('#is-cert-steps').innerHTML = steps.map((s, i) => `<li class="${s.ok ? 'ok' : ''}"><span class="ck">${s.ok ? tick : i + 1}</span><span>${s.html}</span></li>`).join('');
  const ref = $('#is-cert-refused');
  ref.hidden = !refused;
  if (refused) ref.innerHTML = `<span>✗</span><span>The iPhone refused the certificate for <b>${esc(ios.tlsHost)}</b> (${ago(ios.tlsErrorAt)}). Install it, then turn it on in <b>Certificate Trust Settings</b> (steps 3 and 4).</span>`;

  // 4. Choose the app (left) | sites the iPhone opened (right). Like step 3: once the iPhone has reached the proxy.
  $('#is-app-block').hidden = !live || !(reached || ios.sites?.length || apps.length);
  const chosen = S.pkg || '';
  // Locked once the QA sheet is in use with events from it (the server refuses a switch then).
  const locked = !!(S.specName && chosen && S.totalCaptured);
  const appList = $('#is-apps');
  if (!appList.contains(document.activeElement)) {
    const rows = [...apps];
    if (chosen && !rows.some((a) => a.id === chosen)) rows.unshift({ id: chosen, uploads: 0, lastAt: null }); // typed: no upload yet
    appList.innerHTML = rows.length
      ? rows.map((a) => {
        const on = a.id === chosen;
        return `<label class="app${on ? ' on' : ''}${locked ? ' locked' : ''}"><input type="radio" name="is-app" value="${esc(a.id)}"${on ? ' checked' : ''}${locked ? ' disabled' : ''}>`
          + `<span><code>${esc(a.id)}</code><br><span class="muted small">${a.uploads ? `${a.uploads} upload${a.uploads === 1 ? '' : 's'} · last ${ago(a.lastAt)}` : 'No upload yet'}</span></span>`
          + `${on ? '<span class="tag">TESTING</span>' : ''}</label>`;
      }).join('')
      : `<div class="empty">${live ? '<span class="spin"></span>' : ''}<span>No app has uploaded yet. Use the app on the iPhone, then send it to the background: iOS uploads in batches.</span></div>`;
  }
  const lock = $('#is-app-lock');
  lock.hidden = !locked;
  if (locked) lock.textContent = `This session tests ${chosen} with the QA sheet. To test another app, start a new session.`;
  $('#is-pkg-form').hidden = locked;

  // Sites the iPhone opened (diagnostics), analytics-looking ones first.
  const sites = [...(ios.sites ?? [])].sort((a, b) => (b.read - a.read) || (b.analytics - a.analytics) || (b.count - a.count));
  $('#ios-sites-count').textContent = `(${sites.length})`;
  $('#ios-sites-list').innerHTML = sites.length
    ? sites.map((s) => `<li class="${s.analytics ? 'likely' : ''}">
        <code>${esc(s.host)}</code> <span class="muted">×${s.count}</span>
        ${s.read ? '<span class="tag-read">reading</span>' : `${s.analytics ? '<span class="tag-likely">looks like analytics</span>' : ''}<button type="button" class="link-btn" data-act="read-host" data-host="${esc(s.host)}">Read this host</button>`}
      </li>`).join('')
    : '<li class="muted">None yet. Once the iPhone uses the proxy, every site it opens is listed here.</li>';

  // Checklist
  const current = chosen ? apps.find((a) => a.id === chosen) : null;
  const items = [
    { ok: live, label: 'Proxy running', detail: live ? `${ip}:${port}` : 'Press Start proxy' },
    { ok: !!ios.phoneSeenAt, label: 'iPhone connected through the proxy',
      detail: ios.phoneSeenAt ? `${ios.phoneIp} · ${ago(ios.phoneSeenAt)}` : live ? 'Set the Wi-Fi proxy on the iPhone (step 2)' : 'After the proxy starts' },
    { ok: trusted, label: 'Certificate trusted',
      detail: trusted ? `Checked ${ago(ios.tlsOkAt)}` : refused ? 'Refused: turn it on in Certificate Trust Settings' : ios.certDownloadAt ? 'Install it and turn on trust, then Test the certificate' : !live ? 'After the proxy starts' : reached ? 'Open http://qa.cert in Safari (step 3)' : 'After the iPhone connects (step 2)' },
    // Required: the app to test is chosen (step 4) and already sends to Firebase, before the QA sheet.
    { ok: !!current, label: 'App chosen and sending',
      detail: current ? `${chosen} · ${current.uploads} upload${current.uploads === 1 ? '' : 's'} · last ${ago(current.lastAt)}`
        : chosen ? `${chosen}: no upload yet. Use the app, then send it to the background`
          : !live ? 'After the certificate is trusted'
            : apps.length ? 'Choose the app to test (step 4)' : 'Use the app, then send it to the background: iOS uploads in batches' },
  ];
  renderChecklist('#is-checks', items, live);
  const required = items.every((x) => x.ok);
  $('#is-continue').disabled = !required;
  $('#is-continue-text').textContent = `Continue: ${S.specName && !S.sheetReview ? 'start testing' : S.specName ? 'QA sheet' : 'upload the QA sheet'}`;
  $('#is-continue-hint').textContent = required ? 'Uploads are coming in. You’re ready.'
    : !items.slice(0, 3).every((x) => x.ok) ? 'Finish the steps on the left to continue.'
      : apps.length && !chosen ? 'Choose the app to test in step 4.'
        : 'Waiting for the app’s first Firebase upload. Use the app, then send it to the background: iOS sends events in batches.';
}

$('#is-hosts').addEventListener('input', (e) => { e.target.dataset.touched = '1'; });
$('#is-apps').addEventListener('change', (e) => {
  if (e.target.name !== 'is-app') return;
  e.target.blur(); // let the list redraw with the new choice
  chooseApp(e.target.value);
});
$('#is-pkg-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const pkg = $('#is-pkg').value.trim();
  if (pkg) chooseApp(pkg);
});
$('#is-hosts-form').addEventListener('submit', (e) => {
  e.preventDefault();
  run(async () => {
    await post('/api/ios/hosts', { hosts: $('#is-hosts').value });
    delete $('#is-hosts').dataset.touched;
    const n = $('#is-hosts').value.split(/[\s,;]+/).filter(Boolean).length;
    showMessage(n ? `Reading ${n} extra host${n === 1 ? '' : 's'} from now on.` : "Only Firebase's own upload hosts are read.");
  });
});
$('#is-form').addEventListener('submit', (e) => {
  e.preventDefault();
  run(() => startIosProxy());
});
$('#is-stop').addEventListener('click', () => run(() => post('/api/stop')));
$('#is-continue').addEventListener('click', () => run(() => setStage(S.specName && !S.sheetReview ? 'testing' : 'sheet')));
$('#is-copy').addEventListener('click', () => run(async () => {
  const { ip, port } = iosAddr();
  await navigator.clipboard.writeText(`${ip}:${port}`);
  showMessage(`Copied ${ip}:${port}`);
}));
$('#is-devices').addEventListener('change', (e) => {
  if (e.target.name !== 'is-device') return;
  e.target.blur(); // let the list redraw with the new choice
  run(() => post('/api/ios/device', { ip: e.target.value }));
});
$('#btn-ios-stop').addEventListener('click', () => run(() => post('/api/stop')));
$('#btn-ios-help').addEventListener('click', () => run(() => setStage('setup')));
// Keep "… ago" fresh between updates.
setInterval(() => { if (S?.capturing && S.platform === 'ios') renderIos(); if (S?.capturing && S.platform === 'web') renderWeb(); }, 5000);

// ---------- the Chrome extension (Website: "My Chrome (extension)") ----------
// The extension's bridge.js runs on this page: it says hello (with its version), and answers each request with a
// reply carrying the request's id. It is only there when this page is open in the Chrome the extension is in.
// Just after an install the bridge may not reach this open page (Chrome adds content scripts only to pages loaded
// from then on, and the extension's own "add it to open tabs" can fail in the tool's app window). So while waiting,
// a hidden frame (/ext-probe.html) is reloaded too: a frame loaded after the install always gets the bridge, and it
// then carries the messages instead (ext.via). A bridge on this page itself is preferred whenever it says hello.
const ext = { installed: false, version: null, via: null }; // via: the window whose bridge answers
const extWaiting = new Map();
let extSeq = 0;
const EXT_MISSING = 'The DataLayer QA extension is not in this Chrome. Install it (see "Ready to test?"), and open this tool in that same Chrome.';
let extProbe = null; // the hidden probe frame, while it is waiting or carrying the messages
const toExt = (msg) => (ext.via ?? window).postMessage(msg, location.origin);
function dropExtProbe() { extProbe?.remove(); extProbe = null; }
window.addEventListener('message', (e) => {
  if (e.origin !== location.origin || e.data?.source !== 'qa-ext') return;
  const fromProbe = !!extProbe && e.source === extProbe.contentWindow;
  if (e.source !== window && !fromProbe) return;
  const m = e.data;
  if (m.type === 'hello') {
    const first = !ext.installed;
    if (!fromProbe) { ext.via = window; dropExtProbe(); } // this page's own bridge: the probe isn't needed
    else if (ext.via !== window) ext.via = e.source;
    else return; // this page's bridge already answers
    Object.assign(ext, { installed: true, version: m.version ?? null });
    if (first && S) render();
    extDialogFound();
    return;
  }
  if (fromProbe !== (ext.via !== window)) return; // a reply from the channel not in use

  const w = m.type === 'reply' && extWaiting.get(m.id);
  if (!w) return;
  extWaiting.delete(m.id);
  clearTimeout(w.timer);
  if (m.ok) w.resolve(m);
  else w.reject(new Error(m.error || 'The extension could not do that.'));
});
window.postMessage({ source: 'qa-tool', type: 'ping' }, location.origin); // in case its hello came before this script
// While My Chrome (extension) is chosen and the extension hasn't answered, ask again every 2 s, and reload the probe
// frame: once it is installed (or reloaded) one of them answers, without this page being reloaded.
let extPingTimer = null;
function extPinging(on) {
  if (on && !extPingTimer) {
    const tick = () => {
      window.postMessage({ source: 'qa-tool', type: 'ping' }, location.origin);
      if (ext.installed) return; // (the install dialog pings on, for an update; the probe is for a first install)
      if (!extProbe) {
        extProbe = document.createElement('iframe');
        extProbe.hidden = true;
        extProbe.setAttribute('aria-hidden', 'true');
        extProbe.tabIndex = -1;
        extProbe.src = '/ext-probe.html';
        document.body.append(extProbe);
      } else extProbe.contentWindow?.location.reload();
    };
    tick();
    extPingTimer = setInterval(tick, 2000);
  } else if (!on && extPingTimer) {
    clearInterval(extPingTimer);
    extPingTimer = null;
    if (ext.via === window || !ext.installed) dropExtProbe(); // keep it only while it carries the messages
  }
}

// ---------- installing the extension (guided) ----------
/** The extension this tool ships: an older one that says hello is shown as needing an update. */
const EXT_VERSION = '1.3.2';
/** A key the site pushed as undefined (JSON would drop it), as the page hook sends it. Same as src/dataLayer.js. */
const UNDEFINED_VALUE = '__qa_undefined__';
function openExtDialog() {
  $('#ext-status').className = 'ext-status';
  $('#ext-status').innerHTML = '<span class="spin"></span> Waiting for the extension…';
  extPinging(true);
  $('#ext-dialog').showModal();
}
/** The extension answered: tick the dialog, then close it. */
function extDialogFound() {
  const dlg = $('#ext-dialog');
  if (!dlg.open) return;
  const old = ext.version && ext.version.localeCompare(EXT_VERSION, 'en', { numeric: true }) < 0;
  $('#ext-status').className = `ext-status ${old ? 'warn' : 'ok'}`;
  $('#ext-status').textContent = old
    ? `Found version ${ext.version}, but this tool needs ${EXT_VERSION}: download it again, unzip it over the old folder and press the reload icon on the extension.`
    : `✓ Installed${ext.version ? ` (version ${ext.version})` : ''}. You can open the site now.`;
  if (!old) setTimeout(() => { if (dlg.open) dlg.close(); }, 1200);
}
$('#ext-close').addEventListener('click', () => $('#ext-dialog').close());
$('#ext-copy').addEventListener('click', () => run(async () => {
  await navigator.clipboard.writeText('chrome://extensions');
  showMessage('Copied. Paste it in a Chrome window\'s address bar and press Enter.');
}));
document.addEventListener('click', (e) => {
  if (e.target.closest('#ws-why-install, [data-ext-guide]')) openExtDialog();
  else if (e.target.closest('#ws-why-inside')) {
    ws.mode = 'embedded';
    if (onWebNow() && S.web.mode !== ws.mode) switchBrowser(ws.mode);
    renderWebSetup();
  }
});
function extCall(type, data = {}, ms = 20000) {
  if (!ext.installed) return Promise.reject(new Error(EXT_MISSING));
  return new Promise((resolve, reject) => {
    const id = ++extSeq;
    const timer = setTimeout(() => {
      extWaiting.delete(id);
      reject(new Error('The DataLayer QA extension did not answer. Reload this page, or reload the extension in chrome://extensions.'));
    }, ms);
    extWaiting.set(id, { resolve, reject, timer });
    toExt({ source: 'qa-tool', type, id, data });
  });
}
/** Capture in the tester's Chrome: the extension hooks the site and opens it in a new tab. */
const extStart = (url) => extCall('start', { url, server: location.origin });
const extMode = () => S?.platform === 'web' && S.web?.mode === 'extension';
/** Stop capture (the extension then stops hooking the site: see the snapshot handler). */
const stopWeb = () => run(() => post('/api/stop'));
$('#br-ext-open').addEventListener('click', () => run(() => extCall('open')));

// ---------- Website (a Chrome the tool runs) ----------
$('#btn-web-stop').addEventListener('click', stopWeb);
// Change site: back to the Open site step, with a New website field to start over on another site.
$('#btn-web-setup').addEventListener('click', () => run(async () => {
  ws.changing = true;
  $('#ws-new-url').value = '';
  Object.assign(ws, { newUrl: null, newFor: null });
  await setStage('setup');
  setTimeout(() => $('#ws-new-url').focus(), 50);
}));

const webNav = (action, extra = {}) => run(() => post('/api/web/nav', { action, ...extra }));
$('#br-back').addEventListener('click', () => webNav('back'));
$('#br-forward').addEventListener('click', () => webNav('forward'));
$('#br-reload').addEventListener('click', () => webNav('reload'));
$('#br-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const url = $('#br-url').value.trim();
  if (!url) return;
  $('#br-url').blur();
  webNav('goto', { url });
  $('#br-screen').focus({ preventScroll: true });
});
$('#br-visitor').addEventListener('click', () => run(async () => {
  const yes = await confirmModal({
    title: 'Start as a new visitor?',
    text: 'Cookies and this site\'s storage are cleared and the page reloads, so the site sees a first-time, signed-out visitor. Captured events are kept.',
    ok: 'Clear and reload',
  });
  if (yes) await post('/api/web/nav', { action: 'newVisitor' });
}));
/** Inside the tool ↔ My Chrome (extension): capture moves to the other browser, on the current page. */
const switchBrowser = (mode, btn) => run(async () => {
  if (mode === 'extension' && !ext.installed) throw new Error(EXT_MISSING);
  const label = btn?.textContent;
  if (btn) { btn.disabled = true; btn.textContent = 'Switching…'; }
  const here = /^https?:/.test(S.web?.url ?? '') ? S.web.url : S.web?.startUrl;
  let loginProblem = null;
  try {
    // Back from the tester's Chrome: its sign-in for the site goes to the tool first, so the panel is signed in too.
    if (mode === 'embedded' && extMode() && ext.installed) {
      try { await extCall('login', {}, 15000); } catch (e) { loginProblem = e.message; }
    }
    await post('/api/web/mode', { mode });
    // To the extension: it opens the same page in the tester's Chrome. (Away from it, the snapshot handler stops it.)
    if (mode === 'extension') await extStart(here);
    if (loginProblem) {
      const old = /No answer from the extension/.test(loginProblem);
      showMessage(old
        ? 'Your Chrome\'s sign-in did not come along: the DataLayer QA extension is out of date. Reload it in chrome://extensions (Download extension if it is older than 1.2.0), then switch again.'
        : `Your Chrome's sign-in did not come along: ${loginProblem}`, 'warn');
    }
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = label; }
  }
});
$('#br-to-ext').addEventListener('click', (e) => switchBrowser('extension', e.currentTarget));
$('#br-to-panel').addEventListener('click', (e) => switchBrowser('embedded', e.currentTarget));

// Mouse, wheel and keys on the streamed page go to Chrome, one at a time and in order.
const brScreen = $('#br-screen');
const brImg = $('#br-img');
let inputChain = Promise.resolve();
let lastInputError = 0;
function sendInput(body) {
  inputChain = inputChain.then(async () => {
    const res = await fetch('/api/web/input', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    if (!res.ok && Date.now() - lastInputError > 5000) {
      lastInputError = Date.now();
      const data = await res.json().catch(() => ({}));
      showMessage(data.error || 'The website did not take that input.', 'error');
    }
  }).catch(() => {});
}
/** Where the pointer is on the page, as 0–1 of its width and height. */
const pagePoint = (e) => {
  const r = brImg.getBoundingClientRect();
  return { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height };
};
const BUTTONS = ['left', 'middle', 'right'];
let pressed = false; // a button went down on the page and hasn't come up yet
brImg.addEventListener('mousedown', (e) => {
  e.preventDefault();
  brScreen.focus({ preventScroll: true });
  // A dropdown list is open: a click elsewhere on the page closes it (and does nothing else, like in Chrome).
  if (selectOpen()) { closeSelect(null); return; }
  const r = brScreen.getBoundingClientRect();
  lastDownAt = { left: e.clientX - r.left - brScreen.clientLeft + brScreen.scrollLeft, top: e.clientY - r.top - brScreen.clientTop + brScreen.scrollTop };
  pressed = true;
  sendInput({ type: 'mouse', action: 'down', ...pagePoint(e), button: BUTTONS[e.button] ?? 'left', clickCount: e.detail || 1 });
});
// Released anywhere (also outside the picture, e.g. after dragging a slider): the page gets the mouse up.
window.addEventListener('mouseup', (e) => {
  if (!pressed || !frameStream) return;
  pressed = false;
  sendInput({ type: 'mouse', action: 'up', ...pagePoint(e), button: BUTTONS[e.button] ?? 'left', clickCount: e.detail || 1 });
});
// Moves are sent at most every 50 ms (enough for hover menus), only the latest one.
let moveTimer = null;
let lastMove = null;
brImg.addEventListener('mousemove', (e) => {
  lastMove = pagePoint(e);
  if (moveTimer) return;
  moveTimer = setTimeout(() => { moveTimer = null; if (lastMove) sendInput({ type: 'mouse', action: 'move', ...lastMove }); lastMove = null; }, 50);
});
brImg.addEventListener('contextmenu', (e) => e.preventDefault());
brImg.addEventListener('dragstart', (e) => e.preventDefault());
// Wheel: added up over 50 ms, then sent as one scroll.
let wheel = null;
brImg.addEventListener('wheel', (e) => {
  e.preventDefault();
  const k = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? 800 : 1;
  if (!wheel) {
    wheel = { ...pagePoint(e), dx: 0, dy: 0 };
    setTimeout(() => { const w = wheel; wheel = null; sendInput({ type: 'wheel', ...w }); }, 50);
  }
  wheel.dx += e.deltaX * k;
  wheel.dy += e.deltaY * k;
}, { passive: false });
brScreen.addEventListener('focus', () => brScreen.classList.add('focused'));
brScreen.addEventListener('blur', () => brScreen.classList.remove('focused'));
const sendKey = (action) => (e) => {
  if (e.target !== brScreen) return;
  if (selectOpen()) { e.preventDefault(); e.stopPropagation(); if (action === 'down') selectKey(e); return; }
  // Ctrl+V / Cmd+V: let the browser fire "paste", which sends the clipboard text below.
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'v') return;
  e.preventDefault();
  e.stopPropagation();
  sendInput({ type: 'key', action, key: e.key, ctrl: e.ctrlKey, meta: e.metaKey, alt: e.altKey });
};
brScreen.addEventListener('keydown', sendKey('down'));
brScreen.addEventListener('keyup', sendKey('up'));
brScreen.addEventListener('paste', (e) => {
  e.preventDefault();
  e.stopPropagation(); // not a screenshot for a table
  const text = e.clipboardData?.getData('text') ?? '';
  if (text) sendInput({ type: 'text', text });
});
// Dropdowns on the page: Chrome without a window draws no option list, so the page sends its options and
// they are listed here, under the click. The pick goes back to the page, which sets it and fires change.
const brSelect = $('#br-select');
let selectShown = null; // id of the dropdown listed (each click on a dropdown gets a new one)
let selectActive = -1;
let lastDownAt = { left: 0, top: 0 };
const selectOpen = () => !brSelect.hidden;
const selectItems = () => [...brSelect.querySelectorAll('li[data-i]')];
function closeSelect(index) {
  if (!selectOpen()) return;
  brSelect.hidden = true;
  sendInput({ type: 'select', index });
  brScreen.focus({ preventScroll: true });
}
function markActive(i) {
  selectActive = i;
  for (const li of selectItems()) li.classList.toggle('active', Number(li.dataset.i) === i);
  // Scrolls the list only (scrollIntoView would also scroll the panel and the tool's page).
  const li = brSelect.querySelector(`li[data-i="${i}"]`);
  if (!li) return;
  if (li.offsetTop < brSelect.scrollTop) brSelect.scrollTop = li.offsetTop;
  else if (li.offsetTop + li.offsetHeight > brSelect.scrollTop + brSelect.clientHeight) brSelect.scrollTop = li.offsetTop + li.offsetHeight - brSelect.clientHeight;
}
function renderSelectMenu(sel) {
  if (!sel) { brSelect.hidden = true; selectShown = null; return; }
  if (sel.id === selectShown) return; // already listed, or closed by the tester while the server catches up
  selectShown = sel.id;
  let group = null;
  brSelect.innerHTML = sel.options.map((o, i) => {
    let head = '';
    if ((o.group ?? null) !== group) { group = o.group ?? null; if (group != null) head = `<li class="grp" role="presentation">${esc(group)}</li>`; }
    return `${head}<li role="option" data-i="${i}" class="${o.disabled ? 'dis' : ''}${o.group != null ? ' in-grp' : ''}" aria-selected="${i === sel.selectedIndex}" aria-disabled="${!!o.disabled}">${esc(o.label) || '&nbsp;'}</li>`;
  }).join('') || '<li class="grp" role="presentation">No options</li>';
  brSelect.hidden = false;
  // Under the click (above it when there is no room below), kept inside the panel.
  const minL = brScreen.scrollLeft + 4;
  const maxL = brScreen.scrollLeft + brScreen.clientWidth - brSelect.offsetWidth - 4;
  brSelect.style.left = `${Math.max(minL, Math.min(lastDownAt.left, maxL))}px`;
  const below = lastDownAt.top + 12;
  const bottom = brScreen.scrollTop + brScreen.clientHeight;
  brSelect.style.top = `${below + brSelect.offsetHeight <= bottom || lastDownAt.top - brSelect.offsetHeight < brScreen.scrollTop
    ? below : lastDownAt.top - brSelect.offsetHeight - 4}px`;
  markActive(sel.selectedIndex);
  brScreen.focus({ preventScroll: true });
}
/** Keys while the list is open: arrows / Home / End move, Enter or Space picks, Escape or Tab closes, a letter jumps. */
function selectKey(e) {
  const usable = selectItems().filter((li) => !li.classList.contains('dis')).map((li) => Number(li.dataset.i));
  if (!usable.length) { if (['Escape', 'Tab', 'Enter'].includes(e.key)) closeSelect(null); return; }
  const at = usable.indexOf(selectActive);
  if (e.key === 'ArrowDown') markActive(usable[Math.min(usable.length - 1, at + 1)]);
  else if (e.key === 'ArrowUp') markActive(usable[at < 0 ? 0 : Math.max(0, at - 1)]);
  else if (e.key === 'Home' || e.key === 'PageUp') markActive(usable[0]);
  else if (e.key === 'End' || e.key === 'PageDown') markActive(usable.at(-1));
  else if (e.key === 'Enter' || e.key === ' ') closeSelect(at < 0 ? null : selectActive);
  else if (e.key === 'Escape' || e.key === 'Tab') closeSelect(null);
  else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
    const k = e.key.toLocaleLowerCase();
    const label = (i) => brSelect.querySelector(`li[data-i="${i}"]`).textContent.trim().toLocaleLowerCase();
    const next = [...usable.slice(at + 1), ...usable.slice(0, at + 1)].find((i) => label(i).startsWith(k));
    if (next != null) markActive(next);
  }
}
brSelect.addEventListener('mousedown', (e) => e.preventDefault()); // keeps focus (and keys) on the panel
brSelect.addEventListener('mousemove', (e) => {
  const li = e.target.closest('li[data-i]');
  if (li && !li.classList.contains('dis') && Number(li.dataset.i) !== selectActive) markActive(Number(li.dataset.i));
});
brSelect.addEventListener('click', (e) => {
  const li = e.target.closest('li[data-i]');
  if (li && !li.classList.contains('dis')) closeSelect(Number(li.dataset.i));
});

// The page's screen: JPEG frames as server-sent events, each put on the <img> as it arrives.
let frameStream = null;
function openFrames() {
  if (frameStream) return;
  frameStream = new EventSource('/api/web/frames');
  frameStream.onmessage = (m) => {
    brImg.src = `data:image/jpeg;base64,${m.data}`;
    $('#br-empty').hidden = true;
  };
}
function closeFrames() {
  frameStream?.close();
  frameStream = null;
  brImg.removeAttribute('src');
  $('#br-empty').hidden = false;
}

function renderWeb() {
  const web = S.web ?? {};
  const onWeb = S.platform === 'web';
  const live = onWeb && S.capturing && web.running;
  const flow = inStagedFlow();
  const inSetup = flow && S.stage === 'setup';
  // Status strip while capturing (on the events screen; the setup step has its own checklist).
  const bar = $('#web-bar');
  bar.hidden = !(onWeb && S.capturing) || (flow && S.stage !== 'testing');
  if (!bar.hidden) {
    let host = S.pkg;
    try { host = new URL(web.url).host || host; } catch { /* keep the site name */ }
    $('#web-bar-site').textContent = host || '—';
    let state;
    let status;
    if (web.error) { state = 'bad'; status = web.error; }
    else if (!web.pushes) { state = 'wait'; status = 'No dataLayer push yet. If the site has GTM, the first one comes as the page loads.'; }
    else {
      state = 'ok';
      status = `${web.events} event${web.events === 1 ? '' : 's'} from ${web.pushes} push${web.pushes === 1 ? '' : 'es'} · last ${ago(web.lastPushAt)}${web.title ? ` · ${web.title}` : ''}`;
    }
    $('#web-bar-status').textContent = status;
    $('#web-dot').className = `ios-dot ${state}`;
  }

  // The page panel: in the setup step's preview while opening the site, beside the events while testing.
  const panel = $('#browser');
  const show = live;
  panel.hidden = !show;
  const home = inSetup ? $('#ws-preview') : $('#side');
  if (panel.parentElement !== home) home.prepend(panel);
  $('#side').hidden = !show || inSetup;
  $('#workspace').classList.toggle('has-browser', show && !inSetup);
  // Live events sits under the page while the website is open, and back under the tables otherwise.
  const feed = document.querySelector('section.feed');
  if (show && feed.parentElement !== $('#side')) $('#side').append(feed);
  if (!show && feed.parentElement !== $('#workspace')) $('#workspace').append(feed);
  const embedded = show && web.mode !== 'extension';
  const inMyChrome = show && web.mode === 'extension';
  $('#br-screen').hidden = !embedded;
  $('#br-foot').hidden = !embedded;
  $('#br-popped').hidden = !show || embedded;
  // The tester's own Chrome: nothing to steer from here (its own Back, address bar and device toolbar do that).
  $('#browser .br-toolbar').hidden = inMyChrome;
  if (embedded) openFrames();
  else if (frameStream) closeFrames();
  renderSelectMenu(embedded ? web.select : null);
  if (show) {
    if (document.activeElement !== $('#br-url')) $('#br-url').value = web.url && web.url !== 'about:blank' ? web.url : '';
    $('#br-back').disabled = !web.canGoBack;
    $('#br-forward').disabled = !web.canGoForward;
    // Use My Chrome needs the extension in the Chrome this page is open in.
    $('#br-to-ext').disabled = !ext.installed;
    $('#br-to-ext').title = ext.installed
      ? 'Continue on this page in your own Chrome, through the DataLayer QA extension (for bot checks such as Cloudflare Turnstile)'
      : 'Install the DataLayer QA extension in this Chrome first (Setup guides → CAPTCHAs and bot checks)';
  }
}

// ---------- report ----------
/** Builds a report on the server and saves it as a download. Returns the file name. */
async function downloadReport(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'Report failed');
  const blob = await res.blob();
  const name = decodeURIComponent((res.headers.get('content-disposition') || '').split("''")[1] || 'QA results.xlsx');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  return name;
}

$('#btn-report').addEventListener('click', () => run(async () => {
  const btn = $('#btn-report');
  const label = [...btn.childNodes].find((n) => n.nodeType === Node.TEXT_NODE && n.textContent.trim()); // keep the icon
  btn.disabled = true;
  label.textContent = 'Preparing…';
  try {
    const name = await downloadReport('/api/report');
    showMessage(`Report downloaded: ${name}. A copy is also saved in ${S.dir}.`);
  } finally {
    btn.disabled = false;
    label.textContent = 'Download';
  }
}));

// ---------- Send to Google Sheets ----------
const ROLE_NAMES = { reader: 'Viewer', commenter: 'Commenter', writer: 'Editor', owner: 'Owner' };
let gsSending = false;

let gsTarget;      // session the Google Sheets window is about: a saved session's id, or undefined = the open session
let gsRun = 0;     // the send the window follows; a newer send (or opening another Sheet) takes over the window
let gsRetry = null; // what the error's button does

/** Opens Google's sign-in in a new tab and waits (up to 10 minutes) until the tool says the tester is signed in. */
async function googleSignIn(live) {
  const { url } = await post('/api/google/connect');
  const tab = window.open(url, '_blank');
  if (!tab) throw new Error('The browser blocked the Google sign-in tab. Allow pop-ups for this page, then try again.');
  const deadline = Date.now() + 10 * 60 * 1000;
  while (!S.google?.signedIn) {
    if (!live()) throw new Error('Cancelled.');
    if (Date.now() > deadline) throw new Error('Google sign-in was not finished.');
    await new Promise((r) => setTimeout(r, 1000));
  }
}

/** Which part of the window shows: the steps while sending, the error (under the steps), or the Sheet. */
function gsView(mode) {
  $('#gs-steps').hidden = mode === 'done';
  $('#gs-error').hidden = mode !== 'error';
  $('#gs-done').hidden = mode !== 'done';
}
function paintSteps(steps) {
  $('#gs-steps').innerHTML = steps.map((s) => `<li class="${s.state ?? ''}"><span class="mark" aria-hidden="true">${s.state === 'ok' ? '✓' : s.state === 'fail' ? '✕' : ''}</span>
    <span>${esc(s.label)}${s.hint ? `<span class="hint">${esc(s.hint)}</span>` : ''}</span></li>`).join('');
}
const reportTitle = (id) => `${String((id ? sessionsCache.find((s) => s.id === id)?.specName : S?.specName) || 'QA').replace(/\.xlsx$/i, '')} - QA results`;
const knownSheet = (id) => (id ? sessionsCache.find((s) => s.id === id)?.googleSheet : S?.google?.sheet);

/**
 * Sends a session's report to Google Sheets in the Sheet window, showing each step as the tool does it
 * (signing in first if needed). id: a saved session from Sessions; none = the open session.
 */
async function sendSessionToSheets(id, { fresh = false } = {}) {
  const runId = ++gsRun;
  const live = () => runId === gsRun;
  gsTarget = id;
  const dlg = $('#gs-dialog');
  $('#gs-sub').textContent = reportTitle(id);
  const steps = [
    { key: 'build', label: 'Building the report' },
    { key: 'send', label: !fresh && knownSheet(id) ? 'Updating the Google Sheet' : 'Uploading to Google Sheets' },
  ];
  const set = (key, state, hint) => {
    const s = steps.find((x) => x.key === key);
    s.state = state;
    if (hint !== undefined) s.hint = hint;
    if (live()) paintSteps(steps);
  };
  gsView('steps');
  paintSteps(steps);
  if (!dlg.open) { resetShareRows(); dlg.showModal(); }

  const fail = (text, code) => {
    if (!live()) return false;
    if (!dlg.open) { showMessage(text, 'error'); return false; }
    const gone = code === 'sheet_gone';
    $('#gs-error-text').textContent = gone ? 'The Sheet this session was sent to before was deleted or moved to the bin. A new Sheet gets a new link, so send that link again to anyone who had the old one.' : text;
    $('#gs-retry').textContent = gone ? 'Create a new Sheet' : code === 'needs_sign_in' ? 'Sign in again' : 'Try again';
    gsRetry = () => sendSessionToSheets(id, { fresh: gone || fresh });
    gsView('error');
    return false;
  };

  for (let signedIn = false; ;) {
    const res = await fetch('/api/google/send', {
      method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/x-ndjson' }, body: JSON.stringify({ id, fresh }),
    }).catch(() => null);
    if (!res) return fail('Lost connection to the QA tool. If it was closed, start DataLayer-QA.exe again, then retry.');
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      if (data.code === 'needs_sign_in' && !signedIn) {
        signedIn = true;
        steps.unshift({ key: 'signin', label: 'Signing in to Google' });
        set('signin', 'active', 'Choose your account and press Allow in the Google tab. This window carries on by itself.');
        try { await googleSignIn(live); } catch (e) { set('signin', 'fail', ''); return fail(e.message, 'needs_sign_in'); }
        set('signin', 'ok', S.google?.email ? `Signed in as ${S.google.email}` : '');
        continue;
      }
      return fail(data.error || `Request failed (${res.status})`, data.code);
    }

    // One JSON line per step: { step: 'build' | 'upload' | 'update' }, then { done } or { error, code }.
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    let cur = null;
    let result = null;
    let error = null;
    for (;;) {
      let chunk;
      try { chunk = await reader.read(); } catch { break; }
      if (chunk.done) break;
      buf += dec.decode(chunk.value, { stream: true });
      for (let i; (i = buf.indexOf('\n')) >= 0;) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        const m = JSON.parse(line);
        if (m.step) {
          if (cur) set(cur, 'ok');
          cur = m.step === 'build' ? 'build' : 'send';
          if (cur === 'send') steps.find((s) => s.key === 'send').label = m.step === 'update' ? 'Updating the Google Sheet' : 'Uploading to Google Sheets';
          set(cur, 'active', cur === 'build' ? 'Screenshots take the longest.' : '');
        } else if (m.done) result = m.done;
        else if (m.error) error = m;
      }
    }
    if (!result) {
      if (cur) set(cur, 'fail', '');
      return fail(error?.error ?? 'Lost connection to the QA tool while sending.', error?.code);
    }
    set(cur, 'ok', '');
    if (sessionsPanel.open) loadSessions().catch(() => {}); // the "Google Sheet" tag
    if (!live()) return true;
    if (!dlg.open) showMessage(result.updated ? `Google Sheet updated: ${result.sheet.name}. The link stays the same.` : `Sent to Google Sheets: ${result.sheet.name}.`);
    else await showSheet(result.sheet, result.updated, id);
    return true;
  }
}
$('#gs-retry').addEventListener('click', () => { if (gsRetry) run(gsRetry); });
// Update: the session's latest results to the same Sheet (open session or a saved one from Sessions).
$('#gs-update').addEventListener('click', () => run(() => sendSessionToSheets(gsTarget)));

async function sendToSheets() {
  if (gsSending) return;
  gsSending = true;
  $('#btn-gsheets').disabled = true;
  try { await sendSessionToSheets(undefined); } finally {
    gsSending = false;
    $('#btn-gsheets').disabled = !S?.specName;
  }
}
$('#btn-gsheets').addEventListener('click', () => run(sendToSheets));

const accessName = (a) => (a.type === 'anyone' ? 'Anyone with the link' : a.email || a.name || a.type);
function renderAccess(list) {
  $('#gs-access').innerHTML = (list ?? []).map((a) => `<li><span class="who">${esc(accessName(a))}</span><span class="role">${esc(ROLE_NAMES[a.role] ?? a.role)}</span>${a.role === 'owner' || !a.id
    ? '<span class="gs-unshare-gap"></span>'
    : `<button type="button" class="icon-btn gs-unshare" data-perm="${esc(a.id)}" data-who="${esc(accessName(a))}" title="Remove access" aria-label="Remove access for ${esc(accessName(a))}">${CLOSE_ICON}</button>`}</li>`).join('');
}
$('#gs-access').addEventListener('click', (e) => {
  const btn = e.target.closest('.gs-unshare');
  if (!btn || btn.disabled) return;
  run(async () => {
    const who = btn.dataset.who;
    const anyone = who === 'Anyone with the link';
    const yes = await confirmModal({
      title: anyone ? 'Turn off link sharing?' : `Remove ${who}?`,
      text: anyone ? 'People who only have the link can no longer open the Sheet. People added by email keep their access.' : `${who} can no longer open the Sheet. Google doesn't email them about it. You can share with them again at any time.`,
      ok: anyone ? 'Turn off' : 'Remove access', danger: true,
    });
    if (!yes) return;
    btn.disabled = true;
    try {
      const data = await post('/api/google/unshare', { id: gsTarget, permissionId: btn.dataset.perm });
      renderAccess(data.access);
      showMessage(anyone ? 'Link sharing is off.' : `${who} no longer has access.`);
    } finally { btn.disabled = false; }
  });
});

/** The Google Sheets window for a Sheet already sent (Sessions share icon). */
async function openSheetDialog(sheet, id) {
  gsRun++; // a send still running no longer takes over the window
  gsTarget = id;
  if (!$('#gs-dialog').open) { resetShareRows(); $('#gs-dialog').showModal(); }
  await showSheet(sheet, null, id);
}

/** Shows the Sheet in the window. updated: true/false after a send, null when only opened. */
async function showSheet(sheet, updated, id) {
  gsView('done');
  $('#gs-sub').textContent = sheet.name;
  $('#gs-status').textContent = `${updated ? 'Updated' : 'Sent'} ${new Date(sheet.sentAt).toLocaleString()}${updated ? ' · same link as before' : ''}`;
  $('#gs-url').value = sheet.url;
  $('#gs-open').href = sheet.url;
  $('#gs-account').textContent = S.google?.email ? `Signed in as ${S.google.email}` : 'Signed in to Google';
  $('#gs-access').innerHTML = '<li class="gs-access-note"><span class="spin"></span> Loading who has access…</li>';
  try {
    const res = await fetch(`/api/google/access${id ? `?id=${encodeURIComponent(id)}` : ''}`);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
    renderAccess(data.access);
  } catch (e) {
    $('#gs-access').innerHTML = `<li class="gs-access-note error">Could not read who has access: ${esc(e.message)}</li>`;
  }
}

$('#gs-close').addEventListener('click', () => $('#gs-dialog').close());
$('#gs-copy').addEventListener('click', () => run(async () => {
  await navigator.clipboard.writeText($('#gs-url').value);
  showMessage('Link copied.');
}));
// Share rows: each row has one or more emails (separated by commas) and one access level.
const EMAIL_RE = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/;
const splitEmails = (s) => String(s ?? '').split(/[\s,;]+/).map((x) => x.trim()).filter(Boolean);
const CLOSE_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';

function addShareRow(emails = '', role = 'reader') {
  const row = document.createElement('div');
  row.className = 'gs-row';
  row.innerHTML = `<div class="gs-share-row">
      <input class="gs-email" type="email" placeholder="name@company.com" spellcheck="false" autocomplete="off" aria-label="Email to share with">
      <select class="gs-role" aria-label="Access"><option value="reader">Viewer</option><option value="commenter">Commenter</option><option value="writer">Editor</option></select>
      <button type="button" class="icon-btn gs-remove" title="Remove this row" aria-label="Remove this row">${CLOSE_ICON}</button>
    </div>
    <p class="gs-row-error" hidden></p>`;
  row.querySelector('.gs-email').value = emails;
  row.querySelector('.gs-role').value = role;
  $('#gs-rows').append(row);
  paintShareRows();
  return row;
}
function shareRows() { return [...$('#gs-rows').querySelectorAll('.gs-row')]; }
function setRowError(row, text) {
  const p = row.querySelector('.gs-row-error');
  p.textContent = text ? `⚠ ${text}` : '';
  p.hidden = !text;
  row.classList.toggle('bad', !!text);
}
/** The first row can't be removed; the button counts everyone who will get access. */
function paintShareRows() {
  const rows = shareRows();
  rows.forEach((r, i) => { r.querySelector('.gs-remove').disabled = i === 0 && rows.length === 1; });
  // Share with Email: only once there is an email to share with.
  const btn = $('#gs-share-btn');
  btn.textContent = 'Share with Email';
  btn.disabled = !rows.some((r) => r.querySelector('.gs-email').value.trim());
}
function resetShareRows() {
  $('#gs-rows').innerHTML = '';
  $('#gs-share-result').hidden = true;
  addShareRow();
}
$('#gs-add-row').addEventListener('click', () => addShareRow().querySelector('.gs-email').focus());
$('#gs-rows').addEventListener('input', (e) => {
  const row = e.target.closest('.gs-row');
  if (row && e.target.classList.contains('gs-email')) setRowError(row, '');
  paintShareRows();
});
// A pasted list (commas, semicolons, spaces or lines) becomes one row per email, each with this row's access.
$('#gs-rows').addEventListener('paste', (e) => {
  const input = e.target.closest('.gs-email');
  if (!input) return;
  const list = splitEmails(e.clipboardData?.getData('text') ?? '');
  if (list.length < 2) return; // one address: a normal paste
  e.preventDefault();
  const row = input.closest('.gs-row');
  const role = row.querySelector('.gs-role').value;
  const have = new Set(shareRows().map((r) => r.querySelector('.gs-email').value.trim().toLowerCase()).filter(Boolean));
  const fresh = list.filter((x) => !have.has(x.toLowerCase()) && have.add(x.toLowerCase()));
  if (!fresh.length) return;
  input.value = input.value.trim() ? input.value : fresh.shift();
  setRowError(row, '');
  let after = row;
  for (const email of fresh) { const r = addShareRow(email, role); after.after(r); after = r; }
  paintShareRows();
});
$('#gs-rows').addEventListener('click', (e) => {
  const btn = e.target.closest('.gs-remove');
  if (!btn || btn.disabled) return;
  btn.closest('.gs-row').remove();
  if (!shareRows().length) addShareRow();
  paintShareRows();
});

$('#gs-share').addEventListener('submit', (e) => {
  e.preventDefault();
  run(async () => {
    $('#gs-share-result').hidden = true;
    // Check every address first: nothing is shared while one is wrong.
    const people = [];
    const seen = new Set();
    let bad = false;
    for (const row of shareRows()) {
      const email = row.querySelector('.gs-email').value.trim();
      if (!email) { setRowError(row, ''); continue; } // empty rows are skipped
      const ok = EMAIL_RE.test(email);
      setRowError(row, ok ? '' : `"${email}" is not an email address`);
      if (!ok) { bad = true; continue; }
      if (seen.has(email.toLowerCase())) continue; // listed twice: the first row's access wins
      seen.add(email.toLowerCase());
      people.push({ email, role: row.querySelector('.gs-role').value, row });
    }
    if (bad) return;
    if (!people.length) { setRowError(shareRows()[0], 'Type an email address.'); shareRows()[0].querySelector('.gs-email').focus(); return; }

    const btn = $('#gs-share-btn');
    btn.disabled = true;
    btn.textContent = 'Sharing…';
    let data;
    try { data = await post('/api/google/share', { id: gsTarget, people: people.map(({ email, role }) => ({ email, role })) }); } finally { paintShareRows(); }
    renderAccess(data.access);

    // Rows that worked are cleared; a failed address stays in its row to fix and try again.
    const failedSet = new Set(data.failed.map((f) => f.email.toLowerCase()));
    for (const row of shareRows()) {
      const p = people.find((x) => x.row === row);
      if (p && failedSet.has(p.email.toLowerCase())) setRowError(row, data.failed.find((f) => f.email.toLowerCase() === p.email.toLowerCase()).error);
      else row.remove();
    }
    if (!shareRows().length) addShareRow();
    paintShareRows();

    if (data.failed.length) {
      const box = $('#gs-share-result');
      box.innerHTML = `Shared with ${data.shared.length} of ${people.length}. Not shared:<br>${data.failed.map((f) => `· ${esc(f.email)}: ${esc(f.error)}`).join('<br>')}`;
      box.hidden = false;
    } else {
      showMessage(data.shared.length === 1 ? `Shared with ${data.shared[0].email} as ${ROLE_NAMES[data.shared[0].role]}.` : `Shared with ${data.shared.length} people.`);
    }
  });
});
$('#gs-anyone').addEventListener('click', () => run(async () => {
  const yes = await confirmModal({ title: 'Anyone with the link can view?', text: 'Anyone who gets the link can open the Sheet without signing in. Only do this if the report can be seen by people outside your list.', ok: 'Turn on link sharing' });
  if (!yes) return;
  const data = await post('/api/google/share', { id: gsTarget, anyone: true });
  renderAccess(data.access);
  showMessage('Anyone with the link can now view the Sheet.');
}));
$('#gs-signout').addEventListener('click', () => run(async () => {
  await post('/api/google/signout');
  $('#gs-dialog').close();
  showMessage('Signed out of Google on this computer. The Sheets you sent stay in your Google Drive.');
}));

// ---------- actions ----------
let doneWarning = null; // event whose "Cannot mark as Done" warning is showing; it updates and closes as the tester fixes things
const act = (name, action) => run(async () => {
  if (action === 'refresh' && !(await confirmModal({
    title: `Refresh "${name}"?`,
    text: 'All tables and marks for this event are cleared and it starts over.',
    ok: 'Refresh', danger: true,
  }))) return;
  try { await post('/api/event', { name, action }); doneWarning = null; }
  catch (e) { if (action === 'done') { e.warn = true; doneWarning = name; } throw e; } // "missing …" is a warning, not a failure
});
/** What still blocks Mark as Done for an event, in the same words as the server's warning. */
function doneMissing(e) {
  const missing = [];
  const notFired = !e.occurrences.length && e.eventMark?.status === 'Failed'; // signed off as "Event not triggered"
  if (!notFired && !e.occurrences.some((o) => o.id === e.chosen)) missing.push('a table chosen with "Use for report"');
  if (!e.eventMark) missing.push('the Event status');
  return missing;
}
function refreshDoneWarning() {
  if (!doneWarning) return;
  const e = S?.events.find((x) => x.name === doneWarning);
  const missing = e ? doneMissing(e) : [];
  if (!missing.length || $('#message').hidden) { doneWarning = null; hideMessage(); return; }
  showMessage(`Cannot mark "${doneWarning}" as Done. Missing: ${missing.join(' and ')}.`, 'warn');
}
// Marks on a sheet row (row = its number); with occ, on that fire only. The Event status has its own dropdown.
const markTarget = (row, occ) => ({ row, occ });
const saveFailed = (row, occ, key) => run(async () => {
  const note = (drafts[key] || '').trim();
  if (!note) {
    const input = document.querySelector(`[data-note="${key}"]`);
    if (!input) throw new Error('Write a short note explaining why this failed.');
    fieldError(input, 'Write a short note explaining why this failed.');
    input.focus();
    return;
  }
  await post('/api/override', { ...markTarget(row, occ), status: 'Failed', note });
  delete drafts[key];
  editing = null;
});
const markPassed = (row, occ) => run(() => post('/api/override', { ...markTarget(row, occ), status: 'Passed' }));
const markNA = (row, occ) => run(() => post('/api/override', { ...markTarget(row, occ), status: 'Not Applicable' }));
const clearOverride = (row, occ) => run(() => post('/api/override', markTarget(row, occ)));
// Event status: Not Applicable / Not Tested close the event at once, so they ask first.
const WHOLE_EVENT_CONFIRM = {
  'Not Applicable': 'The event and all its parameters go into the report as Not Applicable. Its tables and marks are kept: press Reopen to change it.',
  'Not Tested': 'The event and all its parameters go into the report as Not Tested. Its tables and marks are kept: press Reopen to change it.',
};
// Picking a status saves it at once (its notes are kept); N/A and Not Tested ask first.
const saveEventStatus = (ev, status) => run(async () => {
  const note = ev.eventMark?.note ?? '';
  if (WHOLE_EVENT_CONFIRM[status] && !(await confirmModal({ title: `Mark "${ev.name}" as ${status}?`, text: WHOLE_EVENT_CONFIRM[status], ok: status }))) {
    renderDetail(true); // put the dropdown back
    return;
  }
  await post('/api/override', { event: ev.name, status, note });
});
// Add Notes / Edit Note / View Note: the notes open in a modal; saved with the event's current status.
const editEventNote = (ev, readOnly) => run(async () => {
  const mark = ev.eventMark;
  if (!mark) return;
  const note = await noteModal({ event: ev.name, status: mark.status, note: mark.note ?? '', readOnly });
  if (note == null || note === (mark.note ?? '')) return;
  await post('/api/override', { event: ev.name, status: mark.status, note });
});
const rowKey = (row) => Number(row);
// Screenshot target: { id } = one fire; { event } = an event that never fired (the screen where it should have).
// mode (a fire's Take screenshot ▾): 'screen' = the screen alone in the report, 'code' = with the event data beside it.
// No mode: the fire keeps the layout it has (new: screen + code, first item open, as before).
const takeShot = (target, btn, fullPage = false, mode = null) => run(async () => {
  const label = btn.textContent;
  btn.disabled = true;
  btn.textContent = 'Capturing…';
  // My Chrome (extension): the extension shows the site tab for a moment, captures what is visible, and sends it.
  try {
    await (extMode()
      ? extCall('shot', { ...target, ...(mode ? { mode } : {}) })
      : post('/api/shot', { ...target, fullPage, ...(mode ? { layout: { mode } } : {}) }));
  } finally { btn.disabled = false; btn.textContent = label; }
});
let shotMenu = null; // fire id whose Take screenshot ▾ menu is open
document.addEventListener('click', (e) => {
  if (shotMenu != null && !e.target.closest('.split')) { shotMenu = null; renderDetail(true); }
}, true);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && shotMenu != null) { shotMenu = null; renderDetail(true); } });
/** How a fire's screenshot goes in the report: Screen only / Screen + code, and which items are open. */
const setShotLayout = (id, change) => run(async () => {
  const o = currentEvent()?.occurrences.find((x) => x.id === id);
  const now = o?.shot?.layout ?? { mode: 'code', items: [0] };
  await post('/api/shot-layout', { id, ...now, ...change });
});

// ---------- screenshots from a file (iPhone) ----------
let shotTarget = null; // { id } or { event } the file picker is for
const uploadShot = (target, file) => run(async () => {
  if (!file) return;
  if (file.type && !/^image\/(png|jpe?g)$/.test(file.type)) throw new Error(`That is ${/^image\//.test(file.type) ? `a ${file.type.slice(6).toUpperCase()} image` : 'not an image'}. Use a PNG or JPEG screenshot.`);
  if (file.size > 15 * 1048576) throw new Error('That image is over 15 MB. Use a normal phone screenshot (PNG or JPEG).');
  const to = target.event != null ? { 'x-event': encodeURIComponent(target.event) } : { 'x-occ-id': String(target.id) };
  const res = await fetch('/api/shot-upload', { method: 'POST', headers: { ...to, 'content-type': file.type || 'application/octet-stream' }, body: file });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Could not add the screenshot');
  showMessage('Screenshot added.');
});
$('#shot-file').addEventListener('change', (e) => { if (shotTarget != null) uploadShot(shotTarget, e.target.files[0]); });
// Drop an image on a table to use it as that fire's screenshot (or on an event with no fires, as the event's).
const dropZone = (el) => el.closest?.('[data-occ-card], [data-event-shot]');
const dropTarget = (z) => (z.dataset.eventShot != null ? { event: z.dataset.eventShot } : { id: Number(z.dataset.occCard) });
document.addEventListener('dragover', (e) => {
  const card = dropZone(e.target);
  if (!card || !e.dataTransfer?.types?.includes('Files')) return;
  e.preventDefault();
  card.classList.add('drop-over');
});
document.addEventListener('dragleave', (e) => { dropZone(e.target)?.classList.remove('drop-over'); });
document.addEventListener('drop', (e) => {
  const card = dropZone(e.target);
  if (!card) return;
  e.preventDefault();
  card.classList.remove('drop-over');
  uploadShot(dropTarget(card), e.dataTransfer.files[0]);
});
// Paste (Ctrl+V) an image: goes to the table under the mouse, else the chosen table, else the newest fire.
// An event with no fires: the event's own screenshot.
let hoverCard = null;
document.addEventListener('mouseover', (e) => { hoverCard = e.target.closest?.('[data-occ-card]') ?? hoverCard; });
document.addEventListener('paste', (e) => {
  if (e.target.matches?.('input, textarea')) return;
  const file = [...(e.clipboardData?.files ?? [])].find((f) => f.type.startsWith('image/'));
  const ev = currentEvent();
  if (!file || !ev) return;
  if (!ev.occurrences.length) {
    if (ev.state !== 'open') return; // locked: Reopen first, like the buttons
    e.preventDefault();
    uploadShot({ event: ev.name }, file);
    return;
  }
  e.preventDefault();
  const id = (hoverCard && document.body.contains(hoverCard) && Number(hoverCard.dataset.occCard))
    || ev.occurrences.find((o) => o.id === ev.chosen)?.id || ev.occurrences[0].id;
  if (document.querySelector(`[data-occ-card="${id}"].collapsed`)) { occToggled.set(id, true); renderDetail(true); } // show where it lands
  uploadShot({ id }, file);
});

/** fallback: shown instead if `src` can't be loaded (e.g. the combined report picture could not be drawn). */
function openLightbox(src, caption, fallback) {
  const box = $('#lightbox');
  const img = box.querySelector('img');
  img.onerror = fallback ? () => { img.onerror = null; img.src = fallback; } : null;
  img.src = src;
  box.querySelector('figcaption').textContent = caption;
  box.hidden = false;
}
$('#lightbox').addEventListener('click', () => { $('#lightbox').hidden = true; });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') $('#lightbox').hidden = true; });

async function copyText(text, fallbackEl) {
  try {
    await navigator.clipboard.writeText(text);
    showMessage('Copied.');
  } catch {
    if (fallbackEl) { const r = document.createRange(); r.selectNodeContents(fallbackEl); const s = getSelection(); s.removeAllRanges(); s.addRange(r); }
    showMessage('Press Ctrl+C to copy the selected text.');
  }
}

document.addEventListener('click', (e) => {
  const t = e.target.closest('[data-act]');
  if (!t) {
    // Clicking empty space in a fire's header toggles it, like the chevron.
    const head = e.target.closest('.occ-head');
    if (head && !e.target.closest('button, a, input, label') && !getSelection().toString()) {
      head.querySelector('[data-act="occ-toggle"]')?.click();
    }
    return;
  }
  const { act: a, name, row, id, key } = t.dataset;
  if (markMenu != null && (a === 'pass' || a === 'mark' || a === 'na-mark')) markMenu = null; // a mark picked from the ⋮ menu
  const occ = t.dataset.occ === undefined ? undefined : Number(t.dataset.occ);
  if (a === 'select') act(name, 'select');
  else if (a === 'feed-copy') copyFeedEvent(Number(id));
  else if (a === 'feed-jump') { if (!getSelection().toString()) jumpToFire(name, Number(id)); }
  else if (a === 'event') act(name, t.dataset.action);
  else if (a === 'choose') run(() => post('/api/choose', { name, id: Number(id) }));
  else if (a === 'unchoose') run(() => post('/api/choose', { name, id: null }));
  else if (a === 'payload') {
    const n = Number(id);
    openPayloads.has(n) ? openPayloads.delete(n) : openPayloads.add(n);
    renderDetail(true);
    if (openPayloads.has(n)) document.querySelector(`[data-occ-card="${n}"] .payload`)?.classList.add('just-opened');
  }
  else if (a === 'shot-panel') { const n = Number(id); openShots.has(n) ? openShots.delete(n) : openShots.add(n); renderDetail(true); }
  else if (a === 'occ-toggle') {
    const open = t.getAttribute('aria-expanded') !== 'true';
    occToggled.set(Number(id), open);
    renderDetail(true);
    if (open) document.querySelector(`[data-occ-card="${id}"]`)?.classList.add('just-opened'); // only the table opened animates
  }
  else if (a === 'expand' || a === 'collapse') {
    const n = Number(id);
    expandAll[n] = a === 'expand';
    for (const k of [...nodeState.keys()]) if (k.startsWith(`${n}|`)) nodeState.delete(k);
    renderDetail(true);
  }
  else if (a === 'copy') {
    const occ = currentEvent()?.occurrences.find((o) => o.id === Number(id));
    if (!occ) return;
    const data = t.dataset.col === 'needed' ? neededPayload(currentEvent(), occ) : receivedPayload(currentEvent(), occ);
    copyText(JSON.stringify(typedJson(data, kindResolver(currentEvent(), occ)), null, 2), document.getElementById(`tree-${id}-${t.dataset.col}`));
  }
  else if (a === 'shot') {
    const mode = t.dataset.mode ?? null;
    let btn = t;
    if (mode) {
      // From the ▾ menu: close it, and show "Capturing…" on the main button.
      shotMenu = null;
      renderDetail(true);
      btn = document.querySelector(`.split [data-act="shot"][data-id="${id}"]:not([data-mode])`) ?? t;
    }
    if (name == null && S.platform === 'web') openShots.add(Number(id)); // keep the panel open to show the result
    takeShot(name != null ? { event: name } : { id: Number(id) }, btn, t.dataset.full === '1', mode);
  }
  else if (a === 'shot-menu') { shotMenu = shotMenu === Number(id) ? null : Number(id); renderDetail(true); }
  else if (a === 'shot-layout') setShotLayout(Number(id), { mode: t.dataset.mode });
  else if (a === 'shot-item') {
    const o = currentEvent()?.occurrences.find((x) => x.id === Number(id));
    const items = new Set(o?.shot?.layout?.items ?? [0]);
    const i = Number(t.dataset.index);
    items.has(i) ? items.delete(i) : items.add(i);
    setShotLayout(Number(id), { mode: 'code', items: [...items] });
  }
  else if (a === 'shot-issues') {
    const o = currentEvent()?.occurrences.find((x) => x.id === Number(id));
    setShotLayout(Number(id), { mode: 'code', items: (o?.items?.bad ?? []).map((b) => b.index) });
  }
  else if (a === 'add-shot') { shotTarget = name != null ? { event: name } : { id: Number(id) }; $('#shot-file').value = ''; $('#shot-file').click(); }
  else if (a === 'read-host') {
    // Add the host to the server-side GTM list; the proxy reads it from now on (no restart).
    const hosts = [...new Set([...(S.ios?.hosts ?? []), t.dataset.host])];
    delete $('#is-hosts').dataset.touched;
    $('#is-advanced').open = true;
    run(() => post('/api/ios/hosts', { hosts: hosts.join(',') }));
  }
  else if (a === 'snap') run(() => snapTree(Number(id), t.dataset.col, t));
  else if (a === 'zoom') openLightbox(t.dataset.src, t.dataset.caption, t.dataset.fallback);
  else if (a === 'pass') markPassed(rowKey(row), occ);
  else if (a === 'na-mark') markNA(rowKey(row), occ);
  else if (a === 'mark') { editing = `${id}:${row}`; renderDetail(true); document.getElementById(`note-${id}-${row}`)?.focus(); }
  else if (a === 'cancel') { editing = null; delete drafts[key]; renderDetail(true); }
  else if (a === 'save') saveFailed(rowKey(row), occ, key);
  else if (a === 'clear') clearOverride(rowKey(row), occ);
  else if (a === 'ev-note') { const ev = currentEvent(); if (ev) editEventNote(ev, t.dataset.locked === '1'); }
  else if (a === 'mark-menu') { markMenu = markMenu === key ? null : key; renderDetail(true); }
});
// Mark As ⋮ menu: closes on a click outside it, or Esc.
document.addEventListener('click', (e) => {
  if (markMenu != null && !e.target.closest('.mark-wrap')) { markMenu = null; renderDetail(true); }
}, true);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && markMenu != null) { markMenu = null; renderDetail(true); } });
// <details> "toggle" doesn't bubble, so listen in the capture phase to remember open/closed nodes.
document.addEventListener('toggle', (e) => {
  const key = e.target.dataset?.node;
  if (key) nodeState.set(key, e.target.open);
}, true);
document.addEventListener('input', (e) => {
  if (e.target.matches('[data-note]')) drafts[e.target.dataset.note] = e.target.value;
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && e.target.matches('[data-note]')) {
    const d = e.target.dataset;
    saveFailed(rowKey(d.row), d.occ === undefined ? undefined : Number(d.occ), d.note);
  }
  if (e.key === 'Escape' && e.target.matches('[data-note]')) { editing = null; renderDetail(true); }
});
document.addEventListener('change', (e) => {
  if (e.target.matches('[data-ev-status]')) {
    const ev = currentEvent();
    const status = e.target.value;
    if (!ev) return;
    e.target.blur(); // a focused dropdown holds back re-renders; the Add Notes button should show at once
    if (status && status !== ev.eventMark?.status) saveEventStatus(ev, status);
    else renderDetail(true); // "Choose status…" or the same status: nothing to save
    return;
  }
  if (!e.target.matches('[data-step]')) return;
  const set = (checks[e.target.dataset.event] ??= new Set());
  e.target.checked ? set.add(Number(e.target.dataset.step)) : set.delete(Number(e.target.dataset.step));
});

// ---------- rendering ----------
const STATE_LABEL = { open: 'Open', done: '✓ Done', sheet: '✓ Done', na: 'Not Applicable', nt: 'Not Tested' };
// The Event status dropdown order (Not Tested before Not Applicable); the same statuses as Report settings.
const EVENT_STATUSES = RS_STATUSES.filter((x) => x !== 'Not Applicable').concat('Not Applicable');
const chipClass = (status) => ({ 'Not Applicable': 'NA', 'Not Tested': 'NT', 'Partial Passed': 'PP', 'Partial Failed': 'PF' }[status] ?? status ?? '');
/** Inline colours of a status from Report settings (cell + text colour); '' when it has none. */
const statusStyle = (status) => {
  const c = S?.statusColors?.[status];
  return c ? `background:${toHex(c.fill)};color:${toHex(c.font)};border-color:${toHex(c.fill)}` : '';
};
/** A status chip coloured like the report (Report settings). */
const statusChip = (status, extra = '') => {
  const st = statusStyle(status);
  return `<span class="chip ${chipClass(status)}"${st ? ` style="${st}"` : ''}${extra}>${status === 'Not Applicable' ? 'N/A' : esc(status ?? '—')}</span>`;
};

/**
 * The tester's call on the event as a whole: a dropdown coloured like Report settings, saved when picked. Once a
 * status is set, Add Notes / Edit Note opens the auditor's notes (optional) in a modal; they aren't shown inline.
 * locked (Done / N/A / Not Tested): shown, not editable; View Note when there is one.
 */
function eventStatusCell(e, locked) {
  const mark = e.eventMark;
  const noteBtn = (label) => `<button type="button" class="btn small ev-note-btn" data-act="ev-note"${locked ? ' data-locked="1"' : ''}>${label}</button>`;
  if (locked) return mark ? `${statusChip(mark.status)}${mark.note ? noteBtn('View Note') : ''}` : '<span class="muted">—</span>';
  const value = mark?.status ?? '';
  const st = statusStyle(value);
  const options = [`<option value=""${value ? '' : ' selected'}>Choose status…</option>`, ...EVENT_STATUSES.map((s) => {
    const os = statusStyle(s);
    return `<option value="${esc(s)}"${s === value ? ' selected' : ''}${os ? ` style="${os}"` : ''}>${esc(s)}</option>`;
  })].join('');
  const select = `<select class="ev-select${value ? '' : ' empty'}" data-ev-status aria-label="Event status"${st ? ` style="${st}"` : ''}>${options}</select>`;
  return `${select}${mark ? noteBtn(mark.note ? 'Edit Note' : 'Add Notes') : ''}`;
}
const OPTIONAL_NOT_SENT = 'Optional, not sent';
const currentEvent = () => S?.events.find((x) => x.name === S.selected) ?? S?.events[0];

function render() {
  if (!S) return;
  const hasSpec = !!S.specName;
  const flow = inStagedFlow(); // every platform: setup → QA sheet → Test (stage is null only before a platform is chosen)
  $('#stepper').hidden = !flow;
  if (!flow) for (const id of ['#android-setup', '#web-setup', '#ios-setup', '#sheet-step', '#capture-lost']) $(id).hidden = true;
  const plat = S.platform;
  renderIos({ setup: !flow }); // in the staged flow, renderFlow() below draws the Connect iPhone step
  renderWeb();
  $('#workspace').hidden = !hasSpec || (flow && S.stage !== 'testing');
  $('#session-bar').classList.toggle('empty', !hasSpec && !flow); // always shown, so Sessions is reachable before an upload
  $('#btn-report').disabled = !hasSpec;
  // Send to Google Sheets: only where Google is set up (google-oauth-client.json in the tool's folder).
  $('#btn-gsheets').hidden = !S.google?.configured;
  if (!gsSending) $('#btn-gsheets').disabled = !hasSpec;
  $('#btn-gsheets-text').textContent = gsSending ? $('#btn-gsheets-text').textContent : S.google?.sheet ? 'Update Google Sheet' : 'Send to Google Sheets';
  $('#btn-change-sheet').hidden = !(flow && hasSpec && S.stage === 'testing');
  $('#btn-change-app').hidden = !(flow && (plat === 'android' || plat === 'ios') && S.stage === 'testing');
  $('#btn-restart-text').textContent = flow ? 'Change platform' : 'Restart';
  $('#btn-restart').title = flow ? 'Stop capture and choose another platform. This session is kept in Sessions.' : 'Restart debugging: start over with another sheet, device, package or website';
  if (flow) renderFlow();

  const cap = $('#cap');
  cap.textContent = S.capturing ? 'Capturing' : 'Not capturing';
  cap.className = `cap ${S.capturing ? 'on' : ''}`;

  if (S.message && S.message.at > lastMessageAt) { lastMessageAt = S.message.at; showMessage(S.message.text, S.message.type); }
  if (!hasSpec || (flow && S.stage !== 'testing')) return;
  renderEvents();
  renderDetail();
  renderFeed();
  refreshDoneWarning();
  applyPendingJump();
}

// ---------- Live events → event table ----------
// Clicking a Live events row opens its event and scrolls to that fire's table (feed ids = occurrence ids).
let pendingJump = null; // { name, id, until }: waiting for the snapshot that selects the event
function jumpToFire(name, id) {
  pendingJump = { name, id, until: Date.now() + 3000 };
  if (S.selected === name) applyPendingJump();
  else run(() => post('/api/event', { name, action: 'select' })); // the next snapshot applies the jump
}
function applyPendingJump() {
  const j = pendingJump;
  if (!j) return;
  if (S.selected !== j.name) { if (Date.now() > j.until) pendingJump = null; return; }
  pendingJump = null;
  document.querySelector('#event-list li.sel')?.scrollIntoView({ block: 'nearest' });
  const e = currentEvent();
  if (!e?.occurrences.some((o) => o.id === j.id)) {
    if (!e?.userProps) showMessage(`That fire is older than the ${e?.occurrences.length ?? 20} tables kept for this event.`, 'warn');
    return;
  }
  occToggled.set(j.id, true);
  renderDetail(true);
  const card = document.querySelector(`[data-occ-card="${j.id}"]`);
  if (!card) return;
  card.scrollIntoView({ block: 'start', behavior: reducedMotion.matches ? 'auto' : 'smooth' });
  card.classList.remove('flash');
  void card.offsetWidth; // restart the animation on a repeat click
  card.classList.add('flash');
  setTimeout(() => card.classList.remove('flash'), 1600);
}
function copyFeedEvent(id) {
  const f = S.feed.find((x) => x.id === id);
  if (!f) return;
  const data = {
    event: f.name, time: f.time, screen: f.screen,
    ...(f.frame ? { frame: f.frame } : {}),
    ...(f.firebaseError ? { firebaseError: f.firebaseError } : {}),
    params: f.params,
  };
  copyText(JSON.stringify(data, null, 2));
}

function renderEvents() {
  const evs = S.events;
  const done = evs.filter((e) => e.state !== 'open').length;
  $('#progress').textContent = `${done}/${evs.length} done`;
  setHtml($('#event-list'), evs.map((e) => {
    // Result kept from the uploaded sheet (an earlier QA round), or nothing checked here yet but the sheet has one.
    const fromSheet = e.sheetStatus && (e.state === 'sheet' || (e.state === 'open' && !e.status));
    const status = fromSheet ? e.sheetStatus : e.status;
    const cls = e.state === 'na' || e.state === 'nt' ? e.state : e.state !== 'open' ? 'done' : '';
    return `
    <li data-act="select" data-name="${esc(e.name)}" class="${S.selected === e.name ? 'sel' : ''} ${cls}">
      ${statusChip(status, fromSheet ? ' title="Result already in the uploaded sheet"' : '')}
      <span class="ev-text"><span class="name">${esc(e.name)}</span>
        <span class="sub"><span class="state ${e.state}">${STATE_LABEL[e.state]}</span> · fired ${e.fired}×${fromSheet ? ' · from sheet' : ''}</span></span>
    </li>`;
  }).join(''));
}

function resultCell(status, reason) {
  if (status === 'Passed') return `<span class="ok">✔ Passed</span>${reason === OPTIONAL_NOT_SENT ? '<div class="note-muted">optional, not sent</div>' : ''}`;
  if (status === 'Failed') return `<span class="bad">✘ Failed</span>${reason ? `<div class="reason">${esc(reason)}</div>` : ''}`;
  return '<span class="pending">—</span>';
}

/**
 * Last column: the tester's own call on a row. With perFire, the mark applies to this fire only.
 * locked (event marked Done): marks are shown, not editable.
 */
// Website with the page beside the tables (wide window): marks go in a ⋮ menu to save room.
// With the page on top (narrower window) the table has room: the three buttons, as on Android / iOS.
const STACKED = matchMedia('(max-width: 1700px)'); // same breakpoint as .workspace.has-browser in style.css
const markAsMenu = () => S?.platform === 'web' && !STACKED.matches && $('#workspace').classList.contains('has-browser');
STACKED.addEventListener('change', () => { markMenu = null; if (S?.specName) renderDetail(true); });

function overrideCell(occId, row, o = row.override, perFire = false, locked = false) {
  if (row.na) return '';
  const key = `${occId}:${row.row}`;
  const occAttr = perFire ? ` data-occ="${occId}"` : '';
  const undo = locked ? '' : `<button class="btn small" data-act="clear" data-row="${row.row}"${occAttr}>Undo</button>`;
  if (o?.status === 'Passed') return `<div class="tester-pass">Marked as passed</div>${undo}`;
  if (o?.status === 'Failed') return `<div class="tester-note" title="${esc(o.note)}">Marked failed: ${esc(o.note)}</div>${undo}`;
  if (o?.status === 'Not Applicable') return `<div class="tester-na">Marked Not Applicable</div>${undo}`;
  if (locked) return '<span class="muted">—</span>';
  if (editing === key) return `<div class="override">
      <input id="note-${occId}-${row.row}" data-note="${key}" data-row="${row.row}"${occAttr} placeholder="Why it failed" value="${esc(drafts[key] ?? '')}">
      <span class="row"><button class="btn small danger-solid" data-act="save" data-row="${row.row}"${occAttr} data-key="${key}">Save</button><button class="btn small" data-act="cancel" data-row="${row.row}" data-key="${key}">Cancel</button></span></div>`;
  // N/A is for a parameter the developer can't provide (agreed with the team); the event as a whole has its own button.
  const na = `
      <button class="btn small na-mark" data-act="na-mark" data-row="${row.row}"${occAttr} title="The developer can't provide this parameter (agreed with the team): Not Applicable in the report">N/A</button>`;
  const btns = `
      <button class="btn small pass" data-act="pass" data-row="${row.row}"${occAttr}>Passed</button>
      <button class="btn small danger" data-act="mark" data-id="${occId}" data-row="${row.row}">Failed</button>${na}`;
  if (!markAsMenu()) return `<div class="mark-btns">${btns}</div>`;
  // Website with the page beside the tables: Mark As ⋮ opens the three marks in a small menu.
  const open = markMenu === key;
  return `<div class="mark-wrap">
      <button type="button" class="icon-btn mark-kebab${open ? ' open' : ''}" data-act="mark-menu" data-key="${key}" aria-haspopup="menu" aria-expanded="${open}" title="Mark as…" aria-label="Mark as…">${KEBAB_ICON}</button>
      ${open ? `<div class="mark-menu" role="menu">${btns}</div>` : ''}</div>`;
}
const KEBAB_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="5" r="1.6" fill="currentColor"/><circle cx="12" cy="12" r="1.6" fill="currentColor"/><circle cx="12" cy="19" r="1.6" fill="currentColor"/></svg>';

// ---------- event data viewer ----------
const CAMERA_ICON = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 8h3l2-3h6l2 3h3a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z"/><circle cx="12" cy="14" r="3.5"/></svg>';

/**
 * Draws the visible part of an event data tree onto a canvas, exactly as shown (collapsed items stay collapsed,
 * current theme colours). Reads text and colours from the page so the picture matches the screen.
 */
function treeToCanvas(treeEl) {
  const lines = [];
  const walk = (el, depth) => {
    for (const child of el.children) {
      if (child.classList.contains('line')) lines.push({ depth, el: child, glyph: '' });
      else if (child.tagName === 'DETAILS') {
        lines.push({ depth, el: child.querySelector(':scope > summary'), glyph: child.open ? '▾' : '▸' });
        if (child.open) {
          walk(child.querySelector(':scope > .kids'), depth + 1);
          // Object-tree view: the closing "}" / "]" line after the children.
          for (const close of child.querySelectorAll(':scope > .line')) lines.push({ depth, el: close, glyph: '' });
        }
      }
    }
  };
  walk(treeEl, 0);

  // Each line → list of text runs with their colour, weight and badge background.
  const runsOf = (el) => {
    const runs = [];
    const visit = (node, inherited) => {
      if (node.nodeType === Node.TEXT_NODE) {
        if (node.textContent) runs.push({ text: node.textContent, ...inherited });
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      const cs = getComputedStyle(node);
      if (cs.display === 'none') return;
      const bg = cs.backgroundColor;
      const badge = bg && bg !== 'rgba(0, 0, 0, 0)' && bg !== 'transparent' && node !== el;
      const style = { color: cs.color, weight: cs.fontWeight, size: parseFloat(cs.fontSize), family: cs.fontFamily, badge: badge ? bg : inherited.badge };
      if (badge) { runs.push({ ...style, text: '', start: true }); }
      for (const c of node.childNodes) visit(c, style);
      if (badge) runs.push({ ...style, text: '', end: true });
    };
    visit(el, { color: getComputedStyle(el).color, weight: '400', size: 12.5, family: getComputedStyle(el).fontFamily, badge: null });
    return runs;
  };

  const cs = getComputedStyle(treeEl);
  const base = parseFloat(cs.fontSize) || 12.5;
  const lineH = Math.round(base * 1.75);
  const indent = 23;               // matches .kids padding + margin
  const glyphW = 14;
  const pad = 16;
  const scale = 2;
  const rootCs = getComputedStyle(document.documentElement);
  const muted = rootCs.getPropertyValue('--muted').trim() || '#888';
  const lineColor = rootCs.getPropertyValue('--line').trim() || '#ccc';
  const bg = getComputedStyle(treeEl.closest('.pl-col')).backgroundColor;

  const c = document.createElement('canvas');
  const ctx = c.getContext('2d');
  const fontOf = (r) => `${r.weight} ${r.size || base}px ${r.family || cs.fontFamily}`;
  const layout = lines.map((l) => {
    let x = pad + l.depth * indent + glyphW;
    const items = [];
    for (const r of runsOf(l.el)) {
      if (r.start) { x += 2; items.push({ type: 'badgeStart', x, bg: r.badge }); x += 5; continue; }
      if (r.end) { x += 5; const s = [...items].reverse().find((i) => i.type === 'badgeStart' && i.w === undefined); if (s) s.w = x - s.x; x += 2; continue; }
      const text = r.text.replace(/\s+/g, ' ');
      if (!text) continue;
      ctx.font = fontOf(r);
      const w = ctx.measureText(text).width;
      items.push({ type: 'text', x, text, font: fontOf(r), color: r.color });
      x += w;
    }
    return { ...l, items, width: x };
  });

  const width = Math.ceil(Math.max(320, ...layout.map((l) => l.width)) + pad);
  const height = lines.length * lineH + pad * 2;
  c.width = width * scale;
  c.height = height * scale;
  ctx.scale(scale, scale);
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, width, height);
  ctx.textBaseline = 'middle';
  layout.forEach((l, i) => {
    const y = pad + i * lineH + lineH / 2;
    // Dotted guide lines for nesting, like on screen.
    ctx.strokeStyle = lineColor;
    ctx.setLineDash([1, 2]);
    for (let d = 1; d <= l.depth; d++) {
      const gx = pad + (d - 1) * indent + 5.5;
      ctx.beginPath(); ctx.moveTo(gx, y - lineH / 2); ctx.lineTo(gx, y + lineH / 2); ctx.stroke();
    }
    ctx.setLineDash([]);
    if (l.glyph) {
      ctx.font = `${base}px ${cs.fontFamily}`;
      ctx.fillStyle = muted;
      ctx.fillText(l.glyph, pad + l.depth * indent, y);
    }
    for (const it of l.items) {
      if (it.type === 'badgeStart' && it.w) {
        ctx.fillStyle = it.bg;
        const h = lineH - 6;
        ctx.beginPath();
        ctx.roundRect ? ctx.roundRect(it.x, y - h / 2, it.w, h, 3) : ctx.rect(it.x, y - h / 2, it.w, h);
        ctx.fill();
      } else if (it.type === 'text') {
        ctx.font = it.font;
        ctx.fillStyle = it.color;
        ctx.fillText(it.text, it.x, y);
      }
    }
  });
  return c;
}

async function snapTree(id, col, btn) {
  const el = document.getElementById(`tree-${id}-${col}`);
  if (!el) return;
  const occ = currentEvent()?.occurrences.find((o) => o.id === id);
  const evName = occ?.name ?? currentEvent()?.name ?? 'event';
  const name = `${evName}-${occ ? occ.n : id}-${col === 'needed' ? 'needed' : 'received'}.png`;

  // Ask where to save first: the browser only allows the Save dialog straight after the click.
  let handle = null;
  if (window.showSaveFilePicker) {
    const asked = performance.now();
    try {
      handle = await window.showSaveFilePicker({
        id: 'qa-screenshots', // remembers the last folder used
        suggestedName: name,
        types: [{ description: 'PNG image', accept: { 'image/png': ['.png'] } }],
      });
    } catch (err) {
      // A real "Cancel" takes the tester a moment. An instant refusal means the browser couldn't show the
      // dialog (e.g. a page opened inside an editor's built-in browser): save it as a download instead.
      if (err.name === 'AbortError' && performance.now() - asked > 600) { showMessage('Screenshot not saved (cancelled).'); return; }
      handle = null;
    }
  }

  btn.disabled = true;
  try {
    const blob = await new Promise((r) => treeToCanvas(el).toBlob(r, 'image/png'));
    if (handle) {
      const w = await handle.createWritable();
      await w.write(blob);
      await w.close();
      showMessage(`Screenshot saved as ${handle.name}.`);
    } else {
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 5000);
      showMessage(`The Save dialog isn't available in this browser, so the screenshot was saved to your Downloads folder as ${name}. Open the page in Edge or Chrome to choose the folder.`);
    }
  } finally {
    btn.disabled = false;
  }
}
const NUM = /^-?\d+(\.\d+)?([eE][-+]?\d+)?$/;
// Same rule as isInternalParam in src/validator.js: keys the checks ignore (incl. GTM's own gtm.* on websites).
const isInternal = (k) => /^(ga_|firebase_|_|gtm\.)/.test(k) || k === 'engagement_time_msec';

// GA4 ecommerce events: in the "Needed" view their event-level parameters and items go inside `ecommerce`,
// like the web dataLayer ({ event, ecommerce: { currency, value, items: [...] } }).
const ECOMMERCE_EVENTS = new Set(['add_payment_info', 'add_shipping_info', 'add_to_cart', 'add_to_wishlist', 'begin_checkout',
  'purchase', 'refund', 'remove_from_cart', 'select_item', 'select_promotion', 'view_cart', 'view_item', 'view_item_list', 'view_promotion']);
const isEcommerce = (e) => !e.userPropFallback && !e.userProps && (ECOMMERCE_EVENTS.has(e.name) || e.rows.some((r) => r.param && r.level === 'item'));

/** Only what the sheet asks for and the app actually sent, in the order of the sheet. */
function neededPayload(e, occ) {
  const flat = neededFlat(e, occ);
  if (!isEcommerce(e)) return flat;
  const { event, ...rest } = flat;
  return { event, ecommerce: rest };
}

/** Received column: the event as sent. For "User Properties", just the properties (it is not an event). */
function receivedPayload(e, occ) {
  return e.userProps ? { ...occ.params } : { event: occ.name ?? e.name, ...occ.params };
}

function neededFlat(e, occ) {
  const params = e.rows.filter((r) => r.param);
  // "User Properties" is not an event: no event key.
  const out = e.userProps ? {} : { event: occ.name ?? e.name };
  // Global parameters can also be set as user properties (e.g. user_id via setUserId).
  const fromUserProp = (p) => (e.userPropFallback ? S.userProps?.[p] : undefined);
  // Parameters that weren't sent are left out: the parameter table already shows them as missing. Ones sent as
  // undefined / null / "" are kept as is, for the developer to see (undefined arrives as UNDEFINED_VALUE).
  for (const r of params.filter((x) => x.level !== 'item' && !x.na)) {
    const sent = paramValue(occ.params, r.param);
    const v = sent !== undefined ? sent : fromUserProp(r.param);
    if (v !== undefined) out[r.param] = v;
  }
  // Sent but not in the sheet (occ.extras, from the server): after the sheet's own, with a "Recommend removal" chip.
  for (const k of occ.extras?.event ?? []) if (!(k in out)) out[k] = occ.params[k];
  const itemRows = params.filter((x) => x.level === 'item' && !x.na);
  const items = Array.isArray(occ.params.items) ? occ.params.items : [];
  if (itemRows.length && items.length) {
    out.items = items.map((it) => {
      const o = Object.fromEntries(itemRows
        .filter((r) => paramValue(it, r.param) !== undefined)
        .map((r) => [r.param, paramValue(it, r.param)]));
      for (const k of occ.extras?.item ?? []) if (it && Object.prototype.hasOwnProperty.call(it, k) && !(k in o)) o[k] = it[k];
      return o;
    });
  }
  return out;
}

/** Needed column: is this key a parameter sent but not in the sheet? Set while drawing (see payloadPanel). */
let extraAt = () => false;
const REMOVAL_CHIP = '<span class="rm-chip" title="Not in the QA sheet: remove it from the push, or add it to the sheet if it is needed.">Recommend removal</span>';
function extraResolver(o) {
  const ev = new Set(o.extras?.event ?? []);
  const item = new Set(o.extras?.item ?? []);
  return (key, path) => key !== null && (/\.items\.\d+\.[^.]+$/.test(path) ? item.has(key) : /^root(\.ecommerce)?\.[^.]+$/.test(path) && ev.has(key));
}

/** A sheet parameter in params: the name itself, else a dotted path (user.id; ecommerce.value is unwrapped). Same as src/dataLayer.js. */
function paramValue(params, name) {
  if (!params || name == null) return undefined;
  const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
  if (has(params, name)) return params[name];
  if (!String(name).includes('.')) return undefined;
  const parts = String(name).split('.');
  if (parts[0] === 'ecommerce' && parts.length > 1 && !has(params, 'ecommerce')) parts.shift();
  let v = params;
  for (const p of parts) {
    if (v === null || typeof v !== 'object' || !has(v, p)) return undefined;
    v = v[p];
  }
  return v;
}

/**
 * Type a value is shown as, set while one payload is drawn (see payloadPanel): 'string' | 'number' | null.
 * The Android log line has no types, so: the type Firebase's upload log recorded for this parameter,
 * else the sheet's Parameter Type, else a guess from the value.
 */
let kindAt = () => null;
const sheetKind = (t) => {
  const s = String(t ?? '').trim().toLowerCase();
  if (/^(number|numeric|int|integer|long|float|double|decimal|currency)$/.test(s)) return 'number';
  if (/^(string|text|str)$/.test(s)) return 'string';
  return null;
};
function kindResolver(e, o) {
  const sheet = new Map(e.rows.filter((r) => r.param).map((r) => [`${r.level === 'item' ? 'item' : 'event'}|${r.param}`, sheetKind(r.type)]));
  return (path) => {
    const key = path.slice(path.lastIndexOf('.') + 1);
    const level = /\.items\.\d+\.[^.]+$/.test(path) ? 'item' : 'event';
    return o.types?.[`${level}|${key}`] ?? sheet.get(`${level}|${key}`) ?? null;
  };
}

/**
 * Received column: a tag with the type the app actually sent, from Firebase's upload log
 * (string / number), plus array / bundle for nested values. Red when it differs from the sheet's
 * Parameter Type; "unconfirmed" while the upload log for this fire hasn't been captured.
 */
let typeTagAt = () => '';
function typeTagger(e, o) {
  const sheet = new Map(e.rows.filter((r) => r.param).map((r) => [`${r.level === 'item' ? 'item' : 'event'}|${r.param}`, { kind: sheetKind(r.type), raw: r.type }]));
  return (path, v) => {
    const key = path.slice(path.lastIndexOf('.') + 1);
    if (path === 'root.event' || isInternal(key) || /^\d+$/.test(key)) return ''; // event name; Firebase's own ga_* fields; item positions
    if (Array.isArray(v)) return '<span class="type-tag" title="Sent as an array">array</span>';
    if (v && typeof v === 'object') return '<span class="type-tag" title="Sent as a bundle">bundle</span>';
    const level = /\.items\.\d+\.[^.]+$/.test(path) ? 'item' : 'event';
    const actual = o.types?.[`${level}|${key}`];
    const want = sheet.get(`${level}|${key}`);
    // Website pushes carry real JS types, so a value without one is null / undefined: nothing to tag.
    if (!actual && S.platform === 'web') return '';
    if (!actual) return '<span class="type-tag unknown" title="Type not confirmed yet: Firebase\'s upload log for this event has not been captured (it usually follows within a few seconds)">unconfirmed</span>';
    if (want?.kind && want.kind !== actual) return `<span class="type-tag mismatch" title="The sheet expects ${esc(want.raw)}">${actual} · sheet: ${esc(want.raw)}</span>`;
    return `<span class="type-tag" title="Sent as a ${actual}">${actual}</span>`;
  };
}

/** Copy of a payload where values of number type become JSON numbers; everything else stays a string. */
function typedJson(v, kind, path = 'root') {
  if (Array.isArray(v)) return v.map((x, i) => typedJson(x, kind, `${path}.${i}`));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, typedJson(x, kind, `${path}.${k}`)]));
  if (v === UNDEFINED_VALUE) return null; // JSON has no undefined
  const s = String(v);
  return (kind(path) ?? (NUM.test(s) ? 'number' : 'string')) === 'number' && NUM.test(s) ? Number(s) : v;
}

function leaf(v, path = '') {
  const s = String(v);
  if (s === '') return '<span class="s">""</span>';
  if (v === UNDEFINED_VALUE) return '<span class="nul" title="The site pushed this key with the value undefined">undefined</span>';
  if (/^(null|undefined)$/.test(s)) return `<span class="nul">${s}</span>`;
  const kind = kindAt(path) ?? (NUM.test(s) ? 'number' : 'string');
  if (kind === 'number' && NUM.test(s)) return `<span class="n">${esc(s)}</span>`;
  return `<span class="s" dir="auto">"${esc(s)}"</span>`;
}

const isBranch = (v) => v && typeof v === 'object';

/** Collapsible tree: each object/array is a <details>; open state survives live refreshes. */
function tree(occId, col, key, v, path, depth, bad = new Map()) {
  if (depth === 0) {
    // Root: list its keys directly, no extra toggle line.
    return Object.entries(v).map(([k, x]) => tree(occId, col, k, x, `${path}.${k}`, 1, bad)).join('');
  }
  const itemMatch = /^root\.items\.(\d+)$/.exec(path);
  const flag = itemMatch && bad.has(Number(itemMatch[1]))
    ? ` <span class="item-flag" title="${esc(bad.get(Number(itemMatch[1])).map((p) => `${p.param}: ${p.reason}`).join('\n'))}">${bad.get(Number(itemMatch[1])).length} issue${bad.get(Number(itemMatch[1])).length === 1 ? '' : 's'}</span>`
    : '';
  const label = typeof key === 'number'
    ? `<span class="idx">${key}</span><span class="p">: </span>`
    : `<span class="k${isInternal(String(key)) ? ' dim' : ''}">${esc(key)}</span><span class="p">: </span>`;
  if (!isBranch(v)) {
    const fb = (key === 'firebase_error' || key === '_err') ? ` <span class="fb-tag" title="See the Firebase errors panel above">Firebase error ${esc(v)}</span>` : '';
    return `<div class="line${fb ? ' fb-line' : ''}">${label}${leaf(v, path)}${typeTagAt(path, v)}${fb}</div>`;
  }
  const arr = Array.isArray(v);
  const entries = arr ? v.map((x, i) => [i, x]) : Object.entries(v);
  const nodeKey = `${occId}|${col}|${path}`;
  // Default: everything open except items after the first.
  const defOpen = !(/\.items\.\d+$/.test(path) && !/\.items\.0$/.test(path));
  const open = nodeState.has(nodeKey) ? nodeState.get(nodeKey) : expandAll[occId] ?? defOpen;
  const summary = arr ? `[ ${entries.length} item${entries.length === 1 ? '' : 's'} ]` : `{ ${entries.length} props }`;
  const children = entries.map(([k, x]) => tree(occId, col, k, x, `${path}.${k}`, depth + 1, bad)).join('');
  return `<details data-node="${esc(nodeKey)}" ${open ? 'open' : ''}><summary>${label}<span class="sum">${summary}</span>${typeTagAt(path, v)}${flag}</summary><div class="kids">${children}</div></details>`;
}

/**
 * Object-tree view ({ … } / [ … ] with closing braces), like a dataLayer inspector.
 * Collapsed objects show "{ 15 props }"; open ones show "{" … "}". Array elements have no index label.
 */
function objTree(occId, col, key, v, path, bad) {
  const extra = extraAt(key, path);
  const label = key === null ? '' : `<span class="k${isInternal(String(key)) || extra ? ' dim' : ''}">${esc(key)}</span><span class="p">: </span>`;
  const chip = extra ? ` ${REMOVAL_CHIP}` : '';
  if (!isBranch(v)) return `<div class="line">${label}${leaf(v, path)}${chip}</div>`;
  const arr = Array.isArray(v);
  const entries = arr ? v.map((x, i) => [i, x]) : Object.entries(v);
  const [o, c] = arr ? ['[', ']'] : ['{', '}'];
  const nodeKey = `${occId}|${col}|${path}`;
  const defOpen = !(/\.items\.\d+$/.test(path) && !/\.items\.0$/.test(path));
  const open = nodeState.has(nodeKey) ? nodeState.get(nodeKey) : expandAll[occId] ?? defOpen;
  const itemMatch = /\.items\.(\d+)$/.exec(path);
  const problems = itemMatch ? bad.get(Number(itemMatch[1])) : null;
  const flag = problems ? ` <span class="item-flag" title="${esc(problems.map((p) => `${p.param}: ${p.reason}`).join('\n'))}">${problems.length} issue${problems.length === 1 ? '' : 's'}</span>` : '';
  const sum = arr ? `[ ${entries.length} item${entries.length === 1 ? '' : 's'} ]` : `{ ${entries.length} props }`;
  const kids = entries.map(([k, x]) => objTree(occId, col, arr ? null : k, x, `${path}.${k}`, bad)).join('');
  return `<details data-node="${esc(nodeKey)}" ${open ? 'open' : ''}><summary>${label}<span class="p open-txt">${o}</span><span class="sum">${sum}</span>${flag}${chip}</summary><div class="kids">${kids}</div><div class="line"><span class="p">${c}</span></div></details>`;
}

function payloadPanel(e, o) {
  const received = receivedPayload(e, o);
  const needed = neededPayload(e, o);
  const bad = new Map((o.items?.bad ?? []).map((b) => [b.index, b.problems]));
  const col = (title, sub, key, data, style = 'plain') => `
    <div class="pl-col">
      <div class="pl-head"><div><b>${title}</b><div class="note-muted">${sub}</div></div>
        <span class="row">
          <button class="btn small icon" data-act="snap" data-col="${key}" data-id="${o.id}" title="Save a screenshot of this data" aria-label="Save a screenshot of ${title}">${CAMERA_ICON}</button>
          <button class="btn small" data-act="copy" data-col="${key}" data-id="${o.id}">Copy JSON</button>
        </span></div>
      <div class="tree${style === 'object' ? ' obj' : ''}" id="tree-${o.id}-${key}">${drawTyped(key, () => (style === 'object' ? objTree(o.id, key, null, data, 'root', bad) : tree(o.id, key, null, data, 'root', 0, bad)))}</div>
    </div>`;
  const drawTyped = (key, draw) => {
    kindAt = kindResolver(e, o);
    if (key === 'received') typeTagAt = typeTagger(e, o); // the type tags show what was sent
    if (key === 'needed') extraAt = extraResolver(o); // sent but not in the sheet: removal chip
    try { return draw(); } finally { kindAt = () => null; typeTagAt = () => ''; extraAt = () => false; }
  };
  return `<div class="payload">
    <div class="payload-meta">
      <span>${o.source ? `User properties sent with <b>${esc(o.source)}</b>` : `<b>${esc(o.name ?? e.name)}</b>`} · ${esc(o.time)} · ${esc(o.screen.label)}</span>
      <span class="row"><button class="btn small" data-act="expand" data-id="${o.id}">Expand all</button><button class="btn small" data-act="collapse" data-id="${o.id}">Collapse all</button></span>
    </div>
    <div class="pl-cols">
      ${col('Received', S.platform === 'web' ? 'Exactly what the site pushed (ecommerce unwrapped)' : 'Exactly what the app sent', 'received', received)}
      ${col('Needed by the sheet', isEcommerce(e) ? 'Only the parameters in the QA sheet, GA4 ecommerce layout' : 'Only the parameters in the QA sheet', 'needed', needed, 'object')}
    </div>
  </div>`;
}

/** Take / Add screenshot buttons; `target` = the data attribute naming what it is for (a fire's data-id, or an event's data-name). */
function shotButtons(target, has, fireId = null) {
  // iPhone: the screenshot is taken on the phone and added from a file (or dropped / pasted on the table).
  // Website: the visible part of the page, or the whole page (scrolled) with "Full page".
  if (S.platform === 'ios') {
    return `<button class="btn small" data-act="add-shot" ${target} title="Choose a screenshot taken on the iPhone. You can also drop it here, or paste it (Ctrl+V)">${has ? 'Replace screenshot' : 'Add screenshot'}</button>`;
  }
  const off = S.capturing ? '' : 'disabled title="Start capture first"';
  const main = `<button class="btn small" data-act="shot" ${target} ${off || (S.platform === 'web' ? 'title="The part of the page you see now"' : '')}>Take screenshot</button>`;
  // A fire: ▾ chooses how it goes in the report (Screen only / Screen + code). An event that never fired has no code.
  const open = fireId != null && shotMenu === fireId && S.capturing;
  const take = fireId == null ? main : `<span class="split">${main}<button class="btn small split-caret" data-act="shot-menu" ${target} ${off} aria-haspopup="menu" aria-expanded="${open}" title="Screen only, or Screen + code">▾</button>${open ? `
      <div class="shot-menu" role="menu">
        <button role="menuitem" data-act="shot" data-mode="screen" ${target}><b>Screen only</b><span>Just the screen</span></button>
        <button role="menuitem" data-act="shot" data-mode="code" ${target}><b>Screen + code</b><span>The screen with the event data beside it</span></button>
      </div>` : ''}</span>`;
  return S.platform === 'web' && !extMode()
    ? `${take}
         <button class="btn small" data-act="shot" data-full="1" ${target} ${S.capturing ? 'title="The whole page, top to bottom"' : 'disabled title="Start capture first"'}>Full page</button>`
    : take;
}

/** Under a manual screenshot: Screen only / Screen + code, and (Screen + code) which items are open in the picture. */
function shotLayoutControls(o, locked) {
  const lay = o.shot.layout ?? { mode: 'code', items: [0] };
  const count = o.items?.count ?? 0;
  const bad = new Map((o.items?.bad ?? []).map((b) => [b.index, b.problems]));
  if (locked) {
    const which = lay.mode === 'code' && count ? ` · item${lay.items.length === 1 ? '' : 's'} ${lay.items.join(', ') || 'none'} open` : '';
    return `<span class="note-muted">${lay.mode === 'screen' ? 'Screen only' : 'Screen + code'}${which}</span>`;
  }
  const seg = (mode, label, tip) => `<button class="${lay.mode === mode ? 'on' : ''}" data-act="shot-layout" data-mode="${mode}" data-id="${o.id}" aria-pressed="${lay.mode === mode}" title="${tip}">${label}</button>`;
  const open = new Set(lay.items);
  const chips = lay.mode === 'code' && count ? `
      <div class="item-pick" title="Items open in the picture; red = has issues">
        <span class="note-muted">Items shown</span>
        <span class="item-strip">${Array.from({ length: count }, (_, i) => {
          const tip = bad.has(i) ? `items[${i}]: ${bad.get(i).map((p) => `${p.param}: ${p.reason}`).join('; ')}` : `items[${i}]: OK`;
          return `<button class="it ${bad.has(i) ? 'it-bad' : 'it-ok'} ${open.has(i) ? 'on' : ''}" data-act="shot-item" data-id="${o.id}" data-index="${i}" aria-pressed="${open.has(i)}" title="${esc(tip)}">${i}</button>`;
        }).join('')}</span>
        ${bad.size ? `<button class="link" data-act="shot-issues" data-id="${o.id}" title="Open only the items with issues">Show issues</button>` : ''}
      </div>` : '';
  return `<div class="shot-layout">
      <div class="shot-seg" role="group" aria-label="In the report">${seg('screen', 'Screen only', 'The screenshot alone')}${seg('code', 'Screen + code', 'The screenshot with the event data beside it')}</div>${chips}
    </div>`;
}

/**
 * An event with no fires: a screenshot of the screen where it should have fired (e.g. a list of items on screen but
 * no view_item_list). Used in the report when the event is marked Done as Failed (not triggered).
 */
function eventShotBox(e, locked) {
  const s = e.eventShot;
  const btn = locked ? '' : shotButtons(`data-name="${esc(e.name)}"`, !!s);
  const help = `<span class="note-muted">No fire to attach a screenshot to. Take one of the screen where <b>${esc(e.name)}</b> should have fired: it goes into the report when you mark this event Done as Failed.</span>`;
  if (!s) return `<div class="shot empty-shot event-shot" ${locked ? '' : `data-event-shot="${esc(e.name)}"`}>${locked ? '<span class="note-muted">No screenshot</span>' : help}${btn}</div>`;
  const when = new Date(s.at).toLocaleTimeString();
  const caption = `${e.name} · not triggered · Manual screenshot at ${when}`;
  return `<div class="shot event-shot" ${locked ? '' : `data-event-shot="${esc(e.name)}"`}>
      <img src="${esc(s.url)}" alt="Screenshot for ${esc(e.name)} (not triggered)" data-act="zoom" data-src="${esc(s.url)}" data-caption="${esc(caption)}" loading="lazy">
      <span class="note-muted">Manual · ${esc(when)}</span>
      ${btn}
    </div>`;
}

function shotBox(e, o) {
  const btn = shotButtons(`data-id="${o.id}"`, !!o.shot, o.id);
  if (!o.shot) return `<div class="shot empty-shot"><span class="note-muted">No screenshot</span>${btn}</div>`;
  const when = new Date(o.shot.at).toLocaleTimeString();
  const both = o.shot.reportUrl; // the tester's own screenshot enlarges to the report's picture (as its layout says)
  const code = both && o.shot.layout?.mode !== 'screen';
  const caption = `${e.name} #${o.n} · ${o.screen.label} · ${o.shot.kind === 'auto' ? 'Auto' : 'Manual'} screenshot at ${when}${both ? (code ? ' · Screen + code, as in the report' : ' · Screen only, as in the report') : ''}`;
  return `<div class="shot">
      <img src="${esc(o.shot.url)}" alt="${S.platform === 'web' ? 'Page' : 'Phone'} screenshot for ${esc(e.name)} #${o.n}" data-act="zoom" data-src="${esc(both || o.shot.url)}" ${both ? `data-fallback="${esc(o.shot.url)}"` : ''} data-caption="${esc(caption)}" loading="lazy">
      <span class="note-muted">${o.shot.kind === 'auto' ? 'Auto' : 'Manual'} · ${esc(when)}</span>
      ${o.shot.kind === 'manual' ? shotLayoutControls(o, e.state !== 'open') : ''}
      ${btn}
    </div>`;
}

/** Result for one row of one fire, with the tester's mark on this fire (res.override) applied on top of the automatic check. */
function rowResult(r, res) {
  if (r.na) return { status: null, html: '<span class="pending">Not Applicable</span>' };
  const o = res.override;
  if (o?.status === 'Passed') return { status: 'Passed', html: `<span class="ok">✔ Passed</span><div class="note-muted">by tester${res.status === 'Failed' ? `; check said: ${esc(res.reason)}` : ''}</div>` };
  if (o?.status === 'Failed') return { status: 'Failed', html: `<span class="bad">✘ Failed</span><div class="reason">by tester${res.status === 'Failed' ? `; check said: ${esc(res.reason)}` : ''}</div>` };
  if (o?.status === 'Not Applicable') return { status: null, html: `<span class="na-res">Not Applicable</span><div class="note-muted">by tester${res.status === 'Failed' ? `; check said: ${esc(res.reason)}` : ''}</div>` };
  return { status: res.status, html: (res.firebaseError ? '<span class="fb-tag">Firebase error</span> ' : '') + resultCell(res.status, res.reason) + itemStrip(res.items) };
}

/** One small box per item for an item-level row: green = OK, red = problem, grey = optional and not sent. */
function itemStrip(items) {
  if (!items?.length || items.length < 2) return '';
  const okCount = items.filter((i) => i.ok).length;
  return `<div class="item-strip" aria-label="${okCount} of ${items.length} items OK">${items.map((i) => {
    const cls = !i.ok ? 'it-bad' : i.optionalMissing ? 'it-skip' : 'it-ok';
    const tip = !i.ok ? `items[${i.index}]: ${i.reason}` : i.optionalMissing ? `items[${i.index}]: optional, not sent` : `items[${i.index}]: OK`;
    return `<span class="it ${cls}" title="${esc(tip)}">${i.index}</span>`;
  }).join('')}<span class="note-muted">${okCount}/${items.length} OK</span></div>`;
}

/** Where a Firebase error points: the sheet row, the item, or the event as a whole. */
function errorWhere(e) {
  const parts = [];
  if (e.param) parts.push(`row <code>${esc(e.param)}</code>`);
  else if (e.value && e.target === 'param') parts.push(`parameter <code>${esc(e.value)}</code> (not in the sheet)`);
  else if (e.value && e.target === 'event') parts.push(`event name <code>${esc(e.value)}</code>`);
  else if (e.value && e.target === 'userprop') parts.push(`user property <code>${esc(e.value)}</code>`);
  else parts.push('the whole event');
  if (e.where && e.where.startsWith('items[')) parts.push(`in <b>${esc(e.where)}</b>`);
  return parts.join(' ');
}

function firebaseErrorPanel(title, errors, warnings) {
  if (!errors?.length) return '';
  return `<div class="fb-errors" role="alert">
    <div class="fb-title">${title}</div>
    <ul>${errors.map((e) => `<li>
      <span class="fb-code">Error ${e.code}</span>
      <span><b>${esc(e.meaning)}</b> → ${esc(e.result)}</span>
      <span class="fb-where">Where: ${errorWhere(e)}${e.value && e.param ? ` · firebase_error_value: <code>${esc(e.value)}</code>` : ''}</span>
    </li>`).join('')}</ul>
    ${sdkWarnings(warnings, true)}
  </div>`;
}

/** Firebase SDK warnings logged just before the event: usually the exact reason for an error. */
function sdkWarnings(warnings, open = false) {
  if (!warnings?.length) return '';
  return `<details class="sdk-warn" ${open ? 'open' : ''}><summary>Firebase SDK messages before this event (${warnings.length})</summary>
    <pre>${warnings.map((w) => `${esc(w.level)} ${esc(w.time ?? '')}  ${esc(w.text)}`).join('\n')}</pre></details>`;
}

/**
 * Header chips: how many items, and "All N OK" when none has a problem. Which items have problems is shown on
 * each item-level row (the small numbered boxes), not as a separate list.
 */
/** The "N items · M failed" chips on a fire's header. */
function itemChips(items) {
  if (!items) return '';
  const n = items.count;
  const bad = items.bad.length;
  const chips = `<span class="items-chip">${n} item${n === 1 ? '' : 's'}</span>${!n ? ''
    : bad ? `<span class="items-bad" title="${bad} of ${n} items have a problem: see the numbered boxes on each item row">${bad}/${n} failed</span>`
    : `<span class="items-ok">All ${n} OK</span>`}`;
  return chips;
}

const CHEVRON = '<svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"><path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';

function occurrenceCard(e, o, latestId) {
  const chosen = e.chosen === o.id;
  const expanded = occToggled.has(o.id) ? occToggled.get(o.id) : o.id === latestId;
  const locked = e.state !== 'open';
  const byRow = new Map(o.rows.map((r) => [r.row, r]));
  const paramRows = e.rows.filter((r) => r.param);
  const results = paramRows.map((r) => rowResult(r, byRow.get(r.row) ?? {}));
  const fireStatus = results.some((x) => x.status === 'Failed') || o.firebaseErrors?.length ? 'Failed' : 'Passed';
  const rows = paramRows.map((r, i) => {
    const res = byRow.get(r.row) ?? {};
    return `<tr class="${r.na ? 'na' : ''}">
      <td class="param">${esc(r.param)}${r.optional ? ' <span class="opt">optional</span>' : ''}${r.description ? `<div class="desc">${esc(r.description)}</div>` : ''}</td>
      <td>${esc(r.type)}</td>
      <td>${r.level === 'item' ? 'Item' : 'Event'}</td>
      <td class="val" dir="auto">${res.value ? esc(res.value) : '<span class="muted">—</span>'}</td>
      <td class="res">${results[i].html}</td>
      <td class="mark">${overrideCell(o.id, r, res.override, true, locked)}</td>
    </tr>`;
  }).join('');
  const open = openPayloads.has(o.id);
  // Website: the screenshot sits behind a footer button (hidden by default) so the table gets the full width.
  const web = S.platform === 'web';
  const shotOpen = web && openShots.has(o.id);
  const shotLabel = o.shot ? `${o.shot.kind === 'auto' ? 'Auto' : 'Manual'} ${new Date(o.shot.at).toLocaleTimeString()}` : 'none';
  const shotToggle = web
    ? `<button class="btn small" data-act="shot-panel" data-id="${o.id}" aria-expanded="${shotOpen}">${shotOpen ? 'Hide screenshot ▴' : `Screenshot ▾ <span class="note-muted">· ${esc(shotLabel)}</span>`}</button>`
    : '';
  return `
    <article class="occ ${chosen ? 'chosen' : ''} ${expanded ? '' : 'collapsed'}" data-occ-card="${o.id}">
      <header class="occ-head">
        <div class="occ-title">
          <button class="occ-toggle" data-act="occ-toggle" data-id="${o.id}" aria-expanded="${expanded}" title="${expanded ? 'Collapse' : 'Expand'} this table">${CHEVRON}</button>
          <span class="occ-n">#${o.n}</span>
          <span class="occ-time">${esc(o.time.split(' ').pop())}</span>
          ${o.source ? `<span class="occ-src" title="The event these user properties were sent with">${esc(o.source)}</span>` : ''}
          ${o.screen.url
            ? `<span class="occ-screen page" title="${esc(o.screen.url)}">${esc(o.screen.label)}</span>`
            : `<span class="occ-screen" title="Screen the event fired on">${esc(o.screen.label)}</span>`}
          ${itemChips(o.items)}
        </div>
        <div class="occ-side">
          <span class="chip ${fireStatus}">${fireStatus}</span>
          ${chosen
            ? `<span class="used">✓ Used for report</span>${locked ? '' : `<button class="btn small" data-act="unchoose" data-name="${esc(e.name)}">Unselect</button>`}`
            : locked ? '' : `<button class="btn small primary" data-act="choose" data-name="${esc(e.name)}" data-id="${o.id}">Use for report</button>`}
        </div>
      </header>
      ${expanded ? `${o.parseError ? '<div class="hint wait">Android cut this event off at its 4 KB log limit. Waiting for Firebase\'s upload log, which has the full data (usually 1–2 seconds)…</div>' : ''}
      ${o.completedFromUpload ? '<div class="hint">Full data read from Firebase\'s upload log. The event line itself was cut off by Android\'s 4 KB log limit.</div>' : ''}
      ${firebaseErrorPanel(`Firebase reported ${o.firebaseErrors?.length} error${o.firebaseErrors?.length === 1 ? '' : 's'} on this fire`, o.firebaseErrors, o.warnings)}
      <div class="occ-body${web ? ' full' : ''}">
        <div class="tbl-wrap"><table${markAsMenu() ? ' class="mark-as"' : ''}>
          <thead><tr><th>${e.userProps ? 'User property' : 'Parameter'}</th><th>Type</th><th>Level</th><th>Value</th><th>Result</th><th class="mark">${markAsMenu() ? 'Mark As' : "Tester's mark"}</th></tr></thead>
          <tbody>${rows}</tbody>
        </table></div>
        ${web ? '' : shotBox(e, o)}
      </div>
      ${o.firebaseErrors?.length ? '' : `<div class="occ-warn">${sdkWarnings(o.warnings)}</div>`}
      <div class="occ-foot">
        <button class="btn small" data-act="payload" data-id="${o.id}" aria-expanded="${open}">${open ? 'Hide event data ▴' : 'Show event data ▾'}</button>
        ${shotToggle}
      </div>
      ${shotOpen ? `<div class="shot-panel">${shotBox(e, o)}</div>` : ''}
      ${open ? payloadPanel(e, o) : ''}` : ''}
    </article>`;
}

// Server updates arrive often (every fire anywhere, every push): the event's panel is only rebuilt when something it
// shows changed, so hovers, text selection and screenshots aren't redrawn for nothing. Local changes pass force.
let detailSig = '';
let detailAfterBlur = false;
function renderDetail(force = false) {
  const box = $('#detail');
  const active = document.activeElement;
  if (!force && active && box.contains(active) && active.matches('input[data-note], select[data-ev-status]')) {
    // Don't wipe what the tester is typing; refresh once they leave the field (one refresh, however many updates came).
    if (!detailAfterBlur) {
      detailAfterBlur = true;
      active.addEventListener('blur', () => setTimeout(() => { detailAfterBlur = false; renderDetail(); }, 250), { once: true });
    }
    return;
  }
  const e = currentEvent();
  const sig = JSON.stringify([e, S.capturing, S.platform, S.web?.mode, markAsMenu(), S.statusColors, e?.userPropFallback ? S.userProps : null]);
  if (!force && sig === detailSig && box.childElementCount) return;
  detailSig = sig;
  if (!e) { box.innerHTML = '<p class="empty">No events found in the sheet.</p>'; return; }

  const done = e.state !== 'open'; // done, from sheet or Not Applicable: locked until reopened
  let actions = '';
  if (done) actions = `<button class="btn" data-act="event" data-action="reopen" data-name="${esc(e.name)}" title="Take this event out of ${e.state === 'na' || e.state === 'nt' ? STATE_LABEL[e.state] : 'Done'} to change its tables or marks">Reopen</button>`;
  else actions = `
    <button class="btn primary" data-act="event" data-action="done" data-name="${esc(e.name)}" title="Needs a table chosen with Use for report and the Event status (no fires: Event status Failed is enough)">Mark as Done</button>
    <button class="btn" data-act="event" data-action="refresh" data-name="${esc(e.name)}" title="Clear this event's tables and marks and start over">Refresh</button>`;

  let hint = '';
  if (e.state === 'na' || e.state === 'nt') hint = `<div class="hint">Marked <b>${STATE_LABEL[e.state]}</b>: the event and its parameters go into the report as ${STATE_LABEL[e.state]}. Press <b>Reopen</b> to change it.</div>`;
  else if (e.state === 'done' && S.capturing) hint = '<div class="hint">Signed off: this goes into the report as shown. Press <b>Reopen</b> to change anything.</div>';
  else if (!S.capturing) hint = `<div class="hint wait">Capture is not running. ${S.platform === 'web' ? 'Open the site again' : S.platform === 'ios' ? 'Start the iPhone proxy again' : 'Connect the phone and start capture again'} from the setup step.</div>`;
  else if (!done && !e.fired) hint = `<div class="hint wait">Waiting for <b>${esc(e.name)}</b>. Follow the steps below on the ${S.platform === 'web' ? 'website' : 'phone'}; each time it fires, a table appears here.</div>`;
  if ((e.state === 'open' || e.state === 'sheet') && e.sheetStatus) {
    hint += `<div class="hint">The uploaded sheet already has <b>${esc(e.sheetStatus)}</b> for this event. It stays in the report unless you mark this event Done again.${e.state === 'sheet' ? ' Press <b>Reopen</b> to test it again.' : ''}</div>`;
  }

  const ticked = checks[e.name] ?? new Set();
  const trigger = e.trigger.length
    ? `<div><h2>Event Trigger</h2><ul class="trigger">${e.trigger.map((s, i) => `
        <li><label><input type="checkbox" data-event="${esc(e.name)}" data-step="${i}" ${ticked.has(i) ? 'checked' : ''}><span>${esc(s)}</span></label></li>`).join('')}</ul></div>`
    : '<p class="muted">No Event Trigger steps in the sheet for this event.</p>';

  // Report summary: what goes into the sheet for this event, and the tester's call on the event as a whole.
  const n = e.occurrences.length;
  // Always shown, so the Event status (e.g. Not Applicable / Not Tested) can be set before the event fires.
  const chosenOcc = e.occurrences.find((o) => o.id === e.chosen);
  let source;
  if (e.state === 'na' || e.state === 'nt') source = `The whole event goes into the report as <b>${STATE_LABEL[e.state]}</b>.`;
  else if (!n) source = 'No fires yet. Set the Event status to <b>Failed</b> to mark it Done as not triggered (its parameters fail too), or choose Not Applicable / Not Tested.';
  else if (chosenOcc) source = `Report uses fire <b>#${chosenOcc.n}</b> (${esc(chosenOcc.screen.label)}).`;
  else source = `No table chosen yet: pick one with <b>Use for report</b> before marking Done${n > 1 ? ` (the status shown combines all ${n} fires until then)` : ''}.`;
  const evOverride = `<span class="ev-override">Event status: ${eventStatusCell(e, done)}</span>`;
  const report = `<div class="report-bar">${statusChip(e.status)}<span>${source}</span>${evOverride}</div>`;

  let body;
  if (!n) {
    // Not Applicable / Not Tested: no screenshot goes into the report, so none is asked for.
    const shotArea = e.state === 'na' || e.state === 'nt' ? '' : eventShotBox(e, done);
    body = `<div class="empty-occ">No <b>${esc(e.name)}</b> captured yet. Each time it fires, a new table appears here.</div>${shotArea}`;
  } else {
    body = `<div class="occ-list">${e.occurrences.map((o) => occurrenceCard(e, o, e.occurrences[0].id)).join('')}</div>`;
  }

  // Firebase rejected the event (separate "error" event) or reported errors not tied to one row.
  const rejected = (e.firebaseErrors ?? []).filter((x) => x.where === 'error event');
  const eventWide = (e.firebaseErrors ?? []).filter((x) => x.where !== 'error event');
  const fbBanner = firebaseErrorPanel(`Firebase rejected <b>${esc(e.name)}</b>: it was not logged`, rejected, rejected.flatMap((r) => r.warnings ?? []))
    + (eventWide.length && !e.occurrences.length ? firebaseErrorPanel('Firebase errors on this event', eventWide, []) : '');

  box.innerHTML = `
    ${fbBanner}
    <div class="detail-head">
      <div class="left"><h3>${esc(e.name)}</h3>
        <span class="muted"><span class="state ${e.state}">${STATE_LABEL[e.state]}</span> · fired ${e.fired}×</span></div>
      <div class="actions">${actions}</div>
    </div>
    ${hint}
    ${trigger}
    ${report}
    ${body}`;
  placeShotMenu();
}

/**
 * The Take screenshot ▾ menu floats over the page (position: fixed), so the table card's edge can't cut it off:
 * under the ▾, right-aligned to it; above it when there isn't room below; always inside the window.
 */
function placeShotMenu() {
  placeMenu(document.querySelector('.shot-menu'), '.split-caret');
  placeMenu(document.querySelector('.mark-menu'), '.mark-kebab'); // Mark As ⋮ (Website), placed the same way
}
function placeMenu(menu, anchorSel) {
  const caret = menu?.parentElement.querySelector(anchorSel);
  if (!menu || !caret) return;
  const b = caret.getBoundingClientRect();
  const m = menu.getBoundingClientRect();
  const gap = 4;
  const below = b.bottom + gap + m.height <= window.innerHeight - 8;
  const top = below ? b.bottom + gap : Math.max(8, b.top - gap - m.height);
  const left = Math.min(Math.max(8, b.right - m.width), window.innerWidth - m.width - 8);
  menu.style.top = `${top}px`;
  menu.style.left = `${left}px`;
}
// The menu is placed against the window: it follows its ▾ when the page under it scrolls or the window resizes.
// Scrolling fires many times a frame: place the menu once per frame.
let shotMenuFrame = 0;
const placeShotMenuSoon = () => { if (!shotMenuFrame) shotMenuFrame = requestAnimationFrame(() => { shotMenuFrame = 0; placeShotMenu(); }); };
document.addEventListener('scroll', placeShotMenuSoon, { capture: true, passive: true });
window.addEventListener('resize', placeShotMenuSoon);

function flat(params) {
  return Object.entries(params || {})
    .filter(([k]) => !isInternal(k))
    .map(([k, v]) => `${k}=${Array.isArray(v) ? `[${v.length} items]` : typeof v === 'object' ? '{…}' : v}`)
    .join(', ');
}

const COPY_ICON = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M10.5 3.5v-.5a1.5 1.5 0 0 0-1.5-1.5H4A1.5 1.5 0 0 0 2.5 3v5A1.5 1.5 0 0 0 4 9.5h.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';

function renderFeed() {
  $('#feed-count').textContent = `${S.totalCaptured} captured`;
  setHtml($('#feed'), S.feed.length
    ? S.feed.map((f) => `<li class="${f.firebaseError ? 'fb' : f.inSpec ? '' : 'out'}${f.inSpec ? ' jump' : ''}" title="${esc(f.firebaseError ?? JSON.stringify(f.params))}"${f.inSpec ? ` data-act="feed-jump" data-name="${esc(f.name)}" data-id="${f.id}"` : ''}>
        <button class="feed-copy" data-act="feed-copy" data-id="${f.id}" title="Copy event data" aria-label="Copy event data">${COPY_ICON}</button>
        <span class="time">${esc(f.time.split(' ').pop())}</span>
        <span class="fname">${f.firebaseError ? '⚠ ' : ''}${esc(f.name)}${f.frame ? ' <span class="muted" title="Pushed inside an embedded frame (ad, widget): not checked against the sheet">(iframe)</span>' : ''}${f.screen ? ` <span class="muted">@ ${esc(f.screen)}</span>` : ''}</span>
        <span class="params" dir="auto">${esc(f.firebaseError ?? flat(f.params))}</span></li>`).join('')
    : `<li class="empty">${S.capturing ? (S.platform === 'web' ? 'Waiting for dataLayer pushes from the site…' : 'Waiting for Firebase events from the app…') : 'No events yet.'}</li>`);
}

// ---------- Android flow: Connect → QA sheet → Test ----------
// The phone is connected and capturing before the sheet is uploaded; each step checks what it needs before moving on.
const inStagedFlow = () => !!S?.stage;
// pkg: the app ticked in step 2 (the search field only filters the list, it never sets the app).
// listFor: the phone whose app list is loaded; listError: why the last list read failed (shown while retrying).
const as = { serial: null, pkg: null, chosen: '', checks: null, listFor: null, listError: null, polling: false, busy: false };
const ANDROID_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 16V11a7 7 0 0 1 14 0v5z"/><path d="M7.5 5.5 6 3.5M16.5 5.5 18 3.5M8 16v4M16 16v4M3 12v4M21 12v4"/></svg>';
const isWifiSerial = (serial) => /^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(serial) || /_adb-tls-connect\./.test(serial);

async function setStage(stage) {
  await post('/api/stage', { stage });
}

/** Asks the server what adb sees: devices, and whether the app is installed on the chosen one. */
async function refreshAndroidChecks({ list = false } = {}) {
  const q = new URLSearchParams({ serial: as.serial ?? '', pkg: as.pkg ?? '' });
  if (list) q.set('list', '1');
  const res = await fetch(`/api/android/checks?${q}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Could not ask adb for devices');
  const serial = q.get('serial');
  if (list) {
    // The list counts as loaded only when this phone returned apps; a failed or empty read is retried on the next poll.
    if (data.packages?.length && serial === as.serial) as.listFor = serial;
    else if (as.listFor === serial) as.listFor = null;
    as.listError = data.packagesError || (data.packages && !data.packages.length ? 'The phone returned no apps.' : null);
  }
  // Keep the apps from the last good read (polls don't read the list).
  if (!data.packages && as.checks?.packages && as.listFor === as.serial) data.packages = as.checks.packages;
  as.checks = data;
  // Pick the device: keep the chosen one while it's listed; else the only ready one.
  const ready = data.devices.filter((d) => d.state === 'device');
  if (!data.devices.some((d) => d.serial === as.serial)) as.serial = ready.length === 1 ? ready[0].serial : (S?.serial && ready.some((d) => d.serial === S.serial) ? S.serial : null);
  // A phone that went away (unplugged, offline) gets its apps read again when it comes back.
  if (as.listFor && !ready.some((d) => d.serial === as.listFor)) as.listFor = null;
  const listStored = as.listFor === as.serial && !!as.checks.packages?.length;
  if (!list && as.serial && ready.some((d) => d.serial === as.serial) && !listStored) {
    return refreshAndroidChecks({ list: true }); // apps of this phone not loaded yet: load them
  }
  renderAndroidSetup();
}

/** Re-reads devices every 3 s while the Connect step is shown (stops by itself when the tester moves on). */
function pollAndroid() {
  if (as.polling) return;
  as.polling = true;
  const poll = () => {
    if (!inStagedFlow() || S.platform !== 'android' || S.stage !== 'setup') { as.polling = false; return; }
    if (document.hidden) { setTimeout(poll, 3000); return; }
    refreshAndroidChecks().catch(() => {}).finally(() => setTimeout(poll, 3000));
  };
  poll();
}

function renderAndroidSetup() {
  const c = as.checks;
  const capturing = S.capturing && S.platform === 'android';
  if (capturing && S.serial) as.serial = S.serial; // while capturing, the chosen device is the one capturing
  // Devices
  const box = $('#as-devices');
  if (!c) {
    box.innerHTML = '<div class="dev-empty"><span class="spin"></span><span>Looking for devices…</span></div>';
  } else if (!c.adb.ok) {
    box.innerHTML = `<div class="dev-empty bad"><b>adb was not found.</b><span>${esc(c.adb.error)}</span><span class="muted small">Install Android SDK Platform-Tools and add it to PATH, or start the tool with <code>--adb &lt;path&gt;</code>.</span></div>`;
  } else if (!c.devices.length) {
    box.innerHTML = `<div class="dev-empty">
      <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="2" width="12" height="20" rx="2"/><path d="M11 18h2"/></svg>
      <b>No devices found</b><span class="muted">Connect via USB with USB debugging on, or <button type="button" class="link" data-act="as-pair">pair over Wi-Fi</button>.</span></div>`;
  } else {
    box.innerHTML = c.devices.map((d) => {
      const sel = d.serial === as.serial;
      const ready = d.state === 'device';
      const pill = ready ? '<span class="pill ok">Ready</span>'
        : d.state === 'unauthorized' ? '<span class="pill warn">Tap “Allow” on the phone</span>'
          : `<span class="pill bad">${esc(d.state === 'offline' ? 'Offline: reconnect' : d.state)}</span>`;
      const locked = capturing && !sel;
      return `<button type="button" class="dev${sel ? ' sel' : ''}" role="radio" aria-checked="${sel}" data-serial="${esc(d.serial)}"${ready && !locked ? '' : ' disabled'}>
        <span class="dev-icon">${ANDROID_ICON}</span>
        <span class="dev-text"><b>${esc(d.model ? d.model.replace(/_/g, ' ') : ready ? 'Android device' : 'Waiting for permission')}</b><span class="muted small">${esc(d.serial)} · ${isWifiSerial(d.serial) ? 'Wi-Fi' : 'USB'}</span></span>
        ${pill}
      </button>`;
    }).join('');
  }
  $('#as-dev-note').textContent = c?.adb.ok ? `adb ${c.adb.version}` : '';

  // Steps 2 and 3 appear once step 1 is done (a ready device is chosen), like the iOS and Website screens.
  const devOk = !!(as.serial && c?.devices.some((d) => d.serial === as.serial && d.state === 'device'));
  const stepOneDone = devOk || capturing;
  $('#as-app-block').hidden = !stepOneDone;
  $('#as-capture-block').hidden = !stepOneDone;

  // 2. Installed apps: tick one; the search field only filters.
  if (!as.pkg && S.pkg) as.pkg = S.pkg; // reopened session or capture already running
  const listLoaded = !!c?.packages?.length && as.listFor === as.serial;
  const list = listLoaded ? c.packages : [];
  if (as.pkg && !capturing && listLoaded && list.length && !list.includes(as.pkg)) as.pkg = null; // gone from this phone
  const pkg = as.pkg ?? '';
  const query = $('#as-pkg-search').value.trim().toLowerCase();
  const shown = query ? list.filter((p) => p.toLowerCase().includes(query)) : [...list];
  if (pkg && !shown.includes(pkg)) shown.unshift(pkg); // the ticked app stays visible while filtering
  const appBox = $('#as-apps');
  if (!appBox.contains(document.activeElement)) {
    appBox.innerHTML = !listLoaded && stepOneDone
      ? `<div class="empty"><span class="spin"></span><span>${as.listError ? `Couldn’t read the apps on this phone yet: ${esc(as.listError)} Retrying…` : 'Loading the apps installed on this phone…'}</span></div>`
      : shown.length
        ? shown.map((p) => {
          const on = p === pkg;
          return `<label class="app${on ? ' on' : ''}"><input type="radio" name="as-app" value="${esc(p)}"${on ? ' checked' : ''}>`
            + `<code>${esc(p)}</code>${on ? '<span class="tag">SELECTED</span>' : ''}</label>`;
        }).join('')
        : `<div class="empty">${query ? `No app matches “${esc(query)}”.` : 'No apps found on this phone. Press Refresh.'}</div>`;
  }
  const matches = list.filter((p) => p.toLowerCase().includes(query)).length;
  $('#as-pkg-note').innerHTML = !listLoaded ? ''
    : `<span class="muted">${list.length} apps installed on this phone${query ? ` · ${matches} match` : ''}. Tick the app to debug.</span>`;

  // 3. Follows step 2: only the app ticked in the loaded list of a ready phone (while capturing, the captured app until another is ticked).
  const chosen = devOk && listLoaded && list.includes(pkg) ? pkg : capturing ? (S.pkg ?? '') : '';
  as.chosen = chosen;
  const pkgInfo = chosen && c?.package?.name === chosen ? c.package : null;
  $('#as-chosen').innerHTML = !chosen ? '<span class="muted">Choose the app to debug in step 2.</span>'
    : `App to debug: <code>${esc(chosen)}</code>${pkgInfo?.installed && pkgInfo.version ? ` <span class="muted">· v${esc(pkgInfo.version)}</span>` : ''}`
      + (pkgInfo && !pkgInfo.installed && !capturing ? ' <span class="bad-text">· Not installed on this phone</span>' : '')
      + (capturing && S.pkg && S.pkg !== chosen ? ' <span class="muted">· press Restart capture to switch to it</span>' : '')
      + (capturing && !devOk ? ' <span class="bad-text">· Phone disconnected: reconnect it to restart capture</span>' : '');

  // Capture row
  $('#as-start').querySelector('span').textContent = as.busy ? 'Starting…' : capturing ? 'Restart capture' : 'Start capture';
  $('#as-start').disabled = as.busy || !chosen || !devOk; // a ready phone and an app ticked in step 2
  $('#as-start').classList.toggle('primary', !capturing);
  $('#as-stop').hidden = !capturing;
  $('#as-live').hidden = !capturing;
  if (capturing) $('#as-live-text').textContent = `Capturing · ${S.device?.model?.replace(/_/g, ' ') || S.serial} · ${S.pkg}`;

  // Checklist
  const unauth = c?.devices.find((d) => d.state === 'unauthorized');
  const pkgOk = capturing ? true : !!(chosen && c?.package?.installed && c.package.name === chosen);
  const debugOk = capturing && S.android.debugMode;
  const seen = S.android.eventsSeen;
  const items = [
    { ok: !!c?.adb.ok, label: 'adb found', detail: c?.adb.ok ? c.adb.version : c ? 'Install Android platform-tools' : 'Checking…' },
    { ok: devOk || (capturing && !!S.serial), label: 'Device connected and authorized', detail: devOk || capturing ? (S.device?.model || as.serial || '').replace(/_/g, ' ') : unauth ? 'Unlock the phone and tap Allow on “Allow USB debugging?”' : 'Connect a phone (USB or Wi-Fi)' },
    { ok: pkgOk, label: 'App installed', detail: pkgOk ? (capturing ? S.pkg : chosen) : chosen ? (pkgInfo ? 'Not found on the phone' : 'Checking…') : 'Tick the app to debug in step 2' },
    { ok: !!debugOk, label: 'Firebase debug mode on', detail: debugOk ? 'debug.firebase.analytics.app set' : capturing ? 'The phone did not keep the setting: restart capture' : 'Turned on by Start capture' },
    { ok: capturing, label: 'Capture running', detail: capturing ? 'Reading the phone’s Firebase log' : 'Press Start capture' },
    { ok: seen > 0, optional: true, label: 'First Firebase event received', detail: seen ? `${seen} so far · last: ${S.android.lastEvent?.name ?? ''}` : capturing ? 'Open the app and tap around' : 'Recommended' },
  ];
  renderChecklist('#as-checks', items, capturing);
  const required = items.filter((x) => !x.optional).every((x) => x.ok);
  const cont = $('#as-continue');
  cont.disabled = !required;
  $('#as-continue-text').textContent = `${required && !seen ? 'Continue anyway' : 'Continue'}: ${S.specName && !S.sheetReview ? 'start testing' : S.specName ? 'QA sheet' : 'upload the QA sheet'}`;
  $('#as-continue-hint').textContent = !required ? 'Finish the steps above to continue.'
    : seen ? 'Events are coming in. You’re ready.'
      : 'No event yet. Open the app and tap around: in debug mode events show up within seconds. You can also continue and come back.';
}

$('#as-devices').addEventListener('click', (e) => {
  if (e.target.closest('[data-act="as-pair"]')) { openPair(); return; }
  const d = e.target.closest('.dev[data-serial]');
  if (!d || d.disabled) return;
  if (d.dataset.serial !== as.serial && !(S.capturing && S.platform === 'android')) {
    as.pkg = null; // another phone: its apps differ
    $('#as-pkg-search').value = '';
  }
  as.serial = d.dataset.serial;
  as.listFor = null;
  as.listError = null;
  refreshAndroidChecks().catch((err) => showMessage(err.message, 'error'));
  renderAndroidSetup();
});
$('#as-refresh').addEventListener('click', () => run(() => refreshAndroidChecks({ list: true })));
$('#as-pkg-search').addEventListener('input', debounce(() => renderAndroidSetup(), 120)); // the list can hold hundreds of apps
$('#as-apps').addEventListener('change', (e) => {
  if (e.target.name !== 'as-app') return;
  as.pkg = e.target.value;
  e.target.blur(); // let the list redraw with the new choice
  renderAndroidSetup();
  refreshAndroidChecks().catch(() => {}); // confirms it's installed and reads its version
});
$('#as-start').addEventListener('click', () => run(async () => {
  const pkg = as.chosen; // the app step 3 shows, which follows step 2
  if (!as.serial) throw new Error('Choose a device first (step 1).');
  if (!as.checks?.devices.some((d) => d.serial === as.serial && d.state === 'device')) throw new Error('The phone is not connected. Reconnect it (step 1).');
  if (!pkg) throw new Error('Choose the app to debug (step 2).');
  // Another app than the one captured so far: its events are cleared so the two never mix.
  const n = S.totalCaptured ?? 0;
  if (S.pkg && pkg !== S.pkg && n) {
    const yes = await confirmModal({
      title: `Switch to ${pkg}?`,
      text: `The ${n} event${n === 1 ? '' : 's'} captured from ${S.pkg} are cleared from Live events.${S.specName ? ' This session and its results stay in Sessions; a new session starts with the same QA sheet.' : ''}`,
      ok: 'Switch app',
    });
    if (!yes) return;
  }
  as.busy = true;
  renderAndroidSetup();
  try {
    await post('/api/start', { serial: as.serial, pkg, launch: true }); // always restart: Firebase reads debug mode only at app start
  } finally {
    as.busy = false;
    renderAndroidSetup();
  }
}));
$('#as-stop').addEventListener('click', () => run(() => post('/api/stop')));
$('#as-continue').addEventListener('click', () => run(() => setStage(S.specName && !S.sheetReview ? 'testing' : 'sheet')));

// Setup guides menus (one per platform's setup screen): a button that opens a list of guides.
function setupGuidesMenu(btn, menu) {
  const toggle = (open = menu.hidden) => {
    menu.hidden = !open;
    btn.setAttribute('aria-expanded', String(open));
    if (open) menu.querySelector('button').focus();
  };
  btn.addEventListener('click', () => toggle());
  document.addEventListener('click', (e) => { if (!menu.hidden && !btn.parentElement.contains(e.target)) toggle(false); });
  menu.addEventListener('keydown', (e) => { if (e.key === 'Escape') { toggle(false); btn.focus(); } });
  menu.addEventListener('click', (e) => {
    const b = e.target.closest('[data-guide]');
    if (!b) return;
    toggle(false);
    openGuide(b.dataset.guide, b.querySelector('svg').outerHTML);
  });
}
const GUIDES = {
  'ios-proxy': {
    title: 'Set up the Wi-Fi proxy', sub: 'iPhone and this computer on the same Wi-Fi',
    steps: [
      'Press <b>Start proxy</b> here (it becomes <b>Restart proxy</b> while running). The address to use appears in big type in step 2 (e.g. <code>192.168.1.107:8888</code>); <b>Copy</b> copies it.',
      'On the iPhone: <b>Settings → Wi-Fi</b>. Make sure it is on the same network as this computer.',
      'Tap the <b>ⓘ</b> next to the connected network (tapping the name only reconnects).',
      'Scroll down to <b>Configure Proxy</b> and choose <b>Manual</b>.',
      '<b>Server</b>: the address before the colon · <b>Port</b>: the number after it · leave <b>Authentication</b> off · tap <b>Save</b>.',
      'Open any app or web page on the iPhone. <b>iPhone connected through the proxy</b> ticks in <b>Ready to test?</b> as soon as it uses the proxy, and step 3 (the certificate) appears.',
    ],
    foot: 'The first time, Windows asks whether <b>DataLayer QA</b> (or Node.js) may use the network: choose <b>Allow</b> (private networks). If the iPhone never connects, it is almost always the firewall, a different Wi-Fi, or this computer’s address having changed: try the address under <b>Not working? This computer also has…</b>. A yellow warning in step 2 means this Wi-Fi is set to Public: set it to Private (Windows Settings → Network &amp; internet → Wi-Fi → the network → <b>Network profile type → Private</b>; Norton has its own setting).',
  },
  'ios-cert': {
    title: 'Install & trust the certificate', sub: 'Once per iPhone · step 3 appears once the iPhone uses the proxy',
    steps: [
      'Open <b>Safari</b> (not Chrome) and go to <b>http://qa.cert</b>. Tap <b>1. Install certificate</b>, then <b>Allow</b>.',
      'Open <b>Settings → General → VPN &amp; Device Management</b>, tap <b>DataLayer QA Proxy CA</b>, then <b>Install</b> and enter the passcode.',
      'Open <b>Settings → General → About → Certificate Trust Settings</b> and turn on <b>DataLayer QA Proxy CA</b>. Installing and trusting are two separate steps; this is the one people forget.',
      'Back in Safari on the qa.cert page, tap <b>2. Test the certificate</b>. “Certificate trusted” means you’re done; <b>Certificate trusted</b> ticks here too.',
    ],
    foot: '“Server can’t be found” on qa.cert means the iPhone can’t reach this computer, so it skipped the proxy: check the proxy is running and set, and the firewall (Windows or Norton); on a Public network it usually blocks the iPhone, so set the Wi-Fi to Private. The same page also opens at <code>http://&lt;address shown in step 2&gt;</code>. A red “The iPhone refused the certificate” notice here means the trust step (3) is missing.',
  },
  'ios-app': {
    title: 'Choose the app to test', sub: 'Step 4 · required before Continue',
    steps: [
      'Use the app on the iPhone, then send it to the background for a moment (swipe up to the home screen) so Firebase uploads.',
      'The app appears under <b>Apps sending from this iPhone</b> with its upload count. Choose it; it is tagged <b>TESTING</b>.',
      'Not listed yet? Type its bundle ID under <b>Or type its bundle ID</b> (e.g. <code>sa.com.company.app</code>) and press <b>Choose</b>.',
      '<b>App chosen and sending</b> ticks in <b>Ready to test?</b> once the chosen app’s first upload arrives; then <b>Continue</b> unlocks.',
      'Choosing another app removes the events captured from the previous one (it asks first). Once the QA sheet is in use the app is fixed: to test another app, start a new session.',
    ],
    foot: 'No upload from any app? See <b>Apps with server-side GTM</b>.',
  },
  'ios-late': {
    title: 'Events arrive late', sub: 'iOS sends events in batches',
    steps: [
      'Debug mode can’t be turned on without Xcode, so Firebase on iOS uploads every so often, and when the app goes to the background.',
      'After triggering an event, send the app to the background for a moment (swipe up to the home screen): the upload goes out and the events appear here.',
      'The same goes for setup: <b>Continue</b> stays locked until the chosen app’s first upload arrives (<b>App chosen and sending</b>), so background the app once after choosing it.',
      'Screenshots: take them on the iPhone and use <b>Add screenshot</b> on the table (or drop or paste the image on it). PNG and JPEG work (iPhone screenshots are PNG; HEIC photos are not). <b>Replace screenshot</b> swaps it.',
      'Apps that pin their certificates, and GA4 sent from web views inside the app, can’t be read.',
    ],
    foot: '',
  },
  'ios-sgtm': {
    title: 'Apps with server-side GTM', sub: 'When the app uploads to its own domain',
    steps: [
      'Some apps send Firebase to their own server-side GTM host (e.g. <code>sgtm.company.com</code>) instead of Google’s.',
      'In step 4, the <b>Not seeing uploads? Sites the iPhone opened</b> column lists every site the iPhone opens. Hosts tagged <b>looks like analytics</b> are the likely ones; hosts tagged <b>reading</b> are already read.',
      'Press <b>Read this host</b> next to it. It is read from then on, without a restart: the iPhone stays connected. Use the app again and send it to the background.',
      'Or type the host under <b>Advanced: server-side GTM hosts</b> (in step 4) and press <b>Apply</b>.',
    ],
    foot: '',
  },
  'ios-done': {
    title: 'When you’re done', sub: 'Put the iPhone back as it was',
    steps: [
      'Here, press <b>Stop</b> (or <b>Stop capture</b> while testing).',
      'On the iPhone: <b>Settings → Wi-Fi → ⓘ → Configure Proxy → Off</b>.',
      'Remove the certificate: <b>Settings → General → VPN &amp; Device Management → DataLayer QA Proxy CA → Remove Profile</b>.',
    ],
    foot: 'A trusted certificate can read the phone’s encrypted traffic through this proxy, so don’t leave it installed after testing.',
  },
  'web-how': {
    title: 'How it works', sub: 'Website · inside the tool or in your own Chrome',
    steps: [
      'Enter the site address (it is checked as you type), choose where to <b>Open in</b>, and press <b>Open site</b>. While capturing, the button reads <b>Reopen</b>, or <b>Open this address</b> after you change the address.',
      '<b>Inside the tool</b>: the tool starts the Google Chrome installed on this computer, with its own profile for this session, and the site shows under <b>2 Check the site</b>. Click, scroll and type in it as in a normal browser; while it has focus (blue outline), keys and Ctrl+V go to the site.',
      '<b>My Chrome (extension)</b>: the site opens in your own Chrome, in a tab the DataLayer QA extension opened, and the extension sends the pushes here. Use it for sites whose bot check refuses the Chrome the tool runs. <b>First time only:</b> with <b>My Chrome (extension)</b> chosen, press <b>How to install it</b> (or <b>Install the extension</b> under <b>Open site</b>) and follow the steps; the tool notices the extension by itself.',
      'Every <code>dataLayer.push</code> is read the moment it happens, from every page you visit. Ecommerce pushes are read with <code>ecommerce</code> unwrapped, so the same sheet works for app and web.',
      'GTM’s own events (<code>gtm.js</code>, <code>gtm.dom</code>, <code>gtm.click</code>…) are ignored unless the sheet lists them. Pushes without an <code>event</code> are kept as the values later events carry.',
      'To test another site later, press <b>Change site</b>, enter the <b>New website</b> and press <b>Set new site</b>: every step starts over, and this session is kept in Sessions.',
    ],
    foot: 'Pushes from embedded frames (ads, chat widgets) are listed in Live events marked <i>(iframe)</i> but never count for the sheet.',
  },
  'web-login': {
    title: 'Sign-in, cookies & new visitors', sub: 'Each session has its own Chrome profile',
    steps: [
      'Chrome keeps its own cookies and logins for this session, separate from your normal Chrome.',
      'Sign in once in the preview and you stay signed in, also when you open the session again later. (<b>My Chrome (extension)</b> uses your own Chrome’s cookies and logins instead.)',
      'Signed in with <b>Use My Chrome</b> (for example past a CAPTCHA)? <b>Switch to Inside the tool</b> brings that sign-in back to the preview: the site’s cookies and saved storage are copied from your Chrome. <b>Use My Chrome</b> needs the extension installed in this Chrome.',
      'Accept or refuse the cookie banner the way the test needs: many sites only load GTM after consent.',
      '<b>New visitor</b> (above the page) asks first, then <b>Clear and reload</b> clears cookies and the site’s storage and reloads, to test first-visit and signed-out events. Events already captured are kept.',
    ],
    foot: '',
  },
  'web-bots': {
    title: 'CAPTCHAs and bot checks', sub: 'When a site refuses an automated Chrome',
    steps: [
      'Some sites check that a real visitor is using the page (Cloudflare Turnstile, some captchas) and refuse a Chrome that a tool runs. Often the check is invisible: a form just keeps its submit button disabled.',
      'Use <b>Open in: My Chrome (extension)</b>: the site opens in your own Chrome, which nothing controls, so the check passes. The extension sends the dataLayer pushes here.',
      'Install the extension once: with <b>My Chrome (extension)</b> chosen, press <b>Install the extension</b> (under <b>Open site</b>). It walks you through Download, <code>chrome://extensions</code>, Developer mode and Load unpacked. Keep the unzipped folder: Chrome loads the extension from it.',
      'Install it in the Chrome profile the DataLayer QA window uses (Chrome\'s last-used profile). <b>Ready to test?</b> then shows <b>DataLayer QA extension</b>: Installed in this Chrome, and <b>Open site</b> unlocks, without reloading. No extension at hand? <b>Open it Inside the tool instead</b>.',
      'After <b>Open site</b>, the panel here offers <b>Open the site tab again</b> and <b>Switch to Inside the tool</b>. Use Chrome’s own Back, Reload and address bar.',
    ],
    foot: 'Only the site you open is captured, in every tab of it, until you press Stop. Its screenshots are the visible part of the tab (no Full page).',
  },
  'web-nolayer': {
    title: 'No dataLayer found', sub: '“dataLayer found on the page” is not ticked',
    steps: [
      'Accept the cookie banner: many sites load Google Tag Manager only after consent. <b>dataLayer found on the page</b> in <b>Ready to test?</b> is checked again after each page load, and lists the GTM containers it found.',
      'Make sure it is the right site and environment (staging sites sometimes have no GTM, or a different container).',
      'Reload the page: the arrow above the preview (Inside the tool), or Chrome’s own reload (My Chrome). GTM may have been blocked on the first load.',
      'Still nothing? The site may send analytics another way (gtag.js without a dataLayer, or server-side only). Check with the site team.',
    ],
    foot: '',
  },
  usb: {
    title: 'Turn on USB debugging', sub: 'Once per phone',
    steps: [
      'Open <b>Settings → About phone</b> (Samsung: <b>About phone → Software information</b>).',
      'Tap <b>Build number</b> seven times. Enter the PIN if asked; “You are now a developer” appears.',
      'Go back to <b>Settings → System → Developer options</b> (Samsung: Settings → Developer options).',
      'Turn on <b>USB debugging</b>.',
      'Connect the phone to this computer with a USB cable that carries data (not a charge-only cable).',
      'On the phone, tap <b>Allow</b> on “Allow USB debugging?”. Tick <b>Always allow from this computer</b> to skip it next time.',
      'Here, pick the phone under <b>1 Choose the device</b> (it is picked for you when it is the only one ready). Then choose the app under <b>2 Choose the app to debug</b>.',
    ],
    foot: 'The list refreshes on its own (or press <b>Refresh</b>); the phone shows <b>Ready</b> within a few seconds. <b>Tap “Allow” on the phone</b> means the prompt is waiting on the phone (unlock it). <b>Offline: reconnect</b> means unplug the cable and plug it back in.',
  },
  wifi: {
    title: 'Wireless debugging', sub: 'Android 11 or newer · phone and computer on the same Wi-Fi',
    steps: [
      'Turn on Developer options first (see <b>Turn on USB debugging</b>, steps 1 to 3).',
      'In <b>Developer options</b>, turn on <b>Wireless debugging</b> and tap <b>Allow</b>.',
      'Tap <b>Pair device with pairing code</b>. The phone shows an IP address, a port and a 6-digit code.',
      'Here, press <b>Pair over Wi-Fi</b>, enter them under <b>Pair (once per phone)</b> and press <b>Pair device</b>. A field with a typo is outlined in red with what to fix; nothing is sent until all three are right.',
      'Back on the Wireless debugging screen, note the <b>IP address &amp; Port</b> at the top (a different port). Under <b>Connect</b> the IP is filled in already: enter that port and press <b>Connect</b>. The phone is selected and the window closes.',
    ],
    foot: 'Pairing is needed once per phone. Next time, only Connect (the port changes each time Wireless debugging is turned on). On a company network that blocks devices from seeing each other, use USB.',
  },
  noevents: {
    title: 'No events showing up', sub: 'Capture is running but nothing arrives',
    steps: [
      'Make sure the app ticked under <b>Choose the app to debug</b> is the one you are using (a debug or staging build often has a different package, e.g. <code>com.company.app.dev</code>). Use <b>Search apps</b> to find it.',
      'Start capture restarts the app with Firebase debug mode on. If you picked another app, or the app was closed, press <b>Restart capture</b>.',
      'Use the app: open a screen, tap a button. In debug mode events are logged within a second or two.',
      'If <b>Firebase debug mode on</b> is not ticked, the phone did not keep the setting: press <b>Restart capture</b>.',
      'Still nothing? The app may not use Firebase Analytics, or it sends analytics another way (e.g. its own server). Check with the app team.',
    ],
    foot: 'If capture stops while testing (cable pulled), a red strip offers <b>Reconnect</b>; results so far are kept.',
  },
};
function openGuide(key, icon = '') {
  const g = GUIDES[key];
  $('#guide-title').textContent = g.title;
  $('#guide-sub').textContent = g.sub;
  $('#guide-icon').innerHTML = icon;
  $('#guide-steps').innerHTML = g.steps.map((s) => `<li><span>${s}</span></li>`).join('');
  $('#guide-foot').innerHTML = g.foot;
  $('#guide-foot').hidden = !g.foot;
  $('#guide-dialog').showModal();
}
setupGuidesMenu($('#as-guides'), $('#as-guides-menu'));
setupGuidesMenu($('#ws-guides'), $('#ws-guides-menu'));
setupGuidesMenu($('#is-guides'), $('#is-guides-menu'));
$('#guide-close').addEventListener('click', () => $('#guide-dialog').close());
for (const dlg of [$('#guide-dialog'), $('#pair-dialog')]) {
  dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); }); // backdrop
}

// Pair over Wi-Fi
function pmStatus(id, text, kind) {
  const el = $(id);
  el.hidden = !text;
  el.className = `pm-status ${kind ?? ''}`;
  el.textContent = text ?? '';
}
function openPair() {
  pmStatus('#pm-pair-status');
  pmStatus('#pm-connect-status');
  $('#pair-dialog').showModal();
  $('#pm-ip').focus();
}
$('#as-pair').addEventListener('click', openPair);
$('#pair-close').addEventListener('click', () => $('#pair-dialog').close());
$('#pm-ip').addEventListener('input', () => { if (!$('#pm-cip').dataset.touched) $('#pm-cip').value = $('#pm-ip').value; });
$('#pm-cip').addEventListener('input', () => { $('#pm-cip').dataset.touched = '1'; });
$('#pm-code').addEventListener('input', (e) => { e.target.value = e.target.value.replace(/\D/g, '').slice(0, 6); });
async function pmSubmit(btn, statusId, fn) {
  btn.disabled = true;
  pmStatus(statusId, 'Working…');
  try {
    pmStatus(statusId, await fn(), 'ok');
  } catch (err) {
    pmStatus(statusId, err.message.replace(/^adb \w+ failed: /, ''), 'bad');
  } finally {
    btn.disabled = false;
  }
}
$('#pair-form').addEventListener('submit', (e) => {
  e.preventDefault();
  pmSubmit($('#pm-pair'), '#pm-pair-status', async () => {
    const host = `${$('#pm-ip').value.trim()}:${$('#pm-pport').value.trim()}`;
    await post('/api/pair', { host, code: $('#pm-code').value.trim() });
    await refreshAndroidChecks({ list: true }).catch(() => {});
    $('#pm-cport').focus();
    return 'Paired. Now connect with the IP and port at the top of the Wireless debugging screen.';
  });
});
$('#connect-form').addEventListener('submit', (e) => {
  e.preventDefault();
  pmSubmit($('#pm-connect'), '#pm-connect-status', async () => {
    const host = `${$('#pm-cip').value.trim()}:${$('#pm-cport').value.trim()}`;
    await post('/api/connect', { host });
    if (!S.capturing) { as.serial = host; as.listFor = null; } // a capture that is running keeps its device
    await refreshAndroidChecks().catch(() => {});
    setTimeout(() => { if ($('#pair-dialog').open) $('#pair-dialog').close(); }, 900);
    return `Connected to ${host}.`;
  });
});

// QA sheet step. The latest file uploaded is what the step shows: the server keeps a rejected upload
// (S.sheetRejected) so a reload or another tab shows it too. sheetError is only for a failure that never
// reached the server (network).
let sheetError = null;
let sheetBusy = false;
/** Largest QA sheet the tool takes (the server refuses bigger ones too). */
const MAX_SHEET_MB = 25;
async function attachSheet(file, count = 1) {
  if (!file || sheetBusy) return;
  sheetError = null;
  if (count > 1) showMessage(`${count} files were dropped: only “${file.name}” is used. Drop one QA sheet at a time.`, 'warn');
  if (file.size > MAX_SHEET_MB * 1048576) {
    sheetError = `“${file.name}” is ${(file.size / 1048576).toFixed(0)} MB: a QA sheet is at most ${MAX_SHEET_MB} MB. Check that it is the right file.`;
    $('#ss-file').value = '';
    renderSheetStep();
    return;
  }
  // Replacing a sheet starts the tester's results over: ask first when there is something to lose.
  const done = S.specName && !S.sheetRejected ? (S.events ?? []).filter((e) => e.state !== 'open' && e.state !== 'sheet').length : 0;
  if (done && !(await confirmModal({
    title: `Replace “${S.specName}”?`,
    text: `“${file.name}” replaces it. Results for ${done} event${done === 1 ? '' : 's'} on the current sheet will be cleared. If the new file can't be used, the current sheet is kept.`,
    ok: 'Replace sheet', danger: true,
  }))) {
    $('#ss-file').value = '';
    return;
  }
  sheetBusy = true;
  renderSheetStep();
  try {
    // Every file goes to the server, .xlsx or not, so a rejected one is recorded as the latest upload.
    const res = await fetch('/api/spec', { method: 'POST', headers: { 'x-filename': encodeURIComponent(file.name), 'x-attach': '1' }, body: file });
    const data = await res.json().catch(() => ({}));
    if (res.ok) resetLocalState();
    else if (!data.error) throw new Error('Upload failed');
  } catch (err) {
    sheetError = err.message;
  } finally {
    sheetBusy = false;
    $('#ss-file').value = '';
    renderSheetStep();
  }
}
$('#ss-file').addEventListener('change', (e) => attachSheet(e.target.files[0]));
const ssDrop = $('#ss-drop');
// Entering a child of the drop zone fires dragleave on the zone: count enters and leaves so the highlight doesn't flicker.
let ssDragDepth = 0;
ssDrop.addEventListener('dragenter', (e) => { e.preventDefault(); ssDragDepth++; ssDrop.classList.add('over'); });
ssDrop.addEventListener('dragover', (e) => e.preventDefault());
ssDrop.addEventListener('dragleave', () => { if (--ssDragDepth <= 0) { ssDragDepth = 0; ssDrop.classList.remove('over'); } });
ssDrop.addEventListener('drop', (e) => {
  e.preventDefault();
  ssDragDepth = 0;
  ssDrop.classList.remove('over');
  attachSheet(e.dataTransfer.files[0], e.dataTransfer.files.length);
});
$('#ss-back').addEventListener('click', () => run(() => setStage('setup')));
$('#ss-start').addEventListener('click', () => run(() => setStage('testing')));

function renderSheetStep() {
  const rejected = S.sheetRejected;
  // A rejected upload is the latest one: the report of the sheet before it is hidden, not shown beside it.
  const chk = rejected ? null : S.sheetCheck;
  setHtml($('#ss-drop-text'), sheetBusy ? 'Reading the sheet…'
    : rejected ? `<b>${esc(rejected.name)}</b> · could not be used. Drop another file or <u>choose one</u>`
      : S.specName ? `<b>${esc(S.specName)}</b> · drop another file or <u>choose one</u> to replace it`
        : 'Drop the .xlsx here or <u>choose a file</u>');
  ssDrop.classList.toggle('has-file', !!(S.specName || rejected));
  ssDrop.classList.toggle('rejected', !!rejected && !sheetBusy);
  ssDrop.classList.toggle('busy', sheetBusy);
  const err = sheetError ?? rejected?.error;
  $('#ss-error').hidden = !err || sheetBusy;
  // "keep using …" is handled by one listener on #ss-error (below renderSheetStep), so redraws don't add more.
  setHtml($('#ss-error'), err
    ? `<b>The sheet could not be used.</b> ${esc(err)}<span class="muted small">Check that it has the header row with Event Name, Parameter Name, QA Status and Auditors Notes. The sample sheet shows the format.</span>${rejected && S.specName ? `<span class="ss-keep">Upload a corrected file, or <button type="button" class="link" id="ss-keep">keep using <b>${esc(S.specName)}</b></button></span>` : ''}`
    : '');
  $('#ss-start').disabled = !S.specName || !!rejected || sheetBusy;
  $('#ss-start').title = rejected ? 'The last sheet uploaded could not be used' : '';
  $('#step-sheet-val').textContent = rejected ? `⚠ ${rejected.name}` : S.specName ?? '';
  const rep = $('#ss-report');
  rep.hidden = !chk;
  if (!chk) return;
  const warn = chk.warnings.filter((w) => w.level !== 'info');
  const tiles = [
    ['Events', chk.counts.events], ['Parameters', chk.counts.params], ['Item-level', chk.counts.itemParams], ['Optional', chk.counts.optional],
  ].map(([k, v]) => `<div class="tile"><b>${v}</b><span>${k}</span></div>`).join('');
  const cols = chk.columns.map((c) => `<span class="col-chip ${c.found ? 'ok' : c.required ? 'bad' : 'off'}" title="${c.found ? 'Found' : c.required ? 'Missing (required)' : 'Not in this sheet (optional)'}">${c.found ? '✓' : c.required ? '✗' : '–'} ${esc(c.label)}</span>`).join('');
  const notes = chk.warnings.map((w) => `<li class="${w.level === 'info' ? 'info' : 'warn'}"><details${w.items?.length ? '' : ' class="flat"'}><summary>${esc(w.text)}</summary>${w.items?.length ? `<ul>${w.items.map((i) => `<li>${esc(i)}</li>`).join('')}</ul>` : ''}</details></li>`).join('');
  const cap = chk.captured;
  const seenLine = cap.total
    ? `<p><b>${cap.seen.length} of ${chk.counts.events}</b> sheet events were already captured during setup${cap.seen.length ? `: ${cap.seen.map((n) => `<code>${esc(n)}</code>`).join(', ')}` : ''}.</p>`
    : '<p class="muted">No events captured yet. That’s fine: they are checked as soon as they arrive.</p>';
  const other = cap.notInSheet.length
    ? `<details class="not-in-sheet"><summary>${cap.notInSheet.length} captured event${cap.notInSheet.length === 1 ? ' is' : 's are'} not in the sheet${cap.notInSheet.some((x) => x.suggest) ? ' (some look like a different spelling)' : ''}</summary><ul>${cap.notInSheet.map((x) => `<li><code>${esc(x.name)}</code>${x.suggest ? ` <span class="sugg">did you mean <code>${esc(x.suggest)}</code>?</span>` : ''}</li>`).join('')}</ul></details>`
    : '';
  setHtml(rep, `
    <div class="card ss-card">
      <div class="ss-head"><span class="ss-badge ${warn.length ? 'warn' : 'ok'}">${warn.length ? '!' : '✓'}</span>
        <div><h3>${warn.length ? 'Sheet loaded, with things to check' : 'Sheet looks good'}</h3><p class="muted small">${esc(S.specName)}</p></div></div>
      <div class="tiles">${tiles}</div>
      <div class="ss-sec"><h4>Columns</h4><div class="col-chips">${cols}</div></div>
      ${notes ? `<div class="ss-sec"><h4>Notes</h4><ul class="ss-notes">${notes}</ul></div>` : ''}
      <div class="ss-sec"><h4>Captured so far</h4>${seenLine}${other}</div>
    </div>`);
}
$('#ss-error').addEventListener('click', (e) => {
  if (e.target.closest('#ss-keep')) run(() => post('/api/spec/keep'));
});

function renderStepper() {
  const order = ['platform', 'setup', 'sheet', 'testing'];
  const cur = order.indexOf(S.stage);
  // Platform step: the platform's own logo and colour instead of a tick.
  const look = PLATFORM_LOOK[S.platform] ?? PLATFORM_LOOK.android;
  $('#stepper').classList.toggle('web', S.platform === 'web'); // step 2's icon: the browser instead of a phone
  const pnum = $('#stepper [data-step="platform"] .num');
  if (pnum.dataset.platform !== S.platform) {
    pnum.innerHTML = look.icon;
    pnum.dataset.platform = S.platform;
    pnum.style.setProperty('--tone', look.tone);
    $('#step-platform-val').textContent = look.name;
  }
  for (const li of document.querySelectorAll('#stepper li')) {
    const i = order.indexOf(li.dataset.step);
    li.className = i < cur ? 'done' : i === cur ? 'current' : '';
    if (i === cur) li.setAttribute('aria-current', 'step'); else li.removeAttribute('aria-current');
  }
  // Read-only cards, each with its step's value (full text as a tooltip, since it may be cut off).
  const setVal = (id, value, empty = '') => {
    const el = $(`#step-${id}-val`);
    el.textContent = value || empty;
    el.classList.toggle('none', !value && !!empty);
    el.title = value || '';
  };
  // Step 2: the connected device (web: the browser).
  const device = !S.capturing ? ''
    : S.device ? (S.device.model || S.device.serial || '').replace(/_/g, ' ')
      : S.platform === 'ios' && S.ios?.phoneIp ? `iPhone ${S.ios.phoneIp}` : '';
  setVal('setup', device, S.platform === 'web' ? 'Not open' : 'Not connected');
  // Step 4: what is under test: the site, or the bundle / package ID + version.
  const target = S.platform === 'web' ? S.pkg : [S.pkg, S.pkg && S.appVersion && `v${S.appVersion}`].filter(Boolean).join(' · ');
  setVal('testing', target);
}
$('#btn-change-sheet').addEventListener('click', () => run(() => setStage('sheet')));
// Android / iPhone: test another app with the same sheet. A new session: results and Live events start empty;
// this one stays in Sessions.
$('#btn-change-app').addEventListener('click', () => run(async () => {
  const ios = S.platform === 'ios';
  const yes = await confirmModal({
    title: 'Change the app to debug?',
    text: ios
      ? 'The proxy keeps running and the iPhone stays connected. This session and its results stay in Sessions. A new session starts with the same QA sheet: choose the app, then keep or replace the sheet. Test results and Live events start empty.'
      : 'Capture stops. This session and its results stay in Sessions. A new session starts with the same QA sheet: choose the device and the app, then keep or replace the sheet. Test results and Live events start empty.',
    ok: 'Change app',
  });
  if (!yes) return;
  await post('/api/change-app');
  resetLocalState();
  resetSetupFields(); // no device or app chosen: the tester picks them again
}));
$('#btn-back-setup').addEventListener('click', () => run(() => setStage('setup')));

// ---------- Website flow: Open site → QA sheet → Test ----------
const ws = { chrome: null, url: null, urlFor: null, mode: null, busy: false, checkT: null,
  changing: false, newUrl: null, newFor: null, newT: null }; // changing: the New website field (Change site) is shown

/** A new or reopened session: the setup screens start empty and fill from the session. */
function resetSetupFields() {
  // Android: no phone or app chosen.
  Object.assign(as, { serial: null, pkg: null, chosen: '', checks: null, listFor: null, listError: null, busy: false });
  $('#as-pkg-search').value = '';
  $('#as-apps').innerHTML = '';
  // Website: no address, Open in back to Inside the tool, cached checks forgotten.
  clearTimeout(ws.checkT);
  clearTimeout(ws.newT);
  Object.assign(ws, { chrome: null, url: null, urlFor: null, mode: null, busy: false, checkT: null,
    changing: false, newUrl: null, newFor: null, newT: null });
  for (const id of ['#ws-url', '#ws-new-url']) { $(id).value = ''; delete $(id).dataset.touched; }
  // iOS: no app, no extra hosts.
  is.busy = false;
  for (const id of ['#is-pkg', '#is-hosts']) { $(id).value = ''; delete $(id).dataset.touched; }
  $('#is-advanced').open = false;
  // Stepper: draw the next platform's icon.
  delete $('#stepper [data-step="platform"] .num').dataset.platform;
}
const onWebNow = () => S?.platform === 'web' && S.capturing && S.web?.running;

/** Chrome installed? Is the typed address a website? (the server checks it with Start capture's own rule) */
// One check at a time: every update asks while Chrome's state is unknown, and the tester keeps typing.
let webCheckRunning = null;
function refreshWebChecks() {
  if (webCheckRunning) { webCheckRunning.again = true; return webCheckRunning.p; }
  const run1 = { again: false };
  run1.p = webChecksOnce().finally(() => {
    webCheckRunning = null;
    if (run1.again) refreshWebChecks().catch(() => {});
  });
  webCheckRunning = run1;
  return run1.p;
}
async function webChecksOnce() {
  const typed = $('#ws-url').value.trim();
  const q = typed ? `?${new URLSearchParams({ url: typed })}` : '';
  const res = await fetch(`/api/web/checks${q}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Could not check Chrome');
  ws.chrome = data.chrome;
  ws.extDir = data.extension?.dir ?? ws.extDir ?? null;
  ws.url = data.url ?? null;
  ws.urlFor = typed;
  renderWebSetup();
}

function segValue(group, value) {
  for (const b of $(group).querySelectorAll('.seg')) {
    const on = b.dataset.val === value;
    b.classList.toggle('on', on);
    b.setAttribute('aria-checked', String(on));
  }
}

function renderWebSetup() {
  const web = S.web ?? {};
  const live = onWebNow();
  // Fields: filled once from the session (the site opened before), then the tester's own choices.
  const urlInput = $('#ws-url');
  if (!urlInput.value && web.startUrl && !urlInput.dataset.touched) urlInput.value = web.startUrl;
  ws.mode ??= web.mode ?? 'embedded';
  segValue('#ws-mode', live ? web.mode : ws.mode);
  // My Chrome (extension): the tester's own Chrome, sized by its own window (and device toolbar for phones).
  const mine = (live ? web.mode : ws.mode) === 'extension';
  $('#ws-ext-get').hidden = !mine; // Download extension: only for My Chrome (extension)

  const typed = urlInput.value.trim();
  if (typed !== ws.urlFor && !ws.checkT) ws.checkT = setTimeout(() => { ws.checkT = null; refreshWebChecks().catch(() => {}); }, 350);
  const urlOk = !!(typed && ws.url?.ok && ws.urlFor === typed);
  const note = $('#ws-url-note');
  if (!typed) note.innerHTML = '<span class="muted">The page testing starts on, e.g. the home page. You can browse anywhere from there.</span>';
  else if (ws.urlFor !== typed) note.innerHTML = '<span class="muted checking"><span class="spin"></span> Checking…</span>';
  else if (urlOk) note.innerHTML = `<span class="ok-text">✓ ${esc(ws.url.value)}</span>`;
  else note.innerHTML = `<span class="bad-text">✗ ${esc(ws.url?.error ?? 'Not a website address')}</span>`;
  $('#ws-chrome-note').textContent = mine ? (ext.installed ? `DataLayer QA extension ${ext.version ?? ''}`.trim() : '') : web.version ? web.version : ws.chrome?.ok ? 'Google Chrome' : '';

  // Open / Stop / live pill
  let host = S.pkg;
  try { host = new URL(web.url).host || host; } catch { /* keep the site name */ }
  const changed = live && urlOk && ws.url.value !== web.startUrl && ws.url.value !== web.url;
  const openBtn = $('#ws-open');
  openBtn.querySelector('span').textContent = ws.busy ? (mine ? 'Opening the site…' : 'Opening Chrome…') : !live ? 'Open site' : changed ? 'Open this address' : 'Reopen';
  // A typed address must pass the check (also while capturing); an empty one reopens the site already open.
  openBtn.disabled = ws.busy || (typed ? !urlOk : !live) || (mine && !ext.installed);
  openBtn.classList.toggle('primary', !live || changed);
  // A locked Open site always says why, with the way forward.
  const why = $('#ws-open-why');
  let whyHtml = '';
  if (!ws.busy && mine && !ext.installed) {
    whyHtml = '<b>Open site</b> needs the DataLayer QA extension in this Chrome, and it isn\'t installed yet. '
      + '<button type="button" class="link" id="ws-why-install">Install the extension</button> or '
      + '<button type="button" class="link" id="ws-why-inside">open it Inside the tool instead</button> (no extension needed).';
  } else if (!ws.busy && !live && !typed) whyHtml = 'Enter the website address to open.';
  else if (!ws.busy && typed && ws.urlFor === typed && !urlOk) whyHtml = 'Fix the address above to open the site.';
  why.hidden = !whyHtml;
  setHtml(why, whyHtml);
  extPinging(mine && !ext.installed);
  $('#ws-stop').hidden = !live;
  $('#ws-live').hidden = !live;
  if (live) $('#ws-live-text').textContent = mine ? `Capturing · ${host} · your Chrome (extension)`
    : `Capturing · ${host} · ${web.version ?? 'Chrome'}`;
  $('#ws-preview-block').hidden = !live;

  // Checklist
  const layer = web.layer;
  const layerHere = layer?.checked && layer.url === web.url;
  const opened = live && /^https?:/.test(web.url ?? '') && !web.error;
  const items = [
    mine
      ? { ok: ext.installed, label: 'DataLayer QA extension',
        detail: ext.installed ? `Installed in this Chrome${ext.version ? ` (v${ext.version})` : ''}`
          : 'Not in this Chrome yet. Press Install the extension (under Open site): a few steps, detected on its own.' }
      : { ok: !!ws.chrome?.ok, label: 'Google Chrome found', detail: web.version ?? (ws.chrome ? (ws.chrome.ok ? 'Installed on this computer' : ws.chrome.error) : 'Checking…'), title: ws.chrome?.path },
    { ok: urlOk || opened, label: 'Website address', detail: opened ? (S.web.startUrl ?? '') : urlOk ? ws.url.value : typed ? (ws.url?.error ?? 'Checking…') : 'Enter the address' },
    { ok: opened, label: 'Site opened', detail: opened ? (web.title || host) : web.error ? web.error : live ? (mine ? 'Waiting for the site tab in your Chrome…' : 'Loading…') : 'Press Open site' },
    { ok: live, label: 'Capture running', detail: live ? (mine ? 'In your Chrome, by the extension' : 'In the preview below') : 'Starts with Open site' },
    { ok: !!(layerHere && layer.found), optional: true, label: 'dataLayer found on the page',
      detail: layerHere ? (layer.found ? (layer.containers.length ? layer.containers.join(', ') : 'No GTM container seen') : 'Not on this page yet: accept the cookie banner, or see Setup guides') : live ? 'Checking after the page loads…' : 'Recommended' },
    { ok: web.pushes > 0, optional: true, label: 'First push received',
      detail: web.pushes ? `${web.pushes} push${web.pushes === 1 ? '' : 'es'}${web.lastEvent ? ` · last event: ${web.lastEvent}` : ''}` : live ? 'Use the site: open a page, click' : 'Recommended' },
  ];
  renderChecklist('#ws-checks', items, live);
  const required = items.filter((x) => !x.optional).every((x) => x.ok);
  const cont = $('#ws-continue');
  cont.disabled = !required;
  const allGood = items.every((x) => x.ok);
  $('#ws-continue-text').textContent = `${required && !allGood ? 'Continue anyway' : 'Continue'}: ${S.specName ? 'start testing' : 'upload the QA sheet'}`;
  $('#ws-continue-hint').textContent = !required ? 'Finish the steps above to continue.'
    : allGood ? 'The site is sending dataLayer pushes. You’re ready.'
      : 'Recommended: wait for the dataLayer and a first push (accept the cookie banner, click around). You can also continue and come back.';
  renderWebChange();
}

/** Is the New website address a website? (the same server check as the Address field) */
async function checkNewUrl() {
  const typed = $('#ws-new-url').value.trim();
  if (!typed) { Object.assign(ws, { newUrl: null, newFor: '' }); renderWebChange(); return; }
  const res = await fetch(`/api/web/checks?${new URLSearchParams({ url: typed })}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Could not check the address');
  Object.assign(ws, { newUrl: data.url ?? null, newFor: typed });
  renderWebChange();
}

/** Step 1's New website field (shown after Change site). */
function renderWebChange() {
  $('#ws-change').hidden = !ws.changing;
  if (!ws.changing) return;
  const typed = $('#ws-new-url').value.trim();
  if (typed !== ws.newFor && !ws.newT) ws.newT = setTimeout(() => { ws.newT = null; checkNewUrl().catch(() => {}); }, 350);
  const ok = !!(typed && ws.newUrl?.ok && ws.newFor === typed);
  const note = $('#ws-new-note');
  if (!typed) note.innerHTML = '<span class="muted">The site to test next, e.g. its home page.</span>';
  else if (ws.newFor !== typed) note.innerHTML = '<span class="muted checking"><span class="spin"></span> Checking…</span>';
  else if (ok) note.innerHTML = `<span class="ok-text">✓ ${esc(ws.newUrl.value)}</span>`;
  else note.innerHTML = `<span class="bad-text">✗ ${esc(ws.newUrl?.error ?? 'Not a website address')}</span>`;
  $('#ws-new-set').disabled = !ok;
}

/** Set new site: a new session on Website, every step from the start, with the new address filled in. */
const setNewSite = () => run(async () => {
  const typed = $('#ws-new-url').value.trim();
  if (!(typed && ws.newUrl?.ok && ws.newFor === typed)) { $('#ws-new-url').focus(); return; }
  const url = ws.newUrl.value;
  let host = url;
  try { host = new URL(url).host; } catch { /* keep the address */ }
  const yes = await confirmModal({
    title: `Start over on ${host}?`,
    text: 'Capture stops and every step starts again: open the site, upload the QA sheet, test. This session is kept and can be opened again from Sessions.',
    ok: 'Set new site', danger: true,
  });
  if (!yes) return;
  const mode = ws.mode; // keep Inside the tool / My Chrome (extension)
  await post('/api/platform', { platform: 'web' });
  await until(() => S?.stage === 'setup' && S.platform === 'web' && !S.capturing);
  resetLocalState();
  resetSetupFields();
  ws.mode = mode;
  $('#ws-url').value = url;
  $('#ws-url').dataset.touched = '1';
  render();
  showMessage(`New session for ${host}. Press Open site to start.`);
});

$('#ws-new-url').addEventListener('input', () => renderWebChange());
$('#ws-new-url').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); setNewSite(); } });
$('#ws-new-set').addEventListener('click', setNewSite);
$('#ws-new-cancel').addEventListener('click', () => { ws.changing = false; renderWebChange(); });

const renderWebSetupSoon = debounce(() => renderWebSetup(), 80);
$('#ws-url').addEventListener('input', (e) => { e.target.dataset.touched = '1'; renderWebSetupSoon(); });
$('#ws-mode').addEventListener('click', (e) => {
  const b = e.target.closest('.seg');
  if (!b) return;
  ws.mode = b.dataset.val;
  // Already open: capture moves to the other browser straight away, on the same page.
  if (onWebNow() && S.web.mode !== ws.mode) switchBrowser(ws.mode);
  renderWebSetup();
});
$('#ws-form').addEventListener('submit', (e) => {
  e.preventDefault();
  run(async () => {
    const url = $('#ws-url').value.trim();
    if (!url) { $('#ws-url').focus(); throw new Error('Enter the website address.'); }
    const mine = ws.mode === 'extension';
    if (mine && !ext.installed) throw new Error(EXT_MISSING);
    ws.busy = true;
    renderWebSetup();
    try {
      await post('/api/start', { platform: 'web', url, mode: ws.mode });
      // The address as the tool cleaned it (https:// added), for the extension to open.
      if (mine) await extStart(ws.urlFor === url && ws.url?.ok ? ws.url.value : url);
      else setTimeout(() => $('#br-screen').focus({ preventScroll: true }), 400);
    } finally {
      ws.busy = false;
      renderWebSetup();
    }
  });
});
$('#ws-stop').addEventListener('click', stopWeb);
$('#ws-continue').addEventListener('click', () => run(() => setStage(S.specName ? 'testing' : 'sheet')));

/** The setup checklist (shared by Android and Website): required steps numbered, recommended ones tagged. */
function renderChecklist(sel, items, live) {
  const firstOpen = items.findIndex((x) => !x.ok && !x.optional);
  setHtml($(sel), items.map((x, i) => `<li${x.title ? ` title="${esc(x.title)}"` : ""} class="${x.ok ? 'ok' : i === firstOpen ? 'now' : x.optional && live ? 'wait' : ''}${x.optional ? ' optional' : ''}">
    <span class="ck">${x.ok ? '<svg viewBox="0 0 24 24"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>' : x.optional && live ? '<span class="spin"></span>' : i + 1}</span>
    <span class="ct"><b>${esc(x.label)}${x.optional ? ' <span class="opt-tag">recommended</span>' : ''}</b><span>${esc(x.detail)}</span></span></li>`).join(''));
}

function renderFlow() {
  renderStepper();
  const p = S.platform;
  const setup = S.stage === 'setup';
  $('#android-setup').hidden = !(setup && p === 'android');
  $('#web-setup').hidden = !(setup && p === 'web');
  $('#ios-setup').hidden = !(setup && p === 'ios');
  $('#sheet-step').hidden = S.stage !== 'sheet';
  $('#capture-lost').hidden = !(S.stage === 'testing' && !S.capturing);
  const TEXT = {
    android: { lost: 'Reconnect the phone and start capture again to keep testing. Your results so far are kept.', again: 'Reconnect', back: 'Back to connect', step: 'Connect' },
    web: { lost: 'Open the site again to keep testing. Your results so far are kept.', again: 'Reopen the site', back: 'Back to the site', step: 'Open site' },
    ios: { lost: 'Start the iPhone proxy again to keep testing (the iPhone keeps its settings). Your results so far are kept.', again: 'Restart the proxy', back: 'Back to the iPhone', step: 'Connect iPhone' },
  }[p] ?? {};
  $('#capture-lost-text').textContent = TEXT.lost;
  $('#btn-back-setup').textContent = TEXT.again;
  $('#ss-back-text').textContent = TEXT.back;
  $('#stepper [data-step="setup"] .lbl').textContent = TEXT.step;
  if (setup) {
    if (p === 'web') {
      renderWebSetup();
      if (!ws.chrome) refreshWebChecks().catch(() => {});
    } else if (p === 'ios') {
      renderIosSetup();
    } else {
      renderAndroidSetup();
      pollAndroid();
    }
  }
  if (S.stage === 'sheet') renderSheetStep();
}

// ---------- live connection ----------
function connect() {
  const es = new EventSource('/api/stream');
  es.onmessage = (m) => {
    const data = JSON.parse(m.data);
    if (data.events === undefined && data.message) { showMessage(data.message.text, data.message.type); return; }
    // Capture with the extension ended (Stop, Change platform, another session…): the extension stops hooking the site.
    const extWasLive = extMode() && S.web.running;
    S = data;
    if (extWasLive && !(extMode() && S.web.running)) extCall('stop').catch(() => {});
    render();
    gotFirstSnapshot();
  };
  es.onerror = () => {
    showMessage('Lost connection to the QA tool. Reconnecting… (if it was closed, start DataLayer-QA.exe again)', 'error');
  };
  es.onopen = () => { if ($('#message').classList.contains('error')) hideMessage(); };
}
connect();
