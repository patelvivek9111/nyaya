# Sources: Keita O'Neil shooting, SF DPA case 0470-17

Public records released by the San Francisco Department of Police Accountability
under California Penal Code § 832.7 (SB 1421), on the request page
https://sfdpa.nextrequest.com/requests/20-2, folder "0470-17". The files are not
kept in this repository. Download each one from
`https://sfdpa.nextrequest.com/documents/<id>/download?token=` and check its
fingerprint.

| Document id | File | Bytes | sha256 (first 16) |
|---|---|---|---|
| 29266251 | Production - 0470-17 Part A.pdf | 40,703,228 | de84bbe42dcdfddb |
| 29266252 | Production - 0470-17 Part B.pdf | 59,597,180 | 9ed67a2ed29b35d6 |
| 30363767 | Production - 0470-17 Part C.pdf | 334,987,521 | b248b714a4a075d9 |
| 32359618 | Production - 0470-17 Part D.pdf | 13,895,528 | 064a8a2abb9ab8f0 |
| 32359617 | 0470-17 BWC Footage - Ofc. Christopher Samayoa #4135.mp4 | 21,268,844 | d0c51addc6563696 |
| 32359619 | 0470-17 Watchtower Footage.mp4 | 81,178,291 | b1397e1def46345f |

## How the record is prepared

1. Parts A, B and D are cut into 24 exhibit PDFs by page range (`split-exhibits.cjs`
   in this folder): CAD, incident report, General Orders,
   DPA and Internal Affairs interviews, field notes, public complaints.
2. Part C is scanned. Pages 43–414 are read with RapidOCR (free, local),
   spaces are restored, and any page carrying the DPA's findings is dropped.
   Pages 1–42 (the investigator's work log, which records the draft
   findings, and the Complaint Summary Report) are held out. The text
   is uploaded as exhibit 25 with `[Page N]` markers.
3. Held out, because they are the answer key or are not evidence: the DPA
   Sustained Case Report and allegation forms (Part A pages 1–31), the FTO
   slide deck, POST course guide and training records.
4. The two videos are uploaded as they are and transcribed through
   `NYAYA_TRANSCRIBE_URL` (a local faster-whisper service for this run).

Not included: the DA's February 2023 letter to the Attorney General and the
Attorney General's May 2023 decision. Both are public (DocumentCloud and news
reports) but come after this record and were not downloaded.
