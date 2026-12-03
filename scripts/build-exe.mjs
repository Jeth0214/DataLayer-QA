// npm run build:exe → dist/DataLayer-QA.exe: the whole tool as one Windows program (Node.js single executable).
//
// 1. Packs what the tool needs at runtime (src, web, extension, the sample sheet, the production node_modules, the
//    Google sign-in key when present) into build/app.pack: a file list plus one Brotli stream.
// 2. Builds the single-executable blob from scripts/launcher.cjs with app.pack as an asset.
// 3. Copies this computer's node.exe, sets its icon and version info (rcedit), and injects the blob (postject).
// The launcher unpacks app.pack on first start; see scripts/launcher.cjs.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const root = fileURLToPath(new URL('..', import.meta.url));
const require = createRequire(import.meta.url);
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const BUILD = path.join(root, 'build');
const DIST = path.join(root, 'dist');
const EXE = path.join(DIST, 'DataLayer-QA.exe');
const step = (s) => console.log(`\n> ${s}`);

if (process.platform !== 'win32') throw new Error('Build the Windows app on Windows.');
const [major, minor] = process.versions.node.split('.').map(Number);
if (major < 22 || (major === 22 && minor < 0)) throw new Error(`Node.js 22 or newer is needed to build (this is ${process.version}).`);

// ---------- 1. what goes in ----------
step('Collecting files');
const files = []; // [published path, absolute path]
const SKIP_FILE = /(\.map|\.d\.ts|\.md|\.markdown|\.tsbuildinfo)$|^(CHANGELOG|HISTORY|README)(\..*)?$/i;
const SKIP_DIR = new Set(['.git', '.github', '__tests__', 'example', 'examples', '.bin']);
function addDir(rel, { filter = () => true, all = false } = {}) {
  const abs = path.join(root, rel);
  for (const d of fs.readdirSync(abs, { withFileTypes: true })) {
    const r = `${rel}/${d.name}`;
    if (d.isDirectory()) { if (all || !SKIP_DIR.has(d.name)) addDir(r, { filter, all }); } else if (d.isFile() && filter(r) && !SKIP_FILE.test(d.name)) files.push([r, path.join(abs, d.name)]);
  }
}
const addFile = (rel, required = true) => {
  const abs = path.join(root, rel);
  if (fs.existsSync(abs)) files.push([rel, abs]);
  else if (required) throw new Error(`Missing ${rel}`);
};
addDir('src', { all: true });
addDir('web', { all: true });
addDir('extension', { all: true });
addDir('illustrations', { filter: (r) => r.endsWith('.svg') }); // the PNGs are not used by the tool
addFile('Data Layer QA Sample/Datalayer QA Sample.xlsx', false); // not in git: without it the Sample sheet button reports it missing
addFile('package.json');
addFile('scripts/start.cjs');
const google = fs.existsSync(path.join(root, 'google-oauth-client.json'));
addFile('google-oauth-client.json', false);

// Production dependencies only (npm's own list), without sharp's WebAssembly fallback (the Windows build is used).
const deps = execFileSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', 'npm ls --omit=dev --all --parseable'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
  .split(/\r?\n/).map((l) => l.trim()).filter((l) => l && path.resolve(l) !== path.resolve(root));
