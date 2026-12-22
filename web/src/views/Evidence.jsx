import React, { useEffect, useRef, useState } from "react";
import { AudioLines, Check, FileText, ScanText, Sparkles, Upload as UploadIcon } from "lucide-react";
import { api } from "../api.js";
import { ASK_ABOVE, ErrorNote, Modal, Notice, PageHead, Pill, Seg, SourceIcon, SpendDialog, Working, costNote, fmtDate, label, useAction, useCase, useTracked } from "../ui.jsx";

// Where a source's text came from when it was not in the file itself.
export function textFromLabel(tf) {
  if (!tf) return null;
  const who = `${tf.by}, ${fmtDate(tf.at)}`;
  if (tf.method === "ocr") return `Text read from the scan by Claude (${tf.model}) at the request of ${who}${tf.illegible ? `; ${tf.illegible} place(s) marked illegible` : ""}. Check quotations against the original.`;
  if (tf.method === "transcription") return `Machine transcript from ${tf.service} (${tf.model}), requested by ${who}. Speakers are not identified; check quotations against the recording.`;
  return `Transcript added by ${who}${tf.preparedBy ? `, prepared by ${tf.preparedBy}` : ""}${tf.file ? ` (${tf.file})` : ""}.`;
}

function AddTranscript({ s, onClose }) {
  const ctx = useCase();
  const [text, setText] = useState("");
  const [file, setFile] = useState(null);
  const [preparedBy, setPreparedBy] = useState("");
  const { busy, error, run } = useAction();
  const save = () => run(async () => {
    const form = new FormData();
    if (file) form.append("file", file); else form.append("text", text);
    form.append("preparedBy", preparedBy);
    await api.upload(`/api/sources/${s.id}/transcript`, form);
    await ctx.reload();
    onClose();
  });
  return (
    <Modal title={`Add a transcript: ${s.name}`} onClose={onClose} wide>
      <p className="small muted">Paste or upload the text of this file. The original stays the evidence; the transcript is labelled with who added it. For recordings, lines like <code>[00:01:23] OFFICER TRAN: Stop right there.</code> become timecoded passages with the speaker. For documents, <code>[Page 2]</code> starts a new page.</p>
      <textarea rows={12} value={text} disabled={!!file} onChange={(e) => setText(e.target.value)} placeholder={"[00:00:04] DISPATCH: 911, what is the address of your emergency?\n[00:00:07] CALLER: 2218 Alder Court..."} />
      <div className="wp-fields two" style={{ marginTop: 10 }}>
        <label className="field">Or upload a file (text, Word or PDF)<input type="file" accept=".txt,.md,.docx,.pdf" onChange={(e) => setFile(e.target.files[0] ?? null)} /></label>
        <label className="field">Prepared by (optional)<input value={preparedBy} onChange={(e) => setPreparedBy(e.target.value)} placeholder="e.g. Certified transcriptionist, ABC Reporting" /></label>
      </div>
      <ErrorNote error={error} />
      <div className="modal-actions">
        <button className="btn" onClick={onClose}>Cancel</button>
        <button className="btn primary" disabled={busy || (!file && !text.trim())} onClick={save}>{busy ? "Adding…" : "Add transcript"}</button>
      </div>
    </Modal>
  );
}

const KINDS = ["police_report", "witness_statement", "transcript", "evidence_log", "dispatch_record", "media", "email", "deposition", "business_record", "contract", "pleading", "other"];

