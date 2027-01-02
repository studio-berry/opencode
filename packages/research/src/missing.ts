export * as Missing from "./missing.js"

import { Canonical, Graph, Ref, ResearchRecord } from "@opencode/research-record"
import { Receipt, Sweep, Workspace } from "@opencode/research-library"
import type { Store } from "@opencode/research-store"
import { Absent } from "./absent.js"

/**
 * What stands behind a statement that the library lacks something.
 *
 * A gap used to need a receipt, not a relevant search: "no source gives the rate" was recorded on the strength of any
 * search at all, whatever it had found. Now the program itself searches every readable source for the missing fact
 * (`Sweep`) before the gap is recorded, and hands back the closest passages. The agent quotes one, or dismisses each
 * source with a reason. Then the program records the gap and writes its sentence, which says what was searched for and
 * how much was searched, and never that no source has it.
 *
 * The other half is a check on what is written. A claim or an answer's sentence that says the library lacks something
 * (`Absent`) is refused: the statement belongs to a gap, and an answer's sentence can name one.
 *
 * Neither may leave a run without an answer. All of it together sends an agent back `CAP` times a run at most, a gap
 * `ROUNDS` times, a claim's words once and an answer's drafts `DRAFTS` times; from the wrap-up on, one draft. After that a
 * gap is recorded as not checked, and a sentence is let through and marked.
 *
 * It cannot see a fact that is left out in silence, and it cannot tell a wrong dismissal from a right one: the reason is
 * kept in the record for a reader to judge. No model is asked here.
 */

export const TOOL = "research.missing"
export const VERSION = "1"
export const SCHEMA = "research-missing@1"
export const TRANSFORMATION = "research.missing@1"
export const SWEEP = {
  tool: "research.sweep",
  version: "1",
  schema: "research-sweep@1",
  transformation: "research.sweep@1",
} as const
/** The words a refusal opens with, so that refusals can be told from other failed calls. */
export const REFUSED = "missing-unproven"
/** What a gap's result opens with when the gap was not recorded. */
export const OPEN = "NOT RECORDED YET"

/** How often one run is sent back by this check in all: about as many extra model calls. */
export const CAP = 8
/** How often one gap is sent back: once to look at the matches, once more for those passed over. */
export const ROUNDS = 2
/** How many of a run's drafts are refused for this. */
export const DRAFTS = 2

export const REASONS = ["other period", "other population", "other measure", "not about this"] as const
export interface Dismissal {
  /** The source, by its short address. */
  readonly source: string
  readonly reason: (typeof REASONS)[number]
}

// ---------------------------------------------------------------------------------------------------------------
// The sweep behind a gap

export interface SweepInput {
  readonly run: string
  readonly session: string
  readonly subquestion: string
  readonly terms: Sweep.Terms
  readonly texts: readonly Sweep.Text[]
}

const tidy = (items: readonly string[] | undefined) => [
  ...new Set((items ?? []).map((item) => item.replace(/\s+/g, " ").trim()).filter((item) => item !== "")),
]

/**
 * The terms of a gap, or an error that says what to give. Once it is `late` a gap is recorded whatever it gives, and one
 * without wordings is searched for by its own words.
 */
export function termsOf(
  input: {
    readonly missing: string
    readonly wordings?: readonly string[]
    readonly when_where?: readonly string[]
    readonly unit?: readonly string[]
  },
  late: boolean,
): Sweep.Terms {
  const what = tidy(input.wordings).filter(Sweep.searchable)
  if (new Set(what.map((item) => item.toLowerCase())).size < 2 && !late)
    throw new Error(
      'give at least two different wordings of what is missing, each a few words as a source might print them, such as "union membership rate" and "workers in unions": the program searches every source for them',
    )
  return { what: what.length === 0 ? [input.missing] : what, when: tidy(input.when_where), unit: tidy(input.unit) }
}

