// Automatic accounts over SCIM 2.0 (RFC 7643, 7644): the agency's identity
// provider (Microsoft Entra ID, Okta, Ping ...) creates, updates and disables
// Nyaya accounts, so a person who leaves loses access as soon as the provider
// disables them.
//
// What SCIM may change is limited on purpose. It manages who someone is:
// user name, display name, job title (Nyaya's role), email and whether the
// account is on. It can never make anyone an administrator, give anyone a
// case, or set a password: accounts it creates sign in only through single
// sign-on and start with no cases. If the identity provider were ever taken
// over, it could not open case files through Nyaya.
//
// Each office has its own secret token (Administration > Automatic accounts),
// shown once and stored only as a SHA-256 hash. "Delete" disables the account
// and keeps it, so the audit trail stays whole.
import crypto from "node:crypto";
import express from "express";

const CORE = "urn:ietf:params:scim:schemas:core:2.0:User";
const ENTERPRISE = "urn:ietf:params:scim:schemas:extension:enterprise:2.0:User";
const LIST = "urn:ietf:params:scim:api:messages:2.0:ListResponse";
const PATCH = "urn:ietf:params:scim:api:messages:2.0:PatchOp";
const ERROR = "urn:ietf:params:scim:api:messages:2.0:Error";
const ACTOR = { name: "Identity provider (SCIM)", role: "provisioning" };
const MAX_COUNT = 200;

export const hashToken = (t) => crypto.createHash("sha256").update(String(t)).digest("hex");
export const newToken = () => `nyaya_scim_${crypto.randomBytes(32).toString("base64url")}`;

export class ScimError extends Error {
  constructor(status, detail, scimType) { super(detail); this.status = status; this.scimType = scimType; }
}
const fail = (status, detail, scimType) => { throw new ScimError(status, detail, scimType); };

// "True", "false", true ... (Entra ID sends booleans as strings in PATCH).
export function bool(v) {
  if (typeof v === "boolean") return v;
  if (typeof v === "string" && /^(true|false)$/i.test(v.trim())) return v.trim().toLowerCase() === "true";
  fail(400, "active must be true or false.", "invalidValue");
}

const clean = (v, max = 120) => (v == null ? null : String(v).replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, max) || null);

export function cleanUserName(v) {
  const s = clean(v, 254)?.toLowerCase();
  if (!s || s.length < 3 || /\s/.test(s)) fail(400, "userName is required: 3 to 254 characters, no spaces.", "invalidValue");
  return s;
}

// The parts of a SCIM user Nyaya keeps, from a full resource (POST, PUT).
export function fromResource(r) {
  if (!r || typeof r !== "object") fail(400, "Expected a User resource.", "invalidSyntax");
  const ent = r[ENTERPRISE] ?? {};
  const name = r.name ?? {};
  const email = Array.isArray(r.emails) ? (r.emails.find((e) => e?.primary) ?? r.emails[0])?.value : null;
  return {
    userName: cleanUserName(r.userName),
    displayName: clean(r.displayName) ?? clean(name.formatted) ?? clean([name.givenName, name.familyName].filter(Boolean).join(" ")),
    title: clean(r.title, 80) ?? clean(ent.title, 80),
    email: clean(email, 254),
    externalId: clean(r.externalId, 254),
    active: r.active == null ? true : bool(r.active),
  };
}

