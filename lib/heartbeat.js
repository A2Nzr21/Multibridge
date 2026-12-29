'use strict';
// Application-level liveness for a tunnel connection.
//
// The initiator opens one reserved `ctl` mux stream per connection and sends
// PING lines; the peer answers with PONG. A stale PONG for longer than the
// deadline is a dead link: the caller destroys the swarm socket so Hyperswarm
// re-dials. A peer that rejects the stream (older build) simply disables the
// heartbeat without touching any data stream.

// Line format (both directions): PING <seq> <ms> <encoded-name>, answered by
// PONG <seq> <ms>. Either side may send PING on the same control stream, so a
// host can measure its own RTT to each client and learn its PC name.

function encodeName(value) {
  return encodeURIComponent(value || '-');
}

function decodeName(value) {
  if (!value || value === '-') return '';
  try { return decodeURIComponent(value); } catch { return ''; }
}

function attachHeartbeat(opts = {}) {
  const openControl = opts.openControl;
  const intervalMs = opts.intervalMs == null ? 5000 : opts.intervalMs;
  const timeoutMs = opts.timeoutMs == null ? 15000 : opts.timeoutMs;
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const onDead = typeof opts.onDead === 'function' ? opts.onDead : () => {};
  const onRtt = typeof opts.onRtt === 'function' ? opts.onRtt : () => {};
  const onDisabled = typeof opts.onDisabled === 'function' ? opts.onDisabled : () => {};
  const onRejected = typeof opts.onRejected === 'function' ? opts.onRejected : () => {};
  const onPeerName = typeof opts.onPeerName === 'function' ? opts.onPeerName : () => {};
  const name = opts.name || '';

  let peerName = '';
  let rejected = false;

  let stopped = false;
  let disabled = false;
  let stream = null;
  let dataHandler = null;
  let buf = '';
  let seq = 0;
  let pingBlocked = false;
  let everPong = false;
  let firstPong = false;
  let lastPong = Date.now();
  let reopenTimer = null;
  let reopenAt = 0;

  const timer = setInterval(tick, intervalMs);
  if (timer.unref) timer.unref();

  function stop() {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    if (reopenTimer) clearTimeout(reopenTimer);
    reopenTimer = null;
    detach();
  }

  function detach() {
    if (stream && dataHandler) {
      try { stream.removeListener('data', dataHandler); } catch {}
    }
    stream = null;
    dataHandler = null;
  }

  function dead() {
    if (stopped) return;
    stop();
    onDead();
  }

  function onLine(line) {
    if (line.startsWith('DENY ')) {
      if (!rejected) {
        rejected = true;
        onRejected(line.slice(5).trim() || 'auth');
      }
      return;
    }
    if (line.startsWith('PONG ')) {
      const parts = line.split(' ');
      const sent = parseInt(parts[2], 10);
      everPong = true;
      lastPong = Date.now();
      if (Number.isFinite(sent)) {
        const ms = Math.max(0, lastPong - sent);
        onRtt(ms);
        if (!firstPong) {
          firstPong = true;
          log('heartbeat ok (rtt ' + ms + 'ms)');
        }
      }
      return;
    }
    if (line.startsWith('PING ')) {
      const parts = line.split(' ');
      if (stream && !stream.destroyed && !pingBlocked) {
        try {
          const ok = stream.write('PONG ' + (parts[1] || '0') + ' ' + (parts[2] || '0') + '\n');
          if (ok === false) pingBlocked = true;
        } catch {}
      }
      const seen = decodeName(parts[3]);
      if (seen && seen !== peerName) {
        peerName = seen;
        onPeerName(seen);
      }
    }
  }

  function sendPing() {
    if (stopped || !stream || stream.destroyed || pingBlocked) return;
    try {
      const ok = stream.write('PING ' + (++seq) + ' ' + Date.now() + ' ' + encodeName(name) + '\n');
      if (ok === false) pingBlocked = true;
    } catch {}
  }

  function onClose() {
    if (stopped) return;
    detach();
    if (!everPong) {
      disabled = true;
      stop();
      if (rejected) {
        log('control stream rejected - heartbeat disabled for this peer');
        return;
      }
      log('control stream closed before first pong - heartbeat disabled for this peer');
      onDisabled();
      return;
    }
    const now = Date.now();
    if (now < reopenAt) return;
    reopenAt = now + intervalMs;
    reopenTimer = setTimeout(() => {
      reopenTimer = null;
      if (!stopped) open();
    }, intervalMs);
    if (reopenTimer.unref) reopenTimer.unref();
  }

  function attach(s) {
    stream = s;
    buf = '';
    dataHandler = (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) onLine(line);
      }
      if (buf.length > 512) buf = '';
    };
    s.on('data', dataHandler);
    s.on('error', () => {});
    s.on('drain', () => { pingBlocked = false; });
    s.once('close', onClose);
    s.once('end', onClose);
    sendPing();
  }

  function open() {
    if (stopped || disabled) return;
    let s = null;
    try {
      s = openControl();
    } catch (e) {
      s = null;
    }
    if (!s) return;
    attach(s);
  }

  function tick() {
    if (stopped) return;
    const now = Date.now();
    if (now - lastPong > timeoutMs) {
      dead();
      return;
    }
    if (!stream && !reopenTimer && everPong) {
      open();
      return;
    }
    if (stream) sendPing();
  }

  open();
  return {
    stop,
    get disabled() { return disabled; },
  };
}

