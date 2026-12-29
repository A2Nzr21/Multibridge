'use strict';
// Invite codes for the friendly Join flow.
//
// An invite is "MB1:" + base64url(JSON). The code carries the Bridge ID and
// optional secret, game key, port list and host PC name, so one paste fills
// everything the client needs. The old "Bridge ID:/Secret:" text still parses.

const CAPS = { bridgeId: 256, secret: 256, game: 64, ports: 1024, name: 64 };

function text(v) {
  return typeof v === 'string' ? v.trim() : '';
}
function capped(v, cap) {
  const s = text(v);
  return s.length > cap ? null : s;
}

function encodeInvite(fields) {
  const f = fields && typeof fields === 'object' ? fields : {};
  const bridgeId = capped(f.bridgeId, CAPS.bridgeId);
  if (!bridgeId) return null;
  const secret = capped(f.secret, CAPS.secret);
  const game = capped(f.game, CAPS.game);
  const ports = capped(f.ports, CAPS.ports);
  const name = capped(f.name, CAPS.name);
  if (secret === null || game === null || ports === null || name === null) return null;
  const payload = { v: 1, i: bridgeId };
  if (secret) payload.s = secret;
  if (game) payload.g = game;
  if (ports) payload.p = ports;
  if (name) payload.n = name;
  return 'MB1:' + Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
}

function decodeInvite(code) {
  let payload;
  try {
    payload = JSON.parse(Buffer.from(code, 'base64url').toString('utf8'));
  } catch {
    return { kind: 'error', error: 'bad_invite' };
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload))
    return { kind: 'error', error: 'bad_invite' };
  if (payload.v !== 1) return { kind: 'error', error: 'bad_version' };
  const bridgeId = capped(payload.i, CAPS.bridgeId);
  if (bridgeId === null) return { kind: 'error', error: 'too_long' };
  if (!bridgeId) return { kind: 'error', error: 'missing_id' };
  const secret = capped(payload.s, CAPS.secret);
  const game = capped(payload.g, CAPS.game);
  const ports = capped(payload.p, CAPS.ports);
  const name = capped(payload.n, CAPS.name);
  if (secret === null || game === null || ports === null || name === null)
    return { kind: 'error', error: 'too_long' };
  return { kind: 'invite', bridgeId, secret, game, ports, name };
}

function legacy(textValue) {
  const lines = textValue.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  let bridgeId = '';
  let secret = '';
  for (const line of lines) {
    const low = line.toLowerCase();
    const at = line.indexOf(':');
    if (low.startsWith('bridge id:') && at >= 0) bridgeId = line.slice(at + 1).trim();
    else if (low.startsWith('secret:') && at >= 0) secret = line.slice(at + 1).trim();
  }
  if (!bridgeId && !secret) {
    if (lines.length >= 2) { bridgeId = lines[0]; secret = lines[1]; }
    else if (lines.length === 1) secret = lines[0];
  }
  if (!bridgeId && !secret) return { kind: 'error', error: 'empty' };
  if (bridgeId.length > CAPS.bridgeId || secret.length > CAPS.secret)
    return { kind: 'error', error: 'too_long' };
  return { kind: 'legacy', bridgeId, secret };
}

function parseInvite(value) {
  const source = value == null ? '' : String(value).trim();
  if (!source) return { kind: 'error', error: 'empty' };
  const m = source.match(/MB1:([A-Za-z0-9_-]+)/);
  if (m) return decodeInvite(m[1]);
  return legacy(source);
}

module.exports = { encodeInvite, parseInvite };
