'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { Writable, PassThrough } = require('node:stream');
const { FrameDeframer, DatagramSender, StreamLimiter, StreamGate, UdpEndpointMap } = require('../lib/dgram');

function frame(str) {
  const b = Buffer.from(str);
  const h = Buffer.alloc(2);
  h.writeUInt16BE(b.length, 0);
  return Buffer.concat([h, b]);
}

test('deframer parses several frames in one chunk', () => {
  const got = [];
  const d = new FrameDeframer((b) => got.push(b.toString()));
  d.push(Buffer.concat([frame('one'), frame('two'), frame('')]));
  assert.deepStrictEqual(got, ['one', 'two', '']);
  assert.strictEqual(d.invalid, 0);
});

test('deframer reassembles a frame split across chunks', () => {
  const got = [];
  const d = new FrameDeframer((b) => got.push(b.toString()));
  const f = frame('split-me');
  d.push(f.subarray(0, 3));
  d.push(f.subarray(3, 7));
  d.push(f.subarray(7));
  assert.deepStrictEqual(got, ['split-me']);
});

test('deframer rejects an oversized length without desync', () => {
  const got = [];
  const d = new FrameDeframer((b) => got.push(b), { maxDatagram: 8 });
  const h = Buffer.alloc(2);
  h.writeUInt16BE(9, 0);
  d.push(Buffer.concat([h, Buffer.alloc(9, 1)]));
  assert.strictEqual(d.invalid, 1);
  assert.strictEqual(got.length, 0);
});

test('sender batched datagrams arrive in order as one write', async () => {
  const writes = [];
  const s = new Writable({
    highWaterMark: 1 << 20,
    write(c, e, cb) { writes.push(Buffer.from(c)); cb(); },
  });
  const sender = new DatagramSender(s);
  sender.send(Buffer.from('a'));
  sender.send(Buffer.from('bb'));
  sender.send(Buffer.from('ccc'));
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(writes.length, 1);
  const got = [];
  new FrameDeframer((b) => got.push(b.toString())).push(writes[0]);
  assert.deepStrictEqual(got, ['a', 'bb', 'ccc']);
  assert.strictEqual(sender.stats().sent, 3);
  assert.strictEqual(sender.stats().batches, 1);
  sender.close();
});

test('sender drops the oldest datagrams beyond the packet cap while blocked', async () => {
  const blocked = new Writable({ highWaterMark: 1, write(c, e, cb) { /* hold */ } });
  const drops = [];
  const sender = new DatagramSender(blocked, {
    maxPackets: 10,
    maxBytes: 1 << 20,
    onDrop: (n) => drops.push(n),
  });
  for (let i = 0; i < 100; i++) sender.send(Buffer.from(String(i)));
  await new Promise((r) => setImmediate(r));
  const st = sender.stats();
  assert.ok(st.queued <= 10, 'queued ' + st.queued);
  assert.ok(st.dropped >= 89, 'dropped ' + st.dropped);
  assert.ok(drops.reduce((a, b) => a + b, 0) >= 89);
  sender.close();
});

test('sender drops the oldest datagrams beyond the byte cap', () => {
  const blocked = new Writable({ highWaterMark: 1, write(c, e, cb) { /* hold */ } });
  const sender = new DatagramSender(blocked, { maxBytes: 10, maxPackets: 100 });
  for (let i = 0; i < 5; i++) sender.send(Buffer.alloc(4, i));
  const st = sender.stats();
  assert.ok(st.queuedBytes <= 10, 'queuedBytes ' + st.queuedBytes);
  assert.ok(st.dropped >= 3, 'dropped ' + st.dropped);
  sender.close();
});

test('sender resumes on drain and writes the rest', async () => {
  let release = null;
  const writes = [];
  const s = new Writable({
    highWaterMark: 1,
    write(c, e, cb) { writes.push(Buffer.from(c)); release = cb; },
  });
  const sender = new DatagramSender(s);
  sender.send(Buffer.from('first'));
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(writes.length, 1);
  sender.send(Buffer.from('second'));
  release();
  await new Promise((r) => setTimeout(r, 30));
  assert.strictEqual(writes.length, 2);
  const got = [];
  new FrameDeframer((b) => got.push(b.toString())).push(writes[1]);
  assert.deepStrictEqual(got, ['second']);
  sender.close();
});

test('limiter enforces per-connection, udp and per-service caps', () => {
  const l = new StreamLimiter({ maxTotal: 5, maxUdp: 3, maxUdpPerService: 2 });
  assert.ok(l.acquire('udp', 'udp:1'));
  assert.ok(l.acquire('udp', 'udp:1'));
  assert.strictEqual(l.acquire('udp', 'udp:1'), false);
  assert.ok(l.acquire('udp', 'udp:2'));
  assert.strictEqual(l.acquire('udp', 'udp:3'), false);
  assert.ok(l.acquire('tcp', 'tcp:1'));
  assert.ok(l.acquire('tcp', 'tcp:2'));
  assert.strictEqual(l.acquire('tcp', 'tcp:3'), false);
  l.release('udp', 'udp:1');
  assert.ok(l.acquire('udp', 'udp:1'));
  assert.strictEqual(l.total, 5);
});

