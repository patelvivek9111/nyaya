// On a large record, Claude plans the search before answering; the answer call
// is told it sees only part of the record; and a failed plan does not stop it.
// Runs against the local fake Claude: nothing reaches Anthropic.
import test from "node:test";
import assert from "node:assert/strict";
import { client, newCase, startServer } from "../helpers/server.js";
import { startFakeClaude } from "../helpers/fake-claude.js";

test("large records are searched with a plan, small ones are sent whole", async () => {
  const fake = await startFakeClaude();
  const srv = await startServer({ offline: false, env: fake.env });
  try {
    const api = client(srv.url);
    const c = await newCase(api);
    await api.upload(c.id, [{ name: "note.txt", text: "I saw their faces. I knew it was them." }]);
    await api.post(`/api/cases/${c.id}/ask`, { question: "Who was in the car?" });
    assert.equal(fake.calls.plan, 0);
    assert.doesNotMatch(fake.last.questions, /chosen by a search/);

    const lines = Array.from({ length: 900 }, (_, i) => `Line ${i}. The officer was asked whether he could identify the car on street number ${i}, and he described the traffic, the weather, the signs and the shops that he passed along the way that morning, one after another, in some detail for the record.`);
    await api.upload(c.id, [{ name: "long interview.txt", text: lines.join("\n\n") }]);
    const total = (await api.get(`/api/cases/${c.id}`)).passages.length;
    assert.ok(total > 400, `need a large record, got ${total}`);

    fake.plan.searches = ["saw their faces"];
    const a = await api.post(`/api/cases/${c.id}/ask`, { question: "Could he identify the car?" });
    assert.equal(fake.calls.plan, 1);
    assert.equal(a.contextSize, 400);
    assert.match(fake.last.questions, /I saw their faces/);
    assert.match(fake.last.questions, new RegExp(`400 of the record's ${total} passages`));
    assert.match(fake.last.plan, /long interview\.txt/);
    assert.doesNotMatch(fake.last.plan, /described the traffic/, "the plan call sees names, not contents");

    // The plan is part of the case's recorded spend.
    assert.equal((await api.get(`/api/cases/${c.id}/ledger`)).total.calls, fake.calls.plan + fake.calls.questions);

    fake.failNext("plan");
    const b = await api.post(`/api/cases/${c.id}/ask`, { question: "Could he identify the shops?" });
    assert.equal(b.sentences.length, 1);
  } finally {
    await srv.stop();
    await fake.stop();
  }
});
