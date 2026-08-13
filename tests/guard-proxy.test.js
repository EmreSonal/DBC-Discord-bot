import assert from 'node:assert/strict';
import http from 'node:http';
import { connect as netConnect } from 'node:net';
import test from 'node:test';
import { createGuardProxy, resolvePublicAddress } from '../src/guard-proxy.js';
import { isPrivateAddress } from '../src/media.js';

const publicLookup = async () => [{ address: '93.184.216.34' }];
const privateLookup = async () => [{ address: '10.0.0.7' }];

// A tiny local HTTP server that counts requests and can serve a known body.
const startServer = async () => {
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push(req.url);
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('served');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    port,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
};

// Send an absolute-URI request through the proxy, the way an HTTP client
// (yt-dlp / ffmpeg) does when configured with `--proxy`.
const proxiedGet = (proxyPort, targetUrl) =>
  new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: proxyPort,
        method: 'GET',
        path: targetUrl,
        headers: { host: new URL(targetUrl).host },
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode, body }));
      },
    );
    req.on('error', reject);
    req.end();
  });

const connectTo = (proxyPort, authority) =>
  new Promise((resolve, reject) => {
    const socket = netConnect({ host: '127.0.0.1', port: proxyPort });
    let data = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => (data += chunk));
    socket.on('end', () => resolve(data));
    socket.on('close', () => resolve(data));
    socket.on('error', reject);
    socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
  });

test('resolvePublicAddress rejects literal and resolved private addresses', async () => {
  await assert.rejects(resolvePublicAddress('127.0.0.1'), /private address/);
  await assert.rejects(resolvePublicAddress('::1'), /private address/);
  await assert.rejects(resolvePublicAddress('10.0.0.8'), /private address/);
  await assert.rejects(resolvePublicAddress('internal.test', privateLookup), /private address/);
  await assert.rejects(resolvePublicAddress('internal.test', async () => []), /resolve/);
  const resolved = await resolvePublicAddress('public.test', publicLookup);
  assert.equal(resolved.address, '93.184.216.34');
});

test('guard proxy blocks a private IP literal over HTTP without touching the target', async () => {
  const secret = await startServer();
  const proxy = await createGuardProxy();
  try {
    const result = await proxiedGet(proxy.port, `http://127.0.0.1:${secret.port}/secret`);
    assert.equal(result.status, 403);
    assert.equal(secret.requests.length, 0);
  } finally {
    await proxy.close();
    await secret.close();
  }
});

test('guard proxy blocks a hostname that resolves to a private address', async () => {
  const secret = await startServer();
  const proxy = await createGuardProxy({ lookupFn: privateLookup });
  try {
    const result = await proxiedGet(proxy.port, `http://internal.test:${secret.port}/secret`);
    assert.equal(result.status, 403);
    assert.equal(secret.requests.length, 0);
  } finally {
    await proxy.close();
    await secret.close();
  }
});

test('guard proxy blocks a private CONNECT tunnel before it is established', async () => {
  const proxy = await createGuardProxy();
  try {
    const response = await connectTo(proxy.port, '127.0.0.1:443');
    assert.match(response, /^HTTP\/1\.1 403/);
  } finally {
    await proxy.close();
  }
});

test('guard proxy allows a public-resolving host and forwards the request', async () => {
  const secret = await startServer();
  // Allow public.test (guard decision) but dial the local server so the test is
  // hermetic — this mirrors a genuine public page reachable at a public IP.
  const proxy = await createGuardProxy({
    lookupFn: publicLookup,
    connect: (options) => netConnect({ host: '127.0.0.1', port: options.port }),
  });
  try {
    const result = await proxiedGet(proxy.port, `http://public.test:${secret.port}/ok`);
    assert.equal(result.status, 200);
    assert.equal(result.body, 'served');
    assert.deepEqual(secret.requests, ['/ok']);
  } finally {
    await proxy.close();
    await secret.close();
  }
});

test('isPrivateAddress flags the loopback range used by the exploit', () => {
  assert.equal(isPrivateAddress('127.0.0.1'), true);
  assert.equal(isPrivateAddress('169.254.169.254'), true);
  assert.equal(isPrivateAddress('93.184.216.34'), false);
});
