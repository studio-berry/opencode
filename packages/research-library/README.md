# @opencode/research-library

The research harness's library: it acquires works into the research record and reads them back by address. The
`library_*` tools in [`@opencode/research`](../research/README.md) call it. User guide:
[docs/research.md](../../docs/research.md).

## Adding a work (`Add`)

`library_add` takes a DOI, a URL, a file or a ClinicalTrials.gov id (`trial`, see `trial.ts`). `library_add_many` takes
several DOIs, URLs or trial ids and fetches them 6 at a time;
works on one site still wait their turn, and one failing does not stop the rest. Each add commits, with its receipt, a
source, a copy of the bytes, and the text extracted from them, as far as each could be had. Identical bytes resolve to
the source that already holds them.

| Result          | Meaning                                                                    |
| --------------- | -------------------------------------------------------------------------- |
| `added`         | Full-text copy and its text.                                               |
| `abstract-only` | Only the abstract could be had.                                            |
| `metadata-only` | No copy could be had; the citation is kept.                                |
| `no-text`       | The copy is stored but has no text: a scanned PDF that OCR could not read. |
| `existing`      | These bytes were already in the library.                                   |

A work held only as an abstract or without text is fetched again on a later add, since a fuller copy may now exist.

### Citation metadata (`Metadata`)

DOIs resolve through Crossref, and DataCite for the DOIs it registers (arXiv's among them). A web page's own citation
tags (Highwire `citation_*`, Open Graph, `<title>`) are read too. Fields are stored as CSL-JSON with where each came from.

### Checking a given DOI (`Match`)

A DOI given with a file or a URL is looked up (Crossref, then DataCite) and its citation is matched, field by field and
without a model, against the copy it came with. A real DOI for another work passes a link check; it does not
pass this. The copy's own citation tags are compared first; failing those, the opening of its text (a PDF's first two
pages, otherwise its first 8,000 characters, stopping at a reference list, which names other works).

| Field  | Against the copy's tags                                     | Against its text                                      |
| ------ | ----------------------------------------------------------- | ----------------------------------------------------- |
| title  | the same words (75% each way; a page `<title>` 50% its way) | the title as a phrase, in order (three or more words) |
| author | half the shorter list share a family name                   | a family name found; none found proves nothing        |
| year   | within one year                                             | the year found; not found proves nothing              |
| venue  | the same, or one abbreviates the other                      | its words found; not found proves nothing             |
| DOI    | the copy's own `citation_doi`                               | the DOI printed in the text                           |

Names are compared without accents, case or hyphens, particles aside ("van der Berg" is "Berg"), and a name written in
the other order matches only when both of its words do.

| Verdict     | When                                                        | The DOI is the source's | Its citation is cited |
| ----------- | ----------------------------------------------------------- | ----------------------- | --------------------- |
| `match`     | The title or the DOI was found and nothing disagrees        | `doi`                   | yes                   |
| `differs`   | Only the year or venue disagrees (a preprint, perhaps)      | `doi`                   | yes                   |
| `mismatch`  | The title or authors name another work, or another DOI      | `doi-unverified`        | no                    |
| `unknown`   | Neither registry knows the DOI                              | `doi-unverified`        | no                    |
| `unchecked` | Nothing could be compared, or a registry could not be asked | `doi-unverified`        | yes                   |

Every verdict is a program artifact (`library.doi-match@1`, output `library-doi-match@1`) over the source, its copy and
its text, holding the DOI's citation fields, each field's result and the thresholds used, so it can be checked again
from the record alone. `library_add` returns it as `doi`, and anything but `match` says the source needs review, as do
`library_outline` and `library_read` for a source with a `doi-unverified` identifier. Adding the same bytes again with
a DOI checks it again: a DOI confirmed then becomes the source's `doi`, in a new revision of the source that drops the
unconfirmed ones, and a source holding a `doi` is never given an unconfirmed one by a later call. For a DOI alone, the
DOI stays the source's: an open-access PDF whose opening names another title is turned away and the next one tried, and
a scan that cannot be checked is kept with an `unchecked` verdict.

