import test from "node:test";
import assert from "node:assert/strict";
import { groupByPerson, groupNotes, speaker } from "../../server/note-groups.js";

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

test("a person is recognised by surname, whatever the title; unnamed people are not joined", () => {
  for (const w of ["Officer Edric Talusan", "Ofc. Talusan", "Talusan (IA interview)", "Officer Talusan via Sgt. Franco"]) assert.equal(speaker(w), "talusan", w);
  assert.equal(speaker("Sgt. Timothy O'Connor"), "oconnor");
  for (const w of ["Female witness", "Victim via Ofc. Cremen", "SFPD CAD (caller info)", "", null]) assert.equal(speaker(w), null, String(w));
});

test("one person's claims from every document are compared together, and people are never mixed", () => {
  const say = (who, n, sourceId) => Array.from({ length: n }, (_, i) => ({ who, topic: `topic ${i % 9}`, claim: `claim ${i}`, sourceId, passage_id: `${sourceId}-${who}-${i}` }));
  const list = [...say("Officer Ann Reyes", 40, "S1"), ...say("Witness", 20, "S1"), ...say("Reyes", 30, "S2"), ...say("Sgt. Cole", 300, "S2"), ...say("Dr. Park", 1, "S3")];
  const requests = groupByPerson(list);
  assert.ok(requests.every((r) => r.reduce((n, s) => n + s.notes.length, 0) <= 250));
  const sets = requests.flat();
  for (const s of sets) assert.ok(s.notes.every((i) => speaker(list[i].who) === s.name));
  assert.equal(sets.find((s) => s.name === "reyes").notes.length, 70);
  assert.equal(new Set(sets.filter((s) => s.name === "cole").flatMap((s) => s.notes)).size, 300, "a long account is split, with nothing left out");
  assert.ok(!sets.some((s) => s.name === "park"), "one claim has nothing to be compared with");
  assert.deepEqual(groupByPerson(list, { isNew: (n) => n.sourceId === "S3" }), []);
});
