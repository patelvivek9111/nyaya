import test from "node:test";
import assert from "node:assert/strict";
import { groupNotes } from "../../server/note-groups.js";

const things = ["red jacket", "blue van", "front door", "silver gun", "radio call", "green gate", "street lamp", "black dog", "school bus", "broken window"];
const notes = Array.from({ length: 1000 }, (_, i) => ({ topic: `${things[i % 10]} case${Math.floor(i / 10) % 50}`, claim: `account ${i} of it`, sourceId: `S${Math.floor(i / 100)}`, passage_id: `p${i}` }));

test("claims about the same thing meet in some group, however far apart they were", () => {
  const groups = groupNotes(notes);
  assert.ok(groups.length > 1 && groups.length < 20, `${groups.length} groups`);
  assert.ok(groups.every((g) => g.length <= 250 && new Set(g).size === g.length));
  let met = 0;
  for (let i = 0; i < 500; i++) if (groups.some((g) => g.includes(i) && g.includes(i + 500))) met++;
  assert.equal(met, 500, "note i and note i+500 share a topic");
});

test("the same notes always give the same groups", () => assert.deepEqual(groupNotes(notes), groupNotes(notes)));

test("a small set is one group; an incremental scan groups only what touches the new source", () => {
  assert.equal(groupNotes(notes.slice(0, 100)).length, 1);
  assert.deepEqual(groupNotes(notes.slice(0, 1)), []);
  assert.deepEqual(groupNotes(notes.slice(0, 100), { isNew: () => false }), []);
  const isNew = (n) => n.sourceId === "S9";
  const inc = groupNotes(notes, { isNew });
  assert.ok(inc.length >= 1 && inc.length < groupNotes(notes).length);
  assert.ok(inc.every((g) => g.some((i) => isNew(notes[i]))));
  for (let i = 900; i < 1000; i++) assert.ok(inc.some((g) => g.includes(i) && g.includes(i - 500)));
});
