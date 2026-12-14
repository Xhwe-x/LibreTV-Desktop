'use strict';
const { spawn } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const assert = require('node:assert/strict');
const path = require('node:path');

const root = path.resolve(process.argv[2]);
const pass = randomBytes(32).toString('hex');
const port = 48627;
const base = `http://127.0.0.1:${port}`;
const child = spawn(process.execPath, [path.join(root, 'desktop-bootstrap.cjs')], {
  cwd: root, stdio: ['pipe','pipe','pipe'],
  env: { ...Object.fromEntries(['SYSTEMROOT','WINDIR','TEMP','TMP'].filter(k=>process.env[k]).map(k=>[k,process.env[k]])), HOSTNAME: '127.0.0.1', PORT: String(port), PASSWORD: pass,
    PROXY_SECRET: randomBytes(32).toString('hex'), NODE_ENV: 'production', NEXT_TELEMETRY_DISABLED: '1',
    LIBRETV_DESKTOP: '1', LIBRETV_DESKTOP_VERSION: '0.1.0',
    DEFAULT_SOURCES: '[]', DEFAULT_LIVE_SOURCES: '[]', DEFAULT_SUBSCRIPTIONS: '[]' },
});
const wait = ms => new Promise(r => setTimeout(r, ms));
let output = '', exit = once(child, 'exit');
child.stdout.on('data', b => { output += b; });
child.stderr.on('data', b => { output += b; });
async function run() {
  for (let i = 0; i < 100 && !output.includes('Ready in') && child.exitCode === null; i++) await wait(100);
  assert.ok(output.includes('Ready in'), output);
  const get = (p, opts) => fetch(base + p, { ...opts, signal: AbortSignal.timeout(5000) });
  let state = await get('/api/status').then(r=>r.json());
  assert.equal(state.verified, false);
  assert.equal(state.desktop, true);
  assert.equal(state.desktopVersion, '0.1.0');
  assert.equal(state.defaultSources.length, 0);
  assert.equal(state.defaultLiveSources.length, 0);
  assert.equal(state.defaultSubscriptions.length, 0);
  const login = await get('/api/auth', {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({password:pass})});
  assert.equal(login.status, 200);
  const cookie = login.headers.getSetCookie()[0].split(';')[0];
  assert.match(cookie, /^ltv_session=/);
  state = await get('/api/status',{headers:{cookie}}).then(r=>r.json());
  assert.equal(state.verified, true);
  const index = await get('/',{headers:{cookie}});
  assert.equal(index.status, 200);
  const asset = (await index.text()).match(/href="(\/_next\/static\/[^"]+\.css)"/)[1];
  assert.equal((await get(asset)).status, 200);
  child.stdin.end();
  const timeout = setTimeout(() => child.kill(), 4000);
  const [code] = await exit;
  clearTimeout(timeout);
  assert.equal(code, 0);
  console.log('PASS: startup, auth, empty sources, page, static assets, stdin-driven shutdown');
}
run().catch(e => { console.error(e); child.kill(); process.exitCode = 1; });
