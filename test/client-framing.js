/*
 * How drachtio reads the length-prefixed messages an app sends it (SIP-349).
 * Its read buffer held 12,228 bytes and a full one overwrote its start, so a
 * longer message was never read whole and nothing the app sent after it was
 * handled. A message starting "#" threw an exception read_handler didn't
 * catch, so drachtio stopped reading from that app but kept it connected.
 *
 * Run from test/, with drachtio built in ../build: node client-framing.js
 */
const test = require('blue-tape');
const net = require('net');
const crypto = require('crypto');
const {start, stop} = require('./testbed');

/* A raw connection to drachtio's admin port, speaking its framing */
class RawApp {
  connect() {
    this.replies = [];
    this.closed = false;
    this.buf = Buffer.alloc(0);
    return new Promise((resolve, reject) => {
      this.socket = net.connect(9022, '127.0.0.1', resolve);
      this.socket.on('error', reject);
      this.socket.on('close', () => this.closed = true);
      this.socket.on('data', (data) => {
        this.buf = Buffer.concat([this.buf, data]);
        for (;;) {
          const i = this.buf.indexOf('#');
          if (i <= 0) return;
          const len = Number(this.buf.toString('utf8', 0, i));
          if (this.buf.length < i + 1 + len) return;
          this.replies.push(this.buf.toString('utf8', i + 1, i + 1 + len));
          this.buf = this.buf.subarray(i + 1 + len);
        }
      });
    });
  }

  /* Send one message and wait for drachtio's reply to it */
  async request(text, ms = 2000) {
    const id = crypto.randomUUID();
    const s = `${id}|${text}`;
    this.socket.write(`${Buffer.byteLength(s)}#${s}`);
    const end = Date.now() + ms;
    for (;;) {
      const reply = this.replies.find((r) => r.split('|')[2] === id);
      if (reply) return reply.split('|').slice(3).join('|');
      if (Date.now() > end) throw new Error(`no reply to '${text.slice(0, 40)}' within ${ms} ms`);
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  async waitClosed(ms = 2000) {
    const end = Date.now() + ms;
    while (!this.closed && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
    return this.closed;
  }

  destroy() { this.socket.destroy(); }
}

const authenticated = async(t) => {
  const app = new RawApp();
  await app.connect();
  t.ok((await app.request('authenticate|cymru')).startsWith('OK|'), 'an app authenticates');
  return app;
};

test('a message longer than the read buffer is read whole', {timeout: 30000}, async(t) => {
  await start();
  try {
    const app = await authenticated(t);
    for (const size of [20000, 1024 * 1024]) {
      t.equal(await app.request(`ping|${'x'.repeat(size)}`), 'OK|pong', `a ${size}-byte ping is answered`);
    }
    t.equal(await app.request('ping'), 'OK|pong', 'and a short one after them');
    app.destroy();
  }
  finally {
    await stop();
  }
});

test('messages under the buffer\'s size are read whole when they straddle two reads', {timeout: 30000}, async(t) => {
  await start();
  try {
    const app = await authenticated(t);
    /* 8 KB each, back to back: what's left of one after a read, and the next
       8 KB read, are more than 12,228 bytes */
    const ids = Array.from({length: 200}, (_, n) => `${n}-${'x'.repeat(8000)}`);
    app.socket.write(ids.map((id) => {
      const s = `${id}|ping`;
      return `${Buffer.byteLength(s)}#${s}`;
    }).join(''));
    const end = Date.now() + 5000;
    while (app.replies.length < 1 + ids.length && !app.closed && Date.now() < end) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const pongs = app.replies.filter((r) => r.endsWith('|OK|pong')).length;
    t.equal(pongs, ids.length, `all ${ids.length} 8 KB pings are answered`);
    t.notOk(app.closed, 'and the connection stays up');
    app.destroy();
  }
  finally {
    await stop();
  }
});

test('a missing, zero or too large length drops the connection', {timeout: 30000}, async(t) => {
  await start();
  try {
    for (const [what, data] of [
      ['no length', '#hello'],
      ['a length of 0', '0#'],
      ['a length over 16 MiB', `${16 * 1024 * 1024 + 1}#xxxx`],
      ['a length of 9 digits', '123456789#xxxx'],
      ['a length that is not all digits', '12a#xxxx']
    ]) {
      const app = await authenticated(t);
      app.socket.write(data);
      t.ok(await app.waitClosed(), `${what} ('${data.slice(0, 12)}') drops the connection`);
    }

    const app = await authenticated(t);
    t.equal(await app.request('ping'), 'OK|pong', 'and drachtio still serves a new app');
    app.destroy();
  }
  finally {
    await stop();
  }
});
