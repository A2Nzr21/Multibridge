#!/usr/bin/env node
'use strict';

// multibridge - single-process, multi-port P2P TCP/UDP tunnel over Hyperswarm.
// One process, one bridge id, many ports, all multiplexed over ONE P2P link.
// Same core tech as NAT-bridge (Lawtro37, GPL-3.0), rebuilt for multi-port.

const net = require('net');
const dgram = require('dgram');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Hyperswarm = require('hyperswarm');
const multiplex = require('multiplex');
const pump = require('pump');
const vlan = require('./vlan');
const { FrameDeframer, DatagramSender, StreamLimiter, StreamGate, UdpEndpointMap } = require('./lib/dgram');
const { attachHeartbeat, serveControl } = require('./lib/heartbeat');

const { productName, version } = require('./package.json');
const BANNER = `${productName} v${version}`;

// Identify this PC to the other end. The heartbeat carries it percent-encoded
// so the line format stays space-separated.
const PC_NAME = String(os.hostname() || 'PC').replace(/[^\w .-]/g, '').trim().slice(0, 32) || 'PC';
const encName = (n) => encodeURIComponent(n || '-');

// ------------------------- presets -------------------------
// Sunshine defaults (base port 47989). Point Moonlight at the CLIENT machine
// (127.0.0.1 by default) and it will use these exact ports.
const PRESETS = {
  sunshine: [
    { proto: 'tcp', port: 47984 }, // HTTPS / pairing
    { proto: 'tcp', port: 47989 }, // HTTP
    { proto: 'tcp', port: 48010 }, // RTSP
    { proto: 'udp', port: 47998 }, // Video
    { proto: 'udp', port: 47999 }, // Control
    { proto: 'udp', port: 48000 }, // Audio
    { proto: 'udp', port: 48002 }, // Mic / gamepad
    { proto: 'udp', port: 48010 }, // RTSP-over-UDP (some builds)
  ],
  // Source engine listen/dedicated servers: game traffic is UDP 27015; TCP 27015
  // is RCON. Point the game at the tunnel's virtual-LAN address, not 127.0.0.1.
  gmod: [
    { proto: 'udp', port: 27015 },
    { proto: 'tcp', port: 27015 },
  ],
  source: [
    { proto: 'udp', port: 27015 },
    { proto: 'tcp', port: 27015 },
    { proto: 'udp', port: 27020 }, // SourceTV
  ],
};

// ------------------------- CLI -------------------------
const argv = process.argv.slice(2);
const flag = (n) => argv.includes('--' + n);
function opt(n, def) {
  const i = argv.indexOf('--' + n);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
}

const mode0 = argv[0];
const bridge0 = argv[1];

function usage(msg) {
  if (msg) console.error('error: ' + msg + '\n');
  console.log(`${BANNER} - single-process multi-port P2P tunnel

usage:
  node multibridge.js <host|client> <bridge-id> [options]
  node multibridge.js vlan <status|setup|remove> [options]
options:
  --preset <name>       built-in port set (available: ${Object.keys(PRESETS).join(', ')})
  --ports <list>        comma list of proto:port  e.g.  tcp:47989,udp:47998
  --config <file.json>  load { mode, bridgeId, secret, ports:[{proto,port}] }
  --secret <pass>       shared secret; both sides must match (lightweight auth)
  --target <ipv4|auto>  (host) address to forward services to (default auto =
                        this PC's LAN IP; use 127.0.0.1 for loopback-only
                        services). Source/GMod ignore loopback clients.
  --lan-ip [ipv4]       (client) expose the ports on this PC's LAN address
                        (auto-detected, e.g. 192.168.0.2) instead of 127.0.0.1
                        — Source/GMod accept it. No admin, no adapter.
  --vlan-ip <ipv4>      (client) bind an explicit address already assigned to
                        this PC
  --adapter <name>      (vlan subcommand) use an existing adapter
  --lan                 (client) bind listeners on 0.0.0.0 for other LAN
                        devices (default: 127.0.0.1 only)
  --bind <addr>         (client) bind listeners on a specific address
                        (overrides --lan)
  --verbose, -v         verbose per-stream logging
  -h, --help            this help

vlan options:
  --ip <ipv4>           first address of the virtual LAN (default ${vlan.DEFAULT_IP})
  --addresses <n>       number of LAN addresses to create (default 1)
  --adapter <name>      use this existing adapter instead of creating one

host   = runs where the real services live      (e.g. the Sunshine PC)
client = runs where you want the ports exposed   (e.g. the Moonlight PC)

examples:
  node multibridge.js host   my-random-bridge-id --preset sunshine --secret hunter2
  node multibridge.js client my-random-bridge-id --preset sunshine --secret hunter2
  node multibridge.js vlan setup --ip 10.66.66.1 --addresses 1
  node multibridge.js client my-gmod-id --preset gmod --secret hunter2 --lan-ip
`);
  process.exit(msg ? 1 : 0);
}

