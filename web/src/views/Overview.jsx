import React, { useEffect, useState } from "react";
import { Lock, UserPlus, X, CalendarClock, CircleAlert, Download, FileQuestion, FileText, Flag, GitCompareArrows, Landmark, Scale, ShieldAlert } from "lucide-react";
import { api, getIdentity } from "../api.js";
import { HistoryButton } from "../History.jsx";
import { Avatar, Cite, ErrorNote, Modal, Notice, PageHead, Pill, fmtDate, label, useAction, useCase } from "../ui.jsx";

const HOLDERS = /attorney|dda|prosecutor|supervis|counsel|partner|associate/i;

// Who can open this case, and the legal hold.
function Access() {
  const ctx = useCase();
  const me = getIdentity();
  const [members, setMembers] = useState(null);
  const [people, setPeople] = useState([]);
  const [add, setAdd] = useState({ userId: "", access: "edit" });
  const [hold, setHold] = useState(null);
  const [reason, setReason] = useState("");
  const { busy, error, run } = useAction();
  const load = () => run(async () => { setMembers(await api.get(`/api/cases/${ctx.c.id}/members`)); setPeople(await api.get("/api/office/users")); });
  useEffect(() => { load(); }, [ctx.c.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const mine = members?.find((m) => m.userId === me.id);
  const canManage = me.admin || mine?.access === "edit";
  const save = (list) => run(async () => { await api.put(`/api/cases/${ctx.c.id}/members`, { members: list.map(({ userId, access }) => ({ userId, access })) }); await load(); });
  const setHoldOn = () => run(async () => { await api.put(`/api/cases/${ctx.c.id}/hold`, { on: hold === "on", reason }); setHold(null); setReason(""); await ctx.reload(); });
  const others = people.filter((p) => !members?.some((m) => m.userId === p.id));
  return (
    <section className="panel">
      <div className="panel-head"><h2>Access</h2></div>
      {ctx.c.legalHold?.on && <Notice tone="bad" icon={Lock}><strong>Legal hold.</strong> {ctx.c.legalHold.reason} <span className="small muted">({ctx.c.legalHold.by}, {fmtDate(ctx.c.legalHold.at)})</span></Notice>}
      <p className="small muted">Only the people listed (and office administrators) can open this case. View-only people cannot change anything.</p>
      {(members ?? []).map((m) => (
        <div key={m.userId} className="person">
          <Avatar name={m.name} />
          <div className="grow"><strong>{m.name}</strong><span>{m.role}{m.active === false ? " · disabled" : ""}</span></div>
          {canManage ? (
            <>
              <select value={m.access} disabled={busy} onChange={(e) => save(members.map((x) => (x.userId === m.userId ? { ...x, access: e.target.value } : x)))} aria-label={`Access for ${m.name}`} style={{ width: "auto" }}>
                <option value="edit">Can edit</option><option value="view">View only</option>
              </select>
              <button className="icon-btn sm" disabled={busy} aria-label={`Remove ${m.name}`} onClick={() => { if (window.confirm(`Remove ${m.name} from this case? They will no longer be able to open it.`)) save(members.filter((x) => x.userId !== m.userId)); }}><X /></button>
            </>
          ) : <Pill tone="muted">{m.access === "edit" ? "Can edit" : "View only"}</Pill>}
        </div>
      ))}
      {canManage && others.length > 0 && (
        <div className="row" style={{ gap: 6, marginTop: 8 }}>
          <select value={add.userId} onChange={(e) => setAdd({ ...add, userId: e.target.value })} aria-label="Person to add"><option value="">Add someone from the office…</option>{others.map((p) => <option key={p.id} value={p.id}>{p.name} · {p.role}</option>)}</select>
          <select value={add.access} onChange={(e) => setAdd({ ...add, access: e.target.value })} style={{ width: "auto" }} aria-label="Access"><option value="edit">Can edit</option><option value="view">View only</option></select>
          <button className="btn sm" disabled={busy || !add.userId} onClick={() => { save([...members, add]); setAdd({ userId: "", access: "edit" }); }}><UserPlus />Add</button>
        </div>
      )}
      {(me.admin || HOLDERS.test(me.role)) && (
        <div className="btn-row" style={{ marginTop: 10 }}>
          <button className="btn xs ghost" onClick={() => setHold(ctx.c.legalHold?.on ? "off" : "on")}><Lock />{ctx.c.legalHold?.on ? "Lift legal hold" : "Place legal hold"}</button>
        </div>
      )}
      <ErrorNote error={error} />
      {hold && (
        <Modal title={hold === "on" ? "Place legal hold" : "Lift legal hold"} onClose={() => setHold(null)}>
          <p className="small">{hold === "on" ? "A case on legal hold is never due for disposal under the retention policy, whatever its status." : "Once lifted, the normal retention period applies again."}</p>
          <label className="field">Reason (recorded in the audit log)<input autoFocus value={reason} onChange={(e) => setReason(e.target.value)} placeholder={hold === "on" ? "e.g. Appeal pending; civil claim notified" : "e.g. Appeal concluded"} /></label>
          <ErrorNote error={error} />
          <div className="modal-actions"><button className="btn" onClick={() => setHold(null)}>Cancel</button><button className="btn primary" disabled={busy || !reason.trim()} onClick={setHoldOn}>{hold === "on" ? "Place hold" : "Lift hold"}</button></div>
        </Modal>
      )}
    </section>
  );
}

function Stat({ n, label: l, tone, href }) {
  return (
    <a className={`stat ${tone && n ? `stat-${tone}` : ""}`} href={href}>
      <span className="stat-n">{n}</span>
      <span className="stat-l">{l}</span>
    </a>
  );
}

function Attn({ icon: I, tone, title, sub, children }) {
  return (
    <li>
      <span className={`attn-ic ${tone}`}><I aria-hidden /></span>
      <div>
        <div className="attn-title">{title}</div>
        {sub && <div className="attn-sub">{sub}</div>}
        {children}
      </div>
    </li>
  );
}

export default function Overview() {
  const ctx = useCase();
  const { c } = ctx;
  const base = `#/case/${c.id}`;
  const notProcessed = ctx.sources.filter((s) => !["processed", "duplicate"].includes(s.status));
  const pendingA = ctx.assertions.filter((a) => a.status === "unreviewed");
  const flagged = ctx.assertions.filter((a) => a.status === "flagged");
  const openCx = ctx.contradictions.filter((x) => x.disposition === "open");
  const disputed = ctx.events.filter((e) => e.state === "disputed");
  const pendingDq = ctx.disclosures.filter((d) => d.status === "pending_review" || d.status === "needs_supervisor");
  const missing = (c.expected || []).filter((x) => x.status === "missing");
  const days = (d) => Math.ceil((new Date(d) - new Date()) / 86400000);
  const nothing = !notProcessed.length && !missing.length && !disputed.length && !flagged.length && !pendingDq.length && !openCx.length;

  return (
    <>
      <PageHead eyebrow={c.mode === "prosecution" ? "Nyaya Prosecution" : "Nyaya Professional"} title={c.title}>
        <button className="btn" onClick={() => api.openHtml(`/api/cases/${c.id}/export/report`)}><FileText />Case report</button>
        <button className="btn" onClick={() => api.download(`/api/cases/${c.id}/export/ledger.csv`, `${c.caseNumber || c.id}-ledger.csv`)}><Download />Ledger</button>
        <button className="btn" onClick={() => api.download(`/api/cases/${c.id}/export/manifest.csv`, `${c.caseNumber || c.id}-manifest.csv`)}><Download />Manifest</button>
        <HistoryButton id={c.id} className="btn" title="Case details and board history" />
      </PageHead>
      {c.disposed && <Notice tone="warn" icon={Lock}>Disposed of under the retention policy on {fmtDate(c.disposedAt)} by {c.disposedBy}. The evidence and work in this case were deleted; the audit log remains.</Notice>}
      <div className="ov-meta" style={{ marginTop: -16, marginBottom: 28 }}>
        <span className="mono">{c.caseNumber}</span>
        {c.jurisdiction && <span><Landmark aria-hidden />{c.jurisdiction}</span>}
        {c.matterType && <span><Scale aria-hidden />{c.matterType}</span>}
        <span>{c.status}</span>
      </div>

      <div className="stats">
        <Stat n={ctx.sources.length} label="Sources received" href={`${base}/evidence`} />
        <Stat n={notProcessed.length} label="Not processed" tone="bad" href={`${base}/evidence`} />
        <Stat n={missing.length} label="Expected, not received" tone="warn" href={`${base}/evidence`} />
        <Stat n={pendingA.length + flagged.length} label="Assertions to review" tone="warn" href={`${base}/assertions`} />
        <Stat n={openCx.length} label="Open contradictions" tone="warn" href={`${base}/contradictions`} />
        {c.mode === "prosecution" && <Stat n={pendingDq.length} label="Disclosure items" tone="warn" href={`${base}/disclosures`} />}
      </div>

      <div className="grid-2">
        <section className="panel">
          <div className="panel-head"><h2>Needs attention</h2></div>
          <ul className="attn">
            {notProcessed.map((s) => (
              <Attn key={s.id} icon={CircleAlert} tone="bad" title={<button className="link plain" onClick={() => ctx.openSource(s.id)}>{s.name}</button>} sub={`${label(s.status)} · ${s.error ?? ""}`} />
            ))}
            {missing.map((x) => <Attn key={x.label} icon={FileQuestion} tone="warn" title={`Not yet received: ${x.label}`} sub={x.note} />)}
            {disputed.map((e) => <Attn key={e.id} icon={CalendarClock} tone="bad" title={<a href={`${base}/timeline`}>Disputed: {e.title}</a>} sub={e.note} />)}
            {openCx.slice(0, 4).map((x) => <Attn key={x.id} icon={GitCompareArrows} tone="warn" title={<a href={`${base}/contradictions`}>{label(x.category)}</a>} sub={x.description} />)}
            {flagged.map((a) => <Attn key={a.id} icon={Flag} tone="warn" title={a.text} sub={a.history.at(-1)?.note} />)}
            {pendingDq.map((d) => (
              <Attn key={d.id} icon={ShieldAlert} tone="info" title={`${label(d.concern)} — ${label(d.status).toLowerCase()}`} sub={d.note}>
                <div style={{ marginTop: 6 }}><Cite id={d.passageId} compact /></div>
              </Attn>
            ))}
            {nothing && <li className="muted">Nothing outstanding.</li>}
          </ul>
        </section>
        <div className="stack">
          <section className="panel">
            <div className="panel-head"><h2>Deadlines</h2></div>
            <ul className="kv">
              {(c.deadlines || []).slice().sort((a, b) => a.date.localeCompare(b.date)).map((d) => (
                <li key={d.label}><span>{d.label}</span><span className={days(d.date) < 14 && days(d.date) >= 0 ? "t-warn nowrap" : "muted nowrap"}>{new Date(d.date + "T12:00:00").toLocaleDateString(undefined, { month: "short", day: "numeric" })}{days(d.date) >= 0 ? ` · ${days(d.date)}d` : " · passed"}</span></li>
              ))}
              {!c.deadlines?.length && <li className="muted">No deadlines recorded.</li>}
            </ul>
          </section>
          <section className="panel">
            <div className="panel-head"><h2>Team</h2></div>
            {(c.team || []).map((t) => <div key={t.name} className="person"><Avatar name={t.name} /><div><strong>{t.name}</strong><span>{t.role}</span></div></div>)}
            {!c.team?.length && <p className="muted">No team recorded.</p>}
          </section>
          <Access />
          <section className="panel">
            <div className="panel-head"><h2>Case model</h2></div>
            <ul className="kv">
              <li><span>Addressable passages</span><span>{ctx.passages.length}</span></li>
              <li><span>Reviewed assertions</span><span>{ctx.assertions.filter((a) => ["accepted", "edited"].includes(a.status)).length}</span></li>
              <li><span>Timeline events</span><span>{ctx.events.length}{disputed.length ? ` · ${disputed.length} disputed` : ""}</span></li>
              <li><span>{c.mode === "prosecution" ? "Elements / issues" : "Issues"}</span><span>{ctx.issues.length}</span></li>
              <li><span className="muted">Opened</span><span className="muted">{fmtDate(c.createdAt)}</span></li>
            </ul>
          </section>
        </div>
      </div>
    </>
  );
}
