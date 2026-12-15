# Frozen instruments

Two parts of the research library measure things that later results are compared on. The authority rubric grades
sources, and C8's answers were graded under it. The PDF extractor turns a PDF into the text that C3 scored and that
every quote's address points into. If either one changes while its version stays the same, two results that name the
same version were not made by the same instrument, and comparing them is invalid. Rating receipts are also replayed:
replay reruns the rubric whose digest a receipt names and compares the result (`research/src/ratings.ts`). A change in
the rubric's code under the same digest makes old receipts fail replay, although nothing in the record is wrong.

So both are frozen, in the way a pre-registered study freezes its measures. A version names exactly one function from
inputs to outputs. Anything that changes the output is a new version, decided in the open and recorded with its reason.
Results under different versions are reported as such and never pooled.

| Instrument       | Frozen version                                                             | Code                                     | What pins it                                                                            |
| ---------------- | -------------------------------------------------------------------------- | ---------------------------------------- | --------------------------------------------------------------------------------------- |
| Authority rubric | `authority-rubric` v2 (frozen 2026-12-14); v1 (2026-12-11) kept for replay | `src/rating.ts`                          | 37 cases (v1: 30), the source digest, the parameter digest and skill pin                |
| PDF extractor    | `research-pdf` `4+pdfjs-6.4.299` (frozen 2026-12-12)                       | `src/pdf.ts`, `src/ocr.ts`, `pdfjs-dist` | the source digests, the exact pdf.js version, fixture digests, and the C3 corpus record |

[`frozen.json`](frozen.json) holds every pin. [`test/freeze/freeze.test.ts`](test/freeze/freeze.test.ts) checks them
all, and fork-check runs it on every pull request that touches a research package.

## What each check catches

- **Rubric cases.** [`test/freeze/authority-rubric-v1.cards.jsonl`](test/freeze/authority-rubric-v1.cards.jsonl) holds
  30 cards made by `library.add` from Crossref and OpenAlex answers served locally. Together they cover every grade (A,
  B, C, D, unknown), every use (evidence, context, object of study), each gate's results (a retraction notice or a
  listed venue fails; the author gate passes on an author or an issuing body), each modifier, and the threshold edges (reception exactly at the 90th and 25th percentile, a work exactly two years old).
  [`authority-rubric-v1.ratings.json`](test/freeze/authority-rubric-v1.ratings.json) holds the full rating and the
  one-line form that agents see for each card. The test rates every card again and compares the whole result. It also
  builds the cards again through `library.add`, so a change in how `card.ts` reads stored answers fails too if it would
  change a rating. That is the path replay takes.
- **How strong the cases are.** A mutation check made 80 single changes to `rating.ts` (a flipped comparison, a swapped
  grade or result, `some` for `every`). The cases caught 74 of them without the source pin. The 6 that got through are
  in branches v1 cannot reach from `library.add`: declining an author needs a failed pillar, which v1 never records, and
  the "Crossref and OpenAlex do not know the DOI" wording needs a confirmed DOI that no service answered for.
- **Source pins.** A pinned file's SHA-256 (with line endings made LF, so a Windows checkout gives the same digest)
  must match. That catches every edit, including ones no case covers. It also catches edits that change nothing, which
  is intended: a person then says so on purpose.
- **Extractor fixtures and pdf.js.** `Pdf.VERSION` must be the frozen version. `pdfjs-dist` must be pinned exactly in
  `package.json`, the installed copy must be that version, and the `PAPER` fixture must read to the frozen blocks
  digest.
- **The C3 corpus record.** The fixtures are synthetic. The real check of the extractor is the 48 PDFs of the C3
  corpus: the 37 scored files, the 10 fresh ones and the truncated extra. Their digests are frozen in
  studio-berry/research-assistant, `planning/checks/c3-pdf-extraction/frozen/`. It runs outside CI, because the corpus
  is not in this repository (see `planning/FROZEN.md` there).

## Changing pinned code without changing what it computes

Reformatting, a comment, a rename or a refactor. The source pin fails, and the cases and fixtures still pass.

