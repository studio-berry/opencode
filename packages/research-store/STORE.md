# `research-store`

The research record on disk: content-addressed blobs and a hash-chained commit log, in `.research/` beside the project and apart from OpenCode's session database. It stores `research-record@1` revisions and enforces every contract rule on commit; `verify` checks everything again without trusting the store.

## Layout

```text
.research/
  record.db              SQLite (WAL, synchronous=FULL): meta, commits, revisions, blob_refs, blobs
  blobs/<algorithm>/ab/cd/<64 hex>    blobs over 100 KB: blobs/sha256/… or blobs/sha3-256/…
  staging/<pid>-<random>.tmp
```

## Project id

A record keeps the project id it is created with, in `meta` as `project_id`. Every ref names it and the chain's genesis is hashed with it, so it cannot change. `open`'s `projectId` names only a record that open creates; an existing record opens under its own id, given on the handle as `store.projectId`, and everything written to it uses that id. A revision made for another project is still refused.

OpenCode's own id for a project does change: it follows the origin remote, else the root commit, else the folder. Adding or changing a remote, or moving a folder outside git, gives the project a new id, and the record in its `.research/` goes on under the old one.

## Hash algorithm

A record hashes with one algorithm, fixed when it is created and kept in `meta` as `hash_algorithm`: `sha256` unless `open` is given `algorithm: "sha3-256"` (the research plugin reads `OPENCODE_RESEARCH_HASH` for a new record). A record made before the choice existed names none and is SHA-256. A record that is not SHA-256 is marked schema 3, so a build from before the choice refuses it with `unsupported-schema` instead of reporting each of its ids as damaged; a SHA-256 record stays at schema 2. The two must agree: a schema 3 record that names SHA-256 or no algorithm, or a schema 1 or 2 record that names another, is refused with `store-corrupt`, so editing `meta` cannot change a record's algorithm, even while it is empty. Reopening a record names its algorithm on the handle (`store.algorithm`); asking for another with `algorithm` is refused with `algorithm-mismatch`, never converted. `preferAlgorithm` names the algorithm only for a record this open creates, inside the transaction that creates it, and opens an existing record as it is: the research plugin passes the variable this way. Revisions written to it are made with `ResearchRecord.create(preimage, store.algorithm)` and `admit` hashes blobs with it; a commit holding a revision of the other algorithm is refused with `algorithm-mismatch`. See the contract's Hash algorithm section for why and when.

## Blobs

`admit(bytes)` returns `{ digest, existed }`. Identical bytes are stored once. Where a blob lives depends on its size, and readers never need to know: `readBlob`, `verify` and `export` look for its row first, then its file.

- **100 KB or less (`Blobs.INLINE_MAX_BYTES`, 102,400 bytes): a row of `blobs` in `record.db`**, keyed by its digest. `admit` hashes the bytes and keeps them in the handle; nothing is written. The commit that needs them writes their rows in its own transaction, so a refused or rolled-back commit leaves no row, and the handle keeps the bytes for a retry. Only the admitting handle can commit them; bytes it never commits are gone when it closes. Bytes already stored, as a row or as an older record's file, are checked and reused (`existed: true`).
- **Over 100 KB: a file.** The bytes are written to a staged file, flushed, hashed, and only then hard-linked to their name, so a name always holds complete bytes. Where the filesystem has no hard links (FAT, exFAT, some network shares), the checked staged file is renamed into place instead. A name that holds other bytes is never overwritten. Admission happens outside any transaction; bytes no commit references stay unreadable (`blob-unreferenced`).

Why rows: Windows Defender scans a file on its first open after a system copy (`CopyFile`, as `fs.cpSync`, robocopy and Explorer use), at about 6 ms a file whatever its size. A 10,000-entry record held 4,412 blobs of 100 KB or less, and its first verify after such a copy took 17 to 29 s, against about 1 s of verify's own work (gate 1.5). 100 KB is where SQLite's own measurements put a separate file starting to read faster than a row, and it falls between what a tool call writes (inputs, outputs, extracted texts and their trees) and the papers themselves, so `record.db` does not grow by whole papers.

On open, staged files of dead processes, or older than a day, are removed, including ones named with the opening process's own pid, which a restart under the same pid can leave; a file that vanishes or is held open meanwhile is left alone. Nothing deletes blobs yet: there is no garbage collection.

### Records written before inline blobs

A record whose blobs are all files (schema 1) is read as it is, and its files are never moved.

- A read-only open, such as `opencode research verify`, reads it without changing it.
- Opening it for writing adds the empty `blobs` table and marks it schema 2. From then on its new small blobs are rows, and its old ones stay files. A build that reads only schema 1 refuses the record with `unsupported-schema`, instead of reporting its rows as missing files.

