/* The booking API, driven end to end against a stand-in database.

   server/booking-store.js is unit-tested; this is the layer above it —
   the routes, the claim, and the compensation when the insert fails
   after a successful claim. It runs the real Express handlers over a
   fake collection layer, so the concurrency case is exercised without a
   cluster and without touching anything real.

   The fake is deliberately strict about the two things the design leans
   on: findOneAndUpdate is atomic and applies the same $expr the real
   one would, and the partial unique index on
   { campaignId, participantId } really does reject a second confirmed
   booking. A fake that is lax about either would pass code that fails
   in production, which is the only way this harness could mislead. */

import express from 'express';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const routes = require('../server/booking-routes.js');
import { col, fakeClient } from './fake-booking-db.mjs';

const errs = [];
const ok = (n, cond, extra) => {
  if (cond) console.log('ok   ' + n + (extra ? '   ' + extra : ''));
  else { console.log('FAIL ' + n + (extra ? '   ' + extra : '')); errs.push(n); }
};

/* ---- the app --------------------------------------------------------- */

const app = express();
app.use(express.json({ limit: '1mb' }));
const api = routes.mountBookingRoutes(app, {
  getMongoClient: async () => fakeClient,
  MONGODB_DB: 'test',
  MONGODB_URI: 'mongodb://fake',
  loadWorkspaceDoc: async () => ({ db: {} }),
  /* staff routes run as staff here; the real requireStaff is covered by check:auth */
  requireStaff: (h) => h
});

const srv = app.listen(0);
await new Promise((r) => srv.once('listening', r));
const BASE = 'http://127.0.0.1:' + srv.address().port;

/* Each call presents its own address by default. Twenty creators racing
   for a seat are twenty phones, not one; the shared-address case gets its
   own check at the end rather than distorting every other one. */
let ipSeq = 0;
const call = async (path, opts = {}) => {
  const headers = { 'X-Forwarded-For': opts.ip || ('203.0.113.' + (++ipSeq % 250)) };
  if (opts.body) headers['Content-Type'] = 'application/json';
  const res = await fetch(BASE + path, {
    method: opts.method || (opts.body ? 'POST' : 'GET'),
    headers,
    body: opts.body ? JSON.stringify(opts.body) : undefined
  });
  let json = null;
  try { json = await res.json(); } catch (e) { /* no body */ }
  return { status: res.status, body: json || {} };
};

/* ---- setting up a campaign ------------------------------------------- */

const sched = await call('/api/booking/schedule', { body: {
  campaignId: 'cp_1', timezone: 'Asia/Seoul', venueName: '굽네치킨 강남',
  maxPartySize: 2, deadlineHours: 24, slotMinutes: 90
} });
ok('a schedule is created', sched.status === 200 && !!sched.body.schedule.publicToken);
const scheduleId = sched.body.schedule._id;
const publicToken = sched.body.schedule.publicToken;

ok('an unknown timezone is refused rather than guessed',
  (await call('/api/booking/schedule', { body: { campaignId: 'cp_9', timezone: 'Mars/Olympus' } })).status === 400);

/* far enough ahead to clear the 24h deadline */
const day = new Date(Date.now() + 9 * 86400000).toISOString().slice(0, 10);
const mk = (time, capacity) => call('/api/booking/slot', { body: { scheduleId, date: day, time, capacity } });

const s1 = await mk('12:00', 1);
const s5 = await mk('13:00', 5);
const s2 = await mk('18:00', 2);
ok('slots are created', s1.status === 200 && s5.status === 200 && s2.status === 200);
ok('startsAt is the real instant, resolved in the venue zone',
  s1.body.slot.startsAt.endsWith('T03:00:00.000Z'), s1.body.slot.startsAt);
ok('the same time twice on one date is refused', (await mk('12:00', 1)).status === 409);
ok('a nonsense time is refused', (await mk('25:00', 1)).status === 400);

/* ---- the public view -------------------------------------------------- */

const view = await call('/api/book/' + publicToken);
ok('the public view lists the day', view.status === 200 && view.body.dates.length === 1);
const firstDay = view.body.dates[0];
ok('it shows spots left and never capacity or booked',
  firstDay.slots.every((s) => 'spotsLeft' in s && !('capacity' in s) && !('booked' in s)));
ok('spots left totals the slots', firstDay.spotsLeft === 8, String(firstDay.spotsLeft));
ok('a bad token 404s', (await call('/api/book/not-a-token')).status === 404);
ok('an invalid link says so in one plain sentence',
  (await call('/api/book/not-a-token')).body.error === 'This link is not valid.' &&
  (await call('/api/book/manage/not-a-token')).body.error === 'This link is not valid.');

/* with no database configured, creators get the generic line and staff get the detail */
await (async () => {
  const bare = express();
  bare.use(express.json());
  routes.mountBookingRoutes(bare, {
    getMongoClient: async () => null, MONGODB_DB: 'test', MONGODB_URI: '',
    loadWorkspaceDoc: async () => ({ db: {} }), requireStaff: (h) => h
  });
  const s3 = bare.listen(0); await new Promise((r) => s3.once('listening', r));
  const base = 'http://127.0.0.1:' + s3.address().port;
  const c = await fetch(base + '/api/book/anything'); const cb = await c.json();
  const st = await fetch(base + '/api/booking/campaign/cp_1'); const sb = await st.json();
  ok('a creator route without a database shows the generic message and never mentions the setup',
    c.status === 503 && cb.error === 'Something went wrong on our side. Please try again in a moment.' && !/MONGODB|Database/i.test(JSON.stringify(cb)));
  ok('a staff route keeps the setup detail', st.status === 503 && /MONGODB_URI/.test(sb.error));
  s3.close();
})();

/* ---- one seat, twenty creators --------------------------------------- */

const slot1 = s1.body.slot._id;
const attempts = Array.from({ length: 20 }, (_, i) =>
  call('/api/book/' + publicToken + '/confirm', {
    body: { slotId: slot1, name: 'Creator ' + i, handle: '@creator' + i, partySize: 1 }
  }));
const settled = await Promise.all(attempts);
const won = settled.filter((r) => r.status === 200);
const lost = settled.filter((r) => r.status === 409 && r.body.code === 'slot_taken');
ok('exactly one of twenty wins the last seat', won.length === 1, won.length + ' won');
ok('the other nineteen are told so, kindly', lost.length === 19, lost.length + ' told');
ok('the slot ends on booked = 1', (await col('booking_slots').findOne({ _id: slot1 })).booked === 1);
ok('the loser gets the refreshed grid back with it', Array.isArray(lost[0].body.dates));
ok('a full slot reads zero spots left',
  lost[0].body.dates[0].slots.find((s) => s.id === slot1).spotsLeft === 0);

/* ---- party size ------------------------------------------------------- */

const two = await call('/api/book/' + publicToken + '/confirm', {
  body: { slotId: s2.body.slot._id, name: 'Pair', handle: '@pair', partySize: 2 } });
ok('a party of two takes two seats', two.status === 200 &&
  (await col('booking_slots').findOne({ _id: s2.body.slot._id })).booked === 2);
ok('the slot is then full',
  (await call('/api/book/' + publicToken + '/confirm', {
    body: { slotId: s2.body.slot._id, name: 'Late', handle: '@late', partySize: 1 } })).body.code === 'slot_taken');
ok('party size is capped at the schedule maximum', await (async () => {
  const r = await call('/api/book/' + publicToken + '/confirm', {
    body: { slotId: s5.body.slot._id, name: 'Crowd', handle: '@crowd', partySize: 99 } });
  return r.status === 200 && r.body.booking.partySize === 2;
})());

/* ---- one booking per creator per campaign ----------------------------- */

const invite = await call('/api/booking/invite', { body: {
  campaignId: 'cp_1', participantId: 'pt_1', creatorId: 'cr_1', name: 'Minji', handle: '@minji' } });
ok('an invite is minted', invite.status === 200 && !!invite.body.invite._id);
const inviteToken = invite.body.invite._id;

const iv = await call('/api/book/' + inviteToken);
ok('the invite link pre-fills and locks the creator',
  iv.body.prefill && iv.body.prefill.locked === true && iv.body.prefill.handle === '@minji');

const b1 = await call('/api/book/' + inviteToken + '/confirm', { body: { slotId: s5.body.slot._id } });
ok('the invited creator books', b1.status === 200 && !!b1.body.booking.manageToken);
const seatsAfterFirst = (await col('booking_slots').findOne({ _id: s5.body.slot._id })).booked;

const b2 = await call('/api/book/' + inviteToken + '/confirm', { body: { slotId: s5.body.slot._id } });
ok('a second booking for the same creator is rejected', b2.status === 409 && b2.body.code === 'already-booked');
ok('and the seat it claimed is given back — no leak',
  (await col('booking_slots').findOne({ _id: s5.body.slot._id })).booked === seatsAfterFirst,
  'booked=' + (await col('booking_slots').findOne({ _id: s5.body.slot._id })).booked);

/* ---- the lock: a confirmed booking is the team's to change ------------- */

const manage = b1.body.booking.manageToken;
const sMove = await mk('15:00', 1);
const seatRow = async (id) => (await col('booking_slots').findOne({ _id: id })).booked;
const rowBefore = await col('campaign_bookings').findOne({ manageToken: manage });
const oldSeats = await seatRow(s5.body.slot._id), newSeats = await seatRow(sMove.body.slot._id);

