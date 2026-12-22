// Single sign-on over SAML 2.0, for identity providers that do not offer
// OpenID Connect (ADFS, older state and federal systems, Shibboleth). It sits
// beside sso.js (OpenID Connect) and follows the same rules: the provider
// proves who someone is; Nyaya decides what they may see.
//
//   NYAYA_SAML_ENTRY_POINT     the provider's sign-in URL (HTTP-Redirect binding)
//   NYAYA_SAML_IDP_ISSUER      the provider's entity id
//   NYAYA_SAML_IDP_CERT        the provider's signing certificate (PEM or base64;
//                              several separated by "|" during a rollover)
//   NYAYA_SAML_SP_ENTITY_ID    Nyaya's entity id (default: the metadata URL)
//   NYAYA_SAML_ACS_URL         https://nyaya.agency.gov/api/auth/saml/acs
//   NYAYA_SAML_NAME            the button label, e.g. "Agency sign-in"
//   NYAYA_SAML_USER_ATTRIBUTE  attribute matched to a Nyaya account (default
//                              the NameID)
//   NYAYA_SAML_OFFICE          limit SAML sign-in to one office (its id)
//   NYAYA_SAML_MFA_CONTEXTS    AuthnContextClassRef values that count as
//                              multi-factor (comma list; sensible defaults)
//
// Checks, on top of the signature checks of @node-saml/node-saml:
// - Only sign-ins Nyaya started: every response must answer a request Nyaya
//   sent in the last 10 minutes (InResponseTo), from the same browser.
//   Unsolicited ("IdP-initiated") responses are refused: they cannot be tied
//   to a browser, so a stolen response could be replayed into someone's
//   session.
// - The assertion itself must be signed (a signed envelope around an
//   unsigned assertion is not enough), with SHA-256 or stronger: SHA-1
//   anywhere in a signature is refused.
// - Audience, issuer, NotBefore / NotOnOrAfter (2 minutes of clock skew) and
//   a one-time assertion id.
import crypto from "node:crypto";
import zlib from "node:zlib";
import { SAML, ValidateInResponseTo } from "@node-saml/node-saml";

const SKEW_MS = 120e3;
const REQUEST_TTL_MS = 10 * 60e3;
const DEFAULT_MFA = [
  "https://refeds.org/profile/mfa",
  "http://schemas.microsoft.com/claims/multipleauthn",
  "urn:oasis:names:tc:SAML:2.0:ac:classes:MobileTwoFactorContract",
  "urn:oasis:names:tc:SAML:2.0:ac:classes:TimeSyncToken",
  "urn:oasis:names:tc:SAML:2.0:ac:classes:Smartcard",
  "urn:oasis:names:tc:SAML:2.0:ac:classes:SmartcardPKI",
  "http://idmanagement.gov/ns/assurance/aal/2",
  "http://idmanagement.gov/ns/assurance/aal/3",
];
// Weak algorithms, refused anywhere in the response.
const WEAK = /xmldsig#(?:rsa-)?sha1\b|xmldsig#dsa-sha1|xmldsig-more#md5|rsa-md5/i;

const certs = (v) => String(v ?? "").split("|").map((c) => c.trim()).filter(Boolean)
  .map((c) => c.replace(/-----(BEGIN|END) CERTIFICATE-----/g, "").replace(/\s+/g, ""));

export function config() {
  const entryPoint = process.env.NYAYA_SAML_ENTRY_POINT;
  const idpIssuer = process.env.NYAYA_SAML_IDP_ISSUER;
  const idpCert = certs(process.env.NYAYA_SAML_IDP_CERT);
  if (!entryPoint || !idpIssuer || !idpCert.length) return null;
  return {
    entryPoint,
    idpIssuer,
    idpCert,
    acsUrl: process.env.NYAYA_SAML_ACS_URL || null,
    spEntityId: process.env.NYAYA_SAML_SP_ENTITY_ID || null,
    name: process.env.NYAYA_SAML_NAME || "Single sign-on",
    userAttribute: process.env.NYAYA_SAML_USER_ATTRIBUTE || null,
    office: process.env.NYAYA_SAML_OFFICE || null,
    mfaContexts: process.env.NYAYA_SAML_MFA_CONTEXTS ? process.env.NYAYA_SAML_MFA_CONTEXTS.split(",").map((s) => s.trim()).filter(Boolean) : DEFAULT_MFA,
    allowHttp: process.env.NYAYA_SAML_ALLOW_HTTP === "1", // tests and local trials only
  };
}

