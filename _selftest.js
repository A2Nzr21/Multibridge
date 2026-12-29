'use strict';
// End-to-end self-test over an ISOLATED local DHT (hyperdht testnet), so the
// two peers connect over loopback without depending on the public internet /
// hairpin NAT. Verifies TCP + UDP echo through the tunnel, plus secret auth.
// The client binds 127.0.0.2 so its listeners don't collide with the echo
// servers (which stand in for the real services the host forwards to).
const net = require('net');
const dgram = require('dgram');
const { once } = require('node:events');
const { createInterface } = require('node:readline');
const { spawn, spawnSync } = require('child_process');
const path = require('path');
const createTestnet = require('hyperdht/testnet');

const APP = path.join(__dirname, 'multibridge.js');
const EXE = process.env.MB_EXE || null; // set to test the packaged .exe instead
const ID = 'selftest-' + Math.random().toString(36).slice(2);
const NS_ID = 'selftest-ns-' + Math.random().toString(36).slice(2); // no-secret pair
const SECRET = 'testsecret';
const kids = [];
let testnet = null;

const tcpEcho = net.createServer((s) => s.pipe(s));
const udpEcho = dgram.createSocket('udp4');
// Delayed echo so the multi-endpoint case can have both local endpoints
// outstanding at once; a per-port single-stream client then misroutes one.
udpEcho.on('message', (m, r) => setTimeout(() => {
  try { udpEcho.send(m, r.port, r.address); } catch {}
}, 120));