/** Runs a sweep and records it; the same sweep over the same texts in one session is recorded once. */
export function sweep(store: Store.Store, call: Receipt.Actor, input: SweepInput) {
  const output = Sweep.run(store, input)
  const digest = store.admit(new TextEncoder().encode(Canonical.json(output))).digest
  const inputs = input.texts.map((text) => text.representation).toSorted(Ref.compare)
  const objectId = `artifact-${Canonical.hexOf(Canonical.digest({ sweep: digest, input: Canonical.json(input) }, store.algorithm)).slice(0, 16)}`
  const existing = store.graph().latest(objectId)?.revision
  if (existing !== undefined) {
    const receipt = store.graph().writers(ResearchRecord.refOf(existing))[0]?.revision
    if (receipt !== undefined) return { output, receipt: ResearchRecord.refOf(receipt) }
  }
  const started = Receipt.now(call)
  const artifact = Receipt.program(
    store,
    call,
    "artifact",
    {
      inputs,
      output: { digest, schema: SWEEP.schema, mediaType: "application/json" },
      transformation: SWEEP.transformation,
    },
    objectId,
  )
  const written = Receipt.commit(
    store,
    { ...call, ...(call.key === undefined ? {} : { key: `${call.key}#sweep` }) },
    started,
    {
      tool: SWEEP.tool,
      version: SWEEP.version,
      replay: "rerun",
      input,
      output,
      schema: { input: `${SWEEP.tool}-input@1`, output: SWEEP.schema },
    },
    [artifact],
  )
  return { output, receipt: written.receipt }
}

/** How one source that came close was settled. */
export interface Settled {
  readonly source: string
  readonly passages: readonly string[]
  readonly by: "dismissed" | "quoted"
  /** The reason given, or the claim that quotes it. */
  readonly why: string
}

/** What a gap's receipt keeps of its check: what was searched for, in which texts, and how each match was settled. */
export interface Checked {
  readonly status: "checked" | "unchecked"
  readonly terms: Sweep.Terms
  readonly sweep: Ref.Exact
  readonly texts: readonly Ref.Exact[]
  readonly unreadable: number
  readonly settled: readonly Settled[]
  /** The sources that came close and were neither quoted nor dismissed. */
  readonly left: readonly string[]
  readonly sentence: string
}

/** What a gap that was sent back keeps: the passages the agent was given. */
interface Round {
  readonly open: { readonly subquestion: string; readonly shown: readonly string[] }
}

/** The outputs of a run's receipts of one tool, oldest first. */
function outputs(store: Store.Reader, graph: Graph.Graph, run: string, tool: string, at: number) {
  return graph.inRun(run).flatMap((entry) => {
    if (entry.seq > at || entry.revision.kind !== "receipt") return []
    const { step } = entry.revision.body
    if (step.kind !== "tool" || step.tool !== tool || step.output === "none") return []
    const session = entry.revision.context === "none" ? "none" : entry.revision.context.session
    return [{ seq: entry.seq, session, output: json(store, step.output.digest) }]
  })
}

/**
 * The times this session was sent back for a gap on a sub-question; `recorded` when it has recorded one there since. The
 * passages of those stay given, so checking a gap again asks only about what is new.
 */
function rounds(store: Store.Reader, graph: Graph.Graph, run: string, session: string, subquestion: string) {
  const own = outputs(store, graph, run, "evidence.gap", graph.lastSeq).filter((item) => item.session === session)
  const recorded = own.findLast((item) => {
    const gap = (item.output as { readonly gap?: string }).gap
    const revision = gap === undefined ? undefined : graph.latest(gap)?.revision
    return revision?.kind === "judgment" && revision.body.type === "gap" && revision.body.subquestion === subquestion
  })
  return own.flatMap((item) => {
    const round = item.output as Partial<Round>
    if (round.open?.subquestion !== subquestion) return []
    return [{ seq: item.seq, shown: round.open.shown, recorded: item.seq < (recorded?.seq ?? -1) }]
  })
}

