#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { Command } from 'commander';
import { Adb } from './adb.js';
import { Session, stamp } from './session.js';
import { readSpec, groupByEvent, isGlobalGroup } from './specReader.js';
import { evaluate, checkParam } from './validator.js';
import { writeReport } from './reportWriter.js';

const c = {
  green: (s) => `\x1b[32m${s}\x1b[0m`, red: (s) => `\x1b[31m${s}\x1b[0m`,
  yellow: (s) => `\x1b[33m${s}\x1b[0m`, dim: (s) => `\x1b[2m${s}\x1b[0m`, bold: (s) => `\x1b[1m${s}\x1b[0m`,
};

function evalOpts(o) {
  return { notTriggered: o.notTriggered, dateRe: o.dateFormat ? new RegExp(o.dateFormat) : undefined };
}

async function adbFor(o) {
  const adb = new Adb({ adbPath: o.adb, serial: o.serial });
  const dev = await adb.resolveDevice();
  return { adb, dev };
}

async function setup(o) {
  const { adb, dev } = await adbFor(o);
  console.log(`Device: ${dev.serial} ${dev.model}`);
  if (!(await adb.isInstalled(o.package))) throw new Error(`Package "${o.package}" is not installed on ${dev.serial}.`);
  await adb.enableFirebaseDebug(o.package);
  console.log(c.green(`Firebase debug mode enabled for ${o.package} (FA / FA-SVC verbose logging).`));
  if (o.launch) {
    await adb.relaunch(o.package);
    console.log('App restarted.');
  } else {
    console.log(c.dim('Tip: fully close and reopen the app (or pass --launch) so debug mode takes effect.'));
  }
  return { adb, dev };
}

function printEventCheck(occ, groups, session, opts) {
  const g = groups.get(occ.name);
  const screen = occ.trail?.at(-1);
  const head = `${c.dim(occ.time)} ${c.bold(occ.name)}${screen ? c.dim(`  @ ${screen}`) : ''}`;
  if (!g) {
    if (occ.origin === 'auto') return;
    console.log(`${head} ${c.yellow('(not in spec)')}`);
    return;
  }
  console.log(head);
  const ctx = { session, dateRe: opts.dateRe };
  const rows = [...g.paramRows];
  for (const gg of groups.values()) if (isGlobalGroup(gg.event)) rows.push(...gg.paramRows);
  for (const row of rows) {
    const r = checkParam(occ, row, ctx);
    const global = isGlobalGroup(row.event);
    if (global && r.ok) continue; // keep the console quiet for passing global params
    const name = `${row.level === 'item' ? 'items[].' : ''}${row.param}${global ? c.dim(' (global)') : ''}`;
    if (global && session.userProps[row.param] !== undefined) continue;
    console.log(`   ${r.ok ? c.green('✔') : c.red('✘')} ${name}${r.ok ? '' : c.red(`  ${r.reason}`)}`);
  }
  if (occ.parseError) console.log(c.yellow(`   ! log line could not be fully parsed (${occ.parseError})`));
}

function printStatus(groups, session) {
  const seen = new Set(session.events.map((e) => e.name));
  const specEvents = [...groups.keys()]; // global_variables is an event of its own too
  // "User Properties" is not an event: it counts as seen once any event carried user properties.
  for (const e of specEvents) if (session.occurrencesFor(e).length) seen.add(e);
  const done = specEvents.filter((e) => seen.has(e));
  console.log(c.bold(`\nSpec events seen: ${done.length}/${specEvents.length}`));
  for (const e of specEvents) console.log(`  ${seen.has(e) ? c.green('✔') : c.dim('·')} ${e}`);
  console.log('');
}

async function finish({ spec, session, opts, out, runInfo, sessionDir }) {
  session.endedAt = new Date().toISOString();
  if (sessionDir) session.save(path.join(sessionDir, 'session.json'));
  const evaluation = evaluate(spec.rows, session, { ...evalOpts(opts), triggers: spec.triggers });
  await writeReport({ spec, evaluation, session, runInfo, out, keepImages: opts.keepImages });
  const s = evaluation.summary;
  console.log(`\n${c.green(`Passed: ${s.Passed ?? 0}`)}  ${c.red(`Failed: ${s.Failed ?? 0}`)}  Unexpected: ${evaluation.unexpected.length}`);
  console.log(`Report written: ${path.resolve(out)}`);
}