if (mode0 === 'genid') {
  console.log('bridge-id : ' + crypto.randomBytes(12).toString('hex'));
  console.log('secret    : ' + crypto.randomBytes(18).toString('hex'));
  console.log('\nuse the SAME pair on both machines; keep the secret private.');
  process.exit(0);
}

// ------------------------- vlan subcommand -------------------------
// Creates a dedicated virtual adapter (Hyper-V internal switch, or an existing
// adapter with --adapter) and assigns 10.66.66.1 .. .N to it. Needs
// Administrator once; the addresses then persist across reboots.
if (mode0 === 'vlan') {
  const action = String(argv[1] || 'status').toLowerCase();
  if (action !== 'status' && action !== 'setup' && action !== 'remove')
    usage('vlan action must be status, setup or remove');
  let ip;
  try { ip = vlan.normalizeIp(opt('ip', vlan.DEFAULT_IP)); }
  catch (e) { usage(e.message); }
  const count = Math.max(1, Math.min(254, parseInt(opt('addresses', '1'), 10) || 1));
  const adapter = opt('adapter', '');
  const elevate = !flag('no-elevate');

  if (action === 'status') {
    const st = vlan.status(ip.base);
    console.log('virtual LAN   : ' + ip.base + '.x');
    console.log('assigned      : ' + (st.assigned.length ? st.assigned.join(', ') : '(none)'));
    console.log('on adapter    : ' + (st.adapters.length ? st.adapters.join(', ') : '(none)'));
    console.log('\nlocal IPv4 addresses:');
    for (const a of vlan.localAddresses())
      console.log('  ' + a.ip.padEnd(15) + ' ' + (a.internal ? '(loopback) ' : '') + a.iface);
    console.log('');
    console.log(st.assigned.length
      ? 'ready - point the game at ' + (st.assigned.find((x) => x !== ip.base + '.1') || st.assigned[0]) + ':<port>'
      : 'not set up - ' + vlan.hint(ip.base, count));
    process.exit(0);
  }

  const res = action === 'setup'
    ? vlan.setup({ base: ip.base, count: count, adapter, elevate })
    : vlan.remove({ base: ip.base, elevate });
  for (const line of res.lines) console.log(line);
  console.log('\nassigned: ' + (res.assigned.length ? res.assigned.join(', ') : '(none)'));
  if (action === 'setup' && res.ok) {
    console.log('virtual LAN ready. In the game, connect to ' + ip.base + '.1:<port>');
  } else if (!res.ok) {
    console.log(vlan.hint(ip.base, count));
  }
  process.exit(res.ok ? 0 : 1);
}
// No mode given but launched interactively (e.g. double-clicked): open the GUI
// control panel instead of flashing help and closing. `gui` forces it too.
if (mode0 === 'gui' || (!mode0 && process.stdin.isTTY)) {
  require('./gui').startGui();
  return;
}
if (flag('help') || flag('h') || !mode0) usage();
function requireMode(mode) {
  if (mode !== 'host' && mode !== 'client') usage('mode must be "host" or "client"');
  return mode;
}
requireMode(mode0);
if (flag('peers') || flag('subnet')) usage('unsupported bridge option: --peers or --subnet');
// ------------------------- config / service list -------------------------
let cfg = {};
const configFile = opt('config', null);
if (configFile) {
  try { cfg = JSON.parse(require('fs').readFileSync(path.resolve(configFile), 'utf8')); if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) throw Error('expected a JSON object'); }
  catch (e) { usage('failed to load config: ' + e.message); }
}

