import path from "node:path";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import express from "express";
import multer from "multer";
import * as store from "./store.js";
import { ingestFile, extractText, sha256, conversionFor, attachText } from "./ingest.js";
import { transcribe, transcribeStatus } from "./transcribe.js";
import { seed } from "./seed.js";
import * as ai from "./ai.js";
import { renderReport, toCsv } from "./export.js";
import { TEMPLATES, cellKey, needsFill, rowsFor, slug } from "./tables.js";
import crypto from "node:crypto";
import * as drafts from "./drafts.js";
import { layoutFor, renderDocx } from "./docx.js";
import { search } from "./search.js";
import * as auth from "./auth.js";
import { ensureTenancy } from "./seed.js";
import { CASE_CONTENT, removeDemoOffices } from "./offices.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8787);

store.load();
if (store.isEmpty() || process.argv.includes("--reseed") || process.argv.includes("--reseed-only")) {
  if (!store.isEmpty()) {
    store.backup(path.join(store.DATA_DIR, "nyaya.backup.db"));
    console.log("Saved previous data to data/nyaya.backup.db");
  }
  await seed();
  console.log("Seeded demo cases.");
  if (process.argv.includes("--reseed-only")) process.exit(0);
}

// Data from before sign-in existed gets the demo offices and accounts.
if (ensureTenancy()) console.log("Added demo offices and accounts to existing data (see README: Demo accounts).");
// Messages from before scans and recordings could be given text.
{
  let n = 0;
  for (const s of store.all("sources").filter((x) => /not available in this build/.test(x.error ?? ""))) {
    const kind = conversionFor(s);
    s.error = kind === "transcribe" ? "Audio/video: no text yet. Transcribe it with your office's transcription service, or attach a typed transcript. The original is preserved."
      : kind === "ocr" ? (s.status === "empty" ? "No extractable text: probably a scanned PDF. Have Claude read it, or attach a typed transcript." : "Image: no text yet. Have Claude read it, or attach a typed transcript. The original is preserved.")
      : s.error;
    n += 1;
  }
  if (n) store.save();
}
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { store.flush(); process.exit(0); });

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "2mb" }));
app.use((req, res, next) => {
  res.set({ "X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY", "Referrer-Policy": "no-referrer" });
  next();
});
app.use(auth.sessionMiddleware);
app.use("/api", auth.csrfGuard);
// Everything under /api needs a signed-in user, except status and sign-in.
const OPEN = new Set(["/status", "/auth/login", "/auth/demo"]);
app.use("/api", (req, res, next) => {
  if (OPEN.has(req.path) || req.user) return next();
  res.status(401).json({ error: "Sign in first." });
});
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024, files: 50 } });

// The signed-in user, as recorded in audit entries and on records.
function actor(req) {
  const u = req.user;
  return u ? { id: u.id, name: u.name, role: u.role } : { name: "system", role: "system" };
}
// Office-wide records (templates, precedents) of the signed-in user's office.
const mine = (col) => store.all(col).filter((x) => x.officeId === auth.current()?.officeId);
const mineGet = (col, id) => mine(col).find((x) => x.id === id) ?? null;
const officeLog = () => `office:${auth.current()?.officeId}`;
const requireAdmin = (req) => { if (!req.user?.admin) throw Object.assign(new Error("Only an office administrator can do this."), { status: 403 }); };

const wrap = (fn) => (req, res) =>
  Promise.resolve()
    .then(() => fn(req, res))
    .catch((err) => {
    if (!err.status || err.status >= 500) console.error(err);
    res.status(err.status || 500).json({ error: err.message || String(err) });
  });

function need(collection, id) {
  const rec = store.get(collection, id);
  if (!rec) throw Object.assign(new Error(`${collection} ${id} not found`), { status: 404 });
  auth.checkRecord(collection, rec);
  return rec;
}

function bad(msg) {
  return Object.assign(new Error(msg), { status: 400 });
}

function caseData(caseId) {
  return {
    sources: store.all("sources", { caseId }),
    passages: store.all("passages", { caseId }),
  };
}

// ---------------------------------------------------------------------------
app.get("/api/status", (req, res) => res.json({ ai: { ...ai.aiStatus(), only: process.env.NYAYA_CLAUDE_FEATURES || null }, aiFor: ai.aiFor(), transcription: transcribeStatus(), version: "0.1.0" }));

app.get("/api/cases", (req, res) => {
  res.json(
    store.all("cases").filter((c) => auth.caseAccess(req.user, c)).map((c) => ({
      access: auth.caseAccess(req.user, c),
      ...c,
      counts: {
        sources: store.all("sources", { caseId: c.id }).length,
        failed: store.all("sources", { caseId: c.id }).filter((s) => !["processed", "duplicate"].includes(s.status)).length,
        unreviewed: store.all("assertions", { caseId: c.id }).filter((a) => a.status === "unreviewed").length,
        openContradictions: store.all("contradictions", { caseId: c.id }).filter((x) => x.disposition === "open").length,
        pendingDisclosures: store.all("disclosures", { caseId: c.id }).filter((d) => d.status === "pending_review").length,
      },
    })),
  );
});

app.post("/api/cases", wrap((req, res) => {
  const { mode, title, caseNumber = "", jurisdiction = "", matterType = "" } = req.body;
  if (!["prosecution", "professional"].includes(mode)) throw bad("mode must be prosecution or professional");
  if (!title?.trim()) throw bad("title is required");
  const c = store.insert("cases", { mode, title: title.trim(), caseNumber, jurisdiction, matterType, status: "Open", createdAt: new Date().toISOString(), team: [{ name: req.user.name, role: req.user.role }], deadlines: [], expected: [], officeId: req.user.officeId, members: [{ userId: req.user.id, access: "edit" }] });
  store.audit(c.id, actor(req), "case.created", c.id, { title: c.title });
  res.json(c);
}));

app.get("/api/cases/:id", wrap((req, res) => {
  const c = need("cases", req.params.id);
  const caseId = c.id;
  res.json({
    case: c,
    ...caseData(caseId),
    sources: store.all("sources", { caseId }).map((s) => ({ ...s, conversion: conversionFor(s) })),
    assertions: store.all("assertions", { caseId }),
    events: store.all("events", { caseId }),
    issues: store.all("issues", { caseId }),
    contradictions: store.all("contradictions", { caseId }),
    disclosures: store.all("disclosures", { caseId }),
    qa: store.all("qa", { caseId }).slice(-30),
    tables: store.all("tables", { caseId }).filter((t) => !t.archived),
    archivedTables: store.all("tables", { caseId }).filter((t) => t.archived),
    templates: Object.entries(TEMPLATES).filter(([, t]) => !t.mode || t.mode === c.mode).map(([id, t]) => ({ id, title: t.title, columns: t.columns })),
  });
}));

app.patch("/api/cases/:id", wrap((req, res) => {
  const c = need("cases", req.params.id);
  const allowed = ["title", "caseNumber", "jurisdiction", "matterType", "status", "expected", "deadlines", "team"];
  const patch = Object.fromEntries(Object.entries(req.body).filter(([k]) => allowed.includes(k)));
  const before = Object.fromEntries(Object.keys(patch).map((k) => [k, c[k]]));
  // Retention runs from the date a case is closed.
  if (patch.status != null) patch.closedAt = CLOSED.test(patch.status) ? (CLOSED.test(c.status ?? "") ? c.closedAt : new Date().toISOString()) : null;
  store.update("cases", c.id, patch);
  store.audit(c.id, actor(req), "case.updated", c.id, { before, after: patch });
  res.json(c);
}));

// Investigation board: card positions, sticky notes and hand-drawn threads.
// Positions are layout only and are not audited; notes and threads are work
// product, so additions and removals are.
app.put("/api/cases/:id/board", wrap((req, res) => {
  const c = need("cases", req.params.id);
  const prev = c.board ?? { positions: {}, notes: [], links: [] };
  const { positions = prev.positions, notes = prev.notes, links = prev.links } = req.body ?? {};
  if (typeof positions !== "object" || !Array.isArray(notes) || !Array.isArray(links)) throw bad("Invalid board payload");
  const clean = {
    positions: Object.fromEntries(Object.entries(positions).filter(([, p]) => Number.isFinite(p?.x) && Number.isFinite(p?.y)).map(([k, p]) => [k, { x: Math.round(p.x), y: Math.round(p.y) }])),
    notes: notes.map((n) => ({ id: String(n.id), text: String(n.text ?? "").slice(0, 2000), color: String(n.color ?? "yellow"), by: n.by ?? actor(req).name })),
    links: links.filter((l) => l.from && l.to && l.from !== l.to).map((l) => ({ id: String(l.id), from: String(l.from), to: String(l.to), label: String(l.label ?? "").slice(0, 200), by: l.by ?? actor(req).name })),
  };
  const ids = (xs) => new Set(xs.map((x) => x.id));
  const diff = (a, b) => [...ids(a)].filter((id) => !ids(b).has(id));
  const prevNote = Object.fromEntries(prev.notes.map((n) => [n.id, n]));
  const changes = {
    notesAdded: clean.notes.filter((n) => !prevNote[n.id]).map((n) => n.text.slice(0, 300)),
    notesRemoved: prev.notes.filter((n) => !ids(clean.notes).has(n.id)).map((n) => n.text.slice(0, 300)),
    notesEdited: clean.notes.filter((n) => prevNote[n.id] && prevNote[n.id].text !== n.text).map((n) => ({ before: prevNote[n.id].text.slice(0, 300), after: n.text.slice(0, 300) })),
    linksAdded: clean.links.filter((l) => !ids(prev.links).has(l.id)).map((l) => `${l.from} → ${l.to}${l.label ? ` (${l.label})` : ""}`),
    linksRemoved: diff(prev.links, clean.links),
  };
  store.update("cases", c.id, { board: clean });
  if (Object.values(changes).some((x) => x.length)) store.audit(c.id, actor(req), "board.updated", c.id, Object.fromEntries(Object.entries(changes).filter(([, v]) => v.length)));
  res.json(clean);
}));

app.get("/api/cases/:id/audit", wrap((req, res) => {
  need("cases", req.params.id);
  res.json(store.all("audit", { caseId: req.params.id }).slice().reverse());
}));

// ---------------------------------------------------------------------------
// Audit integrity and checkpoints

// Where in the log a problem is, without revealing another office's cases.
function visibleWhere(at) {
  if (!at) return null;
  const c = store.get("cases", at.caseId);
  const mineToo = auth.caseAccess(auth.current(), c) || at.caseId === officeLog();
  return mineToo ? at : { index: at.index, at: at.at, action: "(entry outside your office)", caseId: "(hidden)" };
}

app.get("/api/audit/verify", wrap((req, res) => {
  const r = store.verifyAudit();
  const anchors = anchorCheck();
  const out = { ...r, at: visibleWhere(r.at), anchors };
  if (r.ok && !anchors.ok) Object.assign(out, { ok: false, problem: anchors.problem });
  store.audit(officeLog(), actor(req), "audit.verified", "audit", { ok: out.ok, entries: r.entries, problem: out.problem ?? null });
  res.json(out);
}));

// A checkpoint is the entry count and the newest fingerprint at one moment.
// Kept outside Nyaya (printed, emailed, on other storage), it later proves
// the log up to that point was not rewritten, even by someone with full
// access to the server.
function checkpoint() {
  const r = store.verifyAudit();
  return { kind: "nyaya-audit-checkpoint", entries: r.entries, head: r.head ?? store.verifyAudit().head, at: new Date().toISOString(), intact: r.ok };
}

app.get("/api/audit/checkpoint", wrap((req, res) => {
  const cp = checkpoint();
  store.audit(officeLog(), actor(req), "audit.checkpoint_downloaded", "audit", { entries: cp.entries, head: cp.head });
  res.attachment(`nyaya-audit-checkpoint-${cp.at.slice(0, 10)}.json`).json(cp);
}));

app.post("/api/audit/compare", wrap((req, res) => {
  const { entries, head } = req.body ?? {};
  if (!Number.isInteger(Number(entries)) || !/^[0-9a-f]{64}$/.test(String(head))) throw bad("That is not a Nyaya audit checkpoint.");
  const r = store.matchCheckpoint({ entries, head });
  store.audit(officeLog(), actor(req), "audit.checkpoint_compared", "audit", { entries: Number(entries), ok: r.ok });
  res.json(r);
}));