export function problems() {
  const c = config();
  const set = ["NYAYA_SAML_ENTRY_POINT", "NYAYA_SAML_IDP_ISSUER", "NYAYA_SAML_IDP_CERT"].filter((k) => process.env[k]);
  if (!c) return set.length ? [`SAML sign-in is half set up: set ${["NYAYA_SAML_ENTRY_POINT", "NYAYA_SAML_IDP_ISSUER", "NYAYA_SAML_IDP_CERT"].filter((k) => !process.env[k]).join(", ")}.`] : [];
  const p = [];
  if (!c.allowHttp && !c.entryPoint.startsWith("https://")) p.push("NYAYA_SAML_ENTRY_POINT must use https.");
  if (c.acsUrl && !c.allowHttp && !c.acsUrl.startsWith("https://")) p.push("NYAYA_SAML_ACS_URL must use https.");
  for (const cert of c.idpCert) {
    try { new crypto.X509Certificate(Buffer.from(cert, "base64")); } catch { p.push("NYAYA_SAML_IDP_CERT is not a valid certificate."); break; }
  }
  return p;
}

// Requests Nyaya sent and not yet answered: request id -> { at, browser }.
// "browser" is a random value also kept in a cookie, so a response is only
// accepted in the browser that started the sign-in.
const pending = new Map();
// Assertion ids already used, until they expire.
const used = new Map();

function sweep(now = Date.now()) {
  for (const [k, v] of pending) if (now - v.at > REQUEST_TTL_MS) pending.delete(k);
  for (const [k, until] of used) if (now > until) used.delete(k);
  for (const [k, until] of replays) if (now > until) replays.delete(k);
}

// The cache node-saml uses for InResponseTo: backed by `pending`.
const cacheProvider = {
  async saveAsync(key, value) { if (!pending.has(key)) pending.set(key, { at: Date.now(), value, browser: null }); return { value, createdAt: Date.now() }; },
  async getAsync(key) { sweep(); return pending.get(key)?.value ?? null; },
  async removeAsync(key) { const had = pending.has(key); pending.delete(key); return had ? key : null; },
  // The library's own replay check: a key kept until it expires, saved only
  // if absent (one step, so two copies of one assertion cannot both pass).
  async saveIfAbsentAsync(key, value, expiresAtMs) {
    sweep();
    const k = `replay:${key}`;
    if (replays.has(k)) return false;
    replays.set(k, expiresAtMs);
    return true;
  },
};
const replays = new Map();

let samlCache = null;
let samlKey = "";
function client(acsUrl) {
  const c = config();
  const key = JSON.stringify([c, acsUrl]);
  if (samlCache && samlKey === key) return samlCache;
  samlKey = key;
  samlCache = new SAML({
    callbackUrl: acsUrl,
    entryPoint: c.entryPoint,
    issuer: spEntityId(acsUrl),
    audience: spEntityId(acsUrl),
    idpIssuer: c.idpIssuer,
    idpCert: c.idpCert,
    wantAssertionsSigned: true,
    wantAuthnResponseSigned: false,
    signatureAlgorithm: "sha256",
    digestAlgorithm: "sha256",
    acceptedClockSkewMs: SKEW_MS,
    validateInResponseTo: ValidateInResponseTo.always,
    requestIdExpirationPeriodMs: REQUEST_TTL_MS,
    rejectReplayedAssertions: true,
    cacheProvider,
    identifierFormat: null,
    disableRequestedAuthnContext: true,
    generateUniqueId: () => `_${crypto.randomBytes(20).toString("hex")}`,
  });
  return samlCache;
}

export const spEntityId = (acsUrl) => config().spEntityId ?? acsUrl.replace(/\/acs$/, "/metadata");

