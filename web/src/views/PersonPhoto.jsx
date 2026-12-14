import React, { useEffect, useRef, useState } from "react";
import { Camera, ExternalLink, ImagePlus, Trash2, Upload } from "lucide-react";
import { api } from "../api.js";
import { ErrorNote, Modal, useAction, useCase } from "../ui.jsx";

// Photos on person cards. A photo is always cropped from an image or a video
// frame that is already a source in the case, and labelled with its kind.
// Nothing is matched automatically; the server records who added what.

export const PHOTO_KINDS = { evidence: "Evidence still", booking: "Booking photo", id: "ID photo", other: "Other photo" };
const IMAGE_EXT = /\.(jpe?g|png|webp|gif)$/i;
const VIDEO_EXT = /\.(mp4|webm|mov|m4v)$/i;
export const isUnidentified = (name) => /unidentified|unknown/i.test(name ?? "");
const mediaOf = (s) => (IMAGE_EXT.test(s.name) ? "image" : VIDEO_EXT.test(s.name) ? "video" : null);
const clock = (t) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`;
export const photoUrl = (caseId, ph) => `/api/cases/${caseId}/photos/${ph.id}`;

export function photoFor(ctx, name) {
  return (ctx.c.photos ?? []).find((p) => p.person === name) ?? null;
}

// The photo section of a person's inspector panel.
export function PersonPhotoPanel({ name, showPhotos }) {
  const ctx = useCase();
  const ph = photoFor(ctx, name);
  const [picking, setPicking] = useState(false);
  const { busy, error, run } = useAction();
  const remove = () => {
    if (!confirm(`Remove the photo from ${name}'s card? The removal is recorded in the audit log.`)) return;
    run(async () => { await api.del(photoUrl(ctx.c.id, ph)); await ctx.reload(); });
  };
  return (
    <div>
      <h4>Photo</h4>
      {ph ? (
        <div className="person-photo">
          {showPhotos ? <img src={photoUrl(ctx.c.id, ph)} alt={`${PHOTO_KINDS[ph.kind]} of ${name}`} /> : <div className="person-photo-hidden">Photos hidden</div>}
          <div className="small">
            <strong>{PHOTO_KINDS[ph.kind]}</strong>
            <div className="muted">From <button className="link plain" onClick={() => ctx.openSource(ph.sourceId)}>{ph.sourceName}</button>{ph.media === "video" && ph.frameAt != null ? ` at ${clock(ph.frameAt)}` : ""}</div>
            <div className="muted">Added by {ph.by}, {new Date(ph.at).toLocaleDateString()}</div>
            {ph.reason && <div style={{ marginTop: 4 }}>Reason: {ph.reason}</div>}
          </div>
        </div>
      ) : (
        <p className="small muted">No photo. You can add one cropped from an image or video in this case.</p>
      )}
      <div className="btn-row" style={{ marginTop: 8 }}>
        <button className="btn xs" disabled={busy} onClick={() => setPicking(true)}><ImagePlus />{ph ? "Change photo" : "Add photo"}</button>
        {ph && <button className="btn xs danger" disabled={busy} onClick={remove}><Trash2 />Remove</button>}
      </div>
      <ErrorNote error={error} />
      {picking && <PhotoPicker name={name} onClose={() => setPicking(false)} />}
    </div>
  );
}