// Automatic anchoring: with NYAYA_ANCHOR_DIR set (ideally storage the Nyaya
// server cannot rewrite, such as a write-once bucket or another machine's
// share), a checkpoint is appended there every hour and at start-up, and
// every integrity check compares the log against all of them.
const ANCHOR_DIR = process.env.NYAYA_ANCHOR_DIR ? path.resolve(process.env.NYAYA_ANCHOR_DIR) : null;
const ANCHOR_FILE = ANCHOR_DIR && path.join(ANCHOR_DIR, "nyaya-audit-anchors.jsonl");
function writeAnchor() {
  if (!ANCHOR_FILE) return;
  try {
    fs.mkdirSync(ANCHOR_DIR, { recursive: true });
    const cp = checkpoint();
    if (cp.entries) fs.appendFileSync(ANCHOR_FILE, `${JSON.stringify(cp)}\n`);
  } catch (e) { console.error(`Could not write audit anchor: ${e.message}`); }
}
function anchorCheck() {
  if (!ANCHOR_FILE) return { ok: true, configured: false };
  let lines = [];
  try { lines = fs.readFileSync(ANCHOR_FILE, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return { ok: true, configured: true, checked: 0 }; }
  for (const cp of lines) {
    const r = store.matchCheckpoint(cp);
    if (!r.ok) return { ok: false, configured: true, checked: lines.length, problem: `An automatic checkpoint from ${cp.at} no longer matches. ${r.problem}` };
  }
  return { ok: true, configured: true, checked: lines.length, last: lines.at(-1)?.at ?? null };
}
writeAnchor();
setInterval(writeAnchor, 3600e3).unref();

// ---------------------------------------------------------------------------
// Sign-in

app.post("/api/auth/login", wrap((req, res) => {
  const r = auth.attemptLogin(req.body?.username, req.body?.password);
  if (r.error) return res.status(401).json({ error: r.error });
  auth.startSession(res, r.user, req);
  res.json(auth.publicUser(r.user));
}));

app.post("/api/auth/logout", wrap((req, res) => {
  store.audit(officeLog(), actor(req), "auth.signed_out", req.user.id, {});
  auth.endSession(req, res);
  res.json({ ok: true });
}));

app.get("/api/auth/me", wrap((req, res) => res.json(auth.publicUser(req.user))));

// Demo accounts are listed on the sign-in page only while demo offices exist.
app.get("/api/auth/demo", wrap((req, res) => {
  const demo = store.all("offices").filter((o) => o.demo);
  res.json(demo.length ? { offices: demo.map((o) => ({ name: o.name, users: store.all("users", { officeId: o.id }).filter((u) => u.active).map((u) => ({ username: u.username, name: u.name, role: u.role, admin: !!u.admin })) })) } : null);
}));

app.post("/api/auth/password", wrap((req, res) => {
  const { current: cur, next } = req.body ?? {};
  if (!auth.checkPassword(cur, req.user.passwordHash)) throw bad("Your current password is wrong.");
  const problem = auth.passwordProblem(next);
  if (problem) throw bad(problem);
  if (cur === next) throw bad("Choose a password different from the current one.");
  store.update("users", req.user.id, { passwordHash: auth.hashPassword(next), mustChangePassword: false, passwordChangedAt: new Date().toISOString() });
  // Sign out other sessions; keep this one.
  const keep = new Set(store.all("sessions", { userId: req.user.id }).filter((s) => Date.now() - s.lastSeen < 5000).map((s) => s.id));
  store.remove("sessions", (s) => s.userId === req.user.id && !keep.has(s.id));
  store.audit(officeLog(), actor(req), "auth.password_changed", req.user.id, {});
  res.json({ ok: true });
}));

// ---------------------------------------------------------------------------
// Office administration

const userRow = (u) => ({ id: u.id, username: u.username, name: u.name, role: u.role, admin: !!u.admin, active: u.active, mustChangePassword: !!u.mustChangePassword, lastLoginAt: u.lastLoginAt ?? null, locked: !!(u.lockedUntil && Date.now() < u.lockedUntil), createdAt: u.createdAt });

// Names and roles of the office's active users, for choosing case members.
app.get("/api/office/users", wrap((req, res) => {
  res.json(store.all("users", { officeId: req.user.officeId }).filter((u) => u.active).map((u) => ({ id: u.id, name: u.name, role: u.role })));
}));

app.get("/api/admin/users", wrap((req, res) => {
  requireAdmin(req);
  res.json(store.all("users", { officeId: req.user.officeId }).map(userRow));
}));

app.post("/api/admin/users", wrap((req, res) => {
  requireAdmin(req);
  const username = String(req.body.username ?? "").trim().toLowerCase();
  const name = String(req.body.name ?? "").trim().slice(0, 80);
  const role = String(req.body.role ?? "").trim().slice(0, 80);
  if (!/^[a-z0-9._-]{3,40}$/.test(username)) throw bad("Username: 3 to 40 letters, numbers, dots, dashes or underscores.");
  if (!name || !role) throw bad("Name and role are required.");
  if (store.all("users").some((u) => u.username === username)) throw bad("That username is taken.");
  const problem = auth.passwordProblem(req.body.password);
  if (problem) throw bad(`Temporary password: ${problem}`);
  const u = store.insert("users", { officeId: req.user.officeId, username, name, role, admin: !!req.body.admin, active: true, passwordHash: auth.hashPassword(req.body.password), mustChangePassword: true, createdAt: new Date().toISOString(), createdBy: req.user.name });
  store.audit(officeLog(), actor(req), "user.created", u.id, { username, name, role, admin: u.admin });
  res.json(userRow(u));
}));

app.patch("/api/admin/users/:id", wrap((req, res) => {
  requireAdmin(req);
  const u = need("users", req.params.id);
  const patch = {};
  for (const k of ["name", "role"]) if (req.body[k] != null) patch[k] = String(req.body[k]).trim().slice(0, 80) || u[k];
  if (req.body.admin != null) patch.admin = !!req.body.admin;
  if (req.body.active != null) patch.active = !!req.body.active;
  if (req.body.unlock) Object.assign(patch, { lockedUntil: null, failedLogins: 0 });
  if (req.body.password != null) {
    const problem = auth.passwordProblem(req.body.password);
    if (problem) throw bad(`Temporary password: ${problem}`);
    Object.assign(patch, { passwordHash: auth.hashPassword(req.body.password), mustChangePassword: true, lockedUntil: null, failedLogins: 0 });
  }
  const admins = store.all("users", { officeId: u.officeId }).filter((x) => x.admin && x.active && x.id !== u.id);
  if ((patch.admin === false || patch.active === false) && u.admin && !admins.length) throw bad("The office needs at least one active administrator.");
  if (u.id === req.user.id && patch.active === false) throw bad("You cannot disable your own account.");
  const before = Object.fromEntries(Object.keys(patch).filter((k) => !["passwordHash", "lockedUntil", "failedLogins"].includes(k)).map((k) => [k, u[k]]));
  store.update("users", u.id, patch);
  if (patch.active === false || patch.passwordHash) auth.endAllSessions(u.id);
  const after = Object.fromEntries(Object.keys(before).map((k) => [k, u[k]]));
  store.audit(officeLog(), actor(req), "user.updated", u.id, { username: u.username, before, after, ...(patch.passwordHash ? { passwordReset: true } : {}), ...(req.body.unlock ? { unlocked: true } : {}) });
  res.json(userRow(u));
}));

// Signed-in sessions of the office's people. Ending one signs that browser
// out at its next request.
function agentLabel(a = "") {
  const browser = /Edg\//.test(a) ? "Edge" : /Chrome\//.test(a) ? "Chrome" : /Firefox\//.test(a) ? "Firefox" : /Safari\//.test(a) ? "Safari" : a ? "Other browser" : "Unknown";
  const os = /Windows/.test(a) ? "Windows" : /Mac OS X|Macintosh/.test(a) ? "macOS" : /Android/.test(a) ? "Android" : /iPhone|iPad/.test(a) ? "iOS" : /Linux/.test(a) ? "Linux" : "";
  return os ? `${browser} on ${os}` : browser;
}

app.get("/api/admin/sessions", wrap((req, res) => {
  requireAdmin(req);
  const mineNow = auth.sessionIdOf(req);
  const users = Object.fromEntries(store.all("users", { officeId: req.user.officeId }).map((u) => [u.id, u]));
  res.json(store.all("sessions").filter((s) => users[s.userId] && auth.sessionLive(s)).map((s) => ({
    id: s.id, userId: s.userId, name: users[s.userId].name, role: users[s.userId].role,
    startedAt: s.createdAt, lastSeen: new Date(s.lastSeen).toISOString(), expiresAt: new Date(s.expiresAt).toISOString(),
    ip: s.ip ?? null, device: agentLabel(s.agent), current: s.id === mineNow,
  })).sort((a, b) => b.lastSeen.localeCompare(a.lastSeen)));
}));

app.delete("/api/admin/sessions/:sid", wrap((req, res) => {
  requireAdmin(req);
  const s = store.get("sessions", req.params.sid);
  const u = s && store.get("users", s.userId);
  if (!u || u.officeId !== req.user.officeId) throw Object.assign(new Error("Session not found."), { status: 404 });
  if (s.id === auth.sessionIdOf(req)) throw bad("This is your own session: use Sign out.");
  store.remove("sessions", (x) => x.id === s.id);
  store.audit(officeLog(), actor(req), "auth.session_ended", u.id, { username: u.username, device: agentLabel(s.agent), ip: s.ip ?? null });
  res.json({ ok: true });
}));

app.post("/api/admin/users/:id/signout", wrap((req, res) => {
  requireAdmin(req);
  const u = need("users", req.params.id);
  const mineNow = auth.sessionIdOf(req);
  const n = store.all("sessions", { userId: u.id }).filter((s) => s.id !== mineNow).length;
  store.remove("sessions", (s) => s.userId === u.id && s.id !== mineNow);
  store.audit(officeLog(), actor(req), "auth.signed_out_everywhere", u.id, { username: u.username, sessions: n });
  res.json({ ended: n });
}));

// Expired sessions are cleared out every hour.
setInterval(() => { const now = Date.now(); if (store.all("sessions").some((s) => !auth.sessionLive(s, now))) store.remove("sessions", (s) => !auth.sessionLive(s, now)); }, 3600e3).unref();

// Once a real office exists, its administrator can delete the demo offices
// (whose shared password is public) with all their cases and accounts.
app.get("/api/admin/demo", wrap((req, res) => {
  requireAdmin(req);
  const demo = store.all("offices").filter((o) => o.demo);
  res.json({ canRemove: !store.get("offices", req.user.officeId)?.demo, offices: demo.map((o) => ({ name: o.name, users: store.all("users", { officeId: o.id }).length, cases: store.all("cases", { officeId: o.id }).length })) });
}));

app.post("/api/admin/demo/remove", wrap((req, res) => {
  requireAdmin(req);
  if (store.get("offices", req.user.officeId)?.demo) throw Object.assign(new Error("Demo offices can only be removed by an administrator of a real office (create one with npm run setup)."), { status: 403 });
  if (String(req.body.confirm ?? "").trim().toLowerCase() !== "remove demo") throw bad('Type "remove demo" to confirm.');
  const counts = removeDemoOffices(actor(req), officeLog());
  if (!counts) throw bad("There are no demo offices.");
  res.json(counts);
}));

app.patch("/api/admin/office", wrap((req, res) => {
  requireAdmin(req);
  const o = need("offices", req.user.officeId);
  const before = JSON.parse(JSON.stringify(o.settings ?? {}));
  const s = { ...o.settings, retention: { ...o.settings?.retention } };
  if (req.body.requireDraftApproval != null) s.requireDraftApproval = !!req.body.requireDraftApproval;
  if (req.body.closedCaseYears != null) {
    const y = Number(req.body.closedCaseYears);
    if (!Number.isFinite(y) || y < 1 || y > 100) throw bad("Retention must be between 1 and 100 years.");
    s.retention.closedCaseYears = y;
  }
  if (req.body.name) o.name = String(req.body.name).trim().slice(0, 120);
  store.update("offices", o.id, { settings: s, name: o.name });
  store.audit(officeLog(), actor(req), "office.settings_changed", o.id, { before, after: s });
  res.json(auth.publicUser(req.user).office);
}));

// ---------------------------------------------------------------------------
// Case access and legal hold

const ACCESS = ["edit", "view"];
const canManage = (req, c) => req.user.admin || auth.caseAccess(req.user, c) === "edit";

app.get("/api/cases/:id/members", wrap((req, res) => {
  const c = need("cases", req.params.id);
  res.json((c.members ?? []).map((m) => ({ ...m, ...(store.get("users", m.userId) ? { name: store.get("users", m.userId).name, role: store.get("users", m.userId).role, active: store.get("users", m.userId).active } : { name: "(removed user)" }) })));
}));

app.put("/api/cases/:id/members", wrap((req, res) => {
  const c = need("cases", req.params.id);
  if (!canManage(req, c)) throw Object.assign(new Error("Only people with edit access can change who has access."), { status: 403 });
  const list = Array.isArray(req.body.members) ? req.body.members : [];
  const seen = new Set();
  const members = [];
  for (const m of list) {
    const u = store.get("users", m.userId);
    if (!u || u.officeId !== c.officeId) throw bad("Members must be people in this office.");
    if (!ACCESS.includes(m.access)) throw bad("Access must be edit or view.");
    if (seen.has(u.id)) continue;
    seen.add(u.id);
    members.push({ userId: u.id, access: m.access });
  }
  if (!members.some((m) => m.access === "edit") && !store.all("users", { officeId: c.officeId }).some((u) => u.admin && u.active)) throw bad("Someone must keep edit access.");
  const names = (ms) => ms.map((m) => `${store.get("users", m.userId)?.name ?? m.userId} (${m.access})`);
  const before = names(c.members ?? []);
  store.update("cases", c.id, { members });
  store.audit(c.id, actor(req), "case.access_changed", c.id, { before, after: names(members) });
  res.json(members);
}));

app.put("/api/cases/:id/hold", wrap((req, res) => {
  const c = need("cases", req.params.id);
  if (!req.user.admin && !auth.SUPERVISOR.test(req.user.role) && !DECIDER.test(req.user.role)) throw Object.assign(new Error("Only an attorney, supervisor or administrator can place or lift a legal hold."), { status: 403 });
  const on = !!req.body.on;
  const reason = String(req.body.reason ?? "").trim().slice(0, 1000);
  if (!reason) throw bad(`Give a reason for ${on ? "placing" : "lifting"} the hold.`);
  const before = c.legalHold ?? null;
  const hold = on ? { on: true, reason, by: req.user.name, at: new Date().toISOString() } : null;
  store.update("cases", c.id, { legalHold: hold });
  store.audit(c.id, actor(req), on ? "case.hold_placed" : "case.hold_lifted", c.id, { reason, before: before ? { hold: `On (${before.reason})` } : { hold: "Off" }, after: { hold: on ? `On (${reason})` : "Off" } });
  res.json(c);
}));

// ---------------------------------------------------------------------------
// Retention. A closed case past the office's retention period, and not on
// legal hold, can be disposed of by an administrator: its evidence, work
// product and notes are deleted. The case record, its audit log and a
// manifest of what was deleted (names and fingerprints) are kept.

const CLOSED = /^(closed|dismissed|resolved|settled|concluded|archived)/i;
const addYears = (iso, y) => { const d = new Date(iso); d.setFullYear(d.getFullYear() + y); return d.toISOString(); };

function retentionRow(c, years) {
  const dueAt = c.closedAt ? addYears(c.closedAt, years) : null;
  const state = c.disposed ? "disposed" : c.legalHold?.on ? "hold" : !c.closedAt ? "open" : dueAt <= new Date().toISOString() ? "due" : "retained";
  return { id: c.id, title: c.title, caseNumber: c.caseNumber, status: c.status, closedAt: c.closedAt ?? null, dueAt, state, legalHold: c.legalHold ?? null, disposedAt: c.disposedAt ?? null, disposedBy: c.disposedBy ?? null };
}

app.get("/api/admin/retention", wrap((req, res) => {
  requireAdmin(req);
  const years = store.get("offices", req.user.officeId)?.settings?.retention?.closedCaseYears ?? 7;
  res.json({ years, cases: store.all("cases").filter((c) => c.officeId === req.user.officeId).map((c) => retentionRow(c, years)) });
}));


app.post("/api/admin/retention/:id/dispose", wrap((req, res) => {
  requireAdmin(req);
  const c = need("cases", req.params.id);
  const years = store.get("offices", req.user.officeId)?.settings?.retention?.closedCaseYears ?? 7;
  const row = retentionRow(c, years);
  if (row.state !== "due") throw bad({ disposed: "This case was already disposed of.", hold: "This case is on legal hold.", open: "Only closed cases can be disposed of.", retained: `This case is retained until ${row.dueAt?.slice(0, 10)}.` }[row.state]);
  if (String(req.body.confirm ?? "").trim() !== (c.caseNumber || c.id)) throw bad(`Type the case number (${c.caseNumber || c.id}) to confirm.`);
  const manifest = store.all("sources", { caseId: c.id }).map((s) => ({ name: s.name, sha256: s.sha256 ?? s.hash ?? null }));
  const counts = Object.fromEntries(CASE_CONTENT.map((col) => [col, store.all(col, { caseId: c.id }).length]));
  const files = new Set(store.all("sources", { caseId: c.id }).map((s) => s.storedAs).filter(Boolean));
  const stillUsed = new Set(store.all("sources").filter((s) => s.caseId !== c.id).map((s) => s.storedAs));
  for (const col of CASE_CONTENT) store.remove(col, (r) => r.caseId === c.id);
  for (const f of files) if (!stillUsed.has(f)) store.removeFile(f);
  store.update("cases", c.id, { disposed: true, disposedAt: new Date().toISOString(), disposedBy: req.user.name, board: null, expected: [], deadlines: [] });
  store.audit(c.id, actor(req), "case.disposed", c.id, { retentionYears: years, closedAt: c.closedAt, counts, manifest, reason: String(req.body.reason ?? "").slice(0, 500) });
  res.json(retentionRow(c, years));
}));

// ---------------------------------------------------------------------------
// Item history and restore. Every manual change is recorded in the audit log
// with the values it replaced; restoring applies those values as a new,
// recorded change. Nothing is erased.

const HISTORY = {
  CASE: { col: "cases", kind: "case", fields: ["title", "caseNumber", "jurisdiction", "matterType", "status", "expected", "deadlines", "team"] },
  EV: { col: "events", kind: "event", fields: ["state", "note", "title", "date", "time", "supports"] },
  ISS: { col: "issues", kind: "issue", fields: ["label", "description", "authority", "links", "missing", "questions"] },
  CX: { col: "contradictions", kind: "contradiction", fields: ["disposition", "rationale"] },
  DQ: { col: "disclosures", kind: "disclosure", fields: ["status", "rationale", "productionId"] },
  AS: { col: "assertions", kind: "assertion", fields: ["status", "text"] },
  RT: { col: "tables", kind: "table", fields: ["title", "columns", "rows"] },
};
const historyOf = (id) => HISTORY[String(id).split("-")[0]] ?? null;
// Entries whose "before" can be put back. Creation, AI runs and views cannot.
const RESTORABLE = /^(case\.updated|event\.updated|issue\.updated|contradiction\.reviewed|disclosure\.decided|assertion\.(accepted|rejected|flagged|edited|unreviewed)|table\.updated|\w+\.restored)$/;

function restoreValues(entry) {
  const h = historyOf(entry.target);
  const before = entry.detail?.before;
  if (!h || !RESTORABLE.test(entry.action) || !before || typeof before !== "object") return null;
  const vals = Object.fromEntries(h.fields.filter((f) => f in before).map((f) => [f, before[f]]));
  // Older table entries kept column labels only; those cannot be restored.
  if (vals.columns && vals.columns.some((c) => typeof c !== "object")) delete vals.columns;
  return Object.keys(vals).length ? vals : null;
}

app.get("/api/items/:id/history", wrap((req, res) => {
  const h = historyOf(req.params.id);
  if (!h) throw bad("This kind of item has no change history.");
  const item = need(h.col, req.params.id);
  let entries = store.all("audit", { target: item.id });
  if (h.col === "cases") entries = entries.filter((e) => /^(case|board)\./.test(e.action));
  res.json({
    kind: h.kind,
    current: Object.fromEntries(h.fields.map((f) => [f, item[f]])),
    entries: entries.slice().reverse().map((e) => ({ ...e, restore: restoreValues(e) })),
  });
}));

app.post("/api/audit/:entryId/restore", wrap((req, res) => {
  const entry = need("audit", req.params.entryId);
  const vals = restoreValues(entry);
  if (!vals) throw bad("This change cannot be restored.");
  const h = historyOf(entry.target);
  const item = need(h.col, entry.target);
  if (item.archived) throw bad("Restore the archived item first.");
  const who = actor(req);
  const note = String(req.body?.note ?? "").trim().slice(0, 1000);
  const patch = { ...vals };
  const now = new Date().toISOString();
  if (h.col === "disclosures") {
    if (!DECIDER.test(who.role)) throw Object.assign(new Error(`Only an attorney can restore a disclosure decision. Current role: ${who.role}.`), { status: 403 });
    const decided = patch.status && patch.status !== "pending_review";
    if (patch.status) Object.assign(patch, { decidedBy: decided ? who.name : null, decidedAt: decided ? now : null });
  }
  if (h.col === "contradictions" && patch.disposition) Object.assign(patch, { reviewer: patch.disposition === "open" ? null : who.name, reviewedAt: patch.disposition === "open" ? null : now });
  const current = Object.fromEntries(Object.keys(vals).map((k) => [k, item[k]]));
  if (JSON.stringify(current) === JSON.stringify(vals)) throw bad("The item already has these values.");
  if (h.col === "assertions") item.history.push({ at: now, by: who.name, role: who.role, action: "restored", note: note || `Restored values from before the change of ${entry.at}`, before: item.text !== vals.text ? item.text : undefined });
  store.update(h.col, item.id, patch);
  store.audit(item.caseId ?? item.id, who, `${h.kind}.restored`, item.id, { before: current, after: vals, restoredFrom: entry.id, restoredFromAt: entry.at, note });
  res.json(item);
}));

// ---------------------------------------------------------------------------
// Sources

app.post("/api/cases/:id/sources", upload.array("files"), wrap(async (req, res) => {
  const c = need("cases", req.params.id);
  if (!req.files?.length) throw bad("No files received");
  const out = [];
  for (const f of req.files) {
    const originalName = Buffer.from(f.originalname, "latin1").toString("utf8");
    out.push(await ingestFile({ caseId: c.id, originalName, buffer: f.buffer, mime: f.mimetype, meta: { kind: req.body.kind, custodian: req.body.custodian, origin: req.body.origin || "Upload" }, actor: actor(req) }));
  }
  res.json(out);
}));

app.get("/api/sources/:id/original", wrap((req, res) => {
  const s = need("sources", req.params.id);
  store.audit(s.caseId, actor(req), "source.original_viewed", s.id, { name: s.name });
  res.attachment(s.name).type(path.extname(s.name) || "application/octet-stream").send(store.readFile(s.storedAs));
}));

// Getting text for scans, photos and recordings. Each sends the original to
// an outside service, so a person starts it; the text is labelled with where
// it came from and the original file remains the evidence.
function needsText(s, kind) {
  const conv = conversionFor(s);
  if (s.passageCount > 0) throw conflict("This source already has text.");
  if (kind && conv !== kind) throw bad(kind === "ocr" ? "Only scanned PDFs and photos can be read this way." : "Only audio and video can be transcribed.");
}

app.post("/api/sources/:id/read", wrap(async (req, res) => {
  const s = need("sources", req.params.id);
  needsText(s, "ocr");
  if (ai.aiStatus("ocr").mode !== "claude") throw bad("Reading scans needs Claude, which is not configured (offline mode). Attach a typed transcript instead.");
  const r = await ai.readScanned({ buffer: store.readFile(s.storedAs), ext: path.extname(s.name).toLowerCase(), name: s.name });
  attachText({ source: s, pages: r.pages, textFrom: { method: "ocr", model: r.model, illegible: r.illegible, notes: r.notes }, actor: actor(req) });
  res.json(s);
}));

app.post("/api/sources/:id/transcribe", wrap(async (req, res) => {
  const s = need("sources", req.params.id);
  needsText(s, "transcribe");
  const r = await transcribe({ buffer: store.readFile(s.storedAs), name: s.name, mime: s.mime });
  attachText({ source: s, pages: [r.text], textFrom: { method: "transcription", service: r.service, model: r.model, language: r.language, duration: r.duration }, actor: actor(req) });
  res.json(s);
}));

// A transcript typed or prepared by a person (or an outside transcription
// firm). Text or a file; "[00:01:23] SPEAKER: words" lines become timecoded
// passages and "[Page 2]" lines start a new page.
app.post("/api/sources/:id/transcript", upload.single("file"), wrap(async (req, res) => {
  const s = need("sources", req.params.id);
  needsText(s, null);
  const preparedBy = String(req.body.preparedBy ?? "").trim().slice(0, 200);
  let pages;
  if (req.file) pages = await extractText(req.file.buffer, Buffer.from(req.file.originalname, "latin1").toString("utf8"), req.file.mimetype);
  else pages = [String(req.body.text ?? "")];
  if (!pages.join("").trim()) throw bad("The transcript is empty.");
  attachText({ source: s, pages, textFrom: { method: "manual", preparedBy: preparedBy || null, file: req.file ? Buffer.from(req.file.originalname, "latin1").toString("utf8") : null }, actor: actor(req) });
  res.json(s);
}));

app.post("/api/sources/:id/analyze", wrap(async (req, res) => {
  const s = need("sources", req.params.id);
  if (s.status !== "processed") throw bad(`Source is "${s.status}" and has no indexed text to analyse.`);
  const c = need("cases", s.caseId);
  const { sources, passages } = caseData(c.id);
  const result = await ai.extractFromSource({ caseRec: c, sources, source: s, passages });
  const existingText = new Set(store.all("assertions", { caseId: c.id }).map((a) => a.text.toLowerCase()));
  const method = result.mode === "claude" ? "ai" : "heuristic";
  let nA = 0;
  let nE = 0;
  for (const a of result.assertions) {
    if (existingText.has(a.text.toLowerCase())) continue;
    store.insert("assertions", { caseId: c.id, text: a.text, attributedTo: a.attributed_to, kind: a.kind, method, model: result.model, confidence: a.confidence, support: a.passage_ids, conflicts: [], status: "unreviewed", history: [], createdAt: new Date().toISOString(), fromSource: s.id }, { persist: false });
    nA++;
  }
  for (const e of result.events) {
    store.insert("events", { caseId: c.id, title: e.title, date: e.date, time: e.time, supports: e.passage_ids.map((id) => ({ passageId: id, claimedTime: e.time_text })), state: "unreviewed", location: e.location, actors: e.actors, note: "", method, model: result.model }, { persist: false });
    nE++;
  }
  store.audit(c.id, actor(req), "source.analyzed", s.id, { mode: result.mode, model: result.model, assertions: nA, events: nE }, { persist: false });
  store.save();
  res.json({ mode: result.mode, model: result.model, assertions: nA, events: nE });
}));

// ---------------------------------------------------------------------------
// Ask Nyaya, contradiction scan, adversarial review

app.post("/api/cases/:id/ask", wrap(async (req, res) => {
  const c = need("cases", req.params.id);
  const question = String(req.body.question || "").trim();
  if (!question) throw bad("question is required");
  const { sources, passages } = caseData(c.id);
  const answer = await ai.answerQuestion({ caseRec: c, sources, passages, question });
  const rec = store.insert("qa", { caseId: c.id, question, ...answer, askedBy: actor(req).name, at: new Date().toISOString() });
  store.audit(c.id, actor(req), "nyaya.asked", rec.id, { question, mode: answer.mode, model: answer.model, abstained: answer.abstained });
  res.json(rec);
}));

app.post("/api/cases/:id/contradictions/scan", wrap(async (req, res) => {
  const c = need("cases", req.params.id);
  const { sources, passages } = caseData(c.id);
  const result = await ai.findContradictions({ caseRec: c, sources, passages, events: store.all("events", { caseId: c.id }) });
  const existing = store.all("contradictions", { caseId: c.id });
  const key = (a, b) => [a, b].sort().join("|");
  const seen = new Set(existing.map((x) => key(x.a, x.b)));
  let added = 0;
  for (const x of result.contradictions) {
    if (seen.has(key(x.passage_a, x.passage_b))) continue;
    seen.add(key(x.passage_a, x.passage_b));
    store.insert("contradictions", { caseId: c.id, a: x.passage_a, b: x.passage_b, category: x.category, description: x.description, disposition: "open", rationale: "", reviewer: null, reviewedAt: null, method: result.mode === "claude" ? "ai" : "heuristic", model: result.model }, { persist: false });
    added++;
  }
  store.audit(c.id, actor(req), "contradictions.scanned", c.id, { mode: result.mode, model: result.model, found: result.contradictions.length, added }, { persist: false });
  store.save();
  res.json({ mode: result.mode, model: result.model, found: result.contradictions.length, added, note: result.note ?? null });
}));

app.post("/api/cases/:id/challenge", wrap(async (req, res) => {
  const c = need("cases", req.params.id);
  const { sources, passages } = caseData(c.id);
  const result = await ai.adversarialReview({ caseRec: c, sources, passages, theory: String(req.body.theory || "") });
  store.audit(c.id, actor(req), "nyaya.challenge", c.id, { mode: result.mode, model: result.model, items: result.items.length });
  res.json(result);
}));

// ---------------------------------------------------------------------------
// Assertion ledger

app.post("/api/cases/:id/assertions", wrap((req, res) => {
  const c = need("cases", req.params.id);
  const { text, attributedTo = "", support = [], kind = "fact" } = req.body;
  if (!text?.trim()) throw bad("text is required");
  const valid = support.filter((id) => store.get("passages", id)?.caseId === c.id);
  if (!valid.length) throw bad("An assertion must cite at least one passage from this case.");
  const a = store.insert("assertions", { caseId: c.id, text: text.trim(), attributedTo, kind, method: "manual", model: null, confidence: 1, support: valid, conflicts: [], status: "unreviewed", history: [], createdAt: new Date().toISOString(), createdBy: actor(req).name });
  store.audit(c.id, actor(req), "assertion.created", a.id, { text: a.text, support: valid });
  res.json(a);
}));

const ASSERTION_ACTIONS = { accept: "accepted", reject: "rejected", flag: "flagged", edit: "edited", reopen: "unreviewed" };

app.patch("/api/assertions/:id", wrap((req, res) => {
  const a = need("assertions", req.params.id);
  const { action, text, note = "" } = req.body;
  const status = ASSERTION_ACTIONS[action];
  if (!status) throw bad(`action must be one of ${Object.keys(ASSERTION_ACTIONS).join(", ")}`);
  if ((action === "reject" || action === "flag") && !note.trim()) throw bad("A reason is required to reject or flag.");
  const who = actor(req);
  const before = { status: a.status, text: a.text };
  const patch = { status };
  if (action === "edit") {
    if (!text?.trim()) throw bad("Edited text is required.");
    patch.text = text.trim();
  }
  a.history.push({ at: new Date().toISOString(), by: who.name, role: who.role, action: status, note, before: action === "edit" ? before.text : undefined });
  store.update("assertions", a.id, patch);
  store.audit(a.caseId, who, `assertion.${status}`, a.id, { before, after: { status, text: patch.text ?? a.text }, note });
  res.json(a);
}));

// ---------------------------------------------------------------------------
// Timeline

app.post("/api/cases/:id/events", wrap((req, res) => {
  const c = need("cases", req.params.id);
  const { title, date = "", time = "", passageId, claimedTime = "", note = "" } = req.body;
  if (!title?.trim()) throw bad("title is required");
  if (!passageId || store.get("passages", passageId)?.caseId !== c.id) throw bad("An event must cite a passage from this case.");
  const e = store.insert("events", { caseId: c.id, title: title.trim(), date, time, supports: [{ passageId, claimedTime }], state: "unreviewed", location: "", actors: [], note, method: "manual" });
  store.audit(c.id, actor(req), "event.created", e.id, { title: e.title });
  res.json(e);
}));

app.patch("/api/events/:id", wrap((req, res) => {
  const e = need("events", req.params.id);
  const allowed = ["state", "note", "title", "date", "time"];
  const patch = Object.fromEntries(Object.entries(req.body).filter(([k]) => allowed.includes(k)));
  if (patch.state && !["unreviewed", "confirmed", "disputed", "rejected"].includes(patch.state)) throw bad("invalid state");
  if (req.body.addSupport) {
    const { passageId, claimedTime = "" } = req.body.addSupport;
    if (store.get("passages", passageId)?.caseId !== e.caseId) throw bad("Passage not in this case.");
    patch.supports = [...e.supports, { passageId, claimedTime }];
  }
  const before = Object.fromEntries(Object.keys(patch).map((k) => [k, e[k]]));
  store.update("events", e.id, patch);
  store.audit(e.caseId, actor(req), "event.updated", e.id, { before, after: patch });
  res.json(e);
}));

// ---------------------------------------------------------------------------
// Issues / elements matrix

app.post("/api/cases/:id/issues", wrap((req, res) => {
  const c = need("cases", req.params.id);
  const { label, description = "", authority = "", kind = c.mode === "prosecution" ? "element" : "issue" } = req.body;
  if (!label?.trim()) throw bad("label is required");
  const i = store.insert("issues", { caseId: c.id, label: label.trim(), kind, description, authority, links: [], missing: [], questions: [] });
  store.audit(c.id, actor(req), "issue.created", i.id, { label: i.label });
  res.json(i);
}));

app.patch("/api/issues/:id", wrap((req, res) => {
  const i = need("issues", req.params.id);
  const patch = {};
  if (req.body.addLink) {
    const { passageId, relation } = req.body.addLink;
    if (!["supporting", "contrary"].includes(relation)) throw bad("relation must be supporting or contrary");
    if (store.get("passages", passageId)?.caseId !== i.caseId) throw bad("Passage not in this case.");
    if (!i.links.some((l) => l.passageId === passageId && l.relation === relation)) patch.links = [...i.links, { passageId, relation }];
  }
  if (req.body.removeLink) patch.links = i.links.filter((l) => !(l.passageId === req.body.removeLink.passageId && l.relation === req.body.removeLink.relation));
  if (req.body.addMissing) patch.missing = [...i.missing, String(req.body.addMissing)];
  if (req.body.addQuestion) patch.questions = [...i.questions, String(req.body.addQuestion)];
  if (req.body.removeMissing != null) patch.missing = i.missing.filter((_, idx) => idx !== req.body.removeMissing);
  if (req.body.removeQuestion != null) patch.questions = i.questions.filter((_, idx) => idx !== req.body.removeQuestion);
  for (const k of ["label", "description", "authority"]) if (req.body[k] != null) patch[k] = req.body[k];
  const before = Object.fromEntries(Object.keys(patch).map((k) => [k, i[k]]));
  store.update("issues", i.id, patch);
  store.audit(i.caseId, actor(req), "issue.updated", i.id, { before, after: patch });
  res.json(i);
}));

// ---------------------------------------------------------------------------
// Contradictions

app.patch("/api/contradictions/:id", wrap((req, res) => {
  const x = need("contradictions", req.params.id);
  const { disposition, rationale = "" } = req.body;
  if (!["open", "material", "not_material", "needs_investigation", "not_a_conflict"].includes(disposition)) throw bad("invalid disposition");
  if (disposition !== "open" && !rationale.trim()) throw bad("A rationale is required for a disposition.");
  const who = actor(req);
  const before = { disposition: x.disposition, rationale: x.rationale };
  store.update("contradictions", x.id, { disposition, rationale, reviewer: who.name, reviewedAt: new Date().toISOString() });
  store.audit(x.caseId, who, "contradiction.reviewed", x.id, { before, after: { disposition, rationale } });
  res.json(x);
}));

// ---------------------------------------------------------------------------
// Disclosure review queue (prosecution). Nyaya never decides; a named
// attorney records the decision and rationale.

const DECIDER = /attorney|dda|prosecutor|supervis|counsel|partner|associate/i;

app.post("/api/cases/:id/disclosures", wrap((req, res) => {
  const c = need("cases", req.params.id);
  const { passageId, concern, note = "" } = req.body;
  if (store.get("passages", passageId)?.caseId !== c.id) throw bad("Passage not in this case.");
  const who = actor(req);
  const d = store.insert("disclosures", { caseId: c.id, passageId, concern, note, status: "pending_review", flaggedBy: who.name, flaggedAt: new Date().toISOString(), decidedBy: null, decidedAt: null, rationale: "", productionId: null });
  store.audit(c.id, who, "disclosure.flagged", d.id, { passageId, concern, note });
  res.json(d);
}));

app.patch("/api/disclosures/:id", wrap((req, res) => {
  const d = need("disclosures", req.params.id);
  const { status, rationale = "", productionId = null } = req.body;
  if (!["pending_review", "disclose", "do_not_disclose", "needs_supervisor"].includes(status)) throw bad("invalid status");
  const who = actor(req);
  if (["disclose", "do_not_disclose"].includes(status)) {
    if (!DECIDER.test(who.role)) throw Object.assign(new Error(`Disclosure decisions must be recorded by an attorney. Current role: ${who.role}.`), { status: 403 });
    if (!rationale.trim()) throw bad("A rationale is required for a disclosure decision.");
  }
  const before = { status: d.status, rationale: d.rationale, productionId: d.productionId };
  store.update("disclosures", d.id, { status, rationale, productionId, decidedBy: status === "pending_review" ? null : who.name, decidedAt: status === "pending_review" ? null : new Date().toISOString() });
  store.audit(d.caseId, who, "disclosure.decided", d.id, { before, after: { status, rationale, productionId } });
  res.json(d);
}));

// Manual contradiction, e.g. flagged from two cells of a review table.
app.post("/api/cases/:id/contradictions", wrap((req, res) => {
  const c = need("cases", req.params.id);
  const { a, b, category = "direct_conflict", description = "" } = req.body;
  for (const id of [a, b]) if (store.get("passages", id)?.caseId !== c.id) throw bad("Both passages must belong to this case.");
  if (a === b) throw bad("Pick two different passages.");
  if (!ai.CX_CATEGORIES.includes(category)) throw bad("invalid category");
  if (!description.trim()) throw bad("Describe how the two passages differ.");
  const key = [a, b].sort().join("|");
  if (store.all("contradictions", { caseId: c.id }).some((x) => [x.a, x.b].sort().join("|") === key)) throw bad("These two passages are already paired in Contradictions.");
  const x = store.insert("contradictions", { caseId: c.id, a, b, category, description: description.trim(), disposition: "open", rationale: "", reviewer: null, reviewedAt: null, method: "manual", model: null, createdBy: actor(req).name });
  store.audit(c.id, actor(req), "contradiction.created", x.id, { a, b, category, description: x.description });
  res.json(x);
}));

// ---------------------------------------------------------------------------
// Review tables

function cleanColumns(cols, existing = []) {
  const taken = new Set(existing.map((c) => c.id));
  return (cols || []).map((col) => {
    const lbl = String(col.label ?? "").trim().slice(0, 60);
    const question = String(col.question ?? "").trim().slice(0, 500);
    if (!lbl || !question) throw bad("Each column needs a label and a question.");
    let id = col.id && !taken.has(col.id) ? slug(col.id) : slug(lbl);
    while (taken.has(id)) id += "_";
    taken.add(id);
    return { id, label: lbl, question, kind: col.kind === "time" ? "time" : "text" };
  });
}

app.post("/api/cases/:id/tables", wrap((req, res) => {
  const c = need("cases", req.params.id);
  const tpl = TEMPLATES[req.body.template] ?? TEMPLATES.blank;
  const title = String(req.body.title || tpl.title).trim().slice(0, 120);
  const columns = cleanColumns(req.body.columns ?? tpl.columns);
  const rows = Array.isArray(req.body.rows) ? req.body.rows.filter((id) => store.get("sources", id)?.caseId === c.id) : "all";
  const t = store.insert("tables", { caseId: c.id, title, columns, rows, cells: {}, createdBy: actor(req).name, createdAt: new Date().toISOString() });
  store.audit(c.id, actor(req), "table.created", t.id, { title, columns: columns.map((x) => x.label), rows: rows === "all" ? "all processed sources" : rows.length });
  res.json(t);
}));

app.patch("/api/tables/:id", wrap((req, res) => {
  const t = need("tables", req.params.id);
  if (t.archived) throw bad("This table is archived. Restore it to change it.");
  const before = { title: t.title, columns: t.columns, rows: t.rows };
  const patch = {};
  if (req.body.title != null) patch.title = String(req.body.title).trim().slice(0, 120) || t.title;
  if (req.body.addColumn) patch.columns = [...t.columns, ...cleanColumns([req.body.addColumn], t.columns)];
  if (req.body.updateColumn) {
    const { id, label: lbl, question } = req.body.updateColumn;
    patch.columns = t.columns.map((col) => (col.id === id ? { ...col, label: String(lbl ?? col.label).trim() || col.label, question: String(question ?? col.question).trim() || col.question } : col));
  }
  if (req.body.removeColumn) patch.columns = t.columns.filter((col) => col.id !== req.body.removeColumn);
  if (req.body.rows === "all" || Array.isArray(req.body.rows)) patch.rows = req.body.rows === "all" ? "all" : req.body.rows.filter((id) => store.get("sources", id)?.caseId === t.caseId);
  store.update("tables", t.id, patch);
  store.audit(t.caseId, actor(req), "table.updated", t.id, { before, after: { title: t.title, columns: t.columns, rows: t.rows } });
  res.json(t);
}));

// Tables are archived, never deleted: the cells and their review history stay.
app.delete("/api/tables/:id", wrap((req, res) => {
  const t = need("tables", req.params.id);
  if (t.archived) throw bad("This table is already archived.");
  store.update("tables", t.id, { archived: true, archivedBy: actor(req).name, archivedAt: new Date().toISOString() });
  store.audit(t.caseId, actor(req), "table.archived", t.id, { title: t.title, cells: Object.keys(t.cells).length });
  res.json(t);
}));

app.post("/api/tables/:id/unarchive", wrap((req, res) => {
  const t = need("tables", req.params.id);
  if (!t.archived) throw bad("This table is not archived.");
  store.update("tables", t.id, { archived: false, archivedBy: null, archivedAt: null });
  store.audit(t.caseId, actor(req), "table.unarchived", t.id, { title: t.title });
  res.json(t);
}));

// Fill only cells that are empty or stale. Reviewed cells are never
// overwritten silently: if their source changed they are marked stale for a
// human to re-check instead.
app.post("/api/tables/:id/fill", wrap(async (req, res) => {
  const t = need("tables", req.params.id);
  if (t.archived) throw bad("This table is archived. Restore it to change it.");
  const c = need("cases", t.caseId);
  const { sources, passages } = caseData(c.id);
  const todo = [];
  for (const s of rowsFor(t)) {
    const cols = t.columns.filter((col) => {
      const why = needsFill(t, s, col);
      if (!why) return false;
      const cell = t.cells[cellKey(s.id, col.id)];
      if (cell && ["accepted", "edited"].includes(cell.review)) {
        if (!cell.stale) cell.stale = why;
        return false;
      }
      return true;
    });
    if (cols.length) todo.push({ source: s, cols });
  }
  const tally = { rows: todo.length, filled: 0, notStated: 0, unsupported: 0, reused: 0 };
  tally.reused = rowsFor(t).length * t.columns.length - todo.reduce((n, r) => n + r.cols.length, 0);
  let mode = ai.aiStatus("tables").mode;
  let model = null;
  const at = new Date().toISOString();
  const queue = [...todo];
  const errors = [];
  const worker = async () => {
    for (let job = queue.shift(); job; job = queue.shift()) {
      try {
        const r = await ai.fillReviewRow({ caseRec: c, sources, source: job.source, passages, columns: job.cols });
        mode = r.mode;
        model = r.model ?? model;
        for (const cell of r.cells) {
          const col = job.cols.find((x) => x.id === cell.columnId);
          t.cells[cellKey(job.source.id, cell.columnId)] = { value: cell.value, passageIds: cell.passageIds, status: cell.status, method: r.mode === "claude" ? "ai" : "heuristic", model: r.model, review: "unreviewed", sourceSha: job.source.sha256, question: col.question, at };
          tally[cell.status === "filled" ? "filled" : cell.status === "not_stated" ? "notStated" : "unsupported"]++;
        }
      } catch (err) {
        errors.push(`${job.source.name}: ${err.message}`);
      }
    }
  };
  await Promise.all(Array.from({ length: mode === "claude" ? 4 : 1 }, worker));
  store.update("tables", t.id, { cells: t.cells });
  store.audit(c.id, actor(req), "table.filled", t.id, { mode, model, ...tally, errors: errors.length });
  res.json({ mode, model, ...tally, errors });
}));

const CELL_ACTIONS = { accept: "accepted", edit: "edited", reject: "rejected", reopen: "unreviewed" };

app.patch("/api/tables/:id/cell", wrap((req, res) => {
  const t = need("tables", req.params.id);
  if (t.archived) throw bad("This table is archived. Restore it to change it.");
  const { row, col, action, value, note = "" } = req.body;
  const key = cellKey(row, col);
  const cell = t.cells[key];
  if (!cell) throw bad("That cell has not been filled yet.");
  const review = CELL_ACTIONS[action];
  if (!review) throw bad(`action must be one of ${Object.keys(CELL_ACTIONS).join(", ")}`);
  if (action === "reject" && !note.trim()) throw bad("A reason is required to reject a cell.");
  if (action === "edit" && !String(value ?? "").trim()) throw bad("Edited text is required.");
  const who = actor(req);
  const before = { value: cell.value, review: cell.review };
  cell.history = [...(cell.history ?? []), { at: new Date().toISOString(), by: who.name, role: who.role, action: review, note, before: action === "edit" ? cell.value : undefined }];
  cell.review = review;
  if (action === "edit") {
    cell.value = String(value).trim();
    if (cell.status === "not_stated") cell.status = cell.passageIds.length ? "filled" : "unsupported";
  }
  if (action === "accept" || action === "edit") {
    const s = store.get("sources", row);
    cell.sourceSha = s?.sha256 ?? cell.sourceSha;
    cell.question = t.columns.find((x) => x.id === col)?.question ?? cell.question;
    delete cell.stale;
  }
  store.update("tables", t.id, { cells: t.cells });
  store.audit(t.caseId, who, `table.cell_${review}`, t.id, { row, column: col, before, after: { value: cell.value, review }, note });
  res.json(cell);
}));

// ---------------------------------------------------------------------------
// Work product: documents, revisions, cite check, AI suggestions, Word export.
// A document is the current working copy; every saved state is an immutable
// revision; every action is an audit event. Restoring writes a new revision.

function caseRecord(caseId) {
  return {
    case: store.get("cases", caseId),
    ...caseData(caseId),
    sources: store.all("sources", { caseId }).map((s) => ({ ...s, conversion: conversionFor(s) })),
    assertions: store.all("assertions", { caseId }),
    events: store.all("events", { caseId }),
    issues: store.all("issues", { caseId }),
    contradictions: store.all("contradictions", { caseId }),
    disclosures: store.all("disclosures", { caseId }),
  };
}

const conflict = (msg) => Object.assign(new Error(msg), { status: 409 });
const forbidden = (msg) => Object.assign(new Error(msg), { status: 403 });
const DOC_STATUSES = ["draft", "in_review", "final", "archived"];

function assertEditable(d) {
  if (d.status === "final") throw conflict("This document is final. An attorney must reopen it as a draft before it can change.");
  if (d.status === "archived") throw conflict("This document is archived. Restore it to a draft before editing.");
}

function assertBase(d, base) {
  if (Number(base) !== d.revision) {
    throw conflict(`This document changed while you were working: revision ${d.revision} was saved by ${d.updatedBy}. Your text is still in the editor. Copy anything you need, then reload to see the latest version.`);
  }
}

function addRevision(d, { title = d.title, sections, kind, note = "", who, extra = {} }) {
  const at = new Date().toISOString();
  const number = (d.revision ?? 0) + 1;
  const r = store.insert("revisions", { caseId: d.caseId, documentId: d.id, number, title, sections: structuredClone(sections), kind, note, label: "", by: who.name, byId: who.id, role: who.role, at, ...extra }, { persist: false });
  Object.assign(d, { title, sections: structuredClone(sections), revision: number, updatedBy: who.name, updatedAt: at });
  return r;
}

const revisionSummary = ({ sections, ...r }) => ({ ...r, sectionCount: sections.length });
const words = (sections) => sections.reduce((n, s) => n + (s.body.replace(/\[\[[^\]]+\]\]/g, "").match(/\S+/g)?.length ?? 0), 0);
const docSummary = ({ sections, suggestions = [], ...d }) => ({ ...d, sectionCount: sections.length, words: words(sections), pendingSuggestions: suggestions.filter((s) => s.status === "pending").length });

