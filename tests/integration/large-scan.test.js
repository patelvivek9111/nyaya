// The contradiction scan on a case too large for one request: every document is
// noted once, all notes are compared together, and candidates are checked
// against the passages. Runs against the local fake Claude.
import test from "node:test";
import assert from "node:assert/strict";
import { client, newCase, startServer } from "../helpers/server.js";
import { startFakeClaude } from "../helpers/fake-claude.js";

const filler = (who, n) => Array.from({ length: n }, (_, i) => `${who} entry ${i}. The street was quiet and the traffic was light, and there was nothing else to say about item number ${i} on the list, which was checked, signed and put away with the others in the usual manner before the end of the shift.`);
const withLine = (who, n, at, line) => { const t = filler(who, n); t[at] = line; return t.join("\n\n"); };
const passagesIn = (text) => [...text.matchAll(/<passage id="([^"]+)"[^>]*>([^<]*)<\/passage>/g)].map(([, id, t]) => ({ id, t }));

test("two statements far apart in a large case are compared, once, and checked", async () => {
  const fake = await startFakeClaude();
  const srv = await startServer({ offline: false, env: fake.env });
  try {
    // Notes: anything about the jacket. Match: pair every two different notes. Check: agree.
    fake.answers.notes = (text) => ({ notes: [...passagesIn(text).filter((p) => /jacket/.test(p.t)).map((p) => ({ topic: "jacket colour", who: "Witness", claim: p.t.slice(0, 80), passage_id: p.id })), { topic: "made up", who: "Nobody", claim: "x", passage_id: "P-invented" }] });
    fake.answers.match = (text) => { const n = [...text.matchAll(/<note n="(\d+)"/g)].map((m) => Number(m[1])); return { pairs: n.flatMap((a, i) => n.slice(i + 1).map((b) => ({ a, b, importance: 3, why: "colour" }))).concat([{ a: 1, b: 999, importance: 1, why: "no such note" }]) }; };
    fake.answers.contradictions = (text) => { const ps = passagesIn(text).filter((p) => /jacket/.test(p.t)); return { contradictions: [{ passage_a: ps[0].id, passage_b: ps.at(-1).id, category: "different_vantage_point", materiality: "material", description: "The jacket colour differs." }] }; };

    const api = client(srv.url);
    const c = await newCase(api);
    await api.upload(c.id, [
      { name: "first interview.txt", text: withLine("Adams", 300, 150, "The man wore a red jacket.") },
      { name: "store record.txt", text: filler("Clerk", 300).join("\n\n") },
      { name: "second interview.txt", text: withLine("Baker", 300, 290, "The man wore a blue jacket.") },
    ]);
    const get = () => api.get(`/api/cases/${c.id}`);
    const data = await get();
    assert.ok(data.passages.length > 400);
    const text = (id) => data.passages.find((p) => p.id === id).text;
    const scan = (body) => api.call("POST", `/api/cases/${c.id}/contradictions/scan`, body ?? {});

    // The comparison fails after the notes were paid for: they are kept.
    fake.failNext("match");
    assert.equal((await scan()).status, 502);
    const noted = fake.calls.notes;
    assert.ok(noted >= 3, "every document was read");
    assert.equal((await get()).case.cxScan, undefined, "a failed scan is not recorded as done");

    const r = await scan();
    assert.equal(r.status, 200);
    assert.equal(fake.calls.notes, noted, "the retry reads no document again");
    assert.equal(fake.calls.match, 1);
    assert.equal(fake.calls.contradictions, 1);
    const [x] = (await get()).contradictions;
    assert.deepEqual([text(x.a), text(x.b)].map((t) => /red|blue/.exec(t)[0]).sort(), ["blue", "red"]);
    assert.doesNotMatch(fake.last.contradictions, /item number 20 on/, "only the candidates and their neighbours are sent to the check");

    // Nothing new: nothing sent. A new document: only it is read.
    assert.equal((await scan()).data.upToDate, true);
    await api.upload(c.id, [{ name: "third interview.txt", text: "The man wore a green jacket, I am sure of it." }]);
    const inc = await scan();
    assert.equal(inc.data.scope, "incremental");
    assert.equal(fake.calls.notes, noted + 1);
    assert.match(fake.last.match, /<source name="third interview\.txt" new="yes">/);

    // A full rescan reads no document again, and doing it twice sends nothing.
    assert.equal((await scan({ full: true })).data.scope, "full");
    assert.equal(fake.calls.notes, noted + 1);
    const total = () => Object.values(fake.calls).reduce((a, b) => a + b, 0);
    const sent = total();
    const same = await scan({ full: true });
    assert.equal(same.status, 200);
    assert.equal(total(), sent, "nothing changed, so nothing is sent or paid for");

    // Chosen documents only, and only from this case.
    const ids = (await get()).sources.map((s) => s.id);
    const at = (await get()).case.cxScan.at;
    assert.equal((await scan({ sourceIds: ids.slice(0, 2) })).data.scope, "selected");
    assert.equal((await get()).case.cxScan.at, at, "a partial scan does not mark the case as scanned");
    assert.equal((await scan({ sourceIds: ["SRC-other"] })).status, 400);
  } finally {
    await srv.stop();
    await fake.stop();
  }
});

