import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchPublicText, isPublicAddress } from '../src/connectors/web.js';

const resolver = async () => [{ address: '8.8.8.8', family: 4 }];
const serve = (headers, body) => ({ resolver, request: async () => ({ status: 200, headers, body }) });
const html = body => fetchPublicText('https://public.example', serve({ 'content-type': 'text/html' }, body)).then(r => r.content);

test('timeout covers a hanging DNS lookup', async () => {
  const started = Date.now();
  await assert.rejects(fetchPublicText('https://public.example', { timeoutMs: 100, resolver: () => new Promise(() => {}) }));
  assert.ok(Date.now() - started < 1500);
});
test('timeout covers DNS on a redirect hop', async () => {
  let calls = 0;
  const started = Date.now();
  await assert.rejects(fetchPublicText('https://public.example', {
    timeoutMs: 100,
    resolver: () => (++calls === 1 ? resolver() : new Promise(() => {})),
    request: async () => ({ status: 302, headers: { location: '/next' }, body: '' }),
  }));
  assert.ok(Date.now() - started < 1500);
});
test('timeout covers a hanging request', async () => {
  await assert.rejects(fetchPublicText('https://public.example', { timeoutMs: 100, resolver, request: () => new Promise(() => {}) }));
});

test('html: closing tag with whitespace and case variants', async () => {
  assert.equal(await html('a<script>evil1</script >b<SCRIPT>evil2</ScRiPt\n>c'), 'a b c');
});
test('html: unterminated script, style and comment are dropped', async () => {
  assert.equal(await html('a<script>evil'), 'a');
  assert.equal(await html('a<style>p{}'), 'a');
  assert.equal(await html('a<!-- hidden > leaked inject'), 'a');
});
test('html: comments with > inside, CDATA, doctype, noscript, template', async () => {
  assert.equal(await html('<!DOCTYPE html>a<!-- c > d -->b<![CDATA[ secret ]]>c<noscript>n</noscript>d<template><p>t</p></template>e'), 'a b c d e');
});
test('html: quoted attributes containing > do not leak', async () => {
  assert.equal(await html('<img alt="x>y" src=z>after<a title=\'a>b\'>link</a>'), 'after link');
});
test('html: entities decoded once, minimal set', async () => {
  assert.equal(await html('<p>a &amp; b &lt;c&gt; &quot;d&quot; &#65;&#x42; &amp;lt; &nbsp;e</p>'), 'a & b &lt;c> "d" AB &lt; e');
});
test('html: pathological input stays linear', async () => {
  const started = Date.now();
  await html('<'.repeat(200000) + '<script ' .repeat(20000) + '<!--'.repeat(20000));
  assert.ok(Date.now() - started < 2000);
});

test('content type is anchored and parameters ignored', async () => {
  for (const type of ['application/octet-stream; note=text/', 'application/jsonp', 'image/text/plain', 'text/htmlx']) {
    await assert.rejects(fetchPublicText('https://public.example', serve({ 'content-type': type }, 'x')), /content type/, type);
  }
  for (const type of ['text/html; charset=utf-8', 'TEXT/PLAIN', 'application/json', 'application/xml', 'application/xhtml+xml', 'text/xml;x=y']) {
    assert.equal((await fetchPublicText('https://public.example', serve({ 'content-type': type }, 'ok'))).content, 'ok', type);
  }
});

test('content-encoding other than identity is rejected', async () => {
  await assert.rejects(fetchPublicText('https://public.example', serve({ 'content-type': 'text/plain', 'content-encoding': 'gzip' }, Buffer.from([0x1f, 0x8b, 8]))), /encoding/);
  const ok = await fetchPublicText('https://public.example', serve({ 'content-type': 'text/plain', 'content-encoding': 'identity' }, Buffer.from('fine')));
  assert.equal(ok.content, 'fine');
});
test('charset decoding: latin-1 correct, unknown rejected, bad utf-8 rejected', async () => {
  const latin = await fetchPublicText('https://public.example', serve({ 'content-type': 'text/plain; charset=ISO-8859-1' }, Buffer.from([0x63, 0x61, 0x66, 0xe9])));
  assert.equal(latin.content, 'café');
  await assert.rejects(fetchPublicText('https://public.example', serve({ 'content-type': 'text/plain; charset=utf-16' }, Buffer.from('x'))), /charset/);
  await assert.rejects(fetchPublicText('https://public.example', serve({ 'content-type': 'text/plain' }, Buffer.from([0xff, 0xfe, 0x41]))), /encoding/);
  const utf = await fetchPublicText('https://public.example', serve({ 'content-type': 'text/plain' }, Buffer.from('café')));
  assert.equal(utf.content, 'café'); assert.equal(utf.untrusted, true);
});

test('IPv6: public addresses allowed, special-purpose ranges blocked', () => {
  for (const ok of ['2001:4860:4860::8888', '2606:4700:4700::1111', '2a00:1450:4001::1', '2001:200::1', '2620:4f:8000::1']) assert.equal(isPublicAddress(ok), true, ok);
  for (const bad of ['::', '::1', '::ffff:8.8.8.8', '::ffff:7f00:1', '64:ff9b::808:808', '64:ff9b:1::1', '100::1', '2001::1', '2001:2::1', '2001:db8::1',
    '2001:10::1', '2001:20::1', '2002:808:808::1', '3fff::1', '5f00::1', 'fc00::1', 'fd12::1', 'fe80::1', 'fe80::1%eth0', 'ff02::1', 'not-an-ip']) {
    assert.equal(isPublicAddress(bad), false, bad);
  }
});
test('IPv6 DNS records are checked across all records', async () => {
  await assert.rejects(fetchPublicText('https://public.example', { resolver: async () => [{ address: '2001:4860:4860::8888', family: 6 }, { address: 'fe80::1', family: 6 }] }), /blocked/);
  const r = await fetchPublicText('https://public.example', { ...serve({ 'content-type': 'text/plain' }, 'v6'), resolver: async () => [{ address: '2001:4860:4860::8888', family: 6 }] });
  assert.equal(r.content, 'v6');
});

