'use strict';
// Datagram framing helpers shared by every tunnel mode.
//
// UDP frames on a mux stream are [uint16 BE length][payload]. The deframer
// reassembles frames across arbitrary chunk boundaries; the sender bounds
// memory with a drop-oldest queue and coalesces datagrams into batches so a
// busy stream costs one mux write per batch instead of one per packet.

const EMPTY = Buffer.alloc(0);

class FrameDeframer {
  constructor(onDatagram, opts = {}) {
    this.onDatagram = onDatagram;
    this.maxDatagram = opts.maxDatagram == null ? 65507 : opts.maxDatagram;
    this.buf = EMPTY;
    this.off = 0;
    this.invalid = 0;
  }

  push(chunk) {
    if (!chunk || !chunk.length) return;
    let buf;
    if (this.off >= this.buf.length) {
      buf = chunk;
      this.off = 0;
    } else if (this.off > 0) {
      buf = Buffer.concat([this.buf.subarray(this.off), chunk]);
      this.off = 0;
    } else {
      buf = Buffer.concat([this.buf, chunk]);
    }

    let off = this.off;
    while (buf.length - off >= 2) {
      const len = buf.readUInt16BE(off);
      if (len > this.maxDatagram) {
        this.invalid++;
        this.buf = EMPTY;
        this.off = 0;
        return;
      }
      if (buf.length - off < 2 + len) break;
      const datagram = buf.subarray(off + 2, off + 2 + len);
      off += 2 + len;
      this.onDatagram(datagram);
    }

    if (off >= buf.length) {
      this.buf = EMPTY;
      this.off = 0;
    } else {
      this.buf = buf;
      this.off = off;
    }
  }
}

class DatagramSender {
  constructor(stream, opts = {}) {
    this.stream = stream;
    this.maxBytes = opts.maxBytes == null ? 262144 : opts.maxBytes;
    this.maxPackets = opts.maxPackets == null ? 256 : opts.maxPackets;
    this.batchBytes = opts.batchBytes == null ? 16384 : opts.batchBytes;
    this.batchPackets = opts.batchPackets == null ? 64 : opts.batchPackets;
    this.onDrop = typeof opts.onDrop === 'function' ? opts.onDrop : () => {};
    this.queue = [];
    this.head = 0;
    this.queuedBytes = 0;
    this.sent = 0;
    this.batches = 0;
    this.dropped = 0;
    this.bytesDropped = 0;
    this.scheduled = false;
    this.blocked = false;
    this.closed = false;
    this._onDrain = () => {
      this.blocked = false;
      this._schedule();
    };
    this.stream.on('drain', this._onDrain);
    this.stream.on('close', () => this.close());
  }

  send(buf) {
    if (this.closed) return false;
    if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf);
    if (buf.length > this.maxBytes) {
      this.dropped++;
      this.bytesDropped += buf.length + 2;
      this.onDrop(1);
      return false;
    }
    this.queue.push(buf);
    this.queuedBytes += buf.length;
    let dropped = 0;
    while (
      this.queue.length - this.head > 0 &&
      (this.queuedBytes > this.maxBytes || this.queue.length - this.head > this.maxPackets)
    ) {
      const old = this.queue[this.head++];
      this.queuedBytes -= old.length;
      this.dropped++;
      this.bytesDropped += old.length + 2;
      dropped++;
    }
    if (this.head > 1024) {
      this.queue = this.queue.slice(this.head);
      this.head = 0;
    }
    if (dropped) this.onDrop(dropped);
    this._schedule();
    return true;
  }

  _schedule() {
    if (this.closed || this.blocked || this.scheduled) return;
    if (this.head >= this.queue.length) return;
    this.scheduled = true;
    setImmediate(() => {
      this.scheduled = false;
      this._flush();
    });
  }

  _flush() {
    if (this.closed || this.blocked) return;
    if (this.head >= this.queue.length) return;

    let n = 0;
    let bytes = 0;
    let i = this.head;
    while (i < this.queue.length && n < this.batchPackets) {
      const len = this.queue[i].length;
      if (n > 0 && bytes + 2 + len > this.batchBytes) break;
      bytes += 2 + len;
      n++;
      i++;
    }

    const out = Buffer.allocUnsafe(bytes);
    let off = 0;
    for (let k = this.head; k < this.head + n; k++) {
      const b = this.queue[k];
      out.writeUInt16BE(b.length, off);
      b.copy(out, off + 2);
      off += 2 + b.length;
      this.queuedBytes -= b.length;
    }
    this.head += n;
    if (this.head >= this.queue.length) {
      this.queue = [];
      this.head = 0;
    }
    this.sent += n;
    this.batches++;

    let ok;
    try {
      ok = this.stream.write(out);
    } catch (e) {
      this.close();
      return;
    }
    if (!ok) {
      this.blocked = true;
      return;
    }
    if (this.head < this.queue.length) this._schedule();
  }

  stats() {
    return {
      sent: this.sent,
      batches: this.batches,
      dropped: this.dropped,
      bytesDropped: this.bytesDropped,
      queued: this.queue.length - this.head,
      queuedBytes: this.queuedBytes,
    };
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.queue = [];
    this.head = 0;
    this.queuedBytes = 0;
    try { this.stream.removeListener('drain', this._onDrain); } catch {}
  }
}

