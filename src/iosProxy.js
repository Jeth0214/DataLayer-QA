// Wi-Fi proxy for iPhone capture. The iPhone's Wi-Fi proxy points here; only Firebase's upload host
// (app-measurement.com) is decrypted and read, every other connection is passed through untouched.
import { execFile } from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import tls from 'node:tls';
import zlib from 'node:zlib';
import { loadCa, createIssuer } from './proxyCa.js';

/** Special host, reachable only through the proxy, that serves the certificate (like debugme.now). */
export const CERT_HOST = 'qa.cert';
/** Largest Firebase upload read through the proxy. */
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

// Firebase's upload hosts: app-measurement.com (Android, older iOS SDKs), and app-analytics-services.com /
// app-analytics-services-att.com (newer iOS SDKs; the -att one when the user allowed tracking).
export const isMeasurementHost = (host) => /(^|\.)(app-measurement|app-analytics-services|app-analytics-services-att)\.com$/i.test(String(host ?? ''));

/** This computer's IPv4 addresses on the local network (the "Server" to type on the iPhone). */
export function lanAddresses() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const a of list ?? []) {
      if ((a.family === 'IPv4' || a.family === 4) && !a.internal && !a.address.startsWith('169.254.')) out.push({ address: a.address, name });
    }
  }
  // Home/office Wi-Fi first; virtual adapters (WSL, Hyper-V, VPN) usually use other ranges.
  const rank = (a) => (a.address.startsWith('192.168.') ? 0 : a.address.startsWith('10.') ? 1 : 2) + (/vEthernet|VirtualBox|VMware|WSL/i.test(a.name) ? 5 : 0);
  return out.sort((a, b) => rank(a) - rank(b));
}

/**
 * Windows' network type for each connected adapter: [{ alias: 'Wi-Fi 2', name: 'Office Wi-Fi', category: 'Public' |
 * 'Private' | 'DomainAuthenticated' }]. On a Public network, firewalls (Windows, Norton, …) usually block the iPhone
 * from connecting to the proxy. [] on other systems or when it can't be read.
 */
export function networkProfiles() {
  if (process.platform !== 'win32') return Promise.resolve([]);
  const cmd = 'Get-NetConnectionProfile | ForEach-Object { [pscustomobject]@{ alias = $_.InterfaceAlias; name = $_.Name; category = "$($_.NetworkCategory)" } } | ConvertTo-Json -Compress';
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], { timeout: 10000, windowsHide: true }, (err, out) => {
      if (err) return resolve([]);
      try {
        const list = JSON.parse(String(out).trim() || '[]');
        resolve(Array.isArray(list) ? list : [list]);
      } catch { resolve([]); }
    });
  });
}

function decodeBody(buf, encoding) {
  const enc = String(encoding ?? '').toLowerCase();
  try {
    if (enc.includes('gzip') || (buf[0] === 0x1f && buf[1] === 0x8b)) return zlib.gunzipSync(buf);
    if (enc.includes('deflate')) return zlib.inflateSync(buf);
    if (enc.includes('br')) return zlib.brotliDecompressSync(buf);
  } catch { /* not compressed after all */ }
  return buf;
}