1. Re-pin the file's digest in `frozen.json`.
2. For the extractor, also run the corpus check in research-assistant (`bun freeze-extractor.ts <this checkout>
<corpus>`). It must print "48 of 48 files read as frozen".
3. Say in the pull request why nothing that the instrument computes changed, and paste that output.

## Bumping a version

Bump the version when a change alters any output: a grade, a reason's wording, a gate, a modifier, a block's text or
layout, or the pdf.js version. Decide before you look at how the change moves the results the instrument has already
produced. Write the reason in the pull request and get Michael's agreement, as for any change to a pre-registered
measure.

### Authority rubric v1 to v2

1. Add `V2` next to `V1` in `rating.ts`. Never edit `V1`: its digest is in rating receipts.
2. Branch on `rubric.version` where the logic differs, as `research/src/integrity.ts` does with its `VERSIONS`.
   `rate(card, V1)` must keep giving the frozen v1 ratings, and the v1 cases keep running after v2 ships.
3. Add `"2": Rating.V2` to `RUBRICS` in the freeze test. Copy `make-rubric-cards.ts` cases to v2 files (add cases for
   anything new), write them with `--write`, run prettier, and add a `"2"` entry under `authority-rubric.versions` with
   its digest, pin and the current `rating.ts` digest. Set `current` to 2. Keep the `"1"` entry; its source pin goes
   stale, and its cases hold it from then on.
4. Make new ratings use v2 (`Ratings.input` and the `Rating.read` default in research). Extend replay
   (`ratings.ts`, `replay`) to rerun any rubric this build ships, not only the current one. Otherwise v1 receipts become
   "unverifiable here", which is not a failure but is a loss.
5. Report results under v1 and v2 separately. To compare them, rerun the old answers under v2 from the record and
   report both.

### PDF extractor N to N+1

1. Change the heuristics, and set `VERSION` in `pdf.ts` to `<N+1>+pdfjs-<version>`. A pdf.js upgrade alone also needs
   a new version string, since `PDFJS` is part of it.
2. Replace the `research-pdf` entry's pins with the new version's: sources, pdf.js and fixtures. The old extractor's
   code is not kept. Stored representations keep their text and their `extractor.version`, so nothing needs it to run
   again.
3. In research-assistant, run `bun freeze-extractor.ts <this checkout> <corpus> --write`. It writes a new record next
   to the old one and refuses to overwrite a frozen record. Score C3 again under its protocol, with the hand check,
   before you rely on the new version, unless the new record shows the corpus reads exactly as before. Never set a
   score under one version against a score under another without naming both.
4. A store can hold text from both versions. Each representation names its version, so the two can be told apart.

### Bump record

| From | To  | Date       | Reason                                                                                                                                                                                                                     | Corpus                                                                                                                                              |
| ---- | --- | ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| 3    | 4   | 2026-12-12 | Type 3 bitmap fonts (old dvips output): OT1 ligature slots read as their letters, a space drawn back over a ligature is not a word gap, and a control character in a non-text font reads as U+FFFD instead of being stored | All 48 corpus files read to the same blocks and text as under 3 (the truncated extra is refused by both), so C3 scores under 3 hold for 4 unchanged |

The `TYPE3` fixture pins the new behaviour; `PAPER` reads the same under both versions.

## Known limits

- Extractor version 3 was not frozen when it was named. From 2026-12-04 to 2026-12-11, 13 commits changed `pdf.ts`
  without a version bump. On the 47 readable corpus PDFs, the run 3 build (`25e013f7`) and this freeze (`70c07e8c`)
  give different text for 4 files: 6 sentences differ, in a corpus of 13,506 scored sentences. Run 3's scores
  therefore describe this freeze closely, but not exactly. Representations made between those dates carry `3+pdfjs-6.4.299` too.
- OCR text depends on the engine, which the extractor version names (`+ocr-tesseract-5.4.0-eng`). The corpus record
  reads only text layers, so it does not freeze OCR output. The `ocr.ts` source pin covers the code around the engine.
- The structure tree (`tree.ts`: sentences and their addresses) is outside this freeze. It is built once and stored
  per copy, so a later change does not alter stored records.
- The integrity check is already versioned, and every version replays by its own rules (`integrity.ts`, `VERSIONS`).
  It is not pinned here. It is being redesigned (renderer-generated attribution), and a pin would only add churn.
