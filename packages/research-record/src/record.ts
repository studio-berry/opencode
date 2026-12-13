export * as ResearchRecord from "./record.js"

import { Schema } from "effect"
import { Canonical, ContractError } from "./canonical.js"
import { Ref } from "./ref.js"

export const CONTRACT = "research-record@1"

/**
 * The contract's revision. A revision only adds variants to a closed union; every revision written under an earlier
 * one still parses, with the same id. Changing an existing variant or field needs a new schema, never a revision.
 * Revision 2 added the `integrity` and `disputed-part` judgments and the `integrity-acceptance` decision.
 * Revision 3 let a digest name SHA3-256 as well as SHA-256 (`sha3-256:`). A project uses one algorithm throughout, and a
 * revision whose digests name two is refused. Every revision 2 record is a SHA-256 record and keeps its ids.
 * Revision 4 added the `claim-basis@2` snapshot basis rule, whose members are a record a reader can load on their own.
 * Revision 5 added the `review` judgment (an independent reader's findings on a composed answer) and the
 * `review-acceptance` decision (the researcher accepts one finding).
 * Revision 6 added the `doi-unverified` tier flag: a derivation change with no new variant, so every revision 5 record
 * parses and keeps its ids, and a revision 5 reader shows no such flag.
 */
export const REVISION = 6

const check = <T>(predicate: (value: T) => boolean, message: string) =>
  Schema.makeFilter<T>((value) => predicate(value) || message)

/** A non-blank string: names, ids and anything a reader must be able to see. */
const Name = Schema.String.check(check((value: string) => value.trim() !== "", "a non-blank string"))
const Text = Schema.String
const Count = Schema.Number.check(
  check((value: number) => Number.isSafeInteger(value) && value >= 0, "a safe integer >= 0"),
)
const Ordinal = Schema.Number.check(
  check((value: number) => Number.isSafeInteger(value) && value >= 1, "a safe integer >= 1"),
)
const Time = Schema.String.check(
  check(
    (value: string) =>
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/.test(value) &&
      !Number.isNaN(Date.parse(value)) &&
      // Date.parse rolls 2026-02-30 over to March 2, so a real calendar time must survive the round trip.
      new Date(Date.parse(value)).toISOString().slice(0, 19) === value.slice(0, 19),
    "an RFC 3339 UTC time",
  ),
)
const Digest = Schema.String.check(
  check(Canonical.isDigest, "sha256: or sha3-256: followed by 64 lowercase hex digits"),
)
const None = Schema.Literal("none")
const orNone = <S extends Schema.Top>(schema: S) => Schema.Union([schema, None])

export const Voice = Schema.Literals(["program", "agent", "researcher"])
export type Voice = typeof Voice.Type

export const Principal = Schema.Struct({ voice: Voice, id: Name })
export interface Principal extends Schema.Schema.Type<typeof Principal> {}

/** A stored file and the schema its bytes follow. Blob schemas are frozen by the layer that owns them, not here. */
export const Blob = Schema.Struct({ digest: Digest, schema: orNone(Name) })
export interface Blob extends Schema.Schema.Type<typeof Blob> {}

export const LensPin = Schema.Struct({ id: Name, version: Name, digest: Digest })
export interface LensPin extends Schema.Schema.Type<typeof LensPin> {}

/** `digest` is the canonical digest of the skill's `{ path: blobDigest }` file map; the files are kept as blobs. */
export const SkillPin = Schema.Struct({ name: Name, digest: Digest })
export interface SkillPin extends Schema.Schema.Type<typeof SkillPin> {}

export const Context = Schema.Struct({
  run: orNone(Name),
  session: orNone(Name),
  message: orNone(Name),
  call: orNone(Name),
  /** Who asked for the step: an agent cutting a fragment, or the researcher at a command. */
  initiator: Principal,
})
export interface Context extends Schema.Schema.Type<typeof Context> {}

export const Selector = Schema.Struct({
  profile: Schema.Literal("utf8-bytes@1"),
  start: Count,
  end: Count,
  quote: Text,
})
export interface Selector extends Schema.Schema.Type<typeof Selector> {}

const Span = Schema.Struct({ start: Count, end: Count })

const Grounds = Schema.Literals(["clipped", "out-of-context", "does-not-support", "secondary", "other"])

const Origin = Schema.Union([
  Schema.Struct({ by: Schema.Literal("service"), service: Name, response: Digest }),
  Schema.Struct({ by: Schema.Literal("file"), copy: Digest }),
])

