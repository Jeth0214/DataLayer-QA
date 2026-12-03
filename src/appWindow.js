// The tester screen in its own window: Chrome's (or Edge's) app mode shows the page with no address bar or tabs,
// with the DataLayer QA name and icon on the task bar. It runs in the tester's own browser profile, so the
// DataLayer QA extension (Website: "My Chrome (extension)") is there too.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, exec } from 'node:child_process';
import { findChrome } from './webBrowser.js';

/** Chrome, else Microsoft Edge (always on Windows), else null. */
export function findAppBrowser(chromePath, { exists = fs.existsSync, env = process.env, platform = process.platform } = {}) {
  const chrome = findChrome(chromePath, { exists, env, platform });
  if (chrome || platform !== 'win32') return chrome;
  return [env['PROGRAMFILES(X86)'], env.PROGRAMFILES, env.ProgramW6432].filter(Boolean)
    .map((d) => path.join(d, 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
    .find((c) => exists(c)) ?? null;
}

/**
 * Opens url in an app window (Chrome / Edge), or as a normal browser tab when app is false or neither is found.
 * Returns 'app' or 'tab'.
 */
export function openAppWindow(url, { app = true, chromePath, run = spawn, shell = exec, find = findAppBrowser } = {}) {
  const browser = app ? find(chromePath) : null;
  if (browser) {
    const child = run(browser, [`--app=${url}`, '--window-size=1440,900', '--new-window'], { detached: true, stdio: 'ignore' });
    child.on?.('error', () => openAppWindow(url, { app: false, shell })); // could not start it: a normal tab instead
    child.unref?.();
    return 'app';
  }
  const cmd = process.platform === 'win32' ? `start "" "${url}"` : process.platform === 'darwin' ? `open "${url}"` : `xdg-open "${url}"`;
  shell(cmd);
  return 'tab';
}

/**
 * Calls onClosed once every window of the screen has been closed: the page was connected, then nothing has been
 * for `quietChecks` checks in a row (a reload or a short network hiccup reconnects well within that).
 * Returns a function that stops watching.
 */
export function whenAllWindowsClosed(count, onClosed, { every = 2000, quietChecks = 5 } = {}) {
  let seen = false;
  let quiet = 0;
  const t = setInterval(() => {
    if (count() > 0) { seen = true; quiet = 0; return; }
    if (seen && ++quiet >= quietChecks) { clearInterval(t); onClosed(); }
  }, every);
  t.unref?.();
  return () => clearInterval(t);
}