function changedSections(before, after) {
  const prev = new Map(before.map((s) => [s.id, s]));
  const next = new Map(after.map((s) => [s.id, s]));
  return {
    edited: after.filter((s) => prev.has(s.id) && (prev.get(s.id).body !== s.body || prev.get(s.id).heading !== s.heading)).map((s) => s.heading),
    added: after.filter((s) => !prev.has(s.id)).map((s) => s.heading),
    removed: before.filter((s) => !next.has(s.id)).map((s) => s.heading),
  };
}

// ---------------------------------------------------------------------------
// Office library: templates and precedents shared across the office.
// Templates are structure (sections, guidance, office-approved fixed wording)
// and must be approved by an attorney before anyone drafts from them.
// Precedents are examples of past work: they shape structure and style only;
// nothing in a precedent is ever cited as a fact of this case.

const MODES = ["prosecution", "professional"];
const libMode = (m) => (MODES.includes(m) ? m : null);

function cleanTemplateBody(body, prev) {
  const title = String(body.title ?? prev?.title ?? "").trim().slice(0, drafts.LIMITS.title);
  if (!title) throw bad("A template needs a title.");
  const raw = Array.isArray(body.sections) ? body.sections : prev?.sections;
  if (!raw?.length) throw bad("A template needs at least one section.");
  if (raw.length > drafts.LIMITS.sections) throw bad(`A template can have at most ${drafts.LIMITS.sections} sections.`);
  const sections = raw.map(drafts.normalizeSection).filter((s) => s.heading.trim());
  if (!sections.length) throw bad("Every section needs a heading.");
  for (const s of sections) if (s.fill === "fixed" && !s.text.trim()) throw bad(`"${s.heading}" is set to fixed wording but has no text.`);
  return {
    title,
    category: drafts.CATEGORIES.includes(body.category) ? body.category : prev?.category ?? "Other",
    mode: body.mode !== undefined ? libMode(body.mode) : prev?.mode ?? null,
    description: String(body.description ?? prev?.description ?? "").slice(0, 1000),
    sections,
  };
}