export const Source = Schema.Struct({
  type: Name,
  identifiers: Schema.Array(Schema.Struct({ scheme: Name, value: Name })),
  fields: Schema.Record(Schema.String, Schema.Struct({ value: Schema.Json, origin: Origin })),
})

export const Copy = Schema.Struct({
  source: Ref.Exact,
  blob: Digest,
  mediaType: Name,
  size: Count,
  content: Schema.Literals(["full-text", "abstract"]),
  retrieved: Schema.Struct({
    from: Name.check(check((value: string) => value === "file" || URL.canParse(value), "a URL or 'file'")),
    at: Time,
  }),
  licence: orNone(Name),
})

export const Representation = Schema.Struct({
  copy: Ref.Exact,
  blob: Digest,
  extractor: Schema.Struct({ id: Name, version: Name }),
  tree: Blob,
  ocr: Schema.Boolean,
})

export const Fragment = Schema.Struct({
  representation: Ref.Exact,
  representationDigest: Digest,
  selector: Selector,
  before: Text,
  after: Text,
  page: orNone(
    Schema.Struct({
      number: Ordinal,
      boxes: Schema.Array(Schema.Tuple([Schema.Number, Schema.Number, Schema.Number, Schema.Number])),
    }),
  ),
})

export const Claim = Schema.Struct({
  text: Name,
  scope: Text,
  addresses: orNone(Schema.Struct({ protocol: Ref.Exact, subquestion: Name })),
})

const Cited = Schema.Struct({
  fragment: Ref.Exact,
  read: Schema.NonEmptyArray(Span),
  insertions: Schema.Array(Schema.Struct({ at: Count, text: Name })),
  secondary: Schema.Union([Schema.Struct({ of: orNone(Ref.Exact) }), Schema.Literal("no")]),
})
export interface Cited extends Schema.Schema.Type<typeof Cited> {}

export const Evidence = Schema.Struct({
  claim: Ref.Exact,
  role: Schema.Literals(["supports", "challenges", "qualifies", "contextualizes"]),
  basis: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("quote"), cited: Schema.NonEmptyArray(Cited) }),
    Schema.Struct({ kind: Schema.Literal("computation"), run: Ref.Exact, output: Ref.Exact }),
  ]),
  note: Text,
})

/** What a review reads for (revision 5): the whole answer, or its method, statistics or citations. */
export const REVIEW_FOCUS = ["general", "method", "statistics", "citations"] as const

const judged = <const T extends string, F extends Schema.Struct.Fields>(type: T, fields: F) =>
  Schema.Struct({ type: Schema.Literal(type), reason: Name, ...fields })

export const Judgment = Schema.Union([
  judged("screening", {
    source: Ref.Exact,
    protocol: Ref.Exact,
    call: Schema.Literals(["include", "exclude", "unsure"]),
  }),
  judged("support", { evidence: Ref.Exact, opinion: Schema.Literals(["supports", "partly"]) }),
  judged("challenge", { evidence: Ref.Exact, grounds: Grounds }),
  judged("gap", {
    protocol: Ref.Exact,
    subquestion: Name,
    missing: Name,
    searched: Schema.NonEmptyArray(Ref.Exact),
    close: Name,
  }),
  judged("metadata", { source: Ref.Exact, field: Name, value: Schema.Json }),
  judged("lens-choice", { subject: Schema.NonEmptyArray(Ref.Exact), chosen: orNone(LensPin) }),
  // Revision 2: a model-judged integrity verdict (#63: the critic's thin-evidence call, later the strawman check). The deterministic checks
  // are the program's measurements and are recorded as artifacts, never as an agent's judgment.
  judged("integrity", {
    mode: Name,
    verdict: Schema.Literals(["pass", "fail"]),
    rests: Schema.NonEmptyArray(Ref.Exact),
  }),
  // Revision 2: which words of the claim a detractor disputes, copied exactly, hedges included, so a detractor is held
  // to the claim as it was made. The graph refuses a part the claim's text does not contain.
  judged("disputed-part", { evidence: Ref.Exact, part: Name }),
  // Revision 5: an independent review of a composed answer, by a reader that did not write it, on a model the program
  // records (`models`), so a reader can weigh whether reviewer and writer share a model family. `reason` says what held
  // up; each finding names a sentence of the answer (numbered from 1), what is wrong with it, the claim, evidence or
  // fragment it rests on, and the change it recommends. Advisory: no tier or check depends on it.
  judged("review", {
    answer: Ref.Exact,
    focus: Schema.Literals(REVIEW_FOCUS),
    models: Schema.Struct({ reviewer: Name, writer: Name }),
    findings: Schema.NonEmptyArray(Schema.Struct({ sentence: Ordinal, issue: Name, basis: Ref.Exact, change: Name })),
  }),
])