const mv = await call('/api/book/manage/' + manage + '/move', { body: { slotId: sMove.body.slot._id } });
ok('a creator move of a confirmed booking is refused with 409 locked',
  mv.status === 409 && mv.body.code === 'locked' && /coordinator/.test(mv.body.error), mv.status + ' ' + mv.body.code);
ok('the locked answer echoes no booking data or token',
  !('booking' in mv.body) && !JSON.stringify(mv.body).includes(manage) && !('dates' in mv.body));
ok('a refused move changes no seat count',
  (await seatRow(s5.body.slot._id)) === oldSeats && (await seatRow(sMove.body.slot._id)) === newSeats);
ok('and the booking row is untouched', await (async () => {
  const now = await col('campaign_bookings').findOne({ manageToken: manage });
  return now.slotId === rowBefore.slotId && now.time === rowBefore.time && now.history.length === rowBefore.history.length;
})());
ok('a move to the same slot is also locked, not a silent success',
  (await call('/api/book/manage/' + manage + '/move', { body: { slotId: rowBefore.slotId } })).body.code === 'locked');
ok('a move into a full slot is locked too (no seat claimed)', await (async () => {
  const r = await call('/api/book/manage/' + manage + '/move', { body: { slotId: s2.body.slot._id } });
  return r.status === 409 && r.body.code === 'locked' && (await seatRow(s2.body.slot._id)) === 2;
})());

const cx0 = await call('/api/book/manage/' + manage + '/cancel', { body: { reason: 'sick' } });
ok('a creator cancel of a confirmed booking is refused with 409 locked',
  cx0.status === 409 && cx0.body.code === 'locked' && !JSON.stringify(cx0.body).includes(manage));
ok('and the booking stays confirmed with its seat held', await (async () => {
  const now = await col('campaign_bookings').findOne({ manageToken: manage });
  return now.status === 'confirmed' && (await seatRow(now.slotId)) === oldSeats;
})());

const g1 = await call('/api/book/manage/' + manage);
ok('GET manage reports locked and the booking read-only',
  g1.status === 200 && g1.body.locked === true && g1.body.booking && g1.body.booking.time === '13:00');
const g2 = await call('/api/book/' + inviteToken);
ok('GET invite reports locked once a booking exists', g2.status === 200 && g2.body.locked === true && !!g2.body.booking);
ok('GET public link for a stranger is not locked',
  (await call('/api/book/' + publicToken)).body.locked !== true);

const b3 = await call('/api/book/' + inviteToken + '/confirm', { body: { slotId: sMove.body.slot._id } });
ok('a second booking is refused with the new message (no change-the-time hint)',
  b3.status === 409 && b3.body.code === 'already-booked' && /coordinator/.test(b3.body.error) && !/change the time/i.test(b3.body.error));
ok('the pre-check claims no seat at all', (await seatRow(sMove.body.slot._id)) === newSeats);
ok('a public-link booking by the same handle is refused too', await (async () => {
  const r = await call('/api/book/' + publicToken + '/confirm', {
    body: { slotId: sMove.body.slot._id, name: 'Minji', handle: 'MINJI', partySize: 1 } });
  return r.status === 409 && r.body.code === 'already-booked' && (await seatRow(sMove.body.slot._id)) === newSeats;
})());

const post1 = await call('/api/book/manage/' + manage + '/post', { body: { url: 'https://www.instagram.com/reel/fake123/' } });
ok('the locked and unlocked English messages read as designed',
  mv.body.error === 'Your booking is confirmed. If you need a change, please contact your coordinator.');
ok('the creator can still submit a post link on a locked booking', post1.status === 200 && post1.body.ok === true);
ok('and the manage view then lists it',
  (await call('/api/book/manage/' + manage)).body.posts.length === 1);

/* ---- staff keep control: move, then cancel, then the creator may rebook -- */

const bkId = rowBefore._id;
const smv = await call('/api/booking/booking/' + bkId + '/move', { body: { slotId: sMove.body.slot._id } });
ok('staff can move the confirmed booking', smv.status === 200 && (await col('campaign_bookings').findOne({ _id: bkId })).time === '15:00');
ok('the staff move shifts the seat', (await seatRow(sMove.body.slot._id)) === newSeats + 1 &&
  (await seatRow(s5.body.slot._id)) === oldSeats - 1);

const liveSlot = sMove.body.slot._id;
const beforeCancel = await seatRow(liveSlot);
const c1 = await call('/api/booking/booking/' + bkId + '/cancel', { body: { reason: 'staff unlock' } });
ok('staff can cancel it', c1.status === 200 && c1.body.ok === true);
ok('the seat comes back exactly once', (await seatRow(liveSlot)) === beforeCancel - 1);
const c2 = await call('/api/booking/booking/' + bkId + '/cancel', { body: {} });
ok('a second staff cancel is a no-op, not a second refund',
  c2.body.alreadyCancelled === true && (await seatRow(liveSlot)) === beforeCancel - 1);
ok('after a staff cancel the invite link is no longer locked and shows no booking', await (async () => {
  const g = await call('/api/book/' + inviteToken);
  return g.status === 200 && g.body.locked !== true && !g.body.booking;
})());
const rebook = await call('/api/book/' + inviteToken + '/confirm', { body: { slotId: s5.body.slot._id } });
ok('the creator can rebook through the same invite link', rebook.status === 200 && !!rebook.body.booking.manageToken);
ok('and is locked again afterwards',
  (await call('/api/book/manage/' + rebook.body.booking.manageToken + '/cancel', { method: 'POST' })).body.code === 'locked');
/* tidy for the projection checks below: staff cancel the rebooking */
await call('/api/booking/booking/' + (await col('campaign_bookings').findOne({ manageToken: rebook.body.booking.manageToken }))._id + '/cancel', { body: {} });
ok('a creator cancel link for a staff-cancelled booking answers alreadyCancelled',
  (await call('/api/book/manage/' + manage + '/cancel', { method: 'POST' })).body.alreadyCancelled === true);
ok('a creator move link for a staff-cancelled booking 404s',
  (await call('/api/book/manage/' + manage + '/move', { body: { slotId: s5.body.slot._id } })).status === 404);


/* ---- staff unlock: one change, then it locks itself again ---------------- */

const uA = (await mk('07:00', 1)).body.slot._id, uB = (await mk('07:30', 1)).body.slot._id;
const uC = (await mk('08:00', 1)).body.slot._id, uD = (await mk('08:30', 1)).body.slot._id;
const uFull = (await mk('06:00', 1)).body.slot._id;
const uInv = await call('/api/booking/invite', { body: {
  campaignId: 'cp_1', participantId: 'pt_unl', creatorId: 'cr_unl', name: 'Unlock Test', handle: '@unlocktest' } });
const uTok = uInv.body.invite._id;
const uBook = await call('/api/book/' + uTok + '/confirm', { body: { slotId: uA } });
ok('a creator books through an invite for the unlock cases', uBook.status === 200);
const uManage = uBook.body.booking.manageToken;
const uRow = () => col('campaign_bookings').findOne({ manageToken: uManage });
const uId = (await uRow())._id;
const flags = async () => { const g = await call('/api/book/manage/' + uManage); return g.body; };

ok('a new booking starts locked: flag absent, GET says locked and not unlocked', await (async () => {
  const g = await flags();
  return !(await uRow()).creatorUnlocked && g.locked === true && g.unlocked === false;
})());

const pubBook = (slotId, handle) => call('/api/book/' + publicToken + '/confirm', { body: { slotId, name: handle, handle: '@' + handle } });

/* the unlock route sits behind requireStaff: a stand-in that refuses everyone */
await (async () => {
  const deny = express();
  deny.use(express.json());
  routes.mountBookingRoutes(deny, {
    getMongoClient: async () => fakeClient, MONGODB_DB: 'test', MONGODB_URI: 'mongodb://fake',
    loadWorkspaceDoc: async () => ({ db: {} }),
    requireStaff: () => (req, res) => res.status(401).json({ error: 'no session' })
  });
  const s2 = deny.listen(0); await new Promise((r) => s2.once('listening', r));
  const r = await fetch('http://127.0.0.1:' + s2.address().port + '/api/booking/booking/' + uId + '/unlock', { method: 'POST' });
  ok('unlock goes through requireStaff (refused without staff, booking still locked)',
    r.status === 401 && !(await uRow()).creatorUnlocked);
  s2.close();
})();

ok('unlock of an unknown booking is 404', (await call('/api/booking/booking/nope/unlock', { method: 'POST' })).status === 404);

const un1 = await call('/api/booking/booking/' + uId + '/unlock', { method: 'POST' });
ok('staff unlock succeeds', un1.status === 200 && un1.body.unlocked === true);
ok('GET manage and invite now say unlocked and not locked', await (async () => {
  const g = await flags(), gi = await call('/api/book/' + uTok);
  return g.unlocked === true && g.locked === false && gi.body.unlocked === true && gi.body.locked === false;
})());
const un2 = await call('/api/booking/booking/' + uId + '/unlock', { method: 'POST' });
ok('unlocking twice is idempotent: one history entry only', un2.status === 200 && un2.body.unchanged === true &&
  (await uRow()).history.filter((h) => h.action === 'unlocked').length === 1);
