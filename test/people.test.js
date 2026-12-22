// People records: names joined into one person, roles, dates of birth (minor
// handling), and per-event identifications of unidentified people that need
// an attorney's approval. Runs the real server, offline, on a temp folder.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";
import { DDA, OUTSIDER, PARA, as, freePort } from "./helpers.js";
import { ageOn, isMinor, resolve } from "../server/people.js";

const PORT = await freePort();
const BASE = `http://localhost:${PORT}`;
const CASE = "CASE-hale";
let server;
let dataDir;

async function call(method, url, body, who = DDA) {
  const res = await fetch(BASE + url, { method, headers: { "Content-Type": "application/json", ...(await as(BASE, who)) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, data: await res.json() };
}
const getCase = async () => (await call("GET", `/api/cases/${CASE}`)).data;
const audit = async () => { const a = (await call("GET", `/api/cases/${CASE}/audit`)).data; return Array.isArray(a) ? a : a.entries ?? []; };

before(async () => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "nyaya-people-"));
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

test("ages, minors and which person a name means (unit)", () => {
  assert.equal(ageOn("2010-06-15", "2026-06-14"), 15);
  assert.equal(ageOn("2010-06-15", "2026-06-15"), 16);
  const events = [{ state: "confirmed", date: "2026-03-14" }];
  assert.equal(isMinor({ dob: "2009-03-15" }, events), true, "17 on the day of the events");
  assert.equal(isMinor({ dob: "1990-01-01" }, events), false);
  assert.equal(isMinor({}, events), false);
  const people = [
    { id: "P1", name: "Marcus Hale", aliases: ["M. Hale"], identifications: [{ label: "Unidentified man", eventIds: ["E1"], status: "approved" }, { label: "Unidentified man", eventIds: ["E2"], status: "pending" }] },
    { id: "P2", name: "Gone", aliases: [], archivedAt: "2026-01-01" },
  ];
  assert.equal(resolve(people, "M. Hale")?.id, "P1");
  assert.equal(resolve(people, "Unidentified man", "E1")?.id, "P1");
  assert.equal(resolve(people, "Unidentified man", "E2"), null, "pending identifications do not count");
  assert.equal(resolve(people, "Unidentified man", "E3"), null);
  assert.equal(resolve(people, "Gone"), null, "removed records do not count");
});

test("records join names, and the rules hold", async () => {
  const c = await getCase();
  const reyes = c.events.flatMap((e) => e.actors ?? []).find((a) => /Reyes/.test(a));
  assert.ok(reyes, "the demo case names Officer Reyes");

  assert.equal((await call("POST", `/api/cases/${CASE}/people`, { name: "Unidentified man" })).status, 400);
  assert.equal((await call("POST", `/api/cases/${CASE}/people`, { name: "D. Reyes", aliases: ["Not In This Case"] })).status, 400);
  assert.equal((await call("POST", `/api/cases/${CASE}/people`, { name: "D. Reyes", aliases: ["Unidentified man"] })).status, 400);
  assert.equal((await call("POST", `/api/cases/${CASE}/people`, { name: "D. Reyes", role: "wizard" })).status, 400);
  assert.equal((await call("POST", `/api/cases/${CASE}/people`, { name: "D. Reyes" }, OUTSIDER)).status, 404);

  const rec = await call("POST", `/api/cases/${CASE}/people`, { name: "D. Reyes", role: "officer", aliases: [reyes] });
  assert.equal(rec.status, 200, JSON.stringify(rec.data));
  assert.deepEqual(rec.data.aliases, [reyes]);
  // A name can belong to one record only.
  assert.equal((await call("POST", `/api/cases/${CASE}/people`, { name: "Someone Else", aliases: [reyes] })).status, 400);

  // A date of birth makes a minor; the audit log does not record the date.
  const minor = await call("POST", `/api/cases/${CASE}/people`, { name: "Tom Alvarez", role: "witness", dob: "2010-02-01" });
  assert.equal(minor.status, 200);
  assert.equal((await call("POST", `/api/cases/${CASE}/people`, { name: "Future Person", dob: "2999-01-01" })).status, 400);
  const created = (await audit()).filter((r) => r.action === "person.created");
  assert.ok(created.some((r) => r.detail.name === "Tom Alvarez" && r.detail.dob === "set"));
  assert.ok(!JSON.stringify(created).includes("2010-02-01"));

  // Photos of a minor get minor handling even if the box is not ticked.
  const fd = new FormData();
  fd.append("files", new Blob([await sharp({ create: { width: 64, height: 64, channels: 3, background: "#888" } }).jpeg().toBuffer()]), "Alvarez photo.jpg");
  fd.append("kind", "media");
  fd.append("custodian", "Riverbend PD");
  const src = (await (await fetch(`${BASE}/api/cases/${CASE}/sources`, { method: "POST", body: fd, headers: await as(BASE, DDA) })).json())[0];
  const ph = (await call("POST", `/api/cases/${CASE}/photos`, { person: "Tom Alvarez", sourceId: src.id, kind: "evidence", crop: { x: 0, y: 0, w: 64, h: 64 } }, PARA)).data;
  assert.equal(ph.minor, true);
  assert.equal(ph.sensitive, true);
  assert.equal(ph.status, "pending");

  // Edit and remove.
  const upd = await call("PATCH", `/api/cases/${CASE}/people/${rec.data.id}`, { role: "witness", notes: "Responding officer" });
  assert.equal(upd.data.role, "witness");
  assert.equal((await call("DELETE", `/api/cases/${CASE}/people/${rec.data.id}`)).status, 200);
  assert.ok((await getCase()).case.people.find((p) => p.id === rec.data.id).archivedAt);
  assert.equal((await call("PATCH", `/api/cases/${CASE}/people/${rec.data.id}`, { role: "officer" })).status, 404);
});

test("identifying an unidentified person is per event and needs an attorney", async () => {
  const c = await getCase();
  const withLabel = c.events.filter((e) => (e.actors ?? []).includes("Unidentified man"));
  assert.ok(withLabel.length >= 2, "the demo case has the label in several events");
  const other = c.events.find((e) => !(e.actors ?? []).includes("Unidentified man"));
  const hale = (await call("POST", `/api/cases/${CASE}/people`, { name: "Marcus Hale", role: "defendant" })).data;
  const url = `/api/cases/${CASE}/people/${hale.id}/identifications`;
  const reason = "S. Okafor picked him from a six-person photo lineup on 3/16";

  assert.equal((await call("POST", url, { label: "Unidentified man", eventIds: [withLabel[0].id], reason: "short" }, PARA)).status, 400);
  assert.equal((await call("POST", url, { label: "Unidentified man", eventIds: [], reason }, PARA)).status, 400);
  assert.equal((await call("POST", url, { label: "Unidentified man", eventIds: [other.id], reason }, PARA)).status, 400, "the label must be in the event");
  assert.equal((await call("POST", url, { label: "Linda Park", eventIds: [withLabel[0].id], reason }, PARA)).status, 400, "only unidentified labels");

  // A paralegal submits; only an attorney approves.
  const sub = (await call("POST", url, { label: "Unidentified man", eventIds: [withLabel[0].id], reason }, PARA)).data;
  assert.equal(sub.status, "pending");
  assert.equal((await call("POST", `${url}/${sub.id}/approve`, {}, PARA)).status, 403);
  assert.equal((await call("POST", `${url}/${sub.id}/approve`, {}, DDA)).status, 200);
  assert.equal((await call("POST", `${url}/${sub.id}/approve`, {}, DDA)).status, 409);
  // The same event cannot be identified as someone else as well.
  const lee = (await call("POST", `/api/cases/${CASE}/people`, { name: "Dana Lee" })).data;
  assert.equal((await call("POST", `/api/cases/${CASE}/people/${lee.id}/identifications`, { label: "Unidentified man", eventIds: [withLabel[0].id], reason }, DDA)).status, 400);
  // The other events with the label stay unidentified, and can be someone else.
  const second = (await call("POST", `/api/cases/${CASE}/people/${lee.id}/identifications`, { label: "Unidentified man", eventIds: [withLabel[1].id], reason: "Seen on the Birch Street camera, named by Det. Ruiz" }, DDA)).data;
  assert.equal(second.status, "approved", "an attorney adding it is the approval");
  assert.equal(second.approvedBy, DDA.name);

  const people = (await getCase()).case.people;
  assert.equal(resolve(people, "Unidentified man", withLabel[0].id)?.name, "Marcus Hale");
  assert.equal(resolve(people, "Unidentified man", withLabel[1].id)?.name, "Dana Lee");

  // Turning down or withdrawing needs a reason.
  if (withLabel.length > 2) {
    const third = await call("POST", url, { label: "Unidentified man", eventIds: withLabel.slice(2).map((e) => e.id), reason }, PARA);
    assert.equal((await call("POST", `${url}/${third.data.id}/reject`, { note: "" }, DDA)).status, 400);
    assert.equal((await call("POST", `${url}/${third.data.id}/reject`, { note: "Lineup was not double-blind" }, DDA)).status, 200);
  }
  assert.equal((await call("POST", `${url}/${sub.id}/withdraw`, { note: "Lineup suppressed" }, DDA)).status, 200);
  assert.equal(resolve((await getCase()).case.people, "Unidentified man", withLabel[0].id), null);

  const actions = (await audit()).map((r) => r.action);
  for (const a of ["person.identification_submitted", "person.identified", "person.identification_withdrawn"]) assert.ok(actions.includes(a), a);
});