// Start a sign-in: the provider URL to send the browser to, and a value for
// the browser's cookie that ties the answer to this browser.
export async function begin(acsUrl) {
  sweep();
  const saml = client(acsUrl);
  const url = await saml.getAuthorizeUrlAsync("", { additionalParams: {} });
  // The request id, read from the request itself (deflated, base64).
  const req = new URL(url).searchParams.get("SAMLRequest");
  const id = /\sID="([^"]+)"/.exec(zlib.inflateRawSync(Buffer.from(req, "base64")).toString("utf8"))?.[1];
  if (!id || !pending.has(id)) throw new Error("could not record the sign-in request");
  const browser = crypto.randomBytes(24).toString("base64url");
  pending.get(id).browser = browser;
  if (pending.size > 5000) for (const k of [...pending.keys()].slice(0, pending.size - 5000)) pending.delete(k);
  return { url, browser };
}

const text = (v) => (Array.isArray(v) ? v[0] : v) == null ? null : String(Array.isArray(v) ? v[0] : v);

// Check a posted SAMLResponse. Returns { profile, subject, value, mfa, browserOk }
// or throws with a reason that is safe to log.
export async function finish({ samlResponse, acsUrl, browser }) {
  const c = config();
  if (!samlResponse || typeof samlResponse !== "string" || samlResponse.length > 400_000) throw new Error("no SAMLResponse");
  const xml = Buffer.from(samlResponse, "base64").toString("utf8");
  if (WEAK.test(xml)) throw new Error("weak signature algorithm (SHA-1 or MD5)");
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new Error("document type declarations are not allowed");
  const req = /InResponseTo="([^"]+)"/.exec(xml)?.[1];
  if (!req) throw new Error("unsolicited response (not started by Nyaya)");
  const p = pending.get(req);
  if (!p) throw new Error("unknown or expired request");
  if (!browser || !p.browser || !crypto.timingSafeEqual(Buffer.from(sha(browser)), Buffer.from(sha(p.browser)))) throw new Error("response arrived in a different browser");
  const { profile } = await client(acsUrl).validatePostResponseAsync({ SAMLResponse: samlResponse });
  pending.delete(req);
  if (!profile || !profile.nameID) throw new Error("no NameID");
  if (profile.issuer !== c.idpIssuer) throw new Error("wrong issuer");
  const assertion = profile.getAssertionXml?.() ?? "";
  const assertionId = /<(?:\w+:)?Assertion\b[^>]*\sID="([^"]+)"/.exec(assertion)?.[1];
  if (!assertionId) throw new Error("assertion has no ID");
  if (used.has(assertionId)) throw new Error("assertion already used");
  used.set(assertionId, Date.now() + REQUEST_TTL_MS + SKEW_MS);
  const contexts = [...assertion.matchAll(/<(?:\w+:)?AuthnContextClassRef>\s*([^<\s]+)\s*</g)].map((m) => m[1]);
  const amr = [profile["http://schemas.microsoft.com/claims/authnmethodsreferences"]].flat().filter(Boolean).map(String);
  const mfa = [...contexts, ...amr].some((x) => c.mfaContexts.includes(x));
  const raw = c.userAttribute ? text(profile[c.userAttribute]) : profile.nameID;
  return {
    profile,
    subject: `saml:${c.idpIssuer}|${profile.nameID}`,
    value: String(raw ?? "").trim().toLowerCase(),
    who: String(raw ?? profile.nameID).slice(0, 120),
    mfa,
  };
}
const sha = (s) => crypto.createHash("sha256").update(String(s)).digest();

// The Nyaya account for a SAML identity: by the linked subject, then (first
// time only) by its single sign-on identity or username.
export function matchUser({ subject, value }, users) {
  const linked = users.find((u) => u.ssoSubject === subject);
  if (linked) return { user: linked, subject };
  if (!value) return { error: "no-identity" };
  const found = users.filter((u) => (u.ssoId ? u.ssoId.toLowerCase() === value : u.username.toLowerCase() === value));
  if (found.length !== 1) return { error: found.length ? "ambiguous" : "no-account" };
  if (found[0].ssoSubject && found[0].ssoSubject !== subject) return { error: "linked-elsewhere" };
  return { user: found[0], subject, link: true };
}

export function metadata(acsUrl) {
  return client(acsUrl).generateServiceProviderMetadata(null, null);
}

export function resetCache() { samlCache = null; samlKey = ""; pending.clear(); used.clear(); replays.clear(); }