/** How often this check has sent the run's agents back so far, up to a position in the record. */
export function spent(store: Store.Reader, graph: Graph.Graph, run: string, at = graph.lastSeq) {
  const gaps = outputs(store, graph, run, "evidence.gap", at).filter(
    (item) => (item.output as Partial<Round>).open !== undefined,
  ).length
  return gaps + refusals(store, graph, run, at).length
}

/** A source an agent must settle before its gap is recorded. */
export interface Asked {
  readonly short: string
  readonly title: string
  /** The passages not given to it yet, or none when it has them all and only owes an answer. */
  readonly passages: readonly { readonly address: string; readonly excerpt: Sweep.Excerpt }[]
}

/**
 * Searches every readable source for what a gap says is missing, and settles each source that comes close by the
 * agent's dismissal or by a claim that quotes it. Returns the check to keep with the gap, or what the agent must look at
 * first. `last` records the gap whatever is left, as not checked.
 */
export function settle(
  store: Store.Store,
  call: Receipt.Actor,
  input: {
    readonly subquestion: string
    readonly terms: Sweep.Terms
    readonly dismissed: readonly Dismissal[]
    readonly last: boolean
  },
): { readonly sweep: Ref.Exact } & (
  | { readonly checked: Checked }
  | {
      readonly asked: readonly Asked[]
      readonly round: Round
      readonly searched: number
      readonly unquoted: readonly string[]
      readonly unreadable: readonly string[]
    }
) {
  const { run, session } = call.context as { readonly run: string; readonly session: string }
  const library = Sweep.library(store.graph())
  const { output, receipt } = sweep(store, call, {
    run,
    session,
    subquestion: input.subquestion,
    terms: input.terms,
    texts: library.texts,
  })
  const graph = store.graph()
  const all = rounds(store, graph, run, session, input.subquestion)
  const before = all.filter((round) => !round.recorded)
  const given = new Set(all.flatMap((round) => round.shown))
  const reasons = new Map(
    input.dismissed.map((item) => [
      Workspace.find(graph, item.source.split(":")[0]!)?.short ?? item.source,
      item.reason,
    ]),
  )
  const settled = output.shown.flatMap((match): Settled[] => {
    const passages = match.passages.map((passage) => passage.address)
    const claim = quotedSince(graph, run, match, before[0]?.seq)
    if (claim !== undefined) return [{ source: match.short, passages, by: "quoted", why: claim }]
    const reason = reasons.get(match.short)
    // A source is dismissed on its passages, so a dismissal of one the agent was never given says nothing.
    if (reason === undefined || !passages.every((address) => given.has(address))) return []
    return [{ source: match.short, passages, by: "dismissed", why: reason }]
  })
  const done = new Set(settled.map((item) => item.source))
  const left = output.shown.filter((match) => !done.has(match.short))
  if (left.length > 0 && !input.last && before.length < ROUNDS && spent(store, graph, run) < CAP) {
    const byShort = new Map(library.texts.map((text) => [text.short, text]))
    return {
      sweep: receipt,
      searched: library.texts.length,
      unquoted: unquoted(graph, run, library.texts),
      unreadable: library.unreadable,
      asked: left.map((match) => ({
        short: match.short,
        title: match.title,
        passages: match.passages
          .filter((passage) => !given.has(passage.address))
          .map((passage) => ({
            address: passage.address,
            excerpt: Sweep.excerpt(store, byShort.get(match.short)!, passage.address, input.terms),
          })),
      })),
      round: {
        open: {
          subquestion: input.subquestion,
          shown: left.flatMap((match) => match.passages.map((passage) => passage.address)),
        },
      },
    }
  }
  const status = left.length === 0 ? "checked" : "unchecked"
  const looked = settled.reduce((sum, item) => sum + item.passages.length, 0)
  const quoted = settled.filter((item) => item.by === "quoted").length
  return {
    sweep: receipt,
    checked: {
      status,
      terms: input.terms,
      sweep: receipt,
      texts: library.texts.map((text) => text.representation),
      unreadable: library.unreadable.length,
      settled,
      left: left.map((match) => match.short),
      sentence: sentence(input.terms, {
        texts: library.texts.length,
        unreadable: library.unreadable.length,
        looked,
        quoted,
        left: left.length,
      }),
    },
  }
}

