// SAML 2.0 sign-in against a fake identity provider that signs real
// assertions (xml-crypto, RSA-SHA256), and SCIM 2.0 provisioning as an
// identity provider would drive it. Runs the real server, offline, on a
// temp folder.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { SignedXml } from "xml-crypto";
import { DEMO_PASSWORD, freePort } from "./helpers.js";
import { applyPatch, parseFilter, fromResource } from "../server/scim.js";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nyaya-saml-"));
const PORT = await freePort();
const BASE = `http://localhost:${PORT}`;
const ACS = `${BASE}/api/auth/saml/acs`;
const SP = `${BASE}/api/auth/saml/metadata`;
const IDP = "https://idp.agency.test/saml";
let server;
let haveOpenssl = true;
const keys = {};

// A key and self-signed certificate, made with openssl (a test-only pair).
function makePair(name) {
  const key = path.join(tmp, `${name}.key`);
  const crt = path.join(tmp, `${name}.crt`);
  // Its own minimal config: a system OPENSSL_CONF may point somewhere odd.
  const conf = path.join(tmp, "openssl.cnf");
  fs.writeFileSync(conf, "[req]\ndistinguished_name = dn\n[dn]\n");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", crt, "-days", "2", "-subj", `/CN=${name}.test`, "-config", conf], { stdio: "ignore", env: { ...process.env, OPENSSL_CONF: conf, MSYS_NO_PATHCONV: "1" } });
  return { key: fs.readFileSync(key, "utf8"), cert: fs.readFileSync(crt, "utf8") };
}

try { keys.idp = makePair("idp"); keys.rogue = makePair("rogue"); } catch { haveOpenssl = false; }

before(async () => {
  if (!haveOpenssl) return;
  server = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "server/index.js"], {
    env: {
      ...process.env, PORT: String(PORT), NYAYA_DATA_DIR: path.join(tmp, "data"), NYAYA_OFFLINE: "1", NYAYA_CLAUDE_FEATURES: "", NYAYA_REQUIRE_MFA: "", NYAYA_COMPLIANCE: "", NYAYA_BACKUP_HOURS: "0",
      NYAYA_OIDC_ISSUER: "", NYAYA_OIDC_CLIENT_ID: "",
      NYAYA_SAML_ENTRY_POINT: "https://idp.agency.test/sso", NYAYA_SAML_IDP_ISSUER: IDP, NYAYA_SAML_IDP_CERT: keys.idp.cert,
      NYAYA_SAML_ACS_URL: ACS, NYAYA_SAML_NAME: "Agency SAML", NYAYA_SAML_ALLOW_HTTP: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("server did not start")), 30000);
    let out = "";
    server.stdout.on("data", (b) => { out += b; if (out.includes("Nyaya API on")) { clearTimeout(t); resolve(); } });
    server.stderr.on("data", (b) => { out += b; });
    server.on("exit", (code) => code && reject(new Error(`server exited ${code}\n${out}`)));
  });
});

