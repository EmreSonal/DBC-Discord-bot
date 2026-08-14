import assert from 'node:assert/strict';
import http from 'node:http';
import { connect as netConnect } from 'node:net';
import test from 'node:test';
import { createGuardProxy, resolvePublicAddress } from '../src/guard-proxy.js';
import { classifyAddress, isPrivateAddress } from '../src/media.js';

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

// --- Binary classification (F1/F2/F5): every alternate representation of a
// private address must be classified non-public, and public addresses public.

const NON_PUBLIC_LITERALS = [
  '::',
  '::1',
  '0:0:0:0:0:0:0:1',
  'fc00::1',
  'fd00::1',
  'fe80::1',
  'ff00::1',
  '::ffff:127.0.0.1',
  '::ffff:7f00:1',
  '::ffff:a00:1',
  '::ffff:c0a8:101',
  '::ffff:a9fe:a9fe',
  '::7f00:1',
  '::127.0.0.1',
  '64:ff9b::7f00:1',
  '2002:7f00:1::',
  '2001:0000:4136:e378:8000:63bf:3fff:fdd2',
  '2001:db8::1',
  '100::1',
  '::ffff:0:7f00:1',
  '::ffff:0:127.0.0.1',
  '64:ff9b:1::7f00:1',
  'fec0::1',
  'feff::1',
  '0.0.0.0',
  '10.0.0.1',
  '127.0.0.1',
  '172.16.0.1',
  '172.31.255.255',
  '192.168.1.1',
  '169.254.169.254',
  '100.64.0.1',
  '224.0.0.1',
  '240.0.0.1',
  '192.88.99.1',
  '192.0.0.1',
  '192.0.2.1',
  '198.18.0.1',
  '198.19.0.1',
  '198.51.100.1',
  '203.0.113.1',
];

const PUBLIC_LITERALS = [
  '8.8.8.8',
  '1.1.1.1',
  '104.16.0.1',
  '93.184.216.34',
  '2606:4700::1111',
  '2001:4860:4860::8888',
];

test('classifyAddress rejects every private/reserved representation on bytes', () => {
  for (const ip of NON_PUBLIC_LITERALS) {
    const result = classifyAddress(ip);
    assert.equal(result.isPublic, false, `${ip} -> ${JSON.stringify(result)}`);
    assert.equal(isPrivateAddress(ip), true, ip);
  }
  // Bracketed forms (as produced by URL.hostname) classify the same.
  assert.equal(classifyAddress('[::ffff:7f00:1]').isPublic, false);
  assert.equal(classifyAddress('[0:0:0:0:0:0:0:1]').isPublic, false);
});

test('classifyAddress keeps genuinely public addresses public', () => {
  for (const ip of PUBLIC_LITERALS) {
    assert.equal(classifyAddress(ip).isPublic, true, ip);
    assert.equal(isPrivateAddress(ip), false, ip);
  }
});

test('resolvePublicAddress rejects hex-mapped and expanded loopback literals', async () => {
  await assert.rejects(resolvePublicAddress('::ffff:7f00:1'), /private address/);
  await assert.rejects(resolvePublicAddress('0:0:0:0:0:0:0:1'), /private address/);
  await assert.rejects(resolvePublicAddress('::ffff:a9fe:a9fe'), /private address/);
});

test('guard proxy blocks a hex-mapped loopback CONNECT before the tunnel opens', async () => {
  const secret = await startServer();
  const proxy = await createGuardProxy();
  try {
    const response = await connectTo(proxy.port, `[::ffff:7f00:1]:${secret.port}`);
    assert.match(response, /^HTTP\/1\.1 403/);
    assert.equal(secret.requests.length, 0);
  } finally {
    await proxy.close();
    await secret.close();
  }
});

test('guard proxy blocks an expanded loopback CONNECT before the tunnel opens', async () => {
  const secret = await startServer();
  const proxy = await createGuardProxy();
  try {
    const response = await connectTo(proxy.port, `[0:0:0:0:0:0:0:1]:${secret.port}`);
    assert.match(response, /^HTTP\/1\.1 403/);
    assert.equal(secret.requests.length, 0);
  } finally {
    await proxy.close();
    await secret.close();
  }
});

test('guard proxy blocks a hex-mapped loopback over the HTTP absolute-URI path', async () => {
  const secret = await startServer();
  const proxy = await createGuardProxy();
  try {
    const result = await proxiedGet(proxy.port, `http://[::ffff:7f00:1]:${secret.port}/secret`);
    assert.equal(result.status, 403);
    assert.equal(secret.requests.length, 0);
  } finally {
    await proxy.close();
    await secret.close();
  }
});

// Remaining transition/local-use forms (corrective pass #3): IPv4-translated
// ::ffff:0:0:0/96, NAT64 local-use 64:ff9b:1::/48, and deprecated site-local
// fec0::/10 must all fail closed on BOTH proxy paths.
const NEW_TRANSITION_LITERALS = ['::ffff:0:7f00:1', '64:ff9b:1::7f00:1', 'fec0::1'];

test('guard proxy blocks IPv4-translated/NAT64-local/site-local CONNECT tunnels', async () => {
  for (const literal of NEW_TRANSITION_LITERALS) {
    const secret = await startServer();
    const proxy = await createGuardProxy();
    try {
      const response = await connectTo(proxy.port, `[${literal}]:${secret.port}`);
      assert.match(response, /^HTTP\/1\.1 403/, literal);
      assert.equal(secret.requests.length, 0, literal);
    } finally {
      await proxy.close();
      await secret.close();
    }
  }
});

test('guard proxy blocks IPv4-translated/NAT64-local/site-local HTTP absolute-URI requests', async () => {
  for (const literal of NEW_TRANSITION_LITERALS) {
    const secret = await startServer();
    const proxy = await createGuardProxy();
    try {
      const result = await proxiedGet(proxy.port, `http://[${literal}]:${secret.port}/secret`);
      assert.equal(result.status, 403, literal);
      assert.equal(secret.requests.length, 0, literal);
    } finally {
      await proxy.close();
      await secret.close();
    }
  }
});

test('guard proxy with a token requires a credential (F6)', async () => {
  const secret = await startServer();
  const token = 'perjob-credential';
  const proxy = await createGuardProxy({ token });
  try {
    // No credential -> 407, target never reached.
    const unauth = await proxiedGet(proxy.port, `http://public.test:${secret.port}/secret`);
    assert.equal(unauth.status, 407);
    assert.equal(secret.requests.length, 0);

    // Valid X-Proxy-Token header -> forwarded (dial pinned to loopback so the
    // test is hermetic while the guard sees a public hostname).
    const authProxy = await createGuardProxy({
      token,
      lookupFn: publicLookup,
      connect: (options) => netConnect({ host: '127.0.0.1', port: options.port }),
    });
    try {
      const ok = await new Promise((resolve, reject) => {
        const req = http.request(
          {
            host: '127.0.0.1',
            port: authProxy.port,
            method: 'GET',
            path: `http://public.test:${secret.port}/secret`,
            headers: { host: `public.test:${secret.port}`, 'x-proxy-token': token },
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
      assert.equal(ok.status, 200);
      assert.equal(ok.body, 'served');
    } finally {
      await authProxy.close();
    }
  } finally {
    await proxy.close();
    await secret.close();
  }
});
