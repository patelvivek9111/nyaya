// Does Nyaya's passage selection find the page that answers a question?
// Uses the case's search.json: questions worded differently from the record,
// each naming its answering page. Three selections are compared: the old one
// (search() on the question alone), the new one without a plan (what happens
// if the planning call fails), and the new one with Claude's search plan.
//
//   node realbench/search-test.mjs --case oneil-0470-17 --record <exhibits> [--plan] [--part tune|heldout|known]
//
// Free unless --plan is given: then questions without a saved plan cost one
// small Claude call each. Plans are saved in realbench/results/ and reused
// until the question or the planning prompt's version changes.
import "../server/env.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startServer, client, BENCH } from "../tests/helpers/server.js";
import { search, selectPassages } from "../server/search.js";
import { aiStatus, planSearch, meter } from "../server/ai.js";
import * as pricing from "../server/pricing.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (f) => (args.includes(f) ? args[args.indexOf(f) + 1] : null);
const slug = opt("--case") ?? "oneil-0470-17";
const recordDir = opt("--record");
const PLAN_VERSION = "1";
const MIME = { ".pdf": "application/pdf", ".txt": "text/plain" };
const part = (x) => (x.known ? "known" : Number(x.id.slice(1)) % 2 ? "tune" : "heldout");
const tests = JSON.parse(fs.readFileSync(path.join(here, slug, "search.json"), "utf8")).questions
  .filter((x) => !opt("--part") || part(x) === opt("--part"));

const srv = await startServer({ offline: true });
let sources;
let passages;
try {
  const api = client(srv.url, BENCH);
  const c = await api.post("/api/cases", { mode: "prosecution", title: "search test", jurisdiction: "CA" });
  for (const f of fs.readdirSync(recordDir).filter((x) => MIME[path.extname(x).toLowerCase()]).sort()) {
    await api.upload(c.id, [{ name: f, bytes: fs.readFileSync(path.join(recordDir, f)), type: MIME[path.extname(f).toLowerCase()] }]);
  }
  ({ sources, passages } = await api.get(`/api/cases/${c.id}`));
} finally {
  await srv.stop();
}

const no = Object.fromEntries(sources.map((s) => [s.id, s.name.slice(0, 2)]));
const idOf = Object.fromEntries(sources.map((s) => [s.name.slice(0, 2), s.id]));
const clean = (s) => s.toLowerCase().replace(/\s+/g, " ");
const file = path.join(here, "results", `search-plans-${slug}.json`);
const plans = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
const keyOf = (x) => `${PLAN_VERSION}:${x.q}`;
let usd = 0;
if (args.includes("--plan")) {
  if (aiStatus().mode !== "claude") throw new Error("--plan needs Claude (ANTHROPIC_API_KEY).");
  const todo = tests.filter((x) => !plans[keyOf(x)]);
  const worker = async () => {
    for (let x = todo.shift(); x; x = todo.shift()) {
      const record = ({ model, usage }) => {
        usd += pricing.rowCost({ model, input: usage.input_tokens, output: usage.output_tokens, cacheRead: 0, cacheWrite: 0 }) ?? 0;
      };
      const plan = await meter.run({ record }, () => planSearch({ sources, question: x.q }));
      plans[keyOf(x)] = { searches: plan.searches, documents: plan.documents.map((id) => no[id]) };
      fs.writeFileSync(file, JSON.stringify(plans, null, 2));
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
}

const tally = {};
for (const x of tests) {
  const gold = new Set(passages.filter((p) => no[p.sourceId] === x.no && p.page === x.page && clean(p.text).includes(clean(x.has))).map((p) => p.id));
  if (!gold.size) {
    console.log(`${x.id}: page ${x.page} of exhibit ${x.no} does not contain "${x.has}"`);
    process.exitCode = 1;
    continue;
  }
  const picks = {
    old: search(passages, x.q, 400).map((h) => h.passage),
    new: selectPassages({ passages, sources, queries: [x.q] }),
  };
  const plan = plans[keyOf(x)];
  if (plan) picks.planned = selectPassages({ passages, sources, queries: [x.q, ...plan.searches], focus: plan.documents.map((n) => idOf[n]) });
  const row = [];
  for (const [k, ps] of Object.entries(picks)) {
    const ok = ps.some((p) => gold.has(p.id));
    tally[part(x)] ??= {};
    tally[part(x)][k] ??= [0, 0];
    tally[part(x)][k][1]++;
    if (ok) tally[part(x)][k][0]++;
    row.push(`${k}:${ok ? "found" : "MISS "}`);
  }
  console.log(x.id.padEnd(4), row.join("  "), ` ${x.no} p${x.page}  ${x.q}`);
}
for (const [k, v] of Object.entries(tally)) console.log(k.padEnd(8), Object.entries(v).map(([m, [a, n]]) => `${m} ${a}/${n}`).join("   "));
if (usd) console.log(`plans cost $${usd.toFixed(3)}`);
