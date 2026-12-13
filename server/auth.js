// Sign-in, sessions and access control.
//
// - Passwords are stored as scrypt hashes with a per-user salt.
// - A session is a random token in an HttpOnly, SameSite=Strict cookie; only
//   its SHA-256 is stored. Sessions end after 12 hours, or 2 hours idle.
// - Five wrong passwords lock the account for 15 minutes.
// - Every request runs with its user in AsyncLocalStorage, so record lookups
//   (need() in index.js) can refuse anything outside the user's office or
//   cases without every route repeating the check.
import crypto from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import * as store from "./store.js";

export const COOKIE = "nyaya_session";
const ABSOLUTE_MS = 12 * 3600e3;
const IDLE_MS = 2 * 3600e3;
const MAX_FAILS = 5;
const LOCK_MS = 15 * 60e3;
export const MIN_PASSWORD = 12;

// Roles that may record attorney decisions (disclosure, final drafts,
// template approval). Set by an office administrator, not by the user.
export const DECIDER = /attorney|dda|prosecutor|supervis|counsel|partner|associate/i;
export const SUPERVISOR = /supervis|chief|head|partner|managing/i;

export const als = new AsyncLocalStorage();
export const current = () => als.getStore()?.user ?? null;

export function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(pw), salt, 32, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString("hex")}$${hash.toString("hex")}`;
}

export function checkPassword(pw, stored) {
  const [kind, salt, hash] = String(stored ?? "").split("$");
  if (kind !== "scrypt" || !salt || !hash) return false;
  const got = crypto.scryptSync(String(pw), Buffer.from(salt, "hex"), 32, { N: 16384, r: 8, p: 1 });
  const want = Buffer.from(hash, "hex");
  return want.length === got.length && crypto.timingSafeEqual(got, want);
}

export function passwordProblem(pw) {
  if (String(pw ?? "").length < MIN_PASSWORD) return `Use at least ${MIN_PASSWORD} characters.`;
  return null;
}

const tokenHash = (t) => crypto.createHash("sha256").update(t).digest("hex");

function parseCookies(header = "") {
  return Object.fromEntries(header.split(";").map((p) => p.trim().split("=")).filter(([k]) => k).map(([k, ...v]) => [k, decodeURIComponent(v.join("="))]));
}

export function publicUser(u) {
  if (!u) return null;
  const office = store.get("offices", u.officeId);
  return { id: u.id, username: u.username, name: u.name, role: u.role, admin: !!u.admin, officeId: u.officeId, office: office ? { id: office.id, name: office.name, demo: !!office.demo, settings: office.settings } : null, mustChangePassword: !!u.mustChangePassword };
}

export function startSession(res, user, req) {
  const token = crypto.randomBytes(32).toString("base64url");
  const now = Date.now();
  store.insert("sessions", { id: tokenHash(token), userId: user.id, createdAt: new Date(now).toISOString(), expiresAt: now + ABSOLUTE_MS, lastSeen: now, ip: req.ip, agent: String(req.get("user-agent") ?? "").slice(0, 200) });
  const secure = req.secure || req.get("x-forwarded-proto") === "https";
  res.cookie(COOKIE, token, { httpOnly: true, sameSite: "strict", secure, path: "/", maxAge: ABSOLUTE_MS });
}

export function endSession(req, res) {
  const t = parseCookies(req.get("cookie"))[COOKIE];
  if (t) store.remove("sessions", (s) => s.id === tokenHash(t));
  res.clearCookie(COOKIE, { path: "/" });
}

// The stored id of the session this request belongs to.
export function sessionIdOf(req) {
  const t = parseCookies(req.get("cookie"))[COOKIE];
  return t ? tokenHash(t) : null;
}

export const sessionLive = (s, now = Date.now()) => now <= s.expiresAt && now - s.lastSeen <= IDLE_MS;

export function endAllSessions(userId) {
  store.remove("sessions", (s) => s.userId === userId);
}

function userFromRequest(req) {
  const t = parseCookies(req.get("cookie"))[COOKIE];
  if (!t) return null;
  const s = store.get("sessions", tokenHash(t));
  if (!s) return null;
  const now = Date.now();
  if (now > s.expiresAt || now - s.lastSeen > IDLE_MS) {
    store.remove("sessions", (x) => x.id === s.id);
    return null;
  }
  const u = store.get("users", s.userId);
  if (!u || !u.active) return null;
  // Record activity at most once a minute.
  if (now - s.lastSeen > 60e3) store.update("sessions", s.id, { lastSeen: now });
  return u;
}

// Wrong passwords, lockout and the audit entry for each attempt.
const DUMMY_HASH = `scrypt$${"00".repeat(16)}$${"00".repeat(32)}`;

export function attemptLogin(username, password) {
  const u = store.all("users").find((x) => x.username.toLowerCase() === String(username ?? "").trim().toLowerCase());
  const office = u ? `office:${u.officeId}` : "office:unknown";
  const sys = { name: String(username ?? "").slice(0, 80) || "(blank)", role: "sign-in" };
  if (!u || !u.active) {
    // Same work as a real check, so timing does not reveal which usernames exist.
    checkPassword(password, DUMMY_HASH);
    store.audit(office, sys, "auth.failed", u?.id ?? "unknown", { reason: u ? "account disabled" : "unknown user" });
    return { error: "Wrong username or password." };
  }
  if (u.lockedUntil && Date.now() < u.lockedUntil) {
    store.audit(office, { name: u.name, role: u.role }, "auth.failed", u.id, { reason: "account locked" });
    return { error: `Too many wrong passwords. Try again after ${new Date(u.lockedUntil).toLocaleTimeString()} or ask an administrator.` };
  }
  if (!checkPassword(password, u.passwordHash)) {
    const fails = (u.failedLogins ?? 0) + 1;
    const locked = fails >= MAX_FAILS;
    store.update("users", u.id, { failedLogins: locked ? 0 : fails, lockedUntil: locked ? Date.now() + LOCK_MS : null });
    store.audit(office, { name: u.name, role: u.role }, locked ? "auth.locked" : "auth.failed", u.id, { reason: "wrong password", attempts: fails });
    return { error: locked ? "Too many wrong passwords. The account is locked for 15 minutes." : "Wrong username or password." };
  }
  store.update("users", u.id, { failedLogins: 0, lockedUntil: null, lastLoginAt: new Date().toISOString() });
  store.audit(office, { name: u.name, role: u.role }, "auth.signed_in", u.id, {});
  return { user: u };
}

// Express middleware: attaches req.user and runs the rest of the request
// with it, so access checks deeper down can see who is asking.
export function sessionMiddleware(req, res, next) {
  req.user = userFromRequest(req);
  als.run({ user: req.user, method: req.method }, next);
}

// API requests other than reading must carry this header. Browsers cannot
// add it to a cross-site request without a CORS preflight, which this server
// never grants, so it blocks cross-site request forgery alongside the
// SameSite cookie.
export function csrfGuard(req, res, next) {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
  // Either header proves the request came from Nyaya's own pages (a
  // cross-site form cannot add custom headers).
  if (req.get("x-requested-with") !== "nyaya" && !req.get("x-nyaya-csrf")) return res.status(403).json({ error: "Missing request header." });
  // Belt and braces: a browser says when a request comes from another site.
  if (req.get("sec-fetch-site") === "cross-site") return res.status(403).json({ error: "Cross-site request refused." });
  const origin = req.get("origin");
  if (origin) {
    let host = null;
    try { host = new URL(origin).host; } catch { /* malformed */ }
    if (host !== req.get("host")) return res.status(403).json({ error: "Cross-site request refused." });
  }
  next();
}

// ---------------------------------------------------------------------------
// Access

// "edit", "view" or null for a user and a case.
export function caseAccess(user, c) {
  if (!user || !c) return null;
  if (c.officeId !== user.officeId) return null;
  if (user.admin) return "edit";
  const m = (c.members ?? []).find((x) => x.userId === user.id);
  return m?.access ?? null;
}

const notFound = (what) => Object.assign(new Error(`${what} not found`), { status: 404 });
const forbid = (msg) => Object.assign(new Error(msg), { status: 403 });

// Called for every record a route looks up. Records outside the user's office
// or cases are reported as not found, so their existence is not revealed.
export function checkRecord(collection, rec) {
  const ctx = als.getStore();
  if (!ctx) return; // internal use (seed, startup)
  const u = ctx.user;
  if (!u) throw Object.assign(new Error("Sign in first."), { status: 401 });
  const write = !["GET", "HEAD"].includes(ctx.method);
  if (["office_templates", "precedents"].includes(collection)) {
    if (rec.officeId !== u.officeId) throw notFound(collection);
    return;
  }
  if (["users", "offices", "sessions"].includes(collection)) {
    if ((rec.officeId ?? rec.id) !== u.officeId) throw notFound(collection);
    return;
  }
  const caseId = collection === "cases" ? rec.id : rec.caseId;
  if (collection === "audit" && String(caseId).startsWith("office:")) {
    if (caseId !== `office:${u.officeId}`) throw notFound(collection);
    return;
  }
  const c = store.get("cases", caseId);
  const access = caseAccess(u, c);
  if (!access) throw notFound(collection);
  if (write && access !== "edit") throw forbid("You have view-only access to this case.");
  if (write && c.disposed) throw forbid("This case was disposed of under the retention policy; its content is gone.");
}
