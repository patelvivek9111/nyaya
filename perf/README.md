# Large-case test

```
npm run perf:large                         # 300 documents, 3.5 h body-worn camera transcript
npm run perf:large -- --docs 1000 --hours 8
npm run perf:large -- --keep               # keep the data folder to open it in the app
```

It builds a fictional case (witness statements, police reports, CAD logs and one long timecoded transcript), runs it through the real server on a throwaway data folder and times every step. The server runs offline with no API key, so the test costs nothing. Results go to `perf/results/<timestamp>-large-case.json`.

It uploads in batches of 50, as the web app's file picker does, and analyses with "Extract from all new" (ten documents per request), at the server's default request limit.

## Results, 18 December 2026 (offline, Windows, Node 22)

| | 300 documents | 1,000 documents |
|---|---|---|
| Words / transcript | 58,423 / 3.5 h | 185,926 / 8 h |
| Upload, per document (median / slowest batch) | 9 / 10 ms | 16 / 27 ms |
| Analyse, per document (median / slowest batch) | 5 / 9 ms | 9 / 13 ms |
| Analyse requests | 30 | 100 |
| Contradiction scan | 42 ms | 59 ms |
| Open the case (`GET /api/cases/:id`) | 57 ms, 1.7 MB | 138 ms, 4.6 MB |
| Search (median / slowest) | 11 / 19 ms | 34 / 61 ms |
| Ask, offline (median / slowest) | 27 / 29 ms | 69 / 70 ms |
| Server memory at the end | 143 MB | 218 MB |
| Data folder | 7.8 MB | 14.5 MB |

In the browser, with the 1,000-document case (pane in view):

| | Result |
|---|---|
| Board, sources hidden (726 cards) | select a card 1–7 ms, arrow-key move 14 ms |
| Board, all sources shown (1,726 cards) | select a card 3–21 ms, arrow-key move 36 ms |
| Tabs to draw | board 115 ms, audit 165 ms, evidence 133 ms, assertions 84 ms, timeline 24 ms |
| Audit tab (38,340 page elements) | scrolls at 7 ms a frame |

Measure in a browser window that is in view. A hidden or background tab is throttled to about one frame a second, which made the board look 100 times slower in a first run of this test.

## What it found, and what changed

1. **Request limit (fixed).** The limit of 1,200 API requests a minute was per network address, so everyone behind one office address shared it, and analysing a big case one document at a time was refused ("Too many requests") from about the 200th analysis. Signed-in requests now count against each person's own allowance; anything without a valid session (sign-in, SCIM, forged cookies) still counts per address. Request bodies are read only after the limit check.
2. **No "analyse all" (fixed).** Each document had its own Extract button, so a 300-document case needed 300 clicks. The Evidence page now has **Extract from all new (N)**: it works through every document not analysed yet, ten per request, shows progress, can be stopped between batches, never analyses a document twice and, when Claude is on, asks first how many documents will be sent.
3. **The board is crowded on big cases (partly fixed).** It stays fast, but 1,000 source cards turn it into a thin strip at 10% zoom. Cases with more than 150 sources now start with the Sources layer off, with a note saying why; the choice is remembered per case in the browser. The 500+ events still sit in one long row, which needs a layout change (grouping by hour or by person) to fix.
4. **Analysis reads the whole case each time.** One-at-a-time analysis took 13 ms per document at 300 documents and 33 ms at 1,000. Fine at this size.

Not measured: anything that calls Claude. The offline contradiction scan found no conflicts in this fictional case, so its time says nothing about a Claude scan of 1,000 documents.