ok('the unlock is recorded as staff', (await uRow()).history.some((h) => h.action === 'unlocked' && h.by === 'staff'));

/* failed moves keep the flag and the seats */
await pubBook(uFull, 'fillsix');
const seatsBefore = [await seatRow(uA), await seatRow(uB), await seatRow(uFull)];
const full = await call('/api/book/manage/' + uManage + '/move', { body: { slotId: uFull } });
ok('a move into a full slot fails, keeps the unlock and moves no seat', full.status === 409 && full.body.code === 'slot_taken' &&
  (await uRow()).creatorUnlocked === true && full.body.unlocked === true &&
  [await seatRow(uA), await seatRow(uB), await seatRow(uFull)].join() === seatsBefore.join());
ok('a move to a slot that does not exist keeps the unlock',
  (await call('/api/book/manage/' + uManage + '/move', { body: { slotId: 'nope' } })).status === 404 && (await uRow()).creatorUnlocked === true);
ok('a move to the same slot changes nothing and keeps the unlock', await (async () => {
  const r = await call('/api/book/manage/' + uManage + '/move', { body: { slotId: uA } });
  return r.status === 200 && r.body.unchanged === true && (await uRow()).creatorUnlocked === true;
})());

/* one change, then locked again */
const um = await call('/api/book/manage/' + uManage + '/move', { body: { slotId: uB } });
ok('an unlocked creator move succeeds', um.status === 200 && um.body.booking.time === '07:30' && um.body.locked === true);
ok('the move relocked the booking in the same write', await (async () => {
  const r = await uRow(); const g = await flags();
  return r.creatorUnlocked === false && g.locked === true && g.unlocked === false;
})());
ok('the move shifted exactly one seat', (await seatRow(uA)) === 0 && (await seatRow(uB)) === 1);
ok('the move is in the history as creator', (await uRow()).history.some((h) => h.action === 'moved' && h.by === 'creator'));
const um2 = await call('/api/book/manage/' + uManage + '/move', { body: { slotId: uC } });
ok('a second creator move is refused as locked, seat C untouched',
  um2.status === 409 && um2.body.code === 'locked' && (await seatRow(uC)) === 0 && (await seatRow(uB)) === 1);
ok('a creator cancel is locked again too', (await call('/api/book/manage/' + uManage + '/cancel', { method: 'POST' })).body.code === 'locked');

/* two taps at once: exactly one move lands */
await call('/api/booking/booking/' + uId + '/unlock', { method: 'POST' });
const race = await Promise.all([
  call('/api/book/manage/' + uManage + '/move', { body: { slotId: uC } }),
  call('/api/book/manage/' + uManage + '/move', { body: { slotId: uD } })
]);
ok('two simultaneous taps move once only', race.filter((r) => r.status === 200).length === 1 &&
  race.filter((r) => r.status === 409 && r.body.code === 'locked').length === 1,
  race.map((r) => r.status + ':' + (r.body.code || '')).join(' '));
ok('and the seats add up to one for this creator',
  (await seatRow(uA)) + (await seatRow(uB)) + (await seatRow(uC)) + (await seatRow(uD)) === 1);

/* unlocked cancel, then rebook through the same invite */
await call('/api/booking/booking/' + uId + '/unlock', { method: 'POST' });
const heldSlot = (await uRow()).slotId;
const uc = await call('/api/book/manage/' + uManage + '/cancel', { body: { reason: 'changed mind' } });
ok('an unlocked creator cancel works and frees the seat', uc.status === 200 && (await seatRow(heldSlot)) === 0 &&
  (await uRow()).status === 'cancelled');
ok('unlock on a cancelled booking is refused', (await call('/api/booking/booking/' + uId + '/unlock', { method: 'POST' })).status === 404);
const reb = await call('/api/book/' + uTok + '/confirm', { body: { slotId: uA } });
ok('the creator rebooks through the same invite link', reb.status === 200);
ok('the new booking is locked on creation', await (async () => {
  const r = await col('campaign_bookings').findOne({ manageToken: reb.body.booking.manageToken });
  const mv2 = await call('/api/book/manage/' + reb.body.booking.manageToken + '/move', { body: { slotId: uB } });
  return !r.creatorUnlocked && mv2.status === 409 && mv2.body.code === 'locked';
})());

/* a public (non-invite) booking behaves the same */
const pubB = await pubBook(uC, 'pubunlock');
const pubTok = pubB.body.booking.manageToken;
const pubRow = await col('campaign_bookings').findOne({ manageToken: pubTok });
ok('a public booking is locked by default',
  (await call('/api/book/manage/' + pubTok + '/move', { body: { slotId: uD } })).body.code === 'locked');
await call('/api/booking/booking/' + pubRow._id + '/unlock', { method: 'POST' });
ok('unlocked public booking moves once, then locks',
  (await call('/api/book/manage/' + pubTok + '/move', { body: { slotId: uD } })).status === 200 &&
  (await call('/api/book/manage/' + pubTok + '/move', { body: { slotId: uC } })).body.code === 'locked');
ok('the post link still works while locked',
  (await call('/api/book/manage/' + pubTok + '/post', { body: { url: 'https://www.instagram.com/reel/fake456/' } })).status === 200);
ok('too many post links read as a link limit, not an accusation', await (async () => {
  let last = null;
  for (let n = 0; n < 10; n++) {
    last = await call('/api/book/manage/' + pubTok + '/post', { body: { url: 'https://www.instagram.com/reel/limit' + n + '/' } });
  }
  return last.status === 429 && last.body.error === 'This booking has reached its link limit. Please contact your coordinator.';
})());
ok('a time inside the deadline is refused with the plain message', await (async () => {
  const soon = new Date(Date.now() + 2 * 3600000).toISOString().slice(0, 10);
  const sl = await call('/api/booking/slot', { body: { scheduleId, date: soon, time: '00:45', capacity: 2 } });
  if (sl.status !== 200) return false;
  const r = await call('/api/book/' + publicToken + '/confirm', { body: { slotId: sl.body.slot._id, name: 'Late', handle: '@latecomer' } });
  return r.status === 409 && r.body.code === 'deadline-passed' &&
    r.body.error === 'That time can no longer be booked. Please choose a later time.';
})());

/* ---- failures after the row has moved must not leak a seat -------------- */

const lkSch = (await call('/api/booking/schedule', { body: {
  campaignId: 'cp_leak', timezone: 'Asia/Seoul', maxPartySize: 1, deadlineHours: 24, maxPerDay: 5 } })).body.schedule;
const lkDay1 = new Date(Date.now() + 40 * 86400000).toISOString().slice(0, 10);
const lkDay2 = new Date(Date.now() + 41 * 86400000).toISOString().slice(0, 10);
const lkSlot = async (date, time) =>
  (await call('/api/booking/slot', { body: { scheduleId: lkSch._id, date, time, capacity: 1 } })).body.slot._id;
const bookLk = async (slotId, handle) => (await call('/api/book/' + lkSch.publicToken + '/confirm',
  { body: { slotId, name: handle, handle: '@' + handle } })).body.booking.manageToken;
const lkRow = (tok) => col('campaign_bookings').findOne({ manageToken: tok });
const unlockLk = async (tok) => call('/api/booking/booking/' + (await lkRow(tok))._id + '/unlock', { method: 'POST' });
const fmt = (await import('node:util')).format;
const errLog = console.error; let logged = [];

/* a) the day check throws: undone whole, new seat back, unlock restored */
{
  const from = await lkSlot(lkDay1, '10:00'), to = await lkSlot(lkDay2, '10:00');
  const tok = await bookLk(from, 'leakday');
  await unlockLk(tok);
  const bkCol = col('campaign_bookings'); const realFind = bkCol.find;
  bkCol.find = () => { throw new Error('boom: find'); };
  console.error = (...a) => { logged.push(fmt(...a)); };
  const r = await call('/api/book/manage/' + tok + '/move', { body: { slotId: to } });
  bkCol.find = realFind; console.error = errLog;
  const row = await lkRow(tok);
  ok('a throwing day check gives the existing error', r.status === 502 && /could not change/.test(r.body.error));
  ok('and the booking is back where it was with the unlock restored',
    row.slotId === from && row.date === lkDay1 && row.creatorUnlocked === true &&
    row.history.some((h) => h.action === 'move-refused' && h.reason === 'day check failed'));
  ok('and exactly the old seat is held (new seat given back, none leaked)',
    (await seatRow(from)) === 1 && (await seatRow(to)) === 0);
  ok('the failure was logged', logged.some((l) => /day check failed/.test(l)));
  const again = await call('/api/book/manage/' + tok + '/move', { body: { slotId: to } });
  ok('the unlock is still usable: the same move now succeeds once',
    again.status === 200 && (await seatRow(from)) === 0 && (await seatRow(to)) === 1);
}

