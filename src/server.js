import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadState, publicState, summarizeState } from './control-plane.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const DEFAULT_PORT = Number(process.env.PORT || 4177);
const BASE_URL = 'http://127.0.0.1';
const ALLOWED_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.?$/i;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8',
};

export function createServer({ statePath } = {}) {
  return http.createServer((req, res) => {
    setSecurityHeaders(res);

    const host = parseHostHeader(req.rawHeaders);
    if (host === null) {
      return json(res, 400, { error: 'bad request' });
    }

    if (typeof req.url !== 'string' || !req.url.startsWith('/') || req.url[1] === '/' || req.url[1] === '\\') {
      return json(res, 400, { error: 'bad request' });
    }

    let url;
    try {
      url = new URL(req.url, BASE_URL);
    } catch {
      return json(res, 400, { error: 'bad request' });
    }
    if (url.origin !== BASE_URL) {
      return json(res, 400, { error: 'bad request' });
    }

    if (!ALLOWED_HOSTS.has(host)) {
      return json(res, 403, { error: 'forbidden' });
    }

    if (req.method !== 'GET' && url.pathname.startsWith('/api/')) {
      return json(res, 405, {
        error: 'AgentDock MVP is read-only',
        read_only: true,
        allowed_methods: ['GET'],
      });
    }

    if (req.method !== 'GET') {
      return json(res, 405, { error: 'method not allowed' });
    }

    try {
      if (url.pathname === '/api/health') {
        return json(res, 200, { status: 'ok', product: 'AgentDock', mode: 'read_only_mvp' });
      }
      if (url.pathname === '/api/state') {
        return json(res, 200, publicState(loadState(statePath)));
      }
      if (url.pathname === '/api/summary') {
        return json(res, 200, summarizeState(loadState(statePath)));
      }
      return serveStatic(url.pathname, res);
    } catch (error) {
      console.error(error);
      return json(res, 500, { error: 'internal error' });
    }
  });
}

function parseHostHeader(rawHeaders = []) {
  const values = [];
  for (let i = 0; i < rawHeaders.length; i += 2) {
    if (rawHeaders[i].toLowerCase() === 'host') {
      values.push(rawHeaders[i + 1]);
    }
  }
  if (values.length !== 1 || !values[0]) {
    return null;
  }

  const value = values[0];
  let host;
  let port;
  if (value.startsWith('[')) {
    const match = /^(\[[0-9a-fA-F:.]+\])(?::([0-9]+))?$/.exec(value);
    if (!match) return null;
    [, host, port] = match;
  } else {
    const match = /^([A-Za-z0-9.-]+)(?::([0-9]+))?$/.exec(value);
    if (!match) return null;
    [, host, port] = match;
    if (!HOSTNAME_RE.test(host)) return null;
  }

  if (port !== undefined && (!/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65535)) {
    return null;
  }

  try {
    new URL(`http://${host}`);
  } catch {
    return null;
  }

  return host.toLowerCase();
}

export function resolveStaticPath(pathname, publicDir = PUBLIC_DIR) {
  const baseDir = path.resolve(publicDir);
  const prefix = baseDir.endsWith(path.sep) ? baseDir : baseDir + path.sep;
  const cleanPath = pathname === '/' ? '/index.html' : pathname;
  const filePath = path.normalize(path.join(baseDir, cleanPath));
  if (!filePath.startsWith(prefix)) {
    return null;
  }
  return filePath;
}

function serveStatic(pathname, res) {
  const filePath = resolveStaticPath(pathname);
  if (!filePath) {
    return json(res, 403, { error: 'forbidden' });
  }
  let stat;
  try {
    stat = fs.lstatSync(filePath);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      return json(res, 404, { error: 'not found' });
    }
    throw error;
  }
  if (!stat.isFile()) {
    return json(res, 404, { error: 'not found' });
  }
  const ext = path.extname(filePath);
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  const stream = fs.createReadStream(filePath, { flags });
  stream.on('open', (fd) => {
    if (res.destroyed || res.writableEnded) {
      stream.destroy();
      return;
    }
    try {
      if (typeof fd === 'number' && !fs.fstatSync(fd).isFile()) {
        stream.destroy();
        json(res, 404, { error: 'not found' });
        return;
      }
    } catch (error) {
      console.error(error);
      stream.destroy();
      json(res, 500, { error: 'internal error' });
      return;
    }
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    stream.pipe(res);
  });
  stream.on('error', (error) => {
    console.error(error);
    stream.destroy();
    if (!res.headersSent) {
      if (!res.destroyed && !res.writableEnded) {
        json(res, 500, { error: 'internal error' });
      }
      return;
    }
    res.destroy();
  });
  res.on('close', () => {
    if (!res.writableFinished) {
      stream.destroy();
    }
  });
}

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body, null, 2));
}

function setSecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; connect-src 'self'");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const server = createServer();
  server.listen(DEFAULT_PORT, '127.0.0.1', () => {
    console.log(`AgentDock listening on http://127.0.0.1:${DEFAULT_PORT}`);
  });
}
