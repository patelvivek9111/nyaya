# Nyaya roadmap

Last updated 22 December 2026.

## Now: a pilot with one or two private firms

Government waits: it needs a CJIS assessment and an outside penetration test.

- **Hosting:** choose a server and run the restore drill in [deployment.md](deployment.md) on it.
- **Pilot terms:** a lawyer reviews [pilot-terms.md](pilot-terms.md) and writes section 10.
- **Independent score:** a lawyer fills in the review sheet of 20 contradiction findings (kept out of git).
- **Per-person comparison:** built and rehearsed; one Claude run of about $3 shows whether it finds more. Only with an agreed limit.

## Done

- Real-case benchmark, one public case (`realbench/README.md`): questions 15 of 16 at first, search fixed since; contradiction scan rebuilt, reached 3 of 4 known conflicts, still misses many. Timeline step not run (about $30).
- Deployment with HTTPS, checked backups and a tested restore; user guide; likely cost and spending limits in the app; new-user walkthrough fixes.
- Large-case test (`npm run perf:large`, results in `perf/README.md`), with fixes: per-person request limit, "Extract from all new", sources hidden on big boards.
- SAML sign-in and SCIM accounts (tested in-house only).
- People records, accessibility pass (WCAG 2.2 AA), person photos.

## Later for the benchmark

- Two to four more public cases, and keys checked by two people. Leave out cases involving minors, sexual offences or protected witnesses.
- **Plain-Claude baseline:** the same documents and questions given straight to Claude, to show what Nyaya's pipeline adds.
- Offline benchmark on every push (waiting on Arjun).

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
