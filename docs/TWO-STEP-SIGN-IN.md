# Two-step sign-in (authenticator app)

Staff accounts (the addresses in `STAFF_EMAILS`) need a password and then a
6-digit code from an authenticator app such as Google Authenticator. Accounts
that are not staff behave as before; they reach nothing in the workspace.

## Render settings

Set these in the server's environment (Render dashboard), never in the repo.
Do not paste values into chat, tickets or logs.

| Name | Needed | What it is |
|---|---|---|
| `TOTP_ENC_KEY` | yes | 32 random bytes as 64 hex characters (or base64). Encrypts each person's authenticator secret and keys the recovery-code hashes. Make it once and keep a copy in the password manager. If it is missing or wrong, staff sign-in is paused (fails closed) and the server log says why. |
| `TOTP_SETUP_CODE` | yes while anyone still has to enrol | One-time setup code, at least 16 characters (shorter counts as unset). Make it random (for example 20+ characters from a password generator), not a phrase. Hand it to each person directly. Without it nobody can enrol, so a password alone can never create someone's second step. Already-enrolled people are unaffected if it is removed, but then nobody can re-enrol after a reset, so keep it or set a fresh one before any reset (see the last deploy step). Change it if it was shared widely. |
| `ADMIN_EMAILS` | optional | Comma-separated subset of staff who may reset another person's setup. |
| `TWO_FACTOR_ENFORCE` | never on the live site | `off` restores password-only staff sign-in for local test servers and check scripts. It is IGNORED when `NODE_ENV=production` (on its own that is enough) or `RENDER=true`, and the server logs a warning if it is set there. |

