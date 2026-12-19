import React, { useMemo, useState } from "react";
import { Check, Pencil, Plus, Trash2, UserCheck, UserPlus, X } from "lucide-react";
import { api, getIdentity } from "../api.js";
import { ErrorNote, useAction, useCase } from "../ui.jsx";
import { ROLES, ageOn, caseDate, isMinor, isUnidentified, liveRecords, recordFor } from "../people.js";

// The person-record part of a person card's panel on the board. A record
// joins the names the sources use for one person, says what part they play
// and, when known, their date of birth (so Nyaya knows who is a minor).
// Identifying an unidentified person is per event and needs an attorney's
// approval; the server enforces this.

const when = (iso) => (iso ? new Date(iso).toLocaleDateString() : "");

// Names the sources use for people in this case.
function namesOnCase(ctx) {
  const out = new Set();
  for (const e of ctx.events) if (e.state !== "rejected") for (const a of e.actors ?? []) out.add(a);
  for (const a of ctx.assertions) if (a.status !== "rejected" && a.attributedTo) out.add(a.attributedTo);
  return [...out].sort();
}

export function PersonRecordPanel({ n }) {
  if (n.record) return <RecordDetails rec={n.record} />;
  if (isUnidentified(n.name)) return <Identify label={n.name} />;
  return <CreateRecord name={n.name} />;
}

