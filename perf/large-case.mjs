// Large-case test: builds a fictional case with hundreds of documents and a
// long body-worn camera transcript, runs it through the real server on a
// throwaway data folder (never data/ or port 8787) and times every step.
//
// Offline only: the server runs with NYAYA_OFFLINE=1 and no API key, so it
// costs nothing. Use it to find where Nyaya slows down on big cases.
//
//   node perf/large-case.mjs                 # 300 documents, 3.5 h transcript
//   node perf/large-case.mjs --docs 50       # smaller run
//   node perf/large-case.mjs --hours 6       # longer transcript
//   node perf/large-case.mjs --keep          # keep the data folder afterwards
//
// Writes perf/results/<timestamp>-large-case.json.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { ROOT, client, startServer } from "../tests/helpers/server.js";

const arg = (name, dflt) => {
  const i = process.argv.indexOf(`--${name}`);
  return i < 0 ? dflt : process.argv[i + 1];
};
const DOCS = Number(arg("docs", 300));
const HOURS = Number(arg("hours", 3.5));
const KEEP = process.argv.includes("--keep");

// ---- A seeded generator, so every run builds the same case ---------------------
let seed = 20261218;
const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const pick = (a) => a[Math.floor(rnd() * a.length)];
const int = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1));
const pad = (n) => String(n).padStart(2, "0");
const hhmm = (m) => `${pad(Math.floor(m / 60) % 24)}:${pad(m % 60)}`;
const hms = (s) => `${pad(Math.floor(s / 3600))}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}`;

const FIRST = ["Dana", "Marcus", "Priya", "Luis", "Grace", "Omar", "Hannah", "Tomas", "Keisha", "Ivan", "Rosa", "Ethan", "Mei", "Andre", "Nora", "Felix", "Leah", "Samir", "Joy", "Victor"];
const LAST = ["Alvarez", "Brennan", "Castillo", "Dunmore", "Ekwueme", "Farrow", "Gallo", "Huang", "Iverson", "Jansen", "Kaur", "Lindgren", "Moreau", "Nakamura", "Oduya", "Petrov", "Quinlan", "Rasmussen", "Sato", "Tremblay"];
const STREETS = ["Harbor Street", "Elm Avenue", "Quarry Lane", "5th Street", "Mission Road", "Cedar Court", "Bayview Drive"];
const COLORS = ["black", "dark blue", "grey", "red", "green", "white"];
const CLOTHES = ["hoodie", "jacket", "flannel shirt", "t-shirt", "windbreaker"];
const VEHICLES = ["silver sedan", "dark SUV", "white pickup", "blue hatchback"];
const OFFICERS = Array.from({ length: 24 }, (_, i) => `Officer ${pick(FIRST)[0]}. ${pick(LAST)} #${4100 + i}`);
const SUSPECT = "Calvin Rook";
const VICTIM = "Teresa Vann";

