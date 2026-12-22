# Real-case benchmark

`bench/` tests Nyaya on fictional cases written for it. This folder tests it on
a **real, released case file**, the way an office would get it: hundreds of
pages of scanned and typed PDFs, interview transcripts, dispatch logs and video.
The answer key is drawn from the investigating agency's own written findings,
which are held out of the record Nyaya sees.

```
node realbench/run.mjs --case oneil-0470-17 --record <exhibit folder> --media <video folder> --data <kept folder> [--dry-run] [--stages ask,scan,extract] [--max-usd N]
```

Documents are never committed. Each case folder has `sources.md` (where to
download every file, with sizes and fingerprints), the exhibit split, and
`key.json`. Results are written to `realbench/results/`.

## Case 1: Keita O'Neil, SF DPA 0470-17

San Francisco police shot and killed Keita O'Neil on 1 December 2017 at the end
of a pursuit, on the recruit officer's fourth day of field training. The
Department of Police Accountability released its full file under Penal Code
§ 832.7.

| | |
|---|---|
| Released | 4 PDFs (1,643 pages, 449 MB) and 2 videos (102 MB) |
| Record given to Nyaya | 25 exhibits and 2 videos: 4,735 passages, about 284,000 words |
| Held out (answer key) | DPA Sustained Case Report, allegation forms, investigator work log, Complaint Summary Report |
| Left out (not evidence) | FTO slide deck, POST course guide, training records |
| Scans | Part C (372 pages) read with RapidOCR, free and local |
| Video | transcribed through a local faster-whisper service |
| Key | 16 questions (3 hard), 2 the record cannot answer, 4 contradictions, 6 timeline events. Drafted by Claude from the exhibits; not yet reviewed by a lawyer |

### Results, 19 Dec 2026

| Run | Questions right and cited | Declined correctly | Contradictions | Timeline | Cost |
|---|---|---|---|---|---|
| Offline (no AI), 24 exhibits | 11/16 | 1/2 | 0/4 | 2/6 | $0 |
| Offline (no AI), all 25 exhibits | 6/16 | 1/2 | 0/4 | 2/6 | $0 |
| Claude Opus 5.5 | **not finished**: the API account ran out of credit after 4 of 25 exhibits | | | | $3.73 (+ about $1 in a first run stopped to fix a bug) |

