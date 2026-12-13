# Nyaya — pilot prototype

Source-traceable case and evidence intelligence for prosecution offices (**Nyaya Prosecution**) and law firms (**Nyaya Professional**), built on one shared case model.

This build follows the R&D strategy report's recommendation: rather than "a better legal ChatGPT", it is the narrow P0 slice where **every factual proposition links to the exact source passage**, conflicting accounts stay visible, and decisions stay with a named human.

## Run it

Requires Node 22.13+ (it uses the SQLite built into Node).

```powershell
npm install
npm run build
npm start
```

Open http://localhost:8787. On first start the server seeds two **fictional** demo cases (*People v. Hale*, a burglary prosecution, and *Ramirez v. Northfield Logistics*, an employment retaliation matter). Sign in with one of the demo accounts below. An administrator of a demo office can use **Reset demo data** on the home page to restore everything.

### Demo accounts

Local test accounts for the fictional demo cases only. Password for all: `nyaya-demo-2026`. The sign-in page lists them while demo offices exist.

| Office | Username | Person | Notes |
|---|---|---|---|
| Riverbend County District Attorney (demo) | `jwhitfield` | J. Whitfield, Supervising DDA | Office administrator; reviews drafts |
| | `amendoza` | A. Mendoza, Deputy District Attorney | Can edit *People v. Hale* |
| | `sliu`, `tbrooks` | DA Investigator, Paralegal | Can edit *People v. Hale* |
| | `kdavis` | K. Davis, Deputy District Attorney | Same office, not on the case: cannot see it |
| Okonkwo & Chen LLP (demo) | `rokonkwo` | R. Okonkwo, Partner | Office administrator |
| | `mchen` | M. Chen, Associate | Can edit *Ramirez* |
| | `dpatel` | D. Patel, Paralegal | View only on *Ramirez* |

### Setting up a real office

With the server stopped:

```
npm run setup -- --office "Riverbend County District Attorney" --admin jsmith --name "J. Smith" --role "Chief Deputy DA" --remove-demo
```

This creates the office and its first administrator, prints a temporary password once (it must be changed at first sign-in), and with `--remove-demo` deletes the demo offices, their accounts and cases. An administrator of a real office can also remove the demo offices later under **Office administration → Office rules**. On an empty data folder, running setup first means no demo data is ever created.

### Security settings

| Variable | What it does |
|---|---|
| `NYAYA_DATA_KEY` | 32-byte key (64 hex characters or base64) that encrypts every record and evidence file. Keep it in a secrets manager. Without it, a key file `data/nyaya.key` is created, which protects copies of the database but not a copy of the whole data folder. |
| `NYAYA_ANCHOR_DIR` | Folder for automatic audit checkpoints (hourly and at start-up). Point it at storage the Nyaya server cannot rewrite: a write-once bucket or another machine's share. Every integrity check compares the log with all of them. |
| `NYAYA_TRANSCRIBE_URL` | Speech-to-text service for audio and video, using the common OpenAI-compatible `/audio/transcriptions` API. A self-hosted Whisper server (faster-whisper-server, whisper.cpp, LocalAI) keeps recordings inside your network. Optional: `NYAYA_TRANSCRIBE_KEY` (bearer token) and `NYAYA_TRANSCRIBE_MODEL` (default `whisper-1`). |

Data from an earlier version (`data/db.json`) is imported into the encrypted database on first start and given the demo offices; the plaintext file is renamed `db.json.migrated`. Delete it once you have checked the data.

Set `NYAYA_DATA_DIR` to keep data somewhere other than `data/` (useful for tests).

