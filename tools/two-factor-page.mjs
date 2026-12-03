/* Drives the real login screen through the two-step flow in a browser.
   Starts server.js on its own port with a scrubbed environment (no
   database, fake accounts, a fresh key), so no real account or secret is
   involved:   node tools/two-factor-page.mjs
   Needs a Playwright browser (npx playwright install chromium), or set
   PW_CHANNEL=chrome to use an already installed Chrome. */
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const totp = require('../server/totp.js');
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const usersFile = path.join(root, 'data', 'users.json');
const hadUsers = fs.existsSync(usersFile), hadData = fs.existsSync(path.join(root, 'data'));

const tag = crypto.randomBytes(4).toString('hex');
const EMAIL = 'page-' + tag + '@fake.test', PW = 'fake-pw-' + tag, CODE = 'fake-code-' + tag, SETUP = 'fake-setup-code-' + tag;
const port = await new Promise((r) => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const base = 'http://127.0.0.1:' + port;
const child = spawn(process.execPath, ['server.js'], { cwd: root, stdio: 'ignore', env: {
  PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, PORT: String(port),
  STAFF_EMAILS: EMAIL, SIGNUP_CODE: CODE, TOTP_ENC_KEY: crypto.randomBytes(32).toString('hex'), TOTP_SETUP_CODE: SETUP } });
const errs = [];
const step = async (n, fn) => { try { await fn(); console.log('ok   ' + n); } catch (e) { console.log('FAIL ' + n + ' - ' + e.message); errs.push(n); } };
let browser;
try {
  for (let i = 0; i < 100; i++) { try { if ((await fetch(base + '/api/me')).status === 401) break; } catch (e) { /* wait */ } await new Promise((r) => setTimeout(r, 100)); }
  const up = await fetch(base + '/api/signup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Page', email: EMAIL, password: PW, code: CODE }) });
  if (up.status !== 201) throw new Error('fake signup failed ' + up.status);

  browser = await chromium.launch(process.env.PW_CHANNEL ? { channel: process.env.PW_CHANNEL } : {});
  const page = await (await browser.newContext()).newPage();
  await page.goto(base + '/');
  await page.waitForSelector('#loginForm.active');
  let secret;

  await step('password step leads to setup screen, still locked', async () => {
    await page.fill('#loginEmail', EMAIL); await page.fill('#loginPassword', PW);
    await page.click('#loginSubmit');
    await page.waitForSelector('#twoFactorForm.active');
    /* the setup code comes first; a wrong one shows no key */
    await page.waitForSelector('#tfGate:not([hidden])');
    if (await page.isVisible('#tfSetup')) throw new Error('key shown before the setup code');
    if (process.env.SHOT_DIR) await page.screenshot({ path: path.join(process.env.SHOT_DIR, '2fa-gate.png') });
    await page.fill('#tfSetupCode', 'wrong-setup-code-xyz'); await page.click('#tfSubmit');
    await page.waitForTimeout(400);
    if (await page.isVisible('#tfSetup')) throw new Error('key shown after a wrong setup code');
    await page.fill('#tfSetupCode', SETUP); await page.click('#tfSubmit');
    await page.waitForFunction(() => /^[A-Z2-7 ]{20,}$/.test(document.getElementById('tfKey').value));
    if (!(await page.evaluate(() => document.body.classList.contains('auth-locked')))) throw new Error('not locked');
    if (!(await page.evaluate(() => document.getElementById('tfLink').href.startsWith('otpauth://')))) throw new Error('no otpauth link');
    if (await page.isVisible('#loginForm')) throw new Error('login form still visible');
    secret = totp.base32Decode(await page.inputValue('#tfKey'));
    if (process.env.SHOT_DIR) await page.screenshot({ path: path.join(process.env.SHOT_DIR, '2fa-setup.png') });
  });
  let codes;
  await step('right code shows recovery codes before unlocking', async () => {
    await page.fill('#tfCode', totp.hotp(secret, totp.stepOf(Date.now()) - 1));
    await page.click('#tfSubmit');
    await page.waitForSelector('#tfCodes:not([hidden])');
    codes = (await page.textContent('#tfCodeList')).trim().split('\n');
    if (codes.length !== 10) throw new Error('expected 10 codes, got ' + codes.length);
    if (process.env.SHOT_DIR) await page.screenshot({ path: path.join(process.env.SHOT_DIR, '2fa-codes.png') });
    if (!(await page.evaluate(() => document.body.classList.contains('auth-locked')))) throw new Error('unlocked too early');
  });
  await step('continue unlocks the dashboard and clears the codes', async () => {
    await page.click('#tfDone');
    await page.waitForFunction(() => !document.body.classList.contains('auth-locked'));
    if ((await page.textContent('#tfCodeList')).trim() !== '') throw new Error('codes left in the page');
  });
  await step('sign out, sign in again: asks for a code; wrong code refused; right code in', async () => {
    await page.evaluate(() => signOut());
    await page.waitForSelector('#loginForm.active');
    await page.fill('#loginEmail', EMAIL); await page.fill('#loginPassword', PW);
    await page.click('#loginSubmit');
    await page.waitForSelector('#twoFactorForm.active');
    if (await page.isVisible('#tfSetup')) throw new Error('setup shown to an enrolled account');
    await page.fill('#tfCode', '000000'); await page.click('#tfSubmit');
    await page.waitForTimeout(400);
    if (!(await page.evaluate(() => document.body.classList.contains('auth-locked')))) throw new Error('unlocked by a wrong code');
    await page.fill('#tfCode', totp.hotp(secret, totp.stepOf(Date.now()))); await page.click('#tfSubmit');
    await page.waitForFunction(() => !document.body.classList.contains('auth-locked'));
  });
  await step('back to password returns to the login form', async () => {
    await page.evaluate(() => signOut());
    await page.fill('#loginEmail', EMAIL); await page.fill('#loginPassword', PW);
    await page.click('#loginSubmit');
    await page.waitForSelector('#twoFactorForm.active');
    await page.click('#tfBack');
    await page.waitForSelector('#loginForm.active');
    if (await page.isVisible('#twoFactorForm')) throw new Error('second step still visible');
  });
} catch (e) {
  console.log('FAIL setup - ' + e.message); errs.push('setup');
} finally {
  if (browser) await browser.close();
  child.kill();
  await new Promise((r) => setTimeout(r, 300));
  if (!hadUsers) try { fs.unlinkSync(usersFile); } catch (e) { /* none */ }
  if (!hadData) try { fs.rmdirSync(path.join(root, 'data')); } catch (e) { /* none */ }
}
console.log(errs.length ? errs.length + ' failed' : 'all passed');
process.exit(errs.length ? 1 : 0);
