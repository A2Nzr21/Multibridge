'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const gui = require('../gui');

function rejected(args) {
  const r = spawnSync(process.execPath, [path.resolve(__dirname, '../multibridge.js'), ...args], {
    encoding: 'utf8',
    timeout: 3000,
    windowsHide: true,
  });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /mode must be .*host.*client/i);
}
for (const mode of ['peer', 'mesh']) {
  test('CLI rejects ' + mode, () => rejected([mode, 'test']));
  test('config rejects ' + mode, (t) => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'mb-test-'));
    t.after(() => fs.rmSync(folder, { recursive: true }));
    const file = path.join(folder, 'config.json');
    fs.writeFileSync(file, JSON.stringify({ mode }));
    rejected(['host', 'test', '--config', file]);
  });
}
test('API refuses retired modes without stopping the current session', async (t) => {
  const { server, reset, setCfg, ingest, state } = gui._test;
  assert.ok(server, 'control server is available for loopback tests');
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    reset();
    server.close();
  });
  const url = 'http://127.0.0.1:' + server.address().port + '/api/';
  setCfg({ mode: 'client' });
  ingest(Buffer.from('heartbeat ok\n'));
  for (const mode of ['peer', 'mesh', null, 'unknown']) {
    const res = await fetch(url + 'start', { method: 'POST', body: JSON.stringify({ mode }) });
    assert.equal(res.status, 400);
    assert.equal(state(), 'running');
  }
  for (const method of ['GET', 'POST'])
    assert.equal((await fetch(url + 'peers', { method })).status, 404);
});
