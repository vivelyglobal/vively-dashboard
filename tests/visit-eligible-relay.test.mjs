/* The relay's server-internal experienceOf(): one string, only for a valid id, null on any failure. Made-up data, no network. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const express = require('express');
const api = require('../server/website-api.js');
const ENV = { WEBSITE_API_URL: 'https://website.example.invalid/api', WEBSITE_SERVICE_KEY_READ: 'test-read-key-0123456789abcdef-0123456789', NODE_ENV: 'test', WEBSITE_SECTION_EMAILS: 'staff@example.test' };
const WID = 'ca0000000000000000000001';
const reply = (body, status = 200) => ({ ok: status === 200, status, headers: new Map(), text: async () => JSON.stringify(body), json: async () => body });
let clock = 1e12;
function mount(fetchImpl, env = ENV) { return api.mountWebsiteApi(express(), { requireStaff: (h) => h, env, fetchImpl, now: () => clock, cacheMs: 1000 }); }
const quiet = async (fn) => { const e = console.error, l = console.log; console.error = () => {}; console.log = () => {}; try { return await fn(); } finally { console.error = e; console.log = l; } };

test('RELAY experienceOf: returns only the experience type string, needs a valid id, asks the website once for the same id', async () => {
  const calls = [];
  const r = await quiet(async () => mount(async (url) => { calls.push(url); return reply({ id: WID, state: 'live', version: 1, fields: { title: 'T', experienceType: 'Offline Visit Needed', venueAddress: 'secret place' } }); }));
  assert.equal(await r.experienceOf(WID), 'Offline Visit Needed');
  assert.equal(await r.experienceOf(WID), 'Offline Visit Needed'); assert.equal(calls.length, 1, 'cached');
  for (const bad of ['', 'x', WID.toUpperCase(), WID + 'a', null, undefined, { $ne: 1 }, [WID]]) assert.equal(await r.experienceOf(bad), null);
  assert.equal(calls.length, 1, 'a bad id never reaches the website');
});

test('RELAY experienceOf: a website failure, a missing field or an unconfigured relay gives null', async () => {
  const down = await quiet(async () => mount(async () => reply({ ok: false }, 500)));
  assert.equal(await quiet(() => down.experienceOf(WID)), null);
  const none = await quiet(async () => mount(async () => reply({ id: WID, state: 'live', version: 1, fields: { title: 'T' } })));
  assert.equal(await none.experienceOf(WID), null);
  const off = await quiet(async () => mount(async () => reply({}), {}));
  assert.equal(await off.experienceOf(WID), null);
});

const withRev = (state, kind = 'edit') => reply({ id: WID, state: 'live', version: 2, fields: { title: 'T', experienceType: 'Online Only (No-visit)' },
  revision: { id: 'ab0000000000000000000009', kind, state, version: 1, fields: { experienceType: 'Hybrid Model' } } });

test('RELAY experienceOf: only a revision of kind edit in state pending (waiting for approval) overlays the live listing', async () => {
  clock += 1e6;
  assert.equal(await (await quiet(async () => mount(async () => withRev('pending')))).experienceOf(WID), 'Hybrid Model');
  for (const s of ['draft', 'changes_requested', 'rejected', 'applied', 'withdrawn', 'approved', 'live', '', null]) {
    clock += 1e6;
    const r = await quiet(async () => mount(async () => withRev(s)));
    assert.equal(await quiet(() => r.experienceOf(WID)), s === 'draft' || s === 'changes_requested' ? 'Online Only (No-visit)' : null, 'state ' + s + ': ignored (draft, changes_requested) or refused by the shape check (unknown) and never flips to Hybrid Model');
  }
  clock += 1e6;
  assert.equal(await (await quiet(async () => mount(async () => withRev('pending', 'listing')))).experienceOf(WID), 'Online Only (No-visit)', 'a listing-kind revision never overlays');
});

test('RELAY experienceOf: 60 s cache per id: a hit asks the website no second time; after 60 s it asks again', async () => {
  clock += 1e6; let n = 0;
  const r = await quiet(async () => mount(async () => { n++; return reply({ id: WID, state: 'live', version: 1, fields: { experienceType: 'Hybrid Model' } }); }));
  await r.experienceOf(WID); await r.experienceOf(WID); await r.experienceOf(WID);
  assert.equal(n, 1);
  clock += 59000; await r.experienceOf(WID); assert.equal(n, 1);
  clock += 2000; await r.experienceOf(WID); assert.equal(n, 2);
});

test('RELAY experienceOf: a failure is cached for 60 s too, logged once per few minutes with no id or content, and uses a 2 s timeout', async () => {
  clock += 1e6; let n = 0; const signals = [];
  const r = await quiet(async () => mount(async (url, init) => { n++; signals.push(init && init.signal); return reply({ ok: false }, 500); }));
  const lines = []; const e0 = console.error; console.error = (...a) => lines.push(a.join(' '));
  try {
    for (let i = 0; i < 5; i++) assert.equal(await r.experienceOf(WID), null);
    assert.equal(n, 1, 'five calls, one website read');
    clock += 61000; await r.experienceOf(WID); assert.equal(n, 2);
    clock += 61000; await r.experienceOf(WID); assert.equal(n, 3);
  } finally { console.error = e0; }
  const mine = lines.filter((l) => /Experience type could not be read/.test(l));
  assert.equal(mine.length, 1, 'three failures within 5 minutes: one log line');
  assert.ok(!mine[0].includes(WID) && !/website\.example|test-read-key/.test(mine[0]));
  clock += 6 * 60000; console.error = (...a) => lines.push(a.join(' '));
  try { await r.experienceOf(WID); } finally { console.error = e0; }
  assert.equal(lines.filter((l) => /Experience type could not be read/.test(l)).length, 2, 'logged again after 5 minutes');
  assert.ok(signals[0] && signals[0].aborted === false);
  const fs = await import('node:fs'); const src = fs.readFileSync(new URL('../server/website-api.js', import.meta.url), 'utf8');
  assert.match(src, /XP_TIMEOUT_MS = 2000/);
});
