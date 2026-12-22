// Photos on person cards (investigation board).
//
// Rules:
// - A photo always comes from the case record: a crop of an image or a frame
//   of a video that is a source in the same case. The card links back to it.
// - The server makes the crop itself from the original file, so the photo
//   provably shows that part of that source. Video frames are taken with
//   ffmpeg when the server has it; otherwise the frame the browser captured
//   is used and the photo is marked as not checked by the server.
// - Every photo is labelled with what kind of picture it is, so a booking or
//   ID photo is never mistaken for what a witness or camera recorded.
// - Nothing is matched automatically. Putting a booking, ID or other photo on
//   an "Unidentified" card is an identification: it needs a written reason
//   and an attorney's approval. So does any photo of a minor.
// - Photos of minors, and any marked sensitive, stay blurred until someone
//   chooses to look.
// - Replaced, removed and rejected photos are kept (archived), so the card's
//   history can be shown. The files are encrypted like evidence files, only
//   people with access to the case can see them, and they are deleted with
//   the case.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import sharp from "sharp";

export const PHOTO_KINDS = {
  evidence: "Evidence still",
  booking: "Booking photo",
  id: "ID photo",
  other: "Other photo",
};

export const IMAGE_EXT = [".jpg", ".jpeg", ".png", ".webp", ".gif"];
export const VIDEO_EXT = [".mp4", ".webm", ".mov", ".m4v"];
export const MAX_PHOTO_BYTES = 400 * 1024;
export const SIZE = 320;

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

// The current photo of each person (approved, not archived) and the one
// waiting for approval, if any.
export const isCurrent = (p) => !p.archivedAt && (p.status ?? "approved") === "approved";
export const isPending = (p) => !p.archivedAt && p.status === "pending";

// A frame the browser captured from a video: a JPEG or PNG data URL.
export function decodeFrame(dataUrl) {
  const m = /^data:image\/(jpeg|png);base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl ?? ""));
  if (!m) throw bad("The video frame must be a JPEG or PNG image.");
  const buf = Buffer.from(m[2], "base64");
  const jpeg = buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  const png = buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (buf.length < 100 || !(jpeg || png)) throw bad("The video frame must be a JPEG or PNG image.");
  if (buf.length > 12 * 1024 * 1024) throw bad("The video frame is too large.");
  return buf;
}

const num = (v, min, max) => Number.isFinite(v) && v >= min && v <= max;

// Whether this photo needs an attorney's approval before it shows on the card.
export function needsApproval({ person, kind, minor }) {
  return Boolean(minor) || (isUnidentified(person) && kind !== "evidence");
}

// Checks a request to put a photo on a person card and returns the record to
// store (without the file, which the caller makes).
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
  const minor = Boolean(b.minor);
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
    minor,
    sensitive: minor || Boolean(b.sensitive),
  };
}

// Crops a still image (or a decoded frame) to the square the person chose
// and returns a 320×320 JPEG. Orientation from the camera is applied first,
// as browsers do, so the coordinates match what the person saw.
export async function cropImage(buffer, crop) {
  let img;
  let meta;
  try {
    img = sharp(buffer, { animated: false, limitInputPixels: 100_000_000 }).rotate();
    meta = await sharp(buffer, { animated: false }).metadata();
  } catch {
    throw bad("That file could not be read as an image.");
  }
  const swap = (meta.orientation ?? 1) >= 5;
  const w = swap ? meta.height : meta.width;
  const h = swap ? meta.width : meta.height;
  if (!w || !h) throw bad("That file could not be read as an image.");
  if (crop.x + crop.w > w + 1 || crop.y + crop.h > h + 1) throw bad("The crop is outside the picture.");
  const area = { left: Math.min(crop.x, w - 1), top: Math.min(crop.y, h - 1), width: Math.max(1, Math.min(crop.w, w - crop.x)), height: Math.max(1, Math.min(crop.h, h - crop.y)) };
  try {
    return await img.extract(area).resize(SIZE, SIZE, { fit: "cover" }).jpeg({ quality: 88, mozjpeg: true }).toBuffer();
  } catch {
    throw bad("That file could not be read as an image.");
  }
}

// One frame of a video, taken by ffmpeg on the server. Returns null when the
// server has no ffmpeg. The decrypted video is written to a private temporary
// folder only for as long as ffmpeg needs it.
export async function videoFrame(buffer, ext, at) {
  const bin = process.env.NYAYA_FFMPEG || "ffmpeg";
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nyaya-frame-"));
  const input = path.join(dir, `in${ext}`);
  try {
    fs.writeFileSync(input, buffer, { mode: 0o600 });
    return await new Promise((resolve, reject) => {
      const p = spawn(bin, ["-v", "error", "-ss", String(at), "-i", input, "-frames:v", "1", "-f", "image2pipe", "-vcodec", "png", "pipe:1"], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
      const out = [];
      let err = "";
      const t = setTimeout(() => { p.kill(); reject(bad("Taking the frame took too long.")); }, 30_000);
      p.stdout.on("data", (d) => out.push(d));
      p.stderr.on("data", (d) => { err += d; });
      p.on("error", (e) => { clearTimeout(t); if (e.code === "ENOENT") resolve(null); else reject(e); });
      p.on("close", (code) => {
        clearTimeout(t);
        const png = Buffer.concat(out);
        if (code === 0 && png.length) resolve(png);
        else reject(bad(`The server could not take a frame at that moment of the video.${err ? ` (${err.trim().split("\n")[0].slice(0, 120)})` : ""}`));
      });
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Makes the photo file. Returns the JPEG and how it was checked:
// "server" (cropped by the server from the original or a frame it took) or
// "browser" (a video frame captured by the browser, when there is no ffmpeg).
export async function makePhoto({ original, rec, ext, browserFrame }) {
  if (rec.media === "image") return { jpeg: await cropImage(original, rec.crop), checked: "server" };
  const frame = await videoFrame(original, ext, rec.frameAt);
  if (frame) return { jpeg: await cropImage(frame, rec.crop), checked: "server" };
  if (!browserFrame) throw bad("This server cannot take frames from videos (no ffmpeg). Use this frame again so the browser can send it.");
  return { jpeg: await cropImage(decodeFrame(browserFrame), rec.crop), checked: "browser" };
}