const Attestation = Schema.Struct({ level: Schema.Literals(["tty", "tui-gesture", "unattested"]), surface: Name })

const ruled = <const T extends string, F extends Schema.Struct.Fields>(type: T, fields: F) =>
  Schema.Struct({ type: Schema.Literal(type), reason: Text, attestation: Attestation, ...fields })

export const Decision = Schema.Union([
  ruled("adoption", {
    claim: Ref.Exact,
    evidence: Schema.Array(Ref.Exact),
    ruling: Schema.Literals(["adopt", "reject"]),
  }),
  ruled("challenge", { evidence: Ref.Exact, grounds: Grounds }),
  ruled("challenge-ruling", { challenge: Ref.Exact, ruling: Schema.Literals(["upheld", "dismissed"]) }),
  ruled("metadata", { source: Ref.Exact, field: Name, value: Schema.Json }),
  ruled("lens-setting", {
    subject: Schema.NonEmptyArray(Ref.Exact),
    lens: orNone(LensPin),
    overrides: orNone(Ref.Exact),
  }),
  ruled("lens-adoption", { manifest: Ref.Exact, ruling: Schema.Literals(["adopt", "reject"]) }),
  // Revision 2: the researcher accepts one integrity finding in a run, having read the verdict that reported it. It
  // stands only while the finding still rests on the same revisions (`rests`), so changed evidence reopens it.
  ruled("integrity-acceptance", {
    protocol: Ref.Exact,
    check: Name,
    finding: Name,
    rests: Digest,
    verdict: Ref.Exact,
  }),
  // Revision 5: the researcher accepts one finding of a review (numbered from 1), having read the answer it is on. Like
  // an integrity acceptance it binds a digest of what the finding rests on (`rests`: its sentence's claim and its basis),
  // so a revised claim or basis reopens it.
  ruled("review-acceptance", {
    review: Ref.Exact,
    finding: Ordinal,
    answer: Ref.Exact,
    rests: Digest,
  }),
])

export const Protocol = Schema.Struct({
  question: Name,
  scope: Schema.Struct({ in: Schema.Array(Name), out: Schema.Array(Name) }),
  subquestions: Schema.NonEmptyArray(Schema.Struct({ id: Name, text: Name })),
  criteria: Schema.Array(Name),
  plan: Text,
  effort: Name,
  budgets: Schema.Record(Schema.String, Schema.Union([Schema.Number, Schema.Boolean, Schema.String])),
})

export const Artifact = Schema.Struct({
  inputs: Schema.Array(Ref.Exact),
  output: Schema.Struct({ digest: Digest, schema: orNone(Name), mediaType: Name }),
  transformation: Name,
})

const Step = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("tool"),
    tool: Name,
    version: Name,
    replay: Schema.Literals(["rerun", "stored"]),
    input: Blob,
    output: orNone(Blob),
  }),
  Schema.Struct({
    kind: Schema.Literal("script"),
    script: Blob,
    engine: Schema.Struct({ id: Name, version: Name }),
    clock: Time,
    seed: Name,
    calls: Schema.Array(
      Schema.Struct({
        tool: Name,
        version: Name,
        input: Blob,
        output: Schema.Union([Blob, Schema.Struct({ error: Name })]),
      }),
    ),
    result: orNone(Blob),
  }),
  Schema.Struct({ kind: Schema.Literal("model"), provider: Name, model: Name, request: Blob, response: orNone(Blob) }),
  Schema.Struct({ kind: Schema.Literal("command"), command: Name, input: Blob }),
])

const Refusal = Schema.Union([
  Schema.Struct({ code: Schema.Literal("lens-works-missing"), missing: Schema.NonEmptyArray(Digest) }),
  Schema.Struct({ code: Schema.Literal("not-shown"), fragment: Ref.Exact }),
  Schema.Struct({ code: Schema.Literal("no-match") }),
  Schema.Struct({ code: Schema.Literal("ambiguous-match") }),
  Schema.Struct({ code: Schema.Literal("refind-unresolved"), fragment: Ref.Exact, against: Ref.Exact }),
  Schema.Struct({ code: Schema.Literal("refind-ambiguous"), fragment: Ref.Exact, against: Ref.Exact }),
])

