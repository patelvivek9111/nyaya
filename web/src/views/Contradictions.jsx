import React, { useState } from "react";
import { api } from "../api.js";
import { HistoryButton } from "../History.jsx";
import { ChevronRight, ScanSearch } from "lucide-react";
import { Byline, Cite, ErrorNote, ASK_ABOVE, PageHead, Pill, Quote, RemoveControl, RemovedButton, Seg, SpendDialog, StaleNote, Working, costNote, fmtDate, label, useAction, useCase, useTracked } from "../ui.jsx";

const DISPOSITIONS = ["material", "needs_investigation", "not_material", "not_a_conflict"];

function Card({ x }) {
  const ctx = useCase();
  const [disp, setDisp] = useState(null);
  const [why, setWhy] = useState("");
  const { busy, error, run } = useAction();
  const save = (disposition, rationale) => run(async () => {
    await api.patch(`/api/contradictions/${x.id}`, { disposition, rationale });
    setDisp(null);
    setWhy("");
    await ctx.reload();
  });
  return (
    <li className={`cx cx-${x.disposition}`}>
      <div className="cx-top">
        <Pill tone="amber">{label(x.category)}</Pill>
        {x.rank === "high" && !x.minor && <Pill tone="bad">Key</Pill>}
        {x.minor && <Pill>Minor</Pill>}
        <Pill value={x.disposition} />
        <Byline className="ml-auto" item={x} collection="contradictions" />
      </div>
      <p className="cx-desc">{x.description}</p>
      <StaleNote item={x} collection="contradictions" />
      <div className="cx-pair">
        <div><Cite id={x.a} /><Quote id={x.a} /></div>
        <div className="cx-vs" aria-hidden>vs</div>
        <div><Cite id={x.b} /><Quote id={x.b} /></div>
      </div>
      {x.also?.length > 0 && (
        <details className="cx-also">
          <summary>Also found in {x.also.length} other place{x.also.length === 1 ? "" : "s"}</summary>
          {x.also.map((y) => <p key={`${y.a}|${y.b}`} className="small">{y.description} <Cite id={y.a} /> <Cite id={y.b} /></p>)}
        </details>
      )}
      {x.disposition !== "open" && x.rationale && (
        <p className="cx-rationale"><strong>{x.reviewer}</strong> <span className="muted small">· {fmtDate(x.reviewedAt)}</span><br />{x.rationale}</p>
      )}
      {disp ? (
        <div className="mini-form">
          <input autoFocus value={why} onChange={(e) => setWhy(e.target.value)} placeholder={`Rationale for "${label(disp)}" (required)`} />
          <div className="btn-row"><button className="btn sm primary" disabled={busy || !why.trim()} onClick={() => save(disp, why)}>Record disposition</button><button className="btn sm" onClick={() => setDisp(null)}>Cancel</button></div>
        </div>
      ) : (
        <div className="btn-row">
          {DISPOSITIONS.filter((d) => d !== x.disposition).map((d) => <button key={d} className="btn xs" onClick={() => setDisp(d)}>{label(d)}</button>)}
          {x.disposition !== "open" && <button className="btn xs ghost" disabled={busy} onClick={() => save("open", "")}>Reopen</button>}
          <HistoryButton id={x.id} title="Contradiction history" />
          <span className="ml-auto"><RemoveControl collection="contradictions" item={x} /></span>
        </div>
      )}
      <ErrorNote error={error} />
    </li>
  );
}

