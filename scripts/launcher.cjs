'use strict';
// DataLayer-QA.exe: the first thing that runs inside the Windows app (a Node.js single executable).
// The tool itself (src/, web/, extension/, node_modules/…) is packed into the exe as one asset. It is unpacked once
// per build into %LOCALAPPDATA%\DataLayerQA\app-<build>\ and started from there, because sharp (native) and
// Playwright need real files on disk. The tester's data (sessions, report settings, the iPhone certificate, the
// Google sign-in) is kept beside the exe in "DataLayer QA data", so the folder can be moved or backed up as a whole.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const zlib = require('node:zlib');
const { createRequire } = require('node:module');

const sea = (() => { try { return require('node:sea'); } catch { return null; } })();
const packed = !!sea?.isSea();
process.title = 'DataLayer QA';

/** Whether files can be written in dir (e.g. not when the exe sits in Program Files). */
function writable(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, `.write-test-${process.pid}`);
    fs.writeFileSync(probe, '');
    fs.rmSync(probe);
    return true;
  } catch { return false; }
}

/** Unpacks the app (format written by scripts/build-exe.mjs) into dir. */
function unpack(buf, dir) {
  const magic = buf.subarray(0, 6).toString('latin1');
  if (magic !== 'DLQA1\n') throw new Error('The app inside DataLayer-QA.exe is damaged. Download it again.');
  const headLen = buf.readUInt32LE(6);
  const head = JSON.parse(buf.subarray(10, 10 + headLen).toString('utf8'));
  const data = zlib.brotliDecompressSync(buf.subarray(10 + headLen));
  let at = 0;
  for (const [rel, size] of head.files) {
    const file = path.join(dir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data.subarray(at, at + size));
    at += size;
  }
  if (at !== data.length) throw new Error('The app inside DataLayer-QA.exe is incomplete. Download it again.');
}

function main() {
  // Run from source (node scripts/launcher.cjs, to test this file): the data goes to a temporary folder instead.
  const exeDir = packed ? path.dirname(process.execPath) : path.join(os.tmpdir(), 'DataLayerQA-launcher-test');
  let appDir;
  if (packed) {
    const build = sea.getAsset('version.txt', 'utf8').trim();
    const appRoot = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'DataLayerQA');
    appDir = path.join(appRoot, `app-${build}`);
    if (!fs.existsSync(path.join(appDir, '.complete'))) {
      console.log('Preparing DataLayer QA (first start of this version, a few seconds)…');
      // Unpacked next to its final place, then renamed: a start that is interrupted never leaves half an app.
      const tmp = `${appDir}.partial-${process.pid}`;
      fs.rmSync(tmp, { recursive: true, force: true });
      unpack(Buffer.from(sea.getRawAsset('app.pack')), tmp);
      fs.writeFileSync(path.join(tmp, '.complete'), build);
      fs.rmSync(appDir, { recursive: true, force: true });
      try { fs.renameSync(tmp, appDir); } catch (e) {
        if (!fs.existsSync(path.join(appDir, '.complete'))) throw e; // another start finished first: use that one
        fs.rmSync(tmp, { recursive: true, force: true });
      }
      // Older versions' copies are no longer needed (one still running keeps its files: skipped).
      for (const name of fs.readdirSync(appRoot)) {
        if (name !== path.basename(appDir) && /^app-/.test(name)) {
          try { fs.rmSync(path.join(appRoot, name), { recursive: true, force: true }); } catch { /* in use */ }
        }
      }
    }
  } else {
    appDir = path.resolve(__dirname, '..'); // node scripts/launcher.cjs: run from the source folder (to test this file)
  }

  const nextToExe = path.join(exeDir, 'DataLayer QA data');
  const dataDir = writable(nextToExe) ? nextToExe : path.join(process.env.APPDATA || os.homedir(), 'DataLayerQA');
  fs.mkdirSync(dataDir, { recursive: true });
  process.env.DLQA_CERT_DIR = path.join(dataDir, 'certs');
  process.env.DLQA_SESSIONS = path.join(dataDir, 'sessions');
  if (packed) process.env.DLQA_PACKED = '1'; // the tool's own folder is replaced by each new version
  // Send to Google Sheets: a google-oauth-client.json beside the exe (or in the data folder) wins over the built-in one.
  const google = [path.join(exeDir, 'google-oauth-client.json'), path.join(dataDir, 'google-oauth-client.json'), path.join(appDir, 'google-oauth-client.json')]
    .find((f) => fs.existsSync(f));
  if (google) process.env.DLQA_GOOGLE_CLIENT = google;

  // The tool reads its command from process.argv like `node src/cli.js <command> …` (none = the tester screen).
  const args = packed ? process.argv.slice(process.argv[1] === process.execPath ? 2 : 1) : process.argv.slice(2);
  process.argv = [process.execPath, path.join(appDir, 'src', 'cli.js'), ...args];
  // A file loaded from disk (not this embedded script) can import() the tool's ES modules.
  return createRequire(path.join(appDir, 'package.json'))('./scripts/start.cjs')();
}

Promise.resolve().then(main).catch((e) => {
  console.error(`\nDataLayer QA could not start: ${e?.stack || e}`);
  console.error('This window closes in 30 seconds.');
  setTimeout(() => process.exit(1), 30000);
});
