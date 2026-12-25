import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { createSentinel, isPrivateIp, normalizePorts, hostMatches, parseList, optionsFromEnv } from '../docker/sentinel/proxy.js';

const listen = srv => new Promise(r => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
async function fixture(opts = {}) {
  const hits = [];
  const upstream = http.createServer((req, res) => { hits.push({ url: req.url, host: req.headers.host, proxy: req.headers['proxy-authorization'] }); res.end(`hello ${req.url}`); });
  const echo = net.createServer(s => s.on('data', d => s.write(Buffer.concat([Buffer.from('echo:'), d]))));
  const upPort = await listen(upstream); const echoPort = await listen(echo);
  const logs = [];
  const lookup = opts.lookup ?? ((host, cb) => cb(null, [{ address: '127.0.0.1', family: 4 }]));
  const s = createSentinel({ log: e => logs.push(e), lookup, allowPorts: [upPort, echoPort], ...opts });
  const ports = await s.start({ port: 0, host: '127.0.0.1', statusPort: 0 });
  return { s, ports, hits, logs, upPort, echoPort, close: async () => { await s.stop(); upstream.close(); echo.close(); upstream.closeAllConnections(); } };
}
const viaProxy = (proxyPort, url, headers = {}) => new Promise((resolve, reject) => {
  const u = new URL(url);
  http.get({ host: '127.0.0.1', port: proxyPort, path: url, headers: { host: u.host, ...headers }, agent: false }, res => {
    let body = ''; res.on('data', d => { body += d; }); res.on('end', () => resolve({ status: res.statusCode, body }));
  }).on('error', reject);
});
const connect = (proxyPort, target) => new Promise((resolve, reject) => {
  const sock = net.connect(proxyPort, '127.0.0.1', () => sock.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`));
  let buf = '';
  sock.on('data', function onData(d) { buf += d; if (buf.includes('\r\n\r\n')) { sock.off('data', onData); resolve({ sock, head: buf.split('\r\n')[0] }); } });
  sock.on('error', reject);
});

test('isPrivateIp covers required ranges and mapped addresses', () => {
  for (const ip of ['10.0.0.1', '172.16.0.1', '172.31.255.255', '192.168.1.1', '127.0.0.1', '127.8.8.8', '169.254.169.254', '169.254.1.1', '::1', 'fc00::1', 'fd12::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:a9fe:a9fe', '0.0.0.0', '::', 'garbage'])
    assert.equal(isPrivateIp(ip), true, ip);
  for (const ip of ['8.8.8.8', '172.15.0.1', '172.32.0.1', '1.1.1.1', '2606:4700::1111', '::ffff:8.8.8.8']) assert.equal(isPrivateIp(ip), false, ip);
});

test('hostMatches: exact, leading dot and *. are subdomain matches', () => {
  assert.equal(hostMatches('a.example.com', ['.example.com']), true);
  assert.equal(hostMatches('example.com', ['.example.com']), true);
  assert.equal(hostMatches('a.example.com', ['*.example.com']), true);
  assert.equal(hostMatches('notexample.com', ['.example.com']), false);
  assert.equal(hostMatches('a.example.com', ['example.com']), false);
  assert.equal(hostMatches('EXAMPLE.com.', ['example.com']), true);
  assert.deepEqual(parseList(' A.com, *.B.com\n.c.com '), ['a.com', '*.b.com', '.c.com']);
});

test('private targets are blocked in every mode, including literals and metadata', async () => {
  for (const mode of ['log', 'allowlist', 'blocklist']) {
    const s = createSentinel({ mode, allow: ['169.254.169.254', 'localhost', '10.0.0.5', '.internal.test'], lookup: (h, cb) => cb(null, [{ address: h === 'rebind.internal.test' ? '10.1.1.1' : '127.0.0.1', family: 4 }]) });
    for (const host of ['127.0.0.1', '10.0.0.5', '169.254.169.254', '[::1]', 'fe80::1', 'localhost', 'rebind.internal.test']) {
      const d = await s.decide(host, 80);
      assert.equal(d.allow, false, `${mode} ${host}`);
    }
  }
});

test('multi-record DNS answers with any private address are blocked (anti-rebinding)', async () => {
  const s = createSentinel({ lookup: (h, cb) => cb(null, [{ address: '8.8.8.8', family: 4 }, { address: '10.0.0.1', family: 4 }]) });
  assert.equal((await s.decide('sneaky.example', 443)).reason, 'private-address');
  const dnsFail = createSentinel({ lookup: (h, cb) => cb(new Error('nx')) });
  assert.equal((await dnsFail.decide('nx.example', 443)).reason, 'dns-failed');
  const ok = createSentinel({ lookup: (h, cb) => cb(null, [{ address: '93.184.216.34', family: 4 }]) });
  const d = await ok.decide('good.example', 443);
  assert.equal(d.allow, true); assert.equal(d.ip, '93.184.216.34');
});

test('SENTINEL_ALLOW_PRIVATE explicitly allows a named private host', async () => {
  const s = createSentinel({ allowPrivate: ['nas.lan'], lookup: (h, cb) => cb(null, [{ address: '192.168.1.5', family: 4 }]) });
  assert.equal((await s.decide('nas.lan', 80)).allow, true);
  assert.equal((await s.decide('other.lan', 80)).allow, false);
  const all = createSentinel({ allowPrivate: ['*'], lookup: (h, cb) => cb(null, [{ address: '10.0.0.1', family: 4 }]) });
  assert.equal((await all.decide('x.y', 80)).allow, true);
});

test('allowlist and blocklist policy (no DNS for policy-denied hosts)', async () => {
  let lookups = 0;
  const lookup = (h, cb) => { lookups++; cb(null, [{ address: '93.184.216.34', family: 4 }]); };
  const a = createSentinel({ mode: 'allowlist', allow: ['.good.com', 'exact.org'], lookup });
  assert.equal((await a.decide('x.good.com', 443)).allow, true);
  assert.equal((await a.decide('exact.org', 443)).allow, true);
  const before = lookups;
  assert.equal((await a.decide('evil.com', 443)).reason, 'not-in-allowlist');
  assert.equal(lookups, before);
  const b = createSentinel({ mode: 'blocklist', block: ['*.bad.com'], lookup });
  assert.equal((await b.decide('a.bad.com', 443)).reason, 'blocklisted');
  assert.equal((await b.decide('fine.com', 443)).allow, true);
  const l = createSentinel({ mode: 'bogus', lookup });
  assert.equal(l.status().mode, 'log');
});

test('plain HTTP is forwarded to the resolved IP, hop headers stripped, Host preserved', async () => {
  const f = await fixture({ allowPrivate: ['*'] });
  try {
    const r = await viaProxy(f.ports.proxyPort, `http://site.test:${f.upPort}/path/x?token=secret`, { 'proxy-authorization': 'Basic abc' });
    assert.equal(r.status, 200);
    assert.equal(r.body, 'hello /path/x?token=secret');
    assert.equal(f.hits[0].host, `site.test:${f.upPort}`);
    assert.equal(f.hits[0].proxy, undefined);
    const bad = await new Promise(res => http.get({ host: '127.0.0.1', port: f.ports.proxyPort, path: '/relative', agent: false }, x => { res(x.statusCode); x.resume(); }));
    assert.equal(bad, 400);
  } finally { await f.close(); }
});

test('plain HTTP to private target without allow is 403 and never reaches upstream', async () => {
  const f = await fixture();
  try {
    const r = await viaProxy(f.ports.proxyPort, `http://site.test:${f.upPort}/`);
    assert.equal(r.status, 403);
    assert.match(r.body, /private-address/);
    assert.equal(f.hits.length, 0);
  } finally { await f.close(); }
});

test('CONNECT tunnels bytes both ways when allowed, refuses private and bad targets', async () => {
  const f = await fixture({ allowPrivate: ['tunnel.test'] });
  try {
    const { sock, head } = await connect(f.ports.proxyPort, `tunnel.test:${f.echoPort}`);
    assert.match(head, /200/);
    const got = await new Promise(r => { sock.once('data', r); sock.write('ping'); });
    assert.equal(String(got), 'echo:ping');
    sock.destroy();
    const denied = await connect(f.ports.proxyPort, `other.test:${f.echoPort}`);
    assert.match(denied.head, /403/);
    const bad = await connect(f.ports.proxyPort, 'nohost');
    assert.match(bad.head, /400/);
    const meta = await connect(f.ports.proxyPort, '169.254.169.254:80');
    assert.match(meta.head, /403/);
  } finally { await f.close(); }
});

test('tunnel cap returns 503', async () => {
  const f = await fixture({ allowPrivate: ['*'], maxTunnels: 1 });
  try {
    const first = await connect(f.ports.proxyPort, `a.test:${f.echoPort}`);
    assert.match(first.head, /200/);
    const second = await connect(f.ports.proxyPort, `b.test:${f.echoPort}`);
    assert.match(second.head, /503/);
    first.sock.destroy();
  } finally { await f.close(); }
});

test('oversized headers are rejected', async () => {
  const f = await fixture({ allowPrivate: ['*'], headerBytes: 2048 });
  try {
    const status = await new Promise(res => {
      const s = net.connect(f.ports.proxyPort, '127.0.0.1', () => s.write(`GET http://x.test:${f.upPort}/ HTTP/1.1\r\nHost: x.test\r\nX-Big: ${'a'.repeat(5000)}\r\n\r\n`));
      let buf = ''; s.on('data', d => { buf += d; }); s.on('close', () => res(buf.split('\r\n')[0])); s.on('error', () => res('error'));
    });
    assert.match(status, /431|400|error/);
    assert.equal(f.hits.length, 0);
  } finally { await f.close(); }
});

test('JSONL log has decisions but no paths, queries or headers; status endpoint works', async () => {
  const f = await fixture({ allowPrivate: ['*'], allowPorts: ['*'] });
  try {
    await viaProxy(f.ports.proxyPort, `http://site.test:${f.upPort}/secret/path?apikey=hunter2`, { authorization: 'Bearer topsecret' });
    await viaProxy(f.ports.proxyPort, 'http://127.0.0.1:1/');
    const dump = JSON.stringify(f.logs);
    assert.ok(!/secret|hunter2|apikey|topsecret|path/.test(dump), dump);
    assert.deepEqual(Object.keys(f.logs[0]).sort(), ['decision', 'host', 'method', 'mode', 'port', 'reason', 'ts']);
    assert.equal(f.logs[0].decision, 'allow');
    const st = await (await fetch(`http://127.0.0.1:${f.ports.statusPort}/status`)).json();
    assert.equal(st.mode, 'log');
    assert.equal(st.counters.allowed, 2);
    assert.ok(!/secret|hunter2/.test(JSON.stringify(st)));
    assert.equal((await fetch(`http://127.0.0.1:${f.ports.statusPort}/nope`)).status, 404);
  } finally { await f.close(); }
});

test('optionsFromEnv defaults to log and parses lists', () => {
  const o = optionsFromEnv({});
  assert.equal(o.mode, 'log');
  const p = optionsFromEnv({ SENTINEL_MODE: 'AllowList', SENTINEL_ALLOW: 'a.com,.b.com', SENTINEL_BLOCK: '*.c.com', SENTINEL_ALLOW_PRIVATE: 'nas.lan' });
  assert.equal(p.mode, 'allowlist'); assert.deepEqual(p.allow, ['a.com', '.b.com']); assert.deepEqual(p.allowPrivate, ['nas.lan']);
  assert.equal(optionsFromEnv({ SENTINEL_MODE: 'weird' }).mode, 'log');
});

test('isPrivateIp table: every IPv6 spelling and embedded-IPv4 form is parsed numerically', () => {
  const blocked = [
    '::1', '0:0:0:0:0:0:0:1', '0000:0000:0000:0000:0000:0000:0000:0001', '[::1]', '::1%lo', 'fe80::1%eth0', '::', '0::0',
    '::ffff:10.0.0.5', '::FFFF:10.0.0.5', '0:0:0:0:0:ffff:10.0.0.5', '0:0:0:0:0:ffff:a00:5', '0000:0000:0000:0000:0000:ffff:0a00:0005',
    '::ffff:7f00:1', '::ffff:169.254.169.254', '::ffff:c0a8:101', '::ffff:0:10.0.0.5',
    '::10.0.0.5', '::7f00:1', '::8.8.8.8',                       // IPv4-compatible (::/96) is refused outright
    '64:ff9b::10.0.0.5', '64:ff9b::a00:5', '64:ff9b::7f00:1', '0064:ff9b:0000:0000:0000:0000:a9fe:a9fe', '64:ff9b:1::1',
    '2002:0a00:0005::1', '2002:7f00:1::', '2002:c0a8:0101::5', '2002:a9fe:a9fe::1',
    '2001:0:4136:e378:8000:63bf:3fff:fdd2', '2001:0000:1::1',
    'fc00::1', 'fdff::1', 'fe80::1', 'febf::1', 'fec0::1', 'ff02::1', '2001:db8::1',
    '10.0.0.1', '100.64.0.1', '192.0.0.1', '198.18.0.1', '224.0.0.1', '255.255.255.255', '127.1', '0x7f.1', '2130706433', '', undefined, 'garbage', '1:2:3:4:5:6:7:8:9', ':::',
  ];
  for (const ip of blocked) assert.equal(isPrivateIp(ip), true, String(ip));
  const open = ['8.8.8.8', '1.1.1.1', '198.20.0.1', '::ffff:8.8.8.8', '0:0:0:0:0:ffff:808:808', '64:ff9b::808:808', '64:ff9b::8.8.8.8',
    '2002:0808:0808::1', '2606:4700::1111', '2a00:1450:4001:81a::200e', '2001:4860:4860::8888'];
  for (const ip of open) assert.equal(isPrivateIp(ip), false, ip);
});

test('IPv6 literal CONNECT targets embedding private IPv4 are refused in every mode', async () => {
  for (const mode of ['log', 'allowlist', 'blocklist']) {
    const s = createSentinel({ mode, allow: ['.test'], lookup: (h, cb) => cb(null, [{ address: '93.184.216.34', family: 4 }]) });
    for (const host of ['[0:0:0:0:0:ffff:10.0.0.5]', '::ffff:a00:5', '[64:ff9b::a00:5]', '2002:a00:5::1', '[::1]']) assert.equal((await s.decide(host, 443)).allow, false, `${mode} ${host}`);
  }
});

test('log mode (default) restricts ports to 80/443 unless SENTINEL_ALLOW_PORTS; other modes are not port-limited', async () => {
  const lookup = (h, cb) => cb(null, [{ address: '93.184.216.34', family: 4 }]);
  const s = createSentinel({ lookup });
  assert.equal((await s.decide('a.example', 443)).allow, true);
  assert.equal((await s.decide('a.example', 80)).allow, true);
  for (const port of [22, 25, 587, 8080]) assert.equal((await s.decide('a.example', port)).reason, 'port-not-allowed', String(port));
  const some = createSentinel({ lookup, allowPorts: normalizePorts('8080, 587, nope, 99999') });
  assert.equal((await some.decide('a.example', 8080)).allow, true);
  assert.equal((await some.decide('a.example', 22)).allow, false);
  assert.equal((await createSentinel({ lookup, allowPorts: ['*'] }).decide('a.example', 22)).allow, true);
  assert.equal((await createSentinel({ mode: 'blocklist', lookup }).decide('a.example', 22)).allow, true);
  assert.deepEqual(optionsFromEnv({ SENTINEL_ALLOW_PORTS: '2222,*' }).allowPorts, [2222, '*']);
  assert.deepEqual(optionsFromEnv({}).allowPorts, []);
});

test('every DNS answer is verified, including IPv6 answers in mapped/NAT64 form', async () => {
  for (const bad of ['::ffff:10.0.0.1', '64:ff9b::a00:1', '2002:a00:1::', 'not-an-ip']) {
    const s = createSentinel({ lookup: (h, cb) => cb(null, [{ address: '8.8.8.8', family: 4 }, { address: '2606:4700::1111', family: 6 }, { address: bad, family: 6 }]) });
    assert.equal((await s.decide('multi.example', 443)).reason, 'private-address', bad);
  }
});
