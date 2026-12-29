'use strict';
// gui.js - localhost web control panel for KTG Multibridge.
// The control server binds loopback only and is not reachable from the LAN.

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const vlan = require('./vlan');
const { encodeInvite, parseInvite } = require('./lib/invite');

const MB = path.join(__dirname, 'multibridge.js');
const NODE = process.execPath;
const PC_NAME =
  String(os.hostname() || 'PC')
    .replace(/[^\w .-]/g, '')
    .trim()
    .slice(0, 32) || 'PC';

let child = null; // running bridge child, or null
let state = 'stopped'; // 'stopped' | 'starting' | 'waiting' | 'running'
let lastCfg = null; // cfg of the child that is running
const clients = new Map(); // latest event per friend for panel reconnects
let clientFallback = null; // delayed "heartbeat unavailable" -> connected
const sse = new Set(); // connected SSE response streams
let metrics = { conns: 0, tcp: 0, udp: 0, up: '0B', down: '0B', rtt: null };

function send(res, obj) {
  try {
    res.write('data: ' + JSON.stringify(obj) + '\n\n');
  } catch {}
}
function broadcast(obj) {
  for (const res of sse) send(res, obj);
}
const pushLog = (s) => broadcast({ type: 'log', line: s });
let desktop = false;
const stopping = new Set();
function reportState() {
  // The setup form can return before Windows has finished stopping a bridge.
  if (!desktop || (state === 'stopped' && (child || stopping.size))) return;
  console.log('MB_STATE:' + state);
}
function setState(s) {
  state = s;
  reportState();
  broadcast({ type: 'state', state: s, mode: lastCfg ? lastCfg.mode : null });
}

// The child prints newline-terminated log lines plus a compact \r status line
// with no trailing newline. The status write can coalesce with the next log
// line in one pipe chunk, so each segment is stripped of any status text
// before it is treated as a log line, and an unterminated tail is carried
// into the next chunk.
const STATUS =
  /conns:(\d+)\s+tcp:(\d+)\s+udp:(\d+)\s+up:(\S+)\s+down:(\S+)(?:\s+drops:(\d+))?(?:\s+rtt:(\S+))?/;
function clearClientFallback() {
  if (clientFallback) clearTimeout(clientFallback);
  clientFallback = null;
}
let carry = '';
function ingest(buf) {
  const text = carry + buf.toString();
  carry = '';
  const m = text.match(STATUS);
  if (m) {
    metrics = {
      conns: +m[1],
      tcp: +m[2],
      udp: +m[3],
      up: m[4],
      down: m[5],
      rtt: m[7] && m[7] !== '-' ? parseInt(m[7], 10) : null,
    };
    broadcast({ type: 'metrics', ...metrics });
  }

  const parts = text.split(/[\r\n]+/);
  let tail = '';
  if (!/[\r\n]$/.test(text)) tail = parts.pop();
  for (const part of parts) processSegment(part);
  if (tail) {
    if (!STATUS.test(tail)) {
      carry = tail;
      if (carry.length > 65536) carry = '';
    }
  }
}

function processSegment(seg) {
  let line = seg.trim();
  if (!line) return;
  const sm = line.match(STATUS);
  if (sm) {
    line = line.slice(sm.index + sm[0].length).trim();
    if (!line) return;
  }
  handleLine(line);
}

function refreshHostState() {
  if (lastCfg?.mode === 'host' && ![...clients.values()].some((client) => client.ev === 'ping')) {
    setState('waiting');
  }
}