async function run(o) {
  const spec = await readSpec(o.spec, { sheet: o.sheet });
  const groups = groupByEvent(spec.rows);
  console.log(`Spec: ${spec.worksheet.name} — ${groups.size} events, ${spec.rows.filter((r) => r.param).length} parameter rows`);

  const { adb, dev } = await setup(o);
  const sessionDir = path.resolve(o.sessionDir ?? path.join(process.env.DLQA_SESSIONS || 'sessions', stamp()));
  fs.mkdirSync(sessionDir, { recursive: true });
  const out = o.out ?? path.join(sessionDir, 'results.xlsx');
  const logFile = fs.createWriteStream(path.join(sessionDir, 'logcat.txt'));

  const runInfo = {
    Package: o.package,
    'App version': await adb.appVersion(o.package).catch(() => ''),
    Device: `${dev.serial} ${dev.model}`,
    Android: await adb.getprop('ro.build.version.release').catch(() => ''),
    Spec: path.resolve(o.spec),
    'Session folder': sessionDir,
  };

  await adb.clearLog();
  const session = new Session({ pkg: o.package });
  const opts = evalOpts(o);
  const proc = adb.logcat();
  const lines = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
  lines.on('line', (line) => {
    logFile.write(`${line}\n`);
    const occ = session.feedLine(line);
    if (occ) {
      printEventCheck(occ, groups, session, opts);
      session.save(path.join(sessionDir, 'session.json'));
    }
  });
  proc.stderr.on('data', (d) => process.stderr.write(c.red(String(d))));

  console.log(c.bold('\nCapturing. Use the app now.'));
  console.log(c.dim('Type a note describing your action (e.g. "tap Add to Cart on Haval H6") and press Enter — it is attached to the next events as repro steps.'));
  console.log(c.dim('Commands: status | done (write report and exit) | help\n'));

  let finished = false;
  const done = async () => {
    if (finished) return;
    finished = true;
    proc.kill();
    logFile.end();
    await finish({ spec, session, opts: o, out, runInfo, sessionDir });
    process.exit(0);
  };
  proc.on('exit', (code) => { if (!finished) { console.log(c.red(`\nlogcat exited (${code}). Device disconnected?`)); done(); } });

  const input = readline.createInterface({ input: process.stdin, output: process.stdout });
  input.on('SIGINT', done);
  process.on('SIGINT', done);
  input.on('line', (raw) => {
    const t = raw.trim();
    if (!t) return;
    if (/^(done|exit|quit|q)$/i.test(t)) return done();
    if (/^status$/i.test(t)) return printStatus(groups, session);
    if (/^help$/i.test(t)) return console.log('Any text = action label for repro steps. Commands: status, done.');
    session.setLabel(t);
    console.log(c.dim(`  label: ${t}`));
  });
}

async function report(o) {
  if (!o.session && !o.log) throw new Error('Pass --session <session.json> or --log <logcat.txt>.');
  const spec = await readSpec(o.spec, { sheet: o.sheet });
  const session = o.session ? Session.load(o.session) : Session.fromLogFile(o.log, { pkg: o.package });
  const out = o.out ?? path.join(path.dirname(path.resolve(o.session ?? o.log)), 'results.xlsx');
  await finish({ spec, session, opts: o, out, runInfo: { Package: session.pkg ?? o.package ?? '', Source: path.resolve(o.session ?? o.log), Spec: path.resolve(o.spec) } });
}

const program = new Command().name('qa').description('DataLayer QA: check Android, iPhone and website analytics events against the Data Layer Framework sheet');
const common = (cmd) => cmd.option('-s, --serial <serial>', 'adb device serial (when several are connected)').option('--adb <path>', 'path to adb');
const reportOpts = (cmd) => cmd
  .option('--sheet <name>', 'worksheet name (default: first sheet with an Event Name header)')
  .option('-o, --out <file>', 'output .xlsx')
  .option('--not-triggered <mode>', 'events never fired: failed | blank', 'failed')
  .option('--date-format <regex>', 'regex for "date" params (default ISO YYYY-MM-DD[THH:mm:ss] or YYYYMMDD)')
  .option('--keep-images', 'keep all pictures already in the Screenshot column, even on rewritten events');

common(program.command('devices').description('list adb devices')).action(async (o) => {
  const list = await new Adb({ adbPath: o.adb }).devices();
  if (!list.length) console.log('No devices. For Wi-Fi: adb pair <ip>:<port> <code> then adb connect <ip>:<port>');
  for (const d of list) console.log(`${d.serial}\t${d.state}\t${d.model}`);
});

common(program.command('setup').description('enable Firebase debug mode + verbose FA logging for the app'))
  .requiredOption('-p, --package <pkg>', 'Android package name')
  .option('--launch', 'force-stop and relaunch the app')
  .action(setup);

reportOpts(common(program.command('run').description('capture events live while you use the app, then write the report')))
  .requiredOption('-p, --package <pkg>', 'Android package name')
  .requiredOption('--spec <xlsx>', 'QA spec spreadsheet (.xlsx)')
  .option('--launch', 'force-stop and relaunch the app before capturing')
  .option('--session-dir <dir>', 'where to store logcat.txt / session.json / results.xlsx')
  .action(run);

reportOpts(program.command('report').description('re-validate a saved session or a raw logcat file (no device needed)'))
  .requiredOption('--spec <xlsx>', 'QA spec spreadsheet (.xlsx)')
  .option('--session <json>', 'session.json from a previous run')
  .option('--log <txt>', 'raw logcat text (adb logcat -v time -s FA FA-SVC)')
  .option('-p, --package <pkg>', 'package name (informational)')
  .action(report);