// The facts every account is about, with the points witnesses disagree on.
const START = 21 * 60 + 40; // 21:40
function account(n) {
  const t = START + int(-6, 9);
  const name = `${pick(FIRST)} ${pick(LAST)}`;
  const street = pick(STREETS);
  const lines = [
    `I am ${name}. I live near ${int(100, 999)} ${street}.`,
    `At about ${hhmm(t)} I heard shouting outside and looked out the window.`,
    `I saw a man in a ${pick(COLORS)} ${pick(CLOTHES)} standing over ${VICTIM} near a ${pick(VEHICLES)}.`,
    rnd() < 0.5 ? `The man hit her first. She did not do anything to him before that.` : `She pushed him first and then he hit her.`,
    rnd() < 0.35 ? `I saw something shiny in his hand, maybe a knife.` : `I did not see anything in his hands.`,
    `He ran toward ${pick(STREETS)} at about ${hhmm(t + int(1, 6))}.`,
    rnd() < 0.3 ? `I am fairly sure the man was ${SUSPECT}; I have seen him around the building.` : `I could not see his face clearly.`,
    `Police arrived at about ${hhmm(t + int(8, 20))}.`,
  ];
  for (let i = 0; i < int(4, 18); i++) lines.push(filler());
  return { name: `${String(n).padStart(3, "0")}-witness-${name.split(" ")[1].toLowerCase()}.txt`, kind: "witness_statement", custodian: "Riverbend PD", text: `WITNESS STATEMENT (FICTIONAL)\n\n${lines.join("\n\n")}\n\nSigned: ${name}\n` };
}
function filler() {
  return pick([
    `It was dark and the street light on the corner was out.`,
    `I had been watching television with the volume low.`,
    `There were a few people on the sidewalk but I did not know them.`,
    `A dog was barking somewhere down the block for most of the evening.`,
    `I called my sister afterward to tell her what I saw.`,
    `I have lived here for ${int(2, 30)} years and nothing like this has happened before.`,
    `My neighbor ${pick(FIRST)} came out a few minutes later and asked what happened.`,
    `I gave a description to the first officer who knocked on my door.`,
  ]);
}
function report(n) {
  const off = pick(OFFICERS);
  const t = START + int(5, 25);
  const paras = [
    `INCIDENT REPORT - ${off} (FICTIONAL). Report RB-26-${int(10000, 99999)}.`,
    `On 12/03/2026 at ${hhmm(t).replace(":", "")} hours I responded to a disturbance call near ${pick(STREETS)}.`,
    `On arrival I contacted ${VICTIM}, who had a cut above her left eye and said a man she knew as "Cal" struck her.`,
    `${VICTIM} stated the suspect fled in a ${pick(VEHICLES)}.`,
    rnd() < 0.5 ? `${SUSPECT} was detained at ${hhmm(t + int(20, 70)).replace(":", "")} hours on ${pick(STREETS)}.` : `I canvassed the area and located no suspect.`,
    rnd() < 0.4 ? `${SUSPECT} stated he was at his brother's apartment all evening.` : `${SUSPECT} declined to make a statement.`,
    `Photographs of the injury were taken and booked under item ${int(1, 40)}.`,
  ];
  for (let i = 0; i < int(2, 10); i++) paras.push(`Supplemental note: ${filler()}`);
  return { name: `${String(n).padStart(3, "0")}-report-${off.split(" ")[2].toLowerCase()}.txt`, kind: "police_report", custodian: "Riverbend PD", text: paras.join("\n\n") + "\n" };
}
function cad(n) {
  const lines = ["RIVERBEND EMERGENCY COMMUNICATIONS - CAD EVENT CHRONOLOGY (FICTIONAL)", "", `Event RB-26-${int(10000, 99999)}.`, ""];
  let t = START + int(-3, 3);
  for (let i = 0; i < int(10, 40); i++) {
    lines.push(`${hhmm(t)} - ${pick(["Unit 3B" + int(10, 40) + " dispatched", "Caller reports male fled on foot", "Unit on scene", "Medical requested", "Second caller reports a woman bleeding", "Area check negative", "One detained"])}.`, "");
    t += int(0, 6);
  }
  return { name: `${String(n).padStart(3, "0")}-cad-log.txt`, kind: "dispatch_record", custodian: "Riverbend ECC", text: lines.join("\n") };
}
function transcript(hours) {
  const off = OFFICERS[0];
  const speakers = ["OFFICER", "VANN", "ROOK", "DISPATCH", "MEDIC", "WITNESS"];
  const said = [
    "Can you tell me what happened tonight?", "He hit me, he just hit me.", "I wasn't even here, I was at my brother's.", "Copy, units en route.",
    "Ma'am, I need you to hold still while I look at that cut.", "Which way did he go?", "Toward the gas station, I think.", "Do you have anything on you I should know about?",
    "No, nothing, you can check.", "Step over here for me.", "I already told the other officer everything.", "What time did this start?",
    "Maybe nine thirty, nine forty.", "Is there anyone else in the apartment?", "Show me your hands.", "I'm going to read you your rights.",
  ];
  const lines = [`BODY-WORN CAMERA TRANSCRIPT - ${off} (FICTIONAL). File BWC-RB-${int(1000, 9999)}. Recording start 21:52:10 (device clock).`, ""];
  for (let s = 5; s < hours * 3600; s += int(4, 22)) lines.push(`[${hms(s)}] ${pick(speakers)}: ${pick(said)}`);
  return { name: "000-bwc-transcript-long.txt", kind: "transcript", custodian: "Riverbend PD", text: lines.join("\n") + "\n" };
}

