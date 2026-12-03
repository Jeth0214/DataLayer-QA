// Local certificate authority for the iPhone proxy.
// The CA is made once per computer and kept in certs/ (never shipped or shared). The tester installs and
// trusts ca.pem on the iPhone; the proxy then signs a certificate for each Firebase host it reads.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import forge from 'node-forge';

const { pki, md } = forge;
// DLQA_CERT_DIR: set by the Windows app (DataLayer-QA.exe) to its data folder, so the CA is kept beside the sessions.
const DEFAULT_CERT_DIR = process.env.DLQA_CERT_DIR || fileURLToPath(new URL('../certs/', import.meta.url));
const CA_NAME = 'DataLayer QA Proxy CA';

const serial = () => `01${forge.util.bytesToHex(forge.random.getBytesSync(15))}`;

function makeCa() {
  const keys = pki.rsa.generateKeyPair(2048);
  const cert = pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = serial();
  cert.validity.notBefore = new Date(Date.now() - 24 * 3600e3);
  cert.validity.notAfter = new Date(Date.now() + 10 * 365 * 24 * 3600e3);
  const attrs = [{ name: 'commonName', value: CA_NAME }, { name: 'organizationName', value: 'DataLayer QA' }];
  cert.setSubject(attrs);
  cert.setIssuer(attrs);
  cert.setExtensions([
    { name: 'basicConstraints', cA: true, critical: true },
    { name: 'keyUsage', keyCertSign: true, cRLSign: true, digitalSignature: true, critical: true },
    { name: 'subjectKeyIdentifier' },
  ]);
  cert.sign(keys.privateKey, md.sha256.create());
  return { cert, key: keys.privateKey };
}

/** Loads the CA from certDir, creating it the first time. */
export function loadCa(certDir = DEFAULT_CERT_DIR) {
  const certFile = path.join(certDir, 'ca.pem');
  const keyFile = path.join(certDir, 'ca-key.pem');
  if (!fs.existsSync(certFile) || !fs.existsSync(keyFile)) {
    const { cert, key } = makeCa();
    fs.mkdirSync(certDir, { recursive: true });
    fs.writeFileSync(certFile, pki.certificateToPem(cert));
    fs.writeFileSync(keyFile, pki.privateKeyToPem(key), { mode: 0o600 });
  }
  const certPem = fs.readFileSync(certFile, 'utf8');
  return { certPem, cert: pki.certificateFromPem(certPem), key: pki.privateKeyFromPem(fs.readFileSync(keyFile, 'utf8')) };
}

/**
 * Issues host certificates signed by the CA, cached per host. One key pair is shared by every host
 * (generating RSA keys is slow in plain JS). iOS needs a SAN, serverAuth and at most 825 days validity.
 */
export function createIssuer(ca) {
  const leafKeys = pki.rsa.generateKeyPair(2048);
  const keyPem = pki.privateKeyToPem(leafKeys.privateKey);
  const cache = new Map();
  return function certFor(host) {
    if (cache.has(host)) return cache.get(host);
    const cert = pki.createCertificate();
    cert.publicKey = leafKeys.publicKey;
    cert.serialNumber = serial();
    cert.validity.notBefore = new Date(Date.now() - 24 * 3600e3);
    cert.validity.notAfter = new Date(Date.now() + 365 * 24 * 3600e3);
    cert.setSubject([{ name: 'commonName', value: host }]);
    cert.setIssuer(ca.cert.subject.attributes);
    cert.setExtensions([
      { name: 'basicConstraints', cA: false },
      { name: 'keyUsage', digitalSignature: true, keyEncipherment: true, critical: true },
      { name: 'extKeyUsage', serverAuth: true },
      { name: 'subjectAltName', altNames: [{ type: 2, value: host }] },
    ]);
    cert.sign(ca.key, md.sha256.create());
    const out = { cert: pki.certificateToPem(cert), key: keyPem };
    cache.set(host, out);
    return out;
  };
}
