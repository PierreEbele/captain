// Tests for core/outbound.ts. The only servers are on the loopback interface.

import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { assertPublicUrl, isPrivateAddress, requestPublic } from './outbound.js';

const allowAll = (): boolean => false;

/** A loopback server that counts its requests. */
async function serve(t: TestContext, handler: http.RequestListener): Promise<{ port: number; hits: () => number }> {
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits += 1;
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return { port: (server.address() as AddressInfo).port, hits: () => hits };
}

test('private addresses are recognised in every notation', () => {
  for (const address of [
    '0.0.0.0', '10.1.2.3', '100.100.1.1', '127.0.0.1', '169.254.169.254', '172.31.0.1', '192.168.1.1', '255.255.255.255',
    '::', '::1', 'fd00::1', 'fe80::1', 'ff02::1', '2002:7f00:1::', '::ffff:127.0.0.1', '::ffff:a9fe:a9fe', '64:ff9b::10.0.0.1'
  ]) {
    assert.equal(isPrivateAddress(address), true, address);
  }
  for (const address of [
    '1.1.1.1', '100.63.0.1', '172.32.0.1', '192.167.0.1', '223.255.255.255',
    '2606:4700:4700::1111', '::ffff:1.1.1.1', '64:ff9b::1.1.1.1'
  ]) {
    assert.equal(isPrivateAddress(address), false, address);
  }
});

test('a private target is refused before anything is sent', async (t) => {
  const { port, hits } = await serve(t, (_req, res) => res.end('internal'));
  for (const host of ['127.0.0.1', '2130706433', '0x7f.1', '[::ffff:127.0.0.1]', 'localhost']) {
    await assert.rejects(requestPublic(`http://${host}:${port}/`), /private address/, host);
    await assert.rejects(assertPublicUrl(`http://${host}:${port}/`), /private address/, host);
  }
  assert.equal(hits(), 0);
});

test('only http and https targets are accepted', async () => {
  for (const target of ['file:///etc/passwd', 'ftp://example.com/', 'data:text/html,hi']) {
    await assert.rejects(requestPublic(target), /not an http or https url/, target);
    await assert.rejects(assertPublicUrl(target), /not an http or https url/, target);
  }
});

test('a redirect to a refused address is not followed', async (t) => {
  const { port, hits } = await serve(t, (_req, res) => {
    res.writeHead(302, { location: `http://127.0.0.2:${port}/secret` }).end();
  });
  const refuse = (address: string): boolean => address === '127.0.0.2';
  await assert.rejects(requestPublic(`http://127.0.0.1:${port}/`, { refuse }), /private address/);
  assert.equal(hits(), 1);
});

test('redirects keep a POST only for 307 and 308, and end after a limit', async (t) => {
  const { port } = await serve(t, (req, res) => {
    const status = Number(req.url?.slice(1));
    if (status) return void res.writeHead(status, { location: req.url === '/302' ? '/302' : '/' }).end();
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => res.end(`${req.method} ${body}`));
  });
  const post = (path: string) =>
    requestPublic(`http://localhost:${port}${path}`, { method: 'POST', body: 'token', refuse: allowAll });

  assert.deepEqual(await post('/'), { status: 200, body: 'POST token' });
  assert.deepEqual(await post('/307'), { status: 200, body: 'POST token' });
  assert.deepEqual(await post('/301'), { status: 200, body: 'GET ' });
  await assert.rejects(post('/302'), /too many redirects/);
});
