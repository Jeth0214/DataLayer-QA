import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createGoogleDrive, loadClient, SCOPE, GoogleError } from '../src/googleDrive.js';
import { createQaServer } from '../src/server.js';
import { makeSpec } from './fixtures/makeSpec.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-google-'));
const clientFile = path.join(dir, 'client.json');
fs.writeFileSync(clientFile, JSON.stringify({ installed: { client_id: 'cid.apps.googleusercontent.com', client_secret: 'sec' } }));

/** A stand-in for Google: answers by URL, records every call. */
function fakeGoogle(routes) {
  const calls = [];
  const fetchImpl = async (url, opts = {}) => {
    const call = { url: String(url), method: opts.method ?? 'GET', headers: opts.headers ?? {}, body: opts.body };
    calls.push(call);
    for (const [match, reply] of routes) {
      if (call.url.includes(match)) {
        const r = typeof reply === 'function' ? reply(call) : reply;
        return r.status === 204 ? new Response(null, { status: 204 }) : new Response(JSON.stringify(r.body ?? {}), { status: r.status ?? 200 });
      }
    }
    return new Response('{"error":{"message":"no route"}}', { status: 500 });
  };
  return { calls, fetchImpl };
}

const tokenOk = ['oauth2.googleapis.com/token', { body: { access_token: 'at-1', refresh_token: 'rt-1', expires_in: 3600 } }];

test('loadClient: reads the Desktop-app client, null when missing or not one', () => {
  assert.deepEqual(loadClient(clientFile), { id: 'cid.apps.googleusercontent.com', secret: 'sec' });
  assert.equal(loadClient(path.join(dir, 'nope.json')), null);
  const bad = path.join(dir, 'bad.json');
  fs.writeFileSync(bad, '{"something":1}');
  assert.equal(loadClient(bad), null);
});

test('not set up: status says so, sign-in refuses with not_configured', () => {
  const g = createGoogleDrive({ clientFile: path.join(dir, 'missing.json'), tokenFile: path.join(dir, 't0.json') });
  assert.deepEqual(g.status(), { configured: false, signedIn: false, email: null });
  assert.throws(() => g.authUrl('http://127.0.0.1:4321/api/google/callback'), (e) => e instanceof GoogleError && e.code === 'not_configured');
});