// Apply PATCH operations to the kept parts. Attributes Nyaya does not keep
// (phone numbers, addresses ...) are ignored, as providers send many.
export function applyPatch(cur, body) {
  if (!body || !Array.isArray(body.Operations) || !body.Operations.length) fail(400, "Expected Operations.", "invalidSyntax");
  const next = { ...cur };
  let named = false;
  const setAttr = (path, value) => {
    const p = String(path).trim();
    const lp = p.toLowerCase().replace(`${ENTERPRISE.toLowerCase()}:`, "");
    if (lp === "active") next.active = bool(value);
    else if (lp === "username") next.userName = cleanUserName(value);
    else if (lp === "displayname" || lp === "name.formatted") { next.displayName = clean(value) ?? next.displayName; named = true; }
    else if (lp === "name.givenname") next.given = clean(value);
    else if (lp === "name.familyname") next.family = clean(value);
    else if (lp === "title") next.title = clean(value, 80);
    else if (lp === "externalid") next.externalId = clean(value, 254);
    else if (/^emails(\[.*\])?(\.value)?$/.test(lp)) next.email = clean(Array.isArray(value) ? (value.find((e) => e?.primary) ?? value[0])?.value : typeof value === "object" && value ? value.value : value, 254);
    else if (lp === "name" && value && typeof value === "object") {
      if (value.formatted) { next.displayName = clean(value.formatted); named = true; }
      if (value.givenName) next.given = clean(value.givenName);
      if (value.familyName) next.family = clean(value.familyName);
    }
  };
  for (const op of body.Operations) {
    const kind = String(op?.op ?? "").toLowerCase();
    if (!["add", "replace", "remove"].includes(kind)) fail(400, `Unsupported op "${op?.op}".`, "invalidSyntax");
    if (kind === "remove") {
      const lp = String(op.path ?? "").toLowerCase();
      if (lp === "title") next.title = null;
      else if (lp.startsWith("emails")) next.email = null;
      else if (lp === "externalid") next.externalId = null;
      continue;
    }
    if (op.path) setAttr(op.path, op.value);
    else if (op.value && typeof op.value === "object") for (const [k, v] of Object.entries(op.value)) {
      if (k === ENTERPRISE && v && typeof v === "object") { if ("title" in v) setAttr("title", v.title); continue; }
      setAttr(k, v);
    }
  }
  // Given and family names make the display name unless one was sent too.
  if ((next.given || next.family) && !named) next.displayName = [next.given, next.family].filter(Boolean).join(" ");
  delete next.given; delete next.family;
  return next;
}

// The kept parts of a Nyaya account.
export const keptOf = (u) => ({
  userName: (u.ssoId ?? u.username).toLowerCase(),
  displayName: u.name,
  title: u.role,
  email: u.email ?? null,
  externalId: u.scim?.externalId ?? null,
  active: !!u.active,
});

export function toResource(u, base) {
  return {
    schemas: [CORE],
    id: u.id,
    ...(u.scim?.externalId ? { externalId: u.scim.externalId } : {}),
    userName: (u.ssoId ?? u.username).toLowerCase(),
    name: { formatted: u.name },
    displayName: u.name,
    title: u.role,
    active: !!u.active,
    ...(u.email ? { emails: [{ value: u.email, type: "work", primary: true }] } : {}),
    meta: { resourceType: "User", created: u.createdAt, lastModified: u.updatedAt ?? u.createdAt, location: `${base}/Users/${u.id}` },
  };
}

// `userName eq "x"`, `externalId eq "x"`, `id eq "x"`: what providers send.
export function parseFilter(f) {
  if (f == null || f === "") return null;
  const m = /^\s*(userName|externalId|id|emails(?:\.value)?)\s+eq\s+"((?:[^"\\]|\\.)*)"\s*$/i.exec(String(f));
  if (!m) fail(400, "Only filters of the form: userName eq \"value\" (or externalId, id) are supported.", "invalidFilter");
  return { attr: m[1].toLowerCase(), value: m[2].replace(/\\(.)/g, "$1") };
}

// Free username for an account SCIM creates (used only to tell accounts
// apart; SCIM accounts have no password).
function usernameFor(userName, taken) {
  const base = (userName.split("@")[0].replace(/[^a-z0-9._-]/g, "") || "user").slice(0, 34).padEnd(3, "0");
  let name = base;
  for (let i = 2; taken.has(name); i++) name = `${base}${i}`;
  return name;
}

/**
 * The /scim/v2 router. deps: store, endSessions(userId), rateLimit.
 */
