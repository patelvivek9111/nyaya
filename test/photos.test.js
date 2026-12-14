// Photos on person cards: must come from an image or video in the same case,
// are labelled, need a reason before going on an unidentified card, are
// stored encrypted, are visible only to people with access to the case, and
// every change is audited. Runs the real server, offline, on a temp folder.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DDA, OUTSIDER, as } from "./helpers.js";
import { checkPhotoRequest, decodeJpeg, peopleInCase } from "../server/photos.js";

const PORT = 9300 + Math.floor(Math.random() * 100);
const BASE = `http://localhost:${PORT}`;
const CASE = "CASE-hale";
let server;
let dataDir;

// A small but real JPEG (8x8, grey).
const JPEG = Buffer.from(
  "/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/wAALCAAIAAgBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==",
  "base64",
);
const DATA_URL = `data:image/jpeg;base64,${JPEG.toString("base64")}`;

async function call(method, url, body, who = DDA) {
  const res = await fetch(BASE + url, { method, headers: { "Content-Type": "application/json", ...(await as(BASE, who)) }, body: body ? JSON.stringify(body) : undefined });
  const type = res.headers.get("content-type") || "";
  return { status: res.status, type, data: type.includes("json") ? await res.json() : Buffer.from(await res.arrayBuffer()) };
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

test("photo rules (unit)", () => {
  const people = peopleInCase([{ state: "confirmed", actors: ["Linda Park", "Unidentified man"] }, { state: "rejected", actors: ["Ghost"] }], [{ status: "open", attributedTo: "Tom Alvarez" }]);
  assert.deepEqual([...people].sort(), ["Linda Park", "Tom Alvarez", "Unidentified man"]);
  const source = { id: "SRC-1", caseId: "C1", name: "still.jpg", status: "processed" };
  const ok = { person: "Linda Park", kind: "evidence", crop: { x: 0, y: 0, w: 50, h: 50 } };
  assert.equal(checkPhotoRequest(ok, { source, caseId: "C1", people }).kind, "evidence");
  assert.throws(() => checkPhotoRequest({ ...ok, person: "Ghost" }, { source, caseId: "C1", people }), /not on this case/);
  assert.throws(() => checkPhotoRequest(ok, { source, caseId: "C2", people }), /from this case/);
  assert.throws(() => checkPhotoRequest(ok, { source: { ...source, name: "report.pdf" }, caseId: "C1", people }), /images and videos/);
  assert.throws(() => checkPhotoRequest(ok, { source: { ...source, status: "retracted" }, caseId: "C1", people }), /withdrawn/);
  assert.throws(() => checkPhotoRequest({ ...ok, kind: "selfie" }, { source, caseId: "C1", people }), /what kind/);
  assert.throws(() => checkPhotoRequest({ ...ok, person: "Unidentified man", kind: "booking" }, { source, caseId: "C1", people }), /identification/);
  assert.equal(checkPhotoRequest({ ...ok, person: "Unidentified man", kind: "booking", reason: "Identified by S. Okafor in a lineup" }, { source, caseId: "C1", people }).kind, "booking");
  assert.equal(checkPhotoRequest({ ...ok, person: "Unidentified man", kind: "evidence" }, { source, caseId: "C1", people }).kind, "evidence");
  const video = { ...source, name: "doorbell.mp4" };
  assert.throws(() => checkPhotoRequest(ok, { source: video, caseId: "C1", people }), /which moment/);
  assert.equal(checkPhotoRequest({ ...ok, frameAt: 12.345 }, { source: video, caseId: "C1", people }).frameAt, 12.35);
  assert.throws(() => decodeJpeg("data:image/png;base64,iVBORw0KGgo="), /JPEG/);
  assert.throws(() => decodeJpeg(`data:image/jpeg;base64,${Buffer.from("<script>alert(1)</script>".repeat(10)).toString("base64")}`), /JPEG/);
  assert.equal(decodeJpeg(DATA_URL).length, JPEG.length);
});

test("adding, viewing, replacing and removing a person photo", async () => {
  const src = await uploadSource("Doorbell still.jpg", JPEG);
  const memo = await uploadSource("Notes.txt", Buffer.from("A note about the case that is long enough to be read."));
  const body = { person: "Linda Park", sourceId: src.id, kind: "evidence", crop: { x: 0, y: 0, w: 8, h: 8 }, image: DATA_URL };

  // Refused: not a person on the board, not an image, not a JPEG, no access.
  assert.equal((await call("POST", `/api/cases/${CASE}/photos`, { ...body, person: "Nobody Atall" })).status, 400);
  assert.equal((await call("POST", `/api/cases/${CASE}/photos`, { ...body, sourceId: memo.id })).status, 400);
  assert.equal((await call("POST", `/api/cases/${CASE}/photos`, { ...body, image: "data:image/jpeg;base64,AAAA" })).status, 400);
  assert.equal((await call("POST", `/api/cases/${CASE}/photos`, body, OUTSIDER)).status, 404);

  const added = await call("POST", `/api/cases/${CASE}/photos`, body);
  assert.equal(added.status, 200, JSON.stringify(added.data));
  const ph = added.data;
  assert.equal(ph.sourceId, src.id);
  assert.equal((await call("GET", `/api/cases/${CASE}`)).data.case.photos.length, 1);

  // Served only to people with access to the case, as a JPEG.
  const img = await call("GET", `/api/cases/${CASE}/photos/${ph.id}`);
  assert.equal(img.status, 200);
  assert.equal(img.type, "image/jpeg");
  assert.ok(img.data.equals(JPEG));
  assert.equal((await call("GET", `/api/cases/${CASE}/photos/${ph.id}`, null, OUTSIDER)).status, 404);

  // Stored encrypted on disk.
  const onDisk = fs.readFileSync(path.join(dataDir, "files", ph.file));
  assert.notEqual(onDisk.subarray(0, 3).toString("hex"), "ffd8ff");

  // An unidentified card needs a reason for a booking photo.
  const unk = { ...body, person: "Unidentified man", kind: "booking" };
  assert.equal((await call("POST", `/api/cases/${CASE}/photos`, unk)).status, 400);
  assert.equal((await call("POST", `/api/cases/${CASE}/photos`, { ...unk, reason: "Identified by S. Okafor in a photo lineup on 3/16" })).status, 200);

  // Replacing keeps one photo per person and removes the old file.
  const again = (await call("POST", `/api/cases/${CASE}/photos`, { ...body, kind: "id" })).data;
  assert.ok(!fs.existsSync(path.join(dataDir, "files", ph.file)));
  const photos = (await call("GET", `/api/cases/${CASE}`)).data.case.photos;
  assert.equal(photos.filter((p) => p.person === "Linda Park").length, 1);

  // Removing deletes the file and the record.
  assert.equal((await call("DELETE", `/api/cases/${CASE}/photos/${again.id}`)).status, 200);
  assert.equal((await call("GET", `/api/cases/${CASE}/photos/${again.id}`)).status, 404);
  assert.ok(!fs.existsSync(path.join(dataDir, "files", again.file)));

  // Every step is in the audit log, with who, what kind and from which source.
  const audit = (await call("GET", `/api/cases/${CASE}/audit`)).data;
  const rows = (Array.isArray(audit) ? audit : audit.entries ?? []).filter((r) => r.action.startsWith("person_photo."));
  assert.deepEqual(rows.map((r) => r.action).sort(), ["person_photo.added", "person_photo.added", "person_photo.removed", "person_photo.replaced"]);
  const ident = rows.find((r) => r.detail.person === "Unidentified man");
  assert.equal(ident.detail.kind, "booking");
  assert.match(ident.detail.reason, /lineup/);
  assert.equal(ident.detail.source, "Doorbell still.jpg");
});