The Claude run extracted 512 claims and 123 events from the first four
exhibits (dispatch log, unit history, 40-page incident report, General Orders).
Spot checks show specific, attributed claims with correct times (the 10:30
call, O'Neil pronounced dead at 11:12, the gun passing to CSI at 11:39). Claude
also noted where the dispatch log's text is garbled. It missed the 10:35
"no weapons seen" broadcast, the 10:41 downgrade and the 10:43 shooting,
because the PDF's text separates those comments from their times.

### Questions step, 22 Dec 2026 (Claude Opus 5.5, all 25 exhibits)

| | Automatic score | After reading every answer |
|---|---|---|
| Right and cited | 16/16 | **15/16** |
| Declined when the record has no answer | 2/2 | 2/2 |
| Cost | $7.26, 5.6 minutes | |

The same person (Claude) wrote the key and read the answers; no lawyer has.

- **q16 is wrong.** Nyaya said Goldsborough's own statement identifying the
  officers is not in the record. It is ("I saw their faces. I knew it was
  them", exhibit 07 p. 19). The scorer passed the answer on the word
  "windshield".
- **Cause: passage selection.** That page was not among the 400 passages sent.
  The pre-flight had said it was, because it accepts any passage matching a
  loose keyword: its "16 of 16 shown" overstated what Claude would see.
- **q1 is right but incomplete.** It gives 10:30 to 10:31 and says the exact
  time is not shown. The log has 10:30:12, on pages that were also not sent.
- Quotes: all 20 checked are really in the record. No factual sentence lacks a
  citation. Two sentences show a raw "[citation removed: not verified]".
- Mean citation precision is 0.63 against the key's short list of expected
  exhibits; citing another relevant exhibit lowers it.

Contradictions and the timeline were not run in this step.

### Search fix, 22 Dec 2026

On a record over 400 passages, Claude now first writes 6 to 10 searches in the
documents' likely words and names the likeliest documents (about 1 cent). The
selection gives each search equal room, counts a document's name, brings the
passage on either side of a hit, and keeps a few passages of every document.
Claude is told how much of the record it was shown and must say "not found in
the passages searched", never "not in the record".

`search-test.mjs` asks 24 new questions (`search.json`) written from randomly
sampled pages in different words; the exact answering page must be selected.

| | Old search | New search |
|---|---|---|
| 12 questions used while tuning | 6 | 10 |
| 12 held-out questions, run once | 5 | **10** |

Still missed: s5, s13, s20, s24; the old search did find s20 and s24. If the
planning call fails, selection is about as good as the old search (13 of 24).

Asked again with the fix: q16 is now right (it quotes Goldsborough, and adds
that Valderrama could not see their faces), q1 gives 10:30:12, and a1 still
declines. The other 15 answers are from the first run. Because q1 and q16 were
known failures while fixing, 16/16 after the fix is not an independent score.
q16's key was tightened so that the wrong answer would now fail.

### Contradiction scan redesign, 22 Dec 2026

The old scan sent a large case group by group. For two of the four known
conflicts (x1, x4) both sides were never in the same call, so it could not find
them. A case over 400 passages is now compared in three steps: each document is
read once and its claims noted; all notes are compared together; each candidate
is checked against the actual passages. Notes are kept, so a retry or a later
scan reads only new documents.

Pilot on four exhibits (01, 06, 07, 08), $1.91: 29 main findings and 21 minor.

| Known conflict | Automatic score | Read by hand |
|---|---|---|
| x1 Code 3 | missed | not testable: Samayoa's interview (05) was not in the pilot |
| x2 Sunnydale | missed | found; cited to the interview where the investigator says the CAD has nothing, not to the CAD itself |
| x3 seeing the officers | missed | found |
| x4 "pretty sure" on the radio | found, wrongly (it matched an unrelated finding) | partly: the radio silence is listed as minor, without the "pretty sure" statement |

This is not an independent score: the exhibits were chosen because they hold
known conflicts. After reading the output, x3's keywords were widened and x4's
tightened, because both had been scored wrongly. x2's were left alone, so the
scorer still counts it as missed. Known weak spots: one discrepancy (whether
Talusan saw O'Neil's hands) was listed twice, and some main findings are slight
(a "gold or tan" against a "gold or dark brown" SUV). After the pilot the limit
on candidate pairs was raised from a fixed 80 to 60-200 by case size; that
change has been run only against the fake Claude.

Full scan, 22 Dec 2026, all 26 documents with text: $8.93, on top of the notes
the pilot had already paid for. It stopped once when the API account ran out of
credit and continued without reading any document twice. It returned 154
findings (43 minor), 148 of them not already listed.

**The full scan by itself has only been shown to find one of the four known
conflicts, x1.** The runner prints 2/4 for the case, but x3 (and x2, by hand)
come from the pilot's list. Of the pilot's 50 findings, at most 6 were found
again, and only 3 of the 148 new ones are between the pilot's own documents.
Which 6 is not stored. x4 is still only the partial, minor item from the pilot,
although both of its statements are in the notes. The weak step is the
comparison: one call had 1,393 notes to compare, and it misses pairs that a
call with 210 notes finds.

What it reports is sound. In 20 randomly chosen new main findings, read against
their passages by Claude, not by a lawyer, all 20 rest on what the passages
say. About 16 are worth an attorney's time; the rest are slight (a paper plate
"red and white" or "red and black"). One quoted phrase in the 148 ("right down
the block", CX-0a0f314a) could not be found in the text. The main list is long:
134 items after both runs, unranked, with some repeats between the runs.

### Comparing step rebuilt, 22 Dec 2026

- Claims are compared in overlapping groups of up to 250 related notes
  (`server/note-groups.js`) instead of all 1,329 usable ones at once. Measured free on the
  saved notes: of 189 findings from the two runs that have a note on each side,
  93% have both in one group (53% for random groups of similar size). Both
  sides of x4 meet. This shows the pairs are put in front of Claude, not that
  Claude reports them. The group settings were chosen on these same findings.
- Findings already listed, and pairs already checked, are not paid for again;
  a repeat run with nothing changed sends nothing. `--rescan` compares again.
- `--max-usd` is now also enforced inside the scan. If money or Claude runs out
  while checking, confirmed findings are kept and the rest continues later.
- Repeats are merged and findings ranked; slight candidates are not checked.

The exact command was rehearsed on a copy of the case with a local stand-in for
Claude: 16 comparisons, no document re-read, stopped at $4.49 under a $5 limit
(assumed answer sizes). `again` in the result lists which known findings the new
comparison reached by itself.

Run once on Claude under a $5 limit: $4.30, nothing read again. The 16 groups
gave 631 pairs, 550 after joining repeats.

| | Result |
|---|---|
| Known conflicts reached without earlier findings | x1, x2 and x3 (3 of 4); the previous full scan had shown only x1 |
| x4 | paired correctly (Talusan "pretty sure" against Valderrama), but not checked before the limit, so **not reported** |
| The previous full scan's 148 findings | 91 reached again |
| The pilot's 50 findings | **only 9 reached again** (4 of its 29 main ones); 12 even when passages up to six apart count |
| Possible conflicts left unchecked | 342 of the 550; checking them would cost roughly $4 to $5 |

"Reached" means Claude paired the same passages again; those pairs were not
checked a second time. The runner's own "2/4" is keyword scoring of the whole
list, including earlier runs, and is not the figure to quote.

So the target set beforehand (the known conflicts and most of the pilot's
findings) was **not met**. A free check of the saved groups shows why: of 36
missed pilot findings with a note on each side, 30 already had both notes in
one group. Claude saw them together and did not list them; almost every group
filled its limit of 40 pairs.

**Added since, not yet run on Claude:** each named person's claims are also
compared with only that person's other claims, across all their interviews
(`groupByPerson`). It covers 10 of those 36, so it should help and will not fix
everything. The 16 mixed comparisons already paid for are reused. Rehearsed on
a copy with the local stand-in: 5 new comparisons, then checks, stopping at
$2.34 under a $3 limit.

**Next evidence needed:** a lawyer's opinion. A review sheet of 20 findings (10
ranked high and 10 medium, drawn at random and in mixed order, ranks not shown)
is made locally in `realbench/review/`, which stays out of git because it quotes
the case file.

### What the real file showed

1. **Large documents failed.** Extraction sent a whole source in one call with
   a 16,000-token answer limit. The 40-page incident report ran out
   (thinking counts toward the limit) and the source failed after being paid
   for. *Fixed:* long sources are read in parts of 25,000 characters with a
   48,000-token budget; the contradiction scan gets 32,000.
2. **Video over 50 MB was refused.** The 77 MB surveillance video could not be
   uploaded. *Fixed:* `NYAYA_MAX_FILE_MB` sets the limit (default still 50).
3. **Video gives Nyaya very little.** The body-camera clip is 50 seconds, most
   of it silent pre-event buffer: 17 words of speech. The surveillance video has
   no sound, so "No text was found." What the videos *show* is not used at all.
4. **More documents, worse retrieval.** Adding the 65,000-word Part C (forms,
   civil complaint, Medical Examiner records) dropped the offline score from
   11/16 to 6/16: the right passage is crowded out. Questions answered by Claude
   use the same passage selection, so this is the main risk to test next.
5. **Cost is about three times the estimate.** Output (thinking plus claims) was
   75% of the bill: about 4.8 output tokens per word of input. Cache writes on
   one-time records cost more than plain input and are never read.
   *Fixed:* extraction, questions and the contradiction scan no longer write
   to the cache.
6. **Extraction is slow.** About two minutes per 25,000 characters, one part
   after another: roughly two hours for this case.
7. **Scanned pages need a better free OCR path.** RapidOCR drops spaces; a word
   splitter restores them. Tesseract would be cleaner but needs an admin
   install.

### Before paying: free checks

```
node realbench/preflight.mjs --case oneil-0470-17 --record <exhibit folder>
```

This loads the record offline (no Claude calls) and checks, for every item in
the key, that its exhibits state it; that none of the held-out findings are in
the record; that the two unanswerable questions are not answered anywhere; and
that, for each question, the passages Nyaya would send Claude include the
answer. Its passage check is
loose and overstated what Claude would see (q16 above); `search-test.mjs` is the
strict one. It also caught 10 pages of the scanned Part C that carried
allegation forms and a "Notice of Potential Sustained Allegations" letter.
They were removed, and the corrected exhibit replaces the old one on resume.

### Nothing is paid for twice

A paid run needs `--data <kept folder>` (or `--fresh`, on purpose), and then:

- a file already uploaded is not uploaded again; a changed file replaces the old version;
- a document already analysed is not analysed again. Nyaya itself now refuses
  to re-read one with Claude unless asked ("Extract again" on the Evidence page
  asks first), and keeps the parts of a long document finished before a later
  part failed, so a retry pays only for what is left;
- a question already answered for the same files, question text and model is
  not asked again, in the runner and in Nyaya's `/ask` (`fresh: true` to ask anyway);
- the contradiction scan only compares documents added or changed since the last scan;
- a call that was paid for and failed (cut off, refused) is not retried,
  because it would fail the same way, unless `--retry-failed`. Billing and
  rate-limit errors cost nothing and are retried next run;
- an offline run on a paid folder is refused (it would mark documents as read
  with heuristic results), and only one run at a time can use a folder.

`--dry-run` lists what a run would send and its estimated cost, and sends
nothing. Checked against a local fake Claude (`tests/helpers/fake-claude.js`,
`tests/integration/no-repeat-spend.test.js`): the second identical run sent 0
calls, and a dry run after it priced the remaining work at $0.

The fake also found that a cut-off answer, which is charged, was not written to
the cost ledger. It is now, so the spend and `--max-usd` count it. The $3.73
above leaves out the first run's cut-off incident report (about $1).

### Cost to finish case 1

`--dry-run` on the kept data, 21 Dec 2026, at the rates measured in the first
paid run (Opus 5.5, $4 input / $20 output per million tokens):

| Step | Calls | Estimate | Scores |
|---|---|---|---|
| Questions | 18 | about $13 | questions, declining |
| Contradiction scan (redesigned; see above) | run | about $10 from the start | contradictions |
| Extraction, 21 exhibits and the body-camera transcript | 72–80 | about $30 | timeline |

The questions step has been run (it cost $7.26). Run one step at a time, checking with `--dry-run` first:

```
node realbench/run.mjs --case oneil-0470-17 --record <exhibits> --media <videos> \
  --data <kept folder> --stages ask --dry-run
node realbench/run.mjs --case oneil-0470-17 --record <exhibits> --media <videos> \
  --data <kept folder> --stages ask --max-usd 18
```

`--max-usd` counts the case's whole spend, including earlier runs, and stops
before the next call once it is reached. A call already started finishes, so a
run can go over by one call (the whole contradiction scan counts as one, about $10).