const count = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`

/** A gap in the program's words: what was searched for and how much was searched, never that no source has it. */
function sentence(
  terms: Sweep.Terms,
  found: {
    readonly texts: number
    readonly unreadable: number
    readonly looked: number
    readonly quoted: number
    readonly left: number
  },
) {
  const what = `${[terms.what[0], ...terms.when].join(", ")}${terms.unit.length === 0 ? "" : ` (${terms.unit.join(", ")})`}`
  const dark =
    found.unreadable === 0
      ? ""
      : ` ${count(found.unreadable, "more source")} ${found.unreadable === 1 ? "has" : "have"} no text to search.`
  return found.left === 0
    ? `Not found: ${what}. Searched ${found.texts} of ${count(found.texts, "readable source")}; ${count(found.looked, "passage")} checked.${found.quoted === 0 ? "" : ` The closest passages of ${count(found.quoted, "source")} are quoted in this run's claims.`}${dark}`
    : `Not checked: ${what}. Passages in ${count(found.left, "source")} may bear on it and were not checked before the run ended its search.${dark}`
}

/** The readable sources a run has cut no quote from: a source nobody looked at is among them. */
function unquoted(graph: Graph.Graph, run: string, texts: readonly Sweep.Text[]) {
  const quoted = new Set(
    graph
      .inRun(run)
      .flatMap(({ revision }) => (revision.kind === "fragment" ? [revision.body.representation.objectId] : [])),
  )
  return texts.filter((text) => !quoted.has(text.representation.objectId)).map((text) => text.short)
}

/** A claim of the run that quotes one of a match's passages, by a quote cut after the agent was first sent back. */
function quotedSince(graph: Graph.Graph, run: string, match: Sweep.Match, since: number | undefined) {
  if (since === undefined) return undefined
  const texts = new Set(Workspace.find(graph, match.source)?.representations.map((item) => item.objectId) ?? [])
  for (const { seq, revision } of graph.inRun(run)) {
    if (seq <= since || revision.kind !== "fragment" || !texts.has(revision.body.representation.objectId)) continue
    const { start, end } = revision.body.selector
    if (!match.passages.some((passage) => passage.start < end && passage.end > start)) continue
    for (const link of graph.referrers(revision.objectId))
      if (link.revision.kind === "evidence") return link.revision.body.claim.objectId
  }
  return undefined
}

// ---------------------------------------------------------------------------------------------------------------
// The check on what is written

export interface Input {
  readonly run: string
  readonly asOfSeq: number
  /** A claim as it is written, or an answer's draft. */
  readonly of: "claim" | "answer"
  readonly sentences: readonly { readonly text: string; readonly gap: Ref.Exact | "none" }[]
  /** The library's readable texts, so that a rerun knows which were there. */
  readonly texts: readonly Sweep.Text[]
  /** The run was past its wrap-up point: no claim is refused, and one draft at most. */
  readonly over: boolean
  /** Too little of the budget is left for another try: nothing is refused. */
  readonly last: boolean
}

export interface Finding {
  /** The sentence, numbered from 1, its words, and those that say something is missing. */
  readonly sentence: number
  readonly text: string
  readonly words: string
  readonly status: "refused" | "unresolved"
}

/** A gap as it stands against the library: `stale` when a source added since holds passages nobody checked. */
export interface State {
  readonly gap: Ref.Exact
  readonly status: "checked" | "unchecked" | "stale"
  readonly sentence: string
}

export interface Output {
  readonly schema: typeof SCHEMA
  readonly run: string
  readonly of: Input["of"]
  readonly findings: readonly Finding[]
  readonly gaps: readonly State[]
}

const fold = (text: string) => text.replace(/\s+/g, " ").trim().toLowerCase()

/** The sentences of a draft that say the library lacks something and name no gap. Pure over the record at the fence. */
export function check(store: Store.Reader, graph: Graph.Graph, input: Input): Output {
  const at = input.asOfSeq
  const earlier = refusals(store, graph, input.run, at)
  const drafts = earlier.filter((item) => item.of === "answer").length
  const room = !input.last && spent(store, graph, input.run, at) < CAP
  // The same words are sent back once: an agent that keeps them would keep them again.
  const asked = new Set(
    earlier
      .filter((item) => item.of === input.of)
      .flatMap((item) =>
        item.findings.flatMap((finding) => (finding.status === "refused" ? [fold(finding.text)] : [])),
      ),
  )
  const findings = input.sentences.flatMap((sentence, index): Finding[] => {
    if (sentence.gap !== "none") return []
    const words = Absent.find(sentence.text)
    if (words === undefined) return []
    const open =
      room &&
      !asked.has(fold(sentence.text)) &&
      (input.of === "claim" ? !input.over : drafts < (input.over ? 1 : DRAFTS))
    return [{ sentence: index + 1, text: sentence.text, words, status: open ? "refused" : "unresolved" }]
  })
  return {
    schema: SCHEMA,
    run: input.run,
    of: input.of,
    findings,
    gaps: input.of === "claim" ? [] : states(store, graph, input.run, input.texts, at),
  }
}

/** The run's gaps, oldest first, each as it stands against the library's texts. */
export function states(
  store: Store.Reader,
  graph: Graph.Graph,
  run: string,
  texts: readonly Sweep.Text[] = Sweep.library(graph).texts,
  at = graph.lastSeq,
) {
  const kept = new Map(
    outputs(store, graph, run, "evidence.gap", at).flatMap((item) => {
      const output = item.output as { readonly gap?: string; readonly check?: Checked }
      return output.gap === undefined || output.check === undefined ? [] : [[output.gap, output.check] as const]
    }),
  )
  return graph.inRun(run).flatMap(({ seq, revision }): State[] => {
    if (seq > at || revision.kind !== "judgment" || revision.body.type !== "gap") return []
    const gap = ResearchRecord.refOf(revision)
    const checked = kept.get(revision.objectId)
    // Recorded with no search of every source, such as before there was one.
    if (checked === undefined) return [{ gap, status: "unchecked", sentence: `Not checked: ${revision.body.missing}` }]
    if (checked.status === "unchecked") return [{ gap, status: "unchecked", sentence: checked.sentence }]
    const swept = new Set(checked.texts.map(Ref.key))
    const added = texts.filter((text) => !swept.has(Ref.key(text.representation)))
    const matched = added.length === 0 ? 0 : Sweep.run(store, { texts: added, terms: checked.terms }).matched
    if (matched === 0) return [{ gap, status: "checked", sentence: checked.sentence }]
    return [
      {
        gap,
        status: "stale",
        sentence: `${checked.sentence} Since then ${count(matched, "added source")} came close and ${matched === 1 ? "was" : "were"} not checked.`,
      },
    ]
  })
}

/** Records a check that found something or read a gap, and returns its artifact; nothing is written otherwise. */
export function record(store: Store.Store, call: Receipt.Actor, input: Input) {
  const output = check(store, store.graph(), input)
  if (output.findings.length === 0 && output.gaps.length === 0) return undefined
  const digest = store.admit(new TextEncoder().encode(Canonical.json(output))).digest
  const inputs = output.gaps.map((state) => state.gap).toSorted(Ref.compare)
  // The draft and the budget state are part of the id, so each checked draft has its own artifact and receipt.
  const draft = { run: input.run, of: input.of, sentences: input.sentences, over: input.over, last: input.last }
  const objectId = `artifact-${Canonical.hexOf(Canonical.digest({ missing: digest, inputs, draft, at: input.asOfSeq }, store.algorithm)).slice(0, 16)}`
  const existing = store.graph().latest(objectId)
  if (existing?.revision.kind === "artifact")
    return { artifact: existing.revision as ResearchRecord.Revision<"artifact">, output }
  const started = Receipt.now(call)
  const artifact = Receipt.program(
    store,
    call,
    "artifact",
    { inputs, output: { digest, schema: SCHEMA, mediaType: "application/json" }, transformation: TRANSFORMATION },
    objectId,
  ) as ResearchRecord.Revision<"artifact">
  Receipt.commit(
    store,
    { ...call, ...(call.key === undefined ? {} : { key: `${call.key}#missing` }) },
    started,
    {
      tool: TOOL,
      version: VERSION,
      replay: "rerun",
      input,
      output,
      schema: { input: `${TOOL}-input@1`, output: SCHEMA },
    },
    [artifact],
  )
  return { artifact, output }
}