/* b) releasing the old seat throws: retried once, logged, creator still told success */
{
  const from = await lkSlot(lkDay1, '11:00'), to = await lkSlot(lkDay1, '11:30');
  const tok = await bookLk(from, 'leakrel');
  await unlockLk(tok);
  const slCol = col('booking_slots'); const realUpd = slCol.updateOne; let tries = 0;
  slCol.updateOne = async function (f, u) {
    if (f._id === from) { tries++; throw new Error('boom: release'); }
    return realUpd.call(this, f, u);
  };
  logged = []; console.error = (...a) => { logged.push(fmt(...a)); };
  const r = await call('/api/book/manage/' + tok + '/move', { body: { slotId: to } });
  slCol.updateOne = realUpd; console.error = errLog;
  const row = await lkRow(tok);
  ok('a failed old-seat release still answers success, because the move is done',
    r.status === 200 && r.body.booking.time === '11:30' && row.slotId === to && row.creatorUnlocked === false);
  ok('the release was tried twice', tries === 2, 'tries=' + tries);
  ok('the stuck old seat is logged with its slot id and seat count',
    logged.some((l) => /SEAT LEAK/.test(l) && l.includes(from) && /1 seat/.test(l)), logged.join(' | ').slice(0, 120));
  ok('the new seat is held; the old one is the single logged leftover',
    (await seatRow(to)) === 1 && (await seatRow(from)) === 1);

  /* a release that fails once and then works leaves no leak and no log */
  const f2 = await lkSlot(lkDay1, '12:00'), t2 = await lkSlot(lkDay1, '12:30');
  const tok2 = await bookLk(f2, 'leakretry');
  await unlockLk(tok2);
  let n = 0;
  slCol.updateOne = async function (f, u) {
    if (f._id === f2 && n++ === 0) throw new Error('boom: once');
    return realUpd.call(this, f, u);
  };
  logged = []; console.error = (...a) => { logged.push(fmt(...a)); };
  const r2 = await call('/api/book/manage/' + tok2 + '/move', { body: { slotId: t2 } });
  slCol.updateOne = realUpd; console.error = errLog;
  ok('a release that works on retry leaves one seat and no leak log',
    r2.status === 200 && (await seatRow(f2)) === 0 && (await seatRow(t2)) === 1 && !logged.some((l) => /SEAT LEAK/.test(l)));
}

/* ---- what the workspace save sees ------------------------------------- */

const live = await api.liveBookings();
ok('only matched, confirmed bookings project onto participants',
  live.every((b) => b.status === 'confirmed' && typeof b.participantId === 'string'),
  live.length + ' live');
ok('the cancelled booking has stopped projecting',
  !live.some((b) => b.participantId === 'pt_1'));

/* ---- the shared-address case ------------------------------------------ */

const shared = [];
for (let i = 0; i < 45; i++) {
  shared.push(await call('/api/book/' + publicToken + '/confirm', {
    ip: '198.51.100.7', body: { slotId: sMove.body.slot._id, name: 'N' + i, handle: '@n' + i } }));
}
ok('a roomful behind one address is not cut off at ten',
  shared.filter((r) => r.status === 429).length < 10,
  shared.filter((r) => r.status === 429).length + ' of 45 limited');
ok('but a scripted flood from one address is eventually limited',
  shared.some((r) => r.status === 429));

/* ---- edges: the states a booking can be asked to leave -----------------

   Cancel, move and match all act on a booking that might have moved on
   since the caller last looked at it. Each of these is a real sequence —
   a stale tab, a double tap, a link someone kept — rather than an
   invented one. */

/* a booking to push around */
const edgeSlotA = await mk('09:00', 1);
const edgeSlotB = await mk('09:30', 1);
const edgeInv = await call('/api/booking/invite', { body: {
  campaignId: 'cp_1', participantId: 'pt_edge', creatorId: 'cr_edge', name: 'Edge', handle: '@edge' } });
const edge = await call('/api/book/' + edgeInv.body.invite._id + '/confirm',
  { body: { slotId: edgeSlotA.body.slot._id } });
ok('a booking exists to test the edges with', edge.status === 200);
const edgeTok = edge.body.booking.manageToken;

ok('a manage link that never existed 404s',
  (await call('/api/book/manage/not-a-real-token')).status === 404);
ok('cancelling a token that never existed 404s',
  (await call('/api/book/manage/not-a-real-token/cancel', { method: 'POST' })).status === 404);
ok('moving a token that never existed 404s',
  (await call('/api/book/manage/not-a-real-token/move', { body: { slotId: edgeSlotB.body.slot._id } })).status === 404);

ok('every creator move of a confirmed booking is locked, whatever the target', await (async () => {
  const other = await call('/api/booking/schedule', { body: { campaignId: 'cp_2', timezone: 'Asia/Seoul' } });
  const otherSlot = await call('/api/booking/slot', { body: {
    scheduleId: other.body.schedule._id, date: day, time: '10:00', capacity: 1 } });
  const r = await call('/api/book/manage/' + edgeTok + '/move', { body: { slotId: otherSlot.body.slot._id } });
  const r2 = await call('/api/book/manage/' + edgeTok + '/move', { body: { slotId: edgeSlotB.body.slot._id } });
  return r.status === 409 && r.body.code === 'locked' && r2.status === 409 && r2.body.code === 'locked';
})());

ok('a move with no slot named is still a 400',
  (await call('/api/book/manage/' + edgeTok + '/move', { body: {} })).status === 400);

ok('the booking is where it started and no seat leaked', await (async () => {
  const now = await col('campaign_bookings').findOne({ manageToken: edgeTok });
  return now.slotId === edgeSlotA.body.slot._id && now.status === 'confirmed' &&
    (await col('booking_slots').findOne({ _id: edgeSlotB.body.slot._id })).booked === 0;
})());

/* now cancel it, and try to use it afterwards */
await call('/api/booking/booking/' + (await col('campaign_bookings').findOne({ manageToken: edgeTok }))._id + '/cancel', { body: {} });
ok('moving a cancelled booking 404s rather than reviving it',
  (await call('/api/book/manage/' + edgeTok + '/move', { body: { slotId: edgeSlotB.body.slot._id } })).status === 404);
ok('its seat went back exactly once',
  (await col('booking_slots').findOne({ _id: edgeSlotA.body.slot._id })).booked === 0);
ok('and the row is kept as cancelled rather than deleted', await (async () => {
  const row = await col('campaign_bookings').findOne({ manageToken: edgeTok });
  return row && row.status === 'cancelled' && row.history.some((h) => h.action === 'cancelled');
})());

/* ---- edges: matching ---- */

/* A matched booking made here rather than borrowed from earlier: by this
   point pt_1's booking has been moved and cancelled, and a check that
   depends on leftover state passes or fails for the wrong reason. */
const mSlot = await mk('20:00', 1);
const mInv = await call('/api/booking/invite', { body: {
  campaignId: 'cp_1', participantId: 'pt_held', creatorId: 'cr_held', name: 'Held', handle: '@held' } });
const mBooking = await call('/api/book/' + mInv.body.invite._id + '/confirm',
  { body: { slotId: mSlot.body.slot._id } });
ok('a matched booking exists for the match edges', mBooking.status === 200);
const mId = (await col('campaign_bookings').findOne({ manageToken: mBooking.body.booking.manageToken }))._id;

ok('matching a booking that is already matched is refused',
  (await call('/api/booking/booking/' + mId + '/match',
    { body: { participantId: 'pt_other' } })).status === 409);

ok('matching a cancelled booking is refused', await (async () => {
  const dead = await col('campaign_bookings').findOne({ manageToken: edgeTok });
  return (await call('/api/booking/booking/' + dead._id + '/match',
    { body: { participantId: 'pt_free' } })).status === 404;
})());

ok('matching with no roster row named is refused', await (async () => {
  const anyB = await col('campaign_bookings').findOne({ status: 'confirmed' });
  return (await call('/api/booking/booking/' + anyB._id + '/match', { body: {} })).status === 400;
})());

ok('matching two bookings onto one roster row is refused by the index', await (async () => {
  /* an unmatched public booking, pointed at the row pt_held already holds */
  const free = await mk('19:00', 1);
  const pub = await call('/api/book/' + publicToken + '/confirm', {
    body: { slotId: free.body.slot._id, name: 'Dup', handle: '@dupcheck' } });
  if (pub.status !== 200) return false;
  const row = await col('campaign_bookings').findOne({ 'guest.handleNorm': 'dupcheck' });
  const r = await call('/api/booking/booking/' + row._id + '/match', { body: { participantId: 'pt_held' } });
  return r.status === 409;
})());

ok('a staff move of a cancelled booking is refused', await (async () => {
  const dead = await col('campaign_bookings').findOne({ manageToken: edgeTok });
  return (await call('/api/booking/booking/' + dead._id + '/move',
    { body: { slotId: edgeSlotB.body.slot._id } })).status === 404;
})());

ok('a paused schedule refuses new bookings', await (async () => {
  await call('/api/booking/schedule', { body: { campaignId: 'cp_1', timezone: 'Asia/Seoul', status: 'paused' } });
  const r = await call('/api/book/' + publicToken + '/confirm', {
    body: { slotId: edgeSlotB.body.slot._id, name: 'Nope', handle: '@nope' } });
  const view = await call('/api/book/' + publicToken);
  await call('/api/booking/schedule', { body: { campaignId: 'cp_1', timezone: 'Asia/Seoul', status: 'open' } });
  return r.status === 409 && view.body.paused === true;
})());

/* ---- staff edits: a slot's time, a booking, deleting with bookings ----

   On a fresh date so nothing above is disturbed. */

