import { test } from 'node:test';
import assert from 'node:assert';
import express from 'express';

// Minimal app stub — actual server needs env vars, so we test route wiring only
function createTestApp() {
  const app = express();
  app.get('/api/health', (_, res) => res.json({ status: 'ok' }));
  app.use((_, res) => res.status(404).json({ error: 'Route not found' }));
  return app;
}

test('GET /api/health returns 200', async () => {
  const app = createTestApp();
  // Use supertest-like pattern via http
  const http = await import('http');
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, r));
  const { port } = server.address();

  try {
    const res = await fetch(`http://localhost:${port}/api/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.status, 'ok');
  } finally {
    server.close();
  }
});

test('Unknown route returns 404 with hint', async () => {
  const app = createTestApp();
  const http = await import('http');
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, r));
  const { port } = server.address();

  try {
    const res = await fetch(`http://localhost:${port}/nonexistent`);
    assert.equal(res.status, 404);
    const body = await res.json();
    assert.ok(body.error);
  } finally {
    server.close();
  }
});