function handleLine(line) {
  const cup = line.match(/^CLIENT up ([0-9a-f]+)$/);
  const cdown = line.match(/^CLIENT down ([0-9a-f]+)$/);
  const cping = line.match(/^CLIENT ping ([0-9a-f]+) (\d+) (\S+)$/);
  const decode = (n) => {
    try {
      return decodeURIComponent(n);
    } catch {
      return n;
    }
  };
  if (cup) {
    const event = { type: 'client', ev: 'up', key: cup[1] };
    clients.set(event.key, event);
    broadcast(event);
    return;
  }
  if (cdown) {
    clients.delete(cdown[1]);
    broadcast({ type: 'client', ev: 'down', key: cdown[1] });
    refreshHostState();
    return;
  }
  if (cping) {
    const event = { type: 'client', ev: 'ping', key: cping[1], ms: +cping[2], name: decode(cping[3]) };
    clients.set(event.key, event);
    broadcast(event);
    if (lastCfg && lastCfg.mode === 'host') {
      clearClientFallback();
      setState('running');
    }
    return;
  }
  if (/heartbeat ok/.test(line)) {
    clearClientFallback();
    if (lastCfg && lastCfg.mode === 'client') setState('running');
    return;
  }
  if (/rejected this invite/.test(line)) {
    clearClientFallback();
    if (lastCfg && lastCfg.mode === 'client' && state !== 'stopped') setState('starting');
    pushLog(line);
    return;
  }
  if (/heartbeat unavailable/.test(line)) {
    // A new host can close the first ctl stream while the DHT link settles.
    // Give the link a moment before claiming the older-peer fallback.
    if (lastCfg && lastCfg.mode === 'client' && state !== 'running' && !clientFallback) {
      clientFallback = setTimeout(() => {
        clientFallback = null;
        if (lastCfg && lastCfg.mode === 'client' && state !== 'stopped') setState('running');
      }, 3000);
      if (clientFallback.unref) clientFallback.unref();
    }
    return;
  }

  pushLog(line);
  if (/host connection closed|link lost/.test(line)) {
    clearClientFallback();
    if (lastCfg && lastCfg.mode === 'client') setState('starting');
  } else if (/multibridge running/.test(line)) {
    setState(lastCfg && lastCfg.mode === 'client' ? 'starting' : 'waiting');
  } else if (/client connection closed/.test(line)) {
    refreshHostState();
  }
}
function buildArgs(cfg) {
  const mode = cfg.mode;
  const args = [MB, mode, String(cfg.bridgeId || '')];
  if (cfg.secret) args.push('--secret', String(cfg.secret));
  if (cfg.preset) args.push('--preset', 'sunshine');
  else if (cfg.ports) args.push('--ports', String(cfg.ports));
  if (cfg.mode === 'client') {
    if (cfg.bind === 'lan') args.push('--lan');
    else if (cfg.bind === 'vlan') {
      const lip = String(cfg.vlanIp || vlan.lanAddress() || '');
      args.push('--lan-ip');
      if (lip) args.push(lip);
    } else if (cfg.bind && cfg.bind !== 'local') args.push('--bind', String(cfg.bind));
  }
  return args;
}

function stopBridge(silent) {
  clearClientFallback();
  if (child) {
    const p = child;
    child = null;
    if (desktop) stopping.add(p);
    p.kill();
  }
  lastCfg = null;
  clients.clear();
  carry = '';
  metrics = { conns: 0, tcp: 0, udp: 0, up: '0B', down: '0B', rtt: null };
  broadcast({ type: 'client', ev: 'reset' });
  broadcast({ type: 'metrics', ...metrics });
  if (silent) state = 'stopped';
  else setState('stopped');
}

function validConfig(cfg) {
  if (!cfg || !['host', 'client'].includes(cfg.mode) || 'peers' in cfg || 'subnet' in cfg) return false;
  const validText = (value) =>
    typeof value === 'string' && value.length <= 256 && !/^--|[\x00-\x1f]/.test(value.trim());
  if (!validText(cfg.bridgeId) || !cfg.bridgeId.trim() || !validText(cfg.secret ?? '')) return false;
  if (!['local', 'lan', 'vlan'].includes(cfg.bind ?? 'local')) return false;
  if (cfg.bind === 'vlan' && (!vlan.parseIPv4(cfg.vlanIp) || !vlan.hasAddress(cfg.vlanIp))) return false;
  if (cfg.preset === true) return true;
  return (
    !cfg.preset &&
    typeof cfg.ports === 'string' &&
    cfg.ports.length <= 1024 &&
    cfg.ports.split(',').every((item) => {
      const match = /^(?:tcp|udp):(\d{1,5})$/i.exec(item.trim());
      return match && +match[1] > 0 && +match[1] <= 65535;
    })
  );
}