Known limits: a translated title, a title in a script without spaces, and an erratum or "Correction to" record (which
repeats the title) are not told apart. A claim citing a flagged source does not carry a tier flag yet; that needs a
contract revision.

### A PDF that came with no citation (`Title`, #159)

A PDF added by itself (a bare URL or an own file, with no landing page, citation tags or registry answer) gets a title
read from the PDF, without a model. In order: its XMP `dc:title`, then its Info `Title`, each taken only when the
opening of its text (pages 1 and 2) carries it as a phrase and it is not a file name, a program's default or a journal's
name; failing those, the largest type on page 1 that stands out from the body type, near the top of the page, its
wrapped lines joined and a subtitle set just under it in smaller large type added. Lines that are labels ("Abstract",
"Keywords"), bylines, banners ("International Gramsci Journal"), arXiv's margin stamp, formulas or letter-spaced type are
never a title, and a page behind a digital library's cover (JSTOR's), or whose sizes vary as OCR guesses them, gives
none. The title is stored as a field of the source with the copy as its origin (`{ by: "file", copy }`), like an HTML
file's own `<title>`.

With no DOI given, Crossref is then asked by that title (`query.bibliographic`, three records). A record is used only
when it passes the check a given DOI gets, against the copy's text alone (the title read from the PDF is what was asked,
so it proves nothing): its title found as a phrase, one of its authors found, and, unlike a given DOI, its year found
too, since a search also names reprints and book chapters of the same title by the same author. The record is then
fetched on its own and handled as a confirmed DOI: its citation replaces the title read from the PDF, and a
`library.doi-match@1` verdict is written. Otherwise no DOI is stored and the PDF's title stands. `titleSearch: false`
turns the search off.

A PDF the library already holds whose source has no title (one added before this) gets one on its next add, by URL or
bytes: a new revision of the same source, so whatever names it by id still does. A source with a title is left alone.

What was read is a program artifact (`library.pdf-title@1`, output `library-pdf-title@1`) over the source, its copy and
its text: the title and how it was read, every candidate with why it was taken or left, the search's query, stored
answer and each record's result, and the thresholds (`Title.RULES`).

Measured with `bench/title-eval.ts` and `bench/title-search-eval.ts` (Dec 2026):

| Set                                                                                   | Title right | Partial | Wrong | None |
| ------------------------------------------------------------------------------------- | ----------- | ------- | ----- | ---- |
| Test corpus, 41 PDFs with known titles (rules tuned here, and on 24 other arXiv PDFs) | 25          | 2       | 1     | 13   |
| 24 arXiv PDFs, untouched while tuning                                                 | 24          | 0       | 0     | 0    |
| The same 24, layout only (metadata ignored)                                           | 16          | 4       | 3     | 1    |

On the corpus PDFs with known DOIs (40), the search found the right DOI for 16 and a wrong one for none. Known limits: a
bilingual paper's first title may be the one not registered; the layout rule can run a title into an author line set
in the same large type; a word that an old TeX bitmap font's spacing splits ("memb ership") stays split in the title; OCR'd scans and cover sheets in
body type (NBER's, a repository's) get no title.

### A source's standing (`standing.ts`, #59)

When `library.add` confirms a DOI (as the source's `doi`, never a `doi-unverified` one, which may be another work's),
it asks Crossref and OpenAlex whether the work was retracted, corrected or drew an expression of concern. The Crossref
answer the citation came from, and the OpenAlex answer asked for an open-access copy, are reused rather than asked for
again. `library_standing` (`Standing.refresh`) looks sources up again on demand.