const fetchHtml = (body, url = 'https://public.example', extra = {}) => fetchPublicText(url, { ...serve({ 'content-type': 'text/html' }, body), ...extra });

test('redaction: sensitive query values and fragment are masked in the returned url', async () => {
  const r = await fetchHtml('ok', 'https://public.example/p?q=hello&token=SECRET123&api_key=abc&Signature=xyz&code=9&encoding=utf8&session_id=s#access_token=zzz');
  assert.equal(r.url, 'https://public.example/p?q=hello&token=[REDACTED]&api_key=[REDACTED]&Signature=[REDACTED]&code=[REDACTED]&encoding=utf8&session_id=[REDACTED]#access_token=[REDACTED]');
  assert.equal(r.source, 'public.example');
  assert.doesNotMatch(JSON.stringify(r), /SECRET123|zzz/);
});
test('redaction: secret-shaped tokens in content are masked', async () => {
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r';
  const body = `a ${jwt} b Authorization: Bearer abcDEF123456789xyz c sk-live-abcdefghijklmnop d ghp_${'A1b2'.repeat(6)} e xoxb-1234567890-abcdefgh f AKIAIOSFODNN7EXAMPLE g ${'aZ3kQ9xL2mP7vT4wR8yB6nC1dF5hJ0sG'}Hq7Z2Ws8Tn5Rk h risk-assessment and plain text`;
  const text = await html(body);
  assert.doesNotMatch(text, /eyJ|abcDEF1234|sk-live|ghp_|xoxb|AKIA|aZ3kQ9/);
  assert.match(text, /a \[REDACTED\] b Authorization: \[REDACTED\] c \[REDACTED\] d \[REDACTED\] e \[REDACTED\] f \[REDACTED\] g \[REDACTED\] h risk-assessment and plain text/);
});
test('redaction: custom redact option runs on url and content; ordinary long words survive', async () => {
  const r = await fetchHtml('my password is hunter2 and internationalization', 'https://public.example/hunter2', { redact: t => t.replaceAll('hunter2', '***') });
  assert.equal(r.content, 'my password is *** and internationalization');
  assert.equal(r.url, 'https://public.example/***');
});
test('redaction: pathological token runs stay linear', async () => {
  const started = Date.now();
  await html('eyJ'.repeat(80000) + ' ' + 'A'.repeat(100000) + ' ' + 'Bearer '.repeat(20000));
  assert.ok(Date.now() - started < 3000);
});

test('hidden text: hidden attribute, aria-hidden and inline styles are dropped', async () => {
  const hide = [
    '<div hidden>X</div>', '<p aria-hidden="true">X</p>', '<span aria-hidden=TRUE>X</span>', '<div style="display:none">X</div>',
    '<div style="color:red; DISPLAY : NONE !important">X</div>', '<b style="visibility:hidden">X</b>', '<i style="font-size:0">X</i>', '<i style="font-size: 0px;">X</i>',
    '<p style="opacity:0">X</p>', '<p style="opacity: 0.0">X</p>', '<div style="position:absolute;left:-9999px">X</div>', '<div style="text-indent:-10000px">X</div>',
    '<div style="height:0;overflow:hidden">X</div>', '<div style="display/**/:none">X</div>', '<div style="display&#58;none">X</div>',
  ];
  for (const h of hide) assert.equal(await html(`a${h}b`), 'a b', h);
});
test('hidden text: nested same-name elements and visible look-alikes', async () => {
  assert.equal(await html('a<div hidden><div>x</div>y</div>b<div>c</div>'), 'a b c');
  assert.equal(await html('a<div hidden>x<br><img src=z>y</div>b'), 'a b');
  assert.equal(await html('<p style="opacity:0.5">a</p><p style="font-size:10px">b</p><p aria-hidden="false">c</p><p style="margin-left:-20px">d</p><br hidden>e'), 'a b c d e');
  assert.equal(await html('a<div hidden>never closed'), 'a');
});
test('hidden text: zero-width and bidi controls are removed, including entity-encoded', async () => {
  assert.equal(await html('ig\u200Bnore\u202E x&#8203;y\u2066z\uFEFF\u{E0041}'), 'ignore xyz');
});
test('hidden text: many attributes and large tags stay linear', async () => {
  const started = Date.now();
  await html(('<div ' + 'a=1 '.repeat(5000) + 'hidden>x</div>').repeat(20) + '<div style="' + '/*'.repeat(2000) + '">');
  assert.ok(Date.now() - started < 2000);
  assert.equal(await html('<div ' + 'a=1 '.repeat(500) + 'hidden>x</div>y'), 'y');
});

test('result shape: untrusted flag, source host, inert markup, capped and normalised', async () => {
  const r = await fetchHtml('<p>a &lt;script&gt;alert(1)&lt;/script&gt; &lt;!-- x --&gt; 1 &lt; 2</p>\n\n   <p>b</p>', 'https://Sub.Public.example/x');
  assert.equal(r.untrusted, true); assert.equal(r.source, 'sub.public.example');
  assert.doesNotMatch(r.content, /<[a-z!\/]/i);
  assert.equal(r.content, 'a &lt;script>alert(1)&lt;/script> &lt;!-- x --> 1 < 2 b');
  const capped = await fetchHtml('😀'.repeat(10), 'https://public.example', { maxChars: 5 });
  assert.equal(capped.truncated, true); assert.equal(capped.content, '😀😀');
});
