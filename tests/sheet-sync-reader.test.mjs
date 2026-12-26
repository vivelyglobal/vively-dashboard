/* Sheet sync phase 1: the hardened read. A stand-in fetch answers the way docs.google.com does and records every URL it
   is asked for. No network. The sheet id is invented. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const SS = require('../server/sheet-sync.js');

const ID = '1FAKEfakeFAKEfakeFAKEfakeFAKEfake0001';
const SET = { sheetId: ID, gid: '123456', published: false };
const CSV = 'Name,IG,Date,Time\nSample One,@sample_one,2027-02-01,14:00\n';

const fake = (script) => {
  const calls = [];
  const f = async (url, opts) => {
    calls.push({ url: String(url), redirect: opts && opts.redirect });
    const r = script(String(url), calls.length);
    if (r instanceof Error) throw r;
    return r;
  };
  f.calls = calls;
  return f;
};
const csv = (body) => new Response(body, { status: 200, headers: { 'content-type': 'text/csv' } });
const redirect = (to) => new Response(null, { status: 302, headers: { location: to } });
const rejects = async (p, code) => { await assert.rejects(p, (e) => e.code === code); };

test('reads the tab as CSV from docs.google.com only, with manual redirects', async () => {
  const f = fake(() => csv(CSV));
  const rows = await SS.readSheet(f, SET);
  assert.deepEqual(rows[0], ['Name', 'IG', 'Date', 'Time']);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].url, 'https://docs.google.com/spreadsheets/d/' + ID + '/export?format=csv&gid=123456');
  assert.equal(f.calls[0].redirect, 'manual');
});

test('a redirect inside docs.google.com is followed; to any other host it is refused and nothing else is fetched', async () => {
  const ok = fake((u, n) => (n === 1 ? redirect('https://docs.google.com/spreadsheets/d/' + ID + '/export?format=csv&gid=123456&x=1') : csv(CSV)));
  assert.equal((await SS.readSheet(ok, SET)).length, 2);
  for (const evil of ['https://evil.example/steal', 'http://docs.google.com/x', 'https://docs.google.com.evil.example/x', 'https://169.254.169.254/latest/meta-data', 'file:///etc/passwd']) {
    const f = fake((u, n) => (n === 1 ? redirect(evil) : csv(CSV)));
    await rejects(SS.readSheet(f, SET), 'bad-response');
    assert.equal(f.calls.length, 1, 'never asked for ' + evil);
  }
});

test('a hop to the Google sign-in page means "not shared"', async () => {
  const f = fake(() => redirect('https://accounts.google.com/ServiceLogin?continue=x'));
  await rejects(SS.readSheet(f, SET), 'not-shared');
  const g = fake(() => new Response('', { status: 403 }));
  await rejects(SS.readSheet(g, SET), 'not-shared');
});

test('an endless redirect chain stops', async () => {
  const f = fake(() => redirect('https://docs.google.com/spreadsheets/d/' + ID + '/export?format=csv&gid=123456'));
  await rejects(SS.readSheet(f, SET), 'bad-response');
  assert.ok(f.calls.length <= 5);
});

test('a web page instead of CSV, an empty body and a 404 are plain errors', async () => {
  await rejects(SS.readSheet(fake(() => csv('<!DOCTYPE html><html><title>Sign in</title></html>')), SET), 'not-shared');
  await rejects(SS.readSheet(fake(() => csv('   \n')), SET), 'empty');
  await rejects(SS.readSheet(fake(() => new Response('', { status: 404 })), SET), 'sheet-missing');
  await rejects(SS.readSheet(fake(() => new Response('', { status: 500 })), SET), 'google-down');
});

test('more than 8 MB is cut off while reading', async () => {
  const big = 'a,b\n' + 'x'.repeat(9 * 1024 * 1024);
  await rejects(SS.readSheet(fake(() => csv(big)), SET), 'too-big');
});

test('too many rows or columns is refused after the read', async () => {
  await rejects(SS.readSheet(fake(() => csv('a,b\n' + Array.from({ length: 2100 }, () => 'x,y').join('\n'))), SET), 'too-many-rows');
  await rejects(SS.readSheet(fake(() => csv(Array.from({ length: 70 }, () => 'c').join(','))), SET), 'too-many-cols');
});

test('a timeout or a network failure gives a short message with no sheet id, URL or error text', async () => {
  for (const err of [Object.assign(new Error('timeout at https://docs.google.com/spreadsheets/d/' + ID), { name: 'TimeoutError' }), new Error('getaddrinfo ENOTFOUND ' + ID)]) {
    try { await SS.readSheet(fake(() => err), SET); assert.fail('should throw'); }
    catch (e) {
      assert.equal(e.code, 'google-down');
      assert.ok(!e.message.includes(ID) && !/https?:/.test(e.message) && !/ENOTFOUND/.test(e.message), e.message);
    }
  }
});

test('a bad id or gid in stored settings is refused before any request', async () => {
  const f = fake(() => csv(CSV));
  await rejects(SS.readSheet(f, { sheetId: 'short', gid: '1' }), 'bad-link');
  await rejects(SS.readSheet(f, { sheetId: ID, gid: '1/../../x' }), 'bad-link');
  await rejects(SS.readSheet(f, { sheetId: ID + '/../../x', gid: '1' }), 'bad-link');
  assert.equal(f.calls.length, 0);
});