export const Receipt = Schema.Struct({
  at: Schema.Struct({ started: Time, ended: Time }),
  step: Step,
  written: Schema.Array(Ref.Exact),
  skills: Schema.Array(SkillPin),
  lenses: Schema.Array(LensPin),
  outcome: Schema.Union([
    Schema.Struct({ status: Schema.Literal("ok") }),
    Schema.Struct({ status: Schema.Literal("failed"), error: Name }),
    Schema.Struct({ status: Schema.Literal("refused"), refusal: Refusal }),
  ]),
})

/** The snapshot basis rules, oldest first. `Basis.claim` computes each. */
export const BASIS_RULES = ["claim-basis@1", "claim-basis@2"] as const

export const Snapshot = Schema.Struct({
  basisRule: Schema.Literals(BASIS_RULES),
  output: Ref.Exact,
  selected: Schema.NonEmptyArray(Ref.Exact),
  asOfSeq: Count,
  members: Schema.Struct({ basis: Schema.Array(Ref.Exact), closureCount: Count }),
})

/** Which voices may write each kind. Only `judgment` holds an agent's assessment and only `decision` a ruling. */
export const Writers = {
  source: ["program"],
  copy: ["program"],
  representation: ["program"],
  fragment: ["program"],
  claim: ["agent", "researcher"],
  evidence: ["agent", "researcher"],
  judgment: ["agent"],
  decision: ["researcher"],
  protocol: ["agent", "researcher"],
  artifact: ["program"],
  receipt: ["program"],
  snapshot: ["program"],
} as const satisfies { [kind: string]: readonly Voice[] }

export type Kind = keyof typeof Writers
export const Kinds = Object.keys(Writers) as Kind[]

const envelope = <K extends Kind, B extends Schema.Top>(kind: K, body: B) =>
  Schema.Struct({
    projectId: Ref.Id,
    kind: Schema.Literal(kind),
    schema: Schema.Literal(`${kind}@1` as const),
    objectId: Ref.Id,
    parent: orNone(Ref.Exact),
    author: Principal,
    context: orNone(Context),
    body,
  })

export const Preimage = Schema.Union([
  envelope("source", Source),
  envelope("copy", Copy),
  envelope("representation", Representation),
  envelope("fragment", Fragment),
  envelope("claim", Claim),
  envelope("evidence", Evidence),
  envelope("judgment", Judgment),
  envelope("decision", Decision),
  envelope("protocol", Protocol),
  envelope("artifact", Artifact),
  envelope("receipt", Receipt),
  envelope("snapshot", Snapshot),
])
export type Preimage = typeof Preimage.Type
export type PreimageOf<K extends Kind> = Extract<Preimage, { kind: K }>
export type Revision<K extends Kind = Kind> = PreimageOf<K> & { readonly revisionId: Canonical.Digest }
export type Body<K extends Kind> = PreimageOf<K>["body"]

const typesOf = (union: { readonly members: readonly Schema.Top[] }) =>
  union.members.map((member) => (member as unknown as { fields: { type: { literal: string } } }).fields.type.literal)
const JUDGMENTS: readonly string[] = typesOf(Judgment)
const DECISIONS: readonly string[] = typesOf(Decision)

const FIELDS = ["projectId", "kind", "schema", "objectId", "parent", "author", "context", "body"] as const
const decodePreimage = Schema.decodeUnknownExit(Preimage, { onExcessProperty: "error" })

/** Parses a revision preimage: no coercion, no defaults, no unknown fields, and only a voice the kind admits. */
export function parsePreimage(input: unknown): Preimage {
  Canonical.json(input)
  const kind = kindOf(input)
  const result = decodePreimage(input)
  if (result._tag === "Failure" && (kind === "judgment" || kind === "decision")) {
    const body = (input as { readonly body?: unknown }).body
    const type = Canonical.isPlainObject(body) ? body.type : undefined
    if (typeof type === "string" && !(kind === "judgment" ? JUDGMENTS : DECISIONS).includes(type))
      throw new ContractError(
        "unsupported-schema",
        `${kind} type ${type} is not in revision ${REVISION} of ${CONTRACT}; a reader of a later revision may know it`,
      )
  }
  if (result._tag === "Failure" && kind === "snapshot") {
    const body = (input as { readonly body?: unknown }).body
    const rule = Canonical.isPlainObject(body) ? body.basisRule : undefined
    if (typeof rule === "string" && !(BASIS_RULES as readonly string[]).includes(rule))
      throw new ContractError(
        "unsupported-schema",
        `basis rule ${rule} is not in revision ${REVISION} of ${CONTRACT}; a reader of a later revision may know it`,
      )
  }
  if (result._tag === "Failure")
    throw new ContractError("invalid-record", `not a valid ${kind}@1 revision: ${String(result.cause)}`)
  const preimage = result.value
  if (!(Writers[preimage.kind] as readonly Voice[]).includes(preimage.author.voice))
    throw new ContractError("invalid-author", `${preimage.kind} is written by ${Writers[preimage.kind].join(" or ")}`)
  if (preimage.parent !== "none" && preimage.parent.objectId !== preimage.objectId)
    throw new ContractError("invalid-history", "a parent is a revision of the same object")
  refs(preimage).forEach((dependency) => Ref.parse(dependency.ref, preimage.projectId))
  if (preimage.parent !== "none") Ref.parse(preimage.parent, preimage.projectId)
  validate(preimage)
  return preimage
}

