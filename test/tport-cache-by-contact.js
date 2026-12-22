/*
 * A request an app sends to a Contact goes down a client's connection only
 * when it is that client's Contact.
 *
 * After a 2xx to a REGISTER (or a SUBSCRIBE) that came in over TCP, drachtio
 * keeps the connection, so that requests the app sends to that Contact later
 * can reach the client down it. The connection was found by the Contact's user
 * and host alone, so an INVITE to another client on the same host, at another
 * port and with transport=udp, went down the first client's connection: to the
 * wrong client while it was open, and a 410 Gone made by drachtio once it had
 * closed.
 *
 * Run from test/, with drachtio built in ../build: node tport-cache-by-contact.js
 */
const test = require('blue-tape');
const net = require('net');
const dgram = require('dgram');
const crypto = require('crypto');
const Srf = require('drachtio-srf');
const {start, stop} = require('./testbed');

const HOST = '127.0.0.1';
const SIP_PORT = 5090;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const rnd = () => crypto.randomBytes(6).toString('hex');
const firstLine = (msg) => msg.split('\r\n')[0];
const header = (msg, name) => {
  const m = msg.match(new RegExp(`^${name}\\s*:\\s*(.*)$`, 'im'));
  return m ? m[1].trim() : undefined;
};

/* split a stream into SIP messages by Content-Length */
const framer = (onMsg) => {
  let buf = Buffer.alloc(0);
  return (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) return;
      const m = buf.slice(0, end).toString().match(/^content-length\s*:\s*(\d+)/im);
      const len = m ? parseInt(m[1]) : 0;
      if (buf.length < end + 4 + len) return;
      onMsg(buf.slice(0, end + 4 + len).toString());
      buf = buf.slice(end + 4 + len);
    }
  };
};

/* a client answers an INVITE it is sent with 486, so that the app sees where it went */
const busy = (msg) => {
  let to = header(msg, 'to');
  if (!/;tag=/.test(to)) to += `;tag=${rnd()}`;
  return [
    'SIP/2.0 486 Busy Here',
    ...msg.split('\r\n').filter((l) => /^via\s*:/i.test(l)),
    `From: ${header(msg, 'from')}`,
    `To: ${to}`,
    `Call-ID: ${header(msg, 'call-id')}`,
    `CSeq: ${header(msg, 'cseq')}`,
    'Content-Length: 0', '', ''
  ].join('\r\n');
};

class TcpClient {
  constructor() { this.invites = []; this.responses = []; }
  async connect() {
    this.sock = net.connect(SIP_PORT, HOST);
    await new Promise((resolve, reject) => {
      this.sock.once('connect', resolve);
      this.sock.once('error', reject);
    });
    this.port = this.sock.localPort;
    this.sock.on('error', () => {});
    this.sock.on('data', framer((msg) => {
      if (msg.startsWith('SIP/2.0')) return this.responses.push(msg);
      if (msg.startsWith('INVITE')) {
        this.invites.push(msg);
        this.sock.write(busy(msg));
      }
    }));
  }
  /* register over this connection with the Contact given */
  async register(contact) {
    this.sock.write([
      `REGISTER sip:${HOST}:${SIP_PORT} SIP/2.0`,
      `Via: SIP/2.0/TCP ${HOST}:${this.port};branch=z9hG4bK${rnd()};rport`,
      'Max-Forwards: 70',
      `From: <sip:${rnd()}@example.test>;tag=${rnd()}`,
      `To: <sip:${rnd()}@example.test>`,
      `Call-ID: ${rnd()}`,
      'CSeq: 1 REGISTER',
      `Contact: <${contact}>`,
      'Expires: 60',
      'Content-Length: 0', '', ''
    ].join('\r\n'));
    for (let i = 0; i < 40 && !this.responses.length; i++) await sleep(50);
    if (!this.responses.length) throw new Error('no response to REGISTER');
    return firstLine(this.responses.shift());
  }
  close() { this.sock.destroy(); }
}

class UdpClient {
  constructor() { this.invites = []; }
  async bind() {
    this.sock = dgram.createSocket('udp4');
    await new Promise((resolve) => this.sock.bind(0, HOST, resolve));
    this.port = this.sock.address().port;
    this.sock.on('message', (buf, rinfo) => {
      const msg = buf.toString();
      if (!msg.startsWith('INVITE')) return;
      this.invites.push(msg);
      this.sock.send(busy(msg), rinfo.port, rinfo.address);
    });
  }
  close() { this.sock.close(); }
}

