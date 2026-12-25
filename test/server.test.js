import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import * as serverModule from '../src/server.js';

const { createServer } = serverModule;
const PUBLIC_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

async function withServer(fn) {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('GET /api/summary exposes read-only MVP contract', async () => {
  await withServer(async (base) => {
    const response = await fetch(`${base}/api/summary`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.product, 'AgentDock');
    assert.equal(body.mode, 'read_only_mvp');
    assert.equal(body.kpis.pending_approvals, 2);
  });
});

test('POST API calls are fail-closed in MVP', async () => {
  await withServer(async (base) => {
    const response = await fetch(`${base}/api/approvals/apv-101`, { method: 'POST' });
    assert.equal(response.status, 405);
    const body = await response.json();
    assert.equal(body.read_only, true);
  });
});

test('homepage serves compact app shell', async () => {
  await withServer(async (base) => {
    const response = await fetch(`${base}/`);
    assert.equal(response.status, 200);
    const html = await response.text();
    assert.match(html, /AgentDock/);
    assert.match(html, /Today cockpit/);
    assert.match(html, /Pending Approval/);
  });
});

function rawRequest(base, text) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(Number(new URL(base).port), '127.0.0.1', () => socket.end(text));
    let reply = '';
    socket.on('data', (chunk) => { reply += chunk; });
    socket.on('close', () => resolve(reply));
    socket.on('error', reject);
  });
}

function parseRawResponse(raw) {
  const split = raw.indexOf('\r\n\r\n');
  const head = split === -1 ? raw : raw.slice(0, split);
  let body = split === -1 ? '' : raw.slice(split + 4);
  const [statusLine, ...headerLines] = head.split('\r\n');
  const status = Number(statusLine.split(' ')[1]);
  const headers = Object.fromEntries(
    headerLines
      .filter(Boolean)
      .map((line) => {
        const idx = line.indexOf(':');
        return [line.slice(0, idx).toLowerCase(), line.slice(idx + 1).trim()];
      }),
  );
  if (headers['transfer-encoding']?.toLowerCase() === 'chunked') {
    const buf = Buffer.from(body);
    const chunks = [];
    let offset = 0;
    while (offset < buf.length) {
      const lineEnd = buf.indexOf('\r\n', offset);
      if (lineEnd === -1) break;
      const size = Number.parseInt(buf.subarray(offset, lineEnd).toString('ascii'), 16);
      if (Number.isNaN(size) || size === 0) break;
      chunks.push(buf.subarray(lineEnd + 2, lineEnd + 2 + size));
      offset = lineEnd + 2 + size + 2;
    }
    body = Buffer.concat(chunks).toString('utf8');
  }
  return { statusLine, status, headers, body };
}

test('a malformed Host header or request target does not stop the server', async () => {
  await withServer(async (base) => {
    const badHost = parseRawResponse(
      await rawRequest(base, 'GET /api/health HTTP/1.1\r\nHost: bad host\r\nConnection: close\r\n\r\n'),
    );
    assert.equal(badHost.status, 400);
    assert.match(badHost.headers['content-type'], /^application\/json\b/);
    assert.deepEqual(JSON.parse(badHost.body), { error: 'bad request' });

    const badTarget = parseRawResponse(
      await rawRequest(base, 'GET http://[ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'),
    );
    assert.equal(badTarget.status, 400);
    assert.match(badTarget.headers['content-type'], /^application\/json\b/);
    assert.deepEqual(JSON.parse(badTarget.body), { error: 'bad request' });

    assert.equal((await fetch(`${base}/api/health`)).status, 200);
  });
});