// Answer PING lines on a reserved control stream, and optionally send our own
// PINGs on the same stream so the host measures each client's RTT too.
function serveControl(stream, opts = {}) {
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const onRtt = typeof opts.onRtt === 'function' ? opts.onRtt : () => {};
  const onPeerName = typeof opts.onPeerName === 'function' ? opts.onPeerName : () => {};
  const intervalMs = opts.intervalMs == null ? 5000 : opts.intervalMs;
  const name = opts.name || '';
  let buf = '';
  let blocked = false;
  let stopped = false;
  let peerName = '';
  let seq = 0;
  let pingTimer = null;

  function send(text) {
    if (stopped || stream.destroyed || blocked) return;
    try {
      if (stream.write(text) === false) blocked = true;
    } catch {}
  }

  function sendPing() {
    send('PING ' + (++seq) + ' ' + Date.now() + ' ' + encodeName(name) + '\n');
  }

  function onDrain() { blocked = false; }

  function onData(chunk) {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      if (line.startsWith('PING ')) {
        const parts = line.split(' ');
        send('PONG ' + (parts[1] || '0') + ' ' + (parts[2] || '0') + '\n');
        const seen = decodeName(parts[3]);
        if (seen && seen !== peerName) {
          peerName = seen;
          onPeerName(seen);
        }
      } else if (line.startsWith('PONG ')) {
        const parts = line.split(' ');
        const sent = parseInt(parts[2], 10);
        if (Number.isFinite(sent)) onRtt(Math.max(0, Date.now() - sent));
      } else {
        log('control: ignoring "' + line.slice(0, 64) + '"');
      }
    }
    if (buf.length > 512) buf = '';
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    if (pingTimer) clearInterval(pingTimer);
    pingTimer = null;
    try { stream.removeListener('data', onData); } catch {}
    try { stream.removeListener('drain', onDrain); } catch {}
    try { stream.removeListener('close', stop); } catch {}
    try { stream.removeListener('end', stop); } catch {}
  }

  stream.on('data', onData);
  stream.on('error', () => {});
  stream.on('drain', onDrain);
  stream.once('close', stop);
  stream.once('end', stop);
  if (opts.initial && opts.initial.length) onData(opts.initial);
  if (opts.ping) {
    pingTimer = setInterval(sendPing, intervalMs);
    if (pingTimer.unref) pingTimer.unref();
    sendPing();
  }
  return { stop };
}

module.exports = { attachHeartbeat, serveControl };