const MODE = requireMode(cfg.mode === undefined ? mode0 : cfg.mode);
if ('peers' in cfg || 'subnet' in cfg) usage('unsupported bridge config: peers or subnet');
const BRIDGE = cfg.bridgeId || bridge0;
const SECRET = opt('secret', cfg.secret || '');
const VERBOSE = flag('verbose') || flag('v');
const bindExplicit = opt('bind', null);
let BIND = bindExplicit || (flag('lan') ? '0.0.0.0' : '127.0.0.1');

// --lan-ip: expose the tunnel on this PC's own LAN address (e.g. 192.168.0.2).
// Windows delivers packets for a local address to local sockets, so the game
// connects to 192.168.0.2:<port> and the tunnel carries it to the host's
// 127.0.0.1:<port>. No adapter, driver or Administrator rights involved.
const lanIpFlag = flag('lan-ip');
const lanIpVal = opt('lan-ip', null);
if (lanIpFlag && !bindExplicit) {
  const picked = lanIpVal && !/^--/.test(lanIpVal) && vlan.parseIPv4(lanIpVal) ? lanIpVal : vlan.lanAddress();
  if (!picked) usage('no LAN IPv4 address was found; pass --lan-ip <ip> or --bind <ip>');
  BIND = picked;
}

// --vlan-ip is the explicit form: bind an address that is already assigned to
// this PC (created once with "vlan setup" if the user wants a dedicated one).
let VLAN_IP = null;
const vlanOpt = opt('vlan-ip', cfg.vlanIp || null);
if (vlanOpt) {
  try { VLAN_IP = vlan.normalizeIp(vlanOpt); }
  catch (e) { usage(e.message); }
  if (MODE === 'client') BIND = VLAN_IP.ip;
}
if (MODE === 'client' && BIND !== '0.0.0.0' && !vlan.isLoopback(BIND) && !vlan.hasAddress(BIND))
  usage('bind address ' + BIND + ' is not assigned to this PC (run "vlan status" to list addresses)');
if (!BRIDGE) usage('a bridge id is required');

// Where the HOST forwards to. Source/GMod servers bind 0.0.0.0 but drop
// packets whose source is loopback, so 127.0.0.1 gets no reply. Default is the
// host PC's LAN address, which the server answers; "auto" falls back to
// 127.0.0.1 when no LAN address exists. Override with --target <ip>.
const targetOpt = opt('target', 'auto');
const TARGET = (targetOpt === 'auto' || !targetOpt)
  ? (vlan.lanAddress() || '127.0.0.1')
  : targetOpt;

let services = Array.isArray(cfg.ports) ? cfg.ports.slice() : [];
const preset = opt('preset', cfg.preset);
if (preset) {
  if (!PRESETS[preset]) usage('unknown preset "' + preset + '"');
  services = services.concat(PRESETS[preset]);
}
const portsOpt = opt('ports', null);
if (portsOpt) {
  for (const tok of portsOpt.split(',')) {
    const [p, ps] = tok.trim().split(':');
    const proto = (p || '').toLowerCase();
    const port = parseInt(ps, 10);
    if ((proto !== 'tcp' && proto !== 'udp') || !(port > 0 && port < 65536))
      usage('bad --ports token "' + tok + '"');
    services.push({ proto, port });
  }
}
// normalize + de-dupe
const seen = new Set();
services = services
  .map((s) => ({ proto: String(s.proto).toLowerCase(), port: parseInt(s.port, 10) }))
  .filter((s) => {
    const k = s.proto + ':' + s.port;
    if (seen.has(k) || (s.proto !== 'tcp' && s.proto !== 'udp')) return false;
    seen.add(k);
    return true;
  });
if (!services.length) usage('no ports configured (use --preset, --ports or --config)');
const allowed = new Set(services.map((s) => s.proto + ':' + s.port));

// ------------------------- logging -------------------------
const ts = () => new Date().toISOString().slice(11, 19);
const log = (tag, m) => console.log(`[${ts()}] ${tag} ${m}`);
const info = (m) => log('INFO ', m);
const warn = (m) => log('WARN ', m);
const err = (m) => log('ERROR', m);
const ok = (m) => log('OK   ', m);
const vlog = (m) => { if (VERBOSE) log('DEBUG', m); };