// A case with 120 different conflicts, so checking takes several requests.
async function manyConflicts(fn) {
  const fake = await startFakeClaude();
  const srv = await startServer({ offline: false, env: fake.env });
  try {
    const item = (p) => /jacket number (\d+)/.exec(p.t)?.[1];
    fake.answers.notes = (text) => ({ notes: passagesIn(text).filter(item).map((p) => ({ topic: `jacket ${item(p)}`, who: "Witness", claim: p.t.slice(0, 60), passage_id: p.id })) });
    fake.answers.match = (text) => { const by = {}; for (const [, n, k] of text.matchAll(/<note n="(\d+)"[^>]*>jacket (\d+):/g)) (by[k] ??= []).push(Number(n)); return { pairs: Object.values(by).filter((v) => v.length === 2).map(([a, b]) => ({ a, b, importance: 2, why: "colour" })) }; };
    fake.answers.contradictions = (text) => ({ contradictions: [...text.matchAll(/^- (\S+) \(.*?\) \/ (\S+) \(/gm)].map(([, a, b]) => ({ passage_a: a, passage_b: b, category: "direct_conflict", materiality: "material", description: `Colours differ between ${a} and ${b}.` })) });
    const api = client(srv.url);
    const c = await newCase(api);
    const doc = (who, colour) => Array.from({ length: 480 }, (_, i) => (i % 4 ? `${who} entry ${i}: nothing else was seen on the street at that hour by anyone who was asked.` : `${who} says jacket number ${i / 4} on the rail was ${colour} when the shop opened.`)).join("\n\n");
    await api.upload(c.id, [{ name: "a.txt", text: doc("Adams", "red") }, { name: "b.txt", text: doc("Baker", "blue") }]);
    await fn({ fake, api, id: c.id, caseRec: async () => (await api.get(`/api/cases/${c.id}`)).case, scan: (body) => api.call("POST", `/api/cases/${c.id}/contradictions/scan`, body ?? {}), list: async () => (await api.get(`/api/cases/${c.id}`)).contradictions });
  } finally {
    await srv.stop();
    await fake.stop();
  }
}

test("credit running out while checking keeps what was confirmed, and the rest is finished later without paying twice", () => manyConflicts(async ({ fake, scan, list, caseRec }) => {
  fake.failAfter("contradictions", 2);
  const r = await scan();
  assert.equal(r.status, 200);
  const got = (await list()).length;
  assert.ok(got >= 40 && got < 120, `${got} confirmed before it stopped`);
  assert.equal(r.data.unchecked, 120 - got);
  assert.match(r.data.note, /not checked/);
  assert.equal((await caseRec()).cxScan.unchecked, 120 - got, "the page can say how many were left");
  const { notes, match, contradictions } = { ...fake.calls };
  const next = await scan({ full: true });
  assert.equal(next.data.unchecked, 0);
  assert.equal((await list()).length, 120);
  assert.equal(fake.calls.notes, notes);
  assert.equal(fake.calls.match, match);
  assert.equal(fake.calls.contradictions - contradictions, Math.ceil((120 - got) / 20), "only the unchecked ones are sent");
}));

test("a spending limit stops before the money is spent", () => manyConflicts(async ({ fake, scan, list }) => {
  const none = await scan({ maxUsd: 0.001 });
  assert.equal(none.status, 402);
  assert.equal(Object.values(fake.calls).reduce((a, b) => a + b, 0), 0, "nothing was sent");
  fake.usage.contradictions = () => ({ input: 26_000, output: 6000 }); // about $0.22 each
  const r = await scan({ maxUsd: 1 });
  assert.equal(r.status, 200);
  assert.ok(r.data.cost.usd <= 1, `spent $${r.data.cost.usd}`);
  assert.ok(r.data.unchecked > 0 && (await list()).length > 0);
}));

test("one cut-off answer does not lose the scan", () => manyConflicts(async ({ fake, scan, list }) => {
  fake.cutNext("contradictions");
  const r = await scan();
  assert.equal(r.status, 200);
  assert.equal((await list()).length, 100);
  assert.equal(r.data.unchecked, 20);
}));

test("repeats are merged into one finding, and findings are ranked", () => manyConflicts(async ({ fake, scan, list }) => {
  fake.answers.sort = (text) => ({ findings: [...text.matchAll(/<finding n="(\d+)"/g)].map(([, n]) => Number(n)).map((n) => ({ n, importance: n === 1 ? "high" : n === 3 ? "low" : "medium", same_as: n === 2 ? 1 : 0 })) });
  const r = await scan();
  assert.equal(r.data.merged, 1);
  const all = await list();
  assert.equal(all.length, 119);
  const [key] = all.filter((x) => x.rank === "high");
  assert.equal(key.also.length, 1, "the repeat is kept on the finding it repeats");
  assert.equal(all.filter((x) => x.minor).length, 1, "a low-ranked finding goes to the minor list");
}));

test("a finding already listed moves to the minor list when a later scan ranks it low", () => manyConflicts(async ({ fake, scan, list }) => {
  fake.failAfter("contradictions", 2);
  await scan();
  assert.equal((await list()).filter((x) => x.minor).length, 0);
  fake.answers.sort = (text) => ({ findings: [...text.matchAll(/<finding n="(\d+)"/g)].map(([, n]) => ({ n: Number(n), importance: n === "1" ? "low" : "medium", same_as: 0 })) });
  await scan({ full: true });
  assert.equal((await list()).filter((x) => x.minor && x.rank === "low").length, 1);
}));

test("a named person's changed account is compared with itself, across interviews", () => manyConflicts(async ({ fake, api, id, scan, list }) => {
  const notes = fake.answers.notes;
  fake.answers.notes = (text) => { const r = notes(text); return { notes: r.notes.map((n) => ({ ...n, who: "Officer Dana Cole" })) }; };
  const both = fake.answers.match;
  const seen = [];
  fake.answers.match = (text) => { seen.push(/<person name="cole">/.test(text)); return seen.at(-1) ? both(text) : { pairs: [] }; };
  const r = await scan();
  assert.equal(r.status, 200);
  assert.deepEqual([...seen].sort(), [false, true], "one mixed comparison and one of the person alone");
  assert.equal((await list()).length, 120, "found only by the comparison of the person with themselves");
}));
