import test from "node:test";
import assert from "node:assert/strict";
import { parseMongoUri, overlaps } from "../tools/two-factor-uri.mjs";

test("srv with encoded password and options", () => {
  const r = parseMongoUri("mongodb+srv://fake:p%40ss%2Fw%3Ard@cluster0.host.invalid/vively_scratch_2fa?retryWrites=true&w=majority&appName=X");
  assert.deepEqual([r.ok, r.srv, r.hosts, r.dbName], [true, true, ["cluster0.host.invalid"], "vively_scratch_2fa"]);
});
test("multi-host with ports", () => {
  const r = parseMongoUri("mongodb://fake:pw@a.host.invalid:27017,B.host.invalid:27017,c.host.invalid:27017/vively_scratch_2fa?ssl=true&replicaSet=rs0&authSource=admin");
  assert.deepEqual([r.ok, r.srv, r.hosts.length, r.hosts[1], r.dbName], [true, false, 3, "b.host.invalid", "vively_scratch_2fa"]);
});
test("raw @ in password still finds the host", () => {
  const r = parseMongoUri("mongodb+srv://fake:p@ss@h.host.invalid/db_scratch");
  assert.equal(r.ok, true); assert.deepEqual(r.hosts, ["h.host.invalid"]);
});
test("no user part, no query", () => {
  assert.equal(parseMongoUri("mongodb://h.host.invalid:27017/x_scratch").dbName, "x_scratch");
});
test("failures name the rule and never echo the string", () => {
  const secret = "SECRETPW";
  const cases = [
    ["", /empty/], [`mongodb+srv://u:${secret}@h.host.invalid/?a=b`, /no database name/], [`mongodb+srv://u:${secret}@h.host.invalid`, /no database name/],
    [`mongodb+srv://<user>:<${secret}>@h.host.invalid/db`, /placeholders/], [`http://h.host.invalid/db`, /does not start/],
    [`mongodb://u:${secret}@a.host.invalid:1,b_bad host/db`, /spaces/], [`mongodb://u:${secret}@a.host.invalid:1,b!.invalid/db`, /more than one host/],
    [`mongodb+srv://u:${secret}@a.host.invalid,b.host.invalid/db`, /exactly one/], [`mongodb+srv://u:${secret}@a.host.invalid:27017/db`, /port/],
    [`mongodb+srv://u:${secret}@/db`, /no host/]
  ];
  for (const [input, re] of cases) {
    const r = parseMongoUri(input);
    assert.equal(r.ok, false, input); assert.match(r.reason, re, input);
    assert.ok(!r.reason.includes(secret) && !r.reason.includes("host.invalid"));
  }
});
test("overlap by any host or by database name", () => {
  const a = parseMongoUri("mongodb://u:p@a.host.invalid,b.host.invalid/one_scratch");
  assert.equal(overlaps(a, parseMongoUri("mongodb://u:p@b.host.invalid,z.host.invalid/live")), true);
  assert.equal(overlaps(a, parseMongoUri("mongodb+srv://u:p@z.host.invalid/ONE_SCRATCH")), true);
  assert.equal(overlaps(a, parseMongoUri("mongodb+srv://u:p@z.host.invalid/live")), false);
});
