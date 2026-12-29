'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { spawnSync } = require('node:child_process');
const net = require('node:net');
const dgram = require('node:dgram');

for (const proto of ['tcp', 'udp']) {
  test(`an occupied ${proto} port prevents client startup`, async (t) => {
    const host = '127.0.0.1';
    const owner = proto === 'tcp' ? net.createServer() : dgram.createSocket('udp4');
    t.after(() => owner.close());
    if (proto === 'tcp') owner.listen(0, host);
    else owner.bind(0, host);
    await once(owner, 'listening');
    const service = `${proto}:${owner.address().port}`;
    const bootstrap = dgram.createSocket('udp4');
    t.after(() => bootstrap.close());
    bootstrap.bind(0, host);
    await once(bootstrap, 'listening');
    const result = spawnSync(process.execPath, [require.resolve('../multibridge'), 'client', 'bind-test',
      '--ports', service, '--bind', host, '--bootstrap', `${host}:${bootstrap.address().port}`],
      { timeout: 5000, windowsHide: true, encoding: 'utf8' });
    const output = result.stdout + result.stderr;
    assert.doesNotMatch(output, /multibridge running/);
    assert.equal(result.status, 1, output);
    assert.ok(output.includes(service), output);
    assert.match(output, /EADDRINUSE|EACCES/);
  });
}
