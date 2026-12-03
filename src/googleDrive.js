import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

/**
 * Google sign-in and Drive calls for "Send to Google Sheets".
 * Sign-in: OAuth for desktop apps (loopback redirect to this tool, PKCE). Scope drive.file only: the tool sees
 * just the files it created. The sign-in is kept in `tokenFile` on this computer.
 */
export const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const DRIVE = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const SHEET = 'application/vnd.google-apps.spreadsheet';
/** Roles the screen offers, in Drive's words. */
const ROLES = new Set(['reader', 'commenter', 'writer']);
const PENDING_MS = 10 * 60 * 1000; // a sign-in left open longer than this has to start again

/** An error the screen turns into a plain next step. code: not_configured | needs_sign_in | sheet_gone | google. */
export class GoogleError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

const b64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** The Desktop-app client from Google Cloud ({ installed: { client_id, client_secret } }), or null. */
export function loadClient(file) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    const c = j.installed ?? j.web;
    return c?.client_id ? { id: c.client_id, secret: c.client_secret ?? '' } : null;
  } catch { return null; }
}

export function createGoogleDrive({ clientFile, tokenFile, fetchImpl = (...a) => fetch(...a), now = () => Date.now() }) {
  const pending = new Map(); // state -> { verifier, redirectUri, at }
  let token = null; // { refresh_token, access_token, expires_at, email }
  let tokenRead = false;

  let clientCache = null; // read again until found, so a file added while the tool runs is picked up
  let clientMissAt = -Infinity; // status() runs on every screen update: look for a missing file at most every 10 s
  const client = () => {
    if (clientCache) return clientCache;
    if (Date.now() - clientMissAt < 10_000) return null;
    clientCache = loadClient(clientFile);
    if (!clientCache) clientMissAt = Date.now();
    return clientCache;
  };
  function needClient() {
    const c = client();
    if (!c) throw new GoogleError('not_configured', `Google isn't set up: ${path.basename(clientFile)} was not found in the tool's folder.`);
    return c;
  }
  function readToken() {
    if (!tokenRead) {
      tokenRead = true;
      try { token = JSON.parse(fs.readFileSync(tokenFile, 'utf8')); } catch { token = null; }
      if (!token?.refresh_token) token = null;
    }
    return token;
  }
  function writeToken(t) {
    token = t;
    tokenRead = true;
    fs.mkdirSync(path.dirname(tokenFile), { recursive: true });
    fs.writeFileSync(tokenFile, JSON.stringify(t, null, 2), { mode: 0o600 });
  }
  function dropToken() {
    token = null;
    tokenRead = true;
    try { fs.unlinkSync(tokenFile); } catch { /* not signed in */ }
  }

  /** Google's answer as JSON; a failed call becomes a GoogleError with Google's own message. */
  async function call(url, opts = {}, { auth = true, retried = false } = {}) {
    const headers = { ...(opts.headers ?? {}) };
    if (auth) headers.authorization = `Bearer ${await accessToken()}`;
    let res;
    try { res = await fetchImpl(url, { ...opts, headers }); } catch (e) {
      throw new GoogleError('google', `Could not reach Google (${e.cause?.code ?? e.message}). Check the internet connection, or use Download instead.`);
    }
    const text = await res.text();
    let body = null;
    try { body = text ? JSON.parse(text) : null; } catch { body = { raw: text }; }
    if (res.ok) return body;
    // An access token Google no longer accepts: refresh once and try again.
    if (auth && res.status === 401 && !retried) {
      if (token) token.expires_at = 0;
      return call(url, opts, { auth, retried: true });
    }
    const err = new GoogleError('google', `Google said: ${body?.error?.message ?? body?.error_description ?? body?.error ?? `HTTP ${res.status}`}`);
    err.status = res.status;
    err.reason = body?.error?.errors?.[0]?.reason ?? body?.error;
    throw err;
  }

  async function tokenCall(params) {
    const c = needClient();
    return call(TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: c.id, client_secret: c.secret, ...params }).toString(),
    }, { auth: false });
  }

  /** A valid access token, refreshed when it has (nearly) run out. */
  async function accessToken() {
    const t = readToken();
    if (!t) throw new GoogleError('needs_sign_in', 'Sign in with Google first.');
    if (t.access_token && t.expires_at > now() + 60_000) return t.access_token;
    let r;
    try { r = await tokenCall({ grant_type: 'refresh_token', refresh_token: t.refresh_token }); } catch (e) {
      if (e.status === 400 || e.status === 401) { // invalid_grant: revoked, expired (Testing apps: 7 days) or password changed
        dropToken();
        throw new GoogleError('needs_sign_in', 'The Google sign-in has expired. Sign in again.');
      }
      throw e;
    }
    writeToken({ ...t, access_token: r.access_token, expires_at: now() + (r.expires_in ?? 3600) * 1000 });
    return token.access_token;
  }

  return {
    /** What the screen shows: is Google set up here, and who is signed in. */
    status() {
      const t = client() ? readToken() : null;
      return { configured: !!client(), signedIn: !!t, email: t?.email ?? null };
    },

    /** Throws needs_sign_in now (before a long report build) if the sign-in no longer works. */
    async check() { await accessToken(); },

    /** Google's consent page for this tool. Google sends the browser back to redirectUri with ?code&state. */
    authUrl(redirectUri) {
      const c = needClient();
      for (const [k, v] of pending) if (now() - v.at > PENDING_MS) pending.delete(k);
      const state = b64url(crypto.randomBytes(24));
      const verifier = b64url(crypto.randomBytes(48));
      pending.set(state, { verifier, redirectUri, at: now() });
      const q = new URLSearchParams({
        client_id: c.id, redirect_uri: redirectUri, response_type: 'code', scope: SCOPE,
        access_type: 'offline', prompt: 'consent', state,
        code_challenge: b64url(crypto.createHash('sha256').update(verifier).digest()), code_challenge_method: 'S256',
      });
      return `${AUTH_URL}?${q}`;
    },

    /** Finishes the sign-in from Google's redirect. Returns the signed-in email. */
    async finishSignIn({ code, state, error }) {
      if (error) throw new GoogleError('needs_sign_in', error === 'access_denied' ? 'Sign-in was cancelled.' : `Google sign-in failed: ${error}`);
      const p = pending.get(state);
      if (!p || now() - p.at > PENDING_MS) throw new GoogleError('needs_sign_in', 'This sign-in link has expired. Press Send to Google Sheets again.');
      pending.delete(state);
      const r = await tokenCall({ grant_type: 'authorization_code', code, code_verifier: p.verifier, redirect_uri: p.redirectUri });
      if (!r.refresh_token) throw new GoogleError('needs_sign_in', 'Google did not keep the sign-in. Try again.');
      writeToken({ refresh_token: r.refresh_token, access_token: r.access_token, expires_at: now() + (r.expires_in ?? 3600) * 1000, email: null });
      try {
        const about = await call(`${DRIVE}/about?fields=user(emailAddress)`);
        writeToken({ ...token, email: about?.user?.emailAddress ?? null });
      } catch { /* the email is only shown on the screen */ }
      return token.email;
    },

    /** Forgets the sign-in on this computer and tells Google to drop it too. */
    async signOut() {
      const t = readToken();
      dropToken();
      if (t) {
        try {
          await fetchImpl(REVOKE_URL, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: t.refresh_token }).toString() });
        } catch { /* signed out here either way */ }
      }
    },

    /** Uploads the report as a new Google Sheet in the tester's Drive. */
    async createSheet(file, title) {
      const boundary = `qa${crypto.randomBytes(12).toString('hex')}`;
      const meta = JSON.stringify({ name: title, mimeType: SHEET });
      const body = Buffer.concat([
        Buffer.from(`--${boundary}\r\ncontent-type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\ncontent-type: ${XLSX}\r\n\r\n`),
        fs.readFileSync(file),
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ]);
      const r = await call(`${UPLOAD}/files?uploadType=multipart&fields=id,name,webViewLink`, {
        method: 'POST', headers: { 'content-type': `multipart/related; boundary=${boundary}` }, body,
      });
      return { id: r.id, name: r.name, url: r.webViewLink };
    },

    /** Replaces the contents of a Sheet sent before (same file, same link). Throws sheet_gone if it was deleted. */
    async updateSheet(id, file) {
      const gone = () => new GoogleError('sheet_gone', 'The Google Sheet sent before was deleted or moved to the bin.');
      let meta;
      try { meta = await call(`${DRIVE}/files/${encodeURIComponent(id)}?fields=id,trashed`); } catch (e) {
        if (e.status === 404) throw gone();
        throw e;
      }
      if (meta?.trashed) throw gone();
      const r = await call(`${UPLOAD}/files/${encodeURIComponent(id)}?uploadType=media&fields=id,name,webViewLink`, {
        method: 'PATCH', headers: { 'content-type': XLSX }, body: fs.readFileSync(file),
      });
      return { id: r.id, name: r.name, url: r.webViewLink };
    },

    /** Gives one person (email) or anyone with the link access. */
    async share(id, { email, role = 'reader', anyone = false }) {
      if (!ROLES.has(role)) throw new GoogleError('google', 'Choose Viewer, Commenter or Editor.');
      const perm = anyone ? { type: 'anyone', role: 'reader' } : { type: 'user', role, emailAddress: String(email ?? '').trim() };
      if (!anyone && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(perm.emailAddress)) throw new GoogleError('google', `"${email}" is not an email address.`);
      const q = anyone ? '' : `?sendNotificationEmail=true`;
      await call(`${DRIVE}/files/${encodeURIComponent(id)}/permissions${q}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(perm),
      });
    },

    /** Who has access to a Sheet: [{ id, type, role, email, name }] (id: the access to remove with unshare). */
    async access(id) {
      const r = await call(`${DRIVE}/files/${encodeURIComponent(id)}/permissions?fields=permissions(id,type,role,emailAddress,displayName)`);
      return (r?.permissions ?? []).map((p) => ({ id: p.id, type: p.type, role: p.role, email: p.emailAddress ?? null, name: p.displayName ?? null }));
    },

    /** Takes one person's access away (or turns off "anyone with the link"). The owner can't be removed. */
    async unshare(id, permissionId) {
      const list = await this.access(id);
      const p = list.find((x) => x.id === permissionId);
      if (!p) throw new GoogleError('google', 'That person no longer has access.');
      if (p.role === 'owner') throw new GoogleError('google', 'The owner of the Sheet can\'t be removed.');
      try { await call(`${DRIVE}/files/${encodeURIComponent(id)}/permissions/${encodeURIComponent(permissionId)}`, { method: 'DELETE' }); } catch (e) {
        if (e.status !== 404) throw e; // already gone: that's what was asked
      }
    },
  };
}