function spawnMB(tag, args) {
  const [cmd, cmdArgs] = EXE ? [EXE, args] : [process.execPath, [APP, ...args]];
  const p = spawn(cmd, cmdArgs, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  p.stdout.on('data', (d) => process.stdout.write(`[${tag}] ${String(d).replace(/\r/g, '')}`));
  p.stderr.on('data', (d) => process.stderr.write(`[${tag}!] ${d}`));
  kids.push(p);
  return p;
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function tcpRT(addr, msg, timeout = 1500) {
  return new Promise((resolve) => {
    const s = net.connect(tcpEcho.address().port, addr);
    let got = '';
    const done = (ok) => { try { s.destroy(); } catch {} resolve(ok); };
    const t = setTimeout(() => done(false), timeout);
    s.on('connect', () => s.write(msg));
    s.on('data', (d) => { got += d; if (got === msg) { clearTimeout(t); done(true); } });
    s.on('error', () => { clearTimeout(t); done(false); });
  });
}

function udpRT(addr, msg, timeout = 1500) {
  return new Promise((resolve) => {
    const s = dgram.createSocket('udp4');
    const done = (ok) => { try { s.close(); } catch {} resolve(ok); };
    const t = setTimeout(() => done(false), timeout);
    s.on('message', (d) => { if (String(d) === msg) { clearTimeout(t); done(true); } });
    s.on('error', () => { clearTimeout(t); done(false); });
    s.send(msg, udpEcho.address().port, addr);
  });
}

// One local endpoint sends a tagged burst and collects every reply it receives.
function udpTagged(addr, tag, count = 5, timeout = 900) {
  return new Promise((resolve) => {
    const s = dgram.createSocket('udp4');
    const got = new Set();
    s.on('message', (d) => got.add(String(d)));
    s.on('error', () => {});
    let i = 0;
    const iv = setInterval(() => {
      s.send(tag + '#' + i, udpEcho.address().port, addr);
      if (++i >= count) clearInterval(iv);
    }, 20);
    setTimeout(() => { clearInterval(iv); try { s.close(); } catch {} resolve(got); }, timeout);
  });
}

async function retry(fn, label, tries = 15) {
  for (let i = 0; i < tries; i++) { if (await fn()) { console.log('  PASS ' + label); return true; } await wait(500); }
  console.log('  FAIL ' + label);
  return false;
}

async function cleanup(code) {
  // The packaged launcher owns its descendants through a Windows job.
  for (const k of kids) {
    if (k.exitCode === null) k.kill();
  }
  try { tcpEcho.close(); } catch {}
  try { udpEcho.close(); } catch {}
  if (testnet) { try { await testnet.destroy(); } catch {} }
  console.log('\n=== ' + (code === 0 ? 'ALL TESTS PASSED' : 'TESTS FAILED') + ' ===');
  setTimeout(() => process.exit(code), 300);
}

(async () => {
  const listeners = Promise.all([once(tcpEcho, 'listening'), once(udpEcho, 'listening')]);
  tcpEcho.listen(0, '127.0.0.1');
  udpEcho.bind(0, '127.0.0.1');
  await listeners;
  const ports = `tcp:${tcpEcho.address().port},udp:${udpEcho.address().port}`;
  console.log('spinning up isolated local DHT...');
  testnet = await createTestnet(3);
  const boot = testnet.bootstrap.map((b) => `${b.host}:${b.port}`).join(',');
  console.log('bootstrap: ' + boot + '\n');

  if (EXE) {
    console.log('pre-warming exe extraction...');
    spawnSync(EXE, ['genid'], { windowsHide:true, stdio: 'ignore' });
  }

  const host = spawnMB('host', ['host', ID, '--ports', ports, '--secret', SECRET, '--bootstrap', boot, '--target', '127.0.0.1', '--verbose']);
  let hostReady = false;
  let hostSawClientPing = false;
  host.stdout.on('data', (d) => {
    const s = String(d);
    if (/client connected/.test(s)) hostReady = true;
    if (/CLIENT ping [0-9a-f]+ \d+ \S+/.test(s)) hostSawClientPing = true;
  });
  await wait(EXE ? 4000 : 500); // let the host announce on the DHT before the client looks up

  const client = spawnMB('client', ['client', ID, '--ports', ports, '--secret', SECRET, '--bootstrap', boot, '--bind', '127.0.0.2', '--verbose']);
  let ready = false;
  client.stdout.on('data', (d) => { if (/connected to host/.test(String(d))) ready = true; });

  // The client-side socket can report "connected" before the host has accepted
  // the DHT handshake (it can take a minute on a loaded testnet), so wait for
  // the host marker too before probing.
  const linkDeadline = Date.now() + 150000;
  while (Date.now() < linkDeadline && !(ready && hostReady)) await wait(500);
  console.log(ready && hostReady ? '\nlink established\n' : '\nWARN: no full link marker; testing anyway\n');
  await wait(500);

  const tcpOk = await retry(() => tcpRT('127.0.0.2', 'hello-tcp-' + Date.now()), 'TCP echo through tunnel');
  const udpOk = await retry(() => udpRT('127.0.0.2', 'hello-udp-' + Date.now()), 'UDP echo through tunnel');

  console.log('\ntwo local UDP endpoints on the same port must each get their own replies...');
  const has = (set, tag) => [...set].some((x) => x.startsWith(tag + '#'));
  const [gotA, gotB] = await Promise.all([
    udpTagged('127.0.0.2', 'A'),
    udpTagged('127.0.0.2', 'B'),
  ]);
  const multiOk = has(gotA, 'A') && !has(gotA, 'B') && has(gotB, 'B') && !has(gotB, 'A');
  console.log((multiOk ? '  PASS' : '  FAIL') + ' two UDP endpoints each receive their own echoes');

  console.log('\nhost must measure the client ping over the control stream...');
  const pingDeadline = Date.now() + 20000;
  while (Date.now() < pingDeadline && !hostSawClientPing) await wait(500);
  console.log((hostSawClientPing ? '  PASS' : '  FAIL') + ' host recorded a CLIENT ping');

  const friend = spawnMB('friend', ['client', ID, '--ports', ports, '--secret', SECRET, '--bootstrap', boot, '--bind', '127.0.0.5']);
  // A local listener or outbound socket can precede host acceptance by several reconnects.
  let friendReady = false;
  const lines = createInterface({ input: friend.stdout });
  lines.on('line', line => { if (line.includes('heartbeat ok')) friendReady = true; });
  const friendDeadline = Date.now() + 150000;
  while (!friendReady && friend.exitCode === null && Date.now() < friendDeadline) await wait(500);
  console.log((friendReady ? '  PASS' : '  FAIL') + ' second client completed its handshake');
  const friendsOk = await retry(async () => {
    const replies = await Promise.all(['127.0.0.2', '127.0.0.5'].flatMap(addr => [
      tcpRT(addr, 'tcp-' + addr), udpRT(addr, 'udp-' + addr),
    ]));
    return replies.every(Boolean);
  }, 'two concurrent clients on the same host (TCP and UDP)');

  console.log('\nstarting wrong-secret client (host must reject its streams)...');
  let rejected = false;
  host.stdout.on('data', (d) => { if (/\(bad\/missing secret\)/.test(String(d))) rejected = true; });
  const bad = spawnMB('bad', ['client', ID, '--ports', ports, '--secret', 'WRONG', '--bootstrap', boot, '--bind', '127.0.0.3', '--verbose']);
  let badReady = false;
  let badRejected = false;
  bad.stdout.on('data', (d) => {
    const s2 = String(d);
    if (/connected to host/.test(s2)) badReady = true;
    if (/rejected this invite/.test(s2)) badRejected = true;
  });
  const badDeadline = Date.now() + 120000;
  while (Date.now() < badDeadline && !rejected) {
    if (badReady) tcpRT('127.0.0.3', 'nope-' + Date.now(), 800); // give the host a stream to reject
    await wait(500);
  }
  const blocked = rejected && !(await tcpRT('127.0.0.3', 'should-not-echo-' + Date.now(), 2000));
  console.log((blocked ? '  PASS' : '  FAIL') + ' host rejects streams carrying a bad secret');
  console.log((badRejected ? '  PASS' : '  FAIL') + ' wrong-secret client was told the invite was rejected');

  console.log('\nstarting a NO-SECRET host + client pair (must connect and echo)...');
  const nsHost = spawnMB('ns-host', ['host', NS_ID, '--ports', ports, '--bootstrap', boot, '--target', '127.0.0.1', '--verbose']);
  let nsHostReady = false;
  nsHost.stdout.on('data', (d) => { if (/client connected/.test(String(d))) nsHostReady = true; });
  await wait(EXE ? 4000 : 500); // let the no-secret host announce before its client looks up
  const nsClient = spawnMB('ns-client', ['client', NS_ID, '--ports', ports, '--bootstrap', boot, '--bind', '127.0.0.4', '--verbose']);
  let nsReady = false;
  nsClient.stdout.on('data', (d) => { if (/connected to host/.test(String(d))) nsReady = true; });
  const nsDeadline = Date.now() + 150000;
  while (Date.now() < nsDeadline && !(nsReady && nsHostReady)) await wait(500);
  console.log(nsReady && nsHostReady ? 'no-secret link established' : 'WARN: no full no-secret link marker; testing anyway');
  await wait(500);
  const nsTcpOk = await retry(() => tcpRT('127.0.0.4', 'hello-nosecret-' + Date.now()), 'TCP echo with NO secret');
  const nsUdpOk = await retry(() => udpRT('127.0.0.4', 'hello-nosecret-udp-' + Date.now()), 'UDP echo with NO secret');

  await cleanup(tcpOk && udpOk && multiOk && friendReady && friendsOk && hostSawClientPing && blocked && badRejected && nsTcpOk && nsUdpOk ? 0 : 1);
})();

process.on('SIGINT', () => cleanup(1));
