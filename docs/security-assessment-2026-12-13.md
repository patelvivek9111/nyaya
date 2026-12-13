# Nyaya security assessment and compliance gap check

13 December 2026. Internal engineering self-assessment of the `main` branch. This is **not** a certification, an independent penetration test, or a CJIS audit. Use it to prepare for those.

## Summary

- **Penetration test:** an internal test ran against a throwaway instance. It found **no critical or high-severity issues**. Two earlier issues found in code review are fixed:
  - one access gap (an outsider could clear "re-check" flags);
  - one crash in demo reset.
- **Fixed today (medium and low):**
  - a malformed cookie could crash requests;
  - there was no Content-Security-Policy;
  - browsers could cache case data;
  - weak passwords were accepted;
  - downloads were not sandboxed;
  - configuration was readable before sign-in.
- **App controls now in place:**
  - a 30-minute idle session timeout (CJIS maximum);
  - a sign-in warning banner;
  - NIST-style password screening;
  - lockout and throttling;
  - a hash-chained audit log;
  - encryption at rest;
  - per-office and per-case access.
- **Blockers before government (CJIS) use:**
  1. ~~multi-factor authentication~~ (done 2026-12-13: authenticator-app codes, see §7); SSO with the agency's identity provider is still recommended;
  2. FIPS 140-validated cryptography;
  3. a key held outside the data folder (KMS or HSM);
  4. TLS deployment;
  5. no case material sent to outside AI or transcription services unless they are covered by a CJIS Security Addendum;
  6. audit logs copied off the system and kept at least one year;
  7. the agency's organizational requirements (background checks, training, an agreement with the CJIS Systems Agency).

## 1. What was tested

Run it with `npm run pentest` (`security/pentest.mjs`). It starts a throwaway server (temporary data folder, random port, offline) with the demo offices. It never touches `data/` or port 8787.

| Attack | Signed in as | Result |
|---|---|---|
| Every API route without a session (≈120 routes) | nobody | All refused (401) |
| Every case-scoped route, using the real IDs of a case's sources, assertions, events, contradictions, disclosures, issues, tables, drafts, revisions, incoming documents, chats, messages and audit entries | a colleague in the same office who is not on the case | All refused (404, the same answer as for a case that does not exist) |
| The same | another office's administrator | All refused |
| Office templates and precedents of another office | another office's administrator | Refused |
| Admin routes | a non-admin | Refused (403) |
| Changing another office's accounts | another office's administrator | Refused; another office's accounts are not listed |
| Writes to a case | a member with view-only access | All refused |
| Sending `officeId`, `id` or `members` when creating or editing a case; making yourself admin through a password change | case owner, colleague | Ignored |
| Prototype pollution (`__proto__`, `constructor.prototype`) | case owner | No effect |
| Malformed JSON, a 3 MB body, deeply nested JSON, a malformed session cookie | case owner | Refused with 4xx; no stack traces. **The malformed cookie returned 500: fixed.** |
| Uploading HTML with a script, SVG with `onload`, a `../../` filename, and a formula as a filename | case owner | Stored under a safe name inside the data folder. Downloads are attachments, with `nosniff` and now a sandbox policy. The HTML report escapes the content. No formula injection in CSV exports. |
| Session cookie flags, reuse after logout, session fixation | any | HttpOnly and SameSite=Strict; dead after logout; a cookie chosen by an attacker is never adopted |
| Cross-site requests (`Origin` or `Sec-Fetch-Site` from another site), CORS | any | Refused; no CORS headers |
| Username enumeration through sign-in errors | nobody | The same message for real and unknown usernames |
| Password guessing | nobody | 5 failures pause the username for 1 minute (whether or not it exists); 5 wrong passwords lock a real account for 15 minutes |
| Weak passwords (`password1234`, `summer2026!!`, containing the username) | any | **Accepted before: fixed**, now refused |
| Audit log integrity on a fresh instance | admin | The chain verifies; tampering tests are in `test/history.test.js` |

The automated tests (`npm test`, 212 passing) also cover forgery protection, case access, the audit chain, upload limits, XSS sinks in the web code, and prompt-injection handling.

**What this test does not cover:**
- the deployment (TLS, proxy, operating system, network);
- denial of service at volume;
- the browser beyond the content policy;
- source-code review by a second person;
- social engineering.

Those belong to the independent test below.

## 2. Changes made in this assessment