export default function Contradictions() {
  const ctx = useCase();
  const [f, setF] = useState("open");
  const [msg, setMsg] = useState(null);
  const { busy, error, run } = useAction();
  const tracked = useTracked("scan");
  const [showMinor, setShowMinor] = useState(false);
  const inView = ctx.contradictions.filter((x) => f === "all" || (f === "open" ? x.disposition === "open" : x.disposition !== "open"));
  // Minor differences that nobody has reviewed yet sit in their own collapsed
  // list; once reviewed they appear with the rest.
  const isMinorOpen = (x) => x.minor && x.disposition === "open";
  // Most important first; the order within a rank stays as found.
  const RANK = { high: 0, medium: 1, low: 2 };
  const list = inView.filter((x) => !isMinorOpen(x)).sort((a, b) => (RANK[a.rank] ?? 1) - (RANK[b.rank] ?? 1));
  const minorList = inView.filter(isMinorOpen);
  const [ask, setAsk] = useState(null); // a scan waiting for a spending limit
  // Look up the likely cost first; anything that is not small asks for a limit.
  const start = (full) => run(async () => {
    const e = await api.get(`/api/cases/${ctx.c.id}/contradictions/estimate${full ? "?full=1" : ""}`);
    if (e.mode === "claude" && e.documents && (!e.estimate || e.estimate.high >= ASK_ABOVE)) setAsk({ full, ...e });
    else await scan(full);
  });
  const scan = (full, maxUsd) => run(async () => {
    const r = await tracked.post(`/api/cases/${ctx.c.id}/contradictions/scan`, { full, ...(maxUsd ? { maxUsd } : {}) });
    if (r.upToDate) setMsg(r.note);
    else setMsg(`Scan complete (${r.mode === "claude" ? `Claude · ${r.model}` : "offline"}, ${r.scope === "incremental" ? `checked ${r.sourcesChecked} new or changed source${r.sourcesChecked === 1 ? "" : "s"} against the rest` : `compared all ${r.sourcesChecked} sources`}): ${r.found} candidate(s), ${r.added} new.${r.alreadyReviewed ? ` ${r.alreadyReviewed} already reviewed or removed earlier (the same statements), not added again.` : ""}${r.minor ? ` ${r.minor} of them ${r.minor === 1 ? "is a minor difference" : "are minor differences"} (a minute between clocks, extra detail in one account), listed separately below.` : ""}${r.note ? ` ${r.note}` : ""}${costNote(r.cost)}`);
    await ctx.reload();
  });
  return (
    <>
      <PageHead title="Contradictions" sub="Candidate discrepancies between sources, classified carefully: a different vantage point or an unsynchronised clock is not the same as a direct conflict. A reviewer records the disposition.">
        <button className="btn primary" disabled={busy} onClick={() => start(false)} title="Checks only sources added or changed since the last scan"><ScanSearch />{busy ? "Scanning…" : "Scan for discrepancies"}</button>
        {ctx.c.cxScan && <button className="btn ghost" disabled={busy} onClick={() => start(true)} title="Compare every source with every other. Work already done on unchanged sources is reused, not paid for again.">Full rescan</button>}
      </PageHead>
      <div className="toolbar">
        <Seg value={f} onChange={setF} options={[["open", "Open", ctx.contradictions.filter((x) => x.disposition === "open" && !x.minor).length], ["reviewed", "Reviewed", ctx.contradictions.filter((x) => x.disposition !== "open").length], ["all", "All", ctx.contradictions.length]]} />
        <span className="ml-auto"><RemovedButton collection="contradictions" /></span>
      </div>
      {ctx.c.cxScan && (
        <div className="notice notice-warn" role="note"><p>
          <strong>This list may not be complete.</strong> {ctx.c.cxScan.mode === "offline"
            ? "Without Claude, only differing times on the same timeline event are compared."
            : "The scan can miss real conflicts, so an empty or short list does not mean the sources agree. Read the key statements yourself."}
          {ctx.c.cxScan.unchecked > 0 && ` ${ctx.c.cxScan.unchecked} possible conflict${ctx.c.cxScan.unchecked === 1 ? " was" : "s were"} found but not checked, and ${ctx.c.cxScan.unchecked === 1 ? "is" : "are"} not listed here. A full rescan checks ${ctx.c.cxScan.unchecked === 1 ? "it" : "them"}.`}
        </p></div>
      )}
      {ask && (
        <SpendDialog title={ask.full ? "Full rescan" : "Scan for discrepancies"} action="Start scan" estimate={ask.estimate} onClose={() => setAsk(null)}
          what={ask.full || !ctx.c.cxScan ? `Claude will compare ${ask.documents} document${ask.documents === 1 ? "" : "s"} with each other.` : `Claude will compare ${ask.documents} new or changed document${ask.documents === 1 ? "" : "s"} with the rest of the case.`}
          onStart={(maxUsd) => { setAsk(null); scan(ask.full, maxUsd); }} />
      )}
      <Working tracked={tracked} idleLabel="Comparing sources" />
      {msg && <div className="ok-note">{msg}</div>}
      <ErrorNote error={error} />
      <ul className="cx-list">{list.map((x) => <Card key={x.id} x={x} />)}</ul>
      {!list.length && <p className="muted">{ctx.contradictions.length ? "Nothing in this view." : ctx.c.cxScan ? "The last scan found nothing to list." : ctx.passages.length ? "Not scanned yet. Choose “Scan for discrepancies” to compare the documents." : "Add documents under Evidence first, then scan them here."}</p>}
      {minorList.length > 0 && (
        <div className="cx-minor">
          <button className="cites-toggle" aria-expanded={showMinor} onClick={() => setShowMinor((v) => !v)} title="A minute between clocks, extra detail in one account, wording. Nyaya thinks these probably do not matter; check whether they do.">
            <ChevronRight className={showMinor ? "open" : ""} />Minor differences <span className="faint">({minorList.length})</span>
          </button>
          {showMinor && <p className="small muted">A minute between clocks, extra detail in one account, wording. Nyaya thinks these probably do not matter; review any that do.</p>}
          {showMinor && <ul className="cx-list">{minorList.map((x) => <Card key={x.id} x={x} />)}</ul>}
        </div>
      )}
    </>
  );
}
