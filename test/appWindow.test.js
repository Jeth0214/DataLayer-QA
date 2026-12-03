// The tester screen in its own window (Chrome / Edge app mode), and the tool stopping when that window closes.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { findAppBrowser, openAppWindow, whenAllWindowsClosed } from '../src/appWindow.js';

const env = { PROGRAMFILES: 'C:\\PF', 'PROGRAMFILES(X86)': 'C:\\PF86', LOCALAPPDATA: 'C:\\L' };
const chrome = path.join('C:\\PF', 'Google', 'Chrome', 'Application', 'chrome.exe');
const edge = path.join('C:\\PF86', 'Microsoft', 'Edge', 'Application', 'msedge.exe');

test('findAppBrowser: Chrome first, else Edge, else none', () => {
  assert.equal(findAppBrowser(null, { env, platform: 'win32', exists: (f) => f === chrome || f === edge }), chrome);
  assert.equal(findAppBrowser(null, { env, platform: 'win32', exists: (f) => f === edge }), edge);
  assert.equal(findAppBrowser(null, { env, platform: 'win32', exists: () => false }), null);
});

test('openAppWindow: an app window when a browser is found, else a normal tab', () => {
  const runs = [];
  const shells = [];
  const run = (exe, args) => { runs.push([exe, args]); return { on() {}, unref() {} }; };
  assert.equal(openAppWindow('http://localhost:4321', { run, shell: (c) => shells.push(c), find: () => chrome }), 'app');
  assert.equal(runs[0][0], chrome);
  assert.ok(runs[0][1].includes('--app=http://localhost:4321'));
  assert.equal(openAppWindow('http://localhost:4321', { run, shell: (c) => shells.push(c), find: () => null }), 'tab');
  assert.equal(openAppWindow('http://localhost:4321', { app: false, run, shell: (c) => shells.push(c), find: () => chrome }), 'tab');
  assert.equal(runs.length, 1);
  assert.equal(shells.length, 2);
});

test('whenAllWindowsClosed: only after the screen connected, then stayed closed', async () => {
  let n = 0;
  let closed = 0;
  const stop = whenAllWindowsClosed(() => n, () => closed++, { every: 5, quietChecks: 3 });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(closed, 0, 'never connected yet: keeps waiting');
  n = 1;
  await new Promise((r) => setTimeout(r, 20));
  n = 0; // a reload: back within the quiet checks
  await new Promise((r) => setTimeout(r, 6));
  n = 1;
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(closed, 0, 'a reload does not stop the tool');
  n = 0;
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(closed, 1);
  stop();
});