function sessionEvent() {
  const { mode, game, ports, preset, bind, vlanIp, sessionId } = lastCfg;
  return { type: 'session', mode, game, ports, preset, bind, vlanIp, sessionId };
}

function startBridge(input) {
  stopBridge(true);
  const cfg = { ...input, bridgeId: input.bridgeId.trim(), secret: (input.secret || '').trim() };
  lastCfg = { ...cfg, sessionId: crypto.randomUUID() };
  broadcast(sessionEvent());
  setState('starting');
  pushLog(
    'starting ' +
      cfg.mode +
      ' "' +
      cfg.bridgeId +
      '" ' +
      (cfg.preset ? '--preset sunshine' : '--ports ' + cfg.ports),
  );
  const p = spawn(NODE, buildArgs(cfg), { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  child = p;
  p.stdout.on('data', (d) => {
    if (child === p) ingest(d);
  });
  p.stderr.on('data', (d) => {
    if (child === p) pushLog(String(d).trim());
  });
  p.on('error', (e) => {
    if (child === p) {
      if (desktop && p.pid) stopping.add(p);
      child = null;
      pushLog('ERROR: ' + e.message);
      stopBridge();
    }
  });
  p.on('exit', (code) => {
    if (stopping.delete(p) && state === 'stopped') reportState();
    if (child === p) {
      child = null;
      pushLog('bridge stopped (exit ' + code + ')');
      stopBridge();
    }
  });
}
const PAGE = fs.readFileSync(path.join(__dirname, 'ui', 'index.html'), 'utf8');
function readBody(req, cb) {
  let b = '';
  req.on('data', (d) => {
    b += d;
    if (b.length > 1e6) req.destroy();
  });
  req.on('end', () => {
    let body;
    try {
      body = JSON.parse(b || '{}');
    } catch {
      body = {};
    }
    cb(body);
  });
}

const server = http.createServer((req, res) => {
  const host = (req.headers.host || '').split(':')[0]; // loopback-only control plane
  if (host !== '127.0.0.1' && host !== 'localhost') {
    res.writeHead(403);
    res.end('local only');
    return;
  }
  const u = req.url.split('?')[0];
  if (req.headers.origin && req.headers.origin !== 'http://' + req.headers.host) {
    res.writeHead(403);
    res.end('local only');
    return;
  }
  res.setHeader('X-Frame-Options', 'DENY');
  const assets = new Map([
    ['/panel.js', 'text/javascript'],
    ['/intro.js', 'text/javascript'],
    ['/strings.js', 'text/javascript'],
    ['/panel.css', 'text/css'],
    ['/games.json', 'application/json'],
  ]);
  if (req.method === 'GET' && assets.has(u)) {
    fs.readFile(path.join(__dirname, 'ui', u.slice(1)), (error, data) => {
      if (error) {
        res.writeHead(404);
        res.end('not found');
        return;
      }
      res.writeHead(200, { 'content-type': assets.get(u) + '; charset=utf-8' });
      res.end(data);
    });
    return;
  }
  if (req.method === 'GET' && u === '/') {
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
    );
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(PAGE);
    return;
  }
  // (bg.png route removed — the panel background now follows the host theme)
  if (req.method === 'GET' && /^\/logo(-[a-z]+)?\.png$/.test(u)) {
    try {
      const img = fs.readFileSync(path.join(__dirname, u.slice(1)));
      res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-cache' });
      res.end(img);
    } catch {
      res.writeHead(404);
      res.end('no icon');
    }
    return;
  }
  if (req.method === 'POST' && u === '/api/genid') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        bridgeId: crypto.randomBytes(12).toString('hex'),
        secret: crypto.randomBytes(18).toString('hex'),
      }),
    );
    return;
  }
  if (req.method === 'GET' && u === '/api/vlan') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(vlan.status(vlan.DEFAULT_IP)));
    return;
  }
  if (req.method === 'GET' && u === '/api/lan') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ip: vlan.lanAddress() }));
    return;
  }
  if (req.method === 'POST' && u === '/api/invite') {
    readBody(req, (body) => {
      const b = body && typeof body === 'object' ? body : {};
      const invite = encodeInvite({
        bridgeId: b.bridgeId,
        secret: b.secret,
        game: b.game,
        ports: b.ports,
        name: b.name || PC_NAME,
      });
      res.writeHead(invite ? 200 : 400, { 'content-type': 'application/json' });
      res.end(JSON.stringify(invite ? { invite } : { error: 'invalid' }));
    });
    return;
  }
  if (req.method === 'POST' && u === '/api/invite/parse') {
    readBody(req, (body) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(parseInvite(body && body.text)));
    });
    return;
  }
  if (req.method === 'POST' && u === '/api/start') {
    readBody(req, (cfg) => {
      if (!validConfig(cfg)) {
        res.writeHead(400);
        res.end(
          JSON.stringify({
            error: 'Invalid settings. Choose host or client and check ports and addresses.',
          }),
        );
        return;
      }
      if (child) {
        res.writeHead(409);
        res.end('{}');
        return;
      }
      startBridge(cfg);
      res.writeHead(200);
      res.end('{}');
    });
    return;
  }
  if (req.method === 'POST' && u === '/api/resume') {
    readBody(req, (body) => {
      res.setHeader('Cache-Control', 'no-store');
      if (
        !lastCfg ||
        typeof body?.owner !== 'string' ||
        body.owner.length !== 36 ||
        body.owner !== lastCfg.owner ||
        body.sessionId !== lastCfg.sessionId
      ) {
        res.writeHead(403);
        res.end('{}');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ bridgeId: lastCfg.bridgeId, secret: lastCfg.secret }));
    });
    return;
  }
  if (req.method === 'POST' && u === '/api/stop') {
    stopBridge();
    res.writeHead(200);
    res.end('{}');
    return;
  }
  if (req.method === 'GET' && u === '/api/events') {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    res.write('\n');
    sse.add(res);
    if (lastCfg) send(res, sessionEvent());
    send(res, { type: 'state', state, mode: lastCfg ? lastCfg.mode : null });
    send(res, { type: 'metrics', ...metrics });
    send(res, { type: 'client', ev: 'reset' });
    for (const event of clients.values()) send(res, event);
    req.on('close', () => sse.delete(res));
    return;
  }
  res.writeHead(404);
  res.end('not found');
});
function startGui() {
  let port = 8787,
    tries = 0;
  server.on('error', (e) => {
    if (e && e.code === 'EADDRINUSE' && tries++ < 12)
      setTimeout(() => server.listen(++port, '127.0.0.1'), 40);
    else {
      console.error('control panel failed to start: ' + (e && e.message));
      process.exit(1);
    }
  });
  server.listen(port, '127.0.0.1', () => {
    const url = 'http://127.0.0.1:' + server.address().port + '/';
    console.log('Multibridge listening at ' + url);
    if (process.env.MB_DESKTOP === '1') {
      desktop = true;
      reportState();
      process.stdin.on('end', () => {
        stopBridge();
        process.exit(0);
      });
      process.stdin.resume();
    }
  });
}

process.on('SIGINT', () => {
  stopBridge();
  process.exit(0);
});
process.on('SIGTERM', () => {
  stopBridge();
  process.exit(0);
});

module.exports = {
  startGui,
  _test: {
    server,
    validConfig,
    ingest,
    reset: () => stopBridge(true),
    setCfg: (c) => {
      lastCfg = c;
    },
    state: () => state,
  },
};
