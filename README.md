# VIVELY Dashboard

Dashboard frontend + auth backend in one app, ready for Render.

## What is included

- `index.html`: existing dashboard frontend
- `server.js`: Node.js + Express backend
- `POST /api/signup`: create user
- `POST /api/login`: login user
- `GET /api/health`: health check

## Run locally

```bash
npm install
npm start
```

Open `http://localhost:3000`.

## Deploy to Render (frontend + backend together)

### Option A (recommended): Render Blueprint

Repo ini sudah punya file [render.yaml](render.yaml), jadi kamu bisa deploy langsung via Blueprint.

1. Push repo ke GitHub.
2. Di Render, pilih **New +** -> **Blueprint**.
3. Pilih repository ini.
4. Render akan baca `render.yaml` otomatis.
5. Klik **Apply**.

### Option B: Manual Web Service

1. Push this repo to GitHub.
2. In Render, click **New +** -> **Web Service**.
3. Connect your GitHub repository.
4. Use these settings:
	- Runtime: `Node`
	- Build Command: `npm install`
	- Start Command: `npm start`
	- Node version: `>=18`
5. Click **Create Web Service**.

After deploy, your dashboard and API are served from the same domain:

- Frontend: `/`
- Signup API: `/api/signup`
- Login API: `/api/login`

## Brand campaign board: what a brand can see (2026-12-26)

The brand door (`/c/<token>`, `server/client-views.js`) shows a creator's Instagram handle, public numbers and a rough **age range** ("20s", worked out on the server from the date of birth; the birth date and exact age are never sent). Email is never sent, shown, copied or exported.

**Age is stored as a decade only.** `server/creator-age.js` turns a date of birth into "Under 20" (ages 10-19), "20s" to "90s" (under 10, over 99, invalid or future dates give nothing), using the Seoul calendar day. When staff open a creator's details (the website "creator" read), the dashboard keeps only `ageDecade` and `ageAsOf` on the matching creator; the date of birth is dropped and never stored or logged. Limit: the decade is refreshed only when that creator is opened, so it can be wrong after a birthday that crosses a decade until the next refresh; a decade older than 400 days (assumed backstop) is not shown. Brand Copy table and CSV are recorded as count-only events (`client_link_events`, action `brand_export`).

**Gender is OFF by default.** The sign-up form tells creators gender is "Not shown to brands", so do not turn it on until that wording and the privacy page are changed (founder and counsel decision). The Vively-only switch is the server environment variable `BRAND_SHOW_GENDER` (`1`, `true`, `on` or `yes` turns it on; unset or anything else is off). To turn it on later: change the sign-up and privacy wording first, set `BRAND_SHOW_GENDER=1` on the server, restart, then press Rebuild on the campaign link (stored copies are built at save time). Turning it off needs only unset plus restart: gender is cut from every answer at read time.

**Creator numbers (own last 3 posts) are ON by default** (founder decision 2026-12-27). Set the server variable `BRAND_SHOW_CREATOR_METRICS` to `0`, `false`, `off` or `no` and restart to hide them; it is read on every brand request. With no readings stored, the brand page shows none of it (no empty chart, no demo numbers). Gender is a separate switch and stays OFF.

## Important note for production

Current user storage uses local file `data/users.json` (good for demo/dev).
On Render free instances, local files are ephemeral and can reset on redeploy/restart.

For production, move users to a real database (for example: Render Postgres).