/** The checks that refused a claim or a draft of a run, oldest first. */
function refusals(store: Store.Reader, graph: Graph.Graph, run: string, at: number) {
  return outputs(store, graph, run, TOOL, at)
    .map((item) => item.output as Output)
    .filter((output) => output.findings.some((finding) => finding.status === "refused"))
}

/** What the agent is told: which sentence says something is missing, and what to write instead. */
export function refusal(output: Output) {
  const open = output.findings.filter((finding) => finding.status === "refused")
  if (open.length === 0) return undefined
  if (output.of === "claim")
    return `${REFUSED}: this claim says the library lacks something ("${open[0]!.words} …"), and a quote cannot show that. If something is missing, record it with evidence_gap: the program then searches every source for it. Or write the claim as what the quoted source does say.`
  const usable = output.gaps.map((state) => `- gap ${state.gap.objectId}: ${state.sentence}`)
  return [
    `${REFUSED}: ${open.length === 1 ? "a sentence says" : `${open.length} sentences say`} the library lacks something, and no search of every source stands behind ${open.length === 1 ? "it" : "them"}. Rewrite ${open.length === 1 ? "it" : "each"} and compose again:`,
    ...open.map((finding) => `- Sentence ${finding.sentence} ("${finding.words} …")`),
    "To fix: say what the cited source does find, with its period and population, and leave out that others are missing; or drop the sentence. If one of these gaps is what you mean, give a sentence with its id as gap and no claim, and the program writes the words:",
    ...(usable.length === 0 ? ["- this run recorded no gap"] : usable),
  ].join("\n")
}