// Correct what a document is or who produced it, after it was added.
function EditSource({ s, onClose }) {
  const ctx = useCase();
  const [kind, setKind] = useState(s.kind);
  const [custodian, setCustodian] = useState(s.custodian ?? "");
  const { busy, error, run } = useAction();
  const save = () => run(async () => { await api.patch(`/api/sources/${s.id}`, { kind, custodian }); await ctx.reload(); onClose(); });
  return (
    <Modal title={`Details: ${s.name}`} onClose={onClose}>
      <label className="field">Source type<select autoFocus value={kind} onChange={(e) => setKind(e.target.value)}>{KINDS.map((k) => <option key={k} value={k}>{label(k)}</option>)}</select></label>
      <label className="field">Custodian<input value={custodian} maxLength={200} onChange={(e) => setCustodian(e.target.value)} placeholder="Who produced it" /></label>
      <p className="small muted">The file and its fingerprint do not change. The correction is recorded in the audit log.</p>
      <ErrorNote error={error} />
      <div className="modal-actions"><button className="btn" onClick={onClose}>Cancel</button><button className="btn primary" disabled={busy} onClick={save}>Save</button></div>
    </Modal>
  );
}

function fmtSize(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function Upload() {
  const ctx = useCase();
  const input = useRef(null);
  const [kind, setKind] = useState("other");
  const [custodian, setCustodian] = useState("");
  const [drag, setDrag] = useState(false);
  const [result, setResult] = useState(null);
  const { busy, error, run } = useAction();

  const send = (files) => run(async () => {
    if (!files?.length) return;
    const form = new FormData();
    for (const f of files) form.append("files", f);
    form.append("kind", kind);
    form.append("custodian", custodian);
    const out = await api.upload(`/api/cases/${ctx.c.id}/sources`, form);
    setResult(out);
    await ctx.reload();
  });

  return (
    <section className="panel">
      <div className="panel-head"><h2>Add evidence</h2></div>
      <div
        className={`dropzone ${drag ? "drag" : ""}`}
        onDragOver={(e) => { e.preventDefault(); setDrag(true); }}
        onDragLeave={() => setDrag(false)}
        onDrop={(e) => { e.preventDefault(); setDrag(false); send(e.dataTransfer.files); }}
        onClick={() => input.current?.click()}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && input.current?.click()}
      >
        <UploadIcon aria-hidden />
        <strong>{busy ? "Ingesting…" : "Drop files or click to choose"}</strong>
        <span className="muted small">PDF, DOCX, TXT, EML, MD and CSV are indexed. Scans, photos and recordings are preserved; their text can be added afterwards.</span>
        <input ref={input} type="file" multiple hidden onChange={(e) => { send(e.target.files); e.target.value = ""; }} />
      </div>
      <div className="form-row">
        <label className="field">Source type<select value={kind} onChange={(e) => setKind(e.target.value)}>{KINDS.map((k) => <option key={k} value={k}>{label(k)}</option>)}</select></label>
        <label className="field">Custodian<input value={custodian} onChange={(e) => setCustodian(e.target.value)} placeholder="Who produced it" /></label>
      </div>
      <ErrorNote error={error} />
      {result && (
        <ul className="kv">
          {result.map((s) => <li key={s.id}><span>{s.name}{s.error && <span className="muted small"> — {s.error}</span>}</span><Pill value={s.status} /></li>)}
        </ul>
      )}
    </section>
  );
}

function Expected() {
  const ctx = useCase();
  const { c } = ctx;
  const [lbl, setLbl] = useState("");
  const { busy, error, run } = useAction();
  const save = (expected) => run(async () => { await api.patch(`/api/cases/${c.id}`, { expected }); await ctx.reload(); });
  const list = c.expected || [];
  const add = () => { if (!lbl.trim()) return; save([...list, { label: lbl.trim(), status: "missing", note: "" }]); setLbl(""); };
  return (
    <section className="panel">
      <div className="panel-head"><h2>Expected material</h2><span className="muted small ml-auto">{list.filter((x) => x.status === "received").length} of {list.length} received</span></div>
      <ul className="expected">
        {list.map((x, i) => (
          <li key={i}>
            <button className={`check ${x.status === "received" ? "on" : ""}`} aria-pressed={x.status === "received"} disabled={busy}
              onClick={() => save(list.map((y, j) => (j === i ? { ...y, status: y.status === "received" ? "missing" : "received" } : y)))}
              title={x.status === "received" ? "Mark as missing" : "Mark as received"}>{x.status === "received" && <Check />}</button>
            <div className="grow"><span className={x.status === "missing" ? "" : "muted"}>{x.label}</span>{x.note && <div className="muted small">{x.note}</div>}</div>
            {x.status === "missing" && <Pill tone="warn">Missing</Pill>}
          </li>
        ))}
      </ul>
      <div className="inline-add">
        <input value={lbl} onChange={(e) => setLbl(e.target.value)} placeholder="e.g. 911 call audio" onKeyDown={(e) => e.key === "Enter" && add()} />
        <button className="btn sm" disabled={!lbl.trim() || busy} onClick={add}>Add</button>
      </div>
      <ErrorNote error={error} />
    </section>
  );
}

