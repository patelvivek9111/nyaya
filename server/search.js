// BM25 retrieval over a case's passages. Small and dependency-free.
const STOP = new Set(
  "a an and are as at be but by for from had has have he her his i in is it its of on or she that the their them they this to was were what when where which who will with you your did does do not no yes".split(" "),
);

// Light suffix stripping so "arrive", "arrived" and "arriving" match, and
// nouns meet their verbs: observation/observed, identification/identified,
// location/located, information/informed.
const VOWEL = /[aeiou]/;
function cut(t, suffix, min = 3) {
  const rest = t.slice(0, -suffix.length);
  return t.endsWith(suffix) && rest.length >= min ? rest : null;
}
function stem(t) {
  if (/^\d/.test(t) || t.length <= 3) return t;
  let r;
  if ((r = cut(t, "ification"))) t = r;
  else if ((r = cut(t, "ation"))) t = VOWEL.test(r.at(-1)) ? t.slice(0, -3) : r; // creation -> creat (meets created)
  else if ((r = cut(t, "ating")) && !VOWEL.test(r.at(-1))) t = r;
  else if ((r = cut(t, "ated")) && !VOWEL.test(r.at(-1))) t = r;
  else if (t.endsWith("ing") && t.length > 5) t = t.slice(0, -3);
  else if (t.endsWith("ied") && t.length > 4) t = t.slice(0, -3) + "y";
  else if (t.endsWith("ed") && t.length > 4) t = t.slice(0, -2);
  else if (t.endsWith("s") && !t.endsWith("ss") && t.length > 3) t = t.slice(0, -1);
  if ((r = cut(t, "ify"))) t = r;
  else if ((r = cut(t, "ate")) && !VOWEL.test(r.at(-1))) t = r;
  if (t.endsWith("e") && t.length > 4) t = t.slice(0, -1);
  return t;
}

export function tokenize(text) {
  return (text.toLowerCase().match(/[a-z0-9:]+/g) || []).filter((t) => !STOP.has(t) && t.length > 1).map(stem);
}

export function search(passages, query, k = 12) {
  const q = [...new Set(tokenize(query))];
  if (!q.length || !passages.length) return [];
  const docs = passages.map((p) => tokenize(`${p.speaker ?? ""} ${p.text}`));
  const N = docs.length;
  const avg = docs.reduce((s, d) => s + d.length, 0) / N || 1;
  const df = Object.fromEntries(q.map((t) => [t, docs.filter((d) => d.includes(t)).length]));
  const k1 = 1.4;
  const b = 0.75;
  const scored = docs.map((d, i) => {
    let score = 0;
    for (const t of q) {
      const f = d.filter((x) => x === t).length;
      if (!f) continue;
      const idf = Math.log(1 + (N - df[t] + 0.5) / (df[t] + 0.5));
      score += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * d.length) / avg)));
    }
    return { passage: passages[i], score };
  });
  return scored.filter((s) => s.score > 0).sort((a, b2) => b2.score - a.score).slice(0, k);
}

// Chooses which passages of a large record Claude reads for one task. Unlike
// search(), it takes several wordings of the same need (a question seldom uses
// the documents' own words) and gives each an equal share of the room:
//  - a passage from a document whose name matches ("Goldsborough" in "DPA
//    interview of Sergeant Goldsborough") counts as mentioning that word;
//  - a passage next to a strong match gets part of its score, since transcripts
//    split a question from its answer;
//  - documents named in focus are also searched on their own;
//  - every document keeps a few of its best passages, so none is invisible.
// Returned in the record's own order.
const NAME_WEIGHT = 0.5;
const NEIGHBOUR_WEIGHT = 0.4;
const PER_SOURCE = 3;
export function selectPassages({ passages, sources = [], queries, focus = [], limit = 400 }) {
  if (passages.length <= limit) return passages;
  const qs = [...new Set(queries.map((q) => String(q ?? "").trim()).filter(Boolean))].map((q) => [...new Set(tokenize(q))]).filter((q) => q.length);
  if (!qs.length) return [];
  const docs = passages.map((p) => {
    const tf = new Map();
    const tokens = tokenize(`${p.speaker ?? ""} ${p.text}`);
    for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1);
    return { tf, len: tokens.length };
  });
  const N = docs.length;
  const avg = docs.reduce((n, d) => n + d.len, 0) / N || 1;
  const df = new Map();
  for (const d of docs) for (const t of d.tf.keys()) df.set(t, (df.get(t) ?? 0) + 1);
  const names = new Map(sources.map((s) => [s.id, new Set(tokenize(s.name ?? ""))]));
  const nameDf = (t) => { let n = 0; for (const set of names.values()) if (set.has(t)) n++; return n; };
  const focused = new Set(focus);

  const lists = [];
  const best = new Array(N).fill(0);
  for (const q of qs) {
    const terms = q.map((t) => ({ t, idf: Math.log(1 + (N - (df.get(t) ?? 0) + 0.5) / ((df.get(t) ?? 0) + 0.5)), name: nameDf(t) }));
    const own = docs.map((d, i) => {
      let score = 0;
      for (const { t, idf, name } of terms) {
        const f = d.tf.get(t) ?? 0;
        if (f) score += idf * ((f * 2.4) / (f + 1.4 * (0.25 + (0.75 * d.len) / avg)));
        if (name && names.get(passages[i].sourceId)?.has(t)) score += NAME_WEIGHT * Math.log(1 + names.size / name);
      }
      return score;
    });
    const near = (i, j) => (passages[j]?.sourceId === passages[i].sourceId ? own[j] : 0);
    const score = own.map((v, i) => v + NEIGHBOUR_WEIGHT * Math.max(near(i, i - 1), near(i, i + 1)));
    const top = Math.max(...score) || 1;
    score.forEach((v, i) => { best[i] = Math.max(best[i], v / top); });
    const order = score.map((v, i) => i).filter((i) => score[i] > 0).sort((a, b) => score[b] - score[a] || a - b);
    lists.push(order);
    if (focused.size) lists.push(order.filter((i) => focused.has(passages[i].sourceId)));
  }

  const keep = new Set();
  const taken = new Set(); // hits already used, as opposed to kept as a neighbour
  const perSource = new Map();
  for (const i of best.map((_, i) => i).filter((i) => best[i] > 0).sort((a, b) => best[b] - best[a] || a - b)) {
    const n = perSource.get(passages[i].sourceId) ?? 0;
    if (n >= PER_SOURCE || keep.size >= limit / 2) continue;
    perSource.set(passages[i].sourceId, n + 1);
    keep.add(i);
  }
  // Strong hits bring the passages on either side: a transcript is cut up by
  // length, so the reply to a matching question is often the next passage.
  const add = (i) => {
    keep.add(i);
    for (const j of [i + 1, i - 1]) if (keep.size < limit && passages[j]?.sourceId === passages[i].sourceId) keep.add(j);
  };
  const at = lists.map(() => 0);
  for (let moved = true; keep.size < limit && moved;) {
    moved = false;
    for (let l = 0; l < lists.length && keep.size < limit; l++) {
      while (at[l] < lists[l].length && taken.has(lists[l][at[l]])) at[l]++;
      if (at[l] < lists[l].length) { const i = lists[l][at[l]++]; taken.add(i); add(i); moved = true; }
    }
  }
  return passages.filter((_, i) => keep.has(i));
}
