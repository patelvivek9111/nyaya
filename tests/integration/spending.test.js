// The likely cost shown before Claude work, and the limit that work keeps to.
// Runs against the local fake Claude.
import test from "node:test";
import assert from "node:assert/strict";
import { client, newCase, startServer, OUTSIDER } from "../helpers/server.js";
import { startFakeClaude } from "../helpers/fake-claude.js";

const line = (i) => `Entry ${i}. The street was quiet and the traffic was light, and nothing else was seen by the witness that night.`;
const doc = (name, n) => ({ name, text: `${name}\n\n${Array.from({ length: n }, (_, i) => line(i)).join("\n\n")}` });

test("a scan and an extraction say what they will cost, and stop at the limit", async () => {
  const fake = await startFakeClaude();
  const srv = await startServer({ offline: false, env: fake.env });
  try {
    const api = client(srv.url);
    const c = await newCase(api);
    await api.upload(c.id, [doc("a.txt", 60), doc("b.txt", 60)]);

    // Looking costs nothing.
    const scan = await api.get(`/api/cases/${c.id}/contradictions/estimate`);
    assert.equal(scan.mode, "claude");
    assert.equal(scan.documents, 2);
    assert.ok(scan.estimate.low > 0 && scan.estimate.high > scan.estimate.low);
    const all = await api.get(`/api/cases/${c.id}/analyze-all`);
    assert.equal(all.remaining, 2);
    assert.ok(all.estimate.high > 0);
    assert.deepEqual(Object.values(fake.calls).reduce((a, b) => a + b, 0), 0);

    // Under the estimate: nothing is sent and the case is not marked as scanned.
    const low = await api.call("POST", `/api/cases/${c.id}/contradictions/scan`, { maxUsd: 0.001 });
    assert.equal(low.status, 402);
    assert.match(low.data.error, /Nothing was sent/);
    assert.equal(fake.calls.contradictions, 0);
    assert.equal((await api.get(`/api/cases/${c.id}`)).case.cxScan, undefined);
    for (const maxUsd of [-1, "lots"]) assert.equal((await api.call("POST", `/api/cases/${c.id}/contradictions/scan`, { maxUsd })).status, 400);
    assert.equal((await api.call("POST", `/api/cases/${c.id}/contradictions/scan`, { maxUsd: 5 })).status, 200);
    assert.equal(fake.calls.contradictions, 1);
    assert.deepEqual((await api.get(`/api/cases/${c.id}/contradictions/estimate`)).estimate, { low: 0, high: 0 }, "nothing new to scan");

    // Extraction: the limit covers one document, so the second is left.
    const one = all.estimate.high * 0.75;
    fake.usage.extraction = () => ({ input: 5000, output: 4000 }); // $0.10
    const part = (await api.call("POST", `/api/cases/${c.id}/analyze-all`, { maxUsd: one })).data;
    assert.equal(part.analyzed, 1);
    assert.equal(part.remaining, 1);
    assert.match(part.stopped, /b\.txt.*spending limit/);
    assert.equal(fake.calls.extraction, 1);
    const none = (await api.call("POST", `/api/cases/${c.id}/analyze-all`, { maxUsd: 0 })).data;
    assert.deepEqual([none.analyzed, none.remaining, fake.calls.extraction], [0, 1, 1]);
    const rest = (await api.call("POST", `/api/cases/${c.id}/analyze-all`, {})).data;
    assert.deepEqual([rest.analyzed, rest.remaining], [1, 0]);
  } finally { await srv.stop(); await fake.stop(); }
});

test("a document's type and custodian can be corrected, and the change is recorded", async () => {
  const srv = await startServer();
  try {
    const api = client(srv.url);
    const c = await newCase(api);
    await api.upload(c.id, [doc("statement.txt", 2)]);
    const [s] = (await api.get(`/api/cases/${c.id}`)).sources;
    const r = await api.call("PATCH", `/api/sources/${s.id}`, { kind: "witness_statement", custodian: " Riverbend PD ", sha256: "x", name: "other" });
    assert.equal(r.status, 200);
    assert.deepEqual([r.data.kind, r.data.custodian, r.data.sha256, r.data.name], ["witness_statement", "Riverbend PD", s.sha256, "statement.txt"]);
    assert.equal((await api.call("PATCH", `/api/sources/${s.id}`, { kind: "<b>" })).status, 400);
    const entries = (await api.get(`/api/cases/${c.id}/audit`)).filter((e) => e.action === "source.updated");
    assert.equal(entries.length, 1);
    assert.equal(entries[0].detail.after.kind, "witness_statement");

    // Someone who is not on the case cannot reach it.
    const other = client(srv.url, OUTSIDER);
    assert.ok([403, 404].includes((await other.call("PATCH", `/api/sources/${s.id}`, { kind: "email" })).status));
  } finally { await srv.stop(); }
});