/* a TCP port nothing listens on */
const unusedTcpPort = () => new Promise((resolve) => {
  const server = net.createServer();
  server.listen(0, HOST, () => {
    const {port} = server.address();
    server.close(() => resolve(port));
  });
});

const connectApp = (srf) => new Promise((resolve, reject) => {
  srf.on('error', () => {});
  srf.on('connect', (err) => (err ? reject(err) : resolve()));
  srf.connect({host: HOST, port: 9022, secret: 'cymru'});
});

/* the app sends an INVITE to the uri; resolves with drachtio's final response */
const invite = (srf, uri) => new Promise((resolve, reject) => {
  srf.request(uri, {
    method: 'INVITE',
    headers: {'Content-Type': 'application/sdp'},
    body: 'v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\ns=-\r\nc=IN IP4 127.0.0.1\r\nt=0 0\r\nm=audio 4000 RTP/AVP 0\r\n'
  }, (err, req) => {
    if (err) return reject(err);
    req.on('response', (res) => {
      if (res.status >= 200) resolve(res.status);
    });
  });
});

test('a request to a Contact goes down a client\'s connection only when it is that client\'s Contact', {timeout: 30000}, async(t) => {
  await start();
  const srf = new Srf();
  const clients = [];
  const track = (c) => (clients.push(c), c);
  try {
    srf.register((req, res) => res.send(200, {headers: {Contact: `${req.get('Contact')};expires=60`}}));
    await connectApp(srf);

    /* a client registers over TCP; another on the same host listens on UDP */
    let tcp = track(new TcpClient());
    let udp = track(new UdpClient());
    await tcp.connect();
    await udp.bind();
    t.equal(await tcp.register(`sip:1000@${HOST}:${tcp.port};transport=tcp`), 'SIP/2.0 200 OK', 'a client registered over TCP');
    let status = await invite(srf, `sip:1000@${HOST}:${udp.port};transport=udp`);
    t.equal(udp.invites.length, 1, 'an INVITE to another client\'s UDP Contact, same user and host, reached that client');
    t.equal(tcp.invites.length, 0, 'and not the client registered over TCP');
    t.equal(status, 486, 'which answered it');

    /* the same, once the TCP client has closed its connection */
    tcp = track(new TcpClient());
    udp = track(new UdpClient());
    await tcp.connect();
    await udp.bind();
    await tcp.register(`sip:1001@${HOST}:${tcp.port};transport=tcp`);
    tcp.close();
    await sleep(200);
    status = await invite(srf, `sip:1001@${HOST}:${udp.port};transport=udp`);
    t.equal(udp.invites.length, 1, 'after the TCP client closed its connection, the INVITE still reached the UDP client');
    t.equal(status, 486, `and drachtio did not answer it itself (got ${status})`);

    /* a TCP client whose Contact has the UDP client's port: the uri's transport=udp wins */
    tcp = track(new TcpClient());
    udp = track(new UdpClient());
    await tcp.connect();
    await udp.bind();
    await tcp.register(`sip:1002@${HOST}:${udp.port};transport=tcp`);
    await invite(srf, `sip:1002@${HOST}:${udp.port};transport=udp`);
    t.equal(udp.invites.length, 1, 'an INVITE to a uri with transport=udp went over UDP, though a TCP client registered that host and port');
    t.equal(tcp.invites.length, 0, 'and not down the TCP client\'s connection');

    /* what the connection is kept for: a Contact nothing listens on is reached down it */
    tcp = track(new TcpClient());
    await tcp.connect();
    const port = await unusedTcpPort();
    await tcp.register(`sip:1003@${HOST}:${port};transport=tcp`);
    status = await invite(srf, `sip:1003@${HOST}:${port};transport=tcp`);
    t.equal(tcp.invites.length, 1, 'an INVITE to the Contact a client registered over TCP went down its connection');
    t.equal(status, 486, 'and was answered by it');

    /* an app that keeps the address a REGISTER came from (a registrar with
       rport forced) sends to the connection's own address, not the Contact:
       that goes down the connection too, the stack finding it by address */
    tcp = track(new TcpClient());
    await tcp.connect();
    await tcp.register(`sip:1004@${HOST}:${await unusedTcpPort()};transport=tcp`);
    status = await invite(srf, `sip:1004@${HOST}:${tcp.port};transport=tcp`);
    t.equal(tcp.invites.length, 1, 'an INVITE to the address a client registered from over TCP went down its connection');
    t.equal(status, 486, 'and was answered by it');
  }
  finally {
    clients.forEach((c) => { try { c.close(); } catch (err) { /* closed already */ } });
    try { srf.disconnect(); } catch (err) { /* never connected */ }
    await stop();
  }
});