Make a key privately, for example: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`
and paste it straight into the Render setting.

## Deploy order

0. GATE, do not skip: run the Mongo store against a scratch MongoDB (a throwaway local or Atlas test database, never the live one) and confirm enrol, verify, replay, recovery use-once, lockout, key check and reset all work there. The script `tools/two-factor-mongo-check.mjs` now exists (see "Scratch MongoDB check" below) but has NOT been run yet; until it passes, do not deploy.
1. Make `TOTP_ENC_KEY` (64 hex characters) and `TOTP_SETUP_CODE` (16+ random characters, 20+ suggested) and store both in the password manager.
2. Confirm `NODE_ENV=production` is set on the Render service (Environment tab). On its own it is enough to disable the off switch. If it is not set, add it before deploying.
3. Confirm which branch Render deploys (Render service Settings > Branch; `render.yaml` does not name it and has `autoDeploy: true`, so a push to that branch deploys at once; ASSUMED to be `main`). The work is committed locally as `33c5c45` on branch `feat/2fa-totp` in the worktree `vively-dashboard-2fa` and is NOT pushed. The founder commits it, merges it into the deploy branch and pushes from their own PowerShell, only after steps 0-6 are done.
4. In Render, add `TOTP_ENC_KEY`, `TOTP_SETUP_CODE` and `ADMIN_EMAILS` (founder plus one backup, both also in `STAFF_EMAILS`). Do NOT set `TWO_FACTOR_ENFORCE`. Saving a setting restarts the service on the OLD code; that is fine.
5. Note the currently live deploy in Render (Events / Deploys) as the rollback target.
6. Confirm there is only ONE proxy hop in front of the dashboard on Render. The per-address limits read the address from the right-hand end of `X-Forwarded-For` (`partnerClientIp` in `server.js`, `PARTNER_PROXY_HOPS`, default 1). With more hops everyone shares one bucket, and one person's failed attempts could block all logins. Set `PARTNER_PROXY_HOPS` if it is more than 1.
7. Push (deploys).
8. Check the Render log for "key self-check passed" and "setup code configured". If it says the key is not set or does not match, stop and see Break-glass.
9. Sign in yourself straight away: password, setup code, add to the authenticator app, first code, save the recovery codes. Do this before telling anyone else.
10. Give each other staff member the setup code in person or by a private channel; they enrol.
11. Once all are enrolled you may delete `TOTP_SETUP_CODE`, but note: with it gone nobody can re-enrol, so an administrator reset (or the offline reset) leaves that person locked out of setup. Keep it (stored safely), or set a fresh one BEFORE any reset and hand it to that person.

## Rollback and break-glass

* Anything wrong after deploy: in Render, redeploy the previous deploy (step 3). The old code has no second step; passwords work as before. 2FA data stays in the database, unused and harmless.
* Key lost or replaced (the log says "does not match the key used before"): put the old key back. If it is truly gone, run `node tools/reset-2fa.cjs --all-and-rekey --confirm` (see below), then RESTART the service (Render: redeploy or restart; a key mismatch is remembered until restart, so a running server stays paused) and everyone enrols again with the setup code. Rotate `TOTP_SETUP_CODE` first if it may have been seen. Or roll back the deploy.
* Lost phone or recovery codes (a reset forces re-enrolment, which needs `TOTP_SETUP_CODE` to be set: re-issue one first if it was removed): a recovery code in the same box as the 6-digit code (each works once); or another administrator calls `POST /api/admin/2fa/reset` with `{"email": "person@example.com", "code": "<your current 6-digit code>"}` while signed in (not for your own account; it ends that person's sessions and writes to `audit_log`); or run on a machine with `MONGODB_URI` (and `MONGODB_DB` if not `vively`) set in its shell: `node tools/reset-2fa.cjs person@example.com --confirm`. Without `--confirm` it only says what it would do. It prints no secrets.
* `--all-and-rekey` clears two-step sign-in for every account, ends every session and forgets the stored key check so the key now in the environment is adopted. It must be followed by a restart of the service.

## Rules in the code (constants in `server/two-factor.js`)

Pending state after the password: 5 minutes, grants nothing. Wrong codes are
counted before they are checked, so parallel guesses cannot beat the limit: 5
wrong codes locks the account for 15 minutes. Per address: 30 logins and 40
second-step calls per 15 minutes, and 10 wrong setup codes lock setup for that address for 15 minutes even across fresh sign-ins (in memory, so per instance and forgotten on restart; about 960 guesses a day per address at most, which is why the setup code must be long and random). A code accepted once is refused again.
Codes within one 30-second step either side are accepted. All numbers are
assumptions and easy to change.

## Tests

`node --test tests/two-factor.test.mjs tests/two-factor-server.test.mjs`
(fake accounts, fake key, no database). Browser walk-through:
`PW_CHANNEL=chrome node tools/two-factor-page.mjs`.

## Scratch MongoDB check (step 0 of the deploy order)

`tools/two-factor-mongo-check.mjs` runs the real MongoDB store operations against a throwaway database. It uses fake `example.test` accounts, puts everything in uniquely prefixed collections and drops them at the end. It refuses to run unless the database name contains `scratch`, refuses if `MONGODB_URI` is set and shares the host or database name (or the whole string) with it, and then asks you to type the database name before it touches anything. It prints only pass/fail lines. It has been syntax-checked only, never run.

In PowerShell, from the worktree folder:

1. In your own MongoDB Atlas account, create a free (M0) cluster, or reuse one that is not the live one. Create an empty database named `vively_scratch_2fa` (Atlas needs one collection to show it; call it `placeholder`). Create a database user for it and allow your current IP address.
2. Copy that cluster's connection string, with `/vively_scratch_2fa` after the host (before any `?`).
3. Set it for this PowerShell window only (do not put it in `.env` or a file): `$env:TWO_FACTOR_SCRATCH_URI = Read-Host "Scratch URI"`, then paste it. Do not pass it on the command line.
4. Run: `node tools/two-factor-mongo-check.mjs`. Both `mongodb+srv://` and multi-host `mongodb://h1,h2,h3/...` strings are accepted. If it refuses, it names the rule that failed (for example no database name after the host, or leftover < > placeholders) without printing any part of your string. It prints the database name and waits; type `vively_scratch_2fa` exactly and press Enter. Anything else stops it.
5. Every line should say PASS and the last line should read `0 failed`. If anything says FAIL or the run aborts, send the output (it contains no secrets) back; do not deploy.
6. Clean up: `Remove-Item Env:TWO_FACTOR_SCRATCH_URI`, then in Atlas drop the `vively_scratch_2fa` database (or delete the cluster and user) and remove the IP allowance if you added one.