/** Parses a revision and checks that its id is the digest of its preimage. */
export function parse(input: unknown): Revision {
  if (!Canonical.isPlainObject(input) || !("revisionId" in input))
    throw new ContractError("invalid-record", "a revision has a revisionId")
  const { revisionId, ...rest } = input
  const preimage = parsePreimage(rest)
  if (!Canonical.isDigest(revisionId) || !Canonical.digestMatches(preimage, revisionId))
    throw new ContractError("digest-mismatch", "revisionId is not the digest of the revision's preimage")
  assertAlgorithm(preimage, Canonical.algorithmOf(revisionId))
  return { ...preimage, revisionId }
}

const decodeSelector = Schema.decodeUnknownExit(Selector, { onExcessProperty: "error" })

/** Parses a bare selector, as a lens category's defining passage carries one outside any revision. */
export function parseSelector(input: unknown): Selector {
  const result = decodeSelector(input)
  // A lone surrogate would be encoded as U+FFFD and could then match stored bytes it does not spell.
  if (result._tag === "Failure" || !result.value.quote.isWellFormed())
    throw new ContractError(
      "selector-mismatch",
      "a selector is utf8-bytes@1 with integer offsets and a well-formed quote",
    )
  return result.value
}

/** Builds a revision from a preimage, parsing it first. Its id is hashed with `algorithm`, which is the project's. */
export function create(input: unknown, algorithm: Canonical.Algorithm = Canonical.DEFAULT_ALGORITHM): Revision {
  const preimage = parsePreimage(input)
  assertAlgorithm(preimage, algorithm)
  return { ...preimage, revisionId: Canonical.digest(preimage, algorithm) }
}

/**
 * The digests a revision names besides its own id: the files it cites, the exact revisions it depends on, a decision's
 * object id, an integrity acceptance's `rests`, its skill and lens pins, and the works a `lens-works-missing` refusal
 * names. In one project they all use the project's algorithm.
 */
export function digests(revision: Preimage): readonly Canonical.Digest[] {
  const named = [
    ...blobs(revision),
    ...refs(revision).map((dependency) => dependency.ref.revisionId),
    ...(revision.parent === "none" ? [] : [revision.parent.revisionId]),
    ...(revision.kind === "decision" ? [revision.objectId] : []),
    ...(revision.kind === "decision" &&
    (revision.body.type === "integrity-acceptance" || revision.body.type === "review-acceptance")
      ? [revision.body.rests]
      : []),
    ...pins(revision),
    ...missing(revision),
  ]
  return named.filter(Canonical.isDigest)
}

/** The works a refused receipt says a lens lacked. They are absent by definition, so `blobs` leaves them out. */
function missing(revision: Preimage): readonly string[] {
  if (revision.kind !== "receipt" || revision.body.outcome.status !== "refused") return []
  const refusal = revision.body.outcome.refusal
  return refusal.code === "lens-works-missing" ? refusal.missing : []
}

/** The skill and lens pins a revision carries: a receipt's, a lens choice's and a lens setting's. */
function pins(revision: Preimage): readonly string[] {
  const lens = (pin: LensPin | "none") => (pin === "none" ? [] : [pin.digest])
  if (revision.kind === "receipt")
    return [...revision.body.skills.map((pin) => pin.digest), ...revision.body.lenses.map((pin) => pin.digest)]
  if (revision.kind === "judgment" && revision.body.type === "lens-choice") return lens(revision.body.chosen)
  if (revision.kind === "decision" && revision.body.type === "lens-setting") return lens(revision.body.lens)
  return []
}

/** Refuses a revision that names a digest of another algorithm than `algorithm`. */
export function assertAlgorithm(revision: Preimage, algorithm: Canonical.Algorithm) {
  const other = digests(revision).find((digest) => Canonical.algorithmOf(digest) !== algorithm)
  if (other !== undefined)
    throw new ContractError(
      "algorithm-mismatch",
      `the revision is hashed with ${algorithm} but names ${other}; a project uses one hash algorithm`,
    )
}

