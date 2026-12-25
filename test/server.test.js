import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { createServer } from '../src/server.js';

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

test('a malformed Host header or request target does not stop the server', async () => {
  await withServer(async (base) => {
    assert.match(await rawRequest(base, 'GET /api/health HTTP/1.1\r\nHost: bad host\r\nConnection: close\r\n\r\n'), /^HTTP\/1\.1 200/);
    assert.match(await rawRequest(base, 'GET http://[ HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'), /^HTTP\/1\.1 400/);
    assert.equal((await fetch(`${base}/api/health`)).status, 200);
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
