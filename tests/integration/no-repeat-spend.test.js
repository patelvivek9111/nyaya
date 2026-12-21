// With Claude on, work already paid for is not sent again: a document already
// analysed, the same question about the same record, a scan with nothing new,
// and the parts of a long document read before a later part failed. Runs
// against a local fake Claude (tests/helpers/fake-claude.js): nothing reaches
// Anthropic.
import test from "node:test";
import assert from "node:assert/strict";
import { client, newCase, startServer } from "../helpers/server.js";
import { startFakeClaude } from "../helpers/fake-claude.js";

const para = (i) => `Paragraph ${i}. At 21:${String(10 + (i % 40)).padStart(2, "0")} the witness says she saw a man in a blue jacket walk past the shop on Elm Street and turn left.`;
const longText = Array.from({ length: 12 }, (_, i) => para(i)).join("\n\n");

test("Claude work already paid for is not paid for again", async () => {
  const fake = await startFakeClaude();
  // Small parts, so the long document is read in several.
  const srv = await startServer({ offline: false, env: { ...fake.env, NYAYA_EXTRACT_PART_CHARS: "400" } });
  try {
    const api = client(srv.url);
    assert.equal((await api.get("/api/status")).ai.mode, "claude");
    const c = await newCase(api);
    await api.upload(c.id, [{ name: "statement.txt", text: longText }, { name: "short.txt", text: para(99) }]);
    const [long, short] = (await api.get(`/api/cases/${c.id}`)).sources;

    // A long document: the third part fails (billing), the first two are kept.
    fake.failNext("extraction");
    const before = fake.calls.extraction;
    const r0 = await api.call("POST", `/api/sources/${short.id}/analyze`);
    assert.equal(r0.status, 502, "the failed call is reported");
    assert.equal(fake.calls.extraction, before);
    const first = await api.post(`/api/sources/${short.id}/analyze`);
    assert.ok(first.assertions >= 1);
    const one = fake.calls.extraction;

    // Again: nothing is sent, unless asked for explicitly.
    const again = await api.post(`/api/sources/${short.id}/analyze`);
    assert.equal(again.upToDate, true);
    assert.equal(fake.calls.extraction, one);
    await api.post(`/api/sources/${short.id}/analyze`, { again: true });
    assert.equal(fake.calls.extraction, one + 1);

    // Parts finished before a failure are not read again on retry.
    const parts = Math.ceil(longText.length / 400);
    assert.ok(parts >= 3);
    const start = fake.calls.extraction;
    fake.failAfter("extraction", 2);
    const r1 = await api.call("POST", `/api/sources/${long.id}/analyze`);
    assert.equal(r1.status, 502);
    const paid = fake.calls.extraction - start;
    assert.equal(paid, 2, "two parts were read before the failure");
    const r2 = await api.post(`/api/sources/${long.id}/analyze`);
    assert.equal(fake.calls.extraction - start, parts, "the retry reads only the parts left");
    assert.equal(r2.reusedParts, paid);
    assert.ok(r2.assertions >= parts, "claims from the kept parts are in the case too");

    // The same question about the same record is answered once.
    const q = { question: "What did the witness see on Elm Street?" };
    const a1 = await api.post(`/api/cases/${c.id}/ask`, q);
    const asked = fake.calls.questions;
    const a2 = await api.post(`/api/cases/${c.id}/ask`, { question: "  what did the witness see on elm street? " });
    assert.equal(a2.reused, true);
    assert.equal(a2.id, a1.id);
    assert.equal(fake.calls.questions, asked);
    await api.post(`/api/cases/${c.id}/ask`, { ...q, fresh: true });
    assert.equal(fake.calls.questions, asked + 1);

    // A scan with nothing new sends nothing.
    await api.post(`/api/cases/${c.id}/contradictions/scan`);
    const scanned = fake.calls.contradictions;
    const s2 = await api.post(`/api/cases/${c.id}/contradictions/scan`);
    assert.equal(s2.upToDate, true);
    assert.equal(fake.calls.contradictions, scanned);

    // A cut-off answer is charged, so it is in the case's spend.
    const calls0 = (await api.get(`/api/cases/${c.id}/ledger`)).total.calls;
    fake.cutNext("questions");
    const cut = await api.call("POST", `/api/cases/${c.id}/ask`, { question: "Who called the police?" });
    assert.equal(cut.status, 502);
    assert.equal((await api.get(`/api/cases/${c.id}/ledger`)).total.calls, calls0 + 1);

    // A new document changes the record: the question is asked again.
    await api.upload(c.id, [{ name: "second.txt", text: para(50) }]);
    const a3 = await api.post(`/api/cases/${c.id}/ask`, q);
    assert.notEqual(a3.reused, true);
    assert.equal(fake.calls.questions, asked + 3);
  } finally {
    await srv.stop();
    await fake.stop();
  }
});
