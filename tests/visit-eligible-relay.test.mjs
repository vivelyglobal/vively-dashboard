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
function mount(fetchImpl, env = ENV) { return api.mountWebsiteApi(express(), { requireStaff: (h) => h, env, fetchImpl, now: () => Date.now(), cacheMs: 1000 }); }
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

test('RELAY experienceOf: a waiting edit overlays the live listing, as in the dashboard Edit tab', async () => {
  const r = await quiet(async () => mount(async () => reply({ id: WID, state: 'live', version: 2, fields: { title: 'T', experienceType: 'Online Only (No-visit)' },
    revision: { id: 'ab0000000000000000000009', kind: 'edit', state: 'pending', version: 1, fields: { experienceType: 'Hybrid Model' } } })));
  assert.equal(await r.experienceOf(WID), 'Hybrid Model');
});
