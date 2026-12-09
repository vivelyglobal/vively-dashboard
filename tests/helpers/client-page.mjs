import fs from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

/* Runs the script inside client.html (or campaign-team.js) against a tiny stub of the
   DOM, so the page code can be exercised and its output read back as text. No browser,
   no network. This proves what the page WRITES (escaping, which fields it draws, which
   requests it sends). It does not prove how it LOOKS: that needs a real browser. */
export const ROOT = fileURLToPath(new URL('../../', import.meta.url));
export const pageScript = () => {
  const html = fs.readFileSync(ROOT + 'client.html', 'utf8');
  return html.slice(html.indexOf('<script>') + 8, html.lastIndexOf('</script>'));
};
export const teamScript = () => fs.readFileSync(ROOT + 'campaign-team.js', 'utf8');

/* opts: { path, payload, status, lang, teamScript (bool), fetches (array filled with every request) } */
export async function runPage(opts) {
  const els = {};
  const mk = (id) => ({
    id, innerHTML: '', textContent: '', hidden: false, dataset: {}, tabIndex: 0, offsetWidth: 0, value: '',
    classList: { add() {}, remove() {} }, setAttribute() {}, addEventListener() {}, focus() {}, querySelector() { return null; }, querySelectorAll() { return []; }, closest() { return null; }
  });
  const el = (id) => (els[id] = els[id] || mk(id));
  const window = {};
  const fetches = opts.fetches || [];
  const doc = {
    getElementById: el, documentElement: {}, title: '', body: { appendChild() {} },
    head: { appendChild(s) { setTimeout(() => { if (opts.teamScript) { vm.runInContext(teamScript(), ctx); s.onload && s.onload(); } else s.onerror && s.onerror(); }, 0); } },
    createElement: () => ({ remove() {}, select() {}, click() {} }), querySelectorAll: () => [], querySelector: () => null
  };
  const sandbox = {
    document: doc, window, navigator: { language: opts.lang || 'en-US' }, location: { pathname: opts.path, hash: '' }, history: { replaceState() {} },
    fetch: async (url, init) => {
      fetches.push({ url: String(url), init: init || {} });
      if (/\/details$|\/export-log$/.test(String(url)) && opts.writeReply) { const r = opts.writeReply(String(url), init); return { ok: r.status === 200, status: r.status, json: async () => r.json }; }
      return { ok: (opts.status || 200) === 200, status: opts.status || 200, json: async () => opts.payload };
    },
    encodeURIComponent, Date, Number, String, Object, Promise, Set, Array, isNaN, RegExp, Intl, Math, JSON, URL, Blob: class {}, setTimeout, clearTimeout
  };
  sandbox.window = window;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(pageScript(), ctx);
  await new Promise((r) => setTimeout(r, 60));
  const out = () => Object.values(els).map((e) => e.innerHTML + ' ' + e.textContent).join('\n');
  return { els, out, sandbox, ctx, fetches, window };
}