Each answer is stored as it arrived, as a program artifact over the source (`library.standing.crossref@1`, output
`crossref-works-response@1`; `library.standing.openalex@1`, output `openalex-work-response@1`). An answer that names
another DOI (OpenAlex merges versions) is not stored; one that failed or did not know the DOI stores nothing. The
standing is derived when read (`Standing.read`): for each service, its newest answer for one of the source's confirmed
DOIs at the fence. Crossref's `updated-by` notices (with who reported each: `publisher` or `retraction-watch`, and the
Retraction Watch record id) and OpenAlex's flag give one status:

| Status                  | When                                                                              | In an answer         |
| ----------------------- | --------------------------------------------------------------------------------- | -------------------- |
| `retracted`             | A retraction, withdrawal or removal notice, with no reinstatement                 | finding              |
| `needs-review`          | A partial retraction, a reinstatement, or an update type the rules do not know    | finding              |
| `retracted-unconfirmed` | Only OpenAlex's `is_retracted`, with no notice behind it                          | finding              |
| `concern`               | An expression of concern                                                          | finding              |
| `corrected`             | A correction, erratum, corrigendum, addendum, clarification or new version        | disclosed            |
| `no-notice`             | The services that answered record none (OpenAlex alone knows nothing of concerns) | nothing              |
| `unchecked`             | No answer for the source's DOI, or no confirmed DOI: never a failing grade        | counted as unchecked |

A finding is the integrity check's `source-standing` check (research `integrity.ts`, version 2). Its key names the
claim, the source and a digest of the notices, and it rests on the claim alone, so a re-check that finds the same
notices keeps the researcher's acceptance and a new notice reopens it. A Crossref record that is itself a notice
(`update-to`) is read as `noticeOf`. Crossref's documentation shows its Retraction Watch fields inconsistently
(`update-to` and `updated-by`, record ids as numbers and strings); the tests use fixtures of both. A live check on
2026-12-07 confirmed the shapes, found OpenAlex's key order varies between answers (so answers are compared as JSON,
not bytes, before storing again), and found Crossref records whose `update-to` names the work itself (an in-place
retraction), which `noticeOf` drops. `Standing.history` keeps every notice by kind and DOI with its earliest date;
`describe` is frozen for integrity verdicts v2 and later.

### A source's authority card (`card.ts`, #59 part 1)

`library.add` and `library_card` (with `refresh`) also ask OpenAlex for the venue record its work answer names
(`/sources/<id>`). The card is derived when read (`Card.read`), at a record position, from the stored answers: the
standing answers above, the venue record (`library.card.openalex-source@1`), OpenAlex's answer when it holds the DOI as a
version of another work (`library.card.openalex-version@1`, wrapping `{ asked, answer }`), and a service that did not
know the DOI (`library.card.lookup-miss@1`). For each of the first 10 authors the work names with an OpenAlex id, it
also stores the author record (`/authors/<id>`, `library.card.openalex-author@1`) and their works counted by OpenAlex
field (`library.card.openalex-author-works@1`): works in core journals and works cited 10 or more times, each with the
retracted ones counted apart and taken off (OpenAlex's `is_retracted:false` filter does not filter, so the card asks for
`is_retracted:true` and subtracts). An answer that is the same JSON as the newest one stored is not stored again.