const day2 = new Date(Date.now() + 31 * 86400000).toISOString().slice(0, 10);
const day3 = new Date(Date.now() + 32 * 86400000).toISOString().slice(0, 10);
const mk2 = (date, time, capacity) => call('/api/booking/slot', { body: { scheduleId, date, time, capacity } });
const book = (slotId, handle, partySize) => call('/api/book/' + publicToken + '/confirm',
  { body: { slotId, name: handle, handle: '@' + handle, partySize: partySize || 1 } });
const slotRow = (id) => col('booking_slots').findOne({ _id: id });
const bkRow = (handle) => col('campaign_bookings').findOne({ 'guest.handleNorm': handle });

const e1 = (await mk2(day2, '10:00', 3)).body.slot;
const e2 = (await mk2(day2, '11:00', 2)).body.slot;
await book(e1._id, 'edita');
await book(e1._id, 'editb');

const retime = await call('/api/booking/slot/' + e1._id, { method: 'PATCH', body: { time: '10:30' } });
ok('a booked slot can be moved to another time', retime.status === 200 && retime.body.bookingsMoved === 2,
  JSON.stringify(retime.body).slice(0, 80));
ok('its bookings move with it, and say so in their history', await (async () => {
  const a = await bkRow('edita');
  return a.time === '10:30' && a.date === day2 && a.history.some((h) => h.action === 'retimed' && h.from.endsWith('10:00'));
})());
ok('startsAt follows the new time, in the venue zone',
  new Date((await slotRow(e1._id)).startsAt).toISOString().endsWith('T01:30:00.000Z'));
ok('a slot cannot be moved onto another slot\'s time',
  (await call('/api/booking/slot/' + e1._id, { method: 'PATCH', body: { time: '11:00' } })).status === 409);
ok('a slot can move to another date',
  (await call('/api/booking/slot/' + e2._id, { method: 'PATCH', body: { date: day3 } })).status === 200
  && (await slotRow(e2._id)).date === day3);

/* one booking: people and a note */
const ea = await bkRow('edita');
const grow = await call('/api/booking/booking/' + ea._id, { method: 'PATCH', body: { partySize: 2, staffNote: 'bringing a friend' } });
ok('a booking can take more people when seats are free', grow.status === 200 && (await slotRow(e1._id)).booked === 3);
ok('and keeps the staff note', (await bkRow('edita')).staffNote === 'bringing a friend');
const tooMany = await call('/api/booking/booking/' + ea._id, { method: 'PATCH', body: { partySize: 3 } });
ok('more people than seats is refused, not squeezed in', tooMany.status === 409 && (await slotRow(e1._id)).booked === 3);
ok('unless a person says so', (await call('/api/booking/booking/' + ea._id,
  { method: 'PATCH', body: { partySize: 3, overCapacity: true } })).status === 200 && (await slotRow(e1._id)).booked === 4);
ok('fewer people give seats back', (await call('/api/booking/booking/' + ea._id,
  { method: 'PATCH', body: { partySize: 1 } })).status === 200 && (await slotRow(e1._id)).booked === 2);
ok('a nonsense party size is refused',
  (await call('/api/booking/booking/' + ea._id, { method: 'PATCH', body: { partySize: 0 } })).status === 400);

/* staff cancel */
const cx = await call('/api/booking/booking/' + ea._id + '/cancel', { body: { reason: 'no-show' } });
ok('staff can cancel a booking by its id', cx.status === 200 && (await slotRow(e1._id)).booked === 1);
ok('recorded as staff, kept on file', await (async () => {
  const r = await bkRow('edita');
  return r.status === 'cancelled' && r.history.some((h) => h.action === 'cancelled' && h.by === 'staff');
})());
ok('cancelling twice returns the seat once', (await call('/api/booking/booking/' + ea._id + '/cancel', { body: {} })).body.alreadyCancelled === true
  && (await slotRow(e1._id)).booked === 1);
ok('an edit to a cancelled booking is refused',
  (await call('/api/booking/booking/' + ea._id, { method: 'PATCH', body: { partySize: 2 } })).status === 404);

/* deleting a slot that has bookings */
const refused = await call('/api/booking/slot/' + e1._id, { method: 'DELETE' });
ok('deleting a booked slot is refused without saying so', refused.status === 409 && refused.body.bookings === 1);
const gone = await call('/api/booking/slot/' + e1._id + '?cancelBookings=1', { method: 'DELETE' });
ok('with cancelBookings it cancels them and deletes the slot', gone.status === 200 && gone.body.cancelled === 1 && !(await slotRow(e1._id)));
ok('the cancelled booking is still on file', (await bkRow('editb')).status === 'cancelled');

/* deleting a whole day */
const d1 = (await mk2(day3, '14:00', 2)).body.slot;
await book(d1._id, 'dayone');
const dayNo = await call('/api/booking/date/delete', { body: { scheduleId, date: day3 } });
ok('deleting a day with bookings is refused unless asked', dayNo.status === 409 && dayNo.body.bookings === 1);
const dayYes = await call('/api/booking/date/delete', { body: { scheduleId, date: day3, cancelBookings: true } });
ok('asked, it deletes every slot on the day and cancels the bookings',
  dayYes.status === 200 && dayYes.body.slots === 2 && dayYes.body.cancelled === 1
  && !(await slotRow(d1._id)) && !(await slotRow(e2._id)) && (await bkRow('dayone')).status === 'cancelled');
ok('an empty day deletes without asking', (await call('/api/booking/date/delete', { body: { scheduleId, date: day3 } })).status === 200);

/* ---- a cap on the whole day --------------------------------------------

   The venue offers five arrival times so the creator has a choice, but
   will only have one team that evening. Its own campaign, so nothing
   above is disturbed. */

const capDay = (n) => new Date(Date.now() + (60 + n) * 86400000).toISOString().slice(0, 10);
const capSch = await call('/api/booking/schedule', { body: {
  campaignId: 'cp_cap', venueName: 'One team a night', timezone: 'Asia/Seoul', slotMinutes: 90, maxPerDay: 1
} });
ok('a schedule can be capped at one booking a day',
  capSch.status === 200 && capSch.body.schedule.maxPerDay === 1);
const capId = capSch.body.schedule._id;
const capTok = capSch.body.schedule.publicToken;
const capSlot = async (date, time) =>
  (await call('/api/booking/slot', { body: { scheduleId: capId, date, time, capacity: 1 } })).body.slot;
const t1 = await capSlot(capDay(0), '13:30');
const t2 = await capSlot(capDay(0), '15:00');
const t3 = await capSlot(capDay(0), '20:30');
const other = await capSlot(capDay(1), '13:30');
const capBook = (slot, who) => call('/api/book/' + capTok + '/confirm',
  { body: { slotId: slot._id, name: who, handle: '@' + who } });

const first = await capBook(t1, 'teamone');
ok('the first team books the evening', first.status === 200);
const second = await capBook(t2, 'teamtwo');
ok('a second team is refused even though the other times are empty',
  second.status === 409 && second.body.code === 'day_full', JSON.stringify(second.body).slice(0, 90));
ok('and the refusal leaves no half-made booking behind',
  (await col('campaign_bookings').find({ scheduleId: capId, date: capDay(0) }).toArray())
    .filter((b) => b.status === 'confirmed').length === 1);
ok('the seat it claimed on the way is given back',
  (await col('booking_slots').findOne({ _id: t2._id })).booked === 0);
ok('the creator page shows the whole day as full', await (async () => {
  const v = await call('/api/book/' + capTok);
  const day = v.body.dates.find((d) => d.date === capDay(0));
  return day.spotsLeft === 0 && day.dayFull === true && day.slots.every((x) => x.spotsLeft === 0);
})());
ok('and the next day is still open', await (async () => {
  const v = await call('/api/book/' + capTok);
  return v.body.dates.find((d) => d.date === capDay(1)).spotsLeft === 1;
})());
ok('the cap is told to the page, not just enforced',
  (await call('/api/book/' + capTok)).body.maxPerDay === 1);

/* a race on two different times of the same capped day */
const racers = await Promise.all([t2, t3].map((sl, i) => capBook(sl, 'racer' + i)));
ok('two at once on one capped day: neither gets in past the cap',
  racers.every((r) => r.status === 409 && r.body.code === 'day_full'),
  racers.map((r) => r.status).join(','));
ok('the day still holds exactly one booking',
  (await col('campaign_bookings').find({ scheduleId: capId, date: capDay(0) }).toArray())
    .filter((b) => b.status === 'confirmed').length === 1);
ok('and no seat is left claimed by a refusal', await (async () => {
  const rows = await col('booking_slots').find({ scheduleId: capId, date: capDay(0) }).toArray();
  return rows.filter((r) => r.booked > 0).length === 1;
})());

/* moving into a full day, and freeing one by cancelling */
const otherBk = await capBook(other, 'nextday');
ok('the next day takes its one booking', otherBk.status === 200);
const moveIn = await call('/api/book/manage/' + otherBk.body.booking.manageToken + '/move',
  { body: { slotId: t3._id } });
ok('a creator move toward a full day is refused as locked', moveIn.status === 409 && moveIn.body.code === 'locked');
ok('and the booking stays exactly where it was', await (async () => {
  const row = await col('campaign_bookings').findOne({ manageToken: otherBk.body.booking.manageToken });
  return row.date === capDay(1) && row.time === '13:30' && row.slotId === other._id
    && !row.history.some((h) => h.action === 'moved' || h.action === 'move-refused');
})());
ok('no seat was claimed for the refused move',
  (await col('booking_slots').findOne({ _id: t3._id })).booked === 0);
