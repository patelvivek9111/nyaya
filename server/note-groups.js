// Groups the claims noted from a large case so that claims about the same
// thing are compared in the same request. One request holding every claim of a
// big case misses most conflicts; many small overlapping ones do not.
// Pure arithmetic on words: free, and the same input always gives the same
// groups, so finished work is recognised on a later run.
const STOP = new Set("the a an of to in on at and or was were is are be been he she it they his her their them him that this with for from by as not no did does do had has have said says about any who what when where which before after into out up down then than".split(" "));
const stem = (w) => (w.length > 4 ? w.replace(/(ings|ing|edly|ed|es|s)$/, "").replace(/(.)\1$/, "$1") : w);
const words = (t) => (String(t).toLowerCase().match(/[a-z0-9]+/g) || []).filter((w) => !STOP.has(w)).map(stem);

export const GROUP_SIZE = 250;
const OTHER_SOURCES = 12; // each claim meets its nearest claims from other documents...
const SAME_SOURCE = 5; //    ...and from its own (an account can change within one interview)

// notes: [{ topic, claim, sourceId, passage_id }]. isNew: only pairs with a new
// claim matter (an incremental scan). Returns arrays of indexes into notes.
export function groupNotes(notes, { size = GROUP_SIZE, isNew = null } = {}) {
  const N = notes.length;
  if (N < 2) return [];
  if (N <= size) return !isNew || notes.some(isNew) ? [notes.map((_, i) => i)] : [];
  const toks = notes.map((n) => [...words(n.topic), ...words(n.topic), ...words(n.claim)]);
  const df = new Map();
  for (const t of toks) for (const w of new Set(t)) df.set(w, (df.get(w) ?? 0) + 1);
  const byWord = new Map();
  const vecs = toks.map((t, i) => {
    const m = new Map();
    for (const w of t) m.set(w, (m.get(w) ?? 0) + 1);
    let len = 0;
    for (const [w, c] of m) { const v = (1 + Math.log(c)) * Math.log(1 + N / df.get(w)); m.set(w, v); len += v * v; }
    len = Math.sqrt(len) || 1;
    for (const [w, v] of m) { m.set(w, v / len); if (!byWord.has(w)) byWord.set(w, []); byWord.get(w).push([i, v / len]); }
    return m;
  });
  const links = notes.map(() => new Set());
  for (let i = 0; i < N; i++) {
    if (isNew && !isNew(notes[i])) continue;
    const sim = new Map();
    for (const [w, v] of vecs[i]) for (const [j, u] of byWord.get(w)) sim.set(j, (sim.get(j) ?? 0) + v * u);
    const near = [...sim].filter(([j]) => notes[j].passage_id !== notes[i].passage_id).sort((a, b) => b[1] - a[1] || a[0] - b[0]).map(([j]) => j);
    for (const j of [
      ...near.filter((k) => notes[k].sourceId !== notes[i].sourceId).slice(0, OTHER_SOURCES),
      ...near.filter((k) => notes[k].sourceId === notes[i].sourceId).slice(0, SAME_SOURCE),
    ]) { links[i].add(j); links[j].add(i); }
  }
  // Fill groups until every link has both ends together in some group.
  const busiest = (skip) => { let best = -1; for (let i = 0; i < N; i++) if (!skip?.has(i) && links[i].size > (best < 0 ? 0 : links[best].size)) best = i; return best; };
  const groups = [];
  for (let seed = busiest(); seed >= 0; seed = busiest()) {
    const group = new Set();
    const gain = new Map();
    let next = seed;
    while (next >= 0 && group.size < size) {
      group.add(next);
      for (const j of links[next]) gain.set(j, (gain.get(j) ?? 0) + 1);
      let top = 0;
      next = -1;
      for (const [j, v] of gain) { if (group.has(j)) continue; const q = v / Math.sqrt(3 + links[j].size); if (q > top) { top = q; next = j; } }
      if (next < 0) next = busiest(group);
    }
    for (const i of group) for (const j of group) links[i].delete(j);
    groups.push([...group].sort((a, b) => a - b));
  }
  return groups;
}

// "Sgt. Maris Goldsborough (IA interview)" and "Officer Goldsborough" are the
// same speaker; "Female witness" and "SFPD CAD" name nobody in particular.
const NOBODY = new Set("witness victim suspect driver occupant clerk caller officer officers sergeant sgt ofc investigator inv questioner attorney atty interviewer author writer unknown unnamed redacted resident foreman neighbor neighbour subject party person employee report reports log form notes memo file record records history chronology letter complaint summary statement narrative transcript video footage cad dpa sfpd iad csi dispatch dispatcher president chief commander jr sr ii iii md worker man woman male female camera register examiner order orders timeline outline dgo local check contact inventory".split(" "));
export function speaker(who) {
  const name = String(who ?? "").replace(/\bO['’]\s?(?=[A-Z])/g, "O").split(/[(,;:/&]|\s(?:via|per|to|for|by|and|in|at|of|from|as)\s/i)[0];
  const last = (name.toLowerCase().match(/[\p{L}-]+/gu) || []).filter((w) => !["jr", "sr", "ii", "iii"].includes(w)).at(-1);
  return last && last.length > 1 && !NOBODY.has(last) ? last : null;
}

// The same person's claims together, across every interview and report, so a
// changed account is compared with itself. Small sets share a request.
// Returns [[{ name, notes: [indexes] }]].
export function groupByPerson(notes, { size = GROUP_SIZE, isNew = null } = {}) {
  const people = new Map();
  notes.forEach((n, i) => {
    const k = speaker(n.who);
    if (k) (people.get(k) ?? people.set(k, []).get(k)).push(i);
  });
  const sets = [];
  for (const [name, idx] of people) {
    if (idx.length < 2 || (isNew && !idx.some((i) => isNew(notes[i])))) continue;
    if (idx.length <= size) sets.push({ name, notes: idx });
    else for (const g of groupNotes(idx.map((i) => notes[i]), { size, isNew })) sets.push({ name, notes: g.map((k) => idx[k]) });
  }
  const requests = [];
  for (const s of sets.sort((a, b) => b.notes.length - a.notes.length || (a.name < b.name ? -1 : 1))) {
    const room = requests.find((r) => r.n + s.notes.length <= size);
    if (room) { room.sets.push(s); room.n += s.notes.length; } else requests.push({ n: s.notes.length, sets: [s] });
  }
  return requests.map((r) => r.sets);
}