Every field is either `{ value, origin, retrieved, basis? }`, naming the stored answer and its receipt's start, or
`{ value: "unknown", reason }`. The card holds the venue (name, type, publisher, ISSN, DOAJ, OpenAlex core), the work
(Crossref and OpenAlex types, version, preprint, peer review, year, venue flag), the published version of a preprint,
reception (citations, citations a year, OpenAlex's field-and-year percentile, FWCI, age at retrieval), standing with its
history, the authors as the work lists them (ORCID, institutions at the time of the work), each author's record (ORCID,
works, citations, h-index, affiliations by year) and works by field, the field (OpenAlex's primary topic) and Crossref
relations. Peer review is `stated` (a journal article in a DOAJ journal), `presumed` (a journal
article in an OpenAlex core journal) or `no` (a preprint), else unknown. Citing works are not looked up yet.

### Venue list (`venues.ts`)

No list of predatory or hijacked venues ships: none is open, authoritative and licensed for reuse. The researcher
records one with `opencode research venues <file>` (confirmed at a terminal), as JSON:
`{ name, source, retrieved?, licence?, entries: [{ issn?, domain?, reason? }] }`. It is stored as a program artifact
(`library.venue-list@1`) written by a `library.venues` receipt. The card's venue flag reads the newest list at its
record position and checks the venue's ISSNs (OpenAlex and Crossref) and the host of the work's Crossref landing page,
so a rating replayed at the same position reads the same list, and names it among the answers it read. A hijacked
journal usually reuses the real journal's ISSN, so name the clone's domain, not the ISSN, or the real journal is flagged
too.

### Authority rating (`rating.ts`, #59 part 2)

`Rating.rate(card, rubric?, venues?)` turns a card into a grade (A to D, or unknown) with written reasons, by the
current rubric (v2) unless another is named. Rubric v1 is the #59 draft as adopted (social-science defaults); v2 is v1
with the author pillars read from author records and the venue gate read from the recorded venue list. Gates: retracted, or the ISSN on a
configured venue list, fails; no author or issuing body leaves it unknown, never failed. A grade is given only on a
positive reading of the card: A for a peer-reviewed journal article (DOAJ, or presumed for a core journal) without an
expression of concern, or a preprint later published in a core journal; B for a preprint with a listed institution or
in a repository, a report from a government body or institute, or an A with an expression of concern; C for a
dissertation, another report, or a preprint with no listed institution; D for an editorial, letter, erratum or paratext.
A book, a conference paper, or a journal whose review is not on record is unknown. Modifiers sit beside the grade:
accuracy (a correction), currency (a published version or newer version), reception (high from the 90th percentile, low
under the 25th, too new under two years) and contest (Crossref comments and replies). Author pillars: affiliation is met
by any institution the work lists for the author (a company included); peer review is met when the work is grade A;
community respect is unknown (v1). In v2, affiliation is also met by an institution the author record lists in the
work's year; peer review is also met by at least one core-journal work in the work's field; community respect is met by
at least three works in the field cited 10 or more times, and never fails. Affiliation and peer review fail only on an
author record linked to an ORCID (OpenAlex merges and splits authors), so a declined author has two failures on such a
record. `useOf` applies this precedence: grade A stands whatever its authors; a declined author makes a B to D work an
object of study only.

The rubric is pinned like a skill (`Rating.source()`: `SKILL.md` and `rubric.json`), not given to agents. The research
package records the cited sources' ratings when an answer is composed (`research.rating@1`, a `research.rating` receipt
that pins the rubric and that replay reruns), and the answer names that artifact among its inputs.

Rubric v1 is frozen (2026-12-11) with 30 rated cases, and v2 (2026-12-14) with 37: each version's parameters and cases
are pinned, the current version's code too, and replay reruns a rating receipt under whichever shipped rubric its digest
names. See [FREEZE.md](FREEZE.md).

### Finding the full text (`resolve.ts`)

A URL may be a paper's landing page. The PDF is found from, in order: the page's citation tags (OJS, Highwire, Atypon,
Silverchair, most DSpace and EPrints repositories), its links, and the platform's own URL pattern or API. arXiv,
bioRxiv and medRxiv PDFs and DOIs are known from the URL alone. archive.org items use the metadata API, preferring the
OCRed "Text PDF" of a scan. For a DOI, OpenAlex's open-access locations are tried. At most 4 candidates are tried per
work. A bare link to a `.pdf` file counts only on a page whose tags describe a work; on any other page (an encyclopedia
article, a blog post) it is a reference, and the page itself is stored. A link that says it is the PDF counts anywhere.

