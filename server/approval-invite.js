/* The creator's personal booking invite for the APPROVAL email (research/pm-next/284).

   The dashboard already makes an invite (/book/i/<token>) for every creator the brand accepted. When staff approve an
   application, the website's approval email can carry that link so the booking is matched to the creator. This module
   only finds the right roster row and asks the existing invite function for the token; it creates no new booking logic.

   target    { campaignId, handle } from campaignSelect.inviteTarget (set only while the brand accepted this creator)
   db        the workspace (participants and creators), read only
   inviteFor the booking routes' get-or-create (refuses without a schedule or without a brand accept)
   Returns the token (a 32 character base64url string) or "" for any reason at all. Never throws for "no link". */
"use strict";

const TOKEN_RE = /^[A-Za-z0-9_-]{32}$/;
const norm = (h) => String(h || "").replace(/^@/, "").trim().toLowerCase();

async function resolveBookToken({ target, db, inviteFor }) {
  if (!target || !target.campaignId || !target.handle || typeof inviteFor !== "function") return "";
  if (!db || !Array.isArray(db.participants) || !Array.isArray(db.creators)) return "";
  const want = norm(target.handle);
  if (!want) return "";
  const creatorOf = (row) => db.creators.find((x) => x && x.id === row.creatorId);
  const p = db.participants.find((row) => {
    if (!row || row.campaignId !== target.campaignId || row.stage === "dropped") return false;
    const cr = creatorOf(row);
    return !!cr && norm(cr.handle) === want && cr.flag !== "blocked";
  });
  if (!p) return "";
  const cr = creatorOf(p) || {};
  const r = await inviteFor({
    campaignId: target.campaignId, participantId: p.id, creatorId: p.creatorId,
    name: p.fullName || cr.name || cr.handle || "", handle: cr.handle || ""
  });
  const t = r && r.ok && r.invite ? r.invite._id : "";
  return typeof t === "string" && TOKEN_RE.test(t) ? t : "";
}

module.exports = { resolveBookToken, TOKEN_RE };