export default function Evidence() {
  const ctx = useCase();
  const [filter, setFilter] = useState("all");
  const { busy, error, run } = useAction();
  const [analyzing, setAnalyzing] = useState(null);
  const tracked = useTracked("analyze");
  const [msg, setMsg] = useState(null);
  const processed = ctx.sources.filter((s) => s.status === "processed").length;
  const [manual, setManual] = useState(null);
  const [editing, setEditing] = useState(null);
  const [converting, setConverting] = useState(null);
  const claude = !!ctx.status?.aiFor?.ocr;
  const tx = ctx.status?.transcription;
  const convert = (s) => run(async () => {
    const ocr = s.conversion === "ocr";
    const where = ocr ? `Anthropic (Claude) to read the text` : `the transcription service at ${tx.host}`;
    if (!window.confirm(`Send "${s.name}" to ${where}? The original file stays unchanged; the text will be labelled as machine-produced.`)) return;
    setConverting(s.id);
    setMsg(null);
    try {
      const r = await api.post(`/api/sources/${s.id}/${ocr ? "read" : "transcribe"}`);
      setMsg(`${s.name}: ${r.passageCount} passages added. Check them against the original before relying on them.`);
      await ctx.reload();
    } finally {
      setConverting(null);
    }
  });
  const shown = ctx.sources.filter((s) => filter === "all" || (filter === "problems" ? s.status !== "processed" : s.status === filter));

  const analyze = (s) => run(async () => {
    // Reading a document again with Claude is charged again and adds little:
    // claims already in the case are not added twice.
    if (s.analyzedAt && ctx.status?.aiFor?.extraction && !window.confirm(`${s.name} was already analysed. Read it again with Claude? This is charged again, and claims already in the case are not added twice.`)) return;
    setAnalyzing(s.id);
    setMsg(null);
    try {
      const r = await tracked.post(`/api/sources/${s.id}/analyze`, s.analyzedAt ? { again: true } : {});
      setMsg(`${s.name}: ${r.assertions} assertion and ${r.events} event candidates added for review (${r.mode === "claude" ? `Claude · ${r.model}` : "offline heuristic"}).${r.skippedRejected ? ` ${r.skippedRejected} item(s) rejected or removed earlier were not added again.` : ""}${costNote(r.cost)}`);
      await ctx.reload();
    } finally {
      setAnalyzing(null);
    }
  });

  // Analyse every source not analysed yet, ten at a time, until none is
  // left or the person stops it. With Claude on, say first how many
  // documents will be sent.
  const [left, setLeft] = useState(null);
  const [ask, setAsk] = useState(null); // waiting for a spending limit
  const [allRun, setAllRun] = useState(null);
  const stopAll = useRef(false);
  const claudeExtract = !!ctx.status?.aiFor?.extraction;
  useEffect(() => {
    let live = true;
    api.get(`/api/cases/${ctx.c.id}/analyze-all`).then((r) => live && setLeft(r.remaining), () => {});
    return () => { live = false; };
  }, [ctx.c.id, ctx.sources.length, ctx.sources.filter((s) => s.analyzedAt).length]); // eslint-disable-line react-hooks/exhaustive-deps
  const startAll = () => run(async () => {
    if (!claudeExtract) return analyzeAll();
    const { remaining, estimate } = await api.get(`/api/cases/${ctx.c.id}/analyze-all`);
    if (!estimate || estimate.high >= ASK_ABOVE) return setAsk({ remaining, estimate });
    if (window.confirm(`Send ${remaining} document${remaining === 1 ? "" : "s"} to Anthropic (Claude) to extract facts and events? Likely cost: less than $${ASK_ABOVE.toFixed(2)}.`)) await analyzeAll();
  });
  const analyzeAll = (maxUsd = null) => run(async () => {
    stopAll.current = false;
    setMsg(null);
    const total = left;
    const sum = { analyzed: 0, assertions: 0, events: 0, skippedRejected: 0, failed: [], usd: null, mode: null, model: null };
    setAllRun({ done: 0, total });
    try {
      for (;;) {
        const r = await api.post(`/api/cases/${ctx.c.id}/analyze-all`, maxUsd ? { maxUsd: Math.max(0, maxUsd - (sum.usd ?? 0)) } : {});
        sum.analyzed += r.analyzed;
        sum.assertions += r.assertions;
        sum.events += r.events;
        sum.skippedRejected += r.skippedRejected;
        sum.failed.push(...r.failed);
        if (r.cost?.usd != null) sum.usd = (sum.usd ?? 0) + r.cost.usd;
        sum.mode = r.mode ?? sum.mode;
        sum.model = r.model ?? sum.model;
        setLeft(r.remaining);
        setAllRun({ done: total - r.remaining, total });
        if (r.stopped) { sum.stopped = r.stopped; break; }
        if (!r.remaining || stopAll.current || (!r.analyzed && !r.failed.length)) break;
      }
    } finally {
      setAllRun(null);
      const how = sum.mode === "claude" ? `Claude · ${sum.model}` : "offline heuristic";
      const bits = [`${sum.analyzed} document${sum.analyzed === 1 ? "" : "s"} analysed: ${sum.assertions} assertion and ${sum.events} event candidates added for review (${how}).`];
      if (sum.skippedRejected) bits.push(`${sum.skippedRejected} item(s) rejected or removed earlier were not added again.`);
      if (sum.failed.length) bits.push(`${sum.failed.length} could not be analysed: ${sum.failed.slice(0, 3).map((f) => `${f.name} (${f.error})`).join("; ")}${sum.failed.length > 3 ? "…" : ""}`);
      if (sum.stopped) bits.push(`Stopped: ${sum.stopped} The rest can be analysed later.`);
      else if (stopAll.current) bits.push("Stopped at your request; the rest can be analysed later.");
      setMsg(bits.join(" ") + costNote(sum.usd != null ? { usd: sum.usd } : null));
      await ctx.reload();
    }
  });

  return (
    <>
      <PageHead title="Evidence" sub="Every file received, with its fingerprint, processing status and any failure. Nothing fails silently." />
      <div className="grid-2">
        <div>
          <div className="toolbar">
            <Seg value={filter} onChange={setFilter} options={[["all", "All", ctx.sources.length], ["processed", "Processed", processed], ["problems", "Needs attention", ctx.sources.length - processed]]} />
            {allRun
              ? <><span className="small muted" role="status">Extracting: {allRun.done} of {allRun.total} documents</span><button className="btn sm" onClick={() => { stopAll.current = true; }}>Stop after this batch</button></>
              : left > 0 && <button className="btn sm" disabled={busy} onClick={startAll} title="Extract assertion and event candidates from every document not analysed yet"><Sparkles />Extract from all new ({left})</button>}
          </div>
          {ask && (
            <SpendDialog title="Extract facts and events" action="Start" estimate={ask.estimate} onClose={() => setAsk(null)}
              what={`Claude will read ${ask.remaining} document${ask.remaining === 1 ? "" : "s"} and suggest facts and events for you to review. You can also stop between batches.`}
              onStart={(maxUsd) => { setAsk(null); analyzeAll(maxUsd); }} />
          )}
          <Working tracked={tracked} idleLabel="Extracting facts and events" />
          {msg && <div className="ok-note">{msg} <a href={`#/case/${ctx.c.id}/assertions`}>Review in ledger →</a></div>}
          <ErrorNote error={error} />
          <div className="table-card">
            <table className="table">
              <thead><tr><th>Source</th><th>Status</th><th className="right">Size</th><th></th></tr></thead>
              <tbody>
                {!shown.length && <tr><td colSpan={4} className="muted">{ctx.sources.length ? "Nothing in this view." : "No documents yet. Add the first ones on the right, then choose Extract to pull out facts and events."}</td></tr>}
                {shown.map((s) => {
                  const tone = ["failed", "unsupported", "empty"].includes(s.status) ? "bad" : s.status === "duplicate" ? "warn" : "";
                  return (
                    <tr key={s.id}>
                      <td>
                        <div className="row" style={{ alignItems: "flex-start", gap: 12 }}>
                          <span className={`file-ic ${tone}`}><SourceIcon kind={s.kind} name={s.name} /></span>
                          <div className="grow">
                            <button className="link plain" style={{ fontWeight: 500 }} onClick={() => ctx.openSource(s.id)}>{s.name}</button>
                            <div className="muted small">{label(s.kind)} · {s.custodian || "No custodian"} · {s.pageCount} pp · {s.passageCount} ¶ <button className="link-btn" onClick={() => setEditing(s)} aria-label={`Change the type or custodian of ${s.name}`}>Edit</button></div>
                            <div className="faint tiny mono" title={s.sha256}>sha256 {s.sha256.slice(0, 16)}… · {fmtDate(s.ingestedAt)}</div>
                            {s.error && <div className={`small ${tone === "warn" ? "t-warn" : "t-bad"}`} style={{ marginTop: 4 }}>{s.error}</div>}
                            {s.textFrom && <div className="small t-warn" style={{ marginTop: 4 }}>{textFromLabel(s.textFrom)}</div>}
                          </div>
                        </div>
                      </td>
                      <td><Pill value={s.status} /></td>
                      <td className="small right muted nowrap">{fmtSize(s.size)}</td>
                      <td className="right">
                        {s.conversion && (
                          <div className="row wrap" style={{ gap: 6, justifyContent: "flex-end" }}>
                            {s.conversion === "ocr" && <button className="btn sm" disabled={busy || !claude} title={claude ? "Claude reads the text exactly as written" : "Needs Claude (offline mode): attach a typed transcript instead"} onClick={() => convert(s)}><ScanText />{converting === s.id ? "Reading…" : "Read with Claude"}</button>}
                            {s.conversion === "transcribe" && <button className="btn sm" disabled={busy || !tx?.configured} title={tx?.configured ? `Send to ${tx.host}` : "No transcription service is connected (NYAYA_TRANSCRIBE_URL)"} onClick={() => convert(s)}><AudioLines />{converting === s.id ? "Transcribing…" : "Transcribe"}</button>}
                            <button className="btn sm ghost" onClick={() => setManual(s)}><FileText />Add transcript</button>
                          </div>
                        )}
                        {s.status === "processed" && (
                          <button className="btn sm" disabled={busy} onClick={() => analyze(s)} title={s.analyzedAt ? "Already analysed. Read it again (charged again with Claude)" : "Extract assertion and event candidates for human review"}>
                            <Sparkles />{analyzing === s.id ? "Extracting…" : s.analyzedAt ? "Extract again" : "Extract"}
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
        <div className="stack">
          {ctx.sources.some((s) => s.conversion) && (
            <Notice>
              Scans, photos and recordings have no text until it is added. {claude ? "Claude can read scans and photos." : "Reading scans needs Claude (offline mode now)."} {tx?.configured ? `Recordings can be transcribed by ${tx.host}.` : "No transcription service is connected for recordings."} A typed transcript can always be added.
            </Notice>
          )}
          <Upload />
          <Expected />
        </div>
      </div>
      {editing && <EditSource s={editing} onClose={() => setEditing(null)} />}
      {manual && <AddTranscript s={manual} onClose={() => setManual(null)} />}
    </>
  );
}
