import { timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import { connect as netConnect } from 'node:net';
import { lookup as dnsLookup } from 'node:dns/promises';
import { classifyAddress, stripBrackets } from './media.js';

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
//
// The proxy also (a) requires a per-job credential (F6) and (b) enforces an
// in-flight byte budget (F3): server->client bytes relayed across every
// request/tunnel are summed, and exceeding `maxBytes` destroys the socket(s)
// and invokes `onBudgetExceeded` so the caller can terminate the subprocess.

const BLOCK_STATUS = 403;
const BLOCK_BODY = 'Blocked: private or unresolvable address.\n';
const AUTH_STATUS = 407;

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
  const classification = classifyAddress(host);
  if (classification.family !== null) {
    if (!classification.isPublic) throw ssrf('The media URL points to a private address.');
    return { address: stripBrackets(host), family: classification.family };
  }
  let addresses;
  try {
    addresses = await lookupFn(host, { all: true });
  } catch {
    throw ssrf('Could not resolve the media host.');
  }
  if (!addresses?.length) throw ssrf('Could not resolve the media host.');
  if (addresses.some(({ address }) => !classifyAddress(address).isPublic)) {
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

const safeEqual = (a, b) => {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ba.length > 0 && ba.length === bb.length && timingSafeEqual(ba, bb);
};

export async function createGuardProxy({
  lookupFn = dnsLookup,
  connect = netConnect,
  port = 0,
  token,
  maxBytes = 0,
  onBudgetExceeded,
} = {}) {
  const sockets = new Set();
  const httpAgent = makeHttpAgent(connect);
  const server = http.createServer();

  // In-flight byte budget (F3): cumulative server->client bytes across every
  // request and tunnel. Once exceeded, every further connection is refused and
  // the caller is notified (so it can terminate the subprocess).
  let relayed = 0;
  let budgetExceeded = false;
  const noteRelayed = (n) => {
    if (maxBytes <= 0) return false;
    relayed += n;
    if (relayed > maxBytes) {
      if (!budgetExceeded) {
        budgetExceeded = true;
        onBudgetExceeded?.();
      }
      return true;
    }
    return false;
  };

  // Per-job credential (F6): accept the token either as Proxy-Authorization
  // (Basic, sent by yt-dlp on the CONNECT handshake from the proxy URL's
  // userinfo) or as the X-Proxy-Token header (sent on the HTTP absolute-URI
  // path via `--add-header`).
  const authorized = (req) => {
    if (!token) return true;
    const proxyAuth = req.headers['proxy-authorization'];
    if (proxyAuth) {
      const match = /^Basic\s+(.+)$/iu.exec(proxyAuth);
      if (match) {
        let decoded = '';
        try {
          decoded = Buffer.from(match[1], 'base64').toString('utf8');
        } catch {
          decoded = '';
        }
        if (safeEqual(decoded.split(':')[0], token)) return true;
      }
    }
    return safeEqual(req.headers['x-proxy-token'], token);
  };

  server.on('request', async (req, res) => {
    if (!authorized(req)) {
      res.writeHead(AUTH_STATUS, {
        'proxy-authenticate': 'Basic realm="guard"',
        'content-type': 'text/plain',
      });
      res.end('Proxy authentication required.\n');
      return;
    }
    if (budgetExceeded) {
      res.writeHead(502, { 'content-type': 'text/plain' });
      res.end('Download size limit reached.\n');
      return;
    }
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
      delete headers['x-proxy-token'];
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
          upstreamRes.on('data', (chunk) => {
            if (noteRelayed(chunk.length)) {
              upstreamRes.destroy();
              req.destroy();
              res.destroy();
              return;
            }
            res.write(chunk);
          });
          upstreamRes.on('end', () => res.end());
          upstreamRes.on('error', () => res.destroy());
        },
      );
      upstream.on('error', () => {
        if (!res.headersSent) res.writeHead(502);
        res.end();
      });
      req.pipe(upstream);
    } catch {
      if (!res.headersSent) {
        res.writeHead(BLOCK_STATUS, { 'content-type': 'text/plain' });
      }
      res.end(BLOCK_BODY);
    }
  });

  server.on('connect', async (req, clientSocket, head) => {
    if (!authorized(req)) {
      clientSocket.write(
        `HTTP/1.1 ${AUTH_STATUS} Proxy Authentication Required\r\n` +
          'Proxy-Authenticate: Basic realm="guard"\r\n\r\n',
      );
      clientSocket.end();
      return;
    }
    if (budgetExceeded) {
      clientSocket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      clientSocket.destroy();
      return;
    }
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
        upstream.on('data', (chunk) => {
          if (noteRelayed(chunk.length)) {
            upstream.destroy();
            clientSocket.destroy();
            return;
          }
          clientSocket.write(chunk);
        });
        clientSocket.on('data', (chunk) => {
          if (budgetExceeded) {
            clientSocket.destroy();
            upstream.destroy();
            return;
          }
          upstream.write(chunk);
        });
        upstream.on('end', () => clientSocket.end());
        upstream.on('close', () => clientSocket.end());
        clientSocket.on('close', () => upstream.destroy());
        clientSocket.on('error', () => upstream.destroy());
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
    token,
    get budgetExceeded() {
      return budgetExceeded;
    },
    close() {
      if (closed) return Promise.resolve();
      closed = true;
      httpAgent.destroy();
      for (const socket of sockets) socket.destroy();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
