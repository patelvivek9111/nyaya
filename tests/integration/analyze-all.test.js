// "Extract from all new": analyses every processed source not analysed yet,
// ten per call, and never analyses a source twice.
import test from "node:test";
import assert from "node:assert/strict";
import { OUTSIDER, client, newCase, startServer } from "../helpers/server.js";

test("analyze-all works through the case in batches and skips what was done", async () => {
  const srv = await startServer();
  try {
    const api = client(srv.url);
    const c = await newCase(api);
    const files = Array.from({ length: 23 }, (_, i) => ({ name: `stmt-${i}.txt`, text: `Statement ${i}. At 21:${String(10 + i).padStart(2, "0")} I saw Witness ${i} run toward Elm Street.\n` }));
    await api.upload(c.id, files.slice(0, 12));
    await api.upload(c.id, files.slice(12));
    const sources = (await api.get(`/api/cases/${c.id}`)).sources;

    // One analysed by hand first does not count as new.
    await api.post(`/api/sources/${sources[0].id}/analyze`);
    assert.equal((await api.get(`/api/cases/${c.id}/analyze-all`)).remaining, 22);

    const r1 = await api.post(`/api/cases/${c.id}/analyze-all`);
    assert.equal(r1.analyzed, 10);
    assert.equal(r1.remaining, 12);
    const r2 = await api.post(`/api/cases/${c.id}/analyze-all`);
    const r3 = await api.post(`/api/cases/${c.id}/analyze-all`);
    assert.deepEqual([r2.analyzed, r2.remaining, r3.analyzed, r3.remaining], [10, 2, 2, 0]);
    const r4 = await api.post(`/api/cases/${c.id}/analyze-all`);
    assert.equal(r4.analyzed, 0);

    // Every source was analysed exactly once, and each one is marked.
    const data = await api.get(`/api/cases/${c.id}`);
    assert.ok(data.sources.every((s) => s.analyzedAt));
    const audit = await api.get(`/api/cases/${c.id}/audit`);
    const counts = {};
    for (const e of audit.filter((e) => e.action === "source.analyzed")) counts[e.target] = (counts[e.target] ?? 0) + 1;
    assert.equal(Object.keys(counts).length, 23);
    assert.ok(Object.values(counts).every((n) => n === 1));
    assert.ok(data.events.length >= 20, `expected events from the statements, got ${data.events.length}`);

    // Someone not on the case cannot run it.
    const out = client(srv.url, OUTSIDER);
    assert.equal((await out.call("POST", `/api/cases/${c.id}/analyze-all`)).status, 404);
  } finally {
    await srv.stop();
  }
});