| Change | Where |
|---|---|
| Content-Security-Policy on the app: scripts only from Nyaya itself, no plugins, no framing, no form posts elsewhere. Strict policy plus sandbox on the HTML report; sandbox on every download and export. | `server/index.js` |
| `Cache-Control: no-store` on all API responses | `server/index.js` |
| `Permissions-Policy`, `Cross-Origin-Opener-Policy`, `Cross-Origin-Resource-Policy`; HSTS when served over HTTPS | `server/index.js` |
| `NYAYA_TRUST_PROXY` and `NYAYA_SECURE_COOKIES` replace blind trust of `X-Forwarded-Proto` | `server/index.js`, `server/auth.js` |
| Sessions end after 30 minutes without activity (`NYAYA_IDLE_MINUTES` can shorten it) | `server/auth.js` |
| Sign-in warning banner (system use notification); an agency sets its approved wording in `NYAYA_SIGNIN_NOTICE` | `server/index.js`, `web/src/Account.jsx` |
| `/api/status` shows only the banner before sign-in | `server/index.js` |
| Password screening (NIST SP 800-63B style): 12–256 characters; common passwords, common words with digits added, sequences, repeated characters and the person's own name or username are refused; `NYAYA_PASSWORD_BLOCKLIST` loads a breached-password list | `server/auth.js` |
| A malformed session cookie no longer crashes requests | `server/auth.js` |
| `npm run pentest` | `security/pentest.mjs` |

## 3. CJIS Security Policy

Prosecution offices handle Criminal Justice Information (CJI), so the FBI CJIS Security Policy applies. In California, the CJIS Systems Agency is the California DOJ, and CLETS policies also apply. This check is written against the policy's control areas as of v5.9.5/v6.0. Confirm against the version your CSA enforces.

Key: ✅ in the app · 🟡 partly · ❌ gap in the app · 🏢 the agency or host's responsibility. Statuses updated after the later work on 13 December 2026 (§8, §9 and the CI and incident-response work); none remain 🟡 or ❌ in the app.

| Area | Requirement (paraphrased) | Status |
|---|---|---|
| Identification & authentication | Unique accounts for each person | ✅ No shared accounts; demo accounts must be removed before real use (the app supports this) |
| | **Multi-factor authentication** for access to CJI (audited since October 2024) | ✅ Authenticator-app codes (TOTP, RFC 6238), required by default for real offices; recovery codes; administrator reset. SSO (SAML/OIDC) with the agency's identity provider is still the better long-term answer, for offboarding and phishing-resistant keys |
| | Password rules: minimum length, screened against common or compromised lists, no forced composition or periodic change | ✅ 12+ characters with screening; add a breached list via `NYAYA_PASSWORD_BLOCKLIST` |
| | Lock after at most 5 failed attempts for at least 10 minutes | ✅ 5 attempts, 15 minutes, plus a username pause |
| Access control | Least privilege; access by need to know | ✅ Office isolation, per-case members (edit or view), admin-only office functions, attorney-only decisions |
| | Session lock after at most 30 minutes idle | ✅ 30 minutes (server-side) |
| | System use notification before access | ✅ Banner; set the agency's approved text |
| | Account management: disable inactive accounts, periodic access review | ✅ Accounts unused for 90 days are disabled automatically; an exportable access review that an administrator confirms; at most N sessions per person (`NYAYA_MAX_SESSIONS`) |
| Audit & accountability | Log sign-ins (successful and failed), password and permission changes, access to and changes of records | ✅ Hash-chained, attributed, before/after values |
| | Protect logs from change | ✅ Hash chain, checked hourly, plus an external checkpoint. The store refuses any change or deletion of an entry. Continuous copy to the agency's SIEM or log server over syslog (TLS) or a file (`NYAYA_SYSLOG`, `NYAYA_AUDIT_EXPORT_FILE`) |
| | Keep logs at least 1 year | ✅ Audit entries are never deleted, including when a case is disposed of (tested). 🏢 The agency keeps the off-system copy at least 1 year |
| System & communications protection | Encryption in transit | 🏢 Run behind TLS 1.2+ (reverse proxy); set `NYAYA_TRUST_PROXY` and `NYAYA_SECURE_COOKIES=1`; HSTS is sent automatically |
| | Encryption at rest | ✅ AES-256-GCM for every record and file. FIPS mode (`NYAYA_FIPS=1`, on under the CJIS profile) and PBKDF2-HMAC-SHA-256 password hashing. 🏢 Run on a Node build with a FIPS 140-validated OpenSSL provider |
| | Key management | ✅ Key from a key manager or HSM (`NYAYA_DATA_KEY_COMMAND`) or a file outside the data folder; the CJIS profile refuses a key in the data folder; `npm run rotate-key` re-encrypts everything. 🏢 Operate the key manager |
| Third parties | Anyone processing or storing CJI signs the CJIS Security Addendum; personnel screened | ✅ Claude and hosted transcription are off per office unless an administrator allows outside services, and off by default under the CJIS profile. 🏢 Only allow them through a route covered by the agency's CJIS agreement |
| Media & retention | Secure disposal | ✅ Retention with legal hold and attributed disposal |
| Configuration management | Hardened, documented configuration; change control | ✅ Security headers, no framework banner. CI on every change runs `npm audit`, the tests, the web build and the pentest (`.github/workflows/security-checks.yml`) |
| Incident response, contingency | Plans, backups, restore tests | ✅ Scheduled encrypted backups, each restore-tested; `npm run restore`; security alerts. Plan template: `docs/incident-response-plan.md`. 🏢 Complete, approve and exercise the plan |
| Personnel, training, physical | Fingerprint background checks, security awareness training, secure facilities | 🏢 Agency and vendor staff with access to CJI |
| Formal audits | CSA audit, independent penetration test | 🏢 Commission an independent pentest before go-live and yearly |

