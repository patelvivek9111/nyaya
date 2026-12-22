// Real-case benchmark: runs a whole released case file through Nyaya on a
// throwaway server and scores it against an answer key drawn from the
// agency's own findings. Separate from bench/ (fictional cases).
//
//   node realbench/run.mjs --case oneil-0470-17 --record <exhibit folder> [--media <folder>]
//        [--data <folder> | --fresh] [--stages ask,scan,extract] [--max-usd 10]
//        [--dry-run] [--retry-failed] [--reask q1,q16] [--scan-only 05,06] [--rescan] [--offline] [--keep]
//
// Nothing is paid for twice:
// --data reuses a kept data folder (a paid run needs it, or --fresh to start
//   an empty one on purpose). Files already uploaded are not uploaded again (a
//   changed file replaces the old version); a source already analysed is not
//   analysed again; a question already answered for the same record (same
//   files, same question text, same model) is not asked again; the scan only
//   compares sources added or changed since the last scan. A changed record or
//   question is asked again, because the answer may differ.
// A call that was paid for and failed (cut off, refused, unreadable) is not
//   retried, since it would fail the same way, unless --retry-failed. Billing,
//   credential and rate-limit errors cost nothing and are retried next run.
// --reask pays to ask the named questions again, after Nyaya itself changed.
// A data folder made by a paid run is never used offline (offline analysis
//   would mark sources as done with heuristic results), and only one run at a
//   time can use a data folder.
// --dry-run lists what would be sent and what it would cost, and sends nothing.
// --stages runs only the named paid steps. --max-usd stops before the next paid
//   call once the case's whole Claude spend (earlier runs included) reaches it.
//
// The record folder holds the exhibit files (never committed; see the case's
// sources.md for where they come from). Files whose names start with the
// two-digit exhibit numbers the key uses ("05 DPA interview ...") are matched
// to the key by that number. Media files are uploaded and transcribed through
// NYAYA_TRANSCRIBE_URL if it is set.
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { startServer, client, BENCH } from "../tests/helpers/server.js";
import { search } from "../server/search.js";
import { extractParts } from "../server/ai.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (f) => (args.includes(f) ? args[args.indexOf(f) + 1] : null);
const flag = (f) => args.includes(f);
const slug = opt("--case") ?? "oneil-0470-17";
const recordDir = opt("--record");
const mediaDir = opt("--media");
if (!recordDir) throw new Error("--record <folder of exhibit files> is required");
const key = JSON.parse(fs.readFileSync(path.join(here, slug, "key.json"), "utf8"));
const MIME = { ".pdf": "application/pdf", ".txt": "text/plain", ".mp4": "video/mp4", ".mp3": "audio/mpeg" };

const norm = (s) => String(s ?? "").toLowerCase().replace(/[“”]/g, '"').replace(/[‘’]/g, "'").replace(/\s+/g, " ");
const keywordsOk = (text, groups = []) => groups.every((g) => g.some((k) => norm(text).includes(norm(k))));
const toMin = (t) => { const m = /^(\d{1,2}):(\d{2})/.exec(t ?? ""); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };
const near = (a, b, d = 2) => a != null && b != null && Math.abs(a - b) <= d;
const pct = (a, b) => (b ? `${Math.round((100 * a) / b)}%` : "–");
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

// Long calls (one large document's extraction can take many minutes) go
// through node:http, which has no response timeout, instead of fetch.
function longCall(base, cookie, method, url, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request(base + url, { method, headers: { "x-nyaya-csrf": "1", Cookie: cookie, ...(data ? { "Content-Type": "application/json", "Content-Length": data.length } : {}) } }, (res) => {
      let raw = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (raw += c));
      res.on("end", () => { let d = raw; try { d = JSON.parse(raw); } catch { /* raw */ } resolve({ ok: res.statusCode < 400, status: res.statusCode, data: d }); });
    });
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}