test('Host header allows only a single loopback host with valid port', async () => {
  await withServer(async (base) => {
    for (const host of ['127.0.0.1', '127.0.0.1:4177', '127.0.0.1:65535', 'localhost', 'localhost:4177', 'LOCALHOST:80', '[::1]', '[::1]:4177']) {
      const res = parseRawResponse(
        await rawRequest(base, `GET /api/state HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`),
      );
      assert.equal(res.status, 200, `expected 200 for Host: ${host}`);
    }

    for (const host of ['evil.example', 'evil.example:4177', '127.0.0.2:4177', '127.1:4177', 'localhost.evil.example', '[::2]:4177']) {
      const res = parseRawResponse(
        await rawRequest(base, `GET /api/state HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`),
      );
      assert.equal(res.status, 403, `expected 403 for Host: ${host}`);
      assert.deepEqual(JSON.parse(res.body), { error: 'forbidden' });
    }

    const badHostRequests = [
      'GET /api/state HTTP/1.0\r\n\r\n',
      'GET /api/state HTTP/1.1\r\nHost:\r\nConnection: close\r\n\r\n',
      'GET /api/state HTTP/1.1\r\nHost:   \r\nConnection: close\r\n\r\n',
      'GET /api/state HTTP/1.1\r\nHost: 127.0.0.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n',
      'GET /api/state HTTP/1.1\r\nHost: 127.0.0.1\r\nhost: evil.example\r\nConnection: close\r\n\r\n',
      'GET /api/state HTTP/1.1\r\nHost: 127.0.0.1:0\r\nConnection: close\r\n\r\n',
      'GET /api/state HTTP/1.1\r\nHost: 127.0.0.1:65536\r\nConnection: close\r\n\r\n',
      'GET /api/state HTTP/1.1\r\nHost: 127.0.0.1:\r\nConnection: close\r\n\r\n',
      'GET /api/state HTTP/1.1\r\nHost: 127.0.0.1:abc\r\nConnection: close\r\n\r\n',
      'GET /api/state HTTP/1.1\r\nHost: user@127.0.0.1\r\nConnection: close\r\n\r\n',
      'GET /api/state HTTP/1.1\r\nHost: [::1\r\nConnection: close\r\n\r\n',
      'GET /api/state HTTP/1.1\r\nHost: ::1\r\nConnection: close\r\n\r\n',
    ];
    for (const reqText of badHostRequests) {
      const res = parseRawResponse(await rawRequest(base, reqText));
      assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(reqText)}`);
      assert.deepEqual(JSON.parse(res.body), { error: 'bad request' });
    }
  });
});

test('request targets must start with a single slash', async () => {
  await withServer(async (base) => {
    const rejected = [
      'POST //api/approvals/1 HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n',
      'POST /\\api/approvals/1 HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n',
      'GET //127.0.0.1/api/health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n',
      'GET http://127.0.0.1/api/health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n',
      'POST http://127.0.0.1/api/approvals/1 HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n',
      'OPTIONS * HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n',
    ];
    for (const reqText of rejected) {
      const res = parseRawResponse(await rawRequest(base, reqText));
      assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(reqText)}`);
      assert.deepEqual(JSON.parse(res.body), { error: 'bad request' });
    }

    const postApi = parseRawResponse(
      await rawRequest(base, 'POST /api/approvals/1 HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n'),
    );
    assert.equal(postApi.status, 405);
    assert.equal(JSON.parse(postApi.body).read_only, true);
  });
});

