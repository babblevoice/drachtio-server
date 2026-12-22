/*
 * When a request is routed to an app over an outbound connection (a "route"
 * action with a uri, or a tcp:// or tls:// request handler), every way that
 * connection can fail must give the request a final 480, as a connection
 * that is refused does (SIP-352). Before, a name that did not resolve got a
 * 500, and a uri with no port, a TLS handshake that failed, or an app that
 * closed the connection or gave the wrong secret before it authenticated, got
 * no final response.
 *
 * The routes come from an HTTP request handler in this file, chosen by the
 * user part of the request uri.
 *
 * Run from test/, with drachtio built in ../build: node outbound-connection-failures.js
 */
const test = require('blue-tape');
const dgram = require('dgram');
const http = require('http');
const net = require('net');
const url = require('url');
const Uas = require('./scripts/uas');
const {start, stop} = require('./testbed');

const ROUTER_PORT = 3046;
const CLOSES_PORT = 3047;
const NOT_TLS_PORT = 3048;
const REFUSED_PORT = 3049;
const APP_PORT = 3050;
const WRONG_SECRET_PORT = 3051;
const UAC_PORT = 5199;

/* the sockets of the app and of the drachtio testbed would hold the process open */
test.onFinish(() => process.exit(0));

const routes = {
  'refused': `127.0.0.1:${REFUSED_PORT};transport=tcp`,
  'unresolvable-tcp': `sip352-unresolvable.invalid:${REFUSED_PORT};transport=tcp`,
  'unresolvable-tls': `sip352-unresolvable.invalid:${REFUSED_PORT};transport=tls`,
  'no-port': '127.0.0.1;transport=tcp',
  'not-tls': `127.0.0.1:${NOT_TLS_PORT};transport=tls`,
  'closes': `127.0.0.1:${CLOSES_PORT};transport=tcp`,
  'wrong-secret': `127.0.0.1:${WRONG_SECRET_PORT};transport=tcp`,
  'app': `127.0.0.1:${APP_PORT};transport=tcp`,
};

const listen = (server, port) => new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));

/* drachtio's request handler: routes each request by the user part of its uri */
const router = http.createServer((req, res) => {
  const {uriUser} = url.parse(req.url, true).query;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(routes[uriUser] ?
    {action: 'route', data: {uri: routes[uriUser]}} :
    {action: 'reject', data: {status: 404}}));
});

/* an app that takes the connection and closes it before it authenticates */
const closes = net.createServer((sock) => sock.destroy());

/* something that is not a TLS server: it answers the client hello with plain text */
const notTls = net.createServer((sock) => sock.end('this is not tls\r\n'));

/* one UAC socket for every case, its responses told apart by Call-ID */
const uac = dgram.createSocket('udp4');
const waiting = new Map();
uac.on('message', (msg) => {
  const text = msg.toString();
  const status = /^SIP\/2.0 (\d+)/.exec(text);
  const callId = /^Call-ID:\s*(.+)$/mi.exec(text);
  if (!status || !callId) return;
  const call = waiting.get(callId[1].trim());
  if (!call) return;
  const code = parseInt(status[1]);
  call.statuses.push(code);
  if (code >= 200 && code < 300) return call.done();
  if (code >= 300) {
    /* acknowledge a failure, so drachtio stops sending it again */
    const to = /^To:\s*(.+)$/mi.exec(text)[1].trim();
    uac.send(request('ACK', call.user, call.callId, to), 5090, '127.0.0.1');
    call.done();
  }
});

const request = (method, user, callId, to) => [
  `${method} sip:${user}@127.0.0.1:5090 SIP/2.0`,
  `Via: SIP/2.0/UDP 127.0.0.1:${UAC_PORT};branch=z9hG4bK${callId}`,
  `From: <sip:tester@127.0.0.1:${UAC_PORT}>;tag=${callId}`,
  `To: ${to || `<sip:${user}@127.0.0.1:5090>`}`,
  `Call-ID: ${callId}`,
  `CSeq: 1 ${method}`,
  `Contact: <sip:tester@127.0.0.1:${UAC_PORT}>`,
  'Max-Forwards: 70',
  'Content-Length: 0',
  '', ''].join('\r\n');