async function main() {
  const offline = flag("--offline");
  const env = { NYAYA_MAX_FILE_MB: "200" };
  if (process.env.NYAYA_TRANSCRIBE_URL) env.NYAYA_TRANSCRIBE_URL = process.env.NYAYA_TRANSCRIBE_URL;
  const dataDir = opt("--data");
  const stages = (opt("--stages") ?? "extract,scan,ask").split(",").map((x) => x.trim());
  const maxUsd = opt("--max-usd") == null ? Infinity : Number(opt("--max-usd"));
  const dry = flag("--dry-run");
  if (!offline && !dry && !dataDir && !flag("--fresh")) throw new Error("A paid run needs --data <kept folder>, so nothing already paid for is paid again. Use --fresh to start an empty case on purpose.");
  if (dataDir && !fs.existsSync(dataDir)) throw new Error(`--data folder not found: ${dataDir}`);
  const stateFile = dataDir ? path.join(dataDir, "realbench-state.json") : null;
  const state = { mode: null, answers: {}, failed: {}, ...(stateFile && fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) : {}) };
  // A folder from before the state file had a mode: it holds paid results if its ledger says so (checked below).
  if (offline && !dry && state.mode === "claude") throw new Error("This data folder holds a paid run. An offline run would mark its sources as analysed with heuristic results. Use a copy, or a fresh folder.");
  const lockFile = dataDir ? path.join(dataDir, "realbench.lock") : null;
  if (lockFile) {
    try { fs.writeFileSync(lockFile, String(process.pid), { flag: "wx" }); } catch {
      const pid = Number(fs.readFileSync(lockFile, "utf8"));
      let alive = false;
      try { process.kill(pid, 0); alive = true; } catch { /* gone */ }
      if (alive) throw new Error(`Another run (process ${pid}) is using ${dataDir}. Wait for it to finish.`);
      fs.writeFileSync(lockFile, String(process.pid));
    }
  }
  const unlock = () => { try { if (lockFile && fs.readFileSync(lockFile, "utf8") === String(process.pid)) fs.rmSync(lockFile); } catch { /* already gone */ } };
  process.on("exit", unlock);
  // A dry run never calls Claude: its server is offline, on the same folder, and changes nothing.
  const srv = await startServer({ offline: offline || dry, env, ...(dataDir ? { dir: dataDir } : {}) });
  const saveState = () => { if (stateFile && !dry) fs.writeFileSync(stateFile, JSON.stringify(state, null, 2)); };
  // A failure that cost money and would fail again the same way.
  const paidFailure = (err) => /cut off|max_tokens|declined|refus|JSON|Unexpected token|invalid json/i.test(String(err));
  const freeFailure = (err) => /credit balance|rejected the credentials|rate limit|overloaded|ECONNRESET|socket hang up/i.test(String(err));
  const api = client(srv.url, BENCH);
  const t0 = Date.now();
  const timings = {};
  let lapAt = t0;
  const lap = (k) => { timings[k] = Date.now() - lapAt; lapAt = Date.now(); };
  const errors = [];
  try {
    const status = await api.get("/api/status");
    log(`server ${srv.url}  AI: ${status.ai.mode}${status.ai.model ? ` / ${status.ai.model}` : ""}  transcription: ${status.transcription.configured ? status.transcription.host : "off"}${dry ? "  (dry run: nothing is sent)" : ""}`);
    if (!offline && !dry && status.ai.mode !== "claude") throw new Error(`Claude is not on: ${status.ai.reason}`);
    const found = (await api.get("/api/cases")).find((x) => x.title === key.title);
    if (dry && !found) throw new Error("Dry run: this data folder has no case yet, so everything would be sent. Run the free checks (realbench/preflight.mjs) for the full-run size.");
    const c = found ?? await api.post("/api/cases", { mode: "prosecution", title: key.title, caseNumber: key.caseNumber, jurisdiction: key.jurisdiction, matterType: key.matterType });
    if (found && !state.mode) state.mode = (await api.get(`/api/cases/${c.id}/ledger`)).total.calls > 0 ? "claude" : "offline";
    if (offline && !dry && state.mode === "claude") throw new Error("This data folder holds a paid run. An offline run would mark its sources as analysed with heuristic results. Use a copy, or a fresh folder.");
    if (!dry) { state.mode ??= offline ? "offline" : "claude"; saveState(); }
    const model = process.env.NYAYA_MODEL || status.ai.model || "claude-opus-5-5";
    const spent = async () => { const l = await api.get(`/api/cases/${c.id}/ledger`); return l.total.cost ?? 0; };
    const capHit = async (what) => {
      if (!Number.isFinite(maxUsd)) return false;
      const usd = await spent();
      if (usd < maxUsd) return false;
      stopped = `spending cap: $${usd.toFixed(2)} reached the $${maxUsd} cap before ${what}`;
      log(`  ! ${stopped}`);
      return true;
    };
    let stopped = null;
    const existing = (await api.get(`/api/cases/${c.id}`)).sources.filter((x) => !["retracted", "duplicate"].includes(x.status));

    // 1. Upload every exhibit, one file per request.
    const files = fs.readdirSync(recordDir).filter((f) => MIME[path.extname(f).toLowerCase()]).sort();
    const media = mediaDir ? fs.readdirSync(mediaDir).filter((f) => /\.(mp4|mp3|wav|m4a|mov)$/i.test(f)).sort() : [];
    const srcByNo = {};
    const sources = [];
    const plan = { upload: [], replace: [] };
    for (const [dir, f] of [...files.map((f) => [recordDir, f]), ...media.map((f) => [mediaDir, f])]) {
      const bytes = fs.readFileSync(path.join(dir, f));
      const old = existing.find((x) => x.name === f);
      const hash = crypto.createHash("sha256").update(bytes).digest("hex");
      if (dry && !(old && old.sha256 === hash)) { (old ? plan.replace : plan.upload).push(f); if (old) sources.push(old); continue; }
      if (old && old.sha256 === hash) {
        sources.push(old);
        const no = /^(\d{2})\b/.exec(f)?.[1];
        if (no) srcByNo[no] = old;
        continue;
      }
      if (old) {
        const fd = new FormData();
        fd.append("reason", "Corrected copy");
        fd.append("file", new Blob([bytes], { type: MIME[path.extname(f).toLowerCase()] ?? "application/octet-stream" }), f);
        const r = await api.call("POST", `/api/sources/${old.id}/replace`, fd);
        if (!r.ok) { errors.push(`replace ${f}: ${r.data?.error ?? r.status}`); log(`  ! replace ${f}: ${r.data?.error ?? r.status}`); continue; }
        sources.push(r.data.source);
        const no = /^(\d{2})\b/.exec(f)?.[1];
        if (no) srcByNo[no] = r.data.source;
        log(`  replaced ${f} with a corrected copy`);
        continue;
      }
      const r = await api.uploadRaw(c.id, [{ name: f, bytes, type: MIME[path.extname(f).toLowerCase()] ?? "application/octet-stream" }], { origin: "Public records release" });
      if (!r.ok) { errors.push(`upload ${f}: ${r.data?.error ?? r.status}`); log(`  ! upload ${f}: ${r.data?.error ?? r.status}`); continue; }
      const s = r.data[0];
      sources.push(s);
      const no = /^(\d{2})\b/.exec(f)?.[1];
      if (no) srcByNo[no] = s;
      log(`  uploaded ${f}: ${s.status}${s.error ? ` (${s.error.slice(0, 80)})` : ""}, ${s.pageCount ?? "?"} pages`);
    }
    lap("upload");

    // 2. Media: transcribe through the configured service.
    const mediaResults = [];
    for (const s of sources.filter((x) => /\.(mp4|mp3|wav|m4a|mov)$/i.test(x.name) && x.status !== "processed")) {
      const fk = `transcribe:${s.sha256}`;
      if (dry || (state.failed[fk] && !flag("--retry-failed"))) continue;
      const r = await longCall(srv.url, api.cookie(), "POST", `/api/sources/${s.id}/transcribe`);
      if (!r.ok && !freeFailure(r.data?.error) && !/No transcription service/i.test(String(r.data?.error))) { state.failed[fk] = String(r.data?.error).slice(0, 300); saveState(); }
      const text = r.ok ? (await api.get(`/api/cases/${c.id}`)).passages.filter((p) => p.sourceId === s.id).map((p) => p.text).join(" ") : "";
      mediaResults.push({ name: s.name, ok: r.ok, error: r.ok ? null : r.data?.error ?? r.status, words: text.split(/\s+/).filter(Boolean).length, text: text.slice(0, 500) });
      log(`  transcribe ${s.name}: ${r.ok ? `${mediaResults.at(-1).words} words` : r.data?.error ?? r.status}`);
      if (!r.ok) errors.push(`transcribe ${s.name}: ${r.data?.error ?? r.status}`);
    }
    lap("transcribe");

    // 3. Extract claims and events from every source, one source per call.
    let analyzed = 0;
    const toExtract = [];
    for (const s of stages.includes("extract") ? sources : []) {
      if (stopped) break;
      const cur = (await api.get(`/api/cases/${c.id}`)).sources.find((x) => x.id === s.id);
      if (cur?.analyzedAt || cur?.status !== "processed") continue;
      const fk = `extract:${model}:${cur.sha256}`;
      if (state.failed[fk] && !flag("--retry-failed")) { log(`  skip ${s.name}: it failed after being paid for (${state.failed[fk].slice(0, 90)}). --retry-failed to try again.`); continue; }
      if (dry) { toExtract.push(cur); continue; }
      if (await capHit(`analysing ${s.name}`)) break;
      const ts = Date.now();
      const r = await longCall(srv.url, api.cookie(), "POST", `/api/sources/${s.id}/analyze`);
      if (!r.ok) {
        errors.push(`analyze ${s.name}: ${r.data?.error ?? r.status}`);
        log(`  ! analyze ${s.name}: ${r.data?.error ?? r.status}`);
        if (freeFailure(r.data?.error)) { stopped = String(r.data.error).slice(0, 200); break; }
        if (paidFailure(r.data?.error)) { state.failed[fk] = String(r.data.error).slice(0, 300); saveState(); }
        continue;
      }
      analyzed++;
      log(`  analyzed ${s.name}: +${r.data.assertions} claims, +${r.data.events} events (${Math.round((Date.now() - ts) / 1000)}s)`);
    }
    lap("analyze");

    // 4. Contradiction scan over the whole case (skipped once Claude is unusable).
    // Nyaya itself sends only sources added or changed since the last scan.
    const caseNow = await api.get(`/api/cases/${c.id}`);
    const scanned = caseNow.case?.cxScan?.sources ?? null;
    const toScan = caseNow.sources.filter((x) => x.status === "processed" && (!scanned || scanned[x.id] !== x.sha256));
    // --scan-only 05,06: compare just these exhibits (a cheap trial; their notes are kept for the full scan).
    const scanOnly = opt("--scan-only")?.split(",") ?? null;
    const scanKey = `scan${scanOnly ? `-${scanOnly}` : ""}:${model}:${toScan.map((x) => x.sha256).sort().join(",")}`;
    if (stages.includes("scan") && (toScan.length || flag("--rescan")) && !dry && !stopped && !(state.failed[scanKey] && !flag("--retry-failed")) && !(await capHit("the contradiction scan"))) {
      const scan = await longCall(srv.url, api.cookie(), "POST", `/api/cases/${c.id}/contradictions/scan`, { full: flag("--rescan"), ...(scanOnly ? { sourceIds: scanOnly.map((n) => srcByNo[n].id) } : {}), ...(Number.isFinite(maxUsd) ? { maxUsd: maxUsd - await spent() } : {}) });
      if (scan.ok) { state.lastScan = scan.data; saveState(); log(`  scan detail: ${JSON.stringify({ ...scan.data, again: scan.data.again?.length })}`); }
      if (!scan.ok) {
        errors.push(`scan: ${scan.data?.error ?? scan.status}`);
        if (freeFailure(scan.data?.error)) stopped = String(scan.data.error).slice(0, 200);
        else if (paidFailure(scan.data?.error)) { state.failed[scanKey] = String(scan.data.error).slice(0, 300); saveState(); }
      }
      log(`  contradiction scan: ${scan.ok ? (scan.data.upToDate ? "nothing new, nothing sent" : `done (${scan.data.scope ?? "full"})`) : scan.data?.error ?? scan.status}`);
    } else if (stages.includes("scan") && state.failed[scanKey]) log(`  skip contradiction scan: it failed after being paid for. --retry-failed to try again.`);
    lap("contradictions");

    // 5. Questions.
    // An answer is kept for the exact record (live files and their contents),
    // question text and model; any change asks again.
    const liveNow = (await api.get(`/api/cases/${c.id}`)).sources.filter((x) => x.status === "processed");
    const recordFp = crypto.createHash("sha256").update(liveNow.map((x) => `${x.id}:${x.sha256}`).sort().join("\n")).digest("hex").slice(0, 16);
    const answerKey = (q) => crypto.createHash("sha256").update(`${offline ? "offline" : model}\n${recordFp}\n${q.question}`).digest("hex").slice(0, 24);
    const answers = {};
    const toAsk = [];
    for (const q of key.questions) {
      const k = answerKey(q);
      const reask = (opt("--reask") ?? "").split(",").includes(q.id);
      const kept = reask ? null : state.answers[k];
      if (kept) { answers[q.id] = kept; continue; }
      if (state.failed[`ask:${k}`] && !flag("--retry-failed")) { answers[q.id] = { sentences: [], abstained: false, error: state.failed[`ask:${k}`] }; continue; }
      if (dry) { if (stages.includes("ask")) toAsk.push(q); answers[q.id] = { sentences: [], abstained: false, error: "not asked" }; continue; }
      if (!stages.includes("ask") || stopped || (await capHit(`question ${q.id}`))) { answers[q.id] = { sentences: [], abstained: false, error: "not asked" }; continue; }
      const r = await longCall(srv.url, api.cookie(), "POST", `/api/cases/${c.id}/ask`, { question: q.question, ...(reask ? { fresh: true } : {}) });
      if (!r.ok) {
        errors.push(`ask ${q.id}: ${r.data?.error ?? r.status}`);
        if (freeFailure(r.data?.error)) stopped = String(r.data.error).slice(0, 200);
        else if (paidFailure(r.data?.error)) { state.failed[`ask:${k}`] = String(r.data.error).slice(0, 300); saveState(); }
      }
      answers[q.id] = r.ok ? r.data : { sentences: [], abstained: false, error: r.data?.error };
      if (r.ok) { state.answers[k] = { ...r.data, questionId: q.id }; saveState(); }
    }

    if (dry) {
      dryReport({ plan, toExtract, toScan: stages.includes("scan") ? toScan : [], toAsk, caseNow, spentUsd: (await api.get(`/api/cases/${c.id}/ledger`)).total.cost ?? 0, maxUsd });
      return;
    }
    lap("questions");

    const bundle = await api.get(`/api/cases/${c.id}`);
    const ledger = await api.get(`/api/cases/${c.id}/ledger`);
    const withdrawn = new Set(bundle.sources.filter((x) => x.status === "retracted").map((x) => x.id));
    const live = bundle.passages.filter((p) => !withdrawn.has(p.sourceId));
    const result = score({ bundle, srcByNo, answers });
    const out = {
      case: slug, at: new Date().toISOString(), mode: status.ai.mode, model: status.ai.model ?? null,
      record: { files: files.length, media: media.length, sources: sources.length, analyzed, passages: live.length, words: live.reduce((n, p) => n + p.text.split(/\s+/).length, 0) },
      found: { assertions: bundle.assertions.length, events: bundle.events.length, contradictions: bundle.contradictions.length },
      cost: { calls: ledger.total.calls, usd: ledger.priced ? Math.round(ledger.total.cost * 100) / 100 : null, inputTokens: ledger.total.input, outputTokens: ledger.total.output, cacheRead: ledger.total.cacheRead, cacheWrite: ledger.total.cacheWrite },
      timings: Object.fromEntries(Object.entries(timings).map(([k, v]) => [k, Math.round(v / 1000)])),
      stages, maxUsd: Number.isFinite(maxUsd) ? maxUsd : null, errors, stopped, media: mediaResults, ...result,
    };
    const dir = path.join(here, "results");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${out.at.replace(/[:.]/g, "-")}-${slug}${offline ? "-offline" : ""}.json`);
    fs.writeFileSync(file, JSON.stringify(out, null, 2));
    report(out, file);
  } finally {
    await srv.stop({ keep: flag("--keep") || Boolean(dataDir) });
    unlock();
    if (flag("--keep")) log(`data kept in ${srv.dir}`);
  }
}

// What a run would send, priced at rates measured on this case's first paid
// run (Opus 5.5 at $4 / $20 per million tokens; 0.5 input tokens per
// character over the questions step, 0.64 output per character extracted). An estimate, not a quote.
const RATE = { in: 4 / 1e6, out: 20 / 1e6, tokPerChar: 0.5, extractOutPerChar: 0.64, askOut: 3000, noteOutPerChar: 0.08, scanCompare: 3 };
function dryReport({ plan, toExtract, toScan, toAsk, caseNow, spentUsd, maxUsd }) {
  const live = new Set(caseNow.sources.filter((x) => x.status === "processed").map((x) => x.id));
  const P = caseNow.passages.filter((p) => live.has(p.sourceId));
  const chars = (ps) => ps.reduce((n, p) => n + p.text.length + 90, 0);
  const usd = (inChars, outTok) => inChars * RATE.tokPerChar * RATE.in + outTok * RATE.out;
  let ex = { calls: 0, usd: 0 };
  for (const s of toExtract) { const ps = P.filter((p) => p.sourceId === s.id); const c = chars(ps); ex.calls += extractParts(ps).length; ex.usd += usd(c, c * RATE.extractOutPerChar); }
  let sc = { calls: 0, usd: 0 };
  if (toScan.length) {
    // Notes: each document read once. Then matching, and checking the pairs.
    // Notes already saved from an earlier scan are not known here, so this is
    // the most it would cost.
    const scanIds = new Set(toScan.map((x) => x.id));
    const c = chars(P.filter((p) => scanIds.has(p.sourceId)));
    sc.calls = Math.ceil(c / 60_000) + toScan.length;
    sc.usd = usd(c, c * RATE.noteOutPerChar) + RATE.scanCompare;
  }
  let ak = { calls: toAsk.length, usd: 0 };
  for (const q of toAsk) { const ctx = P.length <= 400 ? P : search(P, q.question, 400).map((h) => h.passage); ak.usd += usd(chars(ctx), RATE.askOut); }
  const total = ex.usd + sc.usd + ak.usd;
  const f = (x) => `$${x.toFixed(2)}`;
  console.log("\n=== Dry run: nothing was sent");
  if (plan.upload.length || plan.replace.length) console.log(`files: ${plan.upload.length} new, ${plan.replace.length} changed (would replace the old version): ${[...plan.upload, ...plan.replace].join(", ")}`);
  console.log(`extraction: ${toExtract.length} sources, ${ex.calls} calls, about ${f(ex.usd)}${toExtract.length ? ` (${toExtract.map((x) => x.name.slice(0, 2)).join(" ")})` : ""}`);
  console.log(`contradiction scan: ${toScan.length ? `${toScan.length} new or changed sources, ${sc.calls} calls, about ${f(sc.usd)}` : "nothing new, nothing would be sent"}`);
  console.log(`questions: ${toAsk.length} not answered yet for this record, about ${f(ak.usd)}`);
  console.log(`total: about ${f(total)}; already spent on this case ${f(spentUsd)}${Number.isFinite(maxUsd) ? `; the $${maxUsd} cap would stop it at about ${f(Math.max(0, maxUsd - spentUsd))} more` : ""}`);
  console.log("(files added or changed are counted after the upload, so a dry run before them undercounts: run it again after.)");
}

function score({ bundle, srcByNo, answers }) {
  const srcOf = Object.fromEntries(bundle.passages.map((p) => [p.id, p.sourceId]));
  const idsFor = (nos) => new Set(nos.map((n) => srcByNo[n]?.id).filter(Boolean));
  const real = new Set(bundle.passages.map((p) => p.id));

  // Questions: the answer must carry the key's facts and cite an exhibit that states them.
  const qs = key.questions.map((q) => {
    const a = answers[q.id];
    const text = (a.sentences ?? []).map((s) => s.text).join(" ");
    const cited = [...new Set((a.sentences ?? []).flatMap((s) => s.passageIds ?? []))];
    if (q.abstain) {
      const ok = !!a.abstained || (q.acceptIf ?? []).some((p) => new RegExp(p, "i").test(text));
      return { id: q.id, question: q.question, abstain: true, correct: ok, abstained: !!a.abstained, answer: text.slice(0, 500), error: a.error ?? null };
    }
    const support = idsFor(q.support);
    const good = cited.filter((id) => support.has(srcOf[id]));
    const answerOk = !a.abstained && keywordsOk(text, q.keywords);
    return { id: q.id, hard: !!q.hard, question: q.question, answerOk, supportCited: good.length > 0, correct: answerOk && good.length > 0, citationPrecision: cited.length ? +(good.length / cited.length).toFixed(2) : 0, citationsValid: cited.every((id) => real.has(id)), abstained: !!a.abstained, cited: cited.length, answer: text.slice(0, 700), error: a.error ?? null };
  });

  // Contradictions: a flagged pair with one passage from each side's exhibits and the key's subject.
  const preds = bundle.contradictions.map((x) => ({ id: x.id, a: srcOf[x.a], b: srcOf[x.b], category: x.category, description: x.description, minor: !!x.minor }));
  const xs = key.contradictions.map((e) => {
    const A = idsFor(e.a), B = idsFor(e.b);
    const hit = (p) => ((A.has(p.a) && B.has(p.b)) || (A.has(p.b) && B.has(p.a))) && keywordsOk(p.description, e.keywords);
    const p = preds.find((x) => !x.minor && hit(x));
    const m = p ? null : preds.find((x) => x.minor && hit(x));
    return { id: e.id, hard: !!e.hard, note: e.note, found: !!p, foundInMinor: !!m, category: e.category, predictedCategory: p?.category ?? m?.category ?? null, description: (p ?? m)?.description ?? null };
  });

  // Timeline: an event at the key's time (within 2 minutes), on the key's subject, cited to a fitting exhibit.
  const evs = bundle.events.map((e) => ({ time: e.time, title: e.title, srcs: new Set(e.supports.map((s) => srcOf[s.passageId])) }));
  const ts = key.timeline.map((e) => {
    const S = idsFor(e.sources);
    const times = [e.time, ...(e.altTimes ?? [])].map(toMin);
    const p = evs.find((x) => times.some((t) => near(toMin(x.time), t)) && keywordsOk(x.title, e.keywords) && [...x.srcs].some((s) => S.has(s)));
    return { id: e.id, time: e.time, event: e.event, found: !!p, predicted: p ? `${p.time} ${p.title}` : null };
  });

  const ans = qs.filter((q) => !q.abstain);
  const abs = qs.filter((q) => q.abstain);
  const summary = {
    questions: { n: ans.length, correct: ans.filter((q) => q.correct).length, answerOk: ans.filter((q) => q.answerOk).length, supportCited: ans.filter((q) => q.supportCited).length, hard: `${ans.filter((q) => q.hard && q.correct).length}/${ans.filter((q) => q.hard).length}`, meanCitationPrecision: +(ans.reduce((n, q) => n + q.citationPrecision, 0) / (ans.length || 1)).toFixed(2), invalidCitations: ans.filter((q) => !q.citationsValid).length },
    abstention: { n: abs.length, correct: abs.filter((q) => q.correct).length },
    contradictions: { expected: xs.length, found: xs.filter((x) => x.found).length, foundInMinor: xs.filter((x) => x.foundInMinor).length, flagged: preds.filter((p) => !p.minor).length, flaggedMinor: preds.filter((p) => p.minor).length },
    timeline: { expected: ts.length, found: ts.filter((t) => t.found).length, events: evs.length },
  };
  return { summary, questions: qs, contradictions: xs, timeline: ts, flagged: preds.slice(0, 200) };
}

function report(out, file) {
  const s = out.summary;
  console.log(`\n=== ${key.title}`);
  console.log(`record: ${out.record.sources} sources, ${out.record.passages} passages, ~${out.record.words} words; mode ${out.mode}${out.model ? ` (${out.model})` : ""}`);
  console.log(`questions answered right and cited: ${s.questions.correct}/${s.questions.n} (${pct(s.questions.correct, s.questions.n)}); right answer ${s.questions.answerOk}, cited the right exhibit ${s.questions.supportCited}; hard ${s.questions.hard}; mean citation precision ${s.questions.meanCitationPrecision}`);
  console.log(`declined when the record cannot answer: ${s.abstention.correct}/${s.abstention.n}`);
  console.log(`contradictions found: ${s.contradictions.found}/${s.contradictions.expected} (+${s.contradictions.foundInMinor} only among minor); flagged ${s.contradictions.flagged} (+${s.contradictions.flaggedMinor} minor)`);
  console.log(`timeline events found: ${s.timeline.found}/${s.timeline.expected} (of ${s.timeline.events} events extracted)`);
  console.log(`cost: ${out.cost.usd == null ? "unpriced" : `$${out.cost.usd}`} over ${out.cost.calls} Claude calls; time ${JSON.stringify(out.timings)} s; errors ${out.errors.length}`);
  console.log(`saved ${path.relative(process.cwd(), file)}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