console.log(`\n  ${BANNER}`);
console.log(`  mode      : ${MODE}`);
console.log(`  bridge id : ${BRIDGE}`);
console.log(`  secret    : ${SECRET ? 'set (fingerprint ' + crypto.createHash('sha256').update(SECRET).digest('hex').slice(0, 8) + ' — must match the other PC)' : '(none — anyone with the bridge id can connect)'}`);
console.log(`  services  : ${services.map((s) => s.proto + ':' + s.port).join(', ')}`);
const firstSvc = services.find((s) => s.proto === 'udp') || services[0];
if (MODE === 'client') {
  const lan = BIND !== '127.0.0.1' && BIND !== '0.0.0.0';
  console.log(`  binding   : ${BIND}${lan ? '' : '  (use --lan-ip for a game-accepted LAN address)'}`);
  if (lan) console.log(`  game ip   : ${BIND}  ->  connect to ${BIND}:${firstSvc.port} in the game`);
} else {
  console.log(`  target    : ${TARGET}  (forwarding to services on this PC)`);
}
console.log('');

// ------------------------- metrics -------------------------
const metrics = { conns: 0, tcp: 0, udp: 0, up: 0, down: 0, drops: 0, rtt: null };

// Per-service counters for diagnostics; the one-line status stays global.
const svcStats = new Map();
function svcStat(key) {
  let s = svcStats.get(key);
  if (!s) {
    s = { up: 0, down: 0, datagrams: 0, drops: 0, endpoints: 0 };
    svcStats.set(key, s);
  }
  return s;
}
const svcBytes = (key, dir, n) => { svcStat(key)[dir] += n; };
const svcDg = (key, n) => { svcStat(key).datagrams += n; };
const svcDrop = (key, n) => { svcStat(key).drops += n; };
function svcEndpoint(key, delta) {
  const s = svcStat(key);
  s.endpoints = Math.max(0, s.endpoints + delta);
}

// ------------------------- protocol helpers -------------------------
// Per-stream header line: "<tcp|udp> <port> <token>\n". token = HMAC(secret,"proto port")
// or empty when no secret is set. This lets a single mux carry every port, with
// many concurrent connections per port, over one P2P link.
function tokenFor(key) {
  return SECRET ? crypto.createHmac('sha256', SECRET).update(key).digest('hex') : '';
}
function makeHeader(proto, port) {
  const key = proto + ' ' + port;
  return key + ' ' + tokenFor(key) + '\n';
}
function checkToken(proto, port, token) {
  if (!SECRET) return true;
  const exp = tokenFor(proto + ' ' + port);
  return !!token && token.length === exp.length &&
    crypto.timingSafeEqual(Buffer.from(token), Buffer.from(exp));
}

function readHeader(stream, cb) {
  let buf = Buffer.alloc(0), done = false;
  const finish = (e, line, rest) => {
    if (done) return; done = true;
    stream.removeListener('data', onData);
    cb(e, line, rest);
  };
  function onData(chunk) {
    buf = Buffer.concat([buf, chunk]);
    const nl = buf.indexOf(0x0a);
    if (nl >= 0) return finish(null, buf.slice(0, nl).toString('utf8').trim(), buf.slice(nl + 1));
    if (buf.length > 512) { finish(new Error('header too long')); try { stream.destroy(); } catch {} }
  }
  stream.on('data', onData);
  stream.once('error', () => finish(new Error('stream closed before header')));
}

// UDP framing, queues and endpoint routing live in lib/dgram.js.

const expected = (e) => {
  const m = (e && e.message) || '';
  return /ECONNRESET|reset by peer|Channel destroyed|premature close|closed before ending/i.test(m);
};

// ------------------------- swarm -------------------------
const topic = crypto.createHash('sha256').update('multibridge:' + BRIDGE).digest();
const swarmOpts = {};
const bootstrapOpt = opt('bootstrap', null); // advanced: use a private/LAN DHT
if (bootstrapOpt) {
  swarmOpts.bootstrap = bootstrapOpt.split(',').map((s) => {
    const [h, p] = s.trim().split(':');
    return { host: h, port: parseInt(p, 10) };
  });
}
const swarm = new Hyperswarm(swarmOpts);
let exiting = false;
swarm.on('error', (e) => vlog('swarm: ' + e.message));
const shortKey = (s) => ((s && s.remotePublicKey) || Buffer.alloc(0)).toString('hex').slice(0, 8) || '????????';
const selfKey = () => ((swarm.keyPair && swarm.keyPair.publicKey) || Buffer.alloc(0)).toString('hex').slice(0, 8) || '????????';
if (VERBOSE) vlog('local peer key ' + selfKey());
if (VERBOSE) {
  setInterval(() => vlog('swarm live: connections=' + (swarm.connections ? swarm.connections.size : '?') +
    ' all=' + (swarm._allConnections ? swarm._allConnections.size : '?') +
    ' server=' + (swarm._serverConnections == null ? '?' : swarm._serverConnections)), 3000).unref();
}

