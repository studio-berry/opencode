# `research-record@1`

The research record's wire contract. Pure: no I/O, no OpenCode imports. The store (`research-store`) persists it; `verify`, `replay` and `export` read it without a model or OpenCode.

Sources: the record kinds, three voices and tiers of the research design; Ivory's `ivory-research@1` (hash method, exact refs, fragments, claim basis); and the lens decision.

## Revisions

A revision of `research-record@1` only adds a variant to a closed union (a judgment or decision type, a step, a refusal, a snapshot basis rule). Every revision written under an earlier revision still parses, with the same id, so no schema string changes. Changing an existing variant or field still needs a new schema. A reader that meets a variant it does not know refuses it as `unsupported-schema`, naming the revision it reads, and an export's `manifest.json` names the revision that wrote it (`contractRevision`).

| Revision | Date       | Adds                                                                                          |
| -------- | ---------- | --------------------------------------------------------------------------------------------- |
| 1        | 2026-11    | The contract as first frozen                                                                  |
| 2        | 2026-12-06 | The `integrity` and `disputed-part` judgments and the `integrity-acceptance` decision         |
| 3        | 2026-12-06 | A second hash algorithm, SHA3-256, beside SHA-256 (see Hash algorithm)                        |
| 4        | 2026-12-10 | The `claim-basis@2` snapshot basis rule, whose members load on their own (see Snapshot basis) |
| 5        | 2026-12-12 | The `review` judgment and the `review-acceptance` decision (see Review)                       |
| 6        | 2026-12-12 | The `doi-unverified` tier flag (see Tier)                                                     |

Revision 5 departs from its first sketch in one name: the acceptance names the `answer` it was read against, where the sketch had `verdict` (an integrity acceptance's verdict is a program artifact; a review's subject is the answer itself).

Revision 6 changes derivation and adds no variant. A claim reading a copy of a source whose DOI was not confirmed now carries the `doi-unverified` flag, which a revision 5 reader cannot show, so an export names revision 6 and such a reader knows it may be missing a flag. No snapshot rule changes: under `claim-basis@2` every revision of a reached source at the fence is a member, so the head the flag reads is already in a snapshot; under `claim-basis@1` it may not be, as for the effective citation.

Revision 3 is the one revision that widens a field rather than adding a variant: `Digest` also admits `sha3-256:`. It was made before the contract froze so that moving new projects off SHA-256 later needs no new schema. Every earlier revision is a SHA-256 revision and keeps its id.

## Identity

Kept from Ivory unchanged.

- `canonicalJson`: RFC 8785. Refuses non-I-JSON input (lone surrogates, non-finite numbers, class instances, cycles, holes).
- `digest(value)`: `<algorithm>:` + 64 lowercase hex: the project's hash (see below) over the UTF-8 bytes of the canonical JSON.
- `blobDigest(bytes)`: the same spelling over raw bytes. Byte identity and JSON identity are never mixed.
- `ExactRef`: exactly `{ projectId, objectId, revisionId }`, each a non-blank string of at most 256 characters other than `latest`. A bare object id or `latest` is never a ref.

### Hash algorithm

A digest names its algorithm before the colon. The registry is closed: `sha256` (SHA-256, FIPS 180-4) and `sha3-256` (SHA3-256, FIPS 202). Both are in Node's `crypto` and Python's `hashlib`, so outside verifiers need no package.

