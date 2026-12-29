'use strict';
// End-to-end proof of the virtual-LAN path: the client binds a NON-loopback
// local IPv4 (the same mechanism the 10.66.66.x adapter uses) and the echo
// round-trips through the tunnel. Uses an isolated local DHT like _selftest.
const net = require('net');
const dgram = require('dgram');
const { spawn, spawnSync } = require('child_process');
const path = require('path');
const createTestnet = require('hyperdht/testnet');

const APP = path.join(__dirname, 'multibridge.js');
const ID = 'vlantest-' + Math.random().toString(36).slice(2);
const SECRET = 'vlansecret';
const TCP_PORT = 48981, UDP_PORT = 48982;
const ports = `tcp:${TCP_PORT},udp:${UDP_PORT}`;
const kids = [];
let testnet = null;

// Pick any non-loopback IPv4 already assigned to this PC. 10.66.66.x is not
// assigned on a fresh machine, so the test uses an existing adapter address.
function pickAddr() {
  const os = require('os');
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if ((a.family === 'IPv4' || a.family === 4) && !a.internal && !a.address.startsWith('127.')) return a.address;
    }
  }
  return null;
}
const BIND = process.env.VLAN_TEST_IP || pickAddr();

const tcpEcho = net.createServer((s) => s.pipe(s)).listen(TCP_PORT, '127.0.0.1');
const udpEcho = dgram.createSocket('udp4');
udpEcho.on('message', (m, r) => udpEcho.send(m, r.port, r.address));
udpEcho.bind(UDP_PORT, '127.0.0.1');

function spawnMB(tag, args) {
  const p = spawn(process.execPath, [APP, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  p.stdout.on('data', (d) => process.stdout.write(`[${tag}] ${String(d).replace(/\r/g, '')}`));
  p.stderr.on('data', (d) => process.stderr.write(`[${tag}!] ${d}`));
  kids.push(p);
  return p;
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function tcpRT(addr, msg, timeout = 2000) {
  return new Promise((resolve) => {
    const s = net.connect(TCP_PORT, addr);
    let got = '';
    const done = (ok) => { try { s.destroy(); } catch {} resolve(ok); };
    const t = setTimeout(() => done(false), timeout);
    s.on('connect', () => s.write(msg));
    s.on('data', (d) => { got += d; if (got === msg) { clearTimeout(t); done(true); } });
    s.on('error', () => { clearTimeout(t); done(false); });
  });
}
function udpRT(addr, msg, timeout = 2000) {
  return new Promise((resolve) => {
    const s = dgram.createSocket('udp4');
    const done = (ok) => { try { s.close(); } catch {} resolve(ok); };
    const t = setTimeout(() => done(false), timeout);
    s.on('message', (d) => { if (String(d) === msg) { clearTimeout(t); done(true); } });
    s.on('error', () => { clearTimeout(t); done(false); });
    s.send(msg, UDP_PORT, addr);
  });
}
async function retry(fn, label, tries = 20) {
  for (let i = 0; i < tries; i++) { if (await fn()) { console.log('  PASS ' + label); return true; } await wait(500); }
  console.log('  FAIL ' + label);
  return false;
}

async function cleanup(code) {
  for (const k of kids) {
    try {
      if (process.platform === 'win32' && k.pid) spawnSync('taskkill', ['/PID', String(k.pid), '/T', '/F'], { stdio: 'ignore' });
      else k.kill();
    } catch {}
  }
  try { tcpEcho.close(); } catch {}
  try { udpEcho.close(); } catch {}
  if (testnet) { try { await testnet.destroy(); } catch {} }
  console.log('\n=== ' + (code === 0 ? 'ALL VLAN TESTS PASSED' : 'VLAN TESTS FAILED') + ' ===');
  setTimeout(() => process.exit(code), 300);
}

(async () => {
  if (!BIND) { console.log('no non-loopback IPv4 found - cannot test'); await cleanup(1); return; }
  console.log('non-loopback bind address: ' + BIND + '  (auto-detected LAN IP: ' + require('./vlan').lanAddress() + ')\n');
  testnet = await createTestnet(3);
  const boot = testnet.bootstrap.map((b) => `${b.host}:${b.port}`).join(',');

  const host = spawnMB('host', ['host', ID, '--ports', ports, '--secret', SECRET, '--bootstrap', boot, '--target', '127.0.0.1']);
  let hostReady = false;
  host.stdout.on('data', (d) => { if (/client connected/.test(String(d))) hostReady = true; });
  await wait(700);
  const client = spawnMB('client', ['client', ID, '--ports', ports, '--secret', SECRET, '--bootstrap', boot, '--lan-ip', BIND]);
  let ready = false;
  client.stdout.on('data', (d) => { if (/connected to host/.test(String(d))) ready = true; });
  // The client-side socket can report "connected" before the host accepts the
  // DHT handshake; wait for the host marker too on a loaded testnet.
  const linkDeadline = Date.now() + 150000;
  while (Date.now() < linkDeadline && !(ready && hostReady)) await wait(500);
  console.log(ready && hostReady ? '\nlink established\n' : '\nWARN: no full link marker; testing anyway\n');
  await wait(500);

  const tcpOk = await retry(() => tcpRT(BIND, 'vlan-tcp-' + Date.now()), 'TCP echo on a non-loopback local IP');
  const udpOk = await retry(() => udpRT(BIND, 'vlan-udp-' + Date.now()), 'UDP echo on a non-loopback local IP');
  await cleanup(tcpOk && udpOk ? 0 : 1);
})();

process.on('SIGINT', () => cleanup(1));