function PhotoPicker({ name, onClose }) {
  const ctx = useCase();
  const unknown = isUnidentified(name);
  const choices = ctx.sources.filter((s) => s.status !== "retracted" && mediaOf(s));
  const [source, setSource] = useState(null);
  const [frame, setFrame] = useState(null); // { url, at } for a video frame
  const [crop, setCrop] = useState(null); // natural pixels { x, y, s }
  const [natural, setNatural] = useState(null);
  const [kind, setKind] = useState("evidence");
  const [reason, setReason] = useState("");
  const imgRef = useRef(null);
  const videoRef = useRef(null);
  const drag = useRef(null);
  const { busy, error, run } = useAction();
  const media = source ? mediaOf(source) : null;
  const imgSrc = media === "image" ? `/api/sources/${source.id}/original` : frame?.url;
  const needReason = unknown && kind !== "evidence";

  const pick = (s) => { setSource(s); setFrame(null); setCrop(null); setNatural(null); };

  const onImgLoad = () => {
    const el = imgRef.current;
    const n = { w: el.naturalWidth, h: el.naturalHeight };
    setNatural(n);
    const s = Math.round(Math.min(n.w, n.h) * 0.5);
    setCrop({ x: Math.round((n.w - s) / 2), y: Math.round((n.h - s) / 2), s });
  };

  const grabFrame = () => {
    const v = videoRef.current;
    if (!v?.videoWidth) return;
    const c = document.createElement("canvas");
    c.width = v.videoWidth;
    c.height = v.videoHeight;
    c.getContext("2d").drawImage(v, 0, 0);
    setCrop(null);
    setNatural(null);
    setFrame({ url: c.toDataURL("image/png"), at: v.currentTime });
  };

  // Move the crop square by dragging it.
  useEffect(() => {
    const move = (e) => {
      const d = drag.current;
      if (!d || !natural) return;
      const k = natural.w / imgRef.current.getBoundingClientRect().width;
      setCrop((c) => ({ ...c, x: Math.round(Math.min(natural.w - c.s, Math.max(0, d.x + (e.clientX - d.sx) * k))), y: Math.round(Math.min(natural.h - c.s, Math.max(0, d.y + (e.clientY - d.sy) * k))) }));
    };
    const up = () => { drag.current = null; };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    return () => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); };
  }, [natural]);

  const resize = (pct) => {
    const max = Math.min(natural.w, natural.h);
    setCrop((c) => {
      const s = Math.max(16, Math.round((max * pct) / 100));
      const cx = c.x + c.s / 2;
      const cy = c.y + c.s / 2;
      return { s, x: Math.round(Math.min(natural.w - s, Math.max(0, cx - s / 2))), y: Math.round(Math.min(natural.h - s, Math.max(0, cy - s / 2))) };
    });
  };

  const save = () => run(async () => {
    const c = document.createElement("canvas");
    c.width = 320;
    c.height = 320;
    c.getContext("2d").drawImage(imgRef.current, crop.x, crop.y, crop.s, crop.s, 0, 0, 320, 320);
    const image = c.toDataURL("image/jpeg", 0.88);
    await api.post(`/api/cases/${ctx.c.id}/photos`, { person: name, sourceId: source.id, kind, reason, image, crop: { x: crop.x, y: crop.y, w: crop.s, h: crop.s }, frameAt: frame?.at ?? null });
    await ctx.reload();
    onClose();
  });

  const pct = natural && crop ? Math.round((crop.s / Math.min(natural.w, natural.h)) * 100) : 50;
  return (
    <Modal title={`Photo for ${name}`} onClose={onClose} wide>
      {!source && (
        <>
          <p className="small muted">Choose an image or video from this case. The photo links back to it, and opening the original is recorded like any other view of the evidence.</p>
          {choices.length === 0 && <p className="small">This case has no images or videos yet. Add one under Evidence first.</p>}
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
              <p className="small muted">Pause on the moment that shows the person, then use that frame.</p>
              <button className="btn sm" onClick={grabFrame}><Camera />Use this frame</button>
            </div>
          )}
          {imgSrc && (
            <div className="photo-crop">
              <div className="photo-stage">
                <img ref={imgRef} src={imgSrc} alt="" onLoad={onImgLoad} draggable={false} />
                {natural && crop && (
                  <div className="photo-square" onPointerDown={(e) => { e.preventDefault(); drag.current = { sx: e.clientX, sy: e.clientY, x: crop.x, y: crop.y }; }}
                    style={{ left: `${(crop.x / natural.w) * 100}%`, top: `${(crop.y / natural.h) * 100}%`, width: `${(crop.s / natural.w) * 100}%`, height: `${(crop.s / natural.h) * 100}%` }} />
                )}
              </div>
              {natural && (
                <label className="field">Crop size<input type="range" min="10" max="100" value={pct} onChange={(e) => resize(Number(e.target.value))} /></label>
              )}
              {media === "video" && <button className="btn xs" onClick={() => setFrame(null)}>Pick another frame</button>}
            </div>
          )}
          <label className="field">What kind of photo is this?
            <select value={kind} onChange={(e) => setKind(e.target.value)}>
              {Object.entries(PHOTO_KINDS).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
            </select>
          </label>
          <label className="field">{needReason ? "Why is this photo on an unidentified person's card? (required)" : "Note (optional)"}
            <textarea rows={2} value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)}
              placeholder={needReason ? "e.g. identified by witness S. Okafor in a photo lineup on 3/16" : ""} />
          </label>
          {needReason && <p className="small t-bad">Putting a booking, ID or other photo on this card says who the person is. Showing it to a witness before an identification procedure can taint that identification.</p>}
          <ErrorNote error={error} />
          <div className="modal-actions">
            <button className="btn" onClick={onClose}>Cancel</button>
            <button className="btn primary" disabled={busy || !crop || (needReason && reason.trim().length < 10)} onClick={save}>Save photo</button>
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