function buildCase() {
  const docs = [transcript(HOURS)];
  for (let n = 1; docs.length < DOCS; n++) {
    const r = rnd();
    const d = r < 0.55 ? account(n) : r < 0.85 ? report(n) : cad(n);
    d.text += `\nDocument ${n} of the large-case test.\n`; // never two identical files
    docs.push(d);
  }
  return docs;
}

// ---- Measuring ------------------------------------------------------------------
const pct = (a, p) => {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  return Math.round(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]);
};
const stats = (a) => ({ n: a.length, total: Math.round(a.reduce((x, y) => x + y, 0)), p50: pct(a, 50), p95: pct(a, 95), max: pct(a, 100) });
async function timed(fn) {
  const t = performance.now();
  const out = await fn();
  return [out, performance.now() - t];
}
// The server's memory, found by its port (Windows: netstat + tasklist; elsewhere ps).
function serverMemoryMB(port) {
  try {
    if (process.platform === "win32") {
      const ns = execFileSync("netstat", ["-ano", "-p", "TCP"], { encoding: "utf8" });
      const line = ns.split(/\r?\n/).find((l) => l.includes(`:${port} `) && /LISTENING/.test(l));
      const pid = line?.trim().split(/\s+/).pop();
      const tl = execFileSync("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { encoding: "utf8" });
      return Math.round(Number(tl.split('","')[4].replace(/[^\d]/g, "")) / 1024);
    }
    const pid = execFileSync("lsof", ["-ti", `tcp:${port}`, "-sTCP:LISTEN"], { encoding: "utf8" }).trim();
    return Math.round(Number(execFileSync("ps", ["-o", "rss=", "-p", pid], { encoding: "utf8" })) / 1024);
  } catch {
    return null;
  }
}
const dirMB = (d) => Math.round((fs.readdirSync(d, { recursive: true }).map((f) => path.join(d, f)).filter((f) => fs.statSync(f).isFile()).reduce((a, f) => a + fs.statSync(f).size, 0) / 1048576) * 10) / 10;

// ---- Run --------------------------------------------------------------------------
const docs = buildCase();
const words = docs.reduce((a, d) => a + d.text.split(/\s+/).length, 0);
console.log(`Large-case test: ${docs.length} documents, ${words.toLocaleString()} words (transcript ${HOURS} h, ${docs[0].text.split("\n").length.toLocaleString()} lines). Offline.`);

// The server keeps its default request limit, so the run also shows that a
// big case can be loaded and analysed the way the web app does it.
const srv = await startServer({ offline: true, env: { ANTHROPIC_API_KEY: "", NYAYA_RATE_LIMIT: "" } });
const api = client(srv.url);
const result = { at: new Date().toISOString(), docs: docs.length, words, transcriptHours: HOURS, node: process.version, platform: process.platform, steps: {}, errors: [], memoryMB: {} };
const mem = (k) => (result.memoryMB[k] = serverMemoryMB(srv.port));
const step = (k, v) => {
  result.steps[k] = v;
  console.log(`  ${k.padEnd(22)} ${typeof v === "number" ? `${Math.round(v)} ms` : JSON.stringify(v)}`);
};
try {
  mem("start");
  const c = await api.post("/api/cases", { mode: "prosecution", title: "People v. Calvin Rook (fictional, large case)", caseNumber: "PERF-0001", jurisdiction: "Fictional County" });

  // Upload in batches of 50, as the web app's file picker sends them.
  const up = [];
  for (let i = 0; i < docs.length; i += 50) {
    const batch = docs.slice(i, i + 50);
    const fields = { origin: "Large-case test" };
    const [made, ms] = await timed(() => api.upload(c.id, batch.map((d) => ({ name: d.name, text: d.text })), fields));
    for (const s of made) if (s.status !== "processed") result.errors.push(`upload ${s.name}: ${s.status} ${s.error ?? ""}`);
    up.push(ms / batch.length);
    console.log(`    uploaded ${Math.min(i + 50, docs.length)}`);
  }
  step("upload (per doc)", stats(up));
  mem("after upload");

  // "Extract from all new": ten documents per request until none is left.
  const an = [];
  for (let calls = 0; calls < 1000; calls++) {
    const [r, ms] = await timed(() => api.call("POST", `/api/cases/${c.id}/analyze-all`));
    if (!r.ok) { result.errors.push(`analyze-all: ${r.data?.error ?? r.status}`); break; }
    for (const f of r.data.failed) result.errors.push(`analyze ${f.name}: ${f.error}`);
    if (r.data.analyzed) an.push(ms / r.data.analyzed);
    if (!r.data.remaining || !r.data.analyzed) break;
    if (an.length % 10 === 0) console.log(`    analyzed ${docs.length - r.data.remaining}`);
  }
  step("analyze (per doc)", stats(an));
  step("analyze requests", `${an.length} requests`);
  mem("after analyze");

  const [scan, scanMs] = await timed(() => api.call("POST", `/api/cases/${c.id}/contradictions/scan`));
  if (!scan.ok) result.errors.push(`scan: ${scan.data?.error ?? scan.status}`);
  step("contradiction scan", scanMs);
  mem("after scan");

  const [full, caseMs] = await timed(() => api.call("GET", `/api/cases/${c.id}`));
  step("open case (GET)", caseMs);
  const body = JSON.stringify(full.data);
  result.caseData = {
    responseMB: Math.round((body.length / 1048576) * 10) / 10,
    passages: full.data.passages?.length,
    events: full.data.events?.length,
    contradictions: full.data.contradictions?.length,
    assertions: full.data.assertions?.length,
  };
  step("case contents", result.caseData);

  const [, ledgerMs] = await timed(() => api.call("GET", `/api/cases/${c.id}/ledger`));
  step("ledger (GET)", ledgerMs);
  const [, threadsMs] = await timed(() => api.call("GET", `/api/cases/${c.id}/threads`));
  step("board threads (GET)", threadsMs);

  const queries = ["shiny knife", "Calvin Rook", "brother's apartment", "cut above her left eye", "gas station", "fled in a silver sedan", "street light", "read you your rights", "dispatched", "nine forty"];
  const sr = [];
  for (const q of queries) sr.push((await timed(() => api.get(`/api/cases/${c.id}/passages/search?q=${encodeURIComponent(q)}`)))[1]);
  step("search", stats(sr));

  const questions = ["Who hit Teresa Vann first?", "Did anyone see a knife?", "What time did police arrive?", "Where was Calvin Rook that evening?", "What was the man wearing?"];
  const ask = [];
  for (const q of questions) {
    const [r, ms] = await timed(() => api.call("POST", `/api/cases/${c.id}/ask`, { question: q }));
    if (!r.ok) result.errors.push(`ask "${q}": ${r.data?.error ?? r.status}`);
    ask.push(ms);
  }
  step("ask (offline)", stats(ask));

  const [rep, repMs] = await timed(() => api.call("GET", `/api/cases/${c.id}/export/report`));
  if (!rep.ok) result.errors.push(`report: ${rep.status}`);
  step("case report export", repMs);
  mem("end");

  result.dataMB = dirMB(srv.dir);
  step("memory MB", result.memoryMB);
  step("data folder", `${result.dataMB} MB`);
} catch (err) {
  result.errors.push(String(err?.stack ?? err));
} finally {
  await srv.stop({ keep: KEEP });
  if (KEEP) console.log(`  data kept in ${srv.dir}`);
}

const outDir = path.join(ROOT, "perf", "results");
fs.mkdirSync(outDir, { recursive: true });
const out = path.join(outDir, `${result.at.replace(/[:.]/g, "-")}-large-case.json`);
fs.writeFileSync(out, JSON.stringify(result, null, 2));
console.log(`\n${result.errors.length} error(s)${result.errors.length ? ":\n  " + result.errors.slice(0, 10).join("\n  ") : ""}\nSaved ${path.relative(ROOT, out)}`);
process.exitCode = result.errors.length ? 1 : 0;
