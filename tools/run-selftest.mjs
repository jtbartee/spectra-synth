// Drives public/selftest.html in headless Chrome and prints its report.
//
// Chrome's --virtual-time-budget is not usable here: it fast-forwards timers, so
// the selftest's "wait for boot" loop expires in a few milliseconds of wall clock
// while the AudioWorklet module is still loading, and every run fails at boot.
// Driving the page over the DevTools protocol lets it run in real time instead.
//
// Usage: node tools/run-selftest.mjs [url]   (default http://localhost:3000/selftest.html)

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const URL_ = process.argv[2] || 'http://localhost:3000/selftest.html';
const PORT = 9333;
const CHROME = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const profile = mkdtempSync(join(tmpdir(), 'spectra-selftest-'));
const chrome = spawn(CHROME, [
  '--headless=new',
  `--remote-debugging-port=${PORT}`,
  `--user-data-dir=${profile}`,
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-gpu',
  '--mute-audio',
  '--autoplay-policy=no-user-gesture-required',
  'about:blank',
], { stdio: ['ignore', 'ignore', 'pipe'] });

let chromeErr = '';
chrome.stderr.on('data', (d) => { chromeErr += d; });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function cleanup(code) {
  try { chrome.kill('SIGKILL'); } catch { /* already gone */ }
  try { rmSync(profile, { recursive: true, force: true }); } catch { /* best effort */ }
  process.exit(code);
}

async function findTarget() {
  for (let i = 0; i < 60; i++) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/json/list`);
      const list = await res.json();
      const page = list.find((t) => t.type === 'page');
      if (page) return page;
    } catch { /* devtools not up yet */ }
    await sleep(250);
  }
  throw new Error('Chrome DevTools endpoint never came up\n' + chromeErr);
}

const page = await findTarget();
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res, rej) => {
  ws.addEventListener('open', res, { once: true });
  ws.addEventListener('error', () => rej(new Error('devtools socket failed')), { once: true });
});

let nextId = 1;
const pending = new Map();
const consoleLines = [];
ws.addEventListener('message', (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && pending.has(msg.id)) {
    pending.get(msg.id)(msg);
    pending.delete(msg.id);
  } else if (msg.method === 'Runtime.consoleAPICalled') {
    const text = (msg.params.args || []).map((a) => a.value ?? a.description ?? '').join(' ');
    consoleLines.push(`  console.${msg.params.type}: ${text}`);
  } else if (msg.method === 'Runtime.exceptionThrown') {
    consoleLines.push(`  page error: ${msg.params.exceptionDetails.text} ` +
      (msg.params.exceptionDetails.exception?.description || ''));
  }
});

const send = (method, params = {}) => new Promise((res) => {
  const id = nextId++;
  pending.set(id, res);
  ws.send(JSON.stringify({ id, method, params }));
});

const evaluate = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
  return r.result?.result?.value;
};

await send('Runtime.enable');
await send('Page.enable');
await send('Page.navigate', { url: URL_ });

// The page clicks its own overlay to start; give it real time to boot the
// AudioWorklet, then poll until it declares a verdict.
let report = null;
for (let i = 0; i < 120; i++) {
  await sleep(500);
  const title = await evaluate('document.title');
  if (title === 'SELFTEST PASS' || title === 'SELFTEST FAIL') {
    report = await evaluate("document.getElementById('selftest-result').textContent");
    break;
  }
}

if (report === null) {
  const partial = await evaluate("document.getElementById('selftest-result')?.textContent || ''");
  const overlay = await evaluate("document.querySelector('.overlay-msg')?.textContent || '(no overlay)'");
  console.error('selftest did not finish within 60s');
  console.error('overlay says:', overlay);
  console.error('partial report:\n' + partial);
  if (consoleLines.length) console.error(consoleLines.join('\n'));
  cleanup(1);
}

console.log(report);
if (consoleLines.length) console.log('\n--- page console ---\n' + consoleLines.join('\n'));
cleanup(report.includes('SELFTEST PASS') ? 0 : 1);