const SKIP_PKG = new Set(['@img/sharp-wasm32', '@types/node']);
let depCount = 0;
for (const dir of new Set(deps)) {
  const rel = path.relative(root, dir).split(path.sep).join('/');
  const name = rel.replace(/^.*node_modules\//, '');
  if (!rel.startsWith('node_modules/') || SKIP_PKG.has(name) || !fs.existsSync(dir)) continue;
  depCount++;
  addDir(rel, { filter: (r) => !r.slice(rel.length + 1).includes('node_modules/') }); // nested packages come as their own entries
}
// Each file once (a nested package is listed on its own and inside its parent's folder walk).
const unique = [...new Map(files.map((f) => [f[0], f])).values()].sort((a, b) => a[0].localeCompare(b[0]));
const totalBytes = unique.reduce((n, [, abs]) => n + fs.statSync(abs).size, 0);
console.log(`  ${unique.length} files, ${(totalBytes / 1048576).toFixed(1)} MB (${depCount} packages)${google ? ', Google sign-in key included' : ', no google-oauth-client.json: Send to Google Sheets will be hidden'}`);

// ---------- 2. app.pack ----------
step('Packing (Brotli)');
fs.rmSync(BUILD, { recursive: true, force: true });
fs.mkdirSync(BUILD, { recursive: true });
const blobs = unique.map(([, abs]) => fs.readFileSync(abs));
const data = zlib.brotliCompressSync(Buffer.concat(blobs), {
  params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 9, [zlib.constants.BROTLI_PARAM_LGWIN]: 24, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: totalBytes },
});
const head = Buffer.from(JSON.stringify({ version: pkg.version, files: unique.map(([rel], i) => [rel, blobs[i].length]) }), 'utf8');
const len = Buffer.alloc(4);
len.writeUInt32LE(head.length);
const pack = Buffer.concat([Buffer.from('DLQA1\n', 'latin1'), len, head, data]);
fs.writeFileSync(path.join(BUILD, 'app.pack'), pack);
// The build id names the unpacked folder: a new build is unpacked again even with the same version number.
const buildId = `${pkg.version}-${crypto.createHash('sha256').update(pack).digest('hex').slice(0, 10)}`;
fs.writeFileSync(path.join(BUILD, 'version.txt'), buildId);
console.log(`  app.pack ${(pack.length / 1048576).toFixed(1)} MB · build ${buildId}`);

// ---------- 3. the executable ----------
step('Building the single-executable blob');
const seaConfig = {
  main: path.join(root, 'scripts', 'launcher.cjs'),
  output: path.join(BUILD, 'sea-prep.blob'),
  disableExperimentalSEAWarning: true,
  useSnapshot: false,
  useCodeCache: false,
  assets: { 'app.pack': path.join(BUILD, 'app.pack'), 'version.txt': path.join(BUILD, 'version.txt') },
};
fs.writeFileSync(path.join(BUILD, 'sea-config.json'), JSON.stringify(seaConfig, null, 2));
execFileSync(process.execPath, ['--experimental-sea-config', path.join(BUILD, 'sea-config.json')], { stdio: 'inherit' });

step('Making DataLayer-QA.exe');
fs.mkdirSync(DIST, { recursive: true });
fs.rmSync(EXE, { force: true });
fs.copyFileSync(process.execPath, EXE);

// Icon (web/favicon.png → .ico holding a 256 px PNG) and the name Windows shows (task bar, firewall prompt).
const sharp = require('sharp');
const png = await sharp(path.join(root, 'web', 'favicon.png')).resize(256, 256, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toBuffer();
const ico = Buffer.alloc(22);
ico.writeUInt16LE(0, 0); ico.writeUInt16LE(1, 2); ico.writeUInt16LE(1, 4); // ICO, one image
ico.writeUInt8(0, 6); ico.writeUInt8(0, 7); // 0 = 256 px
ico.writeUInt16LE(1, 10); ico.writeUInt16LE(32, 12); ico.writeUInt32LE(png.length, 14); ico.writeUInt32LE(22, 18);
fs.writeFileSync(path.join(BUILD, 'icon.ico'), Buffer.concat([ico, png]));
const { rcedit } = await import('rcedit');
const fileVersion = `${pkg.version.replace(/[^\d.]/g, '')}.0`.split('.').slice(0, 4).join('.');
await rcedit(EXE, {
  icon: path.join(BUILD, 'icon.ico'),
  'file-version': fileVersion,
  'product-version': fileVersion,
  'version-string': {
    ProductName: 'DataLayer QA', FileDescription: 'DataLayer QA', InternalName: 'DataLayer-QA', OriginalFilename: 'DataLayer-QA.exe',
    CompanyName: 'DataLayer QA', LegalCopyright: '',
  },
});

const { inject } = await import('postject');
await inject(EXE, 'NODE_SEA_BLOB', fs.readFileSync(seaConfig.output), { sentinelFuse: 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2' });

const size = fs.statSync(EXE).size;
console.log(`\nDone: ${path.relative(root, EXE)} (${(size / 1048576).toFixed(0)} MB, build ${buildId})`);
console.log('Testers need Google Chrome (Website) and adb (Android); nothing else. The exe is not signed: Windows SmartScreen asks once (More info → Run anyway).');