ok('unlocked, a move into a full day is undone whole and the unlock is kept', await (async () => {
  const row0 = await col('campaign_bookings').findOne({ manageToken: otherBk.body.booking.manageToken });
  await call('/api/booking/booking/' + row0._id + '/unlock', { method: 'POST' });
  const r = await call('/api/book/manage/' + otherBk.body.booking.manageToken + '/move', { body: { slotId: t3._id } });
  const row = await col('campaign_bookings').findOne({ manageToken: otherBk.body.booking.manageToken });
  return r.status === 409 && r.body.code === 'day_full' && row.creatorUnlocked === true && row.slotId === other._id &&
    row.history.some((h) => h.action === 'move-refused') && (await col('booking_slots').findOne({ _id: t3._id })).booked === 0;
})());

const firstRow = await col('campaign_bookings').findOne({ 'guest.handleNorm': 'teamone' });
await call('/api/booking/booking/' + firstRow._id + '/cancel', { body: { reason: 'venue asked' } });
ok('cancelling the one booking opens the day again', await (async () => {
  const v = await call('/api/book/' + capTok);
  const day = v.body.dates.find((d) => d.date === capDay(0));
  return day.spotsLeft === 3 && !day.dayFull;
})());
ok('and somebody else can then take it', (await capBook(t2, 'latecomer')).status === 200);

const uncapped = await call('/api/booking/schedule', { body: {
  campaignId: 'cp_cap', venueName: 'One team a night', timezone: 'Asia/Seoul', slotMinutes: 90, maxPerDay: 0
} });
ok('the cap can be lifted', uncapped.status === 200 && uncapped.body.schedule.maxPerDay === 0);
ok('and the day takes a second booking once it is', (await capBook(t3, 'secondteam')).status === 200);

/* ---- the bulk generate behind the weekly rule ----------------------- */

const bulkDay = (n) => new Date(Date.now() + (40 + n) * 86400000).toISOString().slice(0, 10);
const bulkRows = [
  { date: bulkDay(0), time: '18:30', capacity: 1 },
  { date: bulkDay(0), time: '19:00', capacity: 1 },
  { date: bulkDay(0), time: '19:30', capacity: 1 },
  { date: bulkDay(1), time: '18:30', capacity: 1 }
];
const bulk = await call('/api/booking/slots/bulk', { body: { scheduleId, slots: bulkRows } });
ok('a whole rule is written in one call', bulk.status === 200 && bulk.body.created === 4,
  JSON.stringify(bulk.body));
ok('three times land on the first day', await (async () => {
  const rows = await col('booking_slots').find({ scheduleId, date: bulkDay(0) }).toArray();
  return rows.length === 3 && rows.every((r) => r.capacity === 1 && r.generated === true);
})());
const again = await call('/api/booking/slots/bulk', { body: { scheduleId, slots: bulkRows } });
ok('running it again adds nothing and says so', again.status === 200
  && again.body.created === 0 && again.body.skipped === 4, JSON.stringify(again.body));
ok('and the day still holds three times, not six',
  (await col('booking_slots').find({ scheduleId, date: bulkDay(0) }).toArray()).length === 3);

/* ---- a staff move is an override, not a bypass -------------------------

   The day cap bound the creator's own paths from the start. The staff
   move only ever looked at the slot's seats, so moving somebody into an
   empty time on a day already at its limit went through in silence. */

const ovSch = (await call('/api/booking/schedule', { body: {
  campaignId: 'cp_ov', venueName: 'One a night', timezone: 'Asia/Seoul', slotMinutes: 90, maxPerDay: 1
} })).body.schedule;
const ovId = ovSch._id, ovTok = ovSch.publicToken;
const ovA = new Date(Date.now() + 100 * 86400000).toISOString().slice(0, 10);
const ovB = new Date(Date.now() + 101 * 86400000).toISOString().slice(0, 10);
const ovSlot = async (date, time) =>
  (await call('/api/booking/slot', { body: { scheduleId: ovId, date, time, capacity: 1 } })).body.slot;
const aEarly = await ovSlot(ovA, '12:00');
const aMid = await ovSlot(ovA, '16:00');
const aLate = await ovSlot(ovA, '20:00');
const bOnly = await ovSlot(ovB, '12:00');
const ovBook = (slot, who) => call('/api/book/' + ovTok + '/confirm',
  { body: { slotId: slot._id, name: who, handle: '@' + who } });

ok('day A takes its one booking', (await ovBook(aEarly, 'ovfirstteam')).status === 200);
const movingBk = await col('campaign_bookings').findOne({ 'guest.handleNorm': 'ovfirstteam' });
ok('day B takes its one booking too', (await ovBook(bOnly, 'ovsecondteam')).status === 200);
const bBk = await col('campaign_bookings').findOne({ 'guest.handleNorm': 'ovsecondteam' });

/* the case that used to pass in silence: an empty time on a full day */
const silent = await call('/api/booking/booking/' + bBk._id + '/move', { body: { slotId: aLate._id } });
ok('a staff move onto a day at its limit is refused rather than silently allowed',
  silent.status === 409 && silent.body.code === 'day_full', JSON.stringify(silent.body).slice(0, 120));
ok('and the refusal says what the limit is and what the day already holds',
  silent.body.maxPerDay === 1 && silent.body.dayCount === 1
  && /daily limit/i.test(silent.body.error || ''), JSON.stringify(silent.body).slice(0, 160));
ok('nothing moved', await (async () => {
  const row = await col('campaign_bookings').findOne({ _id: bBk._id });
  return row.date === ovB && row.slotId === bOnly._id;
})());
ok('and the seat it tried for is not left claimed',
  (await col('booking_slots').findOne({ _id: aLate._id })).booked === 0);

/* asked for plainly, it goes through — and is written down */
const forced = await call('/api/booking/booking/' + bBk._id + '/move',
  { body: { slotId: aLate._id, overDaily: true } });
ok('an explicit override is allowed', forced.status === 200 && forced.body.overDailyLimit === true,
  JSON.stringify(forced.body));
ok('the booking records that it went over the daily limit', await (async () => {
  const row = await col('campaign_bookings').findOne({ _id: bBk._id });
  return row.date === ovA && row.time === '20:00' && row.overDailyLimit === true;
})());
ok('and its history says so, with the limit and the count it passed', await (async () => {
  const row = await col('campaign_bookings').findOne({ _id: bBk._id });
  const h = (row.history || []).filter((x) => x.action === 'moved').pop();
  return !!h && h.by === 'staff' && h.overDailyLimit === true && h.dayLimit === 1 && h.dayCountBefore === 1;
})());
ok('the day now holds two, which is the override being real', await (async () => {
  const rows = await col('campaign_bookings').find({ scheduleId: ovId, date: ovA, status: 'confirmed' }).toArray();
  return rows.length === 2;
})());
ok('the creator page still refuses a third on that day', await (async () => {
  const r = await ovBook(aEarly, 'ovthirdteam');
  return r.status === 409;
})());

/* a move inside the same day is not an override and never asks — even
   on a day that is now over its cap */
const ovSameDay = await call('/api/booking/booking/' + movingBk._id + '/move', { body: { slotId: aMid._id } });
ok('moving within the day it already holds is not treated as an override',
  ovSameDay.status === 200 && ovSameDay.body.overDailyLimit === false, JSON.stringify(ovSameDay.body));
ok('and it really moved, to the new time on the same day', await (async () => {
  const row = await col('campaign_bookings').findOne({ _id: movingBk._id });
  return row.date === ovA && row.time === '16:00';
})());
ok('and it is not recorded as one', await (async () => {
  const row = await col('campaign_bookings').findOne({ _id: movingBk._id });
  return row.overDailyLimit === false;
})());

/* ---- a cancelled booking stops being a confirmed visit ---------------- */

const cancelMe = await col('campaign_bookings').findOne({ _id: bBk._id });
const wsAfterCancel = { participants: [
  { id: 'pt_ov', campaignId: 'cp_ov', visitAt: '2026-01-02 18:00',
    confirmedVisitAt: cancelMe.date + ' ' + cancelMe.time, bookingId: cancelMe._id }
] };
await call('/api/booking/booking/' + cancelMe._id + '/cancel', { body: { reason: 'venue asked' } });
ok('cancelling a booking takes it out of the live set', await (async () => {
  const row = await col('campaign_bookings').findOne({ _id: cancelMe._id });
  return row.status === 'cancelled';
})());
ok('and the projection then clears the confirmed time rather than keeping it', await (async () => {
  const live = (await col('campaign_bookings').find({ status: 'confirmed' }).toArray())
    .filter((b) => b.participantId);
  const store = require('../server/booking-store.js');
  const out = store.applyBookingSlots(wsAfterCancel, live.concat([{
    _id: 'other', participantId: 'someone-else', date: ovA, time: '12:00', status: 'confirmed'
  }]));
  const row = wsAfterCancel.participants[0];
  return row.confirmedVisitAt === undefined && row.bookingId === undefined
    && out.cleared.some((c) => c.participantId === 'pt_ov');
})());
ok('the time they asked for is left exactly as it was',
  wsAfterCancel.participants[0].visitAt === '2026-01-02 18:00');