export function refOf(revision: Revision): Ref.Exact {
  return { projectId: revision.projectId, objectId: revision.objectId, revisionId: revision.revisionId }
}

/**
 * A decision's object id is derived from what it rules on, so the object's head is the latest ruling on that subject
 * and two rulings on one subject can never sit side by side as separate objects.
 */
export function decisionObjectId(
  decision: Body<"decision">,
  algorithm: Canonical.Algorithm = Canonical.DEFAULT_ALGORITHM,
) {
  return Canonical.digest({ type: decision.type, subject: subjectOf(decision) }, algorithm)
}

function subjectOf(decision: Body<"decision">) {
  if (decision.type === "adoption") return [decision.claim.objectId]
  if (decision.type === "challenge") return [decision.evidence.objectId]
  if (decision.type === "challenge-ruling") return [decision.challenge.objectId]
  if (decision.type === "metadata") return [decision.source.objectId, decision.field]
  if (decision.type === "lens-setting") return decision.subject.map((ref) => ref.objectId)
  if (decision.type === "integrity-acceptance") return [decision.protocol.objectId, decision.check, decision.finding]
  if (decision.type === "review-acceptance") return [decision.review.objectId, decision.finding]
  return [decision.manifest.objectId]
}

export interface Dependency {
  readonly ref: Ref.Exact
  /** The kinds the ref may resolve to. */
  readonly kinds: readonly Kind[]
}

const ANY = [] as const satisfies readonly Kind[]

/** Every ref a revision's body holds, with the kinds each must resolve to. An empty `kinds` admits any kind. */
export function refs(revision: Preimage): readonly Dependency[] {
  const to = (ref: Ref.Exact, ...kinds: Kind[]): Dependency => ({ ref, kinds })
  if (revision.kind === "source" || revision.kind === "protocol") return []
  if (revision.kind === "copy") return [to(revision.body.source, "source")]
  if (revision.kind === "representation") return [to(revision.body.copy, "copy")]
  if (revision.kind === "fragment") return [to(revision.body.representation, "representation")]
  if (revision.kind === "claim")
    return revision.body.addresses === "none" ? [] : [to(revision.body.addresses.protocol, "protocol")]
  if (revision.kind === "evidence") {
    const basis = revision.body.basis
    return [
      to(revision.body.claim, "claim"),
      ...(basis.kind === "computation"
        ? [to(basis.run, "receipt"), to(basis.output, "artifact")]
        : basis.cited.flatMap((cited) => [
            to(cited.fragment, "fragment"),
            ...(cited.secondary !== "no" && cited.secondary.of !== "none" ? [to(cited.secondary.of, "source")] : []),
          ])),
    ]
  }
  if (revision.kind === "judgment") {
    const judgment = revision.body
    if (judgment.type === "screening") return [to(judgment.source, "source"), to(judgment.protocol, "protocol")]
    if (judgment.type === "support" || judgment.type === "challenge" || judgment.type === "disputed-part")
      return [to(judgment.evidence, "evidence")]
    if (judgment.type === "gap")
      return [to(judgment.protocol, "protocol"), ...judgment.searched.map((ref) => to(ref, "receipt"))]
    if (judgment.type === "metadata") return [to(judgment.source, "source")]
    if (judgment.type === "integrity") return judgment.rests.map((ref) => to(ref, ...ANY))
    if (judgment.type === "review")
      return [
        to(judgment.answer, "artifact"),
        ...judgment.findings.map((finding) => to(finding.basis, "claim", "evidence", "fragment")),
      ]
    return judgment.subject.map((ref) => to(ref, ...ANY))
  }
  if (revision.kind === "decision") {
    const decision = revision.body
    if (decision.type === "adoption")
      return [to(decision.claim, "claim"), ...decision.evidence.map((ref) => to(ref, "evidence"))]
    if (decision.type === "challenge") return [to(decision.evidence, "evidence")]
    if (decision.type === "challenge-ruling") return [to(decision.challenge, "judgment", "decision")]
    if (decision.type === "metadata") return [to(decision.source, "source")]
    if (decision.type === "lens-setting")
      return [
        ...decision.subject.map((ref) => to(ref, ...ANY)),
        ...(decision.overrides === "none" ? [] : [to(decision.overrides, "judgment")]),
      ]
    if (decision.type === "integrity-acceptance")
      return [to(decision.protocol, "protocol"), to(decision.verdict, "artifact")]
    if (decision.type === "review-acceptance") return [to(decision.review, "judgment"), to(decision.answer, "artifact")]
    return [to(decision.manifest, "artifact")]
  }
  if (revision.kind === "artifact") return revision.body.inputs.map((ref) => to(ref, ...ANY))
  if (revision.kind === "receipt") {
    const refusal = revision.body.outcome.status === "refused" ? revision.body.outcome.refusal : undefined
    return [
      ...revision.body.written.map((ref) => to(ref, ...ANY)),
      ...(refusal?.code === "not-shown" ? [to(refusal.fragment, "fragment")] : []),
      ...(refusal?.code === "refind-unresolved" || refusal?.code === "refind-ambiguous"
        ? [to(refusal.fragment, "fragment"), to(refusal.against, "representation")]
        : []),
    ]
  }
  return [
    to(revision.body.output, "artifact"),
    ...revision.body.selected.map((ref) => to(ref, "claim")),
    ...revision.body.members.basis.map((ref) => to(ref, ...ANY)),
  ]
}

