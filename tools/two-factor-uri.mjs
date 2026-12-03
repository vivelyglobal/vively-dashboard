/* Reads only the host list and database name out of a MongoDB connection
   string. Never returns or logs the user, password or options. On failure it
   returns a reason that names the rule that failed and nothing from the string. */
export function parseMongoUri(raw) {
  const s = String(raw == null ? "" : raw).trim();
  if (!s) return { ok: false, reason: "the value is empty" };
  if (/[<>]/.test(s)) return { ok: false, reason: "it still contains < or > placeholders; replace the whole <...> part with the real value" };
  if (/\s/.test(s)) return { ok: false, reason: "it contains spaces or line breaks; paste it as one line" };
  const m = /^(mongodb(?:\+srv)?):\/\/(.*)$/i.exec(s);
  if (!m) return { ok: false, reason: "it does not start with mongodb:// or mongodb+srv://" };
  const srv = m[1].toLowerCase() === "mongodb+srv";
  const beforeQuery = m[2].split("?")[0];
  const at = beforeQuery.lastIndexOf("@");
  const afterUser = at >= 0 ? m[2].slice(at + 1) : m[2];
  const slash = afterUser.search(/[\/?]/);
  const hostPart = slash >= 0 ? afterUser.slice(0, slash) : afterUser;
  const tail = slash >= 0 ? afterUser.slice(slash) : "";
  const dbRaw = tail.startsWith("/") ? tail.slice(1).split("?")[0] : "";
  if (!hostPart) return { ok: false, reason: "no host was found after the username and password" };
  const hosts = [];
  for (const h of hostPart.split(",")) {
    const x = /^(\[[0-9a-f:.]+\]|[a-z0-9]([a-z0-9.-]*[a-z0-9])?)(:(\d{1,5}))?$/i.exec(h.trim());
    if (!x) return { ok: false, reason: hostPart.includes(",") ? "more than one host and at least one could not be parsed" : "the host part is not a valid host name" };
    if (srv && x[4]) return { ok: false, reason: "a mongodb+srv:// string must not have a port number" };
    hosts.push(x[1].toLowerCase());
  }
  if (srv && hosts.length !== 1) return { ok: false, reason: "a mongodb+srv:// string must have exactly one host" };
  if (!dbRaw) return { ok: false, reason: "no database name after the host (add /vively_scratch_2fa before the ?)" };
  let dbName;
  try { dbName = decodeURIComponent(dbRaw); } catch (e) { return { ok: false, reason: "the database name has a broken % escape" }; }
  if (/[\/\. "$]/.test(dbName)) return { ok: false, reason: "the database name has characters MongoDB does not allow" };
  return { ok: true, srv, hosts, dbName };
}

/* true when the two strings share any host or the same database name */
export function overlaps(a, b) {
  return a.hosts.some((h) => b.hosts.includes(h)) || a.dbName.toLowerCase() === b.dbName.toLowerCase();
}
