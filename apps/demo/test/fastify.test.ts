import assert from 'node:assert/strict';
import { test } from 'node:test';
import fastify from '../src/shims/fastify.ts';

const at = (path: string) => new URL(path, 'http://demo.invalid');

test('routes by method and path, and reads parameters, queries and bodies', async () => {
  const app = fastify();
  const schema = { querystring: { properties: { limit: { type: 'integer', default: 50 }, offset: { type: 'integer' } } } };
  app.get('/api/runs/:id/items', { schema }, (req) => ({ id: req.params.id, ...req.query }));
  app.post('/api/runs/:id', (req, reply) => reply.code(201).send(req.body));

  assert.deepEqual(await (await app.handle(at('/api/runs/2026%2FW51/items?offset=10'))).json(), { id: '2026/W51', limit: 50, offset: 10 });
  const made = await app.handle(at('/api/runs/1'), { method: 'POST', body: '{"note":"ok"}' });
  assert.equal(made.status, 201);
  assert.deepEqual(await made.json(), { note: 'ok' });
  assert.equal((await app.handle(at('/api/runs/1'))).status, 404, 'the right path with the wrong method');
});

test('a sign-in check that answers stops the request', async () => {
  const app = fastify();
  let reached = false;
  const preHandler = (req: { headers: Record<string, string> }, reply: { code(n: number): { send(p: unknown): unknown } }) =>
    req.headers['x-user'] ? undefined : reply.code(401).send({ error: 'Sign in first.' });
  app.get('/api/me', { preHandler }, () => ((reached = true), { ok: true }));

  assert.equal((await app.handle(at('/api/me'))).status, 401);
  assert.equal(reached, false);
  assert.equal((await app.handle(at('/api/me'), { headers: { 'X-User': 'sam' } })).status, 200);
});

test('text answers keep their own type', async () => {
  const app = fastify();
  app.get('/api/export.csv', (_req, reply) => reply.header('content-type', 'text/csv').send('a,b'));
  const res = await app.handle(at('/api/export.csv'));
  assert.equal(res.headers.get('content-type'), 'text/csv');
  assert.equal(await res.text(), 'a,b');
});
