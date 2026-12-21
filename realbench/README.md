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
answer. On 21 Dec 2026 all 16 answers were in Claude's passages (worst at rank
122 of 400). It also caught 10 pages of the scanned Part C that carried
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
| Contradiction scan | 18 | about $18 | contradictions |
| Extraction, 21 exhibits and the body-camera transcript | 72–80 | about $30 | timeline |

About **$61** in all. Run one step at a time, checking with `--dry-run` first:

```
node realbench/run.mjs --case oneil-0470-17 --record <exhibits> --media <videos> \
  --data <kept folder> --stages ask --dry-run
node realbench/run.mjs --case oneil-0470-17 --record <exhibits> --media <videos> \
  --data <kept folder> --stages ask --max-usd 18
```

`--max-usd` counts the case's whole spend, including earlier runs, and stops
before the next call once it is reached. A call already started finishes, so a
run can go over by one call (up to about $2 for a scan call).