const visibleTo = (mode) => (x) => !x.mode || !mode || x.mode === mode;

app.get("/api/office/templates", wrap((req, res) => {
  const list = mine("office_templates").filter((t) => t.status !== "archived" || req.query.all).filter(visibleTo(req.query.mode));
  res.json({ templates: list.sort((a, b) => a.title.localeCompare(b.title)), builders: drafts.BUILDERS, categories: drafts.CATEGORIES });
}));

app.post("/api/office/templates", wrap((req, res) => {
  const who = actor(req);
  const at = new Date().toISOString();
  const t = store.insert("office_templates", { ...cleanTemplateBody(req.body), status: "draft", version: 1, createdBy: who.name, createdAt: at, updatedBy: who.name, updatedById: who.id ?? null, updatedAt: at, versions: [], approvedBy: null, approvedAt: null, fromPrecedent: req.body.fromPrecedent ?? null, officeId: req.user.officeId }, { persist: false });
  store.audit(officeLog(), who, "template.created", t.id, { title: t.title }, { persist: false });
  store.save();
  res.json(t);
}));

app.put("/api/office/templates/:id", wrap((req, res) => {
  const t = need("office_templates", req.params.id);
  if (t.status === "archived") throw conflict("This template is archived.");
  const who = actor(req);
  // Any change to an approved template sends it back for approval. The
  // version it replaces is kept, so it can be compared and restored.
  const next = cleanTemplateBody(req.body, t);
  const changed = TEMPLATE_FIELDS.filter((k) => JSON.stringify(next[k] ?? null) !== JSON.stringify(t[k] ?? null));
  if (!changed.length) return res.json(t);
  keepTemplateVersion(t);
  Object.assign(t, next, { status: "draft", version: t.version + 1, updatedBy: who.name, updatedById: who.id ?? null, updatedAt: new Date().toISOString(), approvedBy: null, approvedAt: null });
  store.audit(officeLog(), who, "template.edited", t.id, { title: t.title, version: t.version, changed, sectionsBefore: t.versions.at(-1).sections.map((s) => s.heading), sectionsAfter: t.sections.map((s) => s.heading) }, { persist: false });
  store.save();
  res.json(t);
}));

