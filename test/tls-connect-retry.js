/*
 * When drachtio's outbound TLS connection to an app fails on the first address
 * its name resolves to, it must try the next one (SIP-352). The connect handler
 * logged the failed address with the remote_endpoint() that throws, which it
 * does on a socket that is not connected, so the next address was never tried,
 * and nothing ever answered the request waiting on the connection.
 *
 * Needs a name that resolves to two addresses (in the test container, the lines
 * "127.0.0.1 sip352-two-addresses.test" and "127.0.0.2 sip352-two-addresses.test"
 * in /etc/hosts). The app listens on the second address the resolver returns,
 * so nothing is listening on the first.
 *
 * Run from test/, with drachtio built in ../build: node tls-connect-retry.js
 */
const test = require('blue-tape');
const dgram = require('dgram');
const dns = require('dns').promises;
const fs = require('fs');
const Uas = require('./scripts/uas');
const {start, stop} = require('./testbed');

const NAME = 'sip352-two-addresses.test';

/* the sockets of the app and of the drachtio testbed would hold the process open */
test.onFinish(() => process.exit(0));

const invite = (callId) => [
  `INVITE sip:outbound@127.0.0.1:5090 SIP/2.0`,
  `Via: SIP/2.0/UDP 127.0.0.1:5199;branch=z9hG4bK${callId}`,
  `From: <sip:tester@127.0.0.1:5199>;tag=${callId}`,
  `To: <sip:outbound@127.0.0.1:5090>`,
  `Call-ID: ${callId}`,
  `CSeq: 1 INVITE`,
  `Contact: <sip:tester@127.0.0.1:5199>`,
  `Max-Forwards: 70`,
  `Content-Length: 0`,
  '', ''].join('\r\n');

/* Sends an INVITE, and resolves with the status of each response until ms pass */
const sendInvite = (ms) => new Promise((resolve) => {
  const statuses = [];
  const sock = dgram.createSocket('udp4');
  sock.on('message', (msg) => {
    const status = /^SIP\/2.0 (\d+)/.exec(msg.toString());
    if (status) statuses.push(parseInt(status[1]));
  });
  sock.bind(5199, '127.0.0.1', () => {
    sock.send(invite(`sip352-${Date.now()}`), 5090, '127.0.0.1');
    setTimeout(() => { sock.close(); resolve(statuses); }, ms);
  });
});

test('an app is reached on the second address when the first refuses the TLS connection', {timeout: 30000}, async(t) => {
  const addresses = (await dns.lookup(NAME, {all: true})).map((a) => a.address);
  t.equal(addresses.length, 2, `${NAME} resolves to two addresses (${addresses.join(', ')})`);

  const uas = new Uas();
  try {
    await start('./drachtio.conf-two-addresses.xml', [], true);
    await new Promise((resolve) => uas.srf.listen({
      host: addresses[1],
      port: 3044,
      secret: 'cymru',
      tls: {
        key: fs.readFileSync('./tls/server.key'),
        cert: fs.readFileSync('./tls/server.crt'),
        rejectUnauthorized: false
      }
    }, resolve));
    uas.accept();

    const statuses = await sendInvite(3000);
    t.equal(uas.calls, 1, 'the app got the request');
    t.ok(statuses.includes(200), `and answered it (responses seen: ${statuses.join(', ')})`);
  }
  finally {
    try { uas.disconnect(); } catch (err) { /* nothing connected */ }
    await stop();
  }
});
