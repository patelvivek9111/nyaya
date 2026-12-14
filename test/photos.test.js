// Photos on person cards: cut by the server from an image or video in the
// same case, labelled, identifications and minors approved by an attorney,
// earlier photos kept as history, stored encrypted, visible only to people
// with access to the case, optional in reports, and every step audited.
// Runs the real server, offline, on a temporary data folder.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { DDA, OUTSIDER, PARA, SUP, as } from "./helpers.js";
import { checkPhotoRequest, cropImage, decodeFrame, makePhoto, needsApproval, peopleInCase } from "../server/photos.js";
import { parseRange } from "../server/range.js";

const PORT = 9300 + Math.floor(Math.random() * 100);
const BASE = `http://localhost:${PORT}`;
const CASE = "CASE-hale";
const HAS_FFMPEG = spawnSync("ffmpeg", ["-version"], { stdio: "ignore" }).status === 0;
let server;
let dataDir;

// A 200×100 picture: red on the left half, blue on the right half.
const halves = () => sharp({ create: { width: 200, height: 100, channels: 3, background: "#ff0000" } })
  .composite([{ input: { create: { width: 100, height: 100, channels: 3, background: "#0000ff" } }, left: 100, top: 0 }]).jpeg().toBuffer();
// The average colour of a JPEG, as [r, g, b].
async function colour(buf) {
  const { channels } = await sharp(buf).stats();
  return channels.slice(0, 3).map((c) => Math.round(c.mean));
}
const isBlue = ([r, , b]) => b > 180 && r < 80;
const isRed = ([r, , b]) => r > 180 && b < 80;

async function call(method, url, body, who = DDA) {
  const res = await fetch(BASE + url, { method, headers: { "Content-Type": "application/json", ...(await as(BASE, who)) }, body: body ? JSON.stringify(body) : undefined });
  const type = res.headers.get("content-type") || "";
  return { status: res.status, type, headers: res.headers, data: type.includes("json") ? await res.json() : Buffer.from(await res.arrayBuffer()) };
}

async function uploadSource(name, buffer) {
  const fd = new FormData();
  fd.append("files", new Blob([buffer]), name);
  fd.append("kind", "media");
  fd.append("custodian", "Riverbend PD - Digital Evidence");
  const res = await fetch(`${BASE}/api/cases/${CASE}/sources`, { method: "POST", body: fd, headers: await as(BASE, DDA) });
  assert.equal(res.status, 200, await res.clone().text());
  return (await res.json())[0];
}

const auditRows = async (prefix) => {
  const a = (await call("GET", `/api/cases/${CASE}/audit`)).data;
  return (Array.isArray(a) ? a : a.entries ?? []).filter((r) => r.action.startsWith(prefix));
};
const photosOf = async (person) => (await call("GET", `/api/cases/${CASE}`)).data.case.photos.filter((p) => p.person === person);

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nyaya-photo-"));
  server = spawn(process.execPath, ["server/index.js"], { env: { ...process.env, PORT: String(PORT), NYAYA_DATA_DIR: dataDir, NYAYA_OFFLINE: "1" }, stdio: ["ignore", "pipe", "pipe"] });
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("server did not start")), 30000);
    server.stdout.on("data", (b) => { if (String(b).includes("Nyaya API on")) { clearTimeout(t); resolve(); } });
    server.on("exit", (code) => code && reject(new Error(`server exited ${code}`)));
  });
});