A page that shows its content only after JavaScript runs is rendered in a headless Chromium (`render.ts`, via
playwright-core, using Playwright's Chromium or the system Chrome or Edge). Every request the page makes is checked
first. With no browser available, the page is stored as served.

### Being polite (`polite.ts`, `fetch.ts`)

The fetcher identifies itself as `opencode-research`, reads each site's robots.txt (trusted for an hour), and waits
between requests to one host: 1 second, or the site's `Crawl-delay` up to 60 seconds. A site asking for longer is not
fetched. A `Retry-After` on 429 or 503 is honoured once, up to 30 seconds. Redirects are followed one hop at a time (at
most 5), and bodies are capped at 50 MiB.

## Extracting text (`Extract`, `Pdf`, `Tree`)

- HTML is read by its tags: headings with their level, then paragraphs, list items, quotes and table cells.
- PDFs are read from their text layer with pdf.js. Each run of text keeps the page and box it was printed in, so a quote
  can show where it sits on the page. Running headers, footers and bare page numbers are dropped, and hyphenated line
  breaks are rejoined.
- A PDF page without a text layer (a scan) is read by OCR (`ocr.ts`), on this machine only: the page's scanned image is
  decoded (JBIG2, CCITT fax and JPEG 2000 too, with pdf.js's WebAssembly decoders, which this package carries), shrunk
  to about 300 dpi, and read by Tesseract. Each line it reads keeps its box, mapped from the image's pixels to the page,
  so a quote of it resolves to an address. An installed Tesseract is used when there is one: found on PATH, in its
  usual install folder, or at `OPENCODE_TESSERACT`, reading English unless `OPENCODE_OCR_LANGUAGE` names other installed
  languages (`eng+deu`). Otherwise the package's own Tesseract runs in process (tesseract.js-core's WebAssembly build
  with the English `best_int` model, started only for a PDF that needs it), so OCR needs nothing installed.
  `Add.Options.ocr` swaps the engine, or turns OCR off; `Pdf.Options.forceOcr` reads a page's scan even when it has a
  text layer, for measuring OCR on scans that already carry one.
- OCR text is marked three ways: the representation's `ocr` is true (claims citing it carry the `ocr` tier flag), the
  extractor's version names the engine (`4+pdfjs-6.4.299+ocr-tesseract-5.4.0.20240606-eng`, or
  `...+ocr-tesseract-wasm-5.1.0-288-g2a9c1+core-7.0.0-simd+model-4.0.0-best-int-eng` for the carried one), and the tree lists the
  pages OCR read (`ocr`), so its error rate can be measured apart from text layers'. A PDF with a text layer on every
  page extracts exactly as before.
- The extractor's version names pdf.js too, since another pdf.js can lay the same bytes out differently.
- A glyph whose Unicode decodes to a control character is never stored raw. In an old TeX Type 3 bitmap font, whose
  glyphs are named by their codes, OT1's ligature codes 11 to 15 read as ff, fi, fl, ffi and ffl inside the word they
  print in (pdf.js alone gives "di erent" and "We nd"); any other control character reads as U+FFFD. A space drawn back
  over a ligature, as some typesetters do for every ligature ("fi ndings"), is not read as a word gap.
- The structure tree (`research-tree@1`) is built once per copy and extractor version and stored, so nothing later
  depends on re-running extraction.
- A PDF whose body is set larger than most of its text, as where long tables are in small type, has whole paragraphs
  stored as headings, and a line of prose that starts with a number can be taken for one. So `Tree.readable`, through
  which a stored tree is read, gives every heading's own words an address too, as paragraph 0 of its section
  (`ab12:3/p0/s1`): they can be searched, read and quoted. The stored text and tree do not change, and neither does any
  other address. Where a heading cuts a sentence in two, a quote can run on across the cut (`Tree.onward`).
- Extractor `4+pdfjs-6.4.299` is frozen (2026-12-12; version 3 reads the test corpus identically): `pdf.ts`, `ocr.ts` and the pdf.js version are pinned, so a
  heuristic change fails the freeze test until `VERSION` is bumped. See [FREEZE.md](FREEZE.md).

Known limits: reading order follows the PDF's content stream, which is wrong for some two-column layouts and tables;
sentence splitting leaves abbreviations for later; and quote boxes are whole lines.