test('sign-in: PKCE consent URL, code exchange, email from Drive, token saved', async () => {
  const tokenFile = path.join(dir, 't1.json');
  const fake = fakeGoogle([tokenOk, ['drive/v3/about', { body: { user: { emailAddress: 'tester@example.com' } } }]]);
  const g = createGoogleDrive({ clientFile, tokenFile, fetchImpl: fake.fetchImpl });
  const redirect = 'http://127.0.0.1:4321/api/google/callback';
  const u = new URL(g.authUrl(redirect));
  assert.equal(u.searchParams.get('scope'), SCOPE, 'only the files the tool creates');
  assert.equal(u.searchParams.get('redirect_uri'), redirect);
  assert.equal(u.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(u.searchParams.get('access_type'), 'offline');

  await assert.rejects(g.finishSignIn({ code: 'c', state: 'not-ours' }), /expired/, 'unknown state is refused');
  await assert.rejects(g.finishSignIn({ error: 'access_denied' }), /cancelled/);

  const email = await g.finishSignIn({ code: 'the-code', state: u.searchParams.get('state') });
  assert.equal(email, 'tester@example.com');
  const exchange = new URLSearchParams(fake.calls[0].body);
  assert.equal(exchange.get('grant_type'), 'authorization_code');
  assert.equal(exchange.get('code'), 'the-code');
  const challenge = crypto.createHash('sha256').update(exchange.get('code_verifier')).digest('base64url');
  assert.equal(challenge, u.searchParams.get('code_challenge'), 'the verifier matches the challenge sent');
  assert.equal(fake.calls[1].headers.authorization, 'Bearer at-1');
  assert.equal(JSON.parse(fs.readFileSync(tokenFile, 'utf8')).refresh_token, 'rt-1');
  assert.deepEqual(g.status(), { configured: true, signedIn: true, email: 'tester@example.com' });

  await assert.rejects(g.finishSignIn({ code: 'again', state: u.searchParams.get('state') }), /expired/, 'a state works once');
});

test('access token: refreshed when expired; a refused refresh means sign in again', async () => {
  const tokenFile = path.join(dir, 't2.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ refresh_token: 'rt-old', access_token: 'stale', expires_at: 0, email: 'a@b.co' }));
  let refreshOk = true;
  const fake = fakeGoogle([
    ['oauth2.googleapis.com/token', () => (refreshOk ? { body: { access_token: 'fresh', expires_in: 3600 } } : { status: 400, body: { error: 'invalid_grant' } })],
    ['/permissions', { body: { permissions: [{ id: 'own', type: 'user', role: 'owner', emailAddress: 'a@b.co' }] } }],
  ]);
  const g = createGoogleDrive({ clientFile, tokenFile, fetchImpl: fake.fetchImpl });
  assert.deepEqual(await g.access('S1'), [{ id: 'own', type: 'user', role: 'owner', email: 'a@b.co', name: null }]);
  assert.equal(new URLSearchParams(fake.calls[0].body).get('refresh_token'), 'rt-old');
  assert.equal(fake.calls[1].headers.authorization, 'Bearer fresh');
  assert.equal(JSON.parse(fs.readFileSync(tokenFile, 'utf8')).refresh_token, 'rt-old', 'the refresh token is kept');

  // Revoked (or a Testing app's 7 days are up): the sign-in is dropped.
  fs.writeFileSync(tokenFile, JSON.stringify({ refresh_token: 'rt-old', access_token: 'x', expires_at: 0 }));
  const g2 = createGoogleDrive({ clientFile, tokenFile, fetchImpl: fake.fetchImpl });
  refreshOk = false;
  await assert.rejects(g2.check(), (e) => e.code === 'needs_sign_in');
  assert.equal(fs.existsSync(tokenFile), false);
  assert.equal(g2.status().signedIn, false);
});

test('Drive: create converts to a Sheet, update keeps the file, deleted → sheet_gone, share payloads', async () => {
  const tokenFile = path.join(dir, 't3.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ refresh_token: 'rt', access_token: 'at', expires_at: Date.now() + 3600_000 }));
  const xlsx = path.join(dir, 'r.xlsx');
  fs.writeFileSync(xlsx, 'PK-fake-xlsx');
  let trashed = false;
  const fake = fakeGoogle([
    ['upload/drive/v3/files?uploadType=multipart', { body: { id: 'S1', name: 'Spec - QA results', webViewLink: 'https://docs.google.com/spreadsheets/d/S1/edit' } }],
    ['upload/drive/v3/files/S1?uploadType=media', { body: { id: 'S1', name: 'Spec - QA results', webViewLink: 'https://docs.google.com/spreadsheets/d/S1/edit' } }],
    ['drive/v3/files/S1?fields=id,trashed', () => ({ body: { id: 'S1', trashed } })],
    ['drive/v3/files/GONE?', { status: 404, body: { error: { message: 'File not found: GONE.' } } }],
    ['drive/v3/files/S1/permissions', { body: { id: 'p1' } }],
  ]);
  const g = createGoogleDrive({ clientFile, tokenFile, fetchImpl: fake.fetchImpl });

  const made = await g.createSheet(xlsx, 'Spec - QA results');
  assert.deepEqual(made, { id: 'S1', name: 'Spec - QA results', url: 'https://docs.google.com/spreadsheets/d/S1/edit' });
  const body = fake.calls[0].body.toString();
  assert.match(body, /"mimeType":"application\/vnd\.google-apps\.spreadsheet"/, 'Drive converts the upload to a Google Sheet');
  assert.match(body, /PK-fake-xlsx/);

  assert.equal((await g.updateSheet('S1', xlsx)).id, 'S1');
  assert.equal(fake.calls.at(-1).method, 'PATCH');
  await assert.rejects(g.updateSheet('GONE', xlsx), (e) => e.code === 'sheet_gone');
  trashed = true;
  await assert.rejects(g.updateSheet('S1', xlsx), (e) => e.code === 'sheet_gone', 'in the bin counts as gone');

  await g.share('S1', { email: ' client@example.com ', role: 'commenter' });
  let share = fake.calls.at(-1);
  assert.match(share.url, /sendNotificationEmail=true/);
  assert.deepEqual(JSON.parse(share.body), { type: 'user', role: 'commenter', emailAddress: 'client@example.com' });
  await g.share('S1', { anyone: true });
  share = fake.calls.at(-1);
  assert.deepEqual(JSON.parse(share.body), { type: 'anyone', role: 'reader' });
  await assert.rejects(g.share('S1', { email: 'not-an-email' }), /not an email/);

  // Remove access: by the permission's id; never the owner.
  const fake2 = fakeGoogle([
    ['permissions?fields=', { body: { permissions: [{ id: 'own', type: 'user', role: 'owner', emailAddress: 'me@x.co' }, { id: 'p9', type: 'user', role: 'reader', emailAddress: 'c@x.co' }] } }],
    ['permissions/p9', { status: 204 }],
  ]);
  const g2 = createGoogleDrive({ clientFile, tokenFile, fetchImpl: fake2.fetchImpl });
  assert.equal((await g2.access('S1'))[1].id, 'p9', 'each access has its id');
  await g2.unshare('S1', 'p9');
  assert.equal(fake2.calls.at(-1).method, 'DELETE');
  assert.match(fake2.calls.at(-1).url, /files\/S1\/permissions\/p9$/);
  await assert.rejects(g2.unshare('S1', 'own'), /owner/);
  await assert.rejects(g2.unshare('S1', 'nobody'), /no longer has access/);
  await assert.rejects(g.share('S1', { email: 'a@b.co', role: 'owner' }), /Viewer, Commenter or Editor/);
});

test('server: send creates the Sheet once, then updates the same one; sign-in and gone Sheet come back as codes', async () => {
  const specFile = path.join(dir, 'spec.xlsx');
  await makeSpec(specFile);
  const calls = [];
  let signedIn = false;
  let gone = false;
  const google = {
    status: () => ({ configured: true, signedIn, email: signedIn ? 'tester@example.com' : null }),
    async check() { if (!signedIn) throw new GoogleError('needs_sign_in', 'Sign in with Google first.'); },
    authUrl: (redirect) => { calls.push(['authUrl', redirect]); return 'https://accounts.google.com/o/oauth2/v2/auth?x=1'; },
    async finishSignIn() { signedIn = true; return 'tester@example.com'; },
    async createSheet(file, title) { calls.push(['create', path.basename(file), title]); return { id: `S${calls.length}`, name: title, url: `https://docs.google.com/spreadsheets/d/S${calls.length}/edit` }; },
    async updateSheet(id, file) {
      calls.push(['update', id, path.basename(file)]);
      if (gone) throw new GoogleError('sheet_gone', 'gone');
      return { id, name: 'x', url: `https://docs.google.com/spreadsheets/d/${id}/edit` };
    },
    async share(id, opts) {
      calls.push(['share', id, opts]);
      if (opts.email === 'x@blocked.com') throw new GoogleError('google', 'Google said: sharing outside the domain is not allowed.');
    },
    async access() { return [{ type: 'user', role: 'owner', email: 'tester@example.com' }]; },
    async unshare(id, permissionId) { calls.push(['unshare', id, permissionId]); },
    async signOut() { signedIn = false; },
  };
  const qa = createQaServer({ sessionsRoot: path.join(dir, 'sessions'), google });
  await new Promise((r) => qa.server.listen(0, '127.0.0.1', r));
  const port = qa.server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const post = async (p, body) => { const res = await fetch(`${base}${p}`, { method: 'POST', body: JSON.stringify(body ?? {}) }); return { status: res.status, body: await res.json() }; };
  try {
    let r = await post('/api/google/send');
    assert.equal(r.status, 400, 'no sheet uploaded yet');
    await fetch(`${base}/api/spec`, { method: 'POST', headers: { 'x-filename': 'Nahdi QA.xlsx' }, body: fs.readFileSync(specFile) });

    r = await post('/api/google/send');
    assert.equal(r.status, 401);
    assert.equal(r.body.code, 'needs_sign_in');
    r = await post('/api/google/connect');
    assert.equal(r.body.url.startsWith('https://accounts.google.com/'), true);
    assert.equal(calls.at(-1)[1], `http://127.0.0.1:${port}/api/google/callback`);
    const cb = await fetch(`${base}/api/google/callback?code=c&state=s`);
    assert.match(await cb.text(), /Signed in to Google as tester@example\.com/);

    r = await post('/api/google/send');
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.updated, false);
    assert.deepEqual(calls.at(-1).slice(0, 3), ['create', 'Nahdi QA - QA results.xlsx', 'Nahdi QA - QA results']);
    const first = r.body.sheet;
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(qa.state.dir, 'google-sheet.json'), 'utf8')).id, first.id, 'kept with the session');

    r = await post('/api/google/send');
    assert.equal(r.body.updated, true);
    assert.deepEqual(calls.at(-1), ['update', first.id, 'Nahdi QA - QA results.xlsx']);
    assert.equal(r.body.sheet.url, first.url, 'same link after a re-send');

    r = await post('/api/google/share', { email: 'client@example.com', role: 'reader' });
    assert.equal(r.status, 200);
    assert.deepEqual(calls.at(-1), ['share', first.id, { email: 'client@example.com', role: 'reader' }]);

    // Several people at once: one Google refuses, the others still get access.
    r = await post('/api/google/share', { people: [
      { email: 'ahmed@client.com', role: 'reader' }, { email: 'x@blocked.com', role: 'reader' }, { email: 'sara@client.com', role: 'commenter' },
    ] });
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, false);
    assert.deepEqual(r.body.shared.map((s) => s.email), ['ahmed@client.com', 'sara@client.com']);
    assert.deepEqual(r.body.failed, [{ email: 'x@blocked.com', role: 'reader', error: 'Google said: sharing outside the domain is not allowed.' }]);
    assert.deepEqual(calls.filter((c) => c[0] === 'share').slice(-3).map((c) => c[2].role), ['reader', 'reader', 'commenter']);
    r = await post('/api/google/share', { anyone: true });
    assert.deepEqual(calls.at(-1), ['share', first.id, { anyone: true }]);
    r = await post('/api/google/unshare', { permissionId: 'p9' });
    assert.equal(r.status, 200);
    assert.deepEqual(calls.at(-1), ['unshare', first.id, 'p9']);

    gone = true;
    r = await post('/api/google/send');
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'sheet_gone');
    r = await post('/api/google/send', { fresh: true });
    assert.equal(r.body.updated, false, 'fresh: a new Sheet');
    assert.notEqual(r.body.sheet.id, first.id);

    // A new session (another sheet uploaded) has no Sheet yet.
    const firstId = path.basename(qa.state.dir);
    const firstSheet = r.body.sheet;
    await fetch(`${base}/api/spec`, { method: 'POST', headers: { 'x-filename': 'Other.xlsx' }, body: fs.readFileSync(specFile) });
    r = await post('/api/google/share', { email: 'client@example.com' });
    assert.equal(r.status, 400);

    // Sessions: the saved session shows its Sheet, and can be shared and re-sent without opening it.
    const list = (await (await fetch(`${base}/api/sessions`)).json()).sessions;
    assert.equal(list.find((x) => x.id === firstId).googleSheet.id, firstSheet.id);
    assert.equal(list.find((x) => x.current).googleSheet, null);
    r = await post('/api/google/share', { id: firstId, email: 'ops@client.com', role: 'writer' });
    assert.equal(r.status, 200);
    assert.deepEqual(calls.at(-1), ['share', firstSheet.id, { email: 'ops@client.com', role: 'writer' }]);
    assert.equal((await fetch(`${base}/api/google/access?id=${firstId}`)).status, 200);
    gone = false;
    r = await post('/api/google/send', { id: firstId });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(calls.at(-1), ['update', firstSheet.id, 'Nahdi QA - QA results.xlsx'], 'the saved session\'s own report and Sheet');
    assert.equal(path.basename(qa.state.dir) !== firstId, true, 'the open session stays open');
    r = await post('/api/google/send', { id: '../../etc' });
    assert.equal(r.status, 400, 'only real session ids');

    // Progress for the Sheet window: one JSON line per step, then the result.
    const ndjson = (body) => fetch(`${base}/api/google/send`, { method: 'POST', headers: { accept: 'application/x-ndjson' }, body: JSON.stringify(body) });
    let res = await ndjson({ id: firstId });
    assert.equal(res.headers.get('content-type').startsWith('application/x-ndjson'), true);
    let lines = (await res.text()).trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(lines.slice(0, 2), [{ step: 'build' }, { step: 'update' }], 'a Sheet sent before is updated');
    assert.equal(lines[2].done.sheet.id, firstSheet.id);
    res = await ndjson({});
    lines = (await res.text()).trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(lines.slice(0, 2), [{ step: 'build' }, { step: 'upload' }], 'the open session has no Sheet yet');
    gone = true;
    res = await ndjson({ id: firstId });
    lines = (await res.text()).trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(lines.at(-1), { error: 'gone', code: 'sheet_gone' }, 'a failure arrives as the last line');
    gone = false;
    signedIn = false;
    res = await ndjson({});
    assert.equal(res.status, 401, 'sign in is answered at once, before any step');
    assert.equal((await res.json()).code, 'needs_sign_in');
    signedIn = true;

    await post('/api/google/signout');
    assert.equal(signedIn, false);
  } finally {
    qa.server.close();
  }
});
