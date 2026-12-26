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

/* opts: { path, payload, status, lang, teamScript (bool), fetches (array filled with every request),
           writeReply(url, init) for team writes,
           selection (the brand's GET /selection body), selectionStatus (default 404 = no list),
           selReply(url, init) for the brand's POST writes under /selection }
   `els` holds one stub per element id; `listen` records the handlers the page registered. */
export async function runPage(opts) {
  const els = {};
  const listen = {};
  const mk = (id) => ({
    id, innerHTML: '', textContent: '', hidden: false, dataset: {}, tabIndex: 0, offsetWidth: 0, value: '',
    classList: { add() {}, remove() {} }, setAttribute() {}, addEventListener(type, fn) { (listen[id + ':' + type] = listen[id + ':' + type] || []).push(fn); },
    focus() {}, querySelector() { return null; }, querySelectorAll() { return []; }, closest() { return null; }
  });
  const el = (id) => (els[id] = els[id] || mk(id));
  const window = {};
  const fetches = opts.fetches || [];
  const doc = {
    getElementById: el, addEventListener() {}, documentElement: {}, title: '', body: { appendChild() {} },
    head: { appendChild(s) { setTimeout(() => { if (opts.teamScript) { vm.runInContext(teamScript(), ctx); s.onload && s.onload(); } else s.onerror && s.onerror(); }, 0); } },
    createElement: () => ({ remove() {}, select() {}, click() {} }), querySelectorAll: () => [], querySelector: () => null
  };
  const reply = (r) => ({ ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.json });
  const sandbox = {
    document: doc, window, history: { replaceState() {} },
    navigator: { language: opts.lang || 'en-US', clipboard: { writeText: async (t) => { (opts.clipboard || []).push(t); } } },
    location: { pathname: opts.path, hash: '', origin: 'https://dash.test' },
    confirm: (q) => { (opts.confirmSeen || []).push(q); return opts.confirmAnswer !== false; },
    fetch: async (url, init) => {
      fetches.push({ url: String(url), init: init || {} });
      /* opts.route(url, init) may answer any request itself: { status, json }; return nothing to fall through */
      if (opts.route) { const r = opts.route(String(url), init || {}); if (r) return reply(r); }
      if (/\/details$|\/export-log$|\/applicants|\/website-campaigns$|\/selection\/reopen$/.test(String(url)) && opts.writeReply) return reply(opts.writeReply(String(url), init));
      if (/\/api\/client\/[^/]+\/selection/.test(String(url))) {
        if (init && init.method === 'POST') return reply(opts.selReply ? opts.selReply(String(url), init) : { status: 200, json: { ok: true } });
        return reply({ status: opts.selectionStatus || (opts.selection ? 200 : 404), json: opts.selection || {} });
      }
      return { ok: (opts.status || 200) === 200, status: opts.status || 200, json: async () => opts.payload };
    },
    encodeURIComponent, Date, Number, String, Object, Promise, Set, Array, isNaN, RegExp, Intl, Math, JSON, URL, Blob: class {}, setTimeout, clearTimeout
  };
  sandbox.window = window;
  const ctx = vm.createContext(sandbox);
  vm.runInContext(pageScript(), ctx);
  await new Promise((r) => setTimeout(r, 60));
  const out = () => Object.values(els).map((e) => e.innerHTML + ' ' + e.textContent).join('\n');
  return { els, out, sandbox, ctx, fetches, window, listen };
}
