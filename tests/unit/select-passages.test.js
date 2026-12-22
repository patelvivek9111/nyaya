// Which passages of a large record Claude gets to read.
import test from "node:test";
import assert from "node:assert/strict";
import { selectPassages } from "../../server/search.js";

const filler = (src, n) => Array.from({ length: n }, (_, i) => ({ id: `${src}-${i}`, sourceId: src, page: i + 1, text: `The officer was asked about car number ${i} and the street and the station that day.` }));
const sources = [{ id: "A", name: "Interview of Sergeant Marlow.pdf" }, { id: "B", name: "Interview of Officer Reyes.pdf" }, { id: "C", name: "Dispatch log.pdf" }];
const record = () => [...filler("A", 200), ...filler("B", 200), ...filler("C", 200)];
const ids = (ps) => new Set(ps.map((p) => p.id));

test("a small record is returned whole", () => {
  const ps = filler("A", 10);
  assert.equal(selectPassages({ passages: ps, sources, queries: ["anything"] }), ps);
});

test("keeps to the limit, in record order, with every document represented", () => {
  const ps = record();
  const got = selectPassages({ passages: ps, sources, queries: ["officer car station"], limit: 60 });
  assert.equal(got.length, 60);
  assert.deepEqual(got.map((p) => ps.indexOf(p)), got.map((p) => ps.indexOf(p)).sort((a, b) => a - b));
  assert.deepEqual([...new Set(got.map((p) => p.sourceId))], ["A", "B", "C"]);
});

test("another wording finds what the question's own words miss", () => {
  const ps = record();
  ps[150].text = "I saw their faces. I knew it was them.";
  const question = "Could the officer identify the people in the car at the station?";
  assert.ok(!ids(selectPassages({ passages: ps, sources, queries: [question], limit: 40 })).has("A-150"));
  assert.ok(ids(selectPassages({ passages: ps, sources, queries: [question, "saw their faces", "recognized them"], limit: 40 })).has("A-150"));
});

test("the reply next to a matching question comes with it", () => {
  const ps = record();
  ps[320].text = "Why did your camera malfunction?";
  ps[321].text = "My fault. Did not press hard enough.";
  const got = ids(selectPassages({ passages: ps, sources, queries: ["camera malfunction"], limit: 40 }));
  assert.ok(got.has("B-120") && got.has("B-121"));
  ps[199].text = "camera malfunction";
  ps[200].text = "Unrelated opening line.";
  const edge = ids(selectPassages({ passages: ps, sources, queries: ["malfunction"], limit: 5 }));
  assert.ok(!edge.has("B-0"), "a neighbour never comes from another document");
});

test("a document named after the person counts, and a focus document is searched on its own", () => {
  const ps = record();
  const byName = selectPassages({ passages: ps, sources, queries: ["Marlow"], limit: 30 });
  assert.ok(byName.length && byName.every((p) => p.sourceId === "A"));
  const share = (focus) => selectPassages({ passages: ps, sources, queries: ["officer car station"], focus, limit: 60 }).filter((p) => p.sourceId === "C").length;
  assert.ok(share(["C"]) > share([]));
});
