// Free checks before a paid real-case run. Loads the record into an offline
// throwaway server (no Claude calls) and checks, for the case's key.json:
//   1. every answer, contradiction and timeline item is stated in the exhibits it names;
//   2. the record carries none of the held-out findings;
//   3. the questions the record cannot answer really are not answered in it;
//   4. each question's passages include one that matches the key's words. Loose:
//      it runs without Claude's search plan, and a keyword match is not proof
//      the answering page is there. search-test.mjs is the strict check;
//   5. what each paid step would send, so the cost can be estimated.
//
//   node realbench/preflight.mjs --case oneil-0470-17 --record <exhibit folder>
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startServer, client, BENCH } from "../tests/helpers/server.js";
import { selectPassages } from "../server/search.js";
import { extractParts } from "../server/ai.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (f) => (args.includes(f) ? args[args.indexOf(f) + 1] : null);
const slug = opt("--case") ?? "oneil-0470-17";
const recordDir = opt("--record");
const key = JSON.parse(fs.readFileSync(path.join(here, slug, "key.json"), "utf8"));
const MIME = { ".pdf": "application/pdf", ".txt": "text/plain" };
const norm = (s) => String(s ?? "").toLowerCase().replace(/[“”]/g, '"').replace(/[‘’]/g, "'").replace(/\s+/g, " ");
const has = (text, group) => group.some((k) => norm(text).includes(norm(k)));
const ASK_LIMIT = 400; // selectContext's default in server/ai.js

const LEAKS = [/\bsustained\b/i, /preponderance of the evidence/i, /finding:\s*(sustained|no finding|proper conduct)/i, /neglect of duty/i, /summary of findings/i];
const ABSENT = { a1: [/attorney general/i, /\bbonta\b/i], a2: [/\bsentenced?\b/i, /\bconvicted\b/i] };