const TEMPLATE_FIELDS = ["title", "category", "mode", "description", "sections"];
function keepTemplateVersion(t) {
  t.versions ??= [];
  t.versions.push({ version: t.version, ...Object.fromEntries(TEMPLATE_FIELDS.map((k) => [k, t[k] ?? null])), status: t.status, updatedBy: t.updatedBy, updatedAt: t.updatedAt, approvedBy: t.approvedBy ?? null, approvedAt: t.approvedAt ?? null });
  if (t.versions.length > 100) t.versions.splice(0, t.versions.length - 100);
}

// Puts an earlier version back as a new version (awaiting approval again).
app.post("/api/office/templates/:id/restore", wrap((req, res) => {
  const t = need("office_templates", req.params.id);
  if (t.status === "archived") throw conflict("This template is archived. Restore it from the archive first.");
  const v = (t.versions ?? []).find((x) => x.version === Number(req.body.version));
  if (!v) throw Object.assign(new Error("That version was not found."), { status: 404 });
  const who = actor(req);
  keepTemplateVersion(t);
  Object.assign(t, Object.fromEntries(TEMPLATE_FIELDS.map((k) => [k, v[k]])), { status: "draft", version: t.version + 1, updatedBy: who.name, updatedById: who.id ?? null, updatedAt: new Date().toISOString(), approvedBy: null, approvedAt: null });
  store.audit(officeLog(), who, "template.restored", t.id, { title: t.title, version: t.version, restoredFrom: v.version, note: String(req.body.note ?? "").slice(0, 500) }, { persist: false });
  store.save();
  res.json(t);
}));

app.post("/api/office/templates/:id/:action(approve|archive|unapprove|unarchive)", wrap((req, res) => {
  const t = need("office_templates", req.params.id);
  const who = actor(req);
  if (!DECIDER.test(who.role)) throw forbidden(`Only an attorney or supervisor can ${req.params.action} office templates. Current role: ${who.role}.`);
  const at = new Date().toISOString();
  if (req.params.action === "approve") {
    if (t.status !== "draft") throw conflict(t.status === "archived" ? "This template is archived." : "This version is already approved.");
    // Four eyes: with the office's approval rule on, the person who wrote this
    // version cannot approve it.
    const office = store.get("offices", req.user?.officeId);
    if (office?.settings?.requireDraftApproval !== false && t.updatedById && t.updatedById === who.id) throw forbidden("You made this version, so another attorney or supervisor must approve it.");
    Object.assign(t, { status: "approved", approvedBy: who.name, approvedAt: at });
  }
  if (req.params.action === "unarchive") { if (t.status !== "archived") throw conflict("This template is not archived."); Object.assign(t, { status: "draft", approvedBy: null, approvedAt: null }); }
  if (req.params.action === "unapprove") Object.assign(t, { status: "draft", approvedBy: null, approvedAt: null });
  if (req.params.action === "archive") Object.assign(t, { status: "archived" });
  store.audit(officeLog(), who, `template.${req.params.action}d`, t.id, { title: t.title, version: t.version }, { persist: false });
  store.save();
  res.json(t);
}));

// Read an uploaded file and propose sections; nothing is saved.
app.post("/api/office/import-sections", upload.single("file"), wrap(async (req, res) => {
  if (!req.file) throw bad("Choose a file.");
  const text = (await extractText(req.file.buffer, req.file.originalname, req.file.mimetype)).join("\n\n");
  const sections = drafts.detectSections(text).map((s) => ({ heading: s.heading, guide: s.text.slice(0, 300), fill: "record", builder: "auto", text: s.text }));
  res.json({ title: req.file.originalname.replace(/\.[a-z0-9]+$/i, ""), sections });
}));

