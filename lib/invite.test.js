'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { encodeInvite, parseInvite } = require('../lib/invite');

test('round-trips every field', () => {
  const code = encodeInvite({ bridgeId: 'abc123', secret: 's3cr3t', game: 'gmod', ports: 'udp:27015,tcp:27015', name: 'HOST-PC' });
  assert.match(code, /^MB1:[A-Za-z0-9_-]+$/);
  assert.deepStrictEqual(parseInvite(code), {
    kind: 'invite', bridgeId: 'abc123', secret: 's3cr3t', game: 'gmod',
    ports: 'udp:27015,tcp:27015', name: 'HOST-PC',
  });
});

test('finds the code inside a pasted message', () => {
  const code = encodeInvite({ bridgeId: 'abc', game: 'preset' });
  const parsed = parseInvite('Join my game!\n' + code + '\nsee you there.');
  assert.strictEqual(parsed.kind, 'invite');
  assert.strictEqual(parsed.bridgeId, 'abc');
  assert.strictEqual(parsed.game, 'preset');
});

test('keeps a spaced and non-ASCII name intact', () => {
  const parsed = parseInvite(encodeInvite({ bridgeId: 'x', name: 'PC آرش و دوست' }));
  assert.strictEqual(parsed.name, 'PC آرش و دوست');
});

test('unknown game is passed through untouched', () => {
  const parsed = parseInvite(encodeInvite({ bridgeId: 'x', game: 'futuregame', ports: 'udp:9999' }));
  assert.strictEqual(parsed.game, 'futuregame');
  assert.strictEqual(parsed.ports, 'udp:9999');
});

test('encode refuses an empty bridge id', () => {
  assert.strictEqual(encodeInvite({ bridgeId: '   ' }), null);
});

test('a damaged code is an error, not a crash', () => {
  assert.strictEqual(parseInvite('MB1:not_base64!!').kind, 'error');
  assert.strictEqual(parseInvite('MB1:AbC').kind, 'error');
});

test('an unsupported version is rejected', () => {
  const raw = Buffer.from(JSON.stringify({ v: 2, i: 'abc' })).toString('base64url');
  assert.deepStrictEqual(parseInvite('MB1:' + raw), { kind: 'error', error: 'bad_version' });
});

test('parses the old labeled text', () => {
  assert.deepStrictEqual(parseInvite('Bridge ID: abc\nSecret: s3'), {
    kind: 'legacy', bridgeId: 'abc', secret: 's3',
  });
});

test('parses the old two-line text', () => {
  assert.deepStrictEqual(parseInvite('abc\r\ns3'), { kind: 'legacy', bridgeId: 'abc', secret: 's3' });
});

test('empty and oversized input', () => {
  assert.deepStrictEqual(parseInvite('   '), { kind: 'error', error: 'empty' });
  const raw = Buffer.from(JSON.stringify({ v: 1, i: 'x'.repeat(300) })).toString('base64url');
  assert.deepStrictEqual(parseInvite('MB1:' + raw), { kind: 'error', error: 'too_long' });
});
