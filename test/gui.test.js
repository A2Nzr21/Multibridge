'use strict';
const test = require('node:test');
const assert = require('node:assert');
const gui = require('../gui');

test('client heartbeat ok line sets running', () => {
  const t = gui._test;
  t.reset(); t.setCfg({ mode: 'client' });
  t.ingest(Buffer.from('[12:00:00] OK    heartbeat ok (rtt 7ms)\n'));
  assert.strictEqual(t.state(), 'running');
});

test('host joins a client only on CLIENT ping', () => {
  const t = gui._test;
  t.reset(); t.setCfg({ mode: 'host' });
  t.ingest(Buffer.from('[12:00:00] OK    multibridge running - press Ctrl+C to stop\n'));
  assert.strictEqual(t.state(), 'waiting');
  t.ingest(Buffer.from('CLIENT up a1b2\n'));
  assert.strictEqual(t.state(), 'waiting');
  t.ingest(Buffer.from('CLIENT ping a1b2 12 GUEST-PC\n'));
  assert.strictEqual(t.state(), 'running');
  t.ingest(Buffer.from('CLIENT down a1b2\n'));
  assert.strictEqual(t.state(), 'waiting');
});

test('a pending transport cannot keep the host connected after the last confirmed friend leaves', () => {
  const t = gui._test;
  t.reset(); t.setCfg({ mode: 'host' });
  t.ingest(Buffer.from('CLIENT up aa\nCLIENT ping aa 0 Alice\nCLIENT up bb\nCLIENT up cc\nCLIENT ping cc 3 Carol\n'));
  t.ingest(Buffer.from('CLIENT down cc\n'));
  assert.strictEqual(t.state(), 'running');
  t.ingest(Buffer.from('CLIENT down aa\n'));
  assert.strictEqual(t.state(), 'waiting');
  t.ingest(Buffer.from('CLIENT ping bb 8 Bob\n'));
  assert.strictEqual(t.state(), 'running');
  t.reset();
});

test('heartbeat unavailable does not claim running immediately', () => {
  const t = gui._test;
  t.reset(); t.setCfg({ mode: 'client' });
  t.ingest(Buffer.from('[12:00:00] INFO  heartbeat unavailable - link continues\n'));
  assert.strictEqual(t.state(), 'stopped');
  t.reset();
});

test('client host-closed line returns to starting', () => {
  const t = gui._test;
  t.reset(); t.setCfg({ mode: 'client' });
  t.ingest(Buffer.from('[12:00:00] OK    heartbeat ok (rtt 5ms)\n'));
  t.ingest(Buffer.from('[12:00:00] WARN  host connection closed (will reconnect automatically)\n'));
  assert.strictEqual(t.state(), 'starting');
});

test('a status line coalesced with a log line still delivers the log line', () => {
  const t = gui._test;
  t.reset(); t.setCfg({ mode: 'client' });
  t.ingest(Buffer.from('\r[12:00:01] conns:1 tcp:0 udp:0 up:0B down:0B drops:0 rtt:-    [12:00:03] OK    heartbeat ok (rtt 5ms)\n'));
  assert.strictEqual(t.state(), 'running');
});

test('a CLIENT line split across chunks is reassembled', () => {
  const t = gui._test;
  t.reset(); t.setCfg({ mode: 'host' });
  t.ingest(Buffer.from('[12:00:00] OK    multibridge running\n'));
  t.ingest(Buffer.from('CLIENT pi'));
  assert.strictEqual(t.state(), 'waiting');
  t.ingest(Buffer.from('ng a1b2 9 GUEST-PC\n'));
  assert.strictEqual(t.state(), 'running');
});

test('a rejected invite never stays connected', () => {
  const t = gui._test;
  t.reset(); t.setCfg({ mode: 'client' });
  t.ingest(Buffer.from('[12:00:00] OK    heartbeat ok (rtt 5ms)\n'));
  assert.strictEqual(t.state(), 'running');
  t.ingest(Buffer.from('[12:00:01] WARN  the host rejected this invite (secret does not match)\n'));
  assert.strictEqual(t.state(), 'starting');
});
