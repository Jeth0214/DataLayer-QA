import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import zlib from 'node:zlib';
import { startProxy } from '../src/iosProxy.js';
import { loadCa, createIssuer } from '../src/proxyCa.js';

const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qa-ca-'));

/** Opens a CONNECT tunnel through the proxy and returns the raw socket. */
function tunnel(port, target) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'CONNECT', path: target });
    req.on('connect', (res, socket) => (res.statusCode === 200 ? resolve(socket) : reject(new Error(`CONNECT ${res.statusCode}`))));
    req.on('error', reject);
    req.end();
  });
}

test('reads Firebase uploads, forwards them, tunnels other hosts and serves the certificate', async (t) => {
  // Fake "app-measurement.com": an HTTPS server with a certificate from the same CA.
  const ca = loadCa(certDir);
  const leaf = createIssuer(ca)('localhost');
  const received = [];
  const upstream = https.createServer({ cert: leaf.cert, key: leaf.key }, (req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => { received.push({ path: req.url, body: Buffer.concat(chunks) }); res.writeHead(204); res.end(); });
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  // Any other host: a plain TCP echo server.
  const echo = net.createServer((s) => s.pipe(s));
  await new Promise((r) => echo.listen(0, '127.0.0.1', r));

  const uploads = [];
  const sites = [];
  const proxy = await startProxy({
    port: 0, listenHost: '127.0.0.1', certDir, hosts: ['sgtm.client.com'],
    onUpload: (u) => uploads.push(u),
    onHost: (h, read) => sites.push(`${h}:${read}`),
    upstream: () => ({ host: '127.0.0.1', port: upstream.address().port, rejectUnauthorized: false }),
  });
  t.after(async () => { await proxy.close(); upstream.close(); echo.close(); });

  // 1) An upload through CONNECT app-measurement.com:443, gzipped like the SDK sends it.
  const body = Buffer.from([0x0a, 0x02, 0x08, 0x01]);
  const sock = await tunnel(proxy.port, 'app-measurement.com:443');
  const status = await new Promise((resolve, reject) => {
    const req = https.request({
      createConnection: () => tls.connect({ socket: sock, servername: 'app-measurement.com', ca: ca.certPem }),
      host: 'app-measurement.com', method: 'POST', path: '/a', headers: { 'content-encoding': 'gzip' },
    }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject);
    req.end(zlib.gzipSync(body));
  });
  assert.equal(status, 204); // the certificate was trusted (signed by our CA) and the answer came back
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].host, 'app-measurement.com');
  assert.equal(uploads[0].path, '/a');
  assert.deepEqual(uploads[0].body, body); // unzipped
  assert.match(uploads[0].client, /^(127\.0\.0\.1|::1)$/); // which device sent it: for the device picker
  assert.deepEqual(zlib.gunzipSync(received[0].body), body); // Google gets the original request

  // 2) A server-side GTM host from the list is read too.
  const sock2 = await tunnel(proxy.port, 'sgtm.client.com:443');
  await new Promise((resolve, reject) => {
    const req = https.request({
      createConnection: () => tls.connect({ socket: sock2, servername: 'sgtm.client.com', ca: ca.certPem }),
      host: 'sgtm.client.com', method: 'POST', path: '/app-measurement',
    }, (res) => { res.resume(); res.on('end', resolve); });
    req.on('error', reject);
    req.end(body);
  });
  assert.equal(uploads.length, 2);
  assert.equal(uploads[1].host, 'sgtm.client.com');

  // 3) Other hosts are tunnelled untouched (here, an echo server).
  const sock3 = await tunnel(proxy.port, `127.0.0.1:${echo.address().port}`);
  const echoed = await new Promise((resolve) => { sock3.once('data', (d) => { resolve(d.toString()); sock3.destroy(); }); sock3.write('ping'); });
  assert.equal(echoed, 'ping');
  assert.deepEqual(sites, ['app-measurement.com:true', 'sgtm.client.com:true', '127.0.0.1:false']);

  // 3b) The host list changes while the proxy runs: new connections follow it, no restart.
  proxy.setHosts(['new.client.com']);
  const sock4 = await tunnel(proxy.port, 'new.client.com:443');
  sock4.destroy();
  assert.equal(sites.at(-1), 'new.client.com:true');
  sites.length = 3;

  // 4) http://qa.cert (through the proxy) serves the page and the certificate.
  const get = (p) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: proxy.port, path: `http://qa.cert${p}`, headers: { host: 'qa.cert' } }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ type: res.headers['content-type'], text }));
    }).on('error', reject);
  });
  const page = await get('/');
  assert.match(page.text, /Install certificate/);
  const pem = await get('/ca.pem');
  assert.equal(pem.type, 'application/x-x509-ca-cert');
  assert.equal(pem.text, ca.certPem);

  // 5) The proxy's own address, asked for through the proxy (iPhone with the proxy set): answered, not looped.
  const own = await new Promise((resolve, reject) => {
    const target = `http://127.0.0.1:${proxy.port}/`;
    const req = http.get({ host: '127.0.0.1', port: proxy.port, path: target, headers: { host: `127.0.0.1:${proxy.port}` }, timeout: 3000 }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve(text));
    });
    req.on('timeout', () => req.destroy(new Error('the proxy looped to itself')));
    req.on('error', reject);
  });
  assert.match(own, /Install certificate/);
});