program.command('ui').description('open the tester screen in its own window')
  .option('--port <port>', 'port for the local page', '4321')
  .option('--adb <path>', 'path to adb')
  .option('--resume <dir>', 'continue a previous session folder (sessions/<timestamp>)')
  .option('--no-open', 'do not open the screen automatically')
  .option('--no-app', 'open the screen as a normal browser tab instead of its own window (the tool then keeps running until stopped here)')
  .option('--proxy-port <port>', 'port of the iPhone Wi-Fi proxy', '8888')
  .option('--chrome <path>', 'Website: path to chrome.exe (default: the installed Google Chrome)')
  .action(async (o) => {
    const { createQaServer } = await import('./server.js');
    const { openAppWindow, whenAllWindowsClosed } = await import('./appWindow.js');
    const qa = createQaServer({ adbPath: o.adb, resumeDir: o.resume, proxyPort: Number(o.proxyPort), chromePath: o.chrome });
    await qa.init();
    const url = `http://localhost:${o.port}`;
    // The screen opens in its own window (Chrome / Edge app mode); without either, as a browser tab.
    const openScreen = () => (o.open ? openAppWindow(url, { app: o.app, chromePath: o.chrome }) : null);
    qa.server.listen(Number(o.port), '127.0.0.1', () => {
      console.log(c.green(`DataLayer QA is running at ${url}`));
      console.log(`Sessions are saved in ${path.resolve(process.env.DLQA_SESSIONS || 'sessions')}`);
      const how = openScreen();
      if (how === 'app') {
        // Closing the tool's window stops the tool (the session is saved first): nothing else to close.
        whenAllWindowsClosed(qa.clientCount, () => { console.log('The DataLayer QA window was closed.'); stop(); });
        console.log(c.dim('The tool opened in its own window. Closing that window stops the tool; so does closing this one (or Ctrl+C).'));
      } else console.log(c.dim('Keep this window open while testing. Close it (or press Ctrl+C) to stop.'));
    });
    qa.server.on('error', async (e) => {
      if (e.code === 'EADDRINUSE') {
        // Started twice (e.g. double-clicked again): show the one that is running instead of failing.
        const running = await fetch(url).then((r) => r.text()).then((t) => t.includes('name="datalayer-qa"')).catch(() => false);
        if (running) {
          console.log(c.green(`DataLayer QA is already running at ${url}: opening its window.`));
          openScreen();
          setTimeout(() => process.exit(0), 1500);
          return;
        }
        console.error(c.red(`Port ${o.port} is used by another program. Close it, or start with --port 4322.`));
      } else console.error(c.red(e.message));
      setTimeout(() => process.exit(1), 4000); // long enough to read before the window closes
    });
    let stopping = false;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      // Website: let Chrome close (and save its profile) for up to 3 seconds before exiting.
      const closing = Promise.resolve(qa.shutdown()).catch(() => {});
      console.log(qa.state.dir ? `\nSession saved in ${qa.state.dir} (open it again from Sessions).` : '');
      Promise.race([closing, new Promise((r) => setTimeout(r, 3000))]).finally(() => process.exit(0));
    };
    process.on('SIGINT', stop);
    process.on('SIGHUP', stop); // Windows: the console window was closed
    process.on('SIGBREAK', stop);
  });

program.command('decode').description('show what a saved iPhone upload (sessions/<ts>/uploads/<file>.bin) contains')
  .argument('<file>', 'upload file (.bin)')
  .option('--raw', 'print every protobuf field by number instead (to check the decoder)')
  .action(async (file, o) => {
    const zlib = await import('node:zlib');
    let buf = fs.readFileSync(file);
    if (buf[0] === 0x1f && buf[1] === 0x8b) buf = zlib.gunzipSync(buf);
    const { decodeUpload, readFields } = await import('./measurementProto.js');
    if (o.raw) {
      const dump = (b, depth) => {
        let f;
        try { f = readFields(b); } catch { return null; }
        if (depth > 6) return '…';
        const out = {};
        for (const [no, list] of f) {
          out[no] = list.map(({ wt, v }) => {
            if (wt !== 2) return typeof v === 'bigint' ? v.toString() : v;
            const text = v.toString('utf8');
            const nested = v.length && !/^[\x20-\x7e]*$/.test(text) ? dump(v, depth + 1) : null;
            return nested ?? text;
          });
        }
        return out;
      };
      console.log(JSON.stringify(dump(buf, 0), null, 2));
      return;
    }
    console.log(JSON.stringify(decodeUpload(buf), null, 2));
  });

common(program.command('teardown').description('disable Firebase debug mode')).action(async (o) => {
  const { adb } = await adbFor(o);
  await adb.disableFirebaseDebug();
  console.log('Firebase debug mode disabled.');
});

// Started with no command (double-clicking the Windows app): open the tester screen.
if (process.argv.length <= 2) process.argv.push('ui');
program.parseAsync().catch((e) => { console.error(c.red(e.message)); process.exit(1); });