function RecordForm({ init, onSave, onCancel, busy, saveLabel }) {
  const [f, setF] = useState({ name: init.name ?? "", role: init.role ?? "", dob: init.dob ?? "", notes: init.notes ?? "" });
  return (
    <div className="mini-form">
      <label className="field">Name<input value={f.name} maxLength={120} onChange={(e) => setF({ ...f, name: e.target.value })} /></label>
      <label className="field">Role in the case
        <select value={f.role} onChange={(e) => setF({ ...f, role: e.target.value })}>
          <option value="">Not set</option>
          {Object.entries(ROLES).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
        </select>
      </label>
      <label className="field">Date of birth (optional)<input type="date" value={f.dob} max={new Date().toISOString().slice(0, 10)} onChange={(e) => setF({ ...f, dob: e.target.value })} /></label>
      <p className="tiny muted">Used to tell whether the person is a minor; photos of minors stay blurred and need an attorney's approval. The audit log records that it changed, not the date.</p>
      <label className="field">Notes (optional)<textarea rows={2} maxLength={1000} value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} /></label>
      <div className="btn-row">
        <button className="btn xs primary" disabled={busy || f.name.trim().length < 2} onClick={() => onSave(f)}>{saveLabel}</button>
        <button className="btn xs" onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
}

function CreateRecord({ name }) {
  const ctx = useCase();
  const [open, setOpen] = useState(false);
  const { busy, error, run } = useAction();
  const save = (f) => run(async () => {
    await api.post(`/api/cases/${ctx.c.id}/people`, { ...f, aliases: f.name.trim() === name ? [] : [name] });
    await ctx.reload();
    setOpen(false);
  });
  return (
    <div>
      <h4>Person record</h4>
      {!open ? (
        <>
          <p className="small muted">No record yet. A record joins the names the sources use for this person (for example “D. Reyes” and “Officer Reyes”), and holds their role and date of birth.</p>
          <button className="btn xs" onClick={() => setOpen(true)}><UserPlus />Make a person record</button>
        </>
      ) : <RecordForm init={{ name }} busy={busy} saveLabel="Create record" onSave={save} onCancel={() => setOpen(false)} />}
      <ErrorNote error={error} />
    </div>
  );
}

function RecordDetails({ rec }) {
  const ctx = useCase();
  const lawyer = !!getIdentity().lawyer;
  const [editing, setEditing] = useState(false);
  const [alias, setAlias] = useState("");
  const { busy, error, run } = useAction();
  const minor = isMinor(rec, ctx.events);
  const age = rec.dob ? ageOn(rec.dob, caseDate(ctx.events)) : null;
  const base = `/api/cases/${ctx.c.id}/people/${rec.id}`;
  const patch = (body) => run(async () => { await api.patch(base, body); await ctx.reload(); setEditing(false); });
  const taken = new Set(liveRecords(ctx.c.people).flatMap((p) => [p.name, ...(p.aliases ?? [])]));
  const candidates = namesOnCase(ctx).filter((x) => !isUnidentified(x) && !taken.has(x));
  const idns = (rec.identifications ?? []).filter((i) => !i.archivedAt);
  const evTitle = (id) => ctx.events.find((e) => e.id === id)?.title ?? id;
  const decide = (i, decision) => {
    const note = decision === "approve" ? "" : prompt(decision === "reject" ? "Why is this identification turned down?" : "Why is this identification withdrawn?");
    if (note === null) return;
    run(async () => { await api.post(`${base}/identifications/${i.id}/${decision}`, { note }); await ctx.reload(); });
  };
  const removeRecord = () => {
    if (!confirm(`Remove the person record for ${rec.name}? The names go back to separate cards. The record stays in the audit log.`)) return;
    run(async () => { await api.del(base); await ctx.reload(); });
  };

  if (editing) {
    return (
      <div>
        <h4>Person record</h4>
        <RecordForm init={rec} busy={busy} saveLabel="Save" onSave={(f) => patch(f)} onCancel={() => setEditing(false)} />
        <ErrorNote error={error} />
      </div>
    );
  }
  return (
    <div className="person-record">
      <h4>Person record</h4>
      <dl className="person-facts small">
        <dt>Role</dt><dd>{rec.role ? ROLES[rec.role] : <span className="muted">Not set</span>}</dd>
        <dt>Born</dt><dd>{rec.dob ? <>{rec.dob}{age != null && <span className="muted"> · {age} at the time of the events</span>}{minor && <span className="ptag-inline">Minor</span>}</> : <span className="muted">Not recorded</span>}</dd>
        {rec.notes && <><dt>Notes</dt><dd>{rec.notes}</dd></>}
      </dl>
      <div className="small" style={{ marginTop: 8 }}>
        <strong>Also called</strong>
        <div className="alias-list">
          {(rec.aliases ?? []).map((a) => (
            <span key={a} className="alias">{a}<button aria-label={`Remove the name ${a}`} disabled={busy} onClick={() => patch({ aliases: rec.aliases.filter((x) => x !== a) })}><X /></button></span>
          ))}
          {!(rec.aliases ?? []).length && <span className="muted">No other names</span>}
        </div>
        {candidates.length > 0 && (
          <div className="row" style={{ marginTop: 6 }}>
            <select aria-label="Name to add" value={alias} onChange={(e) => setAlias(e.target.value)}>
              <option value="">Add a name the sources use…</option>
              {candidates.map((x) => <option key={x} value={x}>{x}</option>)}
            </select>
            <button className="btn xs" disabled={busy || !alias} onClick={() => { patch({ aliases: [...(rec.aliases ?? []), alias] }); setAlias(""); }}><Plus />Add</button>
          </div>
        )}
      </div>
      {idns.length > 0 && (
        <div className="small" style={{ marginTop: 10 }}>
          <strong>Identified as this person</strong>
          <ul className="idn-list">
            {idns.map((i) => (
              <li key={i.id} className={i.status === "pending" ? "pending" : ""}>
                <div><b>{i.label}</b> in {i.eventIds.length} event{i.eventIds.length === 1 ? "" : "s"}: {i.eventIds.map(evTitle).join("; ")}</div>
                <div className="muted">How: {i.reason}</div>
                <div className="muted">By {i.by}, {when(i.at)}{i.approvedBy ? ` · approved by ${i.approvedBy}` : ""}</div>
                {i.status === "pending" && <div className="t-warn">Waiting for an attorney's approval</div>}
                <div className="btn-row" style={{ marginTop: 4 }}>
                  {i.status === "pending" && lawyer && <button className="btn xs primary" disabled={busy} onClick={() => decide(i, "approve")}><Check />Approve</button>}
                  {i.status === "pending" && lawyer && <button className="btn xs" disabled={busy} onClick={() => decide(i, "reject")}><X />Turn down</button>}
                  <button className="btn xs" disabled={busy} onClick={() => decide(i, "withdraw")}>Withdraw</button>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
      <div className="btn-row" style={{ marginTop: 8 }}>
        <button className="btn xs" onClick={() => setEditing(true)}><Pencil />Edit</button>
        <button className="btn xs danger" disabled={busy} onClick={removeRecord}><Trash2 />Remove record</button>
      </div>
      <ErrorNote error={error} />
    </div>
  );
}

// "In these events, the unidentified man is <person>."
function Identify({ label }) {
  const ctx = useCase();
  const lawyer = !!getIdentity().lawyer;
  const records = liveRecords(ctx.c.people);
  const [open, setOpen] = useState(false);
  const [who, setWho] = useState(records[0]?.id ?? "new");
  const [newName, setNewName] = useState("");
  const [reason, setReason] = useState("");
  const { busy, error, run } = useAction();
  // Events that name this label and are not yet identified.
  const events = useMemo(() => {
    const done = new Set(records.flatMap((p) => (p.identifications ?? []).filter((i) => !i.archivedAt && i.status !== "rejected" && i.label === label).flatMap((i) => i.eventIds)));
    return ctx.events.filter((e) => e.state !== "rejected" && (e.actors ?? []).includes(label) && !done.has(e.id));
  }, [ctx.events, records, label]);
  const [picked, setPicked] = useState(() => new Set());
  const toggle = (id) => setPicked((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const pending = records.flatMap((p) => (p.identifications ?? []).filter((i) => !i.archivedAt && i.status === "pending" && i.label === label).map((i) => ({ ...i, rec: p })));
  const decide = (i, decision) => {
    const note = decision === "approve" ? "" : prompt(decision === "reject" ? "Why is this identification turned down?" : "Why is this identification withdrawn?");
    if (note === null) return;
    run(async () => { await api.post(`/api/cases/${ctx.c.id}/people/${i.rec.id}/identifications/${i.id}/${decision}`, { note }); await ctx.reload(); });
  };
  const ready = picked.size > 0 && reason.trim().length >= 10 && (who !== "new" || newName.trim().length >= 2);
  const submit = () => run(async () => {
    let pid = who;
    if (who === "new") {
      const existing = recordFor(ctx.c.people, newName.trim());
      pid = existing ? existing.id : (await api.post(`/api/cases/${ctx.c.id}/people`, { name: newName.trim() })).id;
    }
    await api.post(`/api/cases/${ctx.c.id}/people/${pid}/identifications`, { label, eventIds: [...picked], reason });
    await ctx.reload();
    setOpen(false);
  });
  return (
    <div>
      <h4>Who is this?</h4>
      {pending.map((i) => (
        <div key={i.id} className="photo-pending small" style={{ marginBottom: 8 }}>
          <div className="eyebrow">Identification waiting for an attorney's approval</div>
          <div><b>{i.rec.name}</b> in {i.eventIds.length} event{i.eventIds.length === 1 ? "" : "s"}</div>
          <div className="muted">How: {i.reason}</div>
          <div className="muted">By {i.by}</div>
          <div className="btn-row" style={{ marginTop: 6 }}>
            {lawyer && <button className="btn xs primary" disabled={busy} onClick={() => decide(i, "approve")}><Check />Approve</button>}
            {lawyer && <button className="btn xs" disabled={busy} onClick={() => decide(i, "reject")}><X />Turn down</button>}
            <button className="btn xs" disabled={busy} onClick={() => decide(i, "withdraw")}>Withdraw</button>
          </div>
        </div>
      ))}
      {!open ? (
        <>
          <p className="small muted">“{label}” may be different people in different events. You can say who it is in the events you choose.{events.length === 0 ? " Every event naming this label is already identified." : ""}</p>
          {events.length > 0 && <button className="btn xs" onClick={() => setOpen(true)}><UserCheck />Identify this person</button>}
        </>
      ) : (
        <div className="mini-form">
          <label className="field">This is
            <select value={who} onChange={(e) => setWho(e.target.value)}>
              {records.map((p) => <option key={p.id} value={p.id}>{p.name}{p.role ? ` (${ROLES[p.role]})` : ""}</option>)}
              <option value="new">Someone else…</option>
            </select>
          </label>
          {who === "new" && <label className="field">Name<input value={newName} maxLength={120} onChange={(e) => setNewName(e.target.value)} placeholder="e.g. Marcus Hale" /></label>}
          <fieldset className="idn-events">
            <legend className="small">In these events</legend>
            {events.map((e) => (
              <label key={e.id} className="row small"><input type="checkbox" checked={picked.has(e.id)} onChange={() => toggle(e.id)} />{e.time ? `${e.time} · ` : ""}{e.title}</label>
            ))}
          </fieldset>
          <label className="field">How was the person identified? (required)
            <textarea rows={2} maxLength={1000} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. S. Okafor picked him from a six-person photo lineup on 3/16 (lineup form in Evidence)" />
          </label>
          <p className="small t-warn">{lawyer ? "As an attorney, your adding it counts as the approval, and it is recorded as such." : "An attorney on the case must approve it before the board joins these events to the person."}</p>
          <div className="btn-row">
            <button className="btn xs primary" disabled={busy || !ready} onClick={submit}>{lawyer ? "Identify" : "Send for approval"}</button>
            <button className="btn xs" onClick={() => setOpen(false)}>Cancel</button>
          </div>
        </div>
      )}
      <ErrorNote error={error} />
    </div>
  );
}
