'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { attachHeartbeat, serveControl } = require('../lib/heartbeat');

class FakeStream extends EventEmitter {
  constructor() {
    super();
    this.destroyed = false;
    this.peer = null;
  }
  write(chunk) {
    if (this.destroyed) return false;
    if (this.peer && !this.peer.destroyed) this.peer.emit('data', Buffer.from(chunk));
    return true;
  }
  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.emit('close');
  }
}

function pair() {
  const a = new FakeStream();
  const b = new FakeStream();
  a.peer = b;
  b.peer = a;
  serveControl(b);
  return a;
}

test('answered pings keep the link alive and report rtt', async () => {
  let dead = 0;
  let rtt = null;
  const hb = attachHeartbeat({
    openControl: () => pair(),
    intervalMs: 30,
    timeoutMs: 120,
    onDead: () => dead++,
    onRtt: (ms) => (rtt = ms),
  });
  await new Promise((r) => setTimeout(r, 200));
  assert.strictEqual(dead, 0);
  assert.ok(rtt !== null && rtt >= 0, 'rtt recorded: ' + rtt);
  hb.stop();
});

test('silence fires onDead once', async () => {
  let dead = 0;
  const hb = attachHeartbeat({
    openControl: () => new FakeStream(),
    intervalMs: 30,
    timeoutMs: 100,
    onDead: () => dead++,
  });
  await new Promise((r) => setTimeout(r, 260));
  assert.strictEqual(dead, 1);
  hb.stop();
  await new Promise((r) => setTimeout(r, 100));
  assert.strictEqual(dead, 1);
});

test('a control stream closing before any pong disables without killing', async () => {
  let dead = 0;
  const s = new FakeStream();
  const hb = attachHeartbeat({
    openControl: () => s,
    intervalMs: 20,
    timeoutMs: 80,
    onDead: () => dead++,
  });
  s.destroy();
  await new Promise((r) => setTimeout(r, 200));
  assert.strictEqual(dead, 0);
  assert.strictEqual(hb.disabled, true);
  hb.stop();
});

test('a control stream closing after a pong reopens and keeps the deadline', async () => {
  let dead = 0;
  const streams = [];
  const hb = attachHeartbeat({
    openControl: () => {
      const s = pair();
      streams.push(s);
      return s;
    },
    intervalMs: 25,
    timeoutMs: 150,
    onDead: () => dead++,
  });
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(streams.length >= 1);
  streams[0].destroy();
  await new Promise((r) => setTimeout(r, 120));
  assert.ok(streams.length >= 2, 'control stream reopened');
  assert.strictEqual(dead, 0, 'healthy reopened link stays alive');
  hb.stop();
});

test('serveControl drops pongs while the stream is write-blocked', () => {
  const s = new FakeStream();
  s.peer = null;
  let writes = 0;
  s.write = () => { writes++; return false; };
  serveControl(s);
  s.emit('data', Buffer.from('PING 1 123\n'));
  s.emit('data', Buffer.from('PING 2 124\n'));
  assert.strictEqual(writes, 1);
  s.emit('drain');
  s.emit('data', Buffer.from('PING 3 125\n'));
  assert.strictEqual(writes, 2);
});

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('attachHeartbeat answers PING with PONG', () => {
  const a = new FakeStream(); const b = new FakeStream();
  a.peer = b; b.peer = a;
  const hb = attachHeartbeat({ openControl: () => a, intervalMs: 30, timeoutMs: 200 });
  const got = [];
  b.on('data', (d) => got.push(String(d).trim()));
  b.write('PING 9 123 bob\n'); // arrives at the heartbeat's stream (a)
  assert.ok(got.includes('PONG 9 123'));
  hb.stop();
});

test('both ends measure RTT and learn names', async () => {
  const a = new FakeStream(); const b = new FakeStream();
  a.peer = b; b.peer = a;
  let aRtt = null, bRtt = null, aName = null, bName = null;
  const hb = attachHeartbeat({
    openControl: () => a, intervalMs: 30, timeoutMs: 250,
    name: 'alice', onRtt: (m) => (aRtt = m), onPeerName: (n) => (aName = n),
  });
  const ctl = serveControl(b, {
    ping: true, intervalMs: 30, name: 'bob',
    onRtt: (m) => (bRtt = m), onPeerName: (n) => (bName = n),
  });
  await wait(150);
  assert.ok(aRtt !== null, 'client rtt');
  assert.ok(bRtt !== null, 'host rtt');
  assert.strictEqual(aName, 'bob');
  assert.strictEqual(bName, 'alice');
  hb.stop(); ctl.stop();
});

test('names with spaces survive the wire format', async () => {
  const a = new FakeStream(); const b = new FakeStream();
  a.peer = b; b.peer = a;
  let seen = null;
  const hb = attachHeartbeat({ openControl: () => a, intervalMs: 20, timeoutMs: 200,
    name: 'Host PC', onPeerName: (n) => (seen = n) });
  const ctl = serveControl(b, { ping: true, intervalMs: 20, name: 'Living Room PC' });
  await wait(100);
  assert.strictEqual(seen, 'Living Room PC');
  hb.stop(); ctl.stop();
});

test('closing before the first pong reports onDisabled', async () => {
  let disabled = 0;
  const s = new FakeStream();
  const hb = attachHeartbeat({ openControl: () => s, intervalMs: 20, timeoutMs: 80,
    onDisabled: () => disabled++ });
  s.destroy();
  await wait(120);
  assert.strictEqual(disabled, 1);
  assert.strictEqual(hb.disabled, true);
});

test('serveControl stops pinging after stop and close', async () => {
  const a = new FakeStream(); const b = new FakeStream();
  a.peer = b; b.peer = a;
  let pings = 0;
  a.on('data', (d) => { if (String(d).startsWith('PING ')) pings++; });
  const ctl = serveControl(b, { ping: true, intervalMs: 20, name: 'bob' });
  await wait(70);
  const seen = pings;
  assert.ok(seen >= 2);
  ctl.stop();
  await wait(70);
  assert.strictEqual(pings, seen);
});

test('a DENY line reports a rejection, not an old peer', async () => {
  const s = new FakeStream();
  let rejected = 0, disabled = 0;
  const hb = attachHeartbeat({
    openControl: () => s, intervalMs: 20, timeoutMs: 80,
    onRejected: () => rejected++,
    onDisabled: () => disabled++,
  });
  s.emit('data', Buffer.from('DENY auth\n'));
  s.destroy();
  await wait(120);
  assert.strictEqual(rejected, 1);
  assert.strictEqual(disabled, 0);
  assert.strictEqual(hb.disabled, true);
});
