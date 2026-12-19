import React, { useCallback, useEffect, useRef, useState } from "react";
import { Camera, Check, Eye, ExternalLink, History, ImagePlus, ShieldCheck, ShieldAlert, Trash2, Upload, X } from "lucide-react";
import { api, getIdentity } from "../api.js";
import { ErrorNote, Modal, useAction, useCase } from "../ui.jsx";
import { isMinor, recordFor } from "../people.js";

// Photos on person cards. A photo is always cut by the server from an image
// or a video frame that is already a source in the case, and labelled with
// its kind. Nothing is matched automatically. Identifications on an
// unidentified card and photos of minors need an attorney's approval.
// Earlier photos are kept as the card's history.

export const PHOTO_KINDS = { evidence: "Evidence still", booking: "Booking photo", id: "ID photo", other: "Other photo" };
const IMAGE_EXT = /\.(jpe?g|png|webp|gif)$/i;
const VIDEO_EXT = /\.(mp4|webm|mov|m4v)$/i;
export const isUnidentified = (name) => /unidentified|unknown/i.test(name ?? "");
const mediaOf = (s) => (IMAGE_EXT.test(s.name) ? "image" : VIDEO_EXT.test(s.name) ? "video" : null);
const clock = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`;
const when = (iso) => (iso ? new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) : "");
export const photoUrl = (caseId, ph) => `/api/cases/${caseId}/photos/${ph.id}`;
const needsApproval = (person, kind, minor) => minor || (isUnidentified(person) && kind !== "evidence");

const photosOf = (ctx, name) => (ctx.c.photos ?? []).filter((p) => p.person === name);
// The photo shown on the card: approved and not taken off.
export function photoFor(ctx, name) {
  return photosOf(ctx, name).filter((p) => !p.archivedAt && (p.status ?? "approved") === "approved").at(-1) ?? null;
}
export function pendingFor(ctx, name) {
  return photosOf(ctx, name).filter((p) => !p.archivedAt && p.status === "pending").at(-1) ?? null;
}

// Whether photos are shown. Each person's choice is remembered in this
// browser; when the office hides photos by default, every new browser
// session starts with them hidden.
const KEY = "nyaya.board.photos";
export function usePhotosShown(ctx) {
  const officeHidden = !!(ctx.office?.settings?.photosHiddenByDefault ?? getIdentity().office?.settings?.photosHiddenByDefault);
  const read = () => {
    const v = (officeHidden ? sessionStorage : localStorage).getItem(KEY);
    return v ? v === "shown" : !officeHidden;
  };
  const [shown, setShown] = useState(read);
  useEffect(() => {
    const on = () => setShown(read());
    window.addEventListener("nyaya:photos", on);
    return () => window.removeEventListener("nyaya:photos", on);
  }, [officeHidden]); // eslint-disable-line react-hooks/exhaustive-deps
  const toggle = useCallback(() => {
    (officeHidden ? sessionStorage : localStorage).setItem(KEY, shown ? "hidden" : "shown");
    window.dispatchEvent(new Event("nyaya:photos"));
  }, [shown, officeHidden]);
  return [shown, toggle, officeHidden];
}

// A small round photo next to a person's name (Timeline, review tables).
// Sensitive photos are never shown this small; only on the board, blurred.
export function PersonAvatar({ name, size = 22 }) {
  const ctx = useCase();
  const [shown] = usePhotosShown(ctx);
  const ph = photoFor(ctx, name);
  if (!ph || !shown || ph.sensitive) return null;
  return <img className="person-avatar" src={photoUrl(ctx.c.id, ph)} alt="" title={`${name} · ${PHOTO_KINDS[ph.kind]}`} style={{ width: size, height: size }} draggable={false} />;
}

// A photo that may be blurred until someone chooses to look.
function Shot({ ph, alt, className = "", size }) {
  const ctx = useCase();
  const [reveal, setReveal] = useState(false);
  const blur = ph.sensitive && !reveal;
  return (
    <div className={`shot ${className} ${blur ? "blurred" : ""}`} style={size ? { width: size, height: size } : undefined}>
      <img src={photoUrl(ctx.c.id, ph)} alt={alt} draggable={false} />
      {blur && <button className="btn xs shot-reveal" onClick={() => setReveal(true)}><Eye />Show</button>}
    </div>
  );
}

function Provenance({ ph }) {
  const ctx = useCase();
  return (
    <div className="small">
      <strong>{PHOTO_KINDS[ph.kind]}</strong>
      {ph.minor && <span className="ptag-inline">Minor</span>}
      {ph.sensitive && !ph.minor && <span className="ptag-inline">Sensitive</span>}
      <div className="muted">From <button className="link plain" onClick={() => ctx.openSource(ph.sourceId)}>{ph.sourceName}</button>{ph.media === "video" && ph.frameAt != null ? ` at ${clock(ph.frameAt)}` : ""}</div>
      <div className={ph.checked === "browser" ? "t-warn" : "muted"}>
        {ph.checked === "browser"
          ? <><ShieldAlert className="ic-inline" />Frame captured by the browser; not checked by the server</>
          : ph.checked === "server" ? <><ShieldCheck className="ic-inline" />Cut by the server from the original</> : null}
      </div>
      <div className="muted">Added by {ph.by}, {when(ph.at)}</div>
      {ph.approvedBy && <div className="muted">Approved by {ph.approvedBy}{ph.approvedBy === ph.by ? " (attorney, when adding)" : ""}</div>}
      {ph.reason && <div style={{ marginTop: 4 }}>Reason: {ph.reason}</div>}
    </div>
  );
}

// The photo section of a person's inspector panel.
export function PersonPhotoPanel({ name, showPhotos }) {
  const ctx = useCase();
  const ph = photoFor(ctx, name);
  const pend = pendingFor(ctx, name);
  const history = photosOf(ctx, name).filter((p) => p.archivedAt).reverse();
  const lawyer = !!getIdentity().lawyer;
  const [picking, setPicking] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [rejecting, setRejecting] = useState("");
  const [rejectOpen, setRejectOpen] = useState(false);
  const { busy, error, run } = useAction();
  const remove = () => {
    if (!confirm(`Take the photo off ${name}'s card? It stays in the card's history, and the change is recorded in the audit log.`)) return;
    run(async () => { await api.del(photoUrl(ctx.c.id, ph)); await ctx.reload(); });
  };
  const decide = (decision, note) => run(async () => { await api.post(`${photoUrl(ctx.c.id, pend)}/${decision}`, { note }); setRejectOpen(false); setRejecting(""); await ctx.reload(); });
  return (
    <div>
      <h4>Photo</h4>
      {ph ? (
        <div className="person-photo">
          {showPhotos ? <Shot ph={ph} alt={`${PHOTO_KINDS[ph.kind]} of ${name}`} size={96} /> : <div className="person-photo-hidden">Photos hidden</div>}
          <Provenance ph={ph} />
        </div>
      ) : (
        <p className="small muted">No photo. You can add one cut from an image or video in this case, or upload one someone gave you.</p>
      )}
      {pend && (
        <div className="photo-pending">
          <div className="eyebrow">Waiting for an attorney's approval</div>
          <div className="person-photo">
            {showPhotos ? <Shot ph={pend} alt={`${PHOTO_KINDS[pend.kind]} submitted for ${name}`} size={72} /> : <div className="person-photo-hidden" style={{ width: 72, height: 72 }}>Photos hidden</div>}
            <Provenance ph={pend} />
          </div>
          {lawyer ? (
            <>
              <div className="btn-row" style={{ marginTop: 8 }}>
                <button className="btn xs primary" disabled={busy} onClick={() => decide("approve", "")}><Check />Approve</button>
                <button className="btn xs" disabled={busy} onClick={() => setRejectOpen(!rejectOpen)}><X />Turn down</button>
              </div>
              {rejectOpen && (
                <div className="mini-form" style={{ marginTop: 8 }}>
                  <textarea rows={2} value={rejecting} onChange={(e) => setRejecting(e.target.value)} placeholder="Why it is turned down" />
                  <button className="btn xs" disabled={busy || rejecting.trim().length < 5} onClick={() => decide("reject", rejecting)}>Turn down photo</button>
                </div>
              )}
            </>
          ) : <p className="small muted">{isUnidentified(name) ? "It says who this person is, so" : "It is a photo of a minor, so"} an attorney on the case must approve it before it shows on the card.</p>}
        </div>
      )}
      <div className="btn-row" style={{ marginTop: 8 }}>
        <button className="btn xs" disabled={busy} onClick={() => setPicking(true)}><ImagePlus />{ph ? "Change photo" : "Add photo"}</button>
        {ph && <button className="btn xs danger" disabled={busy} onClick={remove}><Trash2 />Take off card</button>}
        {history.length > 0 && <button className="btn xs" onClick={() => setShowHistory(!showHistory)}><History />History ({history.length})</button>}
      </div>
      <ErrorNote error={error} />
      {showHistory && (
        <ul className="photo-history">
          {history.map((h) => (
            <li key={h.id} className="person-photo">
              {showPhotos ? <Shot ph={h} alt="" size={56} /> : <div className="person-photo-hidden" style={{ width: 56, height: 56 }}>Hidden</div>}
              <div className="small">
                <Provenance ph={h} />
                <div className="t-warn">{{ replaced: "Replaced", removed: "Taken off the card", rejected: "Turned down" }[h.archivedWhy] ?? "Archived"} by {h.archivedBy}, {when(h.archivedAt)}{h.archivedNote ? `: ${h.archivedNote}` : ""}</div>
              </div>
            </li>
          ))}
        </ul>
      )}
      {picking && <PhotoPicker name={name} onClose={() => setPicking(false)} />}
    </div>
  );
}

// The crop square: drag to move, drag with two fingers (pinch) or use the
// slider to resize; arrow keys move it and + / - resize it from the keyboard.
function Cropper({ src, onReady, crop, setCrop, natural, setNatural, imgRef }) {
  const pointers = useRef(new Map());
  const gesture = useRef(null);
  const clampTo = useCallback((n, c) => {
    const s = Math.max(16, Math.min(Math.min(n.w, n.h), c.s));
    return { s, x: Math.round(Math.min(n.w - s, Math.max(0, c.x))), y: Math.round(Math.min(n.h - s, Math.max(0, c.y))) };
  }, []);
  const resizeBy = useCallback((f) => setCrop((c) => {
    const s = c.s * f;
    return clampTo(natural, { s, x: c.x + c.s / 2 - s / 2, y: c.y + c.s / 2 - s / 2 });
  }), [natural, clampTo, setCrop]);

  const onLoad = () => {
    const el = imgRef.current;
    const n = { w: el.naturalWidth, h: el.naturalHeight };
    setNatural(n);
    const s = Math.round(Math.min(n.w, n.h) * 0.5);
    setCrop({ x: Math.round((n.w - s) / 2), y: Math.round((n.h - s) / 2), s });
    onReady?.();
  };

  useEffect(() => {
    if (!natural) return undefined;
    const scale = () => natural.w / imgRef.current.getBoundingClientRect().width;
    const move = (e) => {
      if (!pointers.current.has(e.pointerId)) return;
      pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      const g = gesture.current;
      if (!g) return;
      if (pointers.current.size >= 2 && g.mode === "pinch") {
        const [a, b] = [...pointers.current.values()];
        const d = Math.hypot(a.x - b.x, a.y - b.y);
        const s = g.s * (d / g.d);
        setCrop(clampTo(natural, { s, x: g.cx - s / 2, y: g.cy - s / 2 }));
      } else if (g.mode === "drag") {
        const k = scale();
        setCrop((c) => clampTo(natural, { ...c, x: g.x + (e.clientX - g.sx) * k, y: g.y + (e.clientY - g.sy) * k }));
      }
    };
    const up = (e) => {
      pointers.current.delete(e.pointerId);
      if (pointers.current.size === 0) gesture.current = null;
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
    return () => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); window.removeEventListener("pointercancel", up); };
  }, [natural, clampTo, setCrop, imgRef]);

  const down = (e) => {
    e.preventDefault();
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.current.size === 2) {
      const [a, b] = [...pointers.current.values()];
      gesture.current = { mode: "pinch", d: Math.max(10, Math.hypot(a.x - b.x, a.y - b.y)), s: crop.s, cx: crop.x + crop.s / 2, cy: crop.y + crop.s / 2 };
    } else if (e.target.classList.contains("photo-square")) {
      gesture.current = { mode: "drag", sx: e.clientX, sy: e.clientY, x: crop.x, y: crop.y };
    }
  };

  const key = (e) => {
    const step = Math.max(2, Math.round(Math.min(natural.w, natural.h) * (e.shiftKey ? 0.1 : 0.02)));
    const moves = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
    if (moves[e.key]) { e.preventDefault(); setCrop((c) => clampTo(natural, { ...c, x: c.x + moves[e.key][0], y: c.y + moves[e.key][1] })); }
    if (["+", "="].includes(e.key)) { e.preventDefault(); resizeBy(1.08); }
    if (["-", "_"].includes(e.key)) { e.preventDefault(); resizeBy(1 / 1.08); }
  };

  const pct = natural && crop ? Math.round((crop.s / Math.min(natural.w, natural.h)) * 100) : 50;
  return (
    <div className="photo-crop">
      <div className="photo-stage" onPointerDown={natural ? down : undefined}>
        <img ref={imgRef} src={src} alt="" onLoad={onLoad} draggable={false} />
        {natural && crop && (
          <div className="photo-square" tabIndex={0} role="slider" aria-label="Crop area. Arrow keys move it, plus and minus resize it."
            aria-valuetext={`${pct}% of the picture`} onKeyDown={key} onWheel={(e) => resizeBy(e.deltaY < 0 ? 1.06 : 1 / 1.06)}
            style={{ left: `${(crop.x / natural.w) * 100}%`, top: `${(crop.y / natural.h) * 100}%`, width: `${(crop.s / natural.w) * 100}%`, height: `${(crop.s / natural.h) * 100}%` }} />
        )}
      </div>
      {natural && (
        <>
          <label className="field">Crop size<input type="range" min="10" max="100" value={pct} onChange={(e) => {
            const s = (Math.min(natural.w, natural.h) * Number(e.target.value)) / 100;
            setCrop((c) => clampTo(natural, { s, x: c.x + c.s / 2 - s / 2, y: c.y + c.s / 2 - s / 2 }));
          }} /></label>
          <p className="tiny muted">Drag the square, or pinch with two fingers. With the keyboard: arrow keys move it (Shift for bigger steps), + and − resize it.</p>
        </>
      )}
    </div>
  );
}

function PhotoPicker({ name, onClose }) {
  const ctx = useCase();
  const unknown = isUnidentified(name);
  const lawyer = !!getIdentity().lawyer;
  const choices = ctx.sources.filter((s) => s.status !== "retracted" && mediaOf(s));
  const [source, setSource] = useState(null);
  const [frame, setFrame] = useState(null); // { url, at } for a video frame
  const [crop, setCrop] = useState(null); // natural pixels { x, y, s }
  const [natural, setNatural] = useState(null);
  const [kind, setKind] = useState("evidence");
  const [reason, setReason] = useState("");
  // A person whose record shows they are a minor always gets minor handling.
  const recMinor = isMinor(recordFor(ctx.c.people, name), ctx.events);
  const [minorTick, setMinor] = useState(false);
  const minor = recMinor || minorTick;
  const [sensitive, setSensitive] = useState(false);
  const imgRef = useRef(null);
  const videoRef = useRef(null);
  const { busy, error, run } = useAction();
  const media = source ? mediaOf(source) : null;
  const imgSrc = media === "image" ? `/api/sources/${source.id}/original` : frame?.url;
  const needReason = unknown && kind !== "evidence";
  const approval = needsApproval(name, kind, minor);

  const pick = (s) => { setSource(s); setFrame(null); setCrop(null); setNatural(null); };

  const grabFrame = () => {
    const v = videoRef.current;
    if (!v?.videoWidth) return;
    v.pause();
    const c = document.createElement("canvas");
    c.width = v.videoWidth;
    c.height = v.videoHeight;
    c.getContext("2d").drawImage(v, 0, 0);
    setCrop(null);
    setNatural(null);
    setFrame({ url: c.toDataURL("image/jpeg", 0.92), at: v.currentTime });
  };

  // The server cuts the photo from the original itself; for a video it takes
  // the frame with ffmpeg, and uses the browser's frame only if it cannot.
  const save = () => run(async () => {
    await api.post(`/api/cases/${ctx.c.id}/photos`, {
      person: name, sourceId: source.id, kind, reason, minor, sensitive: sensitive || minor,
      crop: { x: crop.x, y: crop.y, w: crop.s, h: crop.s }, frameAt: frame?.at ?? null, frame: frame?.url ?? null,
    });
    await ctx.reload();
    onClose();
  });

  return (
    <Modal title={`Photo for ${name}`} onClose={onClose} wide>
      {!source && (
        <>
          <p className="small muted">Choose an image or video from this case. The photo links back to it, and opening the original is recorded like any other view of the evidence.</p>
          {choices.length === 0 && <p className="small">This case has no images or videos yet. Upload one below, or add it under Evidence.</p>}
          <ul className="photo-sources">
            {choices.map((s) => (
              <li key={s.id}><button className="btn sm" onClick={() => pick(s)}>{mediaOf(s) === "video" ? <Camera /> : <ImagePlus />}{s.name}</button><span className="tiny muted"> {s.custodian}</span></li>
            ))}
          </ul>
          <UploadPhoto onUploaded={pick} />
        </>
      )}
      {source && (
        <>
          <div className="row" style={{ justifyContent: "space-between", marginBottom: 8 }}>
            <span className="small">From <strong>{source.name}</strong>{frame ? ` at ${clock(frame.at)}` : ""}</span>
            <span className="row">
              <button className="btn xs" onClick={() => ctx.openSource(source.id)}><ExternalLink />Open source</button>
              <button className="btn xs" onClick={() => pick(null)}>Choose another</button>
            </span>
          </div>
          {media === "video" && !frame && (
            <div>
              <video ref={videoRef} className="photo-video" src={`/api/sources/${source.id}/original`} controls preload="metadata" />
              <p className="small muted">Play or drag to the moment that shows the person, then use that frame.</p>
              <button className="btn sm" onClick={grabFrame}><Camera />Use this frame</button>
            </div>
          )}
          {imgSrc && <Cropper src={imgSrc} crop={crop} setCrop={setCrop} natural={natural} setNatural={setNatural} imgRef={imgRef} />}
          {media === "video" && frame && <button className="btn xs" style={{ marginBottom: 10 }} onClick={() => setFrame(null)}>Pick another frame</button>}
          <label className="field">What kind of photo is this?
            <select value={kind} onChange={(e) => setKind(e.target.value)}>
              {Object.entries(PHOTO_KINDS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
            </select>
          </label>
          <label className="row small" style={{ margin: "8px 0" }}><input type="checkbox" checked={minor} disabled={recMinor} onChange={(e) => setMinor(e.target.checked)} />This person is a minor (the photo stays blurred and needs an attorney's approval){recMinor ? ". Set from the date of birth in their person record." : ""}</label>
          <label className="row small" style={{ margin: "8px 0" }}><input type="checkbox" checked={sensitive || minor} disabled={minor} onChange={(e) => setSensitive(e.target.checked)} />Sensitive: keep it blurred until someone chooses to look (for example a victim)</label>
          <label className="field">{needReason ? "Why is this photo on an unidentified person's card? (required)" : "Note (optional)"}
            <textarea rows={2} value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)}
              placeholder={needReason ? "e.g. identified by witness S. Okafor in a photo lineup on 3/16" : ""} />
          </label>
          {needReason && <p className="small t-bad">Putting a booking, ID or other photo on this card says who the person is. Showing it to a witness before an identification procedure can taint that identification.</p>}
          {approval && <p className="small t-warn">{lawyer ? "As an attorney, your adding it counts as the approval, and it is recorded as such." : "An attorney on the case must approve it before it shows on the card."}</p>}
          <ErrorNote error={error} />
          <div className="modal-actions">
            <button className="btn" onClick={onClose}>Cancel</button>
            <button className="btn primary" disabled={busy || !crop || (needReason && reason.trim().length < 10)} onClick={save}>{busy ? "Saving…" : approval && !lawyer ? "Send for approval" : "Save photo"}</button>
          </div>
        </>
      )}
    </Modal>
  );
}

// A photo someone gave the office (a booking photo from records, a picture
// from a witness or family). It is added to the case as evidence first, with
// who provided it, so the card can link to it like any other source. The
// upload goes through the same checks as the Evidence page (virus scan,
// fingerprint, audit log).
function UploadPhoto({ onUploaded }) {
  const ctx = useCase();
  const [file, setFile] = useState(null);
  const [custodian, setCustodian] = useState("");
  const [origin, setOrigin] = useState("");
  const { busy, error, run } = useAction();
  const okFile = file && IMAGE_EXT.test(file.name);
  const send = () => run(async () => {
    const form = new FormData();
    form.append("files", file);
    form.append("kind", "media");
    form.append("custodian", custodian.trim());
    form.append("origin", origin.trim() || "Photo provided to the office");
    const [src] = await api.upload(`/api/cases/${ctx.c.id}/sources`, form);
    const all = src.status === "duplicate" ? (await api.get(`/api/cases/${ctx.c.id}`)).sources : [];
    await ctx.reload();
    // The same file was already in the case: use that source.
    const use = src.status === "duplicate" && src.duplicateOf ? (all.find((s) => s.id === src.duplicateOf) ?? src) : src;
    onUploaded(use);
  });
  return (
    <div className="photo-upload">
      <h4>Or upload a photo someone gave you</h4>
      <p className="small muted">It is added to this case's evidence with who provided it, checked for viruses and recorded in the audit log, then you crop it here.</p>
      <label className="field">Photo<input type="file" accept="image/jpeg,image/png,image/webp,image/gif" onChange={(e) => setFile(e.target.files?.[0] ?? null)} /></label>
      {file && !okFile && <p className="small t-bad">Choose a JPEG, PNG, WebP or GIF image.</p>}
      <label className="field">Who gave it to you or where it came from (required)<input value={custodian} maxLength={200} onChange={(e) => setCustodian(e.target.value)} placeholder="e.g. Riverbend PD Records, or Maria Hale (victim's sister)" /></label>
      <label className="field">How you received it (optional)<input value={origin} maxLength={200} onChange={(e) => setOrigin(e.target.value)} placeholder="e.g. Emailed by Det. Ruiz on 3/16" /></label>
      <ErrorNote error={error} />
      <button className="btn sm" disabled={busy || !okFile || custodian.trim().length < 2} onClick={send}><Upload />{busy ? "Uploading…" : "Upload and crop"}</button>
    </div>
  );
}
