# Nyaya roadmap

Last updated 19 December 2026.

## Priority: prove the core product on real-world material

Features and security work matter only if Nyaya's core work holds up on real cases: building a timeline from the sources, finding where accounts conflict, filling review tables and answering questions with citations. That comes first.

1. **Real-world benchmark pilot** (in progress)
   - 3–5 public cases where a lawyer, prosecutor or judge has already written what the record shows, so the answer key is not written by the Nyaya team.
   - Kept in its own folder, separate from Arjun's fictional cases. Agree the format and folder with Arjun.
   - Real documents stay out of git: the repo keeps a list of where each one is published, its sha256 fingerprint and a download script.
   - Keys checked by two people where possible (law students or clinics), and locked (fingerprinted) before any Claude run.
   - Offline dry runs until every quote resolves and scoring works.
   - Claude runs only at the end: one case first, after the cost estimate is shown and approved. Repeat runs (for spread) only if the budget allows.
   - Leave out cases involving minors, sexual offences or protected witnesses.
2. **Plain-Claude baseline:** the same documents and questions given straight to Claude, to show what Nyaya's pipeline adds.
3. **Benchmark in CI:** offline benchmark on every push (waiting on Arjun).

## Done

- Large-case test (`npm run perf:large`, results in `perf/README.md`), with fixes: per-person request limit, "Extract from all new", sources hidden on big boards.
- SAML sign-in and SCIM accounts (tested in-house only).
- People records, accessibility pass (WCAG 2.2 AA), person photos.

## Paused

- **Okta test of SAML and SCIM.** Okta developer account exists and `cloudflared` is installed. Resuming needs a new throwaway server and tunnel, so the Okta app uses the new address.

## Next, after the benchmark

Free, no Claude tokens, needs nobody else:

1. Per-case encryption keys (destroying a disposed case's key makes its data unrecoverable, even from backups).
2. Board layout for big cases (group the long row of events by hour or by person).
3. CJI labels: mark Criminal Justice Information, show a banner, block export and outside AI unless allowed.
4. SAML single logout.

Housekeeping:

- Update the Claude Doc report with SAML, SCIM and the large-case results.
- Get PR #9 to Arjun so his `main` gets this work.

## Later

- Import from prosecution case management systems and phone extraction reports (Cellebrite).
- Disclosure log for Brady obligations, with dated cover letters.
- Court-ready exhibit lists and witness binders.
- Independent penetration test by an outside firm (needs budget).
- Real Microsoft Entra ID test.