// ------------------------- client mode -------------------------
// Listens locally on every configured port. Each new local connection opens a
// fresh mux stream over the single P2P link to the host.
let active = null; // { socket, mux }

if (MODE === 'client') {
  swarm.on('connection', (socket) => {
    metrics.conns++;
    const mux = multiplex();
    pump(socket, mux, socket, (e) => { if (e && !expected(e)) vlog('client pump: ' + e.message); });
    active = { socket, mux };
    const hb = attachHeartbeat({
      openControl: () => {
        const s = mux.createStream();
        s.write(makeHeader('ctl', 0));
        s.on('error', () => {});
        return s;
      },
      name: PC_NAME,
      log: (m) => { if (/^heartbeat ok/.test(m)) ok(m); else vlog(m); },
      onPeerName: (n) => { if (n) info('host is "' + n + '"'); },
      onRtt: (ms) => { metrics.rtt = ms; },
      onRejected: () => warn('the host rejected this invite (secret does not match) - ask for a fresh invite'),
      onDisabled: () => info('heartbeat unavailable - link continues'),
      onDead: () => {
        warn('link lost (no heartbeat for 15s) - reconnecting');
        try { socket.destroy(); } catch {}
      },
    });
    ok('connected to host (key ' + shortKey(socket) + ')');
    vlog('client connection remote=' + shortKey(socket) + ' total=' + (swarm.connections ? swarm.connections.size : '?'));
    socket.on('error', () => {});
    socket.once('close', () => {
      vlog('client socket closed ' + shortKey(socket));
      hb.stop();
      if (active && active.socket === socket) active = null;
      warn('host connection closed (will reconnect automatically)');
    });
  });

}

function listenForGame(listener, svc) {
  const key = `${svc.proto}:${svc.port}`;
  return new Promise((resolve, reject) => {
    const fail = (error) => reject(new Error(`${key} listen: ${error.message}`));
    listener.once('error', fail);
    listener.once('listening', () => {
      listener.off('error', fail);
      listener.on('error', (error) => err(`${key}: ${error.message}`));
      info(`listening  ${svc.proto} ${BIND}:${svc.port}`);
      resolve();
    });
    if (svc.proto === 'tcp') listener.listen(svc.port, BIND);
    else listener.bind(svc.port, BIND);
  });
}

function startTcpClient(svc) {
  const key = 'tcp:' + svc.port;
  const server = net.createServer((local) => {
    if (!active) { vlog(`tcp:${svc.port} dropped local conn (no host yet)`); local.destroy(); return; }
    local.setNoDelay(true);
    const stream = active.mux.createStream();
    metrics.tcp++;
    stream.write(makeHeader('tcp', svc.port));
    local.on('error', () => {});
    stream.on('error', () => {});
    local.on('data', (d) => { metrics.up += d.length; svcBytes(key, 'up', d.length); });
    stream.on('data', (d) => { metrics.down += d.length; svcBytes(key, 'down', d.length); });
    local.once('close', () => { try { stream.destroy(); } catch {} });
    stream.once('close', () => { metrics.tcp--; try { local.destroy(); } catch {} });
    pump(local, stream);
    pump(stream, local);
    vlog(`tcp:${svc.port} local -> tunnel`);
  });
  return listenForGame(server, svc);
}

