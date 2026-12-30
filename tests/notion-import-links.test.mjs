import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const server = readFileSync(new URL('../server.js', import.meta.url), 'utf8');
const resolver = server.slice(server.indexOf('async function resolveDataSourceId('), server.indexOf('function extractNotionValue('));
const resolveWith = (routes) => new Function('notionFetch', resolver + '\nreturn resolveDataSourceId;')(async (path) => {
  if (Object.hasOwn(routes, path)) return routes[path];
  throw Object.assign(new Error('Not found'), { status: 404 });
});

test('imports a database ID and an already resolved data source ID', async () => {
  const resolve = resolveWith({ '/databases/db': { data_sources: [{ id: 'source' }] }, '/data_sources/source': {} });
  assert.equal(await resolve('db'), 'source');
  assert.equal(await resolve('source'), 'source');
});

test('resolves a containing page across paginated children after a database 404', async () => {
  const resolve = resolveWith({
    '/blocks/page/children?page_size=100': { results: [], has_more: true, next_cursor: 'next' },
    '/blocks/page/children?page_size=100&start_cursor=next': { results: [{ type: 'child_database', id: 'db' }] },
    '/databases/db': { data_sources: [{ id: 'source' }] }
  });
  assert.equal(await resolve('page'), 'source');
});

test('reports how to grant access when the database cannot be read', async () => {
  await assert.rejects(resolveWith({})('private'), /Connections.*Vively Dashboard/);
});