after(async () => {
  if (server && server.exitCode == null && server.signalCode == null) await new Promise((r) => { server.once("exit", r); server.kill(); });
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const skip = () => (!haveOpenssl ? "openssl is not installed" : false);

// ---- helpers -----------------------------------------------------------------
const cookieOf = (res, name) => (res.headers.getSetCookie?.() ?? []).map((c) => c.split(";")[0]).find((c) => c.startsWith(`${name}=`) && c.length > name.length + 1) ?? null;
const call = async (method, url, body, cookie) => {
  const r = await fetch(BASE + url, { method, headers: { "Content-Type": "application/json", "X-Requested-With": "nyaya", ...(cookie ? { Cookie: cookie } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, data: await r.json().catch(() => null), cookie: cookieOf(r, "nyaya_session") };
};
const login = (username) => call("POST", "/api/auth/login", { username, password: DEMO_PASSWORD });
const iso = (ms = 0) => new Date(Date.now() + ms).toISOString();
let seq = 0;

// Nyaya's sign-in request: its id and the browser cookie.
async function start() {
  const r = await fetch(`${BASE}/api/auth/saml/start`, { redirect: "manual" });
  assert.equal(r.status, 302);
  const loc = new URL(r.headers.get("location"));
  assert.equal(loc.origin + loc.pathname, "https://idp.agency.test/sso");
  const xml = zlib.inflateRawSync(Buffer.from(loc.searchParams.get("SAMLRequest"), "base64")).toString("utf8");
  return { id: /\sID="([^"]+)"/.exec(xml)[1], cookie: cookieOf(r, "nyaya_saml"), xml };
}

// A response from the identity provider, signed over the assertion.
function response({ inResponseTo, nameId = "amendoza", audience = SP, notOnOrAfter = iso(5 * 60e3), issuer = IDP, context = "urn:oasis:names:tc:SAML:2.0:ac:classes:PasswordProtectedTransport", key = keys.idp, sha1 = false, after } = {}) {
  const n = ++seq;
  const irt = inResponseTo ? ` InResponseTo="${inResponseTo}"` : "";
  let xml = `<samlp:Response xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="_resp${n}" Version="2.0" IssueInstant="${iso()}" Destination="${ACS}"${irt}>`
    + `<saml:Issuer>${issuer}</saml:Issuer><samlp:Status><samlp:StatusCode Value="urn:oasis:names:tc:SAML:2.0:status:Success"/></samlp:Status>`
    + `<saml:Assertion ID="_assert${n}" Version="2.0" IssueInstant="${iso()}"><saml:Issuer>${issuer}</saml:Issuer>`
    + `<saml:Subject><saml:NameID Format="urn:oasis:names:tc:SAML:1.1:nameid-format:unspecified">${nameId}</saml:NameID>`
    + `<saml:SubjectConfirmation Method="urn:oasis:names:tc:SAML:2.0:cm:bearer"><saml:SubjectConfirmationData${irt} NotOnOrAfter="${notOnOrAfter}" Recipient="${ACS}"/></saml:SubjectConfirmation></saml:Subject>`
    + `<saml:Conditions NotBefore="${iso(-60e3)}" NotOnOrAfter="${notOnOrAfter}"><saml:AudienceRestriction><saml:Audience>${audience}</saml:Audience></saml:AudienceRestriction></saml:Conditions>`
    + `<saml:AuthnStatement AuthnInstant="${iso()}" SessionIndex="_s${n}"><saml:AuthnContext><saml:AuthnContextClassRef>${context}</saml:AuthnContextClassRef></saml:AuthnContext></saml:AuthnStatement>`
    + `</saml:Assertion></samlp:Response>`;
  const sig = new SignedXml({
    privateKey: key.key,
    publicCert: key.cert,
    signatureAlgorithm: sha1 ? "http://www.w3.org/2000/09/xmldsig#rsa-sha1" : "http://www.w3.org/2001/04/xmldsig-more#rsa-sha256",
    canonicalizationAlgorithm: "http://www.w3.org/2001/10/xml-exc-c14n#",
  });
  sig.addReference({
    xpath: "//*[local-name(.)='Assertion']",
    transforms: ["http://www.w3.org/2000/09/xmldsig#enveloped-signature", "http://www.w3.org/2001/10/xml-exc-c14n#"],
    digestAlgorithm: sha1 ? "http://www.w3.org/2000/09/xmldsig#sha1" : "http://www.w3.org/2001/04/xmlenc#sha256",
  });
  sig.computeSignature(xml, { location: { reference: "//*[local-name(.)='Assertion']/*[local-name(.)='Issuer']", action: "after" } });
  xml = sig.getSignedXml();
  return after ? after(xml) : xml;
}

async function post(xml, cookie) {
  const r = await fetch(ACS, {
    method: "POST", redirect: "manual",
    // A real browser posting from the provider's site: no Nyaya header, cross-site.
    headers: { "Content-Type": "application/x-www-form-urlencoded", "Sec-Fetch-Site": "cross-site", Origin: "https://idp.agency.test", ...(cookie ? { Cookie: cookie } : {}) },
    body: new URLSearchParams({ SAMLResponse: Buffer.from(xml).toString("base64") }),
  });
  return { status: r.status, location: r.headers.get("location"), session: cookieOf(r, "nyaya_session") };
}

// ---- SAML ----------------------------------------------------------------------
test("SAML: the sign-in page offers it, and the metadata describes Nyaya", { skip: skip() }, async () => {
  const status = await (await fetch(`${BASE}/api/status`)).json();
  assert.deepEqual(status.sso.providers, [{ name: "Agency SAML", start: "/api/auth/saml/start" }]);
  const md = await fetch(`${BASE}/api/auth/saml/metadata`);
  assert.equal(md.status, 200);
  const xml = await md.text();
  assert.match(xml, new RegExp(`entityID="${SP.replace(/[/.]/g, "\\$&")}"`));
  assert.match(xml, new RegExp(`Location="${ACS.replace(/[/.]/g, "\\$&")}"`));
  const s = await start();
  assert.match(s.xml, /AuthnRequest/);
  assert.ok(s.cookie, "the browser gets a cookie tied to the request");
});

test("SAML: a signed answer to Nyaya's request signs in, once", { skip: skip() }, async () => {
  const s = await start();
  const xml = response({ inResponseTo: s.id });
  const r = await post(xml, s.cookie);
  assert.equal(r.status, 303);
  assert.equal(r.location, "/");
  assert.ok(r.session, "a session started");
  const me = await call("GET", "/api/auth/me", null, r.session);
  assert.equal(me.data.username, "amendoza");

  // The same answer again: refused (replay).
  const again = await post(xml, s.cookie);
  assert.equal(again.location, "/?sso_error=failed");
  assert.equal(again.session, null);

  const sup = await login("jwhitfield");
  const log = (await call("GET", "/api/office/audit?auth=1", null, sup.cookie)).data;
  assert.ok(log.some((e) => e.action === "auth.sso_linked" && e.target === "USR-amendoza" && e.detail.via === "SAML sign-in"));
});

test("SAML: multi-factor at the provider counts for Nyaya's two-step rule", { skip: skip() }, async () => {
  const s = await start();
  const r = await post(response({ inResponseTo: s.id, nameId: "rokonkwo", context: "https://refeds.org/profile/mfa" }), s.cookie);
  assert.ok(r.session);
  const firm = await login("rokonkwo");
  const log = (await call("GET", "/api/office/audit?auth=1", null, firm.cookie)).data;
  assert.ok(log.some((e) => e.action === "auth.signed_in" && e.detail.twoStep === "identity provider"));
});

test("SAML: forged, replayed, unsolicited, misdirected and weak answers are refused", { skip: skip() }, async () => {
  const cases = {
    "no request from Nyaya (IdP-initiated)": async () => post(response({}), (await start()).cookie),
    "an id Nyaya never sent": async () => post(response({ inResponseTo: "_made_up" }), (await start()).cookie),
    "a different browser": async () => { const s = await start(); return post(response({ inResponseTo: s.id })); },
    "another browser's cookie": async () => { const a = await start(); const b = await start(); return post(response({ inResponseTo: a.id }), b.cookie); },
    "signed by another key": async () => { const s = await start(); return post(response({ inResponseTo: s.id, key: keys.rogue }), s.cookie); },
    "SHA-1 signature": async () => { const s = await start(); return post(response({ inResponseTo: s.id, sha1: true }), s.cookie); },
    "NameID changed after signing": async () => { const s = await start(); return post(response({ inResponseTo: s.id, after: (x) => x.replace(">amendoza<", ">jwhitfield<") }), s.cookie); },
    "wrong audience": async () => { const s = await start(); return post(response({ inResponseTo: s.id, audience: "https://other.app/" }), s.cookie); },
    "expired": async () => { const s = await start(); return post(response({ inResponseTo: s.id, notOnOrAfter: iso(-10 * 60e3) }), s.cookie); },
    "wrong issuer": async () => { const s = await start(); return post(response({ inResponseTo: s.id, issuer: "https://evil.test/" }), s.cookie); },
    "signature wrapping (an unsigned assertion first)": async () => {
      const s = await start();
      return post(response({ inResponseTo: s.id, after: (x) => x.replace("<saml:Assertion ", `<saml:Assertion ID="_evil" Version="2.0" IssueInstant="${iso()}"><saml:Issuer>${IDP}</saml:Issuer><saml:Subject><saml:NameID>jwhitfield</saml:NameID></saml:Subject></saml:Assertion><saml:Assertion `) }), s.cookie);
    },
    "a DOCTYPE (entity expansion)": async () => { const s = await start(); return post(response({ inResponseTo: s.id, after: (x) => `<!DOCTYPE r [<!ENTITY a "aaaa">]>${x}` }), s.cookie); },
  };
  for (const [name, run] of Object.entries(cases)) {
    const r = await run();
    assert.equal(r.session, null, `${name}: no session`);
    assert.match(r.location ?? "", /^\/\?sso_error=/, `${name}: refused`);
  }
  // Unknown and disabled accounts.
  let s = await start();
  assert.equal((await post(response({ inResponseTo: s.id, nameId: "nobody" }), s.cookie)).location, "/?sso_error=no-account");
  // Garbage instead of a response.
  const g = await fetch(ACS, { method: "POST", redirect: "manual", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "SAMLResponse=not-xml" });
  assert.equal(g.headers.get("location"), "/?sso_error=failed");
  s = await start();
  assert.ok((await post(response({ inResponseTo: s.id, nameId: "sliu" }), s.cookie)).session, "still works after all that");
});

// ---- SCIM (unit) ---------------------------------------------------------------
test("SCIM: filters, resources and the PATCH shapes providers send (unit)", () => {
  assert.deepEqual(parseFilter('userName eq "a.b@agency.gov"'), { attr: "username", value: "a.b@agency.gov" });
  assert.deepEqual(parseFilter('externalId eq "x\\"y"'), { attr: "externalid", value: 'x"y' });
  assert.throws(() => parseFilter('userName sw "a"'), /Only filters/);
  assert.throws(() => parseFilter('userName eq "a" or 1 eq 1'), /Only filters/);
  const k = fromResource({ userName: "J.Smith@Agency.gov", name: { givenName: "Jo", familyName: "Smith" }, title: "Paralegal", emails: [{ value: "j@a.gov", primary: true }], active: "True" });
  assert.deepEqual(k, { userName: "j.smith@agency.gov", displayName: "Jo Smith", title: "Paralegal", email: "j@a.gov", externalId: null, active: true });
  assert.throws(() => fromResource({ userName: "a b" }), /userName/);
  // Entra ID: capitalised ops, string booleans, filtered email paths.
  const p = applyPatch(k, { Operations: [{ op: "Replace", path: "active", value: "False" }, { op: "Add", path: 'emails[type eq "work"].value', value: "new@a.gov" }] });
  assert.equal(p.active, false);
  assert.equal(p.email, "new@a.gov");
  // Okta: no path, an object of attributes.
  assert.equal(applyPatch(k, { Operations: [{ op: "replace", value: { active: false, displayName: "Joanne Smith" } }] }).displayName, "Joanne Smith");
  assert.throws(() => applyPatch(k, { Operations: [{ op: "move", path: "active" }] }), /Unsupported op/);
  assert.throws(() => applyPatch(k, { Operations: [{ op: "replace", path: "active", value: "maybe" }] }), /true or false/);
});

// ---- SCIM (server) -------------------------------------------------------------
const scim = (method, url, body, token) => fetch(`${BASE}/scim/v2${url}`, {
  method, headers: { "Content-Type": "application/scim+json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined,
}).then(async (r) => ({ status: r.status, data: r.status === 204 ? null : await r.json().catch(() => null), type: r.headers.get("content-type") }));

test("SCIM: the token, accounts it creates, and what it may never do", { skip: skip() }, async () => {
  const sup = await login("jwhitfield");
  // Off until an administrator turns it on; only administrators can.
  assert.equal((await scim("GET", "/Users", null, "nyaya_scim_guess")).status, 401);
  assert.equal((await call("POST", "/api/admin/scim/token", {}, (await login("amendoza")).cookie)).status, 403);
  const made = await call("POST", "/api/admin/scim/token", {}, sup.cookie);
  assert.equal(made.status, 200);
  const token = made.data.token;
  assert.match(token, /^nyaya_scim_[\w-]{40,}$/);
  assert.equal((await call("GET", "/api/admin/scim", null, sup.cookie)).data.token, undefined, "the token is shown once");

  assert.equal((await scim("GET", "/ServiceProviderConfig", null, token)).data.patch.supported, true);
  const none = await scim("GET", '/Users?filter=userName eq "c.ruiz@agency.gov"', null, token);
  assert.equal(none.status, 200);
  assert.match(none.type, /application\/scim\+json/);
  assert.equal(none.data.totalResults, 0);

  // Create: name, role and sign-in name; never admin; no password; no cases.
  const created = await scim("POST", "/Users", { schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"], userName: "C.Ruiz@agency.gov", externalId: "ext-77", name: { givenName: "Carla", familyName: "Ruiz" }, title: "Paralegal", emails: [{ value: "c.ruiz@agency.gov", primary: true }], active: true, admin: true, password: "Sup3r-Secret-Pw!" }, token);
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const id = created.data.id;
  assert.equal(created.data.userName, "c.ruiz@agency.gov");
  assert.equal(created.data.displayName, "Carla Ruiz");
  const row = (await call("GET", "/api/admin/users", null, sup.cookie)).data.find((u) => u.id === id);
  assert.equal(row.admin, false);
  assert.equal(row.scimManaged, true);
  assert.equal(row.noPassword, true);
  assert.equal((await login(row.username)).status, 401, "no password sign-in");
  assert.equal((await scim("POST", "/Users", { userName: "c.ruiz@agency.gov" }, token)).status, 409);

  // Single sign-on with the new account works, and it sees no cases.
  const s = await start();
  const r = await post(response({ inResponseTo: s.id, nameId: "c.ruiz@agency.gov" }), s.cookie);
  assert.ok(r.session, "SAML sign-in for a SCIM account");
  const cases = await call("GET", "/api/cases", null, r.session);
  assert.deepEqual((cases.data.cases ?? cases.data).map((c) => c.id ?? c), [], "a new account starts with no cases");

  // Administrators cannot change what the provider manages, but can still disable.
  assert.equal((await call("PATCH", `/api/admin/users/${id}`, { name: "Someone Else" }, sup.cookie)).status, 400);
  assert.equal((await call("PATCH", `/api/admin/users/${id}`, { name: "Carla Ruiz", role: "Paralegal" }, sup.cookie)).status, 200, "unchanged values are fine");

  // Update (Entra-style PATCH) and disable: the session ends at once.
  const upd = await scim("PATCH", `/Users/${id}`, { schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"], Operations: [{ op: "Replace", path: "title", value: "Investigator" }] }, token);
  assert.equal(upd.data.title, "Investigator");
  const off = await scim("PATCH", `/Users/${id}`, { Operations: [{ op: "Replace", path: "active", value: "False" }] }, token);
  assert.equal(off.data.active, false);
  assert.equal((await call("GET", "/api/auth/me", null, r.session)).status, 401, "signed out at once");
  assert.equal((await call("PATCH", `/api/admin/users/${id}`, { active: true }, sup.cookie)).status, 400, "only the provider switches it back on");

  // Delete keeps the account (disabled) for the audit trail; it disappears from SCIM.
  assert.equal((await scim("DELETE", `/Users/${id}`, null, token)).status, 204);
  assert.equal((await scim("GET", `/Users/${id}`, null, token)).status, 404);
  assert.ok((await call("GET", "/api/admin/users", null, sup.cookie)).data.find((u) => u.id === id && !u.active));

  // Other offices' accounts are invisible and untouchable.
  const firmUser = (await call("GET", "/api/admin/users", null, (await login("rokonkwo")).cookie)).data[0];
  assert.equal((await scim("GET", `/Users/${firmUser.id}`, null, token)).status, 404);
  assert.equal((await scim("PATCH", `/Users/${firmUser.id}`, { Operations: [{ op: "replace", path: "active", value: false }] }, token)).status, 404);

  // The last administrator is never switched off.
  const admins = (await scim("GET", '/Users?filter=userName eq "jwhitfield"', null, token)).data.Resources;
  assert.equal(admins.length, 1);
  const last = await scim("PATCH", `/Users/${admins[0].id}`, { Operations: [{ op: "replace", path: "active", value: false }] }, token);
  assert.equal(last.status, 409);

  // Malformed requests get SCIM errors, not crashes.
  const bad = await fetch(`${BASE}/scim/v2/Users`, { method: "POST", headers: { "Content-Type": "application/scim+json", Authorization: `Bearer ${token}` }, body: "{not json" });
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).scimType, "invalidSyntax");
  assert.equal((await scim("GET", '/Users?filter=name co "x"', null, token)).data.scimType, "invalidFilter");

  // Replacing the token stops the old one; turning off stops both.
  const again = await call("POST", "/api/admin/scim/token", {}, sup.cookie);
  assert.equal((await scim("GET", "/Users", null, token)).status, 401);
  assert.equal((await scim("GET", "/Users", null, again.data.token)).status, 200);
  assert.equal((await call("DELETE", "/api/admin/scim/token", null, sup.cookie)).status, 200);
  assert.equal((await scim("GET", "/Users", null, again.data.token)).status, 401);

  const log = (await call("GET", "/api/office/audit?auth=1", null, sup.cookie)).data;
  for (const a of ["scim.token_created", "scim.user_created", "scim.user_updated", "scim.user_disabled", "scim.user_removed", "scim.token_replaced", "scim.token_removed"]) assert.ok(log.some((e) => e.action === a), a);
});