Migrating on open or on the next write was rejected: either would rewrite thousands of blobs in one transaction under the write lock, and then delete files the record already vouches for, while no part of the store deletes blobs today. An older record keeps the first-read cost of its old small files. A copy made with `export` packs them anyway.

## Commits

`commit({ key?, revisions })` writes one or more revisions together, or nothing:

1. Each revision is parsed, its id checked against its content, and its project checked.
2. Every blob the revisions need (`ResearchRecord.blobs`) must be admitted and intact; every fragment's quote must equal its stored text. Hashing happens here, before the write lock.
3. Under `BEGIN IMMEDIATE`: revisions already committed together return their commit with `replayed: true`, whatever key the retry carries, in any order and even if only some are resent; new revisions under a key already used are refused with `idempotency-conflict`, naming the commit the key made. Then `Graph.extend` checks the new revisions against the record's graph, enforcing every contract rule, and the rows are written, with a row for each small blob the handle holds and the commit needs. Another writer may have committed the same bytes meanwhile; its row is kept. A handle reads other writers' commits before taking the lock, and under it only those that landed since.

A refusal writes nothing and takes no sequence number. Concurrent writers, in one process or several, wait for SQLite's write lock; one held past the busy timeout (2 s unless `open` is given `busyTimeoutMs`) is refused with `writer-busy`. The store waits itself, trying `BEGIN IMMEDIATE` every 1 to 5 ms, rather than through SQLite's busy handler. That handler backs off to 100 ms sleeps, so with writers committing back to back the writer that had waited longest looked least often and lost the lock to each new arrival. Opening waits the same way, and reads the record before setting its journal mode, which otherwise waits for the write lock. The research library's `Receipt.write`, which every commit the plugin and the CLI make goes through, makes a commit refused with `writer-busy` again, up to 3 attempts in all: about 6 s at the default timeout before a tool call fails.

Each commit's digest is chained:

```text
genesis = digest({ chain: "research-commit@1", projectId })     in the record's algorithm, which its prefix names
request = digest([revisionId, ...])                       in commit order
digest  = digest({ chain: "research-commit@1", seq, prev, key, request })   key is null when absent
```

Revision content is covered through the ids. `blob_refs` is an index derived from the revisions, not part of the chain.

## Reads

`get(ref)` resolves any revision the record holds, old ones included; nothing updates or deletes a revision. `latest(objectId)`, `graph()`, `readBlob(digest)` and `copiesOf(digest)` (the copy objects holding some bytes, with their sources) complete the reader. `openReadOnly` opens a record without creating its schema, sweeping or taking the write lock; SQLite still creates the `-wal` and `-shm` files beside the database. Rows that no longer parse or break the contract are reported as `store-corrupt`, never as the caller's error.

## Verify

`verify()` runs in one read transaction and returns `{ ok, headSeq, headDigest, problems }`. It reports each problem at the item it concerns:

| Check                                                            | Reasons                                                                               |
| ---------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| The chain from genesis                                           | `seq-gap`, `prev-mismatch`, `digest-mismatch`, `request-mismatch`, `malformed-commit` |
| Revisions against content and commits, both ways                 | `revision-invalid`, `revision-missing`, `revision-unlisted`, `revision-misplaced`     |
| The blob index and every needed blob                             | `blob-refs-mismatch`, `blob-missing`, `blob-corrupt`, `size-mismatch`                 |
| Every contract rule, located at the first commit that breaks one | `history-invalid`                                                                     |
| Every fragment's quote against its stored text                   | `fragment-mismatch`                                                                   |
| Every revision in the record's hash algorithm                    | `algorithm-mismatch`                                                                  |

Each blob is read once, so one that changes or vanishes while verify runs is reported, not thrown. A row is hashed like a file: a missing or damaged row is `blob-missing` or `blob-corrupt`, exactly as a file would be. Quotes are checked even when a contract rule breaks elsewhere; only the check that a fragment's representation names its digest needs the whole history to hold.