export function router({ store, endSessions, rateLimit }) {
  const r = express.Router();
  r.use(rateLimit);
  r.use(express.json({ limit: "1mb", type: ["application/json", "application/scim+json"] }));

  // Bearer token -> office.
  r.use((req, res, next) => {
    const m = /^Bearer\s+(\S+)$/i.exec(req.get("authorization") ?? "");
    const want = m ? Buffer.from(hashToken(m[1]), "hex") : null;
    const office = want && store.all("offices").find((o) => {
      const h = o.settings?.scim?.tokenHash;
      return h && h.length === 64 && crypto.timingSafeEqual(Buffer.from(h, "hex"), want);
    });
    if (!office) {
      store.audit("office:unknown", ACTOR, "scim.auth_failed", "unknown", { reason: m ? "unknown token" : "no token", ip: req.ip });
      res.set("WWW-Authenticate", 'Bearer realm="nyaya-scim"');
      return sendError(res, new ScimError(401, "A valid SCIM token is required."));
    }
    req.office = office;
    const last = office.settings.scim.lastUsedAt;
    if (!last || Date.now() - Date.parse(last) > 60e3) store.update("offices", office.id, { settings: { ...office.settings, scim: { ...office.settings.scim, lastUsedAt: new Date().toISOString() } } });
    next();
  });

  const base = (req) => `${req.protocol}://${req.get("host")}/scim/v2`;
  const send = (res, status, body) => res.status(status).type("application/scim+json").send(JSON.stringify(body));
  const scope = (req) => `office:${req.office.id}`;
  const visible = (req) => store.all("users", { officeId: req.office.id }).filter((u) => !u.scim?.deletedAt);
  const find = (req) => visible(req).find((u) => u.id === req.params.id) ?? fail(404, "User not found.");
  const wrap = (fn) => (req, res) => { try { fn(req, res); } catch (err) { sendError(res, err); } };

  r.get("/ServiceProviderConfig", wrap((req, res) => send(res, 200, {
    schemas: ["urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig"],
    documentationUri: "https://github.com/patelvivek9111/nyaya",
    patch: { supported: true }, bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
    filter: { supported: true, maxResults: MAX_COUNT }, changePassword: { supported: false },
    sort: { supported: false }, etag: { supported: false },
    authenticationSchemes: [{ type: "oauthbearertoken", name: "Bearer token", description: "The office's SCIM token from Nyaya's Administration page." }],
  })));
  r.get("/ResourceTypes", wrap((req, res) => send(res, 200, { schemas: [LIST], totalResults: 1, Resources: [{ schemas: ["urn:ietf:params:scim:schemas:core:2.0:ResourceType"], id: "User", name: "User", endpoint: "/Users", schema: CORE }] })));
  r.get("/Schemas", wrap((req, res) => send(res, 200, { schemas: [LIST], totalResults: 1, Resources: [{ id: CORE, name: "User", attributes: ["userName", "displayName", "name", "title", "emails", "active", "externalId"].map((name) => ({ name, mutability: "readWrite" })) }] })));

  r.get("/Users", wrap((req, res) => {
    const f = parseFilter(req.query.filter);
    let list = visible(req);
    if (f) list = list.filter((u) => {
      if (f.attr === "username") return keptOf(u).userName === f.value.toLowerCase() || u.username === f.value.toLowerCase();
      if (f.attr === "externalid") return u.scim?.externalId === f.value;
      if (f.attr === "id") return u.id === f.value;
      return (u.email ?? "").toLowerCase() === f.value.toLowerCase();
    });
    const start = Math.max(1, Number.parseInt(req.query.startIndex, 10) || 1);
    const count = Math.min(MAX_COUNT, Math.max(0, Number.parseInt(req.query.count ?? MAX_COUNT, 10) || 0));
    const page = list.slice(start - 1, start - 1 + count);
    send(res, 200, { schemas: [LIST], totalResults: list.length, startIndex: start, itemsPerPage: page.length, Resources: page.map((u) => toResource(u, base(req))) });
  }));

  r.get("/Users/:id", wrap((req, res) => send(res, 200, toResource(find(req), base(req)))));

  r.post("/Users", wrap((req, res) => {
    const k = fromResource(req.body);
    const all = store.all("users");
    const clash = all.find((u) => u.username === k.userName || (u.ssoId ?? "").toLowerCase() === k.userName);
    // A user SCIM deleted earlier in this office comes back as the same account.
    if (clash && clash.officeId === req.office.id && clash.scim?.deletedAt) {
      const u = save(req, clash, { ...k, active: k.active }, { revived: true });
      return send(res, 201, toResource(u, base(req)));
    }
    if (clash) fail(409, "A user with this userName already exists.", "uniqueness");
    const now = new Date().toISOString();
    const u = store.insert("users", {
      officeId: req.office.id,
      username: usernameFor(k.userName, new Set(all.map((x) => x.username))),
      ssoId: k.userName,
      name: k.displayName ?? k.userName,
      role: k.title ?? "Staff",
      email: k.email,
      admin: false,
      active: k.active,
      passwordHash: null,
      mustChangePassword: false,
      licenses: [],
      createdAt: now,
      createdBy: ACTOR.name,
      scim: { managed: true, externalId: k.externalId, since: now },
    });
    store.audit(scope(req), ACTOR, "scim.user_created", u.id, { userName: k.userName, name: u.name, role: u.role, active: u.active });
    send(res, 201, toResource(u, base(req)));
  }));

  r.put("/Users/:id", wrap((req, res) => {
    const u = find(req);
    send(res, 200, toResource(save(req, u, fromResource(req.body)), base(req)));
  }));

  r.patch("/Users/:id", wrap((req, res) => {
    const u = find(req);
    send(res, 200, toResource(save(req, u, applyPatch(keptOf(u), req.body)), base(req)));
  }));

  r.delete("/Users/:id", wrap((req, res) => {
    const u = find(req);
    save(req, u, { ...keptOf(u), active: false }, { deleted: true });
    res.status(204).end();
  }));

  // Write the kept parts back to the account; audit what changed.
  function save(req, rec, k, { deleted = false, revived = false } = {}) {
    // A copy: store.update changes the stored record in place.
    const u = structuredClone(rec);
    const before = keptOf(u);
    if (k.userName !== before.userName) {
      const clash = store.all("users").find((x) => x.id !== u.id && (x.username === k.userName || (x.ssoId ?? "").toLowerCase() === k.userName));
      if (clash) fail(409, "A user with this userName already exists.", "uniqueness");
    }
    if (!k.active && u.active && u.admin) {
      const others = store.all("users", { officeId: u.officeId }).filter((x) => x.admin && x.active && x.id !== u.id);
      if (!others.length) fail(409, "This is the office's last active administrator. Nyaya keeps them on so the office is never locked out; make someone else an administrator first.", "mutability");
    }
    const now = new Date().toISOString();
    const patch = {
      ssoId: k.userName,
      name: k.displayName ?? u.name,
      role: k.title ?? u.role,
      email: k.email,
      active: k.active,
      updatedAt: now,
      scim: { ...u.scim, managed: true, externalId: k.externalId, since: u.scim?.since ?? now, ...(deleted ? { deletedAt: now } : {}), ...(revived ? { deletedAt: null } : {}) },
    };
    if (k.active === false && u.active) Object.assign(patch, { disabledAt: now, disabledReason: deleted ? "Removed by the identity provider (SCIM)" : "Disabled by the identity provider (SCIM)" });
    if (k.active === true && !u.active) Object.assign(patch, { reactivatedAt: now, disabledReason: null, disabledAt: null });
    store.update("users", u.id, patch);
    const after = keptOf({ ...u, ...patch });
    const changed = Object.keys(after).filter((x) => after[x] !== before[x]);
    if (k.active === false && u.active) endSessions(u.id);
    const action = deleted ? "scim.user_removed" : revived ? "scim.user_restored" : !k.active && u.active ? "scim.user_disabled" : k.active && !u.active ? "scim.user_enabled" : "scim.user_updated";
    if (changed.length || deleted || revived || !u.scim?.managed) {
      store.audit(`office:${u.officeId}`, ACTOR, action, u.id, {
        name: after.displayName,
        before: Object.fromEntries(changed.map((x) => [x, before[x]])),
        after: Object.fromEntries(changed.map((x) => [x, after[x]])),
        ...(!u.scim?.managed ? { adopted: true } : {}),
      });
    }
    return store.get("users", u.id);
  }

  r.use((req, res) => sendError(res, new ScimError(404, "Not found.")));
  // Malformed JSON and other body errors.
  r.use((err, req, res, next) => sendError(res, err.type === "entity.parse.failed" ? new ScimError(400, "Malformed JSON.", "invalidSyntax") : err.type === "entity.too.large" ? new ScimError(413, "Request too large.") : err)); // eslint-disable-line no-unused-vars
  return r;
}

function sendError(res, err) {
  const status = err instanceof ScimError ? err.status : 500;
  if (status === 500) console.error("SCIM error:", err);
  res.status(status).type("application/scim+json").send(JSON.stringify({
    schemas: [ERROR],
    status: String(status),
    ...(err.scimType ? { scimType: err.scimType } : {}),
    detail: status === 500 ? "Something went wrong on the server. The details were logged." : err.message,
  }));
}