test('serveStatic handles unreadable and removed files before headers without crashing', async () => {
  const tmpDir = fs.mkdtempSync(path.join(PUBLIC_DIR, '.tmp-static-err-'));
  const tmpName = path.basename(tmpDir);
  const unreadablePath = path.join(tmpDir, 'unreadable.txt');
  const vanishPath = path.join(tmpDir, 'vanish.txt');
  fs.writeFileSync(unreadablePath, 'secret');
  fs.chmodSync(unreadablePath, 0o000);
  fs.writeFileSync(vanishPath, 'temporary');

  try {
    await withServer(async (base) => {
      const unreadableRes = await fetch(`${base}/${tmpName}/unreadable.txt`);
      assert.equal(unreadableRes.status, 500);
      const unreadableBody = await unreadableRes.text();
      assert.deepEqual(JSON.parse(unreadableBody), { error: 'internal error' });
      assert.doesNotMatch(unreadableBody, new RegExp(tmpName));

      const origCreateReadStream = fs.createReadStream;
      const m = mock.method(fs, 'createReadStream', (p, opts) => {
        if (p === vanishPath) {
          fs.unlinkSync(p);
        }
        return origCreateReadStream(p, opts);
      });
      try {
        const vanishRes = await fetch(`${base}/${tmpName}/vanish.txt`);
        assert.equal(vanishRes.status, 500);
        assert.deepEqual(await vanishRes.json(), { error: 'internal error' });
      } finally {
        m.mock.restore();
      }

      assert.equal((await fetch(`${base}/api/health`)).status, 200);
    });
  } finally {
    if (fs.existsSync(unreadablePath)) {
      fs.chmodSync(unreadablePath, 0o600);
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('serveStatic destroys response on mid-stream error after headers', async () => {
  let activeStream;
  const m = mock.method(fs, 'createReadStream', () => {
    let pushed = false;
    activeStream = new Readable({
      read() {
        if (!pushed) {
          pushed = true;
          this.push('partial');
          setImmediate(() => this.emit('error', new Error('simulated read failure')));
        }
      },
    });
    setImmediate(() => activeStream.emit('open'));
    return activeStream;
  });

  try {
    await withServer(async (base) => {
      const reply = await rawRequest(base, 'GET /index.html HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n');
      assert.match(reply, /^HTTP\/1\.1 200/);
      assert.equal(activeStream.destroyed, true);
      assert.equal((await fetch(`${base}/api/health`)).status, 200);
    });
  } finally {
    m.mock.restore();
    activeStream?.destroy();
  }
});

test('serveStatic accepts regular files only', async () => {
  const tmpDir = fs.mkdtempSync(path.join(PUBLIC_DIR, '.tmp-static-reg-'));
  const tmpName = path.basename(tmpDir);
  const subDir = path.join(tmpDir, 'subdir');
  const symlinkPath = path.join(tmpDir, 'link.json');
  const fifoPath = path.join(tmpDir, 'pipe');
  const regularPath = path.join(tmpDir, 'ok.txt');
  fs.mkdirSync(subDir);
  fs.symlinkSync(path.join(PUBLIC_DIR, '..', 'package.json'), symlinkPath);
  fs.writeFileSync(regularPath, 'ok');
  let hasFifo = false;
  try {
    execFileSync('mkfifo', [fifoPath]);
    hasFifo = true;
  } catch {
    hasFifo = false;
  }

  try {
    await withServer(async (base) => {
      assert.equal((await fetch(`${base}/${tmpName}/subdir`)).status, 404);
      assert.equal((await fetch(`${base}/${tmpName}/link.json`)).status, 404);
      if (hasFifo) {
        const fifoRes = await fetch(`${base}/${tmpName}/pipe`, { signal: AbortSignal.timeout(500) });
        assert.equal(fifoRes.status, 404);
      }
      const okRes = await fetch(`${base}/${tmpName}/ok.txt`);
      assert.equal(okRes.status, 200);
      assert.equal(await okRes.text(), 'ok');
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('serveStatic closes read stream when client disconnects', async () => {
  let activeStream;
  let resolveClosed;
  let rejectClosed;
  const streamClosed = new Promise((resolve, reject) => {
    resolveClosed = resolve;
    rejectClosed = reject;
  });

  const m = mock.method(fs, 'createReadStream', () => {
    let pushed = false;
    activeStream = new Readable({
      read() {
        if (!pushed) {
          pushed = true;
          this.push('hello');
        }
      },
    });
    activeStream.on('close', () => resolveClosed());
    setImmediate(() => activeStream.emit('open'));
    return activeStream;
  });

  const timer = setTimeout(() => rejectClosed(new Error('stream was not closed on disconnect')), 500);
  try {
    await withServer(async (base) => {
      await new Promise((resolve, reject) => {
        const socket = net.connect(Number(new URL(base).port), '127.0.0.1', () => {
          socket.write('GET /index.html HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n');
        });
        socket.once('data', () => {
          socket.destroy();
          resolve();
        });
        socket.on('error', reject);
      });
      await streamClosed;
      assert.equal(activeStream.destroyed, true);
    });
  } finally {
    clearTimeout(timer);
    m.mock.restore();
    activeStream?.destroy();
  }
});

test('resolveStaticPath enforces the path separator boundary', async () => {
  assert.equal(typeof serverModule.resolveStaticPath, 'function');
  assert.equal(serverModule.resolveStaticPath('/', '/srv/public'), '/srv/public/index.html');
  assert.equal(serverModule.resolveStaticPath('/app.js', '/srv/public'), '/srv/public/app.js');
  assert.equal(serverModule.resolveStaticPath('/../public-other/secret.txt', '/srv/public'), null);
  assert.equal(serverModule.resolveStaticPath('/..', '/srv/public'), null);
  assert.equal(serverModule.resolveStaticPath('/.', '/srv/public'), null);

  await withServer(async (base) => {
    const res = await fetch(`${base}/../package.json`);
    assert.equal(res.status, 404);
  });
});

test('internal errors do not reveal server paths', async () => {
  const server = createServer({ statePath: '/nonexistent/private/state.json' });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/state`);
    assert.equal(response.status, 500);
    assert.doesNotMatch(await response.text(), /nonexistent/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