after(async () => {
  if (server && server.exitCode == null) await new Promise((r) => { server.once("exit", r); server.kill(); });
  fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("photo rules (unit)", async () => {
  const people = peopleInCase([{ state: "confirmed", actors: ["Linda Park", "Unidentified man"] }, { state: "rejected", actors: ["Ghost"] }], [{ status: "open", attributedTo: "Tom Alvarez" }]);
  assert.deepEqual([...people].sort(), ["Linda Park", "Tom Alvarez", "Unidentified man"]);
  const source = { id: "SRC-1", caseId: "C1", name: "still.jpg", status: "processed" };
  const ok = { person: "Linda Park", kind: "evidence", crop: { x: 0, y: 0, w: 50, h: 50 } };
  const check = (b, src = source) => checkPhotoRequest(b, { source: src, caseId: "C1", people });
  assert.equal(check(ok).kind, "evidence");
  assert.throws(() => check({ ...ok, person: "Ghost" }), /not on this case/);
  assert.throws(() => checkPhotoRequest(ok, { source, caseId: "C2", people }), /from this case/);
  assert.throws(() => check(ok, { ...source, name: "report.pdf" }), /images and videos/);
  assert.throws(() => check(ok, { ...source, status: "retracted" }), /withdrawn/);
  assert.throws(() => check({ ...ok, kind: "selfie" }), /what kind/);
  assert.throws(() => check({ ...ok, person: "Unidentified man", kind: "booking" }), /identification/);
  assert.equal(check({ ...ok, person: "Unidentified man", kind: "booking", reason: "Identified by S. Okafor in a lineup" }).kind, "booking");
  assert.throws(() => check(ok, { ...source, name: "doorbell.mp4" }), /which moment/);
  assert.equal(check({ ...ok, frameAt: 12.345 }, { ...source, name: "doorbell.mp4" }).frameAt, 12.35);
  // A minor's photo is always sensitive.
  assert.equal(check({ ...ok, minor: true }).sensitive, true);
  assert.equal(needsApproval({ person: "Linda Park", kind: "evidence", minor: true }), true);
  assert.equal(needsApproval({ person: "Unidentified man", kind: "booking" }), true);
  assert.equal(needsApproval({ person: "Unidentified man", kind: "evidence" }), false);
  assert.equal(needsApproval({ person: "Linda Park", kind: "booking" }), false);
  assert.throws(() => decodeFrame("data:image/gif;base64,R0lGOD"), /JPEG or PNG/);
  assert.throws(() => decodeFrame(`data:image/jpeg;base64,${Buffer.from("<script>alert(1)</script>".repeat(10)).toString("base64")}`), /JPEG or PNG/);

  // The server cuts exactly the square chosen, from the original.
  const pic = await halves();
  const right = await cropImage(pic, { x: 100, y: 0, w: 100, h: 100 });
  assert.deepEqual([(await sharp(right).metadata()).width, (await sharp(right).metadata()).height], [320, 320]);
  assert.ok(isBlue(await colour(right)));
  assert.ok(isRed(await colour(await cropImage(pic, { x: 0, y: 0, w: 100, h: 100 }))));
  await assert.rejects(cropImage(pic, { x: 150, y: 0, w: 100, h: 100 }), /outside the picture/);
  await assert.rejects(cropImage(Buffer.from("not an image at all"), { x: 0, y: 0, w: 10, h: 10 }), /could not be read/);

  // Without ffmpeg, a video frame comes from the browser and is marked so.
  const saved = process.env.NYAYA_FFMPEG;
  process.env.NYAYA_FFMPEG = "nyaya-no-such-ffmpeg";
  try {
    const rec = { media: "video", frameAt: 1, crop: { x: 100, y: 0, w: 100, h: 100 } };
    const frame = `data:image/jpeg;base64,${pic.toString("base64")}`;
    const made = await makePhoto({ original: Buffer.from("video bytes"), rec, ext: ".mp4", browserFrame: frame });
    assert.equal(made.checked, "browser");
    assert.ok(isBlue(await colour(made.jpeg)));
    await assert.rejects(makePhoto({ original: Buffer.from("video bytes"), rec, ext: ".mp4" }), /no ffmpeg/);
  } finally {
    if (saved == null) delete process.env.NYAYA_FFMPEG; else process.env.NYAYA_FFMPEG = saved;
  }

  // Range requests for video players.
  assert.deepEqual(parseRange("bytes=0-9", 100), { start: 0, end: 9 });
  assert.deepEqual(parseRange("bytes=90-", 100), { start: 90, end: 99 });
  assert.deepEqual(parseRange("bytes=-10", 100), { start: 90, end: 99 });
  assert.deepEqual(parseRange("bytes=50-500", 100), { start: 50, end: 99 });
  assert.equal(parseRange("bytes=100-", 100), "unsatisfiable");
  assert.equal(parseRange(undefined, 100), null);
  assert.equal(parseRange("bytes=0-1,5-6", 100), null);
});

test("a photo is cut by the server, kept as history and visible only to the case team", async () => {
  const src = await uploadSource("Doorbell still.jpg", await halves());
  const memo = await uploadSource("Notes.txt", Buffer.from("A note about the case that is long enough to be read."));
  // The browser claims the left (red) half but sends a picture of anything:
  // the server ignores pictures for images and cuts the original itself.
  const body = { person: "Linda Park", sourceId: src.id, kind: "evidence", crop: { x: 100, y: 0, w: 100, h: 100 }, image: "data:image/jpeg;base64,AAAA" };

  assert.equal((await call("POST", `/api/cases/${CASE}/photos`, { ...body, person: "Nobody Atall" })).status, 400);
  assert.equal((await call("POST", `/api/cases/${CASE}/photos`, { ...body, sourceId: memo.id })).status, 400);
  assert.equal((await call("POST", `/api/cases/${CASE}/photos`, { ...body, crop: { x: 180, y: 0, w: 100, h: 100 } })).status, 400);
  assert.equal((await call("POST", `/api/cases/${CASE}/photos`, body, OUTSIDER)).status, 404);

  const first = await call("POST", `/api/cases/${CASE}/photos`, body);
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.equal(first.data.checked, "server");
  assert.equal(first.data.status, "approved");
  const img = await call("GET", `/api/cases/${CASE}/photos/${first.data.id}`);
  assert.equal(img.type, "image/jpeg");
  assert.ok(isBlue(await colour(img.data)), "the photo is the blue half the crop points at");
  assert.equal((await call("GET", `/api/cases/${CASE}/photos/${first.data.id}`, null, OUTSIDER)).status, 404);
  assert.notEqual(fs.readFileSync(path.join(dataDir, "files", first.data.file)).subarray(0, 3).toString("hex"), "ffd8ff", "stored encrypted");

  // Replacing keeps the old photo as history; taking it off keeps it too.
  const second = (await call("POST", `/api/cases/${CASE}/photos`, { ...body, kind: "id", crop: { x: 0, y: 0, w: 100, h: 100 } })).data;
  let list = await photosOf("Linda Park");
  assert.equal(list.find((p) => p.id === first.data.id).archivedWhy, "replaced");
  assert.equal(list.filter((p) => !p.archivedAt).length, 1);
  assert.ok(fs.existsSync(path.join(dataDir, "files", first.data.file)));
  assert.equal((await call("DELETE", `/api/cases/${CASE}/photos/${second.id}`)).status, 200);
  list = await photosOf("Linda Park");
  assert.equal(list.find((p) => p.id === second.id).archivedWhy, "removed");
  assert.equal(list.filter((p) => !p.archivedAt).length, 0);
  assert.equal((await call("GET", `/api/cases/${CASE}/photos/${second.id}`)).status, 200, "history photos can still be viewed");
  assert.equal((await call("DELETE", `/api/cases/${CASE}/photos/${second.id}`)).status, 409);

  const rows = await auditRows("person_photo.");
  assert.deepEqual(rows.map((r) => r.action).sort(), ["person_photo.added", "person_photo.removed", "person_photo.replaced"]);
  assert.equal(rows.find((r) => r.action === "person_photo.added").detail.checked, "server");
});

test("identifications and minors need an attorney's approval", async () => {
  const src = (await call("GET", `/api/cases/${CASE}`)).data.sources.find((s) => s.name === "Doorbell still.jpg");
  const ident = { person: "Unidentified man", sourceId: src.id, kind: "booking", reason: "Identified by S. Okafor in a photo lineup on 3/16", crop: { x: 100, y: 0, w: 100, h: 100 } };

  // A paralegal can submit it, but it waits for an attorney.
  const sub = (await call("POST", `/api/cases/${CASE}/photos`, ident, PARA)).data;
  assert.equal(sub.status, "pending");
  assert.equal((await call("POST", `/api/cases/${CASE}/photos/${sub.id}/approve`, {}, PARA)).status, 403);
  const ok = await call("POST", `/api/cases/${CASE}/photos/${sub.id}/approve`, { note: "Lineup form reviewed" }, DDA);
  assert.equal(ok.status, 200);
  assert.equal(ok.data.approvedBy, DDA.name);
  assert.equal((await call("POST", `/api/cases/${CASE}/photos/${sub.id}/approve`, {}, DDA)).status, 409);

  // An attorney adding one is the approval, and it is recorded.
  const byLawyer = (await call("POST", `/api/cases/${CASE}/photos`, ident, DDA)).data;
  assert.equal(byLawyer.status, "approved");
  assert.equal(byLawyer.approvedBy, DDA.name);

  // A minor's photo: sensitive, pending, and turning it down needs a reason.
  const minor = (await call("POST", `/api/cases/${CASE}/photos`, { person: "Tom Alvarez", sourceId: src.id, kind: "evidence", minor: true, crop: { x: 0, y: 0, w: 100, h: 100 } }, PARA)).data;
  assert.equal(minor.status, "pending");
  assert.equal(minor.sensitive, true);
  assert.equal((await call("POST", `/api/cases/${CASE}/photos/${minor.id}/reject`, { note: "" }, DDA)).status, 400);
  assert.equal((await call("POST", `/api/cases/${CASE}/photos/${minor.id}/reject`, { note: "Not needed for the board" }, DDA)).status, 200);
  assert.equal((await photosOf("Tom Alvarez")).find((p) => p.id === minor.id).archivedWhy, "rejected");

  const actions = (await auditRows("person_photo.")).map((r) => r.action);
  for (const a of ["person_photo.submitted", "person_photo.approved", "person_photo.rejected"]) assert.ok(actions.includes(a), a);
});

test("photos are in the case report only when asked for, never sensitive ones", async () => {
  const src = (await call("GET", `/api/cases/${CASE}`)).data.sources.find((s) => s.name === "Doorbell still.jpg");
  await call("POST", `/api/cases/${CASE}/photos`, { person: "Linda Park", sourceId: src.id, kind: "evidence", crop: { x: 0, y: 0, w: 100, h: 100 } });
  await call("POST", `/api/cases/${CASE}/photos`, { person: "Tom Alvarez", sourceId: src.id, kind: "evidence", sensitive: true, crop: { x: 0, y: 0, w: 100, h: 100 } });
  const plain = (await call("GET", `/api/cases/${CASE}/export/report`)).data.toString();
  assert.doesNotMatch(plain, /People photos/);
  const withPhotos = (await call("GET", `/api/cases/${CASE}/export/report?photos=1`)).data.toString();
  assert.match(withPhotos, /People photos/);
  assert.match(withPhotos, /data:image\/jpeg;base64,/);
  assert.match(withPhotos, /1 sensitive photo\(s\)/);
  assert.doesNotMatch(withPhotos, /<strong>Tom Alvarez<\/strong>/);
  const exp = (await auditRows("export.report")).find((r) => r.detail.sensitiveLeftOut != null);
  assert.equal(exp.detail.sensitiveLeftOut, 1);
});

test("video originals stream in pieces, audited once per viewing", async () => {
  const bytes = Buffer.alloc(5000, 7);
  const src = await uploadSource("Bodycam.mp4", bytes);
  const before = (await auditRows("source.original_viewed")).length;
  const a = await call("GET", `/api/sources/${src.id}/original`, null, DDA);
  assert.equal(a.headers.get("accept-ranges"), "bytes");
  const r = await fetch(`${BASE}/api/sources/${src.id}/original`, { headers: { ...(await as(BASE, DDA)), Range: "bytes=0-9" } });
  assert.equal(r.status, 206);
  assert.equal(r.headers.get("content-range"), "bytes 0-9/5000");
  assert.equal((await r.arrayBuffer()).byteLength, 10);
  const r2 = await fetch(`${BASE}/api/sources/${src.id}/original`, { headers: { ...(await as(BASE, DDA)), Range: "bytes=100-199" } });
  assert.equal(r2.status, 206);
  await r2.arrayBuffer();
  const r3 = await fetch(`${BASE}/api/sources/${src.id}/original`, { headers: { ...(await as(BASE, DDA)), Range: "bytes=9000-" } });
  assert.equal(r3.status, 416);
  await r3.arrayBuffer();
  // Whole file + the piece from 0 + the unsatisfiable request; not the middle piece.
  assert.equal((await auditRows("source.original_viewed")).length - before, 3);
});

test("the server takes the video frame itself", { skip: !HAS_FFMPEG && "ffmpeg is not installed" }, async () => {
  // Two seconds of video: red for the first second, blue after.
  const out = path.join(dataDir, "clip.mp4");
  const made = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=red:s=160x120:d=2:r=10", "-vf", "drawbox=enable='gte(t,1)':x=0:y=0:w=iw:h=ih:color=blue:t=fill", "-pix_fmt", "yuv420p", out]);
  assert.equal(made.status, 0, String(made.stderr));
  const src = await uploadSource("Doorbell clip.mp4", fs.readFileSync(out));
  // The browser sends a red frame, but the server takes the frame at 1.5 s.
  const red = `data:image/jpeg;base64,${(await sharp({ create: { width: 160, height: 120, channels: 3, background: "#ff0000" } }).jpeg().toBuffer()).toString("base64")}`;
  const ph = await call("POST", `/api/cases/${CASE}/photos`, { person: "Linda Park", sourceId: src.id, kind: "evidence", frameAt: 1.5, frame: red, crop: { x: 20, y: 10, w: 100, h: 100 } });
  assert.equal(ph.status, 200, JSON.stringify(ph.data));
  assert.equal(ph.data.checked, "server");
  assert.ok(isBlue(await colour((await call("GET", `/api/cases/${CASE}/photos/${ph.data.id}`)).data)));
});

test("an administrator can hide photos by default for the office", async () => {
  assert.equal((await call("PATCH", "/api/admin/office", { photosHiddenByDefault: true }, SUP)).status, 200);
  const me = (await call("GET", "/api/auth/me", null, DDA)).data;
  assert.equal(me.office.settings.photosHiddenByDefault, true);
  assert.equal((await call("PATCH", "/api/admin/office", { photosHiddenByDefault: true }, DDA)).status, 403);
});