/* Sends an INVITE to user, and resolves with the status of each response, once a final one comes or ms pass */
const sendInvite = (user, ms = 5000) => new Promise((resolve) => {
  const callId = `sip352-${user}-${Date.now()}`;
  const call = {user, callId, statuses: []};
  const timer = setTimeout(() => call.done(), ms);
  call.done = () => {
    clearTimeout(timer);
    waiting.delete(callId);
    resolve(call.statuses);
  };
  waiting.set(callId, call);
  uac.send(request('INVITE', user, callId), 5090, '127.0.0.1');
});

const finalOf = (statuses) => statuses.find((s) => s >= 200);

const app = new Uas();
const wrongSecret = new Uas();

test('setup', async(t) => {
  await listen(router, ROUTER_PORT);
  await listen(closes, CLOSES_PORT);
  await listen(notTls, NOT_TLS_PORT);
  await new Promise((resolve) => uac.bind(UAC_PORT, '127.0.0.1', resolve));
  await start('./drachtio.conf-outbound-failures.xml');
  await new Promise((resolve) => app.srf.listen({host: '127.0.0.1', port: APP_PORT, secret: 'cymru'}, resolve));
  app.accept();
  await new Promise((resolve) => wrongSecret.srf.listen({host: '127.0.0.1', port: WRONG_SECRET_PORT, secret: 'not-the-secret'}, resolve));
  wrongSecret.accept();
  t.pass('router, servers, app and drachtio are up');
});

test('a request to an app that answers is routed to it', async(t) => {
  const statuses = await sendInvite('app');
  t.equal(app.calls, 1, 'the app got the request');
  t.equal(finalOf(statuses), 200, `and answered it (responses seen: ${statuses.join(', ')})`);
});

test('a request to an app that refuses the connection gets a 480', async(t) => {
  const statuses = await sendInvite('refused');
  t.equal(finalOf(statuses), 480, `responses seen: ${statuses.join(', ')}`);
});

test('a request to an app whose name does not resolve gets a 480, over tcp', async(t) => {
  const statuses = await sendInvite('unresolvable-tcp');
  t.equal(finalOf(statuses), 480, `responses seen: ${statuses.join(', ')}`);
});

test('a request to an app whose name does not resolve gets a 480, over tls', async(t) => {
  const statuses = await sendInvite('unresolvable-tls');
  t.equal(finalOf(statuses), 480, `responses seen: ${statuses.join(', ')}`);
});

test('a request routed to a uri with no port gets a 480', async(t) => {
  const statuses = await sendInvite('no-port');
  t.equal(finalOf(statuses), 480, `responses seen: ${statuses.join(', ')}`);
});

test('a request to an app whose TLS handshake fails gets a 480', async(t) => {
  const statuses = await sendInvite('not-tls');
  t.equal(finalOf(statuses), 480, `responses seen: ${statuses.join(', ')}`);
});

test('a request to an app that closes the connection before it authenticates gets a 480', async(t) => {
  const statuses = await sendInvite('closes');
  t.equal(finalOf(statuses), 480, `responses seen: ${statuses.join(', ')}`);
});

test('a request to an app that gives the wrong secret gets a 480', async(t) => {
  const statuses = await sendInvite('wrong-secret');
  t.equal(wrongSecret.calls, 0, 'the app did not get the request');
  t.equal(finalOf(statuses), 480, `responses seen: ${statuses.join(', ')}`);
});

test('teardown', async(t) => {
  for (const uas of [app, wrongSecret]) {
    try { uas.disconnect(); } catch (err) { /* nothing connected */ }
  }
  await stop();
  t.pass('stopped');
});