/**
 * The stored files a revision needs, sorted and unique: the store refuses a commit until each is admitted, and
 * `verify` checks each is present and intact. Not included: pin digests (a skill pin is the digest of a file map, and
 * a lens pin's manifest is an artifact's output, required there) and the works a `lens-works-missing` refusal names,
 * which are absent by definition.
 */
export function blobs(revision: Preimage): readonly Canonical.Digest[] {
  const of = (blob: Blob | "none") => (blob === "none" ? [] : [blob.digest])
  const found = (() => {
    if (revision.kind === "source")
      return Object.values(revision.body.fields).map((field) =>
        field.origin.by === "service" ? field.origin.response : field.origin.copy,
      )
    if (revision.kind === "copy") return [revision.body.blob]
    if (revision.kind === "representation") return [revision.body.blob, revision.body.tree.digest]
    if (revision.kind === "fragment") return [revision.body.representationDigest]
    if (revision.kind === "artifact") return [revision.body.output.digest]
    if (revision.kind !== "receipt") return []
    const step = revision.body.step
    if (step.kind === "tool") return [...of(step.input), ...of(step.output)]
    if (step.kind === "script")
      return [
        ...of(step.script),
        ...step.calls.flatMap((call) => [...of(call.input), ...("error" in call.output ? [] : of(call.output))]),
        ...of(step.result),
      ]
    if (step.kind === "model") return [...of(step.request), ...of(step.response)]
    return of(step.input)
  })()
  return [...new Set(found)].toSorted() as Canonical.Digest[]
}

/**
 * What an object is about, which no revision may change: a judgment's type and target, and the claim an evidence
 * object supports. Decisions need no entry, because their object id is derived from the same thing.
 */
export function about(revision: Preimage) {
  if (revision.kind === "evidence") return revision.body.claim.objectId
  if (revision.kind !== "judgment") return ""
  const judgment = revision.body
  const targets =
    judgment.type === "screening"
      ? [judgment.source.objectId, judgment.protocol.objectId]
      : judgment.type === "support" || judgment.type === "challenge" || judgment.type === "disputed-part"
        ? [judgment.evidence.objectId]
        : judgment.type === "gap"
          ? [judgment.protocol.objectId, judgment.subquestion]
          : judgment.type === "metadata"
            ? [judgment.source.objectId, judgment.field]
            : judgment.type === "integrity"
              ? [judgment.mode, ...judgment.rests.map((ref) => ref.objectId)]
              : judgment.type === "review"
                ? [judgment.answer.objectId, judgment.focus]
                : judgment.subject.map((ref) => ref.objectId)
  return Canonical.json([judgment.type, ...targets])
}