## 4. NIST SP 800-53 (moderate), beyond CJIS

Government buyers, and cloud hosting under FedRAMP or StateRAMP, will ask for these.

| Control | Status |
|---|---|
| AC-7 failed sign-in handling, AC-8 use notification, AC-11/12 session lock and end | ✅ |
| AC-2(3) disable inactive accounts | ✅ after 90 days (`NYAYA_INACTIVE_DAYS`) |
| AC-10 concurrent session limit | ✅ `NYAYA_MAX_SESSIONS` (3 under the CJIS profile); admins can also see and end sessions |
| AU-6 review and alerting (e.g. many failed sign-ins) | ✅ Alerts to a webhook and the audit log; forwarding to a SIEM |
| IA-2(1)(2) MFA | ✅ TOTP, or multi-factor at the identity provider through single sign-on. 🏢 Switch on per office and enrol everyone |
| SC-8 TLS, SC-13 FIPS cryptography, SC-12 key management | ✅ in the app (HTTPS with TLS 1.2+, FIPS mode, external key). 🏢 Certificate, FIPS build, key manager |
| SC-28 encryption at rest | ✅ AES-256-GCM; FIPS module in deployment |
| SI-10 input validation, SI-11 error handling | ✅ checked by tests and the pentest |
| RA-5 vulnerability scanning | ✅ `npm audit` and the pentest in CI on every change |
| CM-7 least functionality | ✅ Claude limited per feature; nothing external loaded by the browser |

## 5. Law firms (Nyaya Professional)

| Duty | Status |
|---|---|
| ABA Model Rule 1.6(c) and California Bus. & Prof. Code §6068(e): reasonable efforts to prevent unauthorized disclosure | ✅ Office isolation, encryption, case-level access, audit |
| ABA Formal Opinion 477R: securing client communications | ✅ App side; 🏢 TLS in deployment |
| ABA Formal Opinion 483: breach monitoring and notification | ✅ Alerts, audit trail and a response plan template (`docs/incident-response-plan.md`). 🏢 The firm completes and approves the plan |
| ABA Formal Opinion 512 (2024): generative AI. Confidentiality, competence, verification, client consent where needed | ✅ Claude off per feature; every claim cites the record and is checked; drafts are attributed and human-approved. 🏢 The firm decides on consent and checks the AI provider's data terms |
| Vendor due diligence (firms usually ask for SOC 2 Type II) | 🏢 Needs an audit of the hosting and operations |

## 6. Recommended order of work

1. ~~**Multi-factor authentication.**~~ TOTP done (§7). Next: **SSO (SAML/OIDC)**, which also gives phishing-resistant keys (FIDO2) and central offboarding.
2. **Inactive-account disable** and an **access-review export**.
3. **Audit log off-system:** forward each entry to syslog or a SIEM; protect audit entries younger than 1 year from disposal; alert on lockouts and repeated failures.
4. **FIPS mode:** PBKDF2 for passwords; run on a FIPS-validated OpenSSL; document it.
5. **Key from a KMS or HSM**, and key rotation.
6. **Scheduled encrypted backups** with a restore test.
7. **CI:** `npm audit`, `npm test` and `npm run pentest` on every change.
8. **Deployment guide:** TLS proxy, hosting in a CJIS-approved government cloud, the environment settings in `.env.example`.
9. **Independent penetration test** and the CSA's review before any real CJI goes in.

## 7. Addendum: two-step sign-in (added 2026-12-13)

**How it works**
- Authenticator-app codes (TOTP, RFC 6238): 6 digits, 30-second steps, one step of clock drift allowed either way. Each code works once.
- Sign-in has two steps. A correct password returns only a short-lived ticket (5 minutes, kept in memory, 5 tries). There is no session cookie until the code is right.
- Wrong codes count toward the same lockout as wrong passwords: 5 failures lock the account for 15 minutes.
- 10 single-use recovery codes are shown once. Only their hashes are stored. Using one is recorded in the audit log.
- The secret is stored in the encrypted store. It never appears in any response, and the tests and pentest check this.

