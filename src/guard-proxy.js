import http from 'node:http';
import { connect as netConnect, isIP } from 'node:net';
import { lookup as dnsLookup } from 'node:dns/promises';
import { isPrivateAddress } from './media.js';

// In-process HTTP(S) forward proxy that guards every hop of yt-dlp's and
// ffmpeg's network I/O against SSRF. yt-dlp is pointed at it via `--proxy`
// and ffmpeg (HLS fragments) via the proxy yt-dlp propagates to it. Every
// target hostname is re-resolved at connection time and rejected if it is
// (or resolves to) a private/reserved/loopback/link-local address, so
// redirects, extractor URLs, HLS manifests, and fragments are all covered
// uniformly — not just the initial page URL.
//
// HTTP targets arrive as absolute-URI requests (GET http://host/path) and
// are forwarded to the validated, pinned IP. HTTPS targets arrive as CONNECT
// tunnels; the tunnel is opened only after the same validation, so the
// client performs its own TLS handshake through a socket already pinned to a
// public address (no DNS-rebinding window).

const BLOCK_STATUS = 403;
const BLOCK_BODY = 'Blocked: private or unresolvable address.\n';

const SSRF = Symbol('ssrf');

function ssrf(message) {
  const error = new Error(message);
  error.code = 'E_SSRF';
  return error;
}

function parseAuthority(authority) {
  if (authority.startsWith('[')) {
    const end = authority.indexOf(']');
    return { host: authority.slice(1, end), port: Number(authority.slice(end + 2)) };
  }
  const index = authority.lastIndexOf(':');
  if (index === -1) return { host: authority, port: 80 };
  return { host: authority.slice(0, index), port: Number(authority.slice(index + 1)) };
}

export async function resolvePublicAddress(host, lookupFn = dnsLookup) {
  const family = isIP(host);
  if (family) {
    if (isPrivateAddress(host)) throw ssrf('The media URL points to a private address.');
    return { address: host, family };
  }
  let addresses;
  try {
    addresses = await lookupFn(host, { all: true });
  } catch {
    throw ssrf('Could not resolve the media host.');
  }
  if (!addresses?.length) throw ssrf('Could not resolve the media host.');
  if (addresses.some(({ address }) => isPrivateAddress(address))) {
    throw ssrf('The media URL points to a private address.');
  }
  const first = addresses[0];
  return { address: first.address, family: first.family };
}

const makeHttpAgent = (connect) => {
  const agent = new http.Agent({ keepAlive: false });
  agent.createConnection = (options, callback) => {
    const socket = connect(options);
    const onConnect = () => {
      socket.removeListener('error', onError);
      callback(null, socket);
    };
    const onError = (error) => {
      socket.removeListener('connect', onConnect);
      callback(error);
    };
    socket.once('connect', onConnect);
    socket.once('error', onError);
  };
  return agent;
};

export async function createGuardProxy({
  lookupFn = dnsLookup,
  connect = netConnect,
  port = 0,
} = {}) {
  const sockets = new Set();
  const httpAgent = makeHttpAgent(connect);
  const server = http.createServer();

  server.on('request', async (req, res) => {
    let target;
    try {
      target = new URL(req.url);
    } catch {
      res.writeHead(400);
      res.end(BLOCK_BODY);
      return;
    }
    if (target.protocol !== 'http:') {
      res.writeHead(400);
      res.end(BLOCK_BODY);
      return;
    }
    try {
      const { address, family } = await resolvePublicAddress(target.hostname, lookupFn);
      const port = Number(target.port) || 80;
      const headers = { ...req.headers };
      headers.host = target.host;
      delete headers['proxy-connection'];
      delete headers['proxy-authorization'];
      const upstream = http.request(
        {
          host: address,
          port,
          family,
          method: req.method,
          path: `${target.pathname}${target.search}`,
          headers,
          agent: httpAgent,
        },
        (upstreamRes) => {
          res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
          upstreamRes.pipe(res);
        },
      );
      upstream.on('error', () => {
        if (!res.headersSent) res.writeHead(502);
        res.end();
      });
      req.pipe(upstream);
    } catch {
      res.writeHead(BLOCK_STATUS, { 'content-type': 'text/plain' });
      res.end(BLOCK_BODY);
    }
  });

  server.on('connect', async (req, clientSocket, head) => {
    const { host, port } = parseAuthority(req.url);
    try {
      const { address, family } = await resolvePublicAddress(host, lookupFn);
      const upstream = connect({ host: address, port: port || 443, family });
      const fail = () => {
        clientSocket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
        clientSocket.destroy();
      };
      upstream.once('error', fail);
      upstream.once('connect', () => {
        upstream.removeListener('error', fail);
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head && head.length) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      clientSocket.once('error', () => upstream.destroy());
    } catch {
      clientSocket.write(`HTTP/1.1 ${BLOCK_STATUS} Forbidden\r\n\r\n`);
      clientSocket.end();
    }
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve());
  });

  const address = server.address();
  const proxyUrl = `http://127.0.0.1:${address.port}`;
  let closed = false;

  return {
    url: proxyUrl,
    port: address.port,
    close() {
      if (closed) return Promise.resolve();
      closed = true;
      httpAgent.destroy();
      for (const socket of sockets) socket.destroy();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