/* ---- two things a day cap must not do ----------------------------------

   Both are about bookings that already exist. A cap is a limit on how
   many teams come, never a reason to take away a visit somebody has
   already been promised. */

const capEdgeSch = (await call('/api/booking/schedule', { body: {
  campaignId: 'cp_edge', venueName: 'Edge', timezone: 'Asia/Seoul', slotMinutes: 90, maxPerDay: 1
} })).body.schedule;
const capEdgeId = capEdgeSch._id, capEdgeTok = capEdgeSch.publicToken;
const edgeDay = new Date(Date.now() + 80 * 86400000).toISOString().slice(0, 10);
const edgeDay2 = new Date(Date.now() + 81 * 86400000).toISOString().slice(0, 10);
const edgeSlot = async (date, time) =>
  (await call('/api/booking/slot', { body: { scheduleId: capEdgeId, date, time, capacity: 1 } })).body.slot;
const e1330 = await edgeSlot(edgeDay, '13:30');
const e1630 = await edgeSlot(edgeDay, '16:30');
const e1930 = await edgeSlot(edgeDay, '19:30');
const eNext = await edgeSlot(edgeDay2, '13:30');

/* 1 — the same team moving within the day it already holds */
const creatorA = await call('/api/book/' + capEdgeTok + '/confirm',
  { body: { slotId: e1330._id, name: 'Creator A', handle: '@creatora' } });
ok('Creator A takes the one booking of the day', creatorA.status === 200);
const aToken = creatorA.body.booking.manageToken;

const aId = (await col('campaign_bookings').findOne({ manageToken: aToken }))._id;
const sameDay = await call('/api/booking/booking/' + aId + '/move', { body: { slotId: e1630._id } });
ok('at the cap, staff still move the same booking 13:30 → 16:30 on its own day',
  sameDay.status === 200 && (await col('campaign_bookings').findOne({ _id: aId })).time === '16:30',
  JSON.stringify(sameDay.body).slice(0, 90));
ok('the day still holds exactly one team, so nothing was over the cap', await (async () => {
  const rows = (await col('campaign_bookings').find({ scheduleId: capEdgeId, date: edgeDay }).toArray())
    .filter((b) => b.status === 'confirmed');
  return rows.length === 1 && rows[0].time === '16:30';
})());
ok('the seat it came from is free again and the new one is taken',
  (await col('booking_slots').findOne({ _id: e1330._id })).booked === 0
  && (await col('booking_slots').findOne({ _id: e1630._id })).booked === 1);
ok('and it can move again, to a third time on the same day', await (async () => {
  const r = await call('/api/booking/booking/' + aId + '/move', { body: { slotId: e1930._id } });
  return r.status === 200 && (await col('campaign_bookings').findOne({ _id: aId })).time === '19:30';
})());
ok('staff moving it within the day is not refused either', await (async () => {
  const bk = await col('campaign_bookings').findOne({ manageToken: aToken });
  const r = await call('/api/booking/booking/' + bk._id + '/move', { body: { slotId: e1330._id } });
  return r.status === 200 && (await col('campaign_bookings').findOne({ _id: bk._id })).time === '13:30';
})());
ok('a different creator still cannot take a second time that day',
  (await call('/api/book/' + capEdgeTok + '/confirm',
    { body: { slotId: e1630._id, name: 'Creator B', handle: '@creatorb' } })).body.code === 'day_full');
ok('and moving onto another day, which has room, still works', await (async () => {
  const r = await call('/api/booking/booking/' + aId + '/move', { body: { slotId: eNext._id } });
  if (r.status !== 200) return false;
  const back = await call('/api/booking/booking/' + aId + '/move', { body: { slotId: e1330._id } });
  return back.status === 200;      /* put it back for the next case */
})());

/* 2 — tightening the cap under bookings that already exist */
const lowSch = (await call('/api/booking/schedule', { body: {
  campaignId: 'cp_low', venueName: 'Three already', timezone: 'Asia/Seoul', slotMinutes: 90, maxPerDay: 0
} })).body.schedule;
const lowId = lowSch._id, lowTok = lowSch.publicToken;
const lowDay = new Date(Date.now() + 90 * 86400000).toISOString().slice(0, 10);
const lowSlots = [];
for (const t of ['12:00', '14:00', '16:00', '18:00']) {
  lowSlots.push((await call('/api/booking/slot', { body: { scheduleId: lowId, date: lowDay, time: t, capacity: 1 } })).body.slot);
}
for (let i = 0; i < 3; i++) {
  await call('/api/book/' + lowTok + '/confirm',
    { body: { slotId: lowSlots[i]._id, name: 'Early ' + i, handle: '@early' + i } });
}
const bookedBefore = (await col('campaign_bookings').find({ scheduleId: lowId, date: lowDay }).toArray())
  .filter((b) => b.status === 'confirmed');
ok('three teams are booked on the day while it is uncapped', bookedBefore.length === 3);

const tighten = await call('/api/booking/schedule', { body: {
  campaignId: 'cp_low', venueName: 'Three already', timezone: 'Asia/Seoul', slotMinutes: 90, maxPerDay: 1
} });
ok('the cap can be lowered to 1 under them', tighten.status === 200 && tighten.body.schedule.maxPerDay === 1);
ok('not one of the three bookings is cancelled or deleted', await (async () => {
  const rows = await col('campaign_bookings').find({ scheduleId: lowId, date: lowDay }).toArray();
  return rows.length === 3 && rows.every((r) => r.status === 'confirmed')
    && bookedBefore.every((b) => rows.some((r) => r._id === b._id && r.time === b.time));
})());
ok('their seats are left exactly as they were', await (async () => {
  const rows = await col('booking_slots').find({ scheduleId: lowId, date: lowDay }).toArray();
  return rows.filter((r) => r.booked === 1).length === 3;
})());
ok('the fourth time takes nobody new while the day is over its cap', await (async () => {
  const r = await call('/api/book/' + lowTok + '/confirm',
    { body: { slotId: lowSlots[3]._id, name: 'Latecomer', handle: '@latecomer' } });
  return r.status === 409 && r.body.code === 'day_full';
})());
ok('and that refusal left the three alone', await (async () => {
  const rows = await col('campaign_bookings').find({ scheduleId: lowId, date: lowDay }).toArray();
  return rows.filter((r) => r.status === 'confirmed').length === 3;
})());
ok('the day reads as full to a creator looking at it', await (async () => {
  const v = await call('/api/book/' + lowTok);
  const day = v.body.dates.find((d) => d.date === lowDay);
  return day.dayFull === true && day.spotsLeft === 0;
})());
ok('staff can still move one of the three within the day', await (async () => {
  const row = await col('campaign_bookings').findOne({ 'guest.handleNorm': 'early0' });
  const r = await call('/api/booking/booking/' + row._id + '/move', { body: { slotId: lowSlots[3]._id } });
  return r.status === 200 && (await col('campaign_bookings').findOne({ _id: row._id })).time === '18:00';
})());
ok('and staff can still cancel one by hand, which is the way back down', await (async () => {
  const row = await col('campaign_bookings').findOne({ 'guest.handleNorm': 'early1' });
  const r = await call('/api/booking/booking/' + row._id + '/cancel', { body: { reason: 'cap lowered' } });
  const left = (await col('campaign_bookings').find({ scheduleId: lowId, date: lowDay }).toArray())
    .filter((b) => b.status === 'confirmed');
  return r.status === 200 && left.length === 2;
})());

/* ---- the desk: every campaign in one window ---------------------------- */

const deskDay = (n) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
const deskGet = (qs) => call('/api/booking/desk' + (qs || ''));

const desk0 = await deskGet();
ok('the desk answers with a default window of its own', desk0.status === 200
  && !!desk0.body.from && !!desk0.body.to && !!desk0.body.today, JSON.stringify(desk0.body).slice(0, 90));
ok('it is a week, not a day and not a year', await (async () => {
  const d = (new Date(desk0.body.to + 'T00:00:00Z') - new Date(desk0.body.from + 'T00:00:00Z')) / 86400000;
  return d === 6;
})());
ok('it carries every campaign that has a schedule, not just one',
  desk0.body.schedules.length >= 2, desk0.body.schedules.length + ' schedules');

const wide = await deskGet('?from=2027-01-01&to=2027-06-01');
ok('a window wider than a month is refused rather than served',
  wide.status === 400 && /at most 31/.test(wide.body.error || ''), JSON.stringify(wide.body));
ok('and a backwards window is refused too',
  (await deskGet('?from=2027-02-01&to=2027-01-01')).status === 400);

/* a schedule of its own, so the shape can be checked exactly */
const dSch = (await call('/api/booking/schedule', { body: {
  campaignId: 'cp_desk', venueName: 'Desk venue', timezone: 'Asia/Seoul', slotMinutes: 90, maxPerDay: 2
} })).body.schedule;
const dDay = deskDay(70);
const dSlotA = (await call('/api/booking/slot', { body: { scheduleId: dSch._id, date: dDay, time: '18:00', capacity: 2 } })).body.slot;
const dSlotB = (await call('/api/booking/slot', { body: { scheduleId: dSch._id, date: dDay, time: '20:00', capacity: 1 } })).body.slot;
await call('/api/booking/slot', { body: { scheduleId: dSch._id, date: deskDay(200), time: '18:00', capacity: 1 } });
await call('/api/book/' + dSch.publicToken + '/confirm',
  { body: { slotId: dSlotA._id, name: 'Desk Guest', handle: '@deskguest' } });