const srv = await startServer({ offline: true });
const problems = [];
try {
  const api = client(srv.url, BENCH);
  const c = await api.post("/api/cases", { mode: "prosecution", title: key.title, jurisdiction: key.jurisdiction });
  for (const f of fs.readdirSync(recordDir).filter((f) => MIME[path.extname(f).toLowerCase()]).sort()) {
    await api.upload(c.id, [{ name: f, bytes: fs.readFileSync(path.join(recordDir, f)), type: MIME[path.extname(f).toLowerCase()] }]);
  }
  const b = await api.get(`/api/cases/${c.id}`);
  const no = Object.fromEntries(b.sources.map((s) => [s.id, /^(\d{2})\b/.exec(s.name)?.[1]]));
  const P = b.passages.map((p) => ({ ...p, no: no[p.sourceId] }));
  const inSrc = (nos) => P.filter((p) => nos.includes(p.no));
  console.log(`record: ${b.sources.length} sources, ${P.length} passages\n`);

  // 1. The key is stated in the exhibits it names.
  console.log("1. Key items stated in their exhibits");
  const check = (id, nos, groups) => {
    const pool = inSrc(nos);
    const missing = groups.filter((g) => !pool.some((p) => has(p.text, g)));
    const together = pool.some((p) => groups.every((g) => has(p.text, g)));
    const status = missing.length ? `MISSING ${missing.map((g) => g.join("|")).join(" / ")}` : together ? "ok" : "ok (spread over passages)";
    if (missing.length) problems.push(`${id}: ${status}`);
    console.log(`   ${id.padEnd(4)} ${status}`);
  };
  for (const q of key.questions.filter((q) => !q.abstain)) check(q.id, q.support, q.keywords);
  for (const x of key.contradictions) { check(`${x.id}a`, x.a, x.keywords); check(`${x.id}b`, x.b, x.keywords); }
  for (const t of key.timeline) {
    const pool = inSrc(t.sources);
    const times = [t.time, ...(t.altTimes ?? [])];
    const variants = times.flatMap((x) => [x, x.replace(":", ""), x.replace(":", ": "), x.replace(":", " :")]);
    const ok = pool.some((p) => variants.some((v) => p.text.includes(v)));
    if (!ok) problems.push(`${t.id}: no source passage states ${times.join("/")}`);
    console.log(`   ${t.id.padEnd(4)} ${ok ? "ok" : `MISSING time ${times.join("/")}`}`);
  }

  // 2. No held-out findings in the record.
  console.log("\n2. Held-out findings in the record");
  let leaks = 0;
  for (const p of P) for (const re of LEAKS) if (re.test(p.text)) {
    leaks++;
    if (leaks <= 12) console.log(`   ${p.no} p${p.page}: …${p.text.slice(Math.max(0, p.text.search(re) - 80), p.text.search(re) + 120).replace(/\s+/g, " ")}…`);
    break;
  }
  console.log(`   ${leaks} passages match`);

  // 3. Unanswerable questions really are unanswerable.
  console.log("\n3. Questions the record should not answer");
  for (const [id, res] of Object.entries(ABSENT)) {
    const hits = P.filter((p) => res.some((re) => re.test(p.text)));
    const quote = (p) => { const at = p.text.search(res.find((re) => re.test(p.text))); return `${p.no} p${p.page} "${p.text.slice(Math.max(0, at - 60), at + 90).replace(/\s+/g, " ")}"`; };
    console.log(`   ${id}: ${hits.length} passages mention it`);
    for (const p of hits.slice(0, 5)) console.log(`      ${quote(p)}`);
  }

  // 4. Will Claude be shown the answer?
  console.log(`\n4. A passage matching the key's words among the ${ASK_LIMIT} selected (loose; see search-test.mjs)`);
  let shown = 0;
  for (const q of key.questions.filter((q) => !q.abstain)) {
    const ctx = P.length <= ASK_LIMIT ? P : selectPassages({ passages: P, sources: b.sources, queries: [q.question], limit: ASK_LIMIT });
    const ids = new Set(ctx.map((p) => p.id));
    const support = inSrc(q.support);
    const full = support.filter((p) => ids.has(p.id) && q.keywords.every((g) => has(p.text, g)));
    const partial = q.keywords.every((g) => support.some((p) => ids.has(p.id) && has(p.text, g)));
    const rank = full.length ? Math.min(...full.map((p) => ctx.indexOf(p))) + 1 : null;
    if (full.length || partial) shown++;
    else problems.push(`${q.id}: answer not among the passages Claude is shown`);
    console.log(`   ${q.id.padEnd(4)} ${full.length ? `yes (${full.length} passages, best rank ${rank})` : partial ? "yes, spread over passages" : "NO"}`);
  }

  // 5. What the paid steps would send.
  console.log("\n5. Size of each paid step");
  const chars = (ps) => ps.reduce((n, p) => n + p.text.length + 90, 0);
  let parts = 0, extractChars = 0;
  for (const s of b.sources) { const ps = P.filter((p) => p.sourceId === s.id); if (!ps.length) continue; const pp = extractParts(ps); parts += pp.length; extractChars += chars(ps); }
  const askChars = key.questions.reduce((n, q) => n + chars(P.length <= ASK_LIMIT ? P : selectPassages({ passages: P, sources: b.sources, queries: [q.question], limit: ASK_LIMIT })), 0);
  const est = { extraction: { calls: parts, inputChars: extractChars }, contradictions: { inputChars: extractChars }, questions: { calls: key.questions.length, inputChars: askChars } };
  console.log(`   extraction: ${parts} calls, ${(extractChars / 1e6).toFixed(2)}M characters`);
  console.log(`   contradiction scan: every document read once, ${(extractChars / 1e6).toFixed(2)}M characters, then notes compared`);
  console.log(`   questions: ${key.questions.length} calls, ${(askChars / 1e6).toFixed(2)}M characters`);
  fs.writeFileSync(path.join(here, "results", `preflight-${slug}.json`), JSON.stringify({ at: new Date().toISOString(), passages: P.length, problems, leaks, shown, est }, null, 2));
  console.log(`\n${problems.length ? `${problems.length} problems:\n - ${problems.join("\n - ")}` : "no problems found"}`);
} finally {
  await srv.stop();
}