const precedentSummary = ({ text, ...p }) => ({ ...p, words: text.match(/\S+/g)?.length ?? 0, excerpt: text.slice(0, 400) });

app.get("/api/office/precedents", wrap((req, res) => {
  res.json(mine("precedents").filter((p) => p.status !== "archived" || req.query.all).filter(visibleTo(req.query.mode)).map(precedentSummary).sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt)));
}));

app.get("/api/office/audit", wrap((req, res) => {
  // Entries from before offices existed belong to the office that took over that data.
  const legacy = store.get("offices", req.user.officeId)?.legacyAudit;
  res.json(store.all("audit").filter((e) => e.caseId === officeLog() || (legacy && e.caseId === "office")).filter((e) => !e.action.startsWith("auth.")).slice(-300).reverse());
}));

app.get("/api/office/precedents/:id", wrap((req, res) => res.json(need("precedents", req.params.id))));

app.post("/api/office/precedents", upload.array("files", 20), wrap(async (req, res) => {
  if (!req.files?.length) throw bad("Choose at least one file.");
  const who = actor(req);
  const out = [];
  for (const f of req.files) {
    const sha = sha256(f.buffer);
    const dupe = mine("precedents").find((p) => p.sha256 === sha && p.status !== "archived");
    if (dupe) { out.push({ name: f.originalname, status: "duplicate", duplicateOf: dupe.id }); continue; }
    let text;
    try {
      text = (await extractText(f.buffer, f.originalname, f.mimetype)).join("\n\n").trim();
    } catch (e) {
      out.push({ name: f.originalname, status: "failed", error: e.message });
      continue;
    }
    if (!text) { out.push({ name: f.originalname, status: "failed", error: "No text could be read (a scanned PDF needs OCR first)." }); continue; }
    const p = store.insert("precedents", {
      name: f.originalname, category: drafts.CATEGORIES.includes(req.body.category) ? req.body.category : "Other", mode: libMode(req.body.mode),
      description: String(req.body.description ?? "").slice(0, 1000), sha256: sha, size: f.size, text: text.slice(0, 400_000),
      headings: drafts.detectSections(text).map((s) => s.heading).slice(0, 40), status: "active", uploadedBy: who.name, uploadedAt: new Date().toISOString(), officeId: req.user.officeId,
    }, { persist: false });
    store.audit(officeLog(), who, "precedent.added", p.id, { name: p.name, sha256: sha }, { persist: false });
    out.push({ ...precedentSummary(p), status: "added" });
  }
  store.save();
  res.json(out);
}));

app.patch("/api/office/precedents/:id", wrap((req, res) => {
  const p = need("precedents", req.params.id);
  const patch = {};
  if (req.body.category && drafts.CATEGORIES.includes(req.body.category)) patch.category = req.body.category;
  if (req.body.mode !== undefined) patch.mode = libMode(req.body.mode);
  if (req.body.description !== undefined) patch.description = String(req.body.description).slice(0, 1000);
  if (req.body.status === "archived" || req.body.status === "active") patch.status = req.body.status;
  const before = Object.fromEntries(Object.keys(patch).map((k) => [k, p[k] ?? null]));
  if (Object.keys(patch).every((k) => JSON.stringify(patch[k]) === JSON.stringify(before[k]))) return res.json(precedentSummary(p));
  store.update("precedents", p.id, patch, { persist: false });
  store.audit(officeLog(), actor(req), patch.status === "archived" ? "precedent.archived" : patch.status === "active" ? "precedent.unarchived" : "precedent.edited", p.id, { name: p.name, before, after: patch }, { persist: false });
  store.save();
  res.json(precedentSummary(mineGet("precedents", p.id)));
}));

// ---------------------------------------------------------------------------
// Drafting

app.get("/api/cases/:id/document-templates", wrap((req, res) => {
  const c = need("cases", req.params.id);
  const office = mine("office_templates").filter((t) => t.status !== "archived" && visibleTo(c.mode)(t));
  res.json({
    builtIn: drafts.templatesFor(c.mode),
    office: office.map((t) => ({ id: `office:${t.id}`, title: t.title, category: t.category, description: t.description, status: t.status, approvedBy: t.approvedBy, sections: t.sections.map((s) => s.heading), version: t.version })),
    precedents: mine("precedents").filter((p) => p.status !== "archived" && visibleTo(c.mode)(p)).map(precedentSummary),
    tables: store.all("tables", { caseId: c.id }).filter((t) => !t.archived).map((t) => ({ id: t.id, title: t.title, columns: t.columns.length })),
    formats: Object.keys(drafts.FORMATS),
    tones: drafts.TONES,
    lengths: drafts.LENGTHS,
  });
}));

app.get("/api/cases/:id/documents", wrap((req, res) => {
  need("cases", req.params.id);
  res.json(store.all("documents", { caseId: req.params.id }).map(docSummary).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)));
}));

app.post("/api/cases/:id/refine-instructions", wrap(async (req, res) => {
  const c = need("cases", req.params.id);
  res.json(await ai.refineInstructions({ caseRec: c, instructions: String(req.body.instructions ?? "").slice(0, 4000), docType: String(req.body.docType ?? "").slice(0, 200), tone: drafts.TONES[req.body.tone] ?? "", format: String(req.body.format ?? "").slice(0, 40) }));
}));

// Resolve what the new document is built from.
function draftSpec(c, body) {
  const type = String(body.type ?? "blank");
  if (type.startsWith("office:")) {
    const t = mineGet("office_templates", type.slice(7));
    if (!t || t.status === "archived" || (t.mode && t.mode !== c.mode)) throw bad("That office template is not available for this case.");
    if (t.status !== "approved") throw conflict(`"${t.title}" has not been approved yet. An attorney or supervisor must approve it in the Office library first.`);
    return { spec: drafts.specFor({ officeTemplate: t }), source: { officeTemplate: t.id, templateVersion: t.version } };
  }
  if (type === "custom") {
    if (body.format === "precedent") {
      const p = mineGet("precedents", (body.precedentIds ?? [])[0]);
      if (!p) throw bad("Choose a precedent to follow.");
      const heads = drafts.detectSections(p.text).map((s) => s.heading).filter((h) => h !== "Introduction" || true).slice(0, 30);
      return { spec: { title: "Untitled draft", sections: heads.map((h) => drafts.normalizeSection([h, `Follow the structure of ${p.name}.`, "auto"])) }, source: { format: "precedent", structureFrom: p.id } };
    }
    if (!drafts.FORMATS[body.format]) throw bad("Choose a format.");
    return { spec: drafts.specFor({ type: "custom", format: body.format }), source: { format: body.format } };
  }
  const tpl = drafts.DOC_TEMPLATES[type];
  if (!tpl || (tpl.mode && tpl.mode !== c.mode)) throw bad("Unknown document type for this case.");
  return { spec: drafts.specFor({ type }), source: {} };
}

app.post("/api/cases/:id/documents", wrap(async (req, res) => {
  const c = need("cases", req.params.id);
  const { generate = true } = req.body;
  const type = String(req.body.type ?? "blank");
  const { spec, source } = draftSpec(c, req.body);
  const instructions = String(req.body.instructions ?? "").slice(0, 4000);
  const tone = drafts.TONES[req.body.tone] ? req.body.tone : "";
  const length = drafts.LENGTHS[req.body.length] ? req.body.length : "";
  const jurisdiction = String(req.body.jurisdiction ?? c.jurisdiction ?? "").slice(0, 200);
  const caseTables = store.all("tables", { caseId: c.id }).filter((t) => !t.archived);
  const tableIds = (req.body.tableIds ?? []).filter((id) => caseTables.some((t) => t.id === id));
  const precedents = (req.body.precedentIds ?? []).slice(0, 3).map((id) => mineGet("precedents", id)).filter((p) => p && p.status !== "archived");
  // Review tables were chosen but the structure has no place for them.
  if (tableIds.length && !spec.sections.some((s) => s.builder === "tables")) {
    spec.sections.splice(Math.max(1, spec.sections.length - 1), 0, drafts.normalizeSection(["From the review tables", "Reviewed answers from the selected review tables, by question.", "tables"]));
  }
  const title = String(req.body.title || spec.title).trim().slice(0, drafts.LIMITS.title);
  if (type === "custom" && !instructions.trim() && !req.body.title) throw bad("Describe what you need, or give the document a title.");
  const who = actor(req);
  let sections;
  let mode = "manual";
  let model = null;
  if (generate && type !== "blank") {
    const rec = { ...caseRecord(c.id), tables: tableIds.length ? caseTables.filter((t) => tableIds.includes(t.id)) : caseTables };
    const opts = { instructions, tables: tableIds };
    const base = drafts.buildDraft(spec, rec, opts);
    mode = "heuristic";
    if (ai.aiStatus("drafting").mode === "claude") {
      const ctx = drafts.draftContext(rec, opts);
      const reviewed = [
        ...ctx.reviewed.map((a) => ({ text: a.text, ids: a.support, kind: a.kind })),
        ...ctx.events.map((e) => ({ text: `${[e.date, e.time].filter(Boolean).join(" ")} ${e.title} (${e.state})`, ids: e.supports.map((s) => s.passageId), kind: "event" })),
        ...drafts.tableItems(ctx).map((t) => ({ text: `${t.table} / ${t.column} / ${t.source}: ${t.text}`, ids: t.ids, kind: "table" })),
      ];
      // Fixed and attorney-only sections are not sent for writing.
      const writable = spec.sections.map((s, i) => ({ s, i })).filter(({ s }) => s.fill === "record");
      const skeleton = writable.map(({ s, i }) => ({ heading: s.heading, guide: `${s.guide} Structured starting point:\n${base.sections[i].body}` }));
      const out = skeleton.length
        ? await ai.draftDocument({ caseRec: c, sources: rec.sources, passages: rec.passages, title, skeleton, reviewed, instructions, tone: drafts.TONES[tone] ?? "", format: source.format ?? "", length: drafts.LENGTHS[length] ?? "", jurisdiction, precedents: precedents.map((p) => ({ name: p.name, text: p.text })) })
        : { sections: [], model: null };
      sections = base.sections.map((sec, i) => {
        const k = writable.findIndex((w) => w.i === i);
        return k >= 0 && out.sections[k]?.body ? { ...sec, body: out.sections[k].body } : sec;
      });
      mode = "claude";
      model = out.model;
    } else {
      sections = base.sections;
    }
  } else {
    sections = drafts.buildDraft(spec, { ...caseRecord(c.id), tables: [] }).sections.map((s) => (s.locked ? s : { ...s, body: "" }));
  }
  const at = new Date().toISOString();
  const generatedWith = { mode, model, instructions, tone, length, jurisdiction, tables: tableIds, precedents: precedents.map((p) => ({ id: p.id, name: p.name })), ...source };
  const d = store.insert("documents", { caseId: c.id, type: type.startsWith("office:") ? "office" : type, title, status: "draft", sections: [], revision: 0, createdBy: who.name, createdAt: at, updatedBy: who.name, updatedAt: at, suggestions: [], generatedWith }, { persist: false });
  const from = [precedents.length && `following ${precedents.map((p) => p.name).join(", ")}`, tableIds.length && `with ${tableIds.length} review table(s)`].filter(Boolean).join(", ");
  const r = addRevision(d, { title, sections, kind: mode === "manual" ? "created" : "generated", note: mode === "claude" ? `First draft written by Claude (${model}) from reviewed material${from ? `, ${from}` : ""}` : mode === "heuristic" ? `First draft assembled from reviewed material${from ? `, ${from}` : ""}` : "", who, extra: { mode, model } });
  store.audit(c.id, who, "document.created", d.id, { title, type, mode, model, revision: r.number, ...source, precedents: generatedWith.precedents.map((p) => p.name), tables: tableIds }, { persist: false });
  store.save();
  res.json(docSummary(d));
}));

app.get("/api/documents/:id", wrap((req, res) => {
  const d = need("documents", req.params.id);
  const revisions = store.all("revisions", { documentId: d.id }).sort((a, b) => b.number - a.number);
  res.json({ document: d, revisions: revisions.map(revisionSummary), authorship: drafts.sectionAuthorship(revisions) });
}));

app.get("/api/revisions/:id", wrap((req, res) => {
  res.json(need("revisions", req.params.id));
}));

app.put("/api/documents/:id", wrap((req, res) => {
  const d = need("documents", req.params.id);
  assertEditable(d);
  assertBase(d, req.body.baseRevision);
  const sections = drafts.cleanSections(req.body.sections, d.sections);
  const title = String(req.body.title ?? d.title).trim().slice(0, drafts.LIMITS.title) || d.title;
  if (title === d.title && drafts.sameContent(sections, d.sections)) return res.json({ unchanged: true, document: d });
  const who = actor(req);
  const changes = changedSections(d.sections, sections);
  const note = String(req.body.note ?? "").slice(0, 500);
  const before = { revision: d.revision, title: d.title };
  const r = addRevision(d, { title, sections, kind: "saved", note, who });
  const renamed = before.title !== title ? { renamed: { before: before.title, after: title } } : {};
  store.audit(d.caseId, who, "document.saved", d.id, { revision: r.number, previous: before.revision, note, ...renamed, ...Object.fromEntries(Object.entries(changes).filter(([, v]) => v.length)) }, { persist: false });
  store.save();
  res.json({ document: d, revision: revisionSummary(r) });
}));

app.post("/api/documents/:id/check", wrap((req, res) => {
  const d = need("documents", req.params.id);
  const result = drafts.checkDocument(d, caseRecord(d.caseId));
  store.update("documents", d.id, { lastCheck: { at: result.at, revision: d.revision, ...result.summary } });
  res.json(result);
}));