class StreamLimiter {
  constructor(opts = {}) {
    this.maxTotal = opts.maxTotal == null ? 256 : opts.maxTotal;
    this.maxUdp = opts.maxUdp == null ? 128 : opts.maxUdp;
    this.maxUdpPerService = opts.maxUdpPerService == null ? 64 : opts.maxUdpPerService;
    this.totalCount = 0;
    this.udpCount = 0;
    this.perService = new Map();
  }

  get total() {
    return this.totalCount;
  }

  acquire(proto, key) {
    if (this.totalCount >= this.maxTotal) return false;
    if (proto === 'udp') {
      if (this.udpCount >= this.maxUdp) return false;
      const n = this.perService.get(key) || 0;
      if (n >= this.maxUdpPerService) return false;
      this.perService.set(key, n + 1);
      this.udpCount++;
    }
    this.totalCount++;
    return true;
  }

  release(proto, key) {
    if (this.totalCount > 0) this.totalCount--;
    if (proto !== 'udp') return;
    if (this.udpCount > 0) this.udpCount--;
    const n = this.perService.get(key) || 0;
    if (n <= 1) this.perService.delete(key);
    else this.perService.set(key, n - 1);
  }
}

// Counts every mux stream a remote opens, before it has sent a header, so a
// peer cannot park unlimited header-less streams or control streams.
class StreamGate {
  constructor(opts = {}) {
    this.maxStreams = opts.maxStreams == null ? 256 : opts.maxStreams;
    this.maxCtl = opts.maxCtl == null ? 2 : opts.maxCtl;
    this.live = 0;
    this.ctl = 0;
  }

  admit() {
    if (this.live >= this.maxStreams) return false;
    this.live++;
    return true;
  }

  release() {
    if (this.live > 0) this.live--;
  }

  admitCtl() {
    if (this.ctl >= this.maxCtl) return false;
    this.ctl++;
    return true;
  }

  releaseCtl() {
    if (this.ctl > 0) this.ctl--;
  }
}

// One UDP mux stream per local (address:port) endpoint. Replies are returned to
// the exact endpoint that sent, and any traffic in either direction keeps the
// endpoint alive so a one-way receive flow does not expire mid-session.
class UdpEndpointMap {
  constructor(opts = {}) {
    if (typeof opts.openStream !== 'function') throw new Error('UdpEndpointMap needs openStream');
    this.openStream = opts.openStream;
    this.onReply = typeof opts.onReply === 'function' ? opts.onReply : () => {};
    this.onDrop = typeof opts.onDrop === 'function' ? opts.onDrop : () => {};
    this.idleMs = opts.idleMs == null ? 60000 : opts.idleMs;
    this.max = opts.max == null ? 64 : opts.max;
    this.sweepMs = opts.sweepMs == null ? 15000 : opts.sweepMs;
    this.senderOpts = opts.senderOpts || {};
    this.entries = new Map();
    this.closed = false;
    this.timer = setInterval(() => this.sweep(), this.sweepMs);
    if (this.timer.unref) this.timer.unref();
  }

  localDatagram(key, msg) {
    if (this.closed) return;
    let e = this.entries.get(key);
    if (!e) {
      const stream = this.openStream();
      if (!stream) return;
      if (this.entries.size >= this.max) this._evictLru();
      e = { key, stream, lastSeen: Date.now(), sender: null, deframer: null };
      e.sender = new DatagramSender(stream, {
        ...this.senderOpts,
        onDrop: (n) => this.onDrop(n),
      });
      e.deframer = new FrameDeframer((dg) => {
        if (this.closed) return;
        e.lastSeen = Date.now();
        this.onReply(dg, e.key);
      });
      stream.on('data', (chunk) => {
        e.deframer.push(chunk);
        if (e.deframer.invalid) this._remove(key, e);
      });
      stream.on('error', () => {});
      stream.on('close', () => this._remove(key, e));
      stream.on('end', () => this._remove(key, e));
      this.entries.set(key, e);
    }
    e.lastSeen = Date.now();
    e.sender.send(msg);
  }

  sweep() {
    if (this.closed) return;
    const now = Date.now();
    for (const [key, e] of this.entries) {
      if (now - e.lastSeen >= this.idleMs) this._remove(key, e);
    }
  }

  _remove(key, e) {
    if (this.entries.get(key) !== e) return;
    this.entries.delete(key);
    try { e.sender.close(); } catch {}
    try { e.stream.destroy(); } catch {}
  }

  _evictLru() {
    let oldestKey = null;
    let oldest = null;
    for (const [key, e] of this.entries) {
      if (!oldest || e.lastSeen < oldest.lastSeen) {
        oldest = e;
        oldestKey = key;
      }
    }
    if (oldest) this._remove(oldestKey, oldest);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    for (const [key, e] of this.entries) this._remove(key, e);
  }
}

module.exports = { FrameDeframer, DatagramSender, StreamLimiter, StreamGate, UdpEndpointMap };