test('endpoint map routes replies to their source key and expires idle entries', async () => {
  const opened = [];
  const replies = [];
  const map = new UdpEndpointMap({
    openStream: () => { const s = new PassThrough(); opened.push(s); return s; },
    onReply: (dg, key) => replies.push([key, dg.toString()]),
    idleMs: 30,
    sweepMs: 5,
  });
  map.localDatagram('10.0.0.1:5000', Buffer.from('a'));
  map.localDatagram('10.0.0.2:5001', Buffer.from('b'));
  opened[1].emit('data', frame('to-2'));
  opened[0].emit('data', frame('to-1'));
  assert.deepStrictEqual(replies, [['10.0.0.2:5001', 'to-2'], ['10.0.0.1:5000', 'to-1']]);
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(opened.every((s) => s.destroyed), 'all idle endpoints destroyed');
  map.close();
});

test('a reply refreshes the endpoint past its original idle deadline', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'] });
  const opened = [];
  const map = new UdpEndpointMap({
    openStream: () => { const s = new PassThrough(); opened.push(s); return s; },
    onReply: () => {},
    idleMs: 60,
    sweepMs: 5,
  });
  map.localDatagram('10.0.0.9:6000', Buffer.from('x'));
  t.mock.timers.tick(40);
  opened[0].emit('data', frame('still-here'));
  t.mock.timers.tick(40);
  assert.strictEqual(opened[0].destroyed, false, 'reply kept the one-way flow alive');
  t.mock.timers.tick(25);
  assert.strictEqual(opened[0].destroyed, true, 'endpoint expired after the refreshed deadline');
  map.close();
});

test('endpoint map evicts the least recently used entry at the cap', () => {
  const opened = [];
  const map = new UdpEndpointMap({
    openStream: () => { const s = new PassThrough(); opened.push(s); return s; },
    onReply: () => {},
    max: 2,
    idleMs: 60000,
  });
  map.localDatagram('a:1', Buffer.from('a'));
  map.localDatagram('b:2', Buffer.from('b'));
  map.localDatagram('c:3', Buffer.from('c'));
  assert.strictEqual(opened[0].destroyed, true, 'oldest endpoint evicted');
  assert.strictEqual(opened.length, 3);
  map.close();
});

test('sender is bounded at the default caps under 10k datagrams', () => {
  const blocked = new Writable({ highWaterMark: 1, write(c, e, cb) { /* hold */ } });
  const sender = new DatagramSender(blocked);
  for (let i = 0; i < 10000; i++) sender.send(Buffer.alloc(100, i & 255));
  const st = sender.stats();
  assert.ok(st.queued <= 256, 'queued ' + st.queued);
  assert.ok(st.queuedBytes <= 262144, 'bytes ' + st.queuedBytes);
  assert.strictEqual(st.queued + st.dropped, 10000);
  sender.close();
});

test('sender rejects a single datagram larger than maxBytes', () => {
  const blocked = new Writable({ highWaterMark: 1, write(c, e, cb) { /* hold */ } });
  const sender = new DatagramSender(blocked, { maxBytes: 10 });
  assert.strictEqual(sender.send(Buffer.alloc(11)), false);
  assert.strictEqual(sender.stats().dropped, 1);
  assert.strictEqual(sender.stats().queued, 0);
  sender.close();
});

test('stream gate caps total streams before any header and ctl separately', () => {
  const g = new StreamGate({ maxStreams: 3, maxCtl: 1 });
  assert.ok(g.admit());
  assert.ok(g.admit());
  assert.ok(g.admit());
  assert.strictEqual(g.admit(), false);
  g.release();
  assert.ok(g.admit());
  assert.ok(g.admitCtl());
  assert.strictEqual(g.admitCtl(), false);
  g.releaseCtl();
  assert.ok(g.admitCtl());
});

test('endpoint map destroys a stream on invalid framing', () => {
  const opened = [];
  const map = new UdpEndpointMap({
    openStream: () => { const s = new PassThrough(); opened.push(s); return s; },
    onReply: () => {},
  });
  map.localDatagram('x:1', Buffer.from('hi'));
  const h = Buffer.alloc(2);
  h.writeUInt16BE(65535, 0);
  opened[0].emit('data', Buffer.concat([h, Buffer.alloc(4)]));
  assert.strictEqual(opened[0].destroyed, true);
  map.close();
});