For development with hot reload: `npm run dev` (UI on http://localhost:5173, API on 8787).

Tests: `npm test` (unit tests plus end-to-end API tests, signed in as the demo accounts, on a temporary data folder in offline mode).

### Enabling Claude

Without credentials the app runs in **offline mode**: Ask Nyaya returns the most relevant source passages verbatim, and extraction uses simple time/date heuristics. To enable Claude analysis, set a key and restart:

```powershell
$env:ANTHROPIC_API_KEY = "sk-ant-..."
npm start
```

Model: `claude-opus-5-5` (override with `NYAYA_MODEL`). Requests use structured JSON output, prompt caching on the case record, and server-side refusal fallbacks (`fallbacks: "default"`). Set `NYAYA_OFFLINE=1` to force offline mode.

## What is in it

| Report P0 item | Where |
|---|---|
| Matter / case workspace | Home, case overview, deadlines, team |
| Ingestion manifest and source integrity | **Evidence** — SHA-256 per file, duplicates, failed, unsupported and empty files are all listed with the reason. Expected-vs-received reconciliation. Originals preserved by hash. |
| Source-linked document Q&A | **Ask Nyaya** — each sentence is labelled fact / inference / gap, every cited passage ID is validated against the record, and uncited "facts" are shown as **Unsupported**. Abstains when the record doesn't answer. |
| Review tables | **Review tables** — one row per source, one question per column (e.g. times stated, suspect description, identification, vantage, property), every answer cited to its passage. Differences between accounts line up in the same column, and any two cells can be sent to Contradictions. Cells are extracted once and cached with the source hash: a new source or a new column fills only its own cells, an edited question re-asks only that column, and reviewed cells are never silently overwritten (they are marked out of date instead). CSV export. |
| Evidence / issue matrix | **Elements matrix** — supporting, contrary, missing, open questions per element or issue |
| Chronology with uncertainty | **Timeline** — a canvas view with one lane per source: each source's stated time is plotted against the event, so disagreements show as red threads with the size of the gap (e.g. +7 min, +28d). Approximate or unplaceable statements are drawn hollow. A list view is one click away. |
| Visual case analysis | **Investigation board** — people, events, sources and conflicts pinned to a board and joined by thread, all derived from the case model. Drag cards, pull the red knob onto another card to tie your own labelled thread, double-click for a sticky note. Selecting a card fades everything not connected to it. Layout, notes and threads are saved with the case; adding or removing notes and threads is audited. |
| Manual review states and audit | **Assertion ledger** (accept / edit / flag / reject with reasons and history) and an append-only **Audit log** with before/after state, AI mode and model |
| Exportable work product | Case report (HTML, printable, only reviewed propositions, quoted source appendix), ledger CSV, manifest CSV |
| P1: contradiction review | **Contradictions** — categorised (direct conflict, changed recollection, omission, non-comparable time…), reviewer disposition with rationale |
| P1: disclosure review queue | **Disclosure review** (prosecution) — anyone can queue material, only attorney roles can record a decision, a rationale is mandatory, production IDs are logged |
| Report §9.2 #7: adversarial review | **Challenge review** — alternative explanations, facts that don't fit, assumptions, missing evidence, next questions. Never a verdict. |
| Work product: drafts | **Drafts** (Work product) — memos, statements of facts and disclosure letters built from *reviewed* assertions, events, issues and contradictions. Every factual sentence carries `[[passage-id]]` citations; legal authority is never filled in, only marked `[AUTHORITY NEEDED]`. **Cite check** tests every sentence against the record (uncited, unresolved, rejected or unreviewed basis, open conflicts, unverified legal authority). Every save is an immutable revision with who/role/when; any two revisions can be compared and any one restored (as a new revision). AI rewrites (Claude) are suggestions with a word diff, accepted or rejected by a person. Only attorney roles can mark a document final, and not while placeholders or citation problems remain. Word (.docx) export with a quoted-source appendix. See `docs/work-product-phase1.md`. |
| Drafting anything | **New draft → Describe what you need**: instructions, format (memo, letter, email, brief, outline, declaration, or a precedent's structure), tone, length, jurisdiction; **Improve instructions** sharpens rough instructions and asks what's missing. Built-in template packs for prosecutors (charging memo, probable cause declaration, opposition to suppression, motion in limine, sentencing and declination memos, victim letter, disclosure letter) and law firms (fact memo, demand letter, client update, deposition outline, mediation brief). Reviewed review-table cells can feed a draft. AI rewrites work on a whole section or a selected passage, with follow-up requests before accepting. |
| Office library | Office-wide **templates** (sections drafted from the record, left for the attorney, or fixed office wording that is locked in every draft) that an attorney or supervisor must approve, and that go back for approval when edited; templates can be imported from an existing Word/PDF/text form. **Precedents** (past filings and letters) shape a draft's structure and style; facts never come from a precedent. |
| Incoming documents | A defense motion, opposing brief or demand letter (upload or paste) is checked claim by claim against the record: supported, partly supported, contradicted, not in the record, with passages; legal authority and argument are listed for a person to verify. People review each claim (kept across re-checks), and Nyaya builds a cited **response outline** as a new draft. |
| Change history and restore | Every element, timeline event, contradiction review, disclosure decision, assertion, review table and the case details has a **History** button: who changed it, when, and the old and new values. "Restore previous values" puts back what a change replaced, as a new recorded change with an optional reason; only attorneys can restore a disclosure decision. Review tables are archived, never deleted. The audit log is hash-chained: **Check integrity** on the Audit log page detects any entry changed, inserted or removed outside Nyaya. |

Click any **¶ citation chip** anywhere to open the source viewer at that passage. From a passage you can create an assertion, link it to an element, attach it to a timeline event, or queue it for disclosure review.

## Guardrails built in

- Nyaya only uses the case record; it does not cite legal authority from memory.
- It never assesses guilt or liability, recommends charges, pleas or settlement, or makes disclosure determinations. The system prompt forbids it, and the disclosure endpoint enforces attorney-only decisions on the server.
- AI output enters the ledger as *unreviewed*; only accepted or edited propositions reach exported work product.

## Security and records

- **Sessions.** Administrators see who is signed in, on which device, and can sign anyone out on one device or everywhere.
- **Sign-in.** Accounts are created by an office administrator with a temporary password the person must change (at least 12 characters). Passwords are stored as scrypt hashes. Sessions are HttpOnly, SameSite=Strict cookies that end after 12 hours or 2 hours idle. Five wrong passwords lock an account for 15 minutes. Changes need an `X-Requested-With` header, which blocks cross-site request forgery. Every sign-in, failure, lockout and account change is audited.
- **Offices and cases.** Each office is a separate tenant: its cases, templates, precedents, people and office audit log are invisible to other offices. Within an office, only a case's members (with *edit* or *view only* access) and the office's administrators can open it. Records outside a person's reach are reported as not found.
- **Roles.** An administrator sets each person's role. Attorney roles record disclosure decisions, mark drafts final and approve templates; nobody can change their own role.
- **Encryption at rest.** Records live in SQLite (`data/nyaya.db`); each record and each evidence file is encrypted with AES-256-GCM.
- **Draft approval.** With the office rule on (default), a draft is final only after a supervisor or another attorney, not its author or the person who sent it, approves that exact revision. Any later edit needs approving again.
- **Retention and legal hold.** Closing a case starts its retention period (7 years by default, set per office). An administrator can dispose of a closed case past retention that is not on legal hold: its evidence and work are deleted; the case record, audit log and a list of deleted files with fingerprints remain. Nothing is deleted automatically.
- **Tamper-evident audit log**, with downloadable checkpoints and optional automatic anchoring (`NYAYA_ANCHOR_DIR`).

## Still not production-ready

- **Single server.** SQLite with an in-memory working set suits one server and a modest number of cases. Many offices on several servers need a database server (PostgreSQL) and key management service (KMS) for the encryption key.
- **No single sign-on or two-factor authentication.** Most offices will want sign-in through their identity provider (Azure AD / Entra ID, Okta) with multi-factor authentication. Which provider is the office's decision; the session and access model above stays the same.
- **Retention periods are a setting, not legal advice.** Agree them with the office's records officer and the rules that apply (for example CJIS and state records schedules).
- **Not yet assessed** for CJIS Security Policy compliance or by an independent security review.
- **Scans, photos and recordings** get text only when a person asks: **Read with Claude** (scans and photos; needs Claude), **Transcribe** (needs `NYAYA_TRANSCRIBE_URL`), or **Add transcript** (typed or from a transcription firm; timecodes and speakers recognised). The text is labelled as machine-read or added by a person, existing text is never replaced, and every addition is audited. Machine transcripts do not identify speakers; TIFF and HEIC photos must be converted before Claude can read them.
- Demo offices and accounts must be removed before real use (`npm run setup -- --remove-demo`, or Office administration).
## Layout

```
server/
  index.js    Express API + static hosting
  store.js    encrypted SQLite store and hash-chained audit log
  auth.js     sign-in, sessions and access checks
  offices.js  creating offices, removing demo offices
  setup.js    command-line setup (npm run setup)
  transcribe.js  speech-to-text service connector
  ingest.js   hashing, dedupe, PDF/DOCX/text extraction, passage splitting
  search.js   BM25 retrieval
  ai.js       Claude (structured output, citation validation) + offline fallbacks
  export.js   case report HTML and CSV
  seed.js     fictional demo cases
web/src/
  App.jsx, SourceDrawer.jsx, ui.jsx, views/*.jsx, styles.css
  views/Board.jsx     investigation board (pan/zoom canvas, threads, notes)
  views/Timeline.jsx  canvas timeline with per-source lanes, and list view
  views/Tables.jsx    review tables
server/tables.js      review table templates, row selection and staleness rules
```

The UI uses Newsreader (headings), Inter (interface) and JetBrains Mono (IDs), bundled through Fontsource so nothing loads from a CDN, and lucide icons. Light and dark themes are toggled from the sidebar.