Deleting the newest commits leaves a valid record; only `headDigest` shows it, so it is what an outside reader pins. `digestAt(seq)` checks such a pin: a record that still continues it has the same digest at that commit. `opencode research publish` keeps one on [GitHub](../../docs/research.md#github).

## Export

`exportTo(directory)` writes the record, in one read transaction, to a directory a reader can check with Node alone:

```text
manifest.json   research-bundle@2 (research-bundle@3 when the algorithm is not SHA-256): the project, its hash algorithm (algorithm), the contract and its revision (contractRevision), and the head commit's seq and digest
log.jsonl       one commit per line: seq, prev, digest, key, request, and its revisions in full, in commit order
blobs/<64 hex>  every cited file over 100 KB
packed.bin      every smaller cited file, end to end
packed.json     { "<64 hex>": [offset, length] } for each file in packed.bin
verify.mjs      the verifier: node verify.mjs [directory] [--json]
README.txt
.gitattributes  `* binary`: git changes no byte of the bundle
```

The directory is one of three things; anything else is refused with its reason, and nothing is written:

- **New or empty.** A new git repository, holding only `.git`, counts as empty.
- **An earlier export of this record**, which is brought up to date. The manifest's head must be one of the record's commits (`store-mismatch` otherwise), so an export of another record, or one holding commits this record lacks, is never overwritten. A record with problems does not update an export (`store-corrupt`), so a good one is not replaced by damage; exported to a new directory, it is written with its damage as before. The log only grows, so the earlier lines keep their bytes. Files damaged in the directory are written again, and files the export does not own stay. The manifest is written last: an update cut short is reported by `verify.mjs`, and finished by running it again.

Git for Windows rewrites line endings by default, and a clone of a bundle then fails its hashes. `.gitattributes` turns that off inside the bundle, whatever the repository around it says. Lines an earlier export's file already has are kept below `* binary`, where they win. Bytes git stored changed, before the attributes were there, are stored right at the commit after the next export: writing it renews the times of the files in `blobs/`, without which git would not read them again.

Small files are packed for the reason the record keeps them as rows: a bundle is what gets copied, and a copy of thousands of files is slow to read once on Windows. Packing is by size, so an older record's small files are packed too. Damage is exported as it is so the reader's verifier reports it; a missing file is left out. The result also carries the store's own `verify` of what it exported.

`verify.mjs` has no dependencies and shares no code with `research-record`; like the Python verifier, it is held to `research-record`'s frozen vectors. It reads `research-bundle@1` bundles too, whose files are all in `blobs/`, and a manifest that names no `algorithm` is SHA-256. A bundle that is not SHA-256 is `research-bundle@3`, so a verifier from before the choice refuses its manifest instead of reporting every commit as damaged; a manifest whose format and algorithm disagree is `manifest-invalid`. Files are named by hex alone, since one bundle holds one algorithm. It checks the manifest, the chain from genesis (`seq-gap`, `prev-mismatch`, `request-mismatch`, `digest-mismatch`), each revision's id, kind, schema, voice and project (`revision-invalid`), every cited file, packed or loose (`blob-missing`, `blob-corrupt`, or `algorithm-mismatch` for a digest of the other algorithm; a packed entry whose span falls outside `packed.bin` is corrupt), each copy's size and each quote (`size-mismatch`, `fragment-mismatch`), and that the log ends at the manifest's head (`head-mismatch`). It does not check the cross-record contract rules; the store's `verify` does.

## Replay

`Replay.run(reader, { run?, rerun?, script? })` walks the receipts in commit order and rechecks each step:

- A tool recorded as `rerun` runs again through `rerun(tool, version, input)`, and its output must have the recorded digest.
- A tool recorded as `stored`, a model call and a command are answered from their stored files, which must be intact.
- A script runs again through `script(step, bytes, read)` in its engine, and its result must have the recorded digest.
  A script that called tools is answered from its call log: `read` gives each call's stored input and output, and an
  unreadable one is a mismatch. Every artifact of the result's schema that the receipt wrote must hold the result. An
  engine may answer `{ unverifiable }` with its reason.

`Replay.runAsync` does the same with engines that may be asynchronous, such as Code Mode's (`research-library`
`Script.replay`), and `Replay.engines(...)` tries several in turn.

A step that cannot be rechecked is `unverifiable`, never a pass: `ok` needs at least one receipt, no mismatch and nothing unverifiable.

## Skill files

A receipt pins the skills its agent worked under (`SkillPin`: a name and the digest of the skill's `{ path: blobDigest }` file map). The contract requires none of those bytes, so `research-library` keeps them reachable with ordinary artifacts, written in the commit of the first receipt that pins a skill the record does not hold yet:

- one artifact per file, transformation `research.skill-file@1`, no inputs, the file's bytes as its output;
- one artifact per skill, transformation `research.skill@1`, those file artifacts as its inputs, and as its output the file map's canonical JSON (schema `research-skill-files@1`), whose blob digest is the pin's digest.

The receipt names them in `written`. Artifact outputs are required blobs, so `verify` and `export` cover every byte a pin names, and anyone can recompute a pin from the record alone. A later receipt pinning the same skill writes nothing new. Two writers that store one skill at the same time leave two copies of the same bytes, which is harmless.

## Not yet

- Garbage collection of unreferenced blobs, and change notices for a UI.
- Scale: waiting for the lock blocks the caller's thread, up to 2 s by default. A snapshot commit still reads history up to its fence, so its time grows with the record.