PDF extraction is measured against a 48-PDF test corpus kept outside this repository. The pass limit is 2% damaged sentences; run 3 measured 0.45% on held-out files. OCR
was measured on the corpus scans with their text layers ignored (`forceOcr`): 1.95% of held-out sentences damaged
(1.22% on journal articles, where the scans' own OCR layers score 1.41%; 3.14% on government bulletins, mostly tables),
at about 2 s a page on one core.

## Table rows (`Table`)

A row of figures says nothing without its table's title and headings, and a quote of the row does not hold them.
`Table.labels(store, located, span)` gives the title, headings and whole rows for a span that touches a row, and
undefined for any other. `title` is absent, or `headings` empty, when none is clearly that table's: nothing is guessed.

- Each line lists the `parts` it was copied from. A part `in: "text"` is a byte span of the stored text, which
  `Table.holds` checks again. A part `in: "file"` is a page and box of the stored PDF, for words the extraction drops
  because every page repeats them, as a continued table's title and years are.
- Rows are found by layout: a line that ends in two or more cells with a figure among them, near another such line. A
  caption belongs to the table with nothing but its rows between them. Between two tables, the side the document's other
  captions stand on decides, if they agree. A quote over rows of two tables is given neither's title.
- HTML is read by its markup: `caption`, the heading rows, and the row the quoted cell is in.

Known limits: a table of words, or with one column of figures, is not recognised; a heading is not tied to its column; a
group's name inside a table ("Women", "Panel B") is not given; and a scanned page has only what OCR stored.

## Reading (`Find`, `Workspace`)

Every work gets a short address: the shortest prefix (at least four characters) of its id that no earlier work took,
so adding a work never changes an address already written down. A sentence's address looks like `ab12:1/p1/s2`.

| Call           | Tool              | What it does                                                                                      |
| -------------- | ----------------- | ------------------------------------------------------------------------------------------------- |
| `Find.outline` | `library_outline` | A work's sections, with paragraph and sentence counts.                                            |
| `Find.read`    | `library_read`    | Read from an address onwards, every sentence with its address.                                    |
| `Find.grep`    | `library_grep`    | Sentences matching a regular expression across every text.                                        |
| `Find.search`  | `library_search`  | Paragraphs ranked by a lexical TF-IDF match, with no index, so a search replays by running again. |
| `Find.cites`   | `library_cites`   | A work's reference list as printed.                                                               |

`Find.warm` decodes every text in the background when a record opens, so the first search is as fast as later ones.
`bench/scale.ts` checks search and grep over 1,000 works and 10 million words.

## Searching providers (`Search`, `Searched`, `Trial`)

`Search.find` asks one provider, or in `auto` the chain OpenAlex, Crossref, Semantic Scholar; `Search.findAll` asks
several at once and keeps each one's answer, one failing not stopping the rest. Providers: `openalex`, `crossref`,
`semanticscholar`, `europepmc`, `clinicaltrials` (`Search.PROVIDERS`). Every result carries the raw answer it was read
from, and `Search.read(provider, bytes)` reads an answer exactly as a search does.

`Searched.store` writes each answer as a program `artifact` (no inputs, transformation `search.<provider>@1`, blob
schema `search-response-body@1`), reusing the artifact already written for the same bytes, and gives the output entries
of `library.find-output@3`, each with its origin `{ by: "service", service, response }`. `Searched.recheck` is the
replay hook (`Replay.Options.recheck`) that reads the stored answers again and compares the recorded works, with no
network. `Searched.providers` reads which providers a find receipt shows answering, for versions 1 to 3.

`Trial.read` turns a ClinicalTrials.gov API v2 study into citation fields and text blocks; `Add` uses it for `trial`.
The Europe PMC and ClinicalTrials.gov shapes follow their documentation and await a live check.

## Computing (`Compute`)

Arithmetic over named numbers, each read from a quoted fragment: no clock, randomness, files or network, so a stored
script gives the same result on replay and running someone else's record is safe.