function startUdpClient(svc) {
  const key = 'udp:' + svc.port;
  const sock = dgram.createSocket('udp4');
  const map = new UdpEndpointMap({
    openStream: () => {
      if (!active) return null;
      const stream = active.mux.createStream();
      metrics.udp++;
      svcEndpoint(key, 1);
      stream.write(makeHeader('udp', svc.port));
      stream.on('error', () => {});
      stream.once('close', () => { metrics.udp--; svcEndpoint(key, -1); });
      return stream;
    },
    onReply: (dg, key2) => {
      const i = key2.lastIndexOf(':');
      if (i < 0) return;
      metrics.down += dg.length;
      svcBytes(key, 'down', dg.length);
      svcDg(key, 1);
      try { sock.send(dg, parseInt(key2.slice(i + 1), 10), key2.slice(0, i)); } catch {}
    },
    onDrop: (n) => { metrics.drops += n; svcDrop(key, n); },
  });
  sock.on('message', (msg, rinfo) => {
    metrics.up += msg.length;
    svcBytes(key, 'up', msg.length);
    svcDg(key, 1);
    map.localDatagram(rinfo.address + ':' + rinfo.port, msg);
  });
  return listenForGame(sock, svc);
}

// ------------------------- host mode -------------------------
// Accepts the client's mux streams. Each stream announces its target port in a
// header; the host only forwards to ports on its own allow-list.
if (MODE === 'host') {
  swarm.on('connection', (socket) => {
    const rkey = (socket.remotePublicKey || Buffer.alloc(0)).toString('hex');
    metrics.conns++;
    ok('client connected (key ' + shortKey(socket) + ')');
    console.log('CLIENT up ' + rkey);
    vlog('host connection remote=' + shortKey(socket) + ' total=' + (swarm.connections ? swarm.connections.size : '?'));
    socket.on('error', (e) => vlog('host socket error ' + shortKey(socket) + ': ' + e.message));
    socket.once('close', () => {
      console.log('CLIENT down ' + rkey);
      warn('client connection closed');
    });
    const limiter = new StreamLimiter();
    const gate = new StreamGate();
    const mux = multiplex((stream) => {
      if (!gate.admit()) {
        warn('rejected stream (connection limit)');
        try { stream.destroy(); } catch {}
        return;
      }
      stream.once('close', () => gate.release());
      handleHostStream(stream, limiter, gate, { rkey });
    });
    pump(socket, mux, socket, (e) => { if (e && !expected(e)) vlog('host pump: ' + e.message); });
    socket.on('error', () => {});
  });
}

function handleHostStream(stream, limiter, gate, ctx) {
  const c = ctx || {};
  readHeader(stream, (e, line, leftover) => {
    if (e) { vlog('bad header: ' + e.message); try { stream.destroy(); } catch {} return; }
    const [proto, portStr, token] = line.split(' ');
    const port = parseInt(portStr, 10);
    const key = proto + ':' + port;
    const isCtl = proto === 'ctl' && port === 0;
    if (!isCtl && !allowed.has(key)) { warn(`rejected ${key} (not in allow-list)`); try { stream.destroy(); } catch {} return; }
    if (!checkToken(proto, port, token || '')) {
      warn(`rejected ${key} (bad/missing secret)`);
      if (isCtl) { try { stream.end('DENY auth\n'); } catch {} }
      else { try { stream.destroy(); } catch {} }
      return;
    }
    if (isCtl) {
      if (gate && !gate.admitCtl()) {
        warn('rejected ctl:0 (control stream limit)');
        try { stream.destroy(); } catch {}
        return;
      }
      if (gate) stream.once('close', () => gate.releaseCtl());
      serveControl(stream, {
        ping: true,
        name: PC_NAME,
        log: vlog,
        initial: leftover,
        onPeerName: (n) => { c.name = n; },
        onRtt: (ms) => {
          metrics.rtt = ms;
          if (!c.rkey) return;
          console.log('CLIENT ping ' + c.rkey + ' ' + ms + ' ' + encName(c.name));
        },
      });
      return;
    }
    if (limiter && !limiter.acquire(proto, key)) {
      warn(`rejected ${key} (stream limit)`);
      try { stream.destroy(); } catch {}
      return;
    }
    if (limiter) stream.once('close', () => limiter.release(proto, key));
    if (proto === 'tcp') hostTcp(stream, port, leftover);
    else hostUdp(stream, port, leftover);
  });
}

