/*
 * What drachtio takes from an app before it has authenticated, and from a
 * message with too few fields (SIP-348). route, remove_route, sip and proxy
 * were all carried out without authenticate, and several commands read
 * fields past the end of the message.
 *
 * Run from test/, with drachtio built in ../build: node client-auth.js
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
      if (Date.now() > end) throw new Error(`no reply to '${text}' within ${ms} ms`);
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

/* A fresh app that authenticates and pings: drachtio is still up and serving */
const stillServing = async(t) => {
  const app = new RawApp();
  await app.connect();
  t.ok((await app.request('authenticate|cymru')).startsWith('OK|'), 'a new app still authenticates');
  t.equal(await app.request('ping'), 'OK|pong', 'and gets a pong');
  app.destroy();
};

test('an app that has not authenticated gets nothing but authenticate and ping', {timeout: 30000}, async(t) => {
  await start();
  try {
    const app = new RawApp();
    await app.connect();
    t.equal(await app.request('ping'), 'OK|pong', 'ping is answered before authenticate');
    t.equal(await app.request('route|invite'), 'NO|not authenticated', 'route is refused before authenticate');
    t.ok(await app.waitClosed(), 'and the connection is closed');

    for (const command of ['remove_route|invite', 'sip||\r\nOPTIONS sip:127.0.0.1:5999 SIP/2.0\r\n\r\n',
      'proxy|txn|||serial|||sip:127.0.0.1:5090']) {
      const other = new RawApp();
      await other.connect();
      t.equal(await other.request(command), 'NO|not authenticated', `${command.split('|')[0]} is refused before authenticate`);
      other.destroy();
    }

    const good = new RawApp();
    await good.connect();
    t.equal(await good.request('authenticate|wrong'), 'NO|incorrect secret', 'a wrong secret is still refused');
    good.destroy();

    await stillServing(t);
  }
  finally {
    await stop();
  }
});

test('a message with too few fields is refused, not read past its end', {timeout: 30000}, async(t) => {
  await start();
  try {
    const before = new RawApp();
    await before.connect();
    t.equal(await before.request('authenticate'), 'NO|Invalid authenticate request: secret missing',
      'authenticate without a secret');
    before.destroy();

    for (const [command, reply] of [
      ['route', 'NO|Invalid route request: verb missing'],
      ['remove_route', 'NO|Invalid remove route request: verb missing'],
      ['sip', 'NO|Invalid sip request: not enough information provided'],
      ['sip|txn', 'NO|Invalid sip request: not enough information provided'],
      ['proxy|txn|remainInDialog|fullResponse', 'NO|Invalid proxy request: not enough information provided'],
      ['proxy|txn|||serial|1s|', 'NO|Invalid proxy request: not enough information provided']
    ]) {
      const app = new RawApp();
      await app.connect();
      t.ok((await app.request('authenticate|cymru')).startsWith('OK|'), `authenticated, to send '${command}'`);
      t.equal(await app.request(command), reply, `'${command}' is refused`);
      app.destroy();
    }

    await stillServing(t);
  }
  finally {
    await stop();
  }
});