/** Rules a schema cannot state: order, uniqueness, spans and derived ids. */
function validate(revision: Preimage) {
  if (revision.context === "none" && revision.author.voice === "agent")
    refuse("an agent writes only inside a run, so its revisions name their context")
  if (revision.kind === "fragment") {
    const selector = revision.body.selector
    if (
      selector.start >= selector.end ||
      new TextEncoder().encode(selector.quote).length !== selector.end - selector.start
    )
      refuse("a selector is a non-empty span whose quote has exactly end - start bytes")
  }
  if (revision.kind === "evidence" && revision.body.basis.kind === "quote") {
    unique(
      revision.body.basis.cited.map((cited) => Ref.key(cited.fragment)),
      "cited fragments",
    )
    revision.body.basis.cited.forEach((cited) => {
      // Adjacent spans would render a gap marker where the source has no gap.
      if (
        cited.read.some(
          (span, index) => span.start >= span.end || (index > 0 && span.start <= cited.read[index - 1].end),
        )
      )
        refuse("read spans are non-empty, in order, and separated by a gap")
      if (
        cited.insertions.some(
          (insertion) => !cited.read.some((span) => insertion.at >= span.start && insertion.at <= span.end),
        )
      )
        refuse("an insertion sits at the start, end or inside of a read span")
      if (cited.insertions.some((insertion, index) => index > 0 && insertion.at < cited.insertions[index - 1].at))
        refuse("insertions are in order")
    })
  }
  if (revision.kind === "protocol")
    unique(
      revision.body.subquestions.map((item) => item.id),
      "sub-question ids",
    )
  if (revision.kind === "artifact") unique(revision.body.inputs.map(Ref.key), "inputs")
  if (revision.kind === "judgment" && revision.body.type === "gap") sortedRefs(revision.body.searched, "searched")
  if (revision.kind === "judgment" && revision.body.type === "lens-choice") sortedRefs(revision.body.subject, "subject")
  if (revision.kind === "judgment" && revision.body.type === "integrity") sortedRefs(revision.body.rests, "rests")
  if (revision.kind === "decision") {
    // The object id names its own algorithm; `parse` checks that it is the revision's.
    if (
      !Canonical.isDigest(revision.objectId) ||
      revision.objectId !== decisionObjectId(revision.body, Canonical.algorithmOf(revision.objectId))
    )
      throw new ContractError("invalid-record", "a decision's object id is derived from its type and subject")
    if (revision.body.type === "adoption") sortedRefs(revision.body.evidence, "evidence")
    if (revision.body.type === "lens-setting") sortedRefs(revision.body.subject, "subject")
    // Accepting a failure is a ruling with consequences, so it says why.
    if (revision.body.type === "integrity-acceptance" && revision.body.reason.trim() === "")
      refuse("an integrity acceptance gives its reason")
    if (revision.body.type === "review-acceptance" && revision.body.reason.trim() === "")
      refuse("a review acceptance gives its reason")
  }
  if (revision.kind === "receipt") {
    const body = revision.body
    if (instant(body.at.ended) < instant(body.at.started)) refuse("a receipt ends after it starts")
    sortedRefs(body.written, "written")
    sorted(body.skills.map(Canonical.json), "skills")
    sorted(body.lenses.map(Canonical.json), "lenses")
    if (body.outcome.status === "refused" && body.outcome.refusal.code === "lens-works-missing")
      sorted(body.outcome.refusal.missing, "missing")
  }
  if (revision.kind === "snapshot") {
    sortedRefs(revision.body.selected, "selected")
    sortedRefs(revision.body.members.basis, "basis")
  }
}

/** A UTC time as a fixed-width string that orders correctly, down to the nanosecond. */
function instant(value: string) {
  const fraction = value.slice(19, -1).replace(".", "")
  return value.slice(0, 19) + fraction.padEnd(9, "0")
}

function sortedRefs(values: readonly Ref.Exact[], field: string) {
  if (values.some((value, index) => index > 0 && Ref.compare(values[index - 1], value) >= 0))
    refuse(`${field} is sorted and unique`)
}

function sorted(values: readonly string[], field: string) {
  if (values.some((value, index) => index > 0 && values[index - 1] >= value)) refuse(`${field} is sorted and unique`)
}

function unique(values: readonly string[], field: string) {
  if (new Set(values).size !== values.length) refuse(`${field} are unique`)
}

function refuse(message: string): never {
  throw new ContractError("invalid-record", message)
}

function kindOf(input: unknown) {
  if (!Canonical.isPlainObject(input) || FIELDS.some((field) => !Object.hasOwn(input, field)))
    throw new ContractError("invalid-record", `a revision has exactly ${FIELDS.join(", ")}`)
  if (!Kinds.includes(input.kind as Kind))
    throw new ContractError("invalid-record", `unknown kind ${String(input.kind)}`)
  if (input.schema !== `${input.kind}@1`)
    throw new ContractError("unsupported-schema", `unsupported ${String(input.kind)} schema ${String(input.schema)}`)
  return input.kind as Kind
}

/** The digest of a skill: the canonical digest of its `{ path: blobDigest }` file map, in the project's algorithm. */
export function skillDigest(
  files: Readonly<Record<string, Uint8Array>>,
  algorithm: Canonical.Algorithm = Canonical.DEFAULT_ALGORITHM,
) {
  return Canonical.digest(
    Object.fromEntries(Object.entries(files).map(([path, bytes]) => [path, Canonical.blobDigest(bytes, algorithm)])),
    algorithm,
  )
}