- A project uses one algorithm, fixed when its record is created. SHA-256 is the default; a project created with `sha3-256` (the store's `algorithm` option) hashes everything with it.
- `LEGACY_ALGORITHM` (always `sha256`) is what anything made before a record could name its algorithm is read as: a record without `hash_algorithm`, a manifest without `algorithm`. Only `DEFAULT_ALGORITHM`, the algorithm of new projects, may change.
- Every digest in a project names that algorithm: revision ids, blob digests, the exact refs and parent a revision names, a decision's derived object id, an integrity acceptance's `rests`, skill and lens pins, the works a `lens-works-missing` refusal names, and the commit chain from its genesis. A revision that names two algorithms is refused (`algorithm-mismatch`), and so is a graph whose revisions use two. A graph carries its algorithm (`graph.algorithm`): the store builds every graph with its record's, so it is known before the first commit and a first revision of the other algorithm is refused too. Like body shapes, this rule is the TypeScript parser's: the Python verifier and `verify.mjs` check each id, and `verify.mjs` each cited file, in the bundle's algorithm, not the other digests a body names.
- A digest is checked with the algorithm it names: `parse` recomputes a revision id with its own prefix, and a fragment's text is hashed with its representation digest's.
- Not done: hashing everything twice (it would double every id), BLAKE3 (outside readers would need a third-party package), and signatures (the record has none; if added, use ML-DSA or SLH-DSA).
- When to create new projects with `sha3-256`: when a published attack on SHA-256 crosses published thresholds, or NIST or NCSC guidance deprecates SHA-256. Existing projects keep their algorithm; their records stay verifiable.

A revision is these eight fields, and its id is their canonical digest:

```text
revisionId = digest({ projectId, kind, schema, objectId, parent, author, context, body })
```

| Field            | Holds                                                                                                                                                                                     |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `kind`, `schema` | One of the twelve kinds, and `<kind>@1`                                                                                                                                                   |
| `objectId`       | The object this revision belongs to. A correction is a new revision of the same object                                                                                                    |
| `parent`         | The exact ref of the previous revision of the same object, or `"none"` for the first                                                                                                      |
| `author`         | `{ voice: "program" \| "agent" \| "researcher", id }`. `id` names the agent (`reader`), the researcher, or the program build                                                              |
| `context`        | `{ run, session, message, call, initiator }` (each id a string or `"none"`; `initiator` is `{ voice, id }`, who asked for the step), or `"none"` for a researcher command outside any run |
| `body`           | The kind's body below                                                                                                                                                                     |

Parsing refuses unknown fields, unsupported schemas, a voice the kind does not admit, an agent revision with no context, a parent of another object, and a revision whose id does not match its preimage. Existing revisions are never rewritten; a body change needs a new schema.

"Latest" and "before" always mean the commit log's sequence, which the store supplies; the contract never reads time to order records.

## Three voices

| Voice      | Kinds                                                                             | Standing                             |
| ---------- | --------------------------------------------------------------------------------- | ------------------------------------ |
| Program    | `source`, `copy`, `representation`, `fragment`, `artifact`, `receipt`, `snapshot` | A measurement. Anyone can recheck it |
| Agent      | `claim`, `evidence`, `judgment`, `protocol`                                       | An opinion, with its reason          |
| Researcher | `decision`, and any `claim`, `evidence` or `protocol` they write themselves       | A ruling                             |

- `judgment` is agent-only and is the only kind that carries an agent's assessment.
- `decision` is researcher-only and is the only kind that carries a ruling.
- Program kinds admit only the program, and hold only what the program measured or copied from a named service or file.
- No kind stores a tier. Tiers are derived.

## Shared shapes

- `Digest`: `sha256:<64 hex>` or `sha3-256:<64 hex>`, the project's algorithm. `Ref<K>`: an exact ref that must resolve to kind `K`.
- `Blob`: `{ digest: Digest, schema: string | "none" }`, a stored file and the schema its bytes follow (`"none"` for opaque bytes such as a PDF). Blob schemas (search results, context manifests, structure trees, lens manifests) are frozen by the layer that owns them, not here, so they never force a new record schema.
- A service answer that no source field cites, such as a search provider's answer, is kept as a program `artifact` with no inputs whose output is the answer's blob and whose transformation names the service (`search.<provider>@1`); the receipt of the call that fetched it names it in `written`. Its bytes are then required like any artifact's, and the layer that wrote it cites it as `{ by: "service", service, response }`, the spelling of a source field's origin. This is a convention of the writing layer, not a revision: it uses only open names.
- `LensPin`: `{ id, version, digest }`. `SkillPin`: `{ name, digest }`, where `digest` is `digest` of the skill's `{ path: blobDigest }` file map; the files are kept as blobs.
- Non-empty lists refuse `[]`. Pin lists and ref lists are sorted and unique.
- An `other` member of a closed union carries its content in a `reason`; no derivation ever branches on `other`.

## Kinds

| Kind             | Voice             | Body                                                                                                                                                                                                                                                                                                               |
| ---------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `source`         | program           | `type` (CSL type), `identifiers: [{ scheme, value }]` (open scheme names), `fields: { [cslName]: { value: Json, origin } }`, where `origin` is `{ by: "service", service, response: Digest }` or `{ by: "file", copy: Digest }`                                                                                    |
| `copy`           | program           | `source: Ref<source>`, `blob: Digest`, `mediaType`, `size`, `content: "full-text" \| "abstract"`, `retrieved: { from: URL or "file", at: RFC 3339 }`, `licence: string \| "none"`                                                                                                                                  |
| `representation` | program           | `copy: Ref<copy>`, `blob: Digest` (UTF-8 text), `extractor: { id, version }`, `tree: Blob`, `ocr: boolean`                                                                                                                                                                                                         |
| `fragment`       | program           | `representation: Ref<representation>`, `representationDigest: Digest`, `selector: { profile: "utf8-bytes@1", start, end, quote }`, `before`, `after`, `page: { number, boxes: [[x0, y0, x1, y1]] } \| "none"`. A re-find onto newer text is a new revision of the same fragment object (its parent is the old one) |
| `claim`          | agent, researcher | `text`, `scope`, `addresses: { protocol: Ref<protocol>, subquestion } \| "none"`                                                                                                                                                                                                                                   |
| `evidence`       | agent, researcher | `claim: Ref<claim>`, `role: "supports" \| "challenges" \| "qualifies" \| "contextualizes"`, `basis`, `note`                                                                                                                                                                                                        |
| `judgment`       | agent             | `reason` plus one variant (below)                                                                                                                                                                                                                                                                                  |
| `decision`       | researcher        | `reason`, `attestation`, plus one variant (below)                                                                                                                                                                                                                                                                  |
| `protocol`       | agent, researcher | `question`, `scope: { in: string[], out: string[] }`, `subquestions: non-empty [{ id, text }]` (unique ids), `criteria: string[]`, `plan`, `effort`, `budgets: { [name]: number \| boolean \| string }`                                                                                                            |
| `artifact`       | program           | `inputs: ExactRef[]`, `output: Blob & { mediaType }`, `transformation` (an id, not a closed list)                                                                                                                                                                                                                  |
| `receipt`        | program           | `at: { started, ended }` (RFC 3339), `step`, `written: ExactRef[]`, `skills: SkillPin[]`, `lenses: LensPin[]`, `outcome`                                                                                                                                                                                           |
| `snapshot`       | program           | `basisRule: "claim-basis@1"` or `"claim-basis@2"` (revision 4), `output: Ref<artifact>`, `selected: non-empty Ref<claim>[]`, `asOfSeq`, `members: { basis: ExactRef[], closureCount }`                                                                                                                             |

### Evidence basis

`{ kind: "quote", cited: non-empty [Cited] }` or `{ kind: "computation", run: Ref<receipt>, output: Ref<artifact> }`.

`Cited` is `{ fragment: Ref<fragment>, read: non-empty [{ start, end }], insertions: [{ at, text }], secondary: { of: Ref<source> \| "none" } \| "no" }`:

- `read` spans are byte offsets into the fragment's quote, on code point boundaries, in order, and separated by a gap (adjacent spans would render a gap marker where the source has none). The rendered quote is the spans joined in order with a visible gap marker between them (no clipping, no hidden gaps).
- `insertions[].at` is a byte offset into the quote, on a code point boundary, at the start, end or inside of a `read` span. Insertions at the same offset render in list order, always in brackets.
- A paraphrased claim keeps its original through `cited`, like any other.

### Judgment variants

| `type`          | Fields                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `screening`     | `source: Ref<source>`, `protocol: Ref<protocol>`, `call: "include" \| "exclude" \| "unsure"`                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `support`       | `evidence: Ref<evidence>`, `opinion: "supports" \| "partly"`. A negative opinion is a `challenge`                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `challenge`     | `evidence: Ref<evidence>`, `grounds: "clipped" \| "out-of-context" \| "does-not-support" \| "secondary" \| "other"`                                                                                                                                                                                                                                                                                                                                                                                                        |
| `gap`           | `protocol: Ref<protocol>`, `subquestion`, `missing`, `searched: non-empty Ref<receipt>[]`, `close`. A gap without its searches is refused (principle 6). The `evidence.gap` call's receipt names the gap in `written`                                                                                                                                                                                                                                                                                                      |
| `metadata`      | `source: Ref<source>`, `field`, `value: Json` (an agent's proposed citation field)                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `lens-choice`   | `subject: non-empty ExactRef[]`, `chosen: LensPin \| "none"`                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `integrity`     | `mode` (an open name: `thin-evidence`, the critic's call on whether a sub-question's evidence is enough, resting on its claims and their counting evidence; later `strawman`), `verdict: "pass" \| "fail"`, `rests: non-empty ExactRef[]` (sorted, any kind). A model-judged integrity verdict (revision 2). The deterministic checks are the program's measurements and are recorded as artifacts, never as a judgment                                                                                                    |
| `disputed-part` | `evidence: Ref<evidence>`, `part` (words of the evidence's claim, copied exactly, hedges included). Which part of the claim a detractor disputes (revision 2). The graph refuses it unless the evidence challenges or qualifies its claim and the claim's text contains `part`                                                                                                                                                                                                                                             |
| `review`        | `answer: Ref<artifact>`, `focus: "general" \| "method" \| "statistics" \| "citations"`, `models: { reviewer, writer }` (each `providerID/modelID` as the program saw it on the record's model receipts, or `unknown`), `findings: non-empty [{ sentence, issue, basis: Ref<claim \| evidence \| fragment>, change }]`. `sentence` numbers a sentence of the answer from 1; `reason` says what held up. An independent reader's review of a composed answer (revision 5). Advisory: no tier, check or refusal depends on it |

### Decision variants

A decision's `objectId` is derived from its `type` and subject, so the object's head is "the latest ruling" on that subject.

| `type`                 | Fields                                                                                                                                                                                                                                                                                                                                                                  |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `adoption`             | `claim: Ref<claim>`, `evidence: Ref<evidence>[]` (what was read), `ruling: "adopt" \| "reject"`                                                                                                                                                                                                                                                                         |
| `challenge`            | `evidence: Ref<evidence>`, `grounds` (as in judgments)                                                                                                                                                                                                                                                                                                                  |
| `challenge-ruling`     | `challenge: Ref<judgment \| decision>`, `ruling: "upheld" \| "dismissed"`                                                                                                                                                                                                                                                                                               |
| `metadata`             | `source: Ref<source>`, `field`, `value: Json` (the researcher's citation field)                                                                                                                                                                                                                                                                                         |
| `lens-setting`         | `subject: non-empty ExactRef[]`, `lens: LensPin \| "none"`, `overrides: Ref<judgment> \| "none"`                                                                                                                                                                                                                                                                        |
| `lens-adoption`        | `manifest: Ref<artifact>`, `ruling: "adopt" \| "reject"`                                                                                                                                                                                                                                                                                                                |
| `integrity-acceptance` | `protocol: Ref<protocol>`, `check`, `finding` (the finding's key in its check), `rests: Digest` (the canonical digest of the sorted refs the finding rests on), `verdict: Ref<artifact>` (the verdict the researcher read). Subject: the protocol object, `check` and `finding`. The reason is required. Revision 2                                                     |
| `review-acceptance`    | `review: Ref<judgment>` (a `review`), `finding` (its number in the review, from 1), `answer: Ref<artifact>` (the review's answer, which the researcher read), `rests: Digest` (the canonical digest of the sorted refs the finding rests on: its sentence's claim, if any, and its basis). Subject: the review object and `finding`. The reason is required. Revision 5 |

`attestation` is `{ level: "tty" \| "tui-gesture" \| "unattested", surface }`. An agent can run shell commands, so a ruling only counts toward a tier when its level is not `unattested`.

### Receipt steps

| `kind`    | Fields                                                                                                                                                              |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tool`    | `tool`, `version`, `replay: "rerun" \| "stored"`, `input: Blob`, `output: Blob \| "none"`                                                                           |
| `script`  | `script: Blob`, `engine: { id, version }`, `clock`, `seed`, `calls: [{ tool, version, input: Blob, output: Blob \| { error } }]` in order, `result: Blob \| "none"` |
| `model`   | `provider`, `model`, `request: Blob` (the context manifest), `response: Blob \| "none"`                                                                             |
| `command` | `command`, `input: Blob` (a researcher command)                                                                                                                     |

`replay` says how replay checks a tool: `rerun` runs it again and compares digests (deterministic tools); `stored` answers from the stored output (fetches, searches). A script replays from its call log with the recorded clock and seed.

`outcome` is `{ status: "ok" }`, `{ status: "failed", error }` or `{ status: "refused", refusal }`. `refusal` is one of `lens-works-missing { missing: non-empty Digest[] }`, `not-shown { fragment: Ref<fragment> }`, `no-match`, `ambiguous-match`, `refind-unresolved { fragment: Ref<fragment>, against: Ref<representation> }` or `refind-ambiguous { fragment, against }`. An unforeseen refusal is a `failed` outcome.

`lenses: []` means no lens was in force.

## Derived, never stored

### Blobs a revision needs

`ResearchRecord.blobs(revision)` lists the stored files a revision needs, sorted and unique. The store refuses a commit until each is admitted, and `verify` checks each is present and intact.

| Digest field                                                                                                                                            | Required blob                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `source` field origins: a service's `response`, a file's `copy`                                                                                         | Yes                                                                                 |
| `copy.blob`; `representation.blob` and `tree`; `fragment.representationDigest`; `artifact.output`                                                       | Yes                                                                                 |
| Every `Blob` in a receipt step: tool `input` and `output`, `script`, call inputs and outputs, `result`, model `request` and `response`, command `input` | Yes, except `"none"` and a call output that is an error                             |
| `SkillPin.digest`                                                                                                                                       | No. It digests a file map; how skill files stay reachable is a later layer's choice |
| `LensPin.digest`                                                                                                                                        | No. The manifest is an artifact's output, required there                            |
| `lens-works-missing.missing`                                                                                                                            | No. Those works are absent by definition                                            |

A test walks every vector body and fails on a digest that is neither listed nor exempt.

### Effective citation

A source's citation fields come from its program revision, overridden by attested researcher `metadata` decisions, then by agent `metadata` judgments where neither has the field. Within one voice the latest commit wins. Two agent judgments on the same field of one source in the same commit are ordered by revision id, and the greater wins, so every reader of the same revisions and sequences reads the same field; a researcher decision cannot tie, because its object id is derived from the source and field and one object has at most one revision in a commit. A field from a judgment carries the `agent-metadata` flag.

### Standing rulings

A decision object's standing ruling is its latest **attested** revision at the fence. An unattested revision counts for nothing and does not displace an attested one under it.

### What an object is about

No revision may change what its object is about: a judgment keeps its type and target, and an evidence object keeps its claim object. Otherwise an agent could revise an upheld challenge into a support judgment, or re-point evidence at another claim. Decisions need no rule, because their object id is derived from their subject. The graph also refuses a gap or computation that cites a failed or refused receipt.

### Tier

Computed per claim revision from the graph at a sequence fence, plus facts the caller supplies: which fragments verified against their bytes, which fragments were in the writing session's shown set before the evidence was written, and which computation runs replayed.

Evidence counts unless a standing `challenge-ruling` upheld a challenge to that exact evidence revision; upheld rulings are found from the rulings, so revising the challenge cannot erase one. A corrected evidence revision starts unchallenged. A challenge, from a head judgment or a standing researcher decision, is open until ruled.

| Tier          | When                                                                                                                                                                                                                                          |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `adopted`     | The standing `adoption` ruling for this claim object adopts this exact claim revision                                                                                                                                                         |
| `computed`    | Otherwise, a counting `supports` evidence with a computation basis whose run replayed, and whose output artifact names at least one fragment among its `inputs`, every one of which verified and, when an agent wrote the evidence, was shown |
| `quoted`      | Otherwise, a counting `supports` evidence whose every cited fragment verified and, when an agent wrote it, was shown                                                                                                                          |
| `unsupported` | Otherwise                                                                                                                                                                                                                                     |

A computation's inputs are numbers its author supplied, so the fragments its artifact names are what ground it: a computation over no fragment cannot outrank a quote. Its fragments count toward the flags below the same as cited ones.

Flags qualify a tier and render wherever it does: `abstract-only`, `secondary`, `ocr`, `agent-metadata`, `doi-unverified` (the head at the fence of a source whose copy the claim's fragments come from keeps a DOI under the identifier scheme `doi-unverified`: a DOI given for the copy that its check could not confirm, which may name another work; a later source revision that confirms a DOI drops that identifier and so clears the flag; revision 6), `contested` (an open challenge to any of the claim's evidence, or an upheld challenge to evidence an adoption read), `stale` (an unresolved re-find, until the fragment object is placed on that text; an ambiguous re-find is the researcher's to place, not stale), `rejected` (the standing adoption ruling rejects this exact claim revision). A corrected claim starts neither adopted nor rejected.

### Snapshot basis

`claimBasis` (Ivory's `claim-basis@1`, adapted) collects what a reader needs to recompute every tier and flag an output shows. A snapshot names the rule that computed its members in `basisRule`, and the graph refuses a snapshot whose `basis` and `closureCount` are not what that rule computes at its fence.

Both rules start from the same core. At the `asOfSeq` fence, the core is: the selected claims; the head evidence for them; the standing adoption rulings on those claim objects; the head support and challenge judgments and standing challenge decisions on that evidence or on evidence an adoption read; any other challenge revision to that evidence that a standing ruling rules on, head or not; the standing rulings on those challenges; and lens choices and settings naming a selected claim or its evidence.

**`claim-basis@1`.** The basis is the core, the citation amendments for every source the core reaches, and the receipts that wrote any of these. The members are the basis plus everything reached by following refs and parents forward. A receipt's `written` list is not followed, and nothing is followed out of an earlier snapshot. Its members are therefore not always a record a reader can use alone:

- They can fail to load: a member receipt names everything it wrote, and a member snapshot names its whole basis, but neither is followed.
- A fragment a re-find could not place reads as current, because no ref reaches the refused re-find.
- An older revision of a source, a fragment, evidence or a challenge can read as its object's head, because later revisions of a member's object are not members.

Snapshots written under `claim-basis@1` keep their ids and still check, and the graph still accepts new ones. A writer should use `claim-basis@2`.

**`claim-basis@2`** (revision 4). The members are the smallest set that holds the core and is closed under these rules:

1. Every ref and parent of a member is a member. A receipt's `written` and a snapshot's `output`, `selected` and `basis` are refs like any other.
2. Every revision of a member's object at or before the fence is a member.
3. The citation amendments standing on a member source at the fence are members: the agents' head `metadata` judgments and the researcher's standing `metadata` decisions.
4. Every receipt at or before the fence that refused a re-find of a member fragment object as `refind-unresolved` is a member.
5. Every receipt at or before the fence that wrote a basis revision is a member.

The basis is the core plus what rules 3, 4 and 5 add. Rule 2 adds members the basis does not name. Each rule only adds, so the result does not depend on the order the rules are applied in.

What a `claim-basis@2` snapshot promises, given the same facts (`verified`, `shown`, `replayed`, which the record cannot state about itself):

- The members, at their own commit sequences, load as a graph.
- That graph gives each selected claim the tier and flags the full record gives it at the fence, and each member source the same citation fields.
- The rule run on that graph returns the same basis and members.
- An earlier snapshot among the members, under either rule, still checks there.

The members are worked out from the selected claims, not from the snapshot, so the snapshot's own `output` artifact is not among them. What travels with a snapshot revision (`Basis.carried`) is the snapshot, its members, and what the snapshot reaches under rules 1 and 2 at its fence: its output artifact, what that artifact refers to, and the head at the fence of each object met that is not a member. Under `claim-basis@2` that set loads as a graph, the snapshot checks there, and each selected claim reads the tier and flags its members give it. An exporter of a snapshot writes that set.

The cost is size. One receipt brings everything written beside a basis revision, and an earlier snapshot used as an input brings its whole basis. On the frozen vectors the same output has 14 members under `claim-basis@1` and 17 under `claim-basis@2`.

### Review

A `review` judgment is the record of an independent reader of a composed answer: an agent that did not write it, reading the stored answer view, its claims and quotes, and nothing else. It is advisory by design. No tier, integrity check or refusal reads it, so a model never gates a record; a missing review (an outage, an absent key) leaves the answer standing. The graph checks that each finding's `basis` is a claim, evidence or fragment the record holds and that `answer` is an artifact; the program that writes it checks that `sentence` is one the answer has and that the answer is a stored answer of the run.

`models` names the model the reviewer ran on and the model the writer composed with, so a reader can weigh the review: model errors are correlated, more so within a family, and a model favours its own outputs when judging. Which family a model belongs to is derived from its id, never stored.

A `review-acceptance` stands only while its finding rests on the same revisions (`rests`), like an integrity acceptance. Accepting a finding never blocks or changes the answer; it records that the researcher agrees the change is needed.

### Lens labels

"Agent-made" (the manifest artifact's `context.initiator` is an agent and no `lens-adoption` adopts it) and "hypothesis" (the manifest lists no founding works) are derived. A missing founding work is refused by the loader at run start and recorded as `lens-works-missing`.

## Fragment verification

`verifyFragment` takes either a fragment in a graph with its representation's bytes, or a bare `{ representationDigest, selector, bytes }` whose selector it parses first (integer offsets, the `utf8-bytes@1` profile, a well-formed quote). It checks the bytes' digest, UTF-8 validity of the whole text, code point boundaries, and exact byte equality of the quote. It never normalizes or remaps.

## Vectors

`test/vectors/canonical-json.json` is Ivory's file, unchanged. `test/vectors/revisions.json` freezes new identities: one revision per kind, each variant of `judgment`, `decision`, `step` and `refusal`, the lens fields, quote checks including malformed selectors, and envelope refusals (edited body, extra field, unknown kind, later schema, wrong voice). `test/vectors/revisions-sha3-256.json` is the same project built with `sha3-256` (`bun test/vectors/build.ts sha3-256`), so each algorithm has its own frozen identities. TypeScript and the Python verifier in `python/` must agree on every entry. The Python verifier checks identity, envelope, voices, quotes and skill digests; body shapes are the TypeScript parser's alone.