// AI rewrite of a section, or of a selected passage inside it. A follow-up
// ("refine") refines a pending suggestion: the new suggestion replaces it.
async function makeSuggestion(req, d, { sec, instruction, range, parent }) {
  const c = need("cases", d.caseId);
  const { sources, passages } = caseData(c.id);
  const who = actor(req);
  const original = range ? sec.body.slice(range.start, range.end) : sec.body;
  const out = await ai.rewriteSection({
    caseRec: c, sources, passages, heading: sec.heading, body: sec.body, selected: range ? original : null, instruction,
    history: parent ? [...(parent.history ?? []), parent.instruction] : [], current: parent ? parent.fragment : null,
  });
  const v = drafts.validateRewrite(original, out.text, new Set(passages.map((p) => p.id)));
  if (!v.body.trim()) throw bad("The rewrite came back empty. Try a different instruction.");
  const proposed = range ? sec.body.slice(0, range.start) + v.body + sec.body.slice(range.end) : v.body;
  const s = {
    id: `SG-${crypto.randomBytes(4).toString("hex")}`, sectionId: sec.id, heading: sec.heading, instruction, original: sec.body, proposed,
    range: range ?? null, fragmentOriginal: original, fragment: v.body, notes: out.notes, warnings: v.warnings, baseRevision: d.revision,
    history: parent ? [...(parent.history ?? []), parent.instruction] : [], parent: parent?.id ?? null,
    status: "pending", by: who.name, role: who.role, at: new Date().toISOString(), mode: out.mode, model: out.model,
  };
  if (parent) Object.assign(parent, { status: "superseded", supersededBy: s.id });
  d.suggestions = [...(d.suggestions ?? []), s];
  store.audit(d.caseId, who, parent ? "document.suggestion_refined" : "document.suggestion_requested", d.id, { suggestion: s.id, section: sec.heading, instruction, selection: !!range, refines: parent?.id, model: out.model, warnings: v.warnings.length }, { persist: false });
  store.save();
  return s;
}

app.post("/api/documents/:id/suggestions", wrap(async (req, res) => {
  const d = need("documents", req.params.id);
  assertEditable(d);
  const sec = d.sections.find((s) => s.id === req.body.sectionId);
  if (!sec) throw bad("Section not found.");
  if (sec.locked) throw bad(`"${sec.heading}" is office-approved wording and cannot be rewritten.`);
  const instruction = String(req.body.instruction || "").trim().slice(0, 2000);
  if (!instruction) throw bad("Say how the text should be rewritten.");
  if (!sec.body.trim()) throw bad("This section is empty; write something first.");
  let range = null;
  if (req.body.selection) {
    const { start, end, text } = req.body.selection;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end <= start || end > sec.body.length || sec.body.slice(start, end) !== text) {
      throw conflict("The selected text no longer matches the saved section. Save your changes, then select the text again.");
    }
    if (!text.trim()) throw bad("Select some text to rewrite.");
    range = { start, end };
  }
  res.json(await makeSuggestion(req, d, { sec, instruction, range }));
}));

app.post("/api/documents/:id/suggestions/:sid/refine", wrap(async (req, res) => {
  const d = need("documents", req.params.id);
  assertEditable(d);
  const parent = (d.suggestions ?? []).find((x) => x.id === req.params.sid);
  if (!parent) throw Object.assign(new Error("Suggestion not found."), { status: 404 });
  if (parent.status !== "pending") throw conflict(`This suggestion was already ${parent.status}.`);
  const sec = d.sections.find((x) => x.id === parent.sectionId);
  if (!sec || sec.body !== parent.original) throw conflict("The section has changed since this suggestion was made. Reject it and ask for a new one.");
  const instruction = String(req.body.instruction || "").trim().slice(0, 2000);
  if (!instruction) throw bad("Say what to change.");
  res.json(await makeSuggestion(req, d, { sec, instruction, range: parent.range, parent }));
}));

app.post("/api/documents/:id/suggestions/:sid/:decision", wrap((req, res) => {
  const d = need("documents", req.params.id);
  const s = (d.suggestions ?? []).find((x) => x.id === req.params.sid);
  if (!s) throw Object.assign(new Error("Suggestion not found."), { status: 404 });
  if (s.status !== "pending") throw conflict(`This suggestion was already ${s.status}.`);
  const who = actor(req);
  const at = new Date().toISOString();
  if (req.params.decision === "reject") {
    Object.assign(s, { status: "rejected", decidedBy: who.name, decidedAt: at, note: String(req.body.note ?? "").slice(0, 500) });
    store.audit(d.caseId, who, "document.suggestion_rejected", d.id, { suggestion: s.id, section: s.heading, note: s.note }, { persist: false });
    store.save();
    return res.json({ document: d, suggestion: s });
  }
  if (req.params.decision !== "accept") throw bad("decision must be accept or reject");
  assertEditable(d);
  const sec = d.sections.find((x) => x.id === s.sectionId);
  if (!sec) throw conflict("That section has been removed since the suggestion was made.");
  if (sec.body !== s.original) throw conflict("The section has changed since this suggestion was made. Reject it and ask for a new one.");
  const sections = d.sections.map((x) => (x.id === sec.id ? { ...x, body: s.proposed } : x));
  const steps = [...(s.history ?? []), s.instruction].join(" → ");
  const r = addRevision(d, { sections, kind: "ai_accepted", note: `Accepted AI rewrite of ${s.range ? "a passage in " : ""}"${s.heading}": ${steps}`, who, extra: { suggestion: s.id, suggestedBy: s.by, model: s.model } });
  Object.assign(s, { status: "accepted", decidedBy: who.name, decidedAt: at, revision: r.number });
  store.audit(d.caseId, who, "document.suggestion_accepted", d.id, { suggestion: s.id, section: s.heading, revision: r.number, model: s.model, requestedBy: s.by }, { persist: false });
  store.save();
  res.json({ document: d, suggestion: s, revision: revisionSummary(r) });
}));

// ---------------------------------------------------------------------------
// Incoming documents: a document from outside the case team (a defense motion,
// an opposing brief, a demand letter) checked claim by claim against the
// record. The result is a worklist for a person, never a finding.

const incomingSummary = ({ text, claims, ...x }) => ({ ...x, words: text.match(/\S+/g)?.length ?? 0, counts: claims.reduce((m, c) => ({ ...m, [c.status]: (m[c.status] || 0) + 1 }), {}), reviewed: claims.filter((c) => c.review).length, total: claims.length });
const flowText = (t) => t.replace(/\r/g, "").replace(/-\n(?=[a-z])/g, "").replace(/([^\n])\n(?!\n)/g, "$1 ");

async function checkIncoming(c, name, text) {
  const rec = caseRecord(c.id);
  const out = await ai.reviewIncoming({ caseRec: c, sources: rec.sources, passages: rec.passages, name, text: flowText(text), sentences: drafts.splitSentences, legalRe: drafts.LEGAL_RE });
  return { mode: out.mode, model: out.model, claims: out.claims.slice(0, 400).map((cl, i) => ({ id: `CL-${i + 1}`, ...cl, review: null })) };
}

app.get("/api/cases/:id/incoming", wrap((req, res) => {
  need("cases", req.params.id);
  res.json(store.all("incoming", { caseId: req.params.id }).filter((x) => x.status !== "archived" || req.query.all).map(incomingSummary).sort((a, b) => b.at.localeCompare(a.at)));
}));

app.post("/api/cases/:id/incoming", upload.single("file"), wrap(async (req, res) => {
  const c = need("cases", req.params.id);
  let name;
  let text;
  let buffer;
  if (req.file) {
    name = req.file.originalname;
    buffer = req.file.buffer;
    text = (await extractText(buffer, name, req.file.mimetype)).join("\n\n");
  } else {
    name = String(req.body.name || "Pasted document").slice(0, 200);
    text = String(req.body.text ?? "");
    buffer = Buffer.from(text);
  }
  if (!text.trim()) throw bad("No text could be read from this document (a scanned PDF needs OCR first).");
  if (text.length > 400_000) throw bad("This document is too long to check in one go (over 400,000 characters).");
  const who = actor(req);
  const kind = ["motion", "brief", "letter", "report", "other"].includes(req.body.kind) ? req.body.kind : "other";
  const result = await checkIncoming(c, name, text);
  const x = store.insert("incoming", { caseId: c.id, name, kind, from: String(req.body.from ?? "").slice(0, 200), sha256: sha256(buffer), size: buffer.length, text, status: "active", uploadedBy: who.name, at: new Date().toISOString(), checkedAt: new Date().toISOString(), ...result }, { persist: false });
  store.audit(c.id, who, "incoming.checked", x.id, { name, mode: result.mode, model: result.model, claims: result.claims.length }, { persist: false });
  store.save();
  res.json(x);
}));

app.get("/api/incoming/:id", wrap((req, res) => res.json(need("incoming", req.params.id))));

app.post("/api/incoming/:id/recheck", wrap(async (req, res) => {
  const x = need("incoming", req.params.id);
  const c = need("cases", x.caseId);
  const reviewed = x.claims.filter((cl) => cl.review);
  const result = await checkIncoming(c, x.name, x.text);
  // Keep people's reviews on claims whose text did not change.
  for (const cl of result.claims) {
    const was = reviewed.find((r) => r.text === cl.text);
    cl.review = was?.review ?? null;
    cl.reviewHistory = was?.reviewHistory ?? [];
  }
  // Reviews on claims the new check no longer finds are kept on the record.
  const dropped = reviewed.filter((r) => !result.claims.some((cl) => cl.text === r.text));
  if (dropped.length) (x.droppedReviews ??= []).push(...dropped.map((r) => ({ text: r.text, review: r.review, droppedAt: new Date().toISOString() })));
  Object.assign(x, result, { checkedAt: new Date().toISOString() });
  store.audit(c.id, actor(req), "incoming.rechecked", x.id, { name: x.name, mode: result.mode, claims: result.claims.length, keptReviews: result.claims.filter((cl) => cl.review).length, droppedReviews: dropped.map((r) => ({ claim: r.text.slice(0, 200), status: r.review.status, by: r.review.by })) }, { persist: false });
  store.save();
  res.json(x);
}));

app.patch("/api/incoming/:id/claims/:cid", wrap((req, res) => {
  const x = need("incoming", req.params.id);
  const cl = x.claims.find((k) => k.id === req.params.cid);
  if (!cl) throw Object.assign(new Error("Claim not found."), { status: 404 });
  const who = actor(req);
  const before = cl.review ? { ...cl.review } : null;
  if (before) (cl.reviewHistory ??= []).push(before);
  if (req.body.clear) cl.review = null;
  else {
    const status = ai.CLAIM_STATUSES.includes(req.body.status) ? req.body.status : cl.status;
    const { passages } = caseData(x.caseId);
    const ids = Array.isArray(req.body.passageIds) ? req.body.passageIds.filter((id) => passages.some((p) => p.id === id)) : cl.review?.passageIds ?? cl.passageIds;
    cl.review = { status, passageIds: ids, note: String(req.body.note ?? "").slice(0, 2000), by: who.name, role: who.role, at: new Date().toISOString(), was: cl.status };
  }
  store.audit(x.caseId, who, "incoming.claim_reviewed", x.id, { claim: cl.id, claimText: cl.text.slice(0, 300), status: cl.review?.status ?? "cleared", was: cl.status, before: before && { status: before.status, by: before.by, note: before.note, passageIds: before.passageIds }, after: cl.review && { status: cl.review.status, note: cl.review.note, passageIds: cl.review.passageIds } }, { persist: false });
  store.save();
  res.json(x);
}));

app.patch("/api/incoming/:id", wrap((req, res) => {
  const x = need("incoming", req.params.id);
  const to = req.body.status === "archived" || req.body.status === "active" ? req.body.status : null;
  if (!to) throw bad("Nothing to change.");
  if (x.status === to) return res.json(incomingSummary(x));
  x.status = to;
  store.audit(x.caseId, actor(req), to === "archived" ? "incoming.archived" : "incoming.unarchived", x.id, { name: x.name }, { persist: false });
  store.save();
  res.json(incomingSummary(x));
}));

