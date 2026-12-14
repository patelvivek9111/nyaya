// Photos on person cards (investigation board).
//
// Rules:
// - A photo always comes from the case record: a crop of an image or a frame
//   of a video that is a source in the same case. The card links back to it.
// - Every photo is labelled with what kind of picture it is, so a booking or
//   ID photo is never mistaken for what a witness or camera recorded.
// - Nothing is matched automatically. Putting a booking, ID or other photo on
//   an "Unidentified" card is an identification, so it needs a written
//   reason, which goes into the audit log.
// - The cropped picture is stored encrypted like evidence files, only people
//   with access to the case can see it, and it is deleted with the case.

import crypto from "node:crypto";
import path from "node:path";

export const PHOTO_KINDS = {
  evidence: "Evidence still",
  booking: "Booking photo",
  id: "ID photo",
  other: "Other photo",
};

export const IMAGE_EXT = [".jpg", ".jpeg", ".png", ".webp", ".gif"];
export const VIDEO_EXT = [".mp4", ".webm", ".mov", ".m4v"];
export const MAX_PHOTO_BYTES = 400 * 1024;

const bad = (msg) => Object.assign(new Error(msg), { status: 400 });

export const isUnidentified = (name) => /unidentified|unknown/i.test(String(name ?? ""));

export function photoSourceKind(source) {
  const ext = path.extname(source?.name ?? "").toLowerCase();
  if (IMAGE_EXT.includes(ext)) return "image";
  if (VIDEO_EXT.includes(ext)) return "video";
  return null;
}

// Names that appear as people on the board: event actors and the people
// statements are attributed to.
export function peopleInCase(events, assertions) {
  const out = new Set();
  for (const e of events) if (e.state !== "rejected") for (const a of e.actors ?? []) out.add(a);
  for (const a of assertions) if (a.status !== "rejected" && a.attributedTo) out.add(a.attributedTo);
  return out;
}

// The picture itself: a JPEG data URL made by the browser from the crop.
export function decodeJpeg(dataUrl) {
  const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl ?? ""));
  if (!m) throw bad("The photo must be a JPEG image.");
  const buf = Buffer.from(m[1], "base64");
  if (buf.length < 100 || buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) throw bad("The photo must be a JPEG image.");
  if (buf.length > MAX_PHOTO_BYTES) throw bad("The photo is too large. Crop it smaller.");
  return buf;
}

const num = (v, min, max) => Number.isFinite(v) && v >= min && v <= max;

// Checks a request to put a photo on a person card and returns the record to
// store (without the file name, which the caller sets).
export function checkPhotoRequest(body, { source, caseId, people }) {
  const b = body && typeof body === "object" ? body : {};
  const person = String(b.person ?? "").trim();
  if (!person || !people.has(person)) throw bad("That person is not on this case's board.");
  if (!source || source.caseId !== caseId) throw bad("Choose an image or video from this case's sources.");
  if (source.status === "retracted") throw bad("That source was withdrawn. Choose another.");
  const media = photoSourceKind(source);
  if (!media) throw bad("Only images and videos can be used for a photo.");
  const kind = String(b.kind ?? "");
  if (!PHOTO_KINDS[kind]) throw bad("Say what kind of photo this is.");
  const reason = String(b.reason ?? "").trim().slice(0, 500);
  if (isUnidentified(person) && kind !== "evidence" && reason.length < 10) {
    throw bad(`A ${PHOTO_KINDS[kind].toLowerCase()} on an unidentified person's card is an identification. Write why (at least 10 characters).`);
  }
  const c = b.crop ?? {};
  if (![c.x, c.y].every((v) => num(v, 0, 100000)) || !num(c.w, 8, 100000) || !num(c.h, 8, 100000)) throw bad("Invalid crop.");
  const frameAt = media === "video" ? Number(b.frameAt) : null;
  if (media === "video" && !num(frameAt, 0, 86400 * 2)) throw bad("Say which moment of the video the frame is from.");
  return {
    id: `PH-${crypto.randomBytes(5).toString("hex")}`,
    person,
    sourceId: source.id,
    sourceName: source.name,
    media,
    frameAt: media === "video" ? Math.round(frameAt * 100) / 100 : null,
    crop: { x: Math.round(c.x), y: Math.round(c.y), w: Math.round(c.w), h: Math.round(c.h) },
    kind,
    reason,
  };
}