**Who must use it**
- Real offices require it by default. Demo offices do not, unless an administrator turns it on.
- An administrator can require it under Office rules. `NYAYA_REQUIRE_MFA=1` forces it everywhere, and then it cannot be switched off in the app.
- **Enforced on the server.** Someone who must set it up, or must replace a temporary password, can reach only that setup. Every other API call returns 403.

**Administration**
- If a phone is lost, the administrator resets two-step sign-in. That signs the person out, and they set it up again at their next sign-in. Administrators cannot reset their own.
- Turning two-step sign-in on, or changing a password, ends the person's other sessions.
- These events go to the audit log: turned on, turned off, recovery codes replaced or used, reset by an administrator, and password accepted while waiting for the code.

**Testing**
- `test/mfa.test.js` covers:
  - the RFC test values;
  - password alone is refused;
  - the ticket is not a session;
  - replay and recovery-code reuse;
  - lockout after 5 wrong codes;
  - the office requirement and gate;
  - administrator reset;
  - the temporary-password gate;
  - no secrets in responses.
- `npm run pentest` attacks the two-step sign-in in four ways: the ticket used as a cookie, an altered ticket, guessing codes, and access with a temporary password. It also scans responses for secrets. **Results:** no findings apart from the expected LOW finding for HSTS over HTTP.

**Still open**
- Phishing-resistant authentication (FIDO2/WebAuthn) and SSO.
- An alert to a SIEM on lockouts.
- Pending-sign-in tickets live in memory, which is fine for a single server. Several servers would need a shared store.

## 8. Addendum: deployment controls (added 2026-12-13)

The remaining technical blockers are now supported in the software. Each is switched on in the deployment and shown on the **Compliance** tab. With `NYAYA_COMPLIANCE=cjis`, the server refuses to start until the mandatory ones are in place.

| Former blocker | Now |
|---|---|
| FIPS 140 cryptography | FIPS mode (`NYAYA_FIPS=1`); passwords stored with PBKDF2-SHA256 under FIPS. Needs a Node.js on a FIPS-validated OpenSSL. |
| Key outside the data folder | `NYAYA_DATA_KEY_COMMAND` (key manager or HSM) or `NYAYA_DATA_KEY_FILE`; `npm run rotate-key`. |
| TLS deployment | Built-in HTTPS (TLS 1.2+, AES-GCM only), HTTP redirect, or a TLS proxy. |
| Outside AI without an addendum | Off under the CJIS profile until approved; per-office switch. |
| Audit log off-system, 1 year | Syslog (TLS) to a SIEM and/or a write-once file, with no gaps. |
| Alerting | Webhook and audit alerts for lockouts, failed-sign-in bursts, resets and failures. |
| Inactive accounts, access review | Automatic disable after 90 days; CSV review with yearly confirmation. |
| Backups with a restore test | Scheduled, verified backups; `npm run restore`. |

**Testing**
- `test/compliance-unit.test.js` and `test/compliance-server.test.js`: 13 tests, including real HTTPS, a syslog receiver, an alert webhook, a restore and the CJIS start-up refusal.
- Full suite: 231 pass, 1 skipped.
- Pentest: only the expected LOW finding (no HSTS over plain HTTP).

**What remains** is organisational: agreements, screening, training, the incident response plan, an independent penetration test and the CSA audit. Recommended software additions are SSO with phishing-resistant authenticators and malware scanning of uploads. See `docs/compliance-implementation-plan.md`.

## 9. Addendum: single sign-on and virus scanning (added 2026-12-13)

**Single sign-on (IA-2, IA-8)**
- Uses OpenID Connect: the authorization code flow with PKCE, state and nonce. The ID token is fully verified, and only RS256, PS256 or ES256 signatures are accepted.
- Multi-factor done at the identity provider satisfies Nyaya's two-step requirement.
- Each account is bound to the provider's stable subject id, so a reassigned email address cannot take over an account.
- An office can turn on "single sign-on only". Administrators keep password plus two-step sign-in as the way in if the provider is down.
- The tests (`test/sso-scan.test.js`) use a fake identity provider that signs real tokens. Refused cases:
  - wrong audience, issuer or nonce;
  - expired, future-dated or subject-less tokens;
  - a forged signature, an unknown key, `alg: none` and HS256;
  - a missing or forged state;
  - a replayed callback;
  - a subject linked to someone else.

**Virus scanning (SI-3)**
- Every upload route scans with ClamAV (INSTREAM) or a command-line scanner such as Microsoft Defender before anything is stored.
- A threat refuses the whole upload, is audited and raises an alert.
- If the scanner is unreachable, uploads are refused (fail closed).
- The CJIS profile requires a scanner before the server starts.

**Results**
- 239 tests: 238 pass, 1 skipped (needs an API key).
- Pentest: only the expected LOW finding (no HSTS over HTTP).