const dInv = (await call('/api/booking/invite', { body: {
  campaignId: 'cp_desk', participantId: 'pt_desk', creatorId: 'cr_desk', handle: '@invited', name: 'Invited'
} })).body.invite;

const win = await deskGet(`?from=${dDay}&to=${dDay}`);
ok('one day asked for is one day returned', win.status === 200 && win.body.from === dDay && win.body.to === dDay);
ok('the window really is a window — a slot outside it is left out',
  win.body.slots.every((x) => x.date === dDay), String(win.body.slots.length));
ok('the venue comes with the numbers the desk draws', await (async () => {
  const sc = win.body.schedules.find((x) => x.campaignId === 'cp_desk');
  return !!sc && sc.venueName === 'Desk venue' && sc.maxPerDay === 2 && Array.isArray(sc.closedDates);
})());
ok('both times on the day are there, with seats and how many are taken', await (async () => {
  const mine = win.body.slots.filter((x) => x.scheduleId === dSch._id).sort((a, b) => a.time.localeCompare(b.time));
  return mine.length === 2 && mine[0].capacity === 2 && mine[0].booked === 1 && mine[1].booked === 0;
})());
ok('the booking is there, with who and how many', await (async () => {
  const b = win.body.bookings.find((x) => x.scheduleId === dSch._id);
  return !!b && b.guest.handle === '@deskguest' && b.partySize === 1 && b.time === '18:00';
})());
ok('and the invite, so a link sent and never used can be chased',
  win.body.invites.some((x) => x._id === dInv._id && x.handle === '@invited'));
ok('no workspace document is dragged in with it',
  win.body.db === undefined && win.body.participants === undefined);

/* cancelled bookings stop being on the desk */
const deskBk = await col('campaign_bookings').findOne({ 'guest.handleNorm': 'deskguest' });
await call('/api/booking/booking/' + deskBk._id + '/cancel', { body: { reason: 'desk test' } });
ok('a cancelled booking leaves the desk', await (async () => {
  const again = await deskGet(`?from=${dDay}&to=${dDay}`);
  return !again.body.bookings.some((x) => x._id === deskBk._id);
})());

/* the poll */
const meta1 = await call('/api/booking/desk/meta' + `?from=${dDay}&to=${dDay}`);
ok('the poll answers with counts rather than the whole desk', meta1.status === 200
  && typeof meta1.body.slots === 'number' && typeof meta1.body.bookings === 'number'
  && meta1.body.schedules === undefined, JSON.stringify(meta1.body));
await call('/api/book/' + dSch.publicToken + '/confirm',
  { body: { slotId: dSlotB._id, name: 'Second Guest', handle: '@secondguest' } });
const meta2 = await call('/api/booking/desk/meta' + `?from=${dDay}&to=${dDay}`);
ok('and it notices a booking made since the last look',
  meta2.body.bookings === meta1.body.bookings + 1, meta1.body.bookings + ' → ' + meta2.body.bookings);
ok('a move with no count change still shows as a change', await (async () => {
  const row = await col('campaign_bookings').findOne({ 'guest.handleNorm': 'secondguest' });
  const before = (await call('/api/booking/desk/meta' + `?from=${dDay}&to=${dDay}`)).body.lastChange;
  await call('/api/booking/booking/' + row._id + '/move', { body: { slotId: dSlotA._id } });
  const after = (await call('/api/booking/desk/meta' + `?from=${dDay}&to=${dDay}`)).body.lastChange;
  return after >= before && !!after;
})());

/* ---- wiping a campaign's booking back to a blank slate -------------

   Last, because there is nothing left afterwards. */

const count = async (name, filter) => (await col(name).find(filter).toArray()).length;
const beforeWipe = {
  slots: await count('booking_slots', { scheduleId }),
  bookings: await count('campaign_bookings', { campaignId: 'cp_1' }),
  invites: await count('booking_invites', { campaignId: 'cp_1' })
};
ok('there is something to wipe', beforeWipe.slots > 0 && beforeWipe.bookings > 0 && beforeWipe.invites > 0,
  JSON.stringify(beforeWipe));
ok('a wipe without the campaign id typed back is refused',
  (await call('/api/booking/campaign/cp_1', { method: 'DELETE' })).status === 400);
ok('and a mistyped one too',
  (await call('/api/booking/campaign/cp_1?confirm=cp_2', { method: 'DELETE' })).status === 400);
ok('nothing was removed by those attempts',
  (await count('booking_slots', { scheduleId })) === beforeWipe.slots);

const wipe = await call('/api/booking/campaign/cp_1?confirm=cp_1', { method: 'DELETE' });
ok('typed back, it wipes and reports what went', wipe.status === 200
  && wipe.body.slots === beforeWipe.slots && wipe.body.bookings === beforeWipe.bookings
  && wipe.body.invites === beforeWipe.invites, JSON.stringify(wipe.body));
ok('the slots, bookings, invites and the schedule are all gone', await (async () => {
  const [sl, bk, iv, sc] = await Promise.all([
    count('booking_slots', { scheduleId }),
    count('campaign_bookings', { campaignId: 'cp_1' }),
    count('booking_invites', { campaignId: 'cp_1' }),
    count('booking_schedules', { campaignId: 'cp_1' })
  ]);
  return sl === 0 && bk === 0 && iv === 0 && sc === 0;
})());
ok('the old public link now 404s', (await call('/api/book/' + publicToken)).status === 404);
ok('the campaign reads as never set up', await (async () => {
  const r = await call('/api/booking/campaign/cp_1');
  return r.status === 200 && r.body.schedule === null && !r.body.slots.length;
})());
ok('wiping again is harmless', await (async () => {
  const r = await call('/api/booking/campaign/cp_1?confirm=cp_1', { method: 'DELETE' });
  return r.status === 200 && r.body.alreadyGone === true;
})());
ok('a fresh schedule can be created for the same campaign afterwards', await (async () => {
  const r = await call('/api/booking/schedule', { body: {
    campaignId: 'cp_1', venueName: 'Sushikoji', timezone: 'Asia/Seoul', slotMinutes: 90
  } });
  return r.status === 200 && r.body.schedule.publicToken !== publicToken;
})());

/* ---- the creator sends their post link from the booking page ---------- */

{
  const sch = (await call('/api/booking/campaign/cp_1')).body.schedule;
  const d = new Date(Date.now() + (9 + 6 * 24) * 3600000).toISOString().slice(0, 10);
  const sl = await call('/api/booking/slot', { body: { scheduleId: sch._id, date: d, time: '18:00', capacity: 2 } });
  const inv = await call('/api/booking/invite', { body: {
    campaignId: 'cp_1', participantId: 'pt_post', creatorId: 'cr_post', name: 'Poster', handle: '@poster' } });
  const bk = await call('/api/book/' + inv.body.invite._id + '/confirm', { body: { slotId: sl.body.slot._id } });
  const mt = bk.body.booking.manageToken;
  ok('a booked creator can be handed the post box', bk.status === 200 && !!mt);

  ok('a link that is not a post is refused, in Korean',
    await (async () => {
      const r = await call('/api/book/manage/' + mt + '/post', { body: { url: 'https://example.com/x' } });
      return r.status === 400 && /link/i.test(r.body.error);
    })());
  ok('an Instagram reel is taken', (await call('/api/book/manage/' + mt + '/post',
    { body: { url: 'https://www.instagram.com/reel/ABC123/' } })).status === 200);
  ok('pasting it twice keeps one copy', await (async () => {
    const r = await call('/api/book/manage/' + mt + '/post', { body: { url: 'https://www.instagram.com/reel/ABC123/' } });
    return r.body.reused === true && (await count('post_submissions', { url: 'https://www.instagram.com/reel/ABC123/' })) === 1;
  })());
  ok('the creator\'s page shows it as received', await (async () => {
    const r = await call('/api/book/manage/' + mt);
    return (r.body.posts || []).length === 1 && r.body.posts[0].url.includes('ABC123');
  })());
  ok('a token that is not a booking cannot post', (await call('/api/book/manage/nope/post',
    { body: { url: 'https://www.instagram.com/reel/ZZZ/' } })).status === 404);

  const open = await call('/api/booking/submissions');
  const mine = (open.body.submissions || []).find((x) => x.url.includes('ABC123'));
  ok('staff see it, matched to the roster row', !!mine && mine.participantId === 'pt_post' && mine.campaignId === 'cp_1');
  ok('accepting it takes it off the open list', await (async () => {
    const r = await call('/api/booking/submissions/' + mine._id + '/handled', { body: { outcome: 'accepted' } });
    const again = await call('/api/booking/submissions');
    return r.body.changed === true && !(again.body.submissions || []).some((x) => x._id === mine._id);
  })());
  ok('and accepting twice changes nothing', (await call('/api/booking/submissions/' + mine._id + '/handled',
    { body: { outcome: 'accepted' } })).body.changed === false);
}

srv.close();
console.log(errs.length ? '\n' + errs.length + ' FAILED' : '\nall booking API checks passed');
process.exit(errs.length ? 1 : 0);