// A response outline: claims the record contradicts or does not contain,
// quoted, with the record passages. Argument and authority left to the attorney.
app.post("/api/incoming/:id/response", wrap((req, res) => {
  const x = need("incoming", req.params.id);
  const c = need("cases", x.caseId);
  const who = actor(req);
  const pro = c.mode === "prosecution";
  const docName = titleCase(x.name.replace(/\.[a-z0-9]+$/i, ""));
  const what = { motion: "the motion", brief: "the brief", letter: "the letter", report: "the report" }[x.kind] ?? "the document";
  const What = what[0].toUpperCase() + what.slice(1);
  const claims = x.claims.map((cl) => ({ ...cl, status: cl.review?.status ?? cl.status, passageIds: cl.review?.passageIds ?? cl.passageIds }));
  const said = (t) => `${What} asserts: “${t.replace(/\[\[[^\]]*\]\]/g, "").trim()}”`;
  const noteFor = (cl) => (cl.review?.note ? ` [ATTORNEY TO COMPLETE: reviewer's note — ${cl.review.note.replace(/[[\]]/g, "")}]` : "");
  const group = (st) => claims.filter((cl) => cl.kind === "fact" && cl.status === st);
  const sections = [];
  const add = (heading, body) => { if (body) sections.push({ id: drafts.sectionId(), heading, body }); };

  add("Introduction", `[ATTORNEY TO COMPLETE: the relief ${what} seeks and ${pro ? "the People's" : "our"} position in response.]`);
  // Facts from the reviewed record most relevant to what the document argues.
  const rec = caseRecord(c.id);
  const facts = drafts.buildSection(drafts.normalizeSection(["Statement of facts", "", "relevant_facts"]), drafts.draftContext(rec, { instructions: x.text.slice(0, 6000) }));
  add("Statement of Facts", facts);
  add("Assertions Contrary to the Record", group("contradicted").map((cl) => `${said(cl.text)} The record does not support that assertion. ${drafts.cite(cl.passageIds)}${noteFor(cl)}`).join("\n\n"));
  add("Assertions the Record Supports Only in Part", group("partly_supported").map((cl) => `${said(cl.text)} The record supports this only in part. ${drafts.cite(cl.passageIds)} [ATTORNEY TO COMPLETE: identify what is and is not supported.]${noteFor(cl)}`).join("\n\n"));
  add("Assertions Not Addressed by the Record", group("not_in_record").map((cl) => `${said(cl.text)} [OPEN QUESTION: nothing in the record addresses this assertion. Is it disputed, and is there material to obtain?]${noteFor(cl)}`).join("\n\n"));
  const law = claims.filter((cl) => cl.kind === "law");
  add("Authority Relied On", law.length ? `${What} relies on the following authority, which must be verified and answered:\n${law.map((cl) => `• “${cl.text.replace(/\[\[[^\]]*\]\]/g, "").trim()}” [AUTHORITY NEEDED: verify, then distinguish or respond]`).join("\n")}` : "");
  add("Argument", "[ATTORNEY TO COMPLETE: argument.] [AUTHORITY NEEDED: authority supporting the response]");
  add("Conclusion", `[ATTORNEY TO COMPLETE: conclusion and relief requested.]`);
  add("Signature", `Dated: [ATTORNEY TO COMPLETE: date]\n\nRespectfully submitted,\n\n[ATTORNEY TO COMPLETE: name, title and bar number${pro ? " of the assigned prosecutor" : ""}]`);

  const at = new Date().toISOString();
  const title = `${pro ? "People's " : ""}Response to ${docName}`.slice(0, drafts.LIMITS.title);
  const reviewed = x.claims.filter((cl) => cl.review).length;
  const d = store.insert("documents", { caseId: c.id, type: "response", title, status: "draft", sections: [], revision: 0, createdBy: who.name, createdAt: at, updatedBy: who.name, updatedAt: at, suggestions: [], generatedWith: { mode: "heuristic", model: null, incoming: x.id } }, { persist: false });
  addRevision(d, { title, sections, kind: "generated", note: `Response outline from the record check of ${x.name} (${reviewed} of ${x.claims.length} claims reviewed by a person)`, who, extra: { mode: "heuristic", incoming: x.id } });
  store.audit(c.id, who, "document.created", d.id, { title, type: "response", incoming: x.id, revision: 1 }, { persist: false });
  store.save();
  res.json(docSummary(d));
}));

const SMALL_WORDS = new Set(["a", "an", "and", "as", "at", "but", "by", "for", "in", "of", "on", "or", "the", "to", "v.", "vs."]);
function titleCase(s) {
  return s.split(/\s+/).map((w, i) => (i && SMALL_WORDS.has(w.toLowerCase()) ? w.toLowerCase() : /[A-Z]/.test(w.slice(1)) ? w : w[0].toUpperCase() + w.slice(1))).join(" ");
}

app.post("/api/documents/:id/restore", wrap((req, res) => {
  const d = need("documents", req.params.id);
  assertEditable(d);
  assertBase(d, req.body.baseRevision);
  const from = need("revisions", req.body.revisionId);
  if (from.documentId !== d.id) throw bad("That revision belongs to another document.");
  if (from.title === d.title && drafts.sameContent(from.sections, d.sections)) throw bad(`The current text already matches revision ${from.number}.`);
  const who = actor(req);
  const note = String(req.body.note ?? "").slice(0, 500);
  const r = addRevision(d, { title: from.title, sections: from.sections, kind: "restored", note: `Restored revision ${from.number}${note ? `: ${note}` : ""}`, who, extra: { restoredFrom: from.number } });
  store.audit(d.caseId, who, "document.restored", d.id, { from: from.number, revision: r.number, note }, { persist: false });
  store.save();
  res.json({ document: d, revision: revisionSummary(r) });
}));

app.patch("/api/documents/:id/status", wrap((req, res) => {
  const d = need("documents", req.params.id);
  const { status } = req.body;
  const note = String(req.body.note ?? "").trim().slice(0, 500);
  if (!DOC_STATUSES.includes(status)) throw bad(`status must be one of ${DOC_STATUSES.join(", ")}`);
  if (status === d.status) return res.json(d);
  const who = actor(req);
  if (status === "final" && !DECIDER.test(who.role)) throw forbidden(`Only an attorney can mark a document final. Current role: ${who.role}.`);
  if (status === "final") {
    // A final document must not carry unfinished placeholders or citations
    // that fail against the record. Warnings are left to the attorney.
    const { summary } = drafts.checkDocument(d, caseRecord(d.caseId));
    if (summary.placeholders || summary.bad) {
      throw conflict(`This document can't be final yet: ${[summary.placeholders && `${summary.placeholders} placeholder(s) such as [ATTORNEY TO COMPLETE] still need completing`, summary.bad && `${summary.bad} citation problem(s) need fixing`].filter(Boolean).join(" and ")}. See the cite check.`);
    }
    // Office rule: a second attorney or supervisor approves the exact revision.
    if (store.get("offices", req.user.officeId)?.settings?.requireDraftApproval && !(d.approval && d.approval.revision === d.revision)) {
      throw conflict(d.approval ? `Revision ${d.revision} has changed since ${d.approval.by} approved revision ${d.approval.revision}. Send it for review again.` : "Your office requires approval before a document is final. Send it for review; a supervisor or another attorney approves it.");
    }
  }
  if (d.status === "final" && status !== "archived") {
    if (!DECIDER.test(who.role)) throw forbidden(`Only an attorney can reopen a final document. Current role: ${who.role}.`);
    if (!note) throw bad("Give a reason for reopening a final document.");
  }
  const before = d.status;
  const patch = { status, ...(status === "final" ? { finalizedBy: who.name, finalizedAt: new Date().toISOString(), finalRevision: d.revision } : {}) };
  if (status === "in_review") Object.assign(patch, { reviewRequest: { by: who.name, byId: who.id, at: new Date().toISOString(), revision: d.revision, note }, changesRequested: null });
  if (status === "draft") Object.assign(patch, { reviewRequest: null, approval: null });
  store.update("documents", d.id, patch);
  store.audit(d.caseId, who, "document.status", d.id, { before, after: status, revision: d.revision, note });
  res.json(d);
}));

// Review of a draft sent for review. The reviewer must be an attorney or
// supervisor who neither sent it for review nor wrote its current revision.
app.post("/api/documents/:id/review", wrap((req, res) => {
  const d = need("documents", req.params.id);
  const who = actor(req);
  const { decision } = req.body ?? {};
  const note = String(req.body?.note ?? "").trim().slice(0, 2000);
  if (!["approve", "changes"].includes(decision)) throw bad("decision must be approve or changes");
  if (d.status !== "in_review") throw conflict("Only a document sent for review can be reviewed.");
  if (!DECIDER.test(who.role) && !auth.SUPERVISOR.test(who.role)) throw forbidden(`Only an attorney or supervisor can review a draft. Current role: ${who.role}.`);
  const author = store.all("revisions", { documentId: d.id }).find((r) => r.number === d.revision);
  if (d.reviewRequest?.byId === who.id || author?.byId === who.id || (!author?.byId && author?.by === who.name)) throw forbidden("A draft is reviewed by someone other than the person who sent it or wrote this revision.");
  if (decision === "changes" && !note) throw bad("Say what needs changing.");
  const at = new Date().toISOString();
  const patch = decision === "approve"
    ? { approval: { by: who.name, byId: who.id, role: who.role, at, revision: d.revision, note } }
    : { status: "draft", approval: null, reviewRequest: null, changesRequested: { by: who.name, role: who.role, at, revision: d.revision, note } };
  store.update("documents", d.id, patch);
  store.audit(d.caseId, who, decision === "approve" ? "document.approved" : "document.changes_requested", d.id, { revision: d.revision, note });
  res.json(d);
}));

app.patch("/api/revisions/:id", wrap((req, res) => {
  const r = need("revisions", req.params.id);
  const label = String(req.body.label ?? "").trim().slice(0, 80);
  const before = r.label;
  store.update("revisions", r.id, { label });
  store.audit(r.caseId, actor(req), "revision.labeled", r.documentId, { revision: r.number, before, after: label });
  res.json(revisionSummary(r));
}));

app.get("/api/documents/:id/export.docx", wrap(async (req, res) => {
  const d = need("documents", req.params.id);
  const n = req.query.revision ? Number(req.query.revision) : d.revision;
  const revision = store.all("revisions", { documentId: d.id }).find((r) => r.number === n);
  if (!revision) throw Object.assign(new Error(`Revision ${n} not found.`), { status: 404 });
  const rec = caseRecord(d.caseId);
  const check = drafts.checkDocument({ sections: revision.sections }, rec);
  const who = actor(req);
  const officeTpl = d.generatedWith?.officeTemplate ? mineGet("office_templates", d.generatedWith.officeTemplate) : null;
  const buf = await renderDocx({ doc: d, revision, rec, check, exportedBy: who, layout: layoutFor(d, officeTpl), office: store.get("offices", rec.case.officeId) ?? null });
  // A preview shows the file inside Nyaya; only a download is an export.
  if (req.query.preview !== "1") store.audit(d.caseId, who, "export.docx", d.id, { revision: n, status: d.status, ...check.summary });
  const safe = `${rec.case.caseNumber || rec.case.id}-${revision.title}`.replace(/[^\w.-]+/g, "-").replace(/-+/g, "-").slice(0, 100);
  res.type("application/vnd.openxmlformats-officedocument.wordprocessingml.document").attachment(`${safe}-rev${n}.docx`).send(buf);
}));

app.get("/api/cases/:id/passages/search", wrap((req, res) => {
  const c = need("cases", req.params.id);
  const { sources, passages } = caseData(c.id);
  const sById = Object.fromEntries(sources.map((s) => [s.id, s]));
  const q = String(req.query.q ?? "").trim();
  const hits = q ? search(passages, q, 15).map((h) => h.passage) : [];
  res.json(hits.map((p) => ({ id: p.id, source: sById[p.sourceId]?.name ?? p.sourceId, page: p.page, para: p.para, speaker: p.speaker ?? null, text: p.text.length > 400 ? `${p.text.slice(0, 397)}…` : p.text })));
}));

// ---------------------------------------------------------------------------
// Exports

app.get("/api/cases/:id/export/report", wrap((req, res) => {
  const c = need("cases", req.params.id);
  const bundle = { case: c, ...caseData(c.id), assertions: store.all("assertions", { caseId: c.id }), events: store.all("events", { caseId: c.id }), issues: store.all("issues", { caseId: c.id }), contradictions: store.all("contradictions", { caseId: c.id }), disclosures: store.all("disclosures", { caseId: c.id }) };
  store.audit(c.id, actor(req), "export.report", c.id, {});
  res.type("html").send(renderReport(bundle));
}));

app.get("/api/cases/:id/export/:kind.csv", wrap((req, res) => {
  const c = need("cases", req.params.id);
  const { sources, passages } = caseData(c.id);
  const pById = Object.fromEntries(passages.map((p) => [p.id, p]));
  const sById = Object.fromEntries(sources.map((s) => [s.id, s]));
  const cite = (id) => {
    const p = pById[id];
    if (!p) return id;
    return `${sById[p.sourceId]?.name} p.${p.page} ¶${p.para}${p.timecode ? ` @${p.timecode}` : ""} [${id}]`;
  };
  let rows;
  if (req.params.kind === "manifest") {
    rows = [["source_id", "name", "kind", "status", "sha256", "bytes", "pages", "passages", "custodian", "origin", "ingested_at", "ingested_by", "duplicate_of", "error"],
      ...sources.map((s) => [s.id, s.name, s.kind, s.status, s.sha256, s.size, s.pageCount, s.passageCount, s.custodian, s.origin, s.ingestedAt, s.ingestedBy, s.duplicateOf ?? "", s.error ?? ""])];
  } else if (req.params.kind === "ledger") {
    rows = [["assertion_id", "text", "attributed_to", "kind", "status", "method", "model", "confidence", "supporting_sources", "conflicting_sources", "last_review"],
      ...store.all("assertions", { caseId: c.id }).map((a) => {
        const last = a.history.at(-1);
        return [a.id, a.text, a.attributedTo, a.kind, a.status, a.method, a.model ?? "", a.confidence, a.support.map(cite).join(" | "), a.conflicts.map(cite).join(" | "), last ? `${last.action} by ${last.by} ${last.at} ${last.note ?? ""}` : ""];
      })];
  } else throw Object.assign(new Error("Unknown export"), { status: 404 });
  store.audit(c.id, actor(req), `export.${req.params.kind}`, c.id, {});
  res.type("text/csv").attachment(`${c.caseNumber || c.id}-${req.params.kind}.csv`).send(toCsv(rows));
}));

app.post("/api/admin/reseed", wrap(async (req, res) => {
  requireAdmin(req);
  if (!store.get("offices", req.user.officeId)?.demo) throw Object.assign(new Error("Resetting data is only available in the demo office."), { status: 403 });
  if (store.all("offices").some((o) => !o.demo)) throw Object.assign(new Error("A real office exists, so demo data can no longer be reset (it would erase that office too)."), { status: 403 });
  await seed();
  res.json({ ok: true });
}));

// ---------------------------------------------------------------------------
const dist = path.resolve(here, "..", "web", "dist");
if (fs.existsSync(dist)) {
  app.use(express.static(dist));
  app.get(/^(?!\/api).*/, (req, res) => res.sendFile(path.join(dist, "index.html")));
}

app.listen(PORT, () => {
  const s = ai.aiStatus();
  console.log(`Nyaya API on http://localhost:${PORT}  (AI: ${s.mode}${s.model ? ` / ${s.model}` : ""}${s.mode === "claude" && process.env.NYAYA_CLAUDE_FEATURES ? `, only for: ${process.env.NYAYA_CLAUDE_FEATURES}` : ""})`);
});