function certPage(port) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>DataLayer QA certificate</title>
<style>body{font:17px -apple-system,system-ui,sans-serif;margin:24px;line-height:1.45;color:#111;background:#fff}
a.btn.alt{background:#15803d}a.btn{display:block;text-align:center;background:#2563eb;color:#fff;padding:14px;border-radius:12px;text-decoration:none;font-weight:600;margin:20px 0}
ol{padding-left:20px}li{margin:6px 0}.ok{color:#15803d;font-weight:600}</style></head><body>
<h2>DataLayer QA</h2><p class="ok">The proxy is working (port ${port}).</p>
<a class="btn" href="/ca.pem">1. Install certificate</a>
<ol><li>Tap <b>Install certificate</b>, then <b>Allow</b>. It must be in Safari.</li>
<li>Settings → General → VPN &amp; Device Management → <b>DataLayer QA Proxy CA</b> → Install.</li>
<li>Settings → General → About → Certificate Trust Settings → turn on <b>DataLayer QA Proxy CA</b>.</li></ol>
<a class="btn alt" href="https://${CERT_HOST}/check">2. Test the certificate</a>
<p>If it says <b>Certificate trusted</b>, you're done. If Safari says the connection is not private, the certificate is not trusted yet (step 3 above).</p>
<p>When testing is finished: set the Wi-Fi proxy back to Off and remove the profile.</p></body></html>`;
}

/** https://qa.cert/check, answered by the proxy itself: the iPhone got here only if it trusts our certificate. */
function trustedPage() {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Certificate trusted</title>
<style>body{font:17px -apple-system,system-ui,sans-serif;margin:24px;line-height:1.45;color:#111;background:#fff;text-align:center}
.big{font-size:64px;color:#15803d;margin:24px 0 8px}</style></head><body>
<div class="big">✓</div><h2>Certificate trusted</h2>
<p>The iPhone trusts the DataLayer QA certificate. Go back to the computer: the checklist shows it too.</p></body></html>`;
}

/** The client's address without the IPv4-in-IPv6 prefix ("::ffff:192.168.1.5" → "192.168.1.5"). */
const clientIp = (socket) => String(socket?.remoteAddress ?? '').replace(/^::ffff:/, '');

/**
 * Starts the proxy. onUpload({ host, path, body, at, client }) gets every POST to app-measurement.com, unzipped.
 * Every callback also gets the client's IP (which iPhone) as its last argument, or `client` for onUpload.
 * onTlsError(host) is called when the iPhone refuses our certificate (not installed or not trusted).
 * upstream(host, port) can redirect Firebase requests (tests); the default sends them to the real host.
 * For the setup checklist: onClient(ip) on every request through the proxy; onCert('page' | 'download') when the
 * certificate page or file is served; onTlsOk(host) when the iPhone accepted our certificate (a Firebase host, or
 * https://qa.cert/check, the trust test linked from the certificate page).
 */
export function startProxy({ port = 8888, listenHost = '0.0.0.0', hosts = [], onUpload, onTlsError, onTlsOk, onHost, onClient, onCert, onLog, certDir, upstream } = {}) {
  // Checklist callbacks must never break the phone's traffic.
  const safe = (fn) => (...a) => { try { fn?.(...a); } catch { /* ignore */ } };
  const seen = safe(onClient);
  const certServed = safe(onCert);
  const trusted = safe(onTlsOk);
  // What happened on the connections that are read (never their content): for diagnosing a capture.
  const log = (text) => { try { onLog?.(`${new Date().toISOString()} ${text}`); } catch { /* ignore */ } };
  // Hosts to read: Firebase's own, plus any server-side GTM host the app uploads to instead.
  const extra = new Set(hosts.map((h) => h.toLowerCase()));
  const reads = (host) => isMeasurementHost(host) || extra.has(String(host).toLowerCase());
  const ca = loadCa(certDir);
  const certFor = createIssuer(ca);
  const sockets = new Set();
  const track = (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); };
  const target = upstream ?? ((host, p) => ({ host, port: p, servername: host }));

  // Requests made inside a decrypted connection to a Firebase upload host.
  const inner = http.createServer((req, res) => {
    const host = (req.headers.host ?? '').split(':')[0] || req.socket.servername || '';
    if (host.toLowerCase() === CERT_HOST) { // the trust test: answered here, never forwarded
      req.resume();
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(trustedPage());
    }
    // Firebase batches are a few KB; anything far larger is not an analytics upload and is not buffered.
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_UPLOAD_BYTES) { req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      const headers = { ...req.headers };
      const what = `${req.method} ${host}${String(req.url).split('?')[0]} ${raw.length} bytes${req.headers['content-encoding'] ? ` (${req.headers['content-encoding']})` : ''} type=${req.headers['content-type'] ?? '-'}`;
      const up = https.request({ ...target(host, 443), method: req.method, path: req.url, headers }, (ures) => {
        log(`${what} -> ${ures.statusCode}`);
        res.writeHead(ures.statusCode ?? 502, ures.headers);
        ures.pipe(res);
      });
      up.on('error', (e) => { log(`${what} -> upstream error: ${e.message}`); if (!res.headersSent) res.writeHead(502); res.end(String(e.message)); });
      up.end(raw);
      if (req.method === 'POST' && raw.length) {
        try { onUpload?.({ host, path: req.url, body: decodeBody(raw, req.headers['content-encoding']), at: Date.now(), client: req.socket.clientIp }); } catch { /* a bad upload must not break the app's traffic */ }
      }
    });
  });

  const server = http.createServer((req, res) => {
    // Plain HTTP: either for us (qa.cert, or the proxy address opened directly) or for another site.
    const from = clientIp(req.socket);
    seen(from);
    let url;
    try { url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`); } catch { res.writeHead(400); return res.end(); }
    // With the iPhone's proxy set, "http://<this computer>:<port>/" also arrives here as a proxy request:
    // answer it ourselves, or it would be forwarded back to this same proxy forever.
    const ownPort = server.address()?.port ?? port;
    const self = Number(url.port || 80) === ownPort
      && (url.hostname === 'localhost' || url.hostname.startsWith('127.') || lanAddresses().some((a) => a.address === url.hostname));
    const forUs = !/^https?:\/\//i.test(req.url) || url.hostname === CERT_HOST || self;
    if (forUs) {
      if (url.pathname === '/ca.pem' || url.pathname === '/ca.crt') {
        certServed('download', from);
        res.writeHead(200, { 'content-type': 'application/x-x509-ca-cert', 'content-disposition': 'attachment; filename="DataLayerQA-CA.pem"', 'cache-control': 'no-store' });
        return res.end(ca.certPem);
      }
      if (!/favicon/i.test(url.pathname)) certServed('page', from);
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      return res.end(certPage(ownPort));
    }
    const headers = { ...req.headers };
    delete headers['proxy-connection'];
    delete headers['proxy-authorization'];
    const up = http.request({ host: url.hostname, port: url.port || 80, method: req.method, path: url.pathname + url.search, headers }, (ures) => {
      res.writeHead(ures.statusCode ?? 502, ures.headers);
      ures.pipe(res);
    });
    up.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
    req.pipe(up);
  });

  server.on('connect', (req, client, head) => {
    track(client);
    const [host, p = '443'] = String(req.url).split(/:(?=\d+$)/);
    client.on('error', () => client.destroy());
    const from = clientIp(client);
    seen(from);
    // qa.cert over HTTPS is the certificate's trust test: decrypted like a Firebase host, not listed as a site.
    const trustTest = host.toLowerCase() === CERT_HOST;
    if (!trustTest) { try { onHost?.(host, reads(host), from); } catch { /* listing hosts must not break traffic */ } }
    if (reads(host) || trustTest) {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head?.length) client.unshift(head);
      const { cert, key } = certFor(host.toLowerCase());
      // No ALPN: whatever the client offers (h2, http/1.1), no protocol is agreed and it speaks HTTP/1.1.
      // Answering ALPN with only http/1.1 would fail the handshake for clients that offer h2 alone.
      const secure = new tls.TLSSocket(client, { isServer: true, cert, key });
      secure.clientIp = from; // which iPhone: read by the inner server for its uploads
      track(secure);
      let ok = false;
      let failed = false;
      log(`CONNECT ${host}:${p} (read)`);
      secure.on('secure', () => { ok = true; log(`TLS ok ${host} alpn=${secure.alpnProtocol || '-'}`); trusted(host, from); });
      secure.on('error', (e) => {
        log(`TLS ${ok ? 'error' : 'refused'} ${host}: ${e.code ?? ''} ${e.message}`);
        if (!ok && !failed) { failed = true; onTlsError?.(host, from); }
        secure.destroy();
      });
      secure.on('close', () => {
        // Closed before the secure connection was made, without a TLS alert: also a refused certificate.
        if (!ok && !failed) { failed = true; log(`TLS closed before handshake ${host}`); onTlsError?.(host, from); }
      });
      inner.emit('connection', secure);
      return;
    }
    const out = net.connect(Number(p), host, () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head?.length) out.write(head);
      out.pipe(client);
      client.pipe(out);
    });
    track(out);
    out.on('error', () => { client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'); });
  });
  server.on('connection', track);

  return new Promise((resolve, reject) => {
    server.once('error', (e) => reject(e.code === 'EADDRINUSE'
      ? new Error(`Port ${port} is already in use. Close the other proxy (for example Analytics Debugger) or start the tool with --proxy-port <port>.`)
      : e));
    server.listen(port, listenHost, () => {
      resolve({
        port: server.address().port,
        certPem: ca.certPem,
        // Server-side GTM hosts to read from now on (new connections), without restarting the proxy.
        setHosts: (list) => { extra.clear(); for (const h of list ?? []) extra.add(String(h).toLowerCase()); },
        close: () => new Promise((r) => { for (const s of sockets) s.destroy(); server.close(() => r()); }),
      });
    });
  });
}