test('setup checklist signals: who uses the proxy, certificate served, certificate trusted', async (t) => {
  const ca = loadCa(certDir);
  const events = { clients: [], certs: [], ok: [], refused: [], hosts: [] };
  const proxy = await startProxy({
    port: 0, listenHost: '127.0.0.1', certDir,
    onClient: (ip) => events.clients.push(ip),
    onCert: (what) => events.certs.push(what),
    onTlsOk: (host) => events.ok.push(host),
    onTlsError: (host) => events.refused.push(host),
    onHost: (host) => events.hosts.push(host),
  });
  t.after(() => proxy.close());

  // The certificate page and file, opened through the proxy (what Safari on the iPhone does).
  const viaProxy = (target) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: proxy.port, path: target, headers: { host: 'qa.cert' } }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve(text));
    }).on('error', reject);
  });
  const page = await viaProxy('http://qa.cert/');
  assert.match(page, /Test the certificate/);
  assert.match(page, /https:\/\/qa\.cert\/check/);
  await viaProxy('http://qa.cert/ca.pem');
  assert.deepEqual(events.certs, ['page', 'download']);
  assert.ok(events.clients.length >= 2 && events.clients.every((ip) => ip === '127.0.0.1'), 'client address without ::ffff:');

  // Trust test: an iPhone that trusts the CA gets the "trusted" page from the proxy itself.
  const sock = await tunnel(proxy.port, 'qa.cert:443');
  const trusted = await new Promise((resolve, reject) => {
    const req = https.request({
      createConnection: () => tls.connect({ socket: sock, servername: 'qa.cert', ca: ca.certPem }),
      host: 'qa.cert', path: '/check',
    }, (res) => { let text = ''; res.on('data', (c) => { text += c; }); res.on('end', () => resolve(text)); });
    req.on('error', reject);
    req.end();
  });
  assert.match(trusted, /Certificate trusted/);
  assert.deepEqual(events.ok, ['qa.cert']);
  assert.deepEqual(events.hosts, [], 'qa.cert is not listed as a site the iPhone opened');

  // An iPhone that doesn't trust it refuses the connection.
  const sock2 = await tunnel(proxy.port, 'qa.cert:443');
  await new Promise((resolve) => {
    const s = tls.connect({ socket: sock2, servername: 'qa.cert' }); // default trust store: our CA is unknown
    s.on('error', () => resolve());
    s.on('secureConnect', () => { s.destroy(); resolve(); });
  });
  for (let i = 0; i < 50 && !events.refused.length; i++) await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(events.refused, ['qa.cert']);
});

test('a busy port gives a clear message', async (t) => {
  const busy = net.createServer();
  await new Promise((r) => busy.listen(0, '127.0.0.1', r));
  t.after(() => busy.close());
  await assert.rejects(startProxy({ port: busy.address().port, listenHost: '127.0.0.1', certDir }), /already in use/);
});