/** The sentences let through though nothing stands behind them. */
export const unresolved = (output: Output) =>
  output.findings.filter((finding) => finding.status === "unresolved").map((finding) => finding.sentence)

/** The check an answer was written under, if it found something: the artifact among the answer's inputs. */
export function ofAnswer(store: Store.Reader, graph: Graph.Graph, answer: ResearchRecord.Revision<"artifact">) {
  const found = answer.body.inputs
    .map((ref) => graph.get(ref))
    .find(
      (revision): revision is ResearchRecord.Revision<"artifact"> =>
        revision.kind === "artifact" && revision.body.transformation === TRANSFORMATION,
    )
  return found === undefined ? undefined : (json(store, found.body.output.digest) as Output)
}

const json = (store: Store.Reader, digest: string) =>
  JSON.parse(new TextDecoder().decode(store.readBlob(digest as Canonical.Digest))) as unknown

/** Replays the receipts of both: a sweep over the texts its input names, and a check at the fence its input names. */
export function rerun(store: Store.Reader) {
  return (tool: string, version: string, input: Uint8Array) => {
    const parsed = () => JSON.parse(new TextDecoder().decode(input)) as unknown
    if (tool === SWEEP.tool && version === SWEEP.version)
      return new TextEncoder().encode(Canonical.json(Sweep.run(store, parsed() as SweepInput)))
    if (tool === TOOL && version === VERSION)
      return new TextEncoder().encode(Canonical.json(check(store, store.graph(), parsed() as Input)))
    return undefined
  }
}
