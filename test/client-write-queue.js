/*
 * An app that stays connected but stops reading what drachtio sends it
 * (SIP-78). drachtio queues each client's messages to write them one at a
 * time; without a limit, the queue for such an app grew until drachtio ran
 * out of memory. Past 64 MiB waiting, drachtio now closes the connection.
 *
 * Run from test/, with drachtio built in ../build: node client-write-queue.js
 */
const test = require('blue-tape');
const net = require('net');
const crypto = require('crypto');
const {start, stop} = require('./testbed');

/* A raw connection to drachtio's admin port that counts drachtio's replies */
const connect = () => new Promise((resolve, reject) => {
  const app = {replies: 0, closed: false, buf: Buffer.alloc(0)};
  app.socket = net.connect(9022, '127.0.0.1', () => resolve(app));
  app.socket.on('error', (err) => {
    app.error = err;
    if (!app.socket.connecting) return;
    reject(err);
  });
  app.socket.on('close', () => app.closed = true);
  app.socket.on('data', (data) => {
    app.buf = Buffer.concat([app.buf, data]);
    for (;;) {
      const i = app.buf.indexOf('#');
      if (i <= 0) return;
      const len = Number(app.buf.toString('utf8', 0, i));
      if (app.buf.length < i + 1 + len) return;
      app.replies++;
      app.buf = app.buf.subarray(i + 1 + len);
    }
  });
});

const frame = (s) => `${Buffer.byteLength(s)}#${s}`;

const until = async(fn, ms) => {
  const end = Date.now() + ms;
  while (!fn() && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
  return fn();
};

test('an app that stops reading is dropped once 64 MiB waits for it', {timeout: 60000}, async(t) => {
  await start();
  try {
    const app = await connect();
    app.socket.write(frame(`${crypto.randomUUID()}|authenticate|cymru`));
    t.ok(await until(() => app.replies === 1, 2000), 'an app authenticates');

    /* Stop reading, and send pings whose ids drachtio sends back: each pong is
       about 3 KB, so 32,000 of them are 96 MB, more than drachtio will hold.
       (Under 4 KB, as drachtio's read buffer can lose part of a longer message
       that straddles two reads.) */
    app.socket.pause();
    const id = 'x'.repeat(3000);
    let sent = 0;
    while (sent < 32000 && !app.error && !app.closed) {
      const batch = Array.from({length: 200}, () => frame(`${id}|ping`)).join('');
      await new Promise((resolve) => app.socket.write(batch, resolve));
      sent += 200;
    }
    t.pass(`sent ${sent} pings without reading a reply${app.error ? ` (then ${app.error.code})` : ''}`);

    /* Read what drachtio sent before it gave up on us */
    app.socket.resume();
    t.ok(await until(() => app.closed, 10000), 'drachtio closed the connection');
    t.ok(app.replies < sent, `and sent fewer pongs (${app.replies - 1}) than there were pings`);

    const other = await connect();
    other.socket.write(frame(`${crypto.randomUUID()}|authenticate|cymru`));
    t.ok(await until(() => other.replies === 1, 2000), 'a new app still authenticates');
    other.socket.destroy();
  }
  finally {
    await stop();
  }
});
