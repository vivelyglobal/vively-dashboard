import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

/* The floating "Message Vively" button on the brand page: two fixed links, nothing from the page or the secret link in them. */
const html = fs.readFileSync(new URL('../client.html', import.meta.url), 'utf8');
const block = html.slice(html.indexOf('id="msgWrap"'), html.indexOf('</script>', html.indexOf('id="msgWrap"')) > 0 ? html.indexOf('<script>', html.indexOf('id="msgWrap"')) : undefined);
const links = [...block.matchAll(/<a\b[^>]*>/g)].map((m) => m[0]);

test('exactly two links, with the exact founder-given hrefs and rel attributes', () => {
  assert.equal(links.length, 2);
  const k = links.find((l) => l.includes('id="msgKakao"')), m = links.find((l) => l.includes('id="msgMail"'));
  assert.ok(k.includes('href="https://pf.kakao.com/_YnDxfX?from=qr"'));
  assert.ok(k.includes('target="_blank"') && k.includes('rel="noopener noreferrer"'));
  assert.ok(m.includes('href="mailto:brands@vivelyglobal.com"'), 'mailto has no subject or body');
  assert.ok(!/target=/.test(m));
});

test('no token, campaign or creator data can enter either link: no script touches the hrefs', () => {
  assert.ok(!/msgKakao['"]\)[^;\n]*(href|setAttribute)/.test(html) && !/msgMail['"]\)[^;\n]*(href|setAttribute)/.test(html));
  assert.ok(!/[?&](subject|body)=/.test(block));
  assert.ok(!/\$\{|TOKEN|location\./.test(block));
});

test('the button has an accessible name, is hidden for the team view, and has no analytics or network call', () => {
  assert.match(html, /\$\('msgBtn'\)\.setAttribute\('aria-label'/);
  assert.match(html, /\$\('msgWrap'\)\.hidden = TEAM/);
  const wire = html.slice(html.indexOf('Message Vively: open and close only'), html.indexOf("$('lang').addEventListener"));
  assert.ok(wire.includes("'Escape'") && !/fetch|XMLHttpRequest|sendBeacon/.test(wire));
});

test('the page CSP is unchanged: same-origin connect, no forms, no framing', () => {
  const s = fs.readFileSync(new URL('../server/client-views.js', import.meta.url), 'utf8');
  assert.ok(s.includes("connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"));
});
