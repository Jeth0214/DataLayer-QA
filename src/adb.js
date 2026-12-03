import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';

const pexec = promisify(execFile);

/** adb joins shell arguments into one command line on the phone: only a real package name may go into one. */
function assertPackage(pkg) {
  if (!/^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/.test(String(pkg ?? ''))) throw new Error(`"${pkg}" is not a package name (for example com.company.app).`);
}

export class Adb {
  constructor({ adbPath = process.env.ADB || 'adb', serial = null } = {}) {
    this.adbPath = adbPath;
    this.serial = serial;
  }

  #args(a) { return this.serial ? ['-s', this.serial, ...a] : a; }

  async exec(args) {
    try {
      const { stdout } = await pexec(this.adbPath, this.#args(args), { maxBuffer: 64 * 1024 * 1024, windowsHide: true, timeout: 20000 });
      return stdout;
    } catch (e) {
      if (e.code === 'ENOENT') throw new Error(`adb not found ("${this.adbPath}"). Add platform-tools to PATH or pass --adb <path>.`);
      throw new Error(`adb ${args.join(' ')} failed: ${(e.stderr || e.message).trim()}`);
    }
  }

  shell(...cmd) { return this.exec(['shell', ...cmd]); }

  async devices() {
    const { stdout } = await pexec(this.adbPath, ['devices', '-l'], { windowsHide: true }).catch((e) => {
      if (e.code === 'ENOENT') throw new Error(`adb not found ("${this.adbPath}"). Add platform-tools to PATH or pass --adb <path>.`);
      throw e;
    });
    return stdout.split(/\r?\n/).slice(1).filter((l) => l.trim()).map((l) => {
      const [serial, state, ...rest] = l.trim().split(/\s+/);
      const model = rest.find((x) => x.startsWith('model:'))?.slice(6) ?? '';
      return { serial, state, model };
    });
  }

  /** Picks the target device; throws with guidance if none/ambiguous. */
  async resolveDevice() {
    const list = await this.devices();
    const ready = list.filter((d) => d.state === 'device');
    if (this.serial) {
      const d = list.find((x) => x.serial === this.serial);
      if (!d) throw new Error(`Device "${this.serial}" not found. Connected: ${list.map((x) => x.serial).join(', ') || 'none'}`);
      if (d.state !== 'device') throw new Error(`Device "${this.serial}" is "${d.state}" (authorize USB debugging on the phone).`);
      return d;
    }
    if (!ready.length) {
      const hint = list.length ? ` Found but not ready: ${list.map((d) => `${d.serial} (${d.state})`).join(', ')}.` : '';
      throw new Error(`No device connected.${hint}\n  USB: enable USB debugging and accept the prompt.\n  Wi-Fi: adb pair <ip>:<pair-port> <code>  then  adb connect <ip>:<port>\n  Emulator: start it from Android Studio.`);
    }
    if (ready.length > 1) throw new Error(`Multiple devices connected; pass --serial. Devices:\n${ready.map((d) => `  ${d.serial}  ${d.model}`).join('\n')}`);
    this.serial = ready[0].serial;
    return ready[0];
  }

  /** Runs an adb command that is not tied to one device (connect, pair). */
  async global(args) {
    try {
      const { stdout, stderr } = await pexec(this.adbPath, args, { windowsHide: true, timeout: 20000 });
      return `${stdout}${stderr}`.trim();
    } catch (e) {
      if (e.code === 'ENOENT') throw new Error(`adb not found ("${this.adbPath}"). Add platform-tools to PATH or pass --adb <path>.`);
      throw new Error(`adb ${args[0]} failed: ${(e.stderr || e.stdout || e.message).trim()}`);
    }
  }

  async connect(host) {
    const out = await this.global(['connect', host]);
    if (/cannot|failed|unable/i.test(out)) throw new Error(out);
    return out;
  }

  async pair(host, code) {
    const out = await this.global(['pair', host, code]);
    if (!/success/i.test(out)) throw new Error(out || 'Pairing failed');
    return out;
  }

  setprop(key, value) { return this.shell('setprop', key, value); }
  async getprop(key) { return (await this.shell('getprop', key)).trim(); }

  /** "1.0.41 (35.0.2)": adb's own version, to show adb was found. */
  async version() {
    const out = await this.global(['version']);
    const ver = /version\s+([\d.]+)/i.exec(out)?.[1];
    const tools = /Version\s+([\d.]+)/.exec(out.split(/\r?\n/)[1] ?? '')?.[1];
    return ver ? `${ver}${tools ? ` · platform-tools ${tools}` : ''}` : out.split(/\r?\n/)[0];
  }

  /** Apps the tester installed (not the system ones), sorted: suggestions for the package field. */
  async packages() {
    const out = await this.shell('pm', 'list', 'packages', '-3');
    return out.split(/\r?\n/).map((l) => l.trim().replace(/^package:/, '')).filter(Boolean).sort();
  }

  async isInstalled(pkg) {
    assertPackage(pkg);
    const out = await this.shell('pm', 'list', 'packages', pkg);
    return out.split(/\r?\n/).some((l) => l.trim() === `package:${pkg}`);
  }

  async appVersion(pkg) {
    assertPackage(pkg);
    const out = await this.shell('dumpsys', 'package', pkg);
    const name = /versionName=(\S+)/.exec(out)?.[1] ?? '';
    const code = /versionCode=(\d+)/.exec(out)?.[1] ?? '';
    return code ? `${name} (${code})` : name;
  }

  async enableFirebaseDebug(pkg) {
    assertPackage(pkg);
    await this.setprop('debug.firebase.analytics.app', pkg);
    await this.setprop('log.tag.FA', 'VERBOSE');
    await this.setprop('log.tag.FA-SVC', 'VERBOSE');
  }

  async disableFirebaseDebug() {
    await this.setprop('debug.firebase.analytics.app', '.none.');
    await this.setprop('log.tag.FA', 'INFO');
    await this.setprop('log.tag.FA-SVC', 'INFO');
  }

  /**
   * Process ids of a running app ([] when it isn't running). Throws when the phone has no `pidof` (very old Android),
   * so the caller can stop filtering by process instead of dropping every line.
   */
  async pidof(pkg) {
    assertPackage(pkg);
    const out = await this.shell('pidof', pkg, '||', 'true');
    if (/not found|inaccessible|unknown command/i.test(out)) throw new Error('pidof is not available on this phone');
    return out.split(/\s+/).filter((x) => /^\d+$/.test(x)).map(Number);
  }

  /** Force-stops and relaunches the app so debug mode takes effect. */
  async relaunch(pkg) {
    assertPackage(pkg);
    await this.shell('am', 'force-stop', pkg);
    await this.shell('monkey', '-p', pkg, '-c', 'android.intent.category.LAUNCHER', '1');
  }

  /** Current phone screen as a PNG buffer. */
  async screencap() {
    try {
      const { stdout } = await pexec(this.adbPath, this.#args(['exec-out', 'screencap', '-p']), { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024, windowsHide: true, timeout: 15000 });
      if (stdout.length < 8 || stdout.readUInt32BE(0) !== 0x89504e47) throw new Error('the phone did not return a PNG image');
      return stdout;
    } catch (e) {
      throw new Error(`Screenshot failed: ${(e.stderr?.toString() || e.message).trim()}`);
    }
  }

  clearLog() { return this.exec(['logcat', '-c']); }

  /** Streams Firebase Analytics logcat lines. */
  logcat() {
    return spawn(this.adbPath, this.#args(['logcat', '-v', 'time', '-s', 'FA:V', 'FA-SVC:V']), { windowsHide: true });
  }
}