function hostTcp(stream, port, leftover) {
  const key = 'tcp:' + port;
  const target = net.connect(port, TARGET);
  metrics.tcp++;
  target.setNoDelay(true);
  if (leftover && leftover.length) target.write(leftover); // queued before connect, in order
  target.on('error', (e) => { warn(`tcp:${port} local: ${e.message}`); try { stream.destroy(); } catch {} });
  stream.on('error', () => {});
  stream.on('data', (d) => { metrics.down += d.length; svcBytes(key, 'down', d.length); });
  target.on('data', (d) => { metrics.up += d.length; svcBytes(key, 'up', d.length); });
  stream.once('close', () => { metrics.tcp--; try { target.destroy(); } catch {} });
  target.once('close', () => { try { stream.destroy(); } catch {} });
  pump(stream, target);
  pump(target, stream);
  vlog(`tcp:${port} tunnel -> local service`);
}

function hostUdp(stream, port, leftover) {
  const key = 'udp:' + port;
  const sock = dgram.createSocket('udp4');
  metrics.udp++;
  svcEndpoint(key, 1);
  const sender = new DatagramSender(stream, {
    onDrop: (n) => { metrics.drops += n; svcDrop(key, n); },
  });
  const deframer = new FrameDeframer((dg) => {
    metrics.down += dg.length;
    svcBytes(key, 'down', dg.length);
    svcDg(key, 1);
    try { sock.send(dg, port, TARGET); } catch {}
  });
  const feed = (chunk) => {
    deframer.push(chunk);
    if (deframer.invalid) {
      warn(`udp:${port} invalid framing - closing stream`);
      try { stream.destroy(); } catch {}
    }
  };
  sock.on('message', (msg) => {
    metrics.up += msg.length;
    svcBytes(key, 'up', msg.length);
    svcDg(key, 1);
    sender.send(msg);
  });
  sock.on('error', (e) => warn(`udp:${port}: ${e.message}`));
  stream.on('error', () => {});
  stream.on('data', feed);
  stream.once('close', () => {
    metrics.udp--;
    svcEndpoint(key, -1);
    sender.close();
    try { sock.close(); } catch {}
  });
  if (leftover && leftover.length) feed(leftover);
  vlog(`udp:${port} tunnel stream open`);
}

// ------------------------- status + lifecycle -------------------------
const fmt = (n) =>
  n < 1024 ? n + 'B'
  : n < 1048576 ? (n / 1024).toFixed(1) + 'K'
  : n < 1073741824 ? (n / 1048576).toFixed(1) + 'M'
  : (n / 1073741824).toFixed(1) + 'G';

if (!VERBOSE) {
  setInterval(() => {
    process.stdout.write(
      `\r[${ts()}] conns:${metrics.conns} tcp:${metrics.tcp} udp:${metrics.udp} ` +
      `up:${fmt(metrics.up)} down:${fmt(metrics.down)} drops:${metrics.drops} ` +
      `rtt:${metrics.rtt == null ? '-' : metrics.rtt + 'ms'}    `
    );
  }, 1000).unref();
}

// Verbose diagnostics: a per-port summary every 30 s, plus a drop report only
// when a port's drop count moved since the previous summary.
if (VERBOSE) {
  const lastDrops = new Map();
  setInterval(() => {
    for (const [key, s] of svcStats) {
      vlog(`port ${key}: up ${fmt(s.up)} down ${fmt(s.down)} dg ${s.datagrams} ` +
        `drops ${s.drops} endpoints ${s.endpoints}`);
      const prev = lastDrops.get(key) || 0;
      if (s.drops > prev) warn(`${key}: dropped ${s.drops - prev} datagram(s) in the last 30s`);
      lastDrops.set(key, s.drops);
    }
  }, 30000).unref();
}

function shutdown(code) {
  if (exiting) return; exiting = true;
  process.exitCode = code || 0;
  console.log('\nshutting down...');
  try { swarm.destroy(); } catch {}
  setTimeout(() => process.exit(code || 0), 1500).unref();
}
process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
process.on('uncaughtException', (e) => { err('uncaught: ' + e.message); if (VERBOSE) console.error(e.stack); });

async function startBridge() {
  if (MODE === 'client') {
    await Promise.all(services.map((svc) => svc.proto === 'tcp' ? startTcpClient(svc) : startUdpClient(svc)));
  }
  if (exiting) return;
  swarm.join(topic, { server: MODE === 'host', client: MODE === 'client' });
  if (MODE === 'client') swarm.flush().then(() => vlog('swarm flushed')).catch(() => {});
  ok('multibridge running — press Ctrl+C to stop');
}

startBridge().catch((error) => {
  err(error.message);
  shutdown(1);
});
