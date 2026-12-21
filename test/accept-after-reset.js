/*
 * An app connection reset straight after it was made must not stop drachtio
 * accepting the next one (SIP-347). Client::start read the peer's address
 * with the remote_endpoint() that throws, before the next accept was started,
 * so one peer gone by then left drachtio accepting no app connection again.
 *
 * Run from test/, with drachtio built in ../build: node accept-after-reset.js
 */
const test = require('blue-tape');
const net = require('net');
const Srf = require('drachtio-srf');
const {start, stop} = require('./testbed');

/* Connections reset as soon as they are made, all at once, so that some are
   reset before drachtio gets to them. */
const resetBurst = (count) => Promise.all(Array.from({length: count}, () => new Promise((resolve) => {
  const socket = net.connect(9022, '127.0.0.1', () => {
    socket.resetAndDestroy();
    resolve();
  });
  socket.on('error', resolve);
})));

const connectApp = (srf, ms) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`app not connected within ${ms} ms`)), ms);
  srf.on('connect', (err, hostport) => {
    clearTimeout(timer);
    if (err) return reject(err);
    resolve(hostport);
  });
  srf.on('error', () => {});
  srf.connect({host: '127.0.0.1', port: 9022, secret: 'cymru'});
});

test('an app connects after connections reset straight after they were made', {timeout: 30000}, async(t) => {
  await start();
  const srf = new Srf();
  try {
    for (let round = 0; round < 5; round++) await resetBurst(200);
    t.pass('reset 1000 connections as soon as they were made');

    await connectApp(srf, 5000);
    t.pass('then an app connected and authenticated');
  }
  finally {
    try { srf.disconnect(); } catch (err) { /* it never connected */ }
    await stop();
  }
});
