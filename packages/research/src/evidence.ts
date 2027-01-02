export * as Evidence from "./evidence.js"

import { Canonical, Fragment, Graph, Ref, ResearchRecord, Tier } from "@opencode/research-record"
import {
  Compute,
  Find,
  Rating,
  Receipt,
  Script,
  Searched,
  Standing,
  Sweep,
  Table,
  Tree,
  Workspace,
} from "@opencode/research-library"
import { Replay, type Store } from "@opencode/research-store"
import { Option, Schema } from "effect"
import { randomBytes } from "node:crypto"
import { AnswerRender } from "./answer-render.js"
import { Contrary } from "./contrary.js"
import { Critic } from "./critic.js"
import { cutIn, facts } from "./facts.js"
import { Harness } from "./harness.js"
import { Integrity } from "./integrity.js"
import { Missing } from "./missing.js"
import { Ratings } from "./ratings.js"
import { Review } from "./review.js"
import { Screening } from "./screening.js"
import { Single } from "./single.js"
import { Switches } from "./switches.js"
import { Unused } from "./unused.js"
import { Words } from "./words.js"

/** One tool call: who acts, in which context, and the call's idempotency key. */
export type Call = Receipt.Actor

export type Role = ResearchRecord.Body<"evidence">["role"]
export type Effort = "fast" | "standard" | "deep"

const stored = (tool: string, input: unknown, output: unknown): Receipt.Tool => ({
  tool,
  version: "1",
  replay: "stored",
  input,
  output,
  schema: { input: `${tool}-input@1`, output: `${tool}-output@1` },
})

export interface Quoted {
  readonly fragment: string
  readonly address: string
  readonly quote: string
  readonly before: string
  readonly after: string
  readonly title: string
  readonly receipt: string
  /** The printed page the quote starts on, for a text extracted from a PDF. */
  readonly page?: number
  /** For a quote of table rows: the table's title and column headings and the whole rows, as the source prints them. */
  readonly table?: Table.Labels
}

/** What a text holds near an address that names no sentence, so the next address is read, not guessed. */
function nearby(
  tree: { readonly nodes: readonly { kind: string; section?: number; paragraph?: number; sentence?: number }[] },
  position: { readonly section?: number; readonly paragraph?: number },
) {
  const sentences = tree.nodes.filter((node) => node.kind === "sentence")
  if (position.section === undefined || position.paragraph === undefined)
    return "an address names a section, a paragraph and a sentence, as short:section/pN/sN"
  const span = (values: readonly number[]) =>
    values.length === 0 ? "none" : `${Math.min(...values)} to ${Math.max(...values)}`
  const inParagraph = sentences.filter(
    (node) => node.section === position.section && node.paragraph === position.paragraph,
  )
  if (inParagraph.length > 0)
    return `paragraph p${position.paragraph} holds sentences s${span(inParagraph.map((node) => node.sentence ?? 0))}`
  const inSection = sentences.filter((node) => node.section === position.section)
  if (inSection.length > 0)
    return `section ${position.section} holds paragraphs p${span([...new Set(inSection.map((node) => node.paragraph ?? 0))])}; read it with library_read to find the sentence`
  return `the text has no section ${position.section}; its sections are ${span([...new Set(sentences.map((node) => node.section ?? 0))])}`
}

interface Passage {
  readonly address: string
  readonly sentences?: number
  /** Words copied from the passage: the program finds the sentences that hold them, within the address. */
  readonly words?: string
}

/**
 * The sentences a passage names: the addressed one, and `sentences` in all from there (see `Tree.onward`); or, given
 * `words`, the sentences that hold them. A paragraph of several sentences with none of these named is refused: its
 * first sentence is seldom the one meant.
 */
function addressed(store: Store.Reader, input: Passage) {
  const graph = store.graph()
  const position = Workspace.parseAddress(input.address)
  const entry = Workspace.find(graph, position.short)
  const located = entry === undefined ? undefined : Workspace.locate(store, graph, entry)
  if (located === undefined)
    throw new Error(entry === undefined ? `nothing is stored under the address ${input.address}` : Find.noText(entry))
  const asked = Math.max(1, Math.min(input.sentences ?? 1, 20))
  const words = input.words?.trim() ?? ""
  if (words !== "") {
    const { paragraph, from, length } = Words.locate(located, position, words)
    return cut(located, paragraph, from, Math.max(asked, length))
  }
  const paragraph =
    position.section === undefined || position.paragraph === undefined
      ? []
      : Tree.onward(located.tree, position.section, position.paragraph)
  const own = paragraph.filter((node) => node.section === position.section && node.paragraph === position.paragraph)
  if (
    position.sentence === undefined &&
    input.sentences === undefined &&
    own.length > 1 &&
    Switches.on("sentence-numbers")
  )
    throw new Error(
      `${input.address} names a paragraph of ${own.length} sentences, not one of them: ${nearby(located.tree, position)}. Add the sentence, as in ${input.address}/s2, or give words copied from it`,
    )
  const from = paragraph.findIndex(
    (node) =>
      node.section === position.section &&
      node.paragraph === position.paragraph &&
      (node.sentence ?? 0) >= (position.sentence ?? 0),
  )
  if (from === -1) throw new Error(`no sentence at ${input.address}: ${nearby(located.tree, position)}`)
  return cut(located, paragraph, from, asked)
}

function cut(located: Workspace.Located, paragraph: readonly Tree.Node[], from: number, length: number) {
  const chosen = paragraph.slice(from, from + length)
  return { located, paragraph, from, chosen, start: chosen[0].start, end: chosen[chosen.length - 1].end }
}

/** The title, headings and whole rows of the table a passage is from; undefined when it holds no table row. */
export function tableAt(store: Store.Reader, input: Passage) {
  const { located, start, end } = addressed(store, input)
  return Table.labels(store, located, { start, end })
}

/**
 * Cuts a fragment by address: from the addressed sentence, `sentences` sentences from there. The program finds
 * the bytes; no model ever locates a span. The quote is checked against the stored text before it is written.
 *
 * `table` is what `tableAt` read for the same passage. It is kept beside the quote, in the receipt of this call, and
 * never in it: the quote stays the source's bytes, and what checks a quote reads only those.
 */
export function quote(store: Store.Store, call: Call, input: Passage, table?: Table.Labels) {
  const started = Receipt.now(call)
  const { located, paragraph, from, chosen, start, end } = addressed(store, input)
  const bytes = Workspace.text(store, located)
  const selector = {
    profile: "utf8-bytes@1" as const,
    start,
    end,
    quote: new TextDecoder().decode(bytes.subarray(start, end)),
  }
  const representationDigest = located.representation.body.blob as Canonical.Digest
  Fragment.verify({ representationDigest, selector, bytes })
  const fragment = Receipt.program(store, call, "fragment", {
    representation: ResearchRecord.refOf(located.representation),
    representationDigest,
    selector,
    before: paragraph[from - 1]?.text ?? "",
    after: paragraph[from + chosen.length]?.text ?? "",
    page: Tree.placement(located.tree, start, end),
  })
  const result = {
    fragment: fragment.objectId,
    address: Workspace.addressOf(located.entry, chosen[0]),
    quote: selector.quote,
    before: fragment.body.before,
    after: fragment.body.after,
    title: located.entry.title,
    ...(fragment.body.page === "none" ? {} : { page: fragment.body.page.number }),
    ...(table === undefined ? {} : { table }),
  }
  const written = Receipt.commit(store, call, started, stored("evidence.quote", input, result), [fragment])
  const beside = (node: Tree.Node | undefined) =>
    node === undefined ? undefined : { address: Workspace.addressOf(located.entry, node), text: node.text }
  return {
    ...result,
    receipt: written.receipt.objectId,
    beside: { before: beside(paragraph[from - 1]), after: beside(paragraph[from + chosen.length]) },
  } satisfies Quoted & { readonly beside: unknown }
}

/**
 * Runs a computation and records it: the script, its inputs and its result are stored, and the result is exactly what
 * the caller is shown. Every input names the fragment it was read from, and that fragment's quote must contain the
 * number, so a computation cannot rest on a number no source states; an agent may name only fragments its own session
 * cut. A claim cites the computation by the returned id, and it counts as computed only while it replays.
 */
export function compute(
  store: Store.Store,
  call: Call,
  input: {
    readonly expression: string
    readonly inputs: Readonly<Record<string, { readonly value: number; readonly fragment: string }>>
  },
) {
  const graph = store.graph()
  const named = Object.entries(input.inputs).map(([name, item]) => ({
    name,
    value: item.value,
    fragment: head(graph, item.fragment, "fragment"),
  }))
  named.forEach((item) => {
    if (
      call.context.initiator.voice === "agent" &&
      !cutIn(graph, call.context.session, ResearchRecord.refOf(item.fragment))
    )
      throw new Error(
        `${item.fragment.objectId} was never shown to this session. Cut it with evidence_quote first, then compute.`,
      )
    if (!numbersIn(item.fragment.body.selector.quote).includes(item.value))
      throw new Error(
        `${item.name} is ${item.value}, which fragment ${item.fragment.objectId} does not state. Quote the passage that states it, then compute.`,
      )
  })
  const from = [
    ...new Map(named.map((item) => [item.fragment.revisionId, ResearchRecord.refOf(item.fragment)])).values(),
  ]
  const computed = Compute.record(store, call, {
    expression: input.expression,
    inputs: Object.fromEntries(named.map((item) => [item.name, item.value])),
    from,
  })
  return {
    computation: computed.artifact.objectId,
    result: computed.result,
    value: computed.value,
    receipt: computed.receipt.objectId,
  }
}

/** One piece of evidence: exactly one of a fragment or a computation, with its role. */
export interface Cite {
  readonly fragment?: string
  readonly computation?: string
  readonly role: Role
}

/**
 * Writes a claim and one evidence link per fragment or computation it cites. An agent may cite only a fragment its own
 * session cut, or a computation its own session ran, so a citation is never typed from memory, and at least one piece
 * must support the claim; the refusal says how to fix it.
 */
export function claim(
  store: Store.Store,
  call: Call,
  input: {
    readonly text: string
    readonly evidence: readonly Cite[]
    readonly subquestion?: string
  },
) {
  const started = Receipt.now(call)
  const text = input.text.trim()
  if (text === "") throw new Error("a claim needs words")
  if (input.evidence.length === 0) throw new Error("a claim needs at least one piece of evidence")
  const graph = store.graph()
  const agent = call.context.initiator.voice === "agent"
  // Such a claim would count as its sub-question's answer, yet no critic can pass it and no sentence may cite it.
  if (agent && !input.evidence.some((item) => item.role === "supports"))
    throw new Error(
      "nothing cited here supports this claim, so it was not written. State what the quotes do say, a limit or a contrary finding included, and cite at least one quote or computation that says it with the role supports. If no source bears on the sub-question, record evidence_gap instead",
    )
  const bases = input.evidence.map((item) => {
    if (item.fragment === undefined) {
      if (item.computation === undefined)
        throw new Error("each piece of evidence names exactly one fragment or one computation")
      const output = ResearchRecord.refOf(head(graph, item.computation, "artifact"))
      const run = computedIn(graph, output)
      if (run === undefined) throw new Error(`${item.computation} is not a computation`)
      if (agent && (run.context === "none" || run.context.session !== call.context.session))
        throw new Error(
          `${item.computation} was not computed in this session. Run it with evidence_compute first, then claim.`,
        )
      return { role: item.role, basis: { kind: "computation" as const, run: ResearchRecord.refOf(run), output } }
    }
    if (item.computation !== undefined)
      throw new Error("each piece of evidence names exactly one fragment or one computation")
    return { role: item.role, basis: quoted(graph, call, item.fragment, "claim") }
  })
  const protocol = input.subquestion === undefined ? undefined : protocolOf(graph, call.context.run)
  if (input.subquestion !== undefined && protocol === undefined)
    throw new Error("a claim addresses a sub-question of the run's protocol; write the protocol first")
  if (protocol !== undefined && input.subquestion !== undefined) known(protocol, input.subquestion)
  if (agent && Switches.on("missing-claims")) {
    const over = budget(graph, call.context.run).over
    const missing = Missing.record(store, call, {
      run: call.context.run,
      asOfSeq: graph.lastSeq,
      of: "claim",
      sentences: [{ text, gap: "none" }],
      texts: [],
      over,
      last: over,
    })
    const refused = missing === undefined ? undefined : Missing.refusal(missing.output)
    if (refused !== undefined) throw new Error(refused)
  }
  const claimed = authored(store, call, "claim", Receipt.objectId("claim"), {
    text,
    scope: "",
    addresses:
      protocol === undefined || input.subquestion === undefined
        ? "none"
        : { protocol: ResearchRecord.refOf(protocol), subquestion: input.subquestion },
  })
  const links = bases.map((item) =>
    authored(store, call, "evidence", Receipt.objectId("evidence"), {
      claim: ResearchRecord.refOf(claimed),
      role: item.role,
      basis: item.basis,
      note: "",
    }),
  )
  const result = { claim: claimed.objectId, evidence: links.map((link) => link.objectId) }
  const written = Receipt.commit(store, call, started, stored("evidence.claim", input, result), [claimed, ...links])
  return { ...result, receipt: written.receipt.objectId }
}

/** A quote basis citing one fragment whole, refused unless an agent's own session cut it. */
function quoted(graph: Graph.Graph, call: Call, objectId: string, then: string) {
  const fragment = head(graph, objectId, "fragment")
  if (call.context.initiator.voice === "agent" && !cutIn(graph, call.context.session, ResearchRecord.refOf(fragment)))
    throw new Error(
      `${fragment.objectId} was never shown to this session. Cut it with evidence_quote first, then ${then}.`,
    )
  return {
    kind: "quote" as const,
    cited: [
      {
        fragment: ResearchRecord.refOf(fragment),
        read: [{ start: 0, end: new TextEncoder().encode(fragment.body.selector.quote).length }],
        insertions: [],
        secondary: "no" as const,
      },
    ],
  }
}

/** A claim of this run that the caller named by id. */
function claimInRun(graph: Graph.Graph, call: Call, objectId: string) {
  const target = head(graph, objectId, "claim")
  if (target.context === "none" || target.context.run !== call.context.run)
    throw new Error(`claim ${objectId} is not a claim of this run`)
  return target
}

/**
 * Attaches a detractor to the claim it disputes: evidence on that claim, with the role `challenges` or `qualifies`,
 * citing a fragment this session cut, and a note saying what it disputes. The answer shows it beside the claim, and
 * it never counts towards the claim's tier.
 */
export function dispute(
  store: Store.Store,
  call: Call,
  input: {
    readonly claim: string
    readonly fragment: string
    readonly role: "challenges" | "qualifies"
    readonly note: string
    /** The words of the claim the quote disputes, copied exactly from the claim, hedges included. */
    readonly part: string
  },
) {
  const started = Receipt.now(call)
  const note = input.note.trim()
  if (note === "") throw new Error("say in the note what the quote disputes in the claim")
  const graph = store.graph()
  const target = claimInRun(graph, call, input.claim)
  // A detractor disputes the claim as it was made: the part it names must be the claim's own words.
  const part = input.part.trim()
  if (part === "" || !target.body.text.includes(part))
    throw new Error(
      `copy the words you dispute exactly from the claim, hedges included; the claim says: "${target.body.text}"`,
    )
  const link = authored(store, call, "evidence", Receipt.objectId("evidence"), {
    claim: ResearchRecord.refOf(target),
    role: input.role,
    basis: quoted(graph, call, input.fragment, "dispute"),
    note,
  })
  const disputed = authored(store, call, "judgment", Receipt.objectId("judgment"), {
    type: "disputed-part",
    reason: note,
    evidence: ResearchRecord.refOf(link),
    part,
  })
  const result = { evidence: link.objectId }
  const written = Receipt.commit(store, call, started, stored("evidence.dispute", input, result), [link, disputed])
  return { ...result, receipt: written.receipt.objectId }
}

/**
 * Records that a search for detractors of a claim found none: a `support` judgment on each piece of the claim's
 * supporting evidence, whose reason names the searches by their receipts. Like a gap, it rests on searches.
 */
export function stands(
  store: Store.Store,
  call: Call,
  input: { readonly claim: string; readonly searched: readonly string[]; readonly reason: string },
) {
  const started = Receipt.now(call)
  const graph = store.graph()
  const target = claimInRun(graph, call, input.claim)
  if (input.searched.length === 0) throw new Error("say which searches found no detractor, by their receipts")
  const searched = input.searched.map((objectId) => head(graph, objectId, "receipt").objectId)
  const supporting = evidenceOf(graph, ResearchRecord.refOf(target)).filter((link) => link.body.role === "supports")
  if (supporting.length === 0) throw new Error(`claim ${input.claim} has no supporting evidence to stand on`)
  const reason = `${input.reason.trim() || "No published detractor was found."} Searched: ${searched.join(", ")}.`
  const judgments = supporting.map((link) =>
    authored(store, call, "judgment", Receipt.objectId("judgment"), {
      type: "support",
      reason,
      evidence: ResearchRecord.refOf(link),
      opinion: "supports",
    }),
  )
  const result = { judgments: judgments.map((item) => item.objectId) }
  const written = Receipt.commit(store, call, started, stored("evidence.stands", input, result), judgments)
  return { ...result, receipt: written.receipt.objectId }
}

/**
 * The critic's judgment on whether a sub-question's evidence is enough for an academic answer: an `integrity`
 * judgment, mode `thin-evidence`, resting on the sub-question's claims and the evidence that counts for them as they
 * stand. A model decides it, not a rule: one abstract may be enough for a narrow factual point and three full texts
 * too little for a causal one. The integrity check refuses an answer on a sub-question judged thin, or not judged as
 * its evidence now stands. Only the critic may judge.
 */
export function thin(
  store: Store.Store,
  call: Call,
  input: {
    readonly subquestion?: string
    readonly claim?: string
    /** The claims the critic read and judges, by id: refused when the sub-question's claims have changed since. */
    readonly claims: readonly string[]
    readonly verdict: "enough" | "thin"
    readonly reason: string
    /**
     * The claims whose own quotes answer the sub-question, whatever the verdict: a judgment apart, kept claim by claim
     * (see `single.ts`). Undefined when the critic was not asked, as with `single-source` off.
     */
    readonly answers?: readonly string[]
  },
) {
  const started = Receipt.now(call)
  if (call.context.initiator.id !== CRITIC)
    throw new Error("only the critic judges whether evidence is enough; send the critic with the sub-question")
  const reason = input.reason.trim()
  if (reason === "") throw new Error("say why the evidence is enough or thin, in one or two sentences")
  if ((input.subquestion === undefined) === (input.claim === undefined))
    throw new Error("name either the sub-question or, for a claim that answers none, the claim")
  const graph = store.graph()
  const protocol = protocolOf(graph, call.context.run)
  if (protocol === undefined) throw new Error("this run has no protocol")
  const target =
    input.subquestion !== undefined
      ? (() => {
          known(protocol, input.subquestion!)
          return { subquestion: input.subquestion }
        })()
      : (() => {
          const claim = claimInRun(graph, call, input.claim ?? "")
          const target = Integrity.thinTarget(graph, claim, protocol)
          if ("subquestion" in target)
            throw new Error(
              `claim ${claim.objectId} answers sub-question ${target.subquestion}: judge the sub-question`,
            )
          return target
        })()
  const group = Integrity.thinGroup(graph, call.context.run, target, graph.lastSeq)
  if (group === undefined) throw new Error("nothing supports it yet, so there is no evidence to judge")
  // The judgment covers exactly the claims the critic read: a claim a reader added meanwhile asks for a fresh read.
  const now = group.claims.map((claim) => claim.objectId).toSorted()
  const read = [...new Set(input.claims)].toSorted()
  if (now.join(",") !== read.join(","))
    throw new Error(
      `the ${group.subject} rests on claims ${now.join(", ")} now; read them with research_claims and judge them all`,
    )
  const judgment = authored(store, call, "judgment", Receipt.objectId("judgment"), {
    type: "integrity",
    reason,
    mode: Integrity.THIN,
    verdict: input.verdict === "enough" ? "pass" : "fail",
    rests: group.rests,
  })
  const stray = (input.answers ?? []).filter((id) => !read.includes(id))
  if (stray.length > 0)
    throw new Error(`answers names ${stray.join(", ")}, which is not among the claims you judge: ${now.join(", ")}`)
  // One judgment per claim, resting on its support alone: it outlives a new claim on the sub-question, the verdict not.
  const answers =
    input.answers === undefined || input.subquestion === undefined
      ? []
      : group.claims.map((claim) => {
          const pass = input.answers!.includes(claim.objectId)
          return authored(store, call, "judgment", Receipt.objectId("judgment"), {
            type: "integrity",
            reason: `the critic found that its quotes ${pass ? "answer" : "do not answer"} sub-question ${input.subquestion}`,
            mode: Single.ANSWERS,
            verdict: pass ? "pass" : "fail",
            rests: Single.restsOf(graph, claim),
          })
        })
  const result = { judgment: judgment.objectId, verdict: input.verdict, rests: group.rests.length }
  const written = Receipt.commit(store, call, started, stored("evidence.thin", input, result), [judgment, ...answers])
  return { ...result, receipt: written.receipt.objectId }
}

export interface GapInput {
  readonly subquestion: string
  readonly missing: string
  readonly searched: readonly string[]
  readonly close: string
  /** What is missing in two or more wordings, when or where, and its unit: what the program searches for. */
  readonly wordings?: readonly string[]
  readonly when_where?: readonly string[]
  readonly unit?: readonly string[]
  readonly dismissed?: readonly Missing.Dismissal[]
}

/**
 * Records that a sub-question, or a fact it asks for, could not be answered. A gap names the searches it rests on, by
 * their receipts, and how to close it; the contract refuses one without them.
 *
 * With `missing-claims` on, the program searches every readable source first (see `missing.ts`). While a source that
 * comes close is neither quoted nor dismissed the gap is not recorded, and the passages come back instead. The gap then
 * rests on that search as well, and its words are the program's; the agent's own are its reason. `last` records it
 * whatever is left, as not checked.
 */
export function gap(store: Store.Store, call: Call, input: GapInput, last = false) {
  const started = Receipt.now(call)
  const graph = store.graph()
  const protocol = protocolOf(graph, call.context.run)
  if (protocol === undefined) throw new Error("a gap belongs to a sub-question of the run's protocol; write it first")
  known(protocol, input.subquestion)
  const checks = Switches.on("missing-claims")
  if (input.searched.length === 0 && !checks) throw new Error("a gap names the searches it rests on, by their receipts")
  const named = input.searched.map((objectId) => ResearchRecord.refOf(head(graph, objectId, "receipt")))
  const late = last || budget(graph, call.context.run).over
  const settled = !checks
    ? undefined
    : Missing.settle(store, call, {
        subquestion: input.subquestion,
        terms: Missing.termsOf(input, late),
        dismissed: input.dismissed ?? [],
        last: late,
      })
  if (settled !== undefined && "asked" in settled) {
    const written = Receipt.commit(store, call, started, stored("evidence.gap", input, settled.round), [])
    return {
      asked: settled.asked,
      searched: settled.searched,
      unquoted: settled.unquoted,
      unreadable: settled.unreadable,
      receipt: written.receipt.objectId,
    }
  }
  const checked = settled?.checked
  const searched = [
    ...new Map(
      [...named, ...(settled === undefined ? [] : [settled.sweep])].map((ref) => [Ref.key(ref), ref]),
    ).values(),
  ]
  const missing = checked?.sentence ?? input.missing
  const judgment = authored(store, call, "judgment", Receipt.objectId("judgment"), {
    type: "gap",
    reason: input.missing,
    protocol: ResearchRecord.refOf(protocol),
    subquestion: input.subquestion,
    missing,
    searched: searched.toSorted(Ref.compare),
    close: input.close,
  })
  const result = { gap: judgment.objectId, ...(checked === undefined ? {} : { check: checked }) }
  const written = Receipt.commit(store, call, started, stored("evidence.gap", input, result), [judgment])
  return { ...result, receipt: written.receipt.objectId }
}

/**
 * One setting sets every budget, and it is written into the protocol so two runs can be compared. The deep setting is
 * the run the budget limits were sized for: 8 sub-questions with 12 sources each, read in full text, in
 * up to 3 loop passes, inside 60 minutes, 500 model calls and 60 million input tokens (every input
 * token counts, cache reads included, and the 25M first set left a deep run 4 of its 8 sub-questions).
 * The standard setting is 260 model calls and 13M input tokens (200 and 10M could not fit four
 * readers and their critics before the wrap-up in an evaluation run).
 *
 * `reserve` is the share of each limit kept for the wrap-up: once a run has used the rest of any limit, it stops
 * researching (no searching, no readers, no critics; running readers and critics are stopped) and the lead and writer
 * compose the answer from what the run holds. At the limit itself, every model call of the run is stopped.
 *
 * `critic` is the share of each sub-question's slice of the budget kept for its critic (evaluation: at standard effort 15 of 16
 * runs reached the wrap-up with readers, and only 11 of 54 sub-questions got the critic's judgment). See `spent`.
 *
 * A minimal run (`harness.ts`) keeps the limits and the wrap-up, no critic's share, and says so: `critic` 0 and `harness`.
 *
 * `review` is the share of each limit the independent review of the composed answer may spend (default 0.1). The
 * review comes after the answer, when the run's limits no longer bind, so the share is the review's own: it is not taken
 * from research, whose shares above were measured on live runs, and a reviewed run may spend up to that much past its
 * limits. See `Review.share`.
 */
export function budgets(effort: Effort) {
  if (effort === "fast")
    return {
      subquestions: 2,
      sourcesPerSubquestion: 3,
      readFullText: false,
      gapRounds: 1,
      minutes: 10,
      modelCalls: 60,
      inputTokens: 2_000_000,
      reserve: RESERVE,
      critic: CRITIC_SHARE,
      review: Review.SHARE,
    }
  if (effort === "deep")
    return {
      subquestions: 8,
      sourcesPerSubquestion: 12,
      readFullText: true,
      gapRounds: 3,
      minutes: 60,
      modelCalls: 500,
      inputTokens: 60_000_000,
      reserve: RESERVE,
      critic: CRITIC_SHARE,
      review: Review.SHARE,
    }
  return {
    subquestions: 4,
    sourcesPerSubquestion: 8,
    readFullText: true,
    gapRounds: 2,
    minutes: 30,
    modelCalls: 260,
    inputTokens: 13_000_000,
    reserve: RESERVE,
    critic: CRITIC_SHARE,
    review: Review.SHARE,
  }
}

/** The share of each limit a run keeps for its wrap-up: the lead's last calls and one writer composing the answer. */
export const RESERVE = 0.1

/**
 * The share of each sub-question's slice of the budget (each limit less the wrap-up reserve, split evenly over the
 * sub-questions) kept for the critic's pass on it: at standard effort 21 model calls and about 1M input tokens. An
 * estimate (a deep live run spent 48% of its calls on critics, the evaluation's standard runs 6 to 27% while being cut short),
 * to be measured again on the next live runs.
 */
export const CRITIC_SHARE = 0.35

/** Starts a run: the protocol is written under a new run id, which every later call in the run carries. */
export function protocol(
  store: Store.Store,
  call: Call,
  input: {
    readonly question: string
    readonly scope: { readonly in: readonly string[]; readonly out: readonly string[] }
    readonly subquestions: readonly { readonly id: string; readonly text: string }[]
    readonly criteria: readonly string[]
    readonly plan: string
    readonly effort: Effort
    /** The method skills the run chose. Kept in the receipt's stored input; the protocol body is unchanged. */
    readonly skills?: readonly string[]
  },
  before?: Usage,
) {
  const started = Receipt.now(call)
  if (input.subquestions.length === 0) throw new Error("a protocol has at least one sub-question")
  const run = `run-${randomBytes(8).toString("hex")}`
  const inRun = { ...call, context: { ...call.context, run } }
  const written = authored(store, inRun, "protocol", Receipt.objectId("protocol"), {
    question: input.question,
    scope: input.scope,
    subquestions: input.subquestions,
    criteria: input.criteria,
    plan: input.plan,
    effort: input.effort,
    budgets: { ...budgets(input.effort), ...Harness.budgets() },
  })
  const result = { protocol: written.objectId, run }
  // The lead session's usage before this run, so a session that chatted or ran before counts only this run's tokens.
  const output = before === undefined ? result : { ...result, before }
  const receipt = Receipt.commit(store, inRun, started, stored("research.protocol", input, output), [written])
  return { ...result, receipt: receipt.receipt.objectId }
}

/**
 * Model tokens, as OpenCode records them for each session (`Session.Info.tokens`): `input` is fresh input, sent
 * without the prompt cache; `cacheRead` and `cacheWrite` are input read from and written to the cache; `output`
 * includes reasoning. On the Anthropic API these are `input_tokens`, `cache_read_input_tokens`,
 * `cache_creation_input_tokens` and `output_tokens`.
 */
export interface Usage {
  readonly input: number
  readonly cacheRead: number
  readonly cacheWrite: number
  readonly output: number
}

/** A run's token usage: summed over the sessions that made its model calls, with any they could not be read for. */
export interface RunUsage extends Usage {
  readonly sessions: number
  readonly unread: number
}

/** Every input token the model was sent: fresh, read from the cache, and written to it. The input-token limit counts this. */
export const inputOf = (usage: Usage) => usage.input + usage.cacheRead + usage.cacheWrite

/**
 * The sessions whose usage is a run's: the lead that wrote its protocol, and every session that made a model call or
 * a tool call in it, as the record holds them, each with the run it was resolved to at the time of the call.
 */
export function sessionsOf(graph: Graph.Graph, run: string) {
  const protocol = protocolOf(graph, run)
  const lead = protocol === undefined || protocol.context === "none" ? undefined : protocol.context.session
  const all = new Set(
    graph.inRun(run).flatMap((entry) => (entry.revision.context === "none" ? [] : [entry.revision.context.session])),
  )
  return { lead, sessions: [...all] }
}

/** The lead's usage before the run, as `protocol` kept it; none when it was not known. */
export function usageBefore(store: Store.Reader, run: string): Usage | undefined {
  const receipt = store
    .graph()
    .inRun(run)
    .map((entry) => entry.revision)
    .find(
      (revision): revision is ResearchRecord.Revision<"receipt"> =>
        revision.kind === "receipt" &&
        revision.body.step.kind === "tool" &&
        revision.body.step.tool === "research.protocol",
    )
  if (receipt === undefined || receipt.body.step.kind !== "tool" || receipt.body.step.output === "none")
    return undefined
  const text = new TextDecoder().decode(store.readBlob(receipt.body.step.output.digest as Canonical.Digest))
  return Option.getOrUndefined(
    Option.flatMap(decodeProtocolOutput(text), (output) => Option.fromNullishOr(output.before)),
  )
}

const UsageSchema = Schema.Struct({
  input: Schema.Finite,
  cacheRead: Schema.Finite,
  cacheWrite: Schema.Finite,
  output: Schema.Finite,
})
const decodeProtocolOutput = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ before: Schema.optional(UsageSchema) })),
)

export interface Open {
  readonly subquestion?: string
  readonly detail: string
  readonly close: string
}

/** The anti reader's agent id. */
export const CRITIC = Critic.ID

/** The call id prefix of a captured model call: `model:<process>#<n>`, numbered per run in each process. */
export const MODEL_CALL = "model:"

/** True when the critic wrote `revision`: its initiator is the critic, and its receipt pins the critic's skill. */
export const byCritic = Critic.wrote

/**
 * The critic's pass over one claim: `disputed` when it attached a detractor to the claim, `stands` when it recorded
 * that its searches found none, else `none`.
 */
export function criticOf(graph: Graph.Graph, claim: ResearchRecord.Revision<"claim">) {
  const links = evidenceOf(graph, ResearchRecord.refOf(claim))
  if (
    links.some(
      (link) => link.body.role !== "supports" && byCritic(graph, link) && disputedPart(graph, link) !== undefined,
    )
  )
    return "disputed" as const
  const judged = links.some((link) =>
    graph
      .referrers(link.objectId)
      .some(
        (entry) =>
          graph.isHead(entry) &&
          entry.revision.kind === "judgment" &&
          entry.revision.body.type === "support" &&
          byCritic(graph, entry.revision),
      ),
  )
  return judged ? ("stands" as const) : ("none" as const)
}

/**
 * The words of its claim a detractor disputes, as the critic recorded them with it; undefined for a detractor that names
 * none, which is not counted as the critic's pass: a detractor is held to the claim as it was made.
 */
export function disputedPart(graph: Graph.Graph, link: ResearchRecord.Revision<"evidence">) {
  const found = graph
    .referrers(link.objectId)
    .map((entry) => entry.revision)
    .findLast(
      (revision) =>
        revision.kind === "judgment" &&
        revision.body.type === "disputed-part" &&
        Ref.equals(revision.body.evidence, ResearchRecord.refOf(link)) &&
        byCritic(graph, revision),
    )
  return found?.kind === "judgment" && found.body.type === "disputed-part" ? found.body.part : undefined
}

/**
 * What a run still owes: sub-questions with neither a claim nor a gap, claims the critic has not passed over, and
 * claims with no evidence. Once the budget is spent, what is left is not owed but disclosed: it moves to `unfinished`,
 * which the answer shows under its own heading, so the run can finish without a search it can no longer afford.
 */
export function status(graph: Graph.Graph, run: string, now = new Date(), usage?: RunUsage, recorded?: Budget) {
  const protocol = protocolOf(graph, run)
  const inRun = graph
    .inRun(run)
    .filter((entry) => graph.isHead(entry))
    .map((entry) => entry.revision)
  const claims = inRun.flatMap((revision) => (revision.kind === "claim" ? [revision] : []))
  // A claim the critic wrote is an objection, not an answer, and is not itself owed a critic's pass.
  const answers = claims.filter((item) => !byCritic(graph, item))
  const evidenced = new Set(
    claims.flatMap((item) => (evidenceOf(graph, ResearchRecord.refOf(item)).length > 0 ? [item.objectId] : [])),
  )
  // A sub-question is answered by a claim that cites evidence: a claim with none answers nothing.
  const answered = new Set(
    answers.flatMap((item) =>
      item.body.addresses === "none" || !evidenced.has(item.objectId) ? [] : [item.body.addresses.subquestion],
    ),
  )
  const gaps = new Set(
    inRun.flatMap((revision) =>
      revision.kind === "judgment" && revision.body.type === "gap" ? [revision.body.subquestion] : [],
    ),
  )
  // A budget the answer recorded stands: minutes keep counting after a run, and its token usage is the session's.
  const budget = recorded ?? spent(graph, run, protocol, now, usage)
  const unanswered = (protocol?.body.subquestions ?? []).flatMap((item) =>
    answered.has(item.id) || gaps.has(item.id)
      ? []
      : [
          {
            subquestion: item.id,
            detail: `${item.text} has no quoted claim and no recorded gap`,
            close: "search for it again, or record a gap that names the searches",
          },
        ],
  )
  const subquestionOf = (item: ResearchRecord.Revision<"claim">) =>
    item.body.addresses === "none" ? undefined : item.body.addresses.subquestion
  // A minimal run requires no critic, so it owes none its pass or its judgment. A verdict one did give still counts.
  const required = Harness.of(protocol) === "current"
  const unchecked = answers
    .filter(() => required)
    .filter((item) => evidenced.has(item.objectId) && criticOf(graph, item) === "none")
    .map((item) => ({
      ...(subquestionOf(item) === undefined ? {} : { subquestion: subquestionOf(item) }),
      claim: item.objectId,
      detail: `claim ${item.objectId} ("${item.body.text}") has no critic's pass`,
      close:
        "send the critic with the claim's id; it attaches each detractor to the claim, or records that its searches found none",
    }))
  // Whether each sub-question's evidence is enough is the critic's call, made once its evidence is in. Evidence it
  // judged thin is owed stronger evidence, or a gap naming the search for it, unless a claim there answers the
  // sub-question by the critic's own word: that one is stated with its limit.
  const stated = new Set(Single.facts(graph, run).map((fact) => fact.subquestion))
  const unjudged = Integrity.thinGroups(graph, run).flatMap((group) => {
    const subquestion = group.subquestion === undefined ? {} : { subquestion: group.subquestion }
    if (group.judgment === undefined && !required) return []
    if (group.judgment === undefined)
      return [
        {
          ...subquestion,
          detail: `the evidence on ${group.subject} has no critic's judgment of whether it is enough as it now stands (${group.hint})`,
          close: `send the critic with ${group.subject} and its claims; it judges whether the evidence is enough with evidence_thin`,
        },
      ]
    if (group.subquestion !== undefined && stated.has(group.subquestion)) return []
    if (group.judgment.body.verdict === "fail" && group.gap === undefined)
      return [
        {
          ...subquestion,
          detail: `the critic judged the evidence on ${group.subject} thin: ${group.judgment.body.reason}`,
          close: Integrity.THIN_CLOSE,
        },
      ]
    return []
  })
  const bare = claims.flatMap((item) =>
    evidenced.has(item.objectId)
      ? []
      : [
          {
            claim: item.objectId,
            detail: `the claim "${item.body.text}" has no evidence`,
            close: "cite a fragment, or drop the claim",
          },
        ],
  )
  const owed = [...unanswered, ...unchecked, ...unjudged]
  const asked = (protocol?.body.subquestions ?? []).map((item) => item.id)
  const unfinished = budget.over ? new Set(unanswered.map((item) => item.subquestion)) : new Set<string>()
  return {
    protocol: protocol?.objectId,
    account: {
      asked,
      answered: asked.filter((id) => answered.has(id)),
      disclosed: asked.filter((id) => !answered.has(id) && (gaps.has(id) || unfinished.has(id))),
      missing: asked.filter((id) => !answered.has(id) && !gaps.has(id) && !unfinished.has(id)),
    },
    question: protocol?.body.question,
    claims: answers.length,
    gaps: gaps.size,
    open: budget.over ? bare : [...owed, ...bare],
    unfinished: budget.over ? owed : [],
    budget,
    // The PRISMA-style counts under the run's protocol: added, included, excluded, unsure and unscreened.
    ...(protocol === undefined ? {} : { screening: Screening.counts(graph, run)! }),
  }
}

export type Budget = ReturnType<typeof spent>

/** What the run has spent against its budget, without the rest of its status. */
export function budget(graph: Graph.Graph, run: string, now = new Date(), usage?: RunUsage) {
  return spent(graph, run, protocolOf(graph, run), now, usage)
}

/** The setting `run` was started with, from its protocol. */
export const harnessOf = (graph: Graph.Graph, run: string) => Harness.of(protocolOf(graph, run))

/** When the run's minutes began: at the protocol, or at a model call made while scoping it. None without a protocol. */
export function startedAt(graph: Graph.Graph, run: string) {
  const receipts = graph.inRun(run).flatMap((entry) => (entry.revision.kind === "receipt" ? [entry.revision] : []))
  const opened = receipts.some(
    (receipt) => receipt.body.step.kind === "tool" && receipt.body.step.tool === "research.protocol",
  )
  if (!opened) return undefined
  return Math.min(
    ...receipts
      .filter(
        ({ body: { step } }) => step.kind === "model" || (step.kind === "tool" && step.tool === "research.protocol"),
      )
      .map((receipt) => Date.parse(receipt.body.at.started)),
  )
}

/**
 * What the run has spent against its protocol's limits: minutes since its first step, the protocol or a model call
 * made while scoping it, and the model calls captured on the record. `missing` counts calls captured but never
 * committed, found as holes in their numbers. With the run's token usage, also the input tokens it has sent against its
 * limit, with fresh input, cache reads and cache writes apart; every input token counts toward the limit, cached or
 * not, so the limit does not depend on whether a prefix was still in the cache. Over any limit, the run sends no more
 * readers or critics and composes the answer from what it has.
 */
function spent(
  graph: Graph.Graph,
  run: string,
  protocol: ReturnType<typeof protocolOf>,
  now: Date,
  usage: RunUsage | undefined,
) {
  const limits = protocol?.body.budgets ?? {}
  const number = (key: string) => (typeof limits[key] === "number" ? (limits[key] as number) : undefined)
  const receipts = graph.inRun(run).flatMap((entry) => (entry.revision.kind === "receipt" ? [entry.revision] : []))
  const models = receipts.filter((receipt) => receipt.body.step.kind === "model")
  const started = startedAt(graph, run)
  const minutes = started === undefined ? 0 : Math.floor((now.getTime() - started) / 60_000)
  const limit = { minutes: number("minutes"), modelCalls: number("modelCalls"), inputTokens: number("inputTokens") }
  // A protocol written before the reserve existed keeps none: its run stopped researching at the limit, as it did then.
  const reserve = Math.min(Math.max(number("reserve") ?? 0, 0), 0.5)
  const wrapUp = (value: number | undefined) => (value === undefined ? undefined : Math.floor(value * (1 - reserve)))
  const at = (value: number | undefined) => (value === undefined ? {} : { wrapUp: wrapUp(value)! })
  const tokens =
    usage === undefined
      ? undefined
      : {
          used: inputOf(usage),
          ...(limit.inputTokens === undefined ? {} : { limit: limit.inputTokens }),
          ...at(limit.inputTokens),
          fresh: usage.input,
          cacheRead: usage.cacheRead,
          cacheWrite: usage.cacheWrite,
          output: usage.output,
          sessions: usage.sessions,
          unread: usage.unread,
        }
  const critic = criticReserve(graph, run, protocol, number("critic"), reserve, limit)
  // Where readers stop, so the critic can still judge each sub-question that has not had its judgment: the wrap-up
  // point less one critic's share per such sub-question. Minutes are left out: critics run side by side.
  const readersStop = (value: number | undefined, share: number | undefined) =>
    value === undefined || share === undefined || critic === undefined
      ? undefined
      : Math.max(0, wrapUp(value)! - critic.owed.length * share)
  const stops = {
    modelCalls: readersStop(limit.modelCalls, critic?.calls),
    inputTokens: readersStop(limit.inputTokens, critic?.tokens),
  }
  const past = (grace: (share: number) => number) =>
    (stops.modelCalls !== undefined && models.length >= stops.modelCalls + grace(critic!.calls!)) ||
    (stops.inputTokens !== undefined &&
      tokens !== undefined &&
      tokens.used >= stops.inputTokens + grace(critic!.tokens!))
  const over =
    (limit.minutes !== undefined && minutes >= wrapUp(limit.minutes)!) ||
    (limit.modelCalls !== undefined && models.length >= wrapUp(limit.modelCalls)!) ||
    (limit.inputTokens !== undefined && tokens !== undefined && tokens.used >= wrapUp(limit.inputTokens)!)
  return {
    minutes: { used: minutes, ...(limit.minutes === undefined ? {} : { limit: limit.minutes }), ...at(limit.minutes) },
    modelCalls: {
      used: models.length,
      ...(limit.modelCalls === undefined ? {} : { limit: limit.modelCalls }),
      ...at(limit.modelCalls),
      ...(stops.modelCalls === undefined ? {} : { readersStop: stops.modelCalls }),
      missing: holes(models),
    },
    ...(tokens === undefined
      ? {}
      : { inputTokens: { ...tokens, ...(stops.inputTokens === undefined ? {} : { readersStop: stops.inputTokens }) } }),
    ...(critic === undefined ? {} : { critic }),
    ...(Harness.of(protocol) === "minimal" ? { harness: "minimal" as const } : {}),
    // Past the readers' stop point: no reader may be sent or search, and the rest before the wrap-up is the critics'.
    readersOver: !over && past(() => 0),
    // An eighth of a critic's share past it: a reader still running is stopped, after a little room to write its
    // claims for what it has quoted.
    readersStopped: !over && past((share) => Math.ceil(share / 8)),
    // Past the wrap-up point of any limit: the run stops researching and discloses what is left.
    over,
    // At the limit of model calls or input tokens: no model call of the run may be made, the wrap-up's included.
    // Minutes are not a stop: they keep counting after a run, and a lead's later chat must not be cut off by them.
    // A protocol with no reserve leaves nothing for the wrap-up, so its run is never stopped outright: it stops
    // researching at the limit, as it did before the reserve existed, and the writer may still compose.
    exhausted:
      reserve > 0 &&
      ((limit.modelCalls !== undefined && models.length >= limit.modelCalls) ||
        (tokens?.limit !== undefined && tokens.used >= tokens.limit)),
  }
}

/**
 * What the run keeps for its critic: one share of each limit for every sub-question that has had no judgment of
 * whether its evidence is enough and no gap. A sub-question leaves the count at its first judgment, enough or thin,
 * and never comes back, so the readers' stop point only moves later: a judged sub-question's later rounds come out of
 * the shared budget, and a claim added after a judgment never takes room back from a reader. A protocol written
 * before the critic's share existed keeps none.
 */
function criticReserve(
  graph: Graph.Graph,
  run: string,
  protocol: ReturnType<typeof protocolOf>,
  share: number | undefined,
  reserve: number,
  limit: { readonly modelCalls?: number; readonly inputTokens?: number },
) {
  const subquestions = protocol?.body.subquestions ?? []
  if (share === undefined || share <= 0 || subquestions.length === 0) return undefined
  const part = (Math.min(share, 0.9) * (1 - reserve)) / subquestions.length
  // A gap stands in for the critic's pass only when it was recorded before any claim answered its sub-question.
  // Readers record gaps for what they could not reach (a paywalled full text) after their claims; in both live runs
  // such gaps settled every answered sub-question by about call 130, and the critic's share was never kept. Reading the
  // order, not the current claims, keeps a settled sub-question settled.
  const answeredAt = new Map<string, number>()
  for (const entry of graph.inRun(run)) {
    const revision = entry.revision
    if (revision.kind !== "claim" || revision.body.addresses === "none" || byCritic(graph, revision)) continue
    const id = revision.body.addresses.subquestion
    answeredAt.set(id, Math.min(answeredAt.get(id) ?? entry.seq, entry.seq))
  }
  const settled = new Set(
    graph.inRun(run).flatMap((entry) => {
      const revision = entry.revision
      if (revision.kind !== "judgment") return []
      if (revision.body.type === "gap")
        return entry.seq < (answeredAt.get(revision.body.subquestion) ?? Infinity) ? [revision.body.subquestion] : []
      if (revision.body.type !== "integrity" || revision.body.mode !== Integrity.THIN || !byCritic(graph, revision))
        return []
      return revision.body.rests.flatMap((ref) => {
        const rested = graph.get(ref)
        return rested.kind === "claim" && rested.body.addresses !== "none" ? [rested.body.addresses.subquestion] : []
      })
    }),
  )
  const per = (value: number | undefined) => (value === undefined ? undefined : Math.ceil(value * part))
  return {
    /** The sub-questions still owed a critic's judgment, by id. */
    owed: subquestions.filter((item) => !settled.has(item.id)).map((item) => item.id),
    /** One critic's share of the model calls and input tokens. */
    calls: per(limit.modelCalls),
    tokens: per(limit.inputTokens),
  }
}

/** Model calls numbered by a process but absent from the record: for each process, its highest number less its count. */
function holes(models: readonly ResearchRecord.Revision<"receipt">[]) {
  const numbers = Map.groupBy(
    models.flatMap((receipt) => {
      const call = receipt.context === "none" ? "" : receipt.context.call
      const match = call.startsWith(MODEL_CALL) ? /^(.*)#(\d+)$/.exec(call.slice(MODEL_CALL.length)) : null
      return match === null ? [] : [{ process: match[1], n: Number(match[2]) }]
    }),
    (item) => item.process,
  )
  return [...numbers.values()].reduce(
    (sum, items) => sum + Math.max(...items.map((item) => item.n)) - new Set(items.map((item) => item.n)).size,
    0,
  )
}

/** A claim of the run as an agent reads it: its words, its tier, and each quote with the address it was cut from. */
/** The run's quotes no claim cites, or one session's, each with its words and where it was cut. */
export function looseQuotes(store: Store.Reader, run: string, session?: string) {
  if (!Switches.on("unused-findings")) return []
  const graph = store.graph()
  return Unused.quotes(graph, run, session).map((fragment) => {
    const place = placeOf(store, graph, fragment)
    return {
      fragment: fragment.objectId,
      quote: fragment.body.selector.quote,
      address: "address" in place ? place.address : undefined,
    }
  })
}

export interface Listed {
  readonly claim: string
  readonly text: string
  readonly subquestion?: string
  readonly by: string
  readonly tier: string
  /** The flags that qualify the tier, as the answer renders them. */
  readonly flags: readonly string[]
  readonly critic: "disputed" | "stands" | "none"
  readonly evidence: readonly {
    readonly evidence: string
    readonly role: string
    readonly by: string
    readonly note: string
    readonly fragment?: string
    readonly quote?: string
    readonly address?: string
    readonly title?: string
    readonly page?: number
    readonly table?: Table.Labels
    readonly computation?: string
  }[]
}

/**
 * The run's claims, or one sub-question's or one claim's, read from the record: what a critic or writer is given as
 * ids becomes text here, so no agent needs another's prose to know what a claim says or where its quote came from.
 */
export function claims(
  store: Store.Reader,
  graph: Graph.Graph,
  run: string,
  filter: { readonly subquestion?: string; readonly claim?: string } = {},
): Listed[] {
  const known = facts(store, graph)
  return graph
    .inRun(run)
    .filter((entry) => graph.isHead(entry) && entry.revision.kind === "claim")
    .map((entry) => entry.revision as ResearchRecord.Revision<"claim">)
    .filter((item) => filter.claim === undefined || item.objectId === filter.claim)
    .filter(
      (item) =>
        filter.subquestion === undefined ||
        (item.body.addresses !== "none" && item.body.addresses.subquestion === filter.subquestion),
    )
    .map((item) => {
      const ref = ResearchRecord.refOf(item)
      const derived = Tier.derive({ graph, claim: ref, asOfSeq: graph.lastSeq, facts: known })
      return {
        claim: item.objectId,
        text: item.body.text,
        ...(item.body.addresses === "none" ? {} : { subquestion: item.body.addresses.subquestion }),
        by: item.author.id,
        tier: derived.tier,
        flags: derived.flags,
        critic: criticOf(graph, item),
        evidence: evidenceOf(graph, ref).flatMap((link): Listed["evidence"][number][] => {
          const shared = {
            evidence: link.objectId,
            role: link.body.role,
            by: link.author.id,
            note: link.body.note,
          }
          if (link.body.basis.kind === "computation")
            return [{ ...shared, computation: link.body.basis.output.objectId }]
          return link.body.basis.cited.map((cite) => {
            const fragment = graph.get(cite.fragment, "fragment")
            return {
              ...shared,
              fragment: fragment.objectId,
              quote: fragment.body.selector.quote,
              ...placeOf(store, graph, fragment),
              ...tableOf(store, graph, fragment),
            }
          })
        }),
      }
    })
}

/**
 * The table labels kept when a fragment was cut, from its receipt. Quotes cut before labels were kept have none. A label
 * from the stored text must still be there word for word, or none is shown.
 */
function tableOf(
  store: Store.Reader,
  graph: Graph.Graph,
  fragment: ResearchRecord.Revision<"fragment">,
): { readonly table?: Table.Labels } {
  for (const { revision } of graph.writers(ResearchRecord.refOf(fragment))) {
    if (revision.kind !== "receipt" || revision.body.step.kind !== "tool") continue
    const step = revision.body.step
    if (step.tool !== "evidence.quote" || step.output === "none") continue
    try {
      const output = JSON.parse(new TextDecoder().decode(store.readBlob(step.output.digest as Canonical.Digest))) as {
        readonly table?: Table.Labels
      }
      if (output.table === undefined) continue
      const text = store.readBlob(fragment.body.representationDigest as Canonical.Digest)
      if (Table.holds(text, output.table)) return { table: output.table }
    } catch {
      // A receipt or text that cannot be read is what `research verify` reports; the quote is shown without labels.
    }
  }
  return {}
}

/** Where a fragment was cut: its work's title, the address of its first sentence, and its page. */
function placeOf(store: Store.Reader, graph: Graph.Graph, fragment: ResearchRecord.Revision<"fragment">) {
  const entry = Workspace.find(graph, ResearchRecord.refOf(sourceOf(graph, fragment)))
  const page = fragment.body.page === "none" ? {} : { page: fragment.body.page.number }
  if (entry === undefined) return page
  const located = Workspace.locate(store, graph, entry)
  const node =
    located?.representation.objectId === fragment.body.representation.objectId
      ? located.tree.nodes.find((item) => item.kind === "sentence" && item.start === fragment.body.selector.start)
      : undefined
  return {
    title: entry.title,
    address: node === undefined ? entry.short : Workspace.addressOf(entry, node),
    ...page,
  }
}

/**
 * Rechecks the record and replays the run's receipts. A replay error is a defect and is raised, not counted as an
 * unverifiable step.
 */
/** The record's verification, and a replay of the run's receipts (of every receipt without a run). */
export async function check(store: Store.Store, run: string | undefined) {
  return { record: store.verify(), replay: await replay(store, run) }
}

/**
 * Replays receipts: computations run again in their engine, and Code Mode scripts run again in their interpreter with
 * every tool call answered from its log, so a script that called tools replays with no live call.
 */
export function replay(store: Store.Reader, run: string | undefined) {
  return Replay.runAsync(store, {
    script: Replay.engines(Compute.replay, Script.replay),
    // A search reads its stored answers again: the works it recorded must be the ones they list.
    recheck: Searched.recheck,
    rerun: rerun(store),
    ...(run === undefined ? {} : { run }),
  })
}

/** Every check the program can run again from a receipt: the rerun a replay of a research record needs. */
export function rerun(store: Store.Reader) {
  return (tool: string, version: string, input: Uint8Array) =>
    Integrity.rerun(store)(tool, version, input) ??
    Ratings.rerun(store)(tool, version, input) ??
    Contrary.rerun(store)(tool, version, input) ??
    Unused.rerun(store)(tool, version, input) ??
    Missing.rerun(store)(tool, version, input) ??
    Single.rerun(store)(tool, version, input)
}

export { facts }

export interface Sentence {
  readonly text: string
  readonly claim?: string
  /** The gap the sentence discloses: the program writes its words. */
  readonly gap?: string
}

/**
 * Writes the answer as an artifact over the claims it rests on, and renders it in Markdown: each sentence with its
 * claim and tier and numbered sources, then each cited claim's quotes once, then the open items. `Answer.read` renders
 * the stored answer again later, in Markdown or HTML, with no model.
 */
export function answer(
  store: Store.Store,
  call: Call,
  input: { readonly sentences: readonly Sentence[]; readonly leave_out?: readonly Unused.LeftOut[] },
  usage?: RunUsage,
) {
  const started = Receipt.now(call)
  if (input.sentences.length === 0) throw new Error("an answer has at least one sentence")
  const graph = store.graph()
  // Answered plus disclosed equals asked: every sub-question has a claim that cites evidence, a recorded gap, or, once
  // the budget is spent, a place in what the answer lists as unfinished. Until then there is no answer.
  const account = status(graph, call.context.run, new Date(), usage).account
  if (account.asked.length === 0) throw new Error("an answer belongs to a run with a protocol; write it first")
  if (account.missing.length > 0) throw new Error(unaccounted(graph, call.context.run, account))
  const named = Switches.on("missing-claims") ? gapsNamed(store, graph, call.context.run, input.sentences) : undefined
  const sentences = named?.sentences ?? input.sentences
  const claims = sentences.map((sentence) =>
    sentence.claim === undefined ? undefined : head(graph, sentence.claim, "claim"),
  )
  // What the run had spent when it answered, kept with the answer: a later read has no session usage to recount.
  const spentThen = budget(graph, call.context.run, new Date(), usage)
  // The integrity check: recorded whether it passes or not, and refusing while a finding is open. It reads the
  // critic's thin-evidence judgments by this build's critic pin, which the input records for replay.
  const checked: Integrity.Input = {
    run: call.context.run,
    asOfSeq: graph.lastSeq,
    sentences: sentences.map((sentence, index) => ({
      // A gap's sentence is the program's, and counts the sources it searched: the writer states no number there.
      text: named?.gaps[index] === undefined ? sentence.text : "",
      claim: claims[index] === undefined ? ("none" as const) : ResearchRecord.refOf(claims[index]),
    })),
    budgetOver: spentThen.over,
    critic: Critic.pin(store.algorithm).digest,
  }
  const verdict = Integrity.check(store, graph, checked)
  const verdictArtifact = recordVerdict(store, call, checked, verdict)
  // A sentence that calls evidence missing while its claim has a quote against it is refused once. Both refusals are
  // given together, so one rewrite can settle both.
  const contrary = Contrary.record(store, call, {
    run: checked.run,
    asOfSeq: checked.asOfSeq,
    sentences: checked.sentences,
    over: spentThen.over,
    last: !roomToRewrite(spentThen),
  })
  // A sentence that says the library lacks something must name a gap, whose words the program has already put in.
  const missing =
    named === undefined
      ? undefined
      : Missing.record(store, call, {
          run: checked.run,
          asOfSeq: checked.asOfSeq,
          of: "answer",
          sentences: sentences.map((sentence, index) => ({ text: sentence.text, gap: named.gaps[index] ?? "none" })),
          texts: named.texts,
          over: spentThen.over,
          last: !roomToRewrite(spentThen),
        })
  // A claim the run wrote and the draft does not use goes back to the writer once, with the other refusals.
  const unused = !Switches.on("unused-findings")
    ? undefined
    : Unused.record(store, call, {
        run: checked.run,
        asOfSeq: checked.asOfSeq,
        sentences: checked.sentences,
        leftOut: input.leave_out ?? [],
        last: !roomToRewrite(spentThen),
        critic: Critic.pin(store.algorithm).digest,
      })
  // A fact the critic says a quote answers, on evidence it judged thin, is stated with that limit: the thin finding on
  // it no longer blocks, and a draft that withholds it is sent back.
  const single = !Switches.on("single-source")
    ? undefined
    : Single.record(store, call, {
        run: checked.run,
        asOfSeq: checked.asOfSeq,
        sentences: checked.sentences.map((sentence, index) => ({
          text: sentences[index]!.text,
          claim: sentence.claim,
          gap: named?.gaps[index] ?? "none",
        })),
        leftOut: input.leave_out ?? [],
        over: spentThen.over,
        last: !roomToRewrite(spentThen),
        critic: Critic.pin(store.algorithm).digest,
      })
  const blocking = Integrity.blocking(verdict).filter(
    (finding) => finding.check !== Integrity.THIN || single?.output.excused.includes(finding.key) !== true,
  )
  const advice =
    single !== undefined && blocking.some((finding) => finding.check === Integrity.THIN)
      ? Single.advice(single.output)
      : []
  const refusals = [
    ...(blocking.length > 0 ? [Integrity.refusal(verdict, verdictArtifact.objectId, blocking)] : []),
    ...advice,
    ...(single === undefined ? [] : [Single.refusal(single.output) ?? []].flat()),
    ...(contrary === undefined ? [] : [Contrary.refusal(contrary.output, contrary.artifact.objectId) ?? []].flat()),
    ...(missing === undefined ? [] : [Missing.refusal(missing.output) ?? []].flat()),
    ...(unused === undefined ? [] : [Unused.refusal(unused.output) ?? []].flat()),
  ]
  if (refusals.length > 0) throw new Error(refusals.join("\n\n"))
  // The cited sources' authority ratings, recorded under the rubric this build pins; the answer names them.
  const cited = [
    ...new Set(
      claims.flatMap((item) =>
        item === undefined
          ? []
          : Integrity.sourcesOf(graph, ResearchRecord.refOf(item), graph.lastSeq).map((source) => source.objectId),
      ),
    ),
  ]
  const rated = cited.length === 0 ? undefined : Ratings.record(store, call, Ratings.inputOf(store.graph(), cited))
  const output = store.admit(
    new TextEncoder().encode(
      Canonical.json({
        sentences: sentences.map((sentence, index) => ({
          text: sentence.text,
          claim: claims[index] === undefined ? "none" : ResearchRecord.refOf(claims[index]),
          ...(named?.gaps[index] === undefined ? {} : { gap: named.gaps[index] }),
          ...limitOf(single?.output, claims[index]),
        })),
      }),
    ),
  ).digest
  const inputs = [
    ...new Map(
      claims.flatMap((item) => (item === undefined ? [] : [[Ref.key(ResearchRecord.refOf(item)), item]])),
    ).values(),
  ].map(ResearchRecord.refOf)
  const artifact = Receipt.program(store, call, "artifact", {
    // The verdict it passed is among the answer's inputs, so the answer names the check it was written under.
    inputs: [
      ...inputs,
      ResearchRecord.refOf(verdictArtifact),
      ...(contrary === undefined ? [] : [ResearchRecord.refOf(contrary.artifact)]),
      ...(missing === undefined ? [] : [ResearchRecord.refOf(missing.artifact)]),
      ...(unused === undefined ? [] : [ResearchRecord.refOf(unused.artifact)]),
      ...(single === undefined ? [] : [ResearchRecord.refOf(single.artifact)]),
      ...(rated === undefined ? [] : [ResearchRecord.refOf(rated.artifact)]),
    ].toSorted(Ref.compare),
    output: { digest: output, schema: "research-answer@1", mediaType: "application/json" },
    transformation: "research.answer@1",
  })
  const result = { answer: artifact.objectId }
  const written = Receipt.commit(
    store,
    call,
    started,
    stored("research.answer", input, { ...result, budget: spentThen, account }),
    [artifact],
  )
  return {
    ...result,
    receipt: written.receipt.objectId,
    markdown: AnswerRender.markdown(
      view(store, {
        answer: result.answer,
        run: call.context.run,
        sentences: sentences.map((sentence, index) => ({
          text: sentence.text,
          ...(named?.gaps[index] === undefined ? {} : { gap: named.gaps[index] }),
        })),
        claims,
        spent: spentThen,
        integrity: { artifact: verdictArtifact.objectId, verdict },
        ...(contrary === undefined ? {} : { contrary: contrary.output }),
        ...(missing === undefined ? {} : { missing: missing.output }),
        ...(unused === undefined ? {} : { unused: unused.output }),
        ...(single === undefined ? {} : { single: single.output }),
        ...(rated === undefined ? {} : { ratings: rated.output }),
      }),
    ),
  }
}

/** What an answer says of a sentence that rests on a fact with thin evidence, stored with the sentence. */
function limitOf(output: Single.Output | undefined, claim: ResearchRecord.Revision<"claim"> | undefined) {
  const fact = claim && output?.facts.find((item) => Ref.equals(item.claim, ResearchRecord.refOf(claim)))
  return fact === undefined ? {} : { limit: fact.limit }
}

/**
 * The gaps a draft's sentences name, each sentence's words replaced by the program's. A gap's id given as a claim, and a
 * gap's own sentence copied without its id, are read as naming it.
 */
function gapsNamed(store: Store.Reader, graph: Graph.Graph, run: string, sentences: readonly Sentence[]) {
  const { texts } = Sweep.library(graph)
  const states = Missing.states(store, graph, run, texts)
  const found = sentences.map((sentence) => {
    const id = sentence.gap?.trim() || undefined
    const claim = sentence.claim
    if (id === undefined)
      return states.find(
        (state) => state.gap.objectId === claim || (claim === undefined && state.sentence === sentence.text.trim()),
      )
    if (claim !== undefined && claim !== "" && claim !== id)
      throw new Error("a sentence names a claim or a gap, not both: give each its own sentence")
    const state = states.find((item) => item.gap.objectId === id)
    if (state === undefined)
      throw new Error(
        `${id} is not a gap of this run.${states.length === 0 ? " It recorded none." : ` Its gaps: ${states.map((item) => item.gap.objectId).join(", ")}`}`,
      )
    return state
  })
  return {
    texts,
    gaps: found.map((state) => state?.gap),
    sentences: sentences.map(
      (sentence, index): Sentence =>
        found[index] === undefined
          ? { text: sentence.text, ...(sentence.claim === undefined ? {} : { claim: sentence.claim }) }
          : { text: found[index].sentence },
    ),
  }
}

/**
 * Whether the run has room for its writer to compose again: more than a quarter of the wrap-up reserve is left of its
 * model calls and input tokens, the limits that stop a session outright. Minutes stop no session, so they never count.
 */
function roomToRewrite(spent: Budget) {
  return [spent.modelCalls, "inputTokens" in spent ? spent.inputTokens : undefined].every((item) => {
    if (item?.limit === undefined) return true
    return item.used < item.limit - (item.limit - (item.wrapUp ?? item.limit)) / 4
  })
}

/**
 * Records a draft's integrity verdict as an artifact written by a `research.integrity` receipt that replay reruns. Its
 * object id is derived from the draft, the verdict and its inputs, so composing the same draft again over an unchanged
 * record writes nothing new.
 */
function recordVerdict(store: Store.Store, call: Call, input: Integrity.Input, verdict: Integrity.Verdict) {
  const output = store.admit(new TextEncoder().encode(Canonical.json(verdict))).digest
  const inputs = Integrity.inputs(verdict)
  // The draft is part of the id: two drafts with the same verdict are two checks, each replayed against its own draft.
  const draft = { run: input.run, sentences: input.sentences, budgetOver: input.budgetOver }
  const objectId = `artifact-${Canonical.hexOf(Canonical.digest({ verdict: output, inputs, draft }, store.algorithm)).slice(0, 16)}`
  const existing = store.graph().latest(objectId)
  if (existing?.revision.kind === "artifact") return existing.revision as ResearchRecord.Revision<"artifact">
  const started = Receipt.now(call)
  const artifact = Receipt.program(
    store,
    call,
    "artifact",
    {
      inputs,
      output: { digest: output, schema: Integrity.SCHEMA, mediaType: "application/json" },
      transformation: Integrity.TRANSFORMATION,
    },
    objectId,
  )
  // Its own key: the answer this call may write next is a separate commit.
  Receipt.commit(
    store,
    { ...call, ...(call.key === undefined ? {} : { key: `${call.key}#integrity` }) },
    started,
    {
      tool: Integrity.TOOL,
      version: Integrity.VERSION,
      replay: "rerun",
      input,
      output: verdict,
      schema: { input: `${Integrity.TOOL}-input@1`, output: Integrity.SCHEMA },
    },
    [artifact],
  )
  return artifact
}

/** Each sub-question in a run: asked, answered by an evidenced claim, disclosed as a gap or unfinished, or neither. */
export type Account = ReturnType<typeof status>["account"]

/** Why an answer is refused: the sub-questions with neither a claim nor a disclosure, and what to do about each. */
export function unaccounted(graph: Graph.Graph, run: string, account: Account) {
  const texts = new Map((protocolOf(graph, run)?.body.subquestions ?? []).map((item) => [item.id, item.text]))
  return [
    `${account.missing.length} of ${account.asked.length} sub-questions are neither answered nor disclosed, and answered plus disclosed must equal asked:`,
    ...account.missing.map((id) => `- ${id}: ${texts.get(id) ?? id}`),
    "Assess what the sources support for each: a claim that cites quotes, which may say the sources support it, support it only in part, disagree, or do not support it; or a gap that names the searches it rests on.",
  ].join("\n")
}

/** A run's recorded gaps, newest per sub-question, as the answer discloses them. */
function gapsOf(graph: Graph.Graph, run: string) {
  return graph
    .inRun(run)
    .filter((entry) => graph.isHead(entry))
    .flatMap((entry) =>
      entry.revision.kind === "judgment" && entry.revision.body.type === "gap" ? [entry.revision.body] : [],
    )
}

/** The claims of an answer's sentences, as the answer artifact names them: exact revisions, or none. */
export type AnswerClaims = readonly (ResearchRecord.Revision<"claim"> | undefined)[]

/**
 * The answer as plain data for the renderers in `answer-render.ts`: each sentence with its claim's tier, each cited
 * claim once with its quotes and computations, numbered sources, and what the run disclosed. Tiers are derived at the
 * record's head. `spent` is the budget as the answer recorded it; without it, the budget is counted now from `usage`.
 */
export function view(
  store: Store.Reader,
  input: {
    readonly answer: string
    readonly run: string
    readonly sentences: readonly { readonly text: string; readonly gap?: Ref.Exact }[]
    readonly claims: AnswerClaims
    readonly spent?: Budget
    readonly usage?: RunUsage
    /** The verdict the answer passed, and its artifact's id. */
    readonly integrity?: { readonly artifact: string; readonly verdict: Integrity.Verdict }
    /** The check for sentences that call contrary evidence missing, when it found one. */
    readonly contrary?: Contrary.Output
    /** The check for sentences that say something is missing, when it found one or the run recorded a gap. */
    readonly missing?: Missing.Output
    /** The check for claims the answer does not use, when it left any out. */
    readonly unused?: Unused.Output
    /** The check for facts on thin evidence, when the run had any. */
    readonly single?: Single.Output
    /** The cited sources' ratings the answer was composed under; absent for an answer written before them. */
    readonly ratings?: { readonly asOfSeq: number; readonly ratings: readonly Rating.Rated[] }
    /** The independent reviews of the answer; absent when none was recorded. */
    readonly reviews?: readonly AnswerRender.Review[]
  },
): AnswerRender.View {
  const graph = store.graph()
  const base = facts(store, graph)
  // A computation's replay runs its script again: once per computation, however often the answer cites it.
  const replays = new Map<string, boolean>()
  const known: Tier.Facts = {
    ...base,
    replayed: (run) => {
      const key = Ref.key(run)
      return replays.get(key) ?? replays.set(key, base.replayed(run)).get(key)!
    },
  }
  const numbers = new Map<string, number>()
  const numberOf = (source: ResearchRecord.Revision<"source">) =>
    numbers.get(source.objectId) ?? numbers.set(source.objectId, numbers.size + 1).get(source.objectId)!
  // Each claim once, numbered in the order the answer first cites it.
  const order = new Map<string, number>()
  for (const item of input.claims)
    if (item !== undefined && !order.has(Ref.key(ResearchRecord.refOf(item))))
      order.set(Ref.key(ResearchRecord.refOf(item)), order.size + 1)
  const built = new Map<number, AnswerRender.Claim>()
  for (const [index, item] of input.claims.entries()) {
    if (item === undefined) continue
    const ref = ResearchRecord.refOf(item)
    const number = order.get(Ref.key(ref))!
    const done = built.get(number)
    if (done !== undefined) {
      built.set(number, { ...done, citedBy: [...done.citedBy, index + 1] })
      continue
    }
    const derived = Tier.derive({ graph, claim: ref, asOfSeq: graph.lastSeq, facts: known })
    const links = evidenceOf(graph, ref)
    const quotes = links.flatMap((link) =>
      link.body.basis.kind === "quote"
        ? link.body.basis.cited.map((cite) => {
            const fragment = graph.get(cite.fragment, "fragment")
            return {
              source: numberOf(sourceOf(graph, fragment)),
              ...(fragment.body.page === "none" ? {} : { page: fragment.body.page.number }),
              quote: fragment.body.selector.quote,
              ...tableOf(store, graph, fragment),
              role: link.body.role,
              detractor: link.body.role !== "supports" && byCritic(graph, link),
              ...(link.body.role === "supports" ? {} : withPart(disputedPart(graph, link))),
              note: link.body.note,
              verified: known.verified(ResearchRecord.refOf(fragment)),
            }
          })
        : [],
    )
    const computations = links.flatMap((link) =>
      link.body.basis.kind === "computation"
        ? [
            {
              id: graph.get(link.body.basis.output, "artifact").objectId,
              ...computationOf(store, graph, link.body.basis.run),
              role: link.body.role,
              replayed: known.replayed(link.body.basis.run),
            },
          ]
        : [],
    )
    built.set(number, {
      number,
      id: item.objectId,
      text: item.body.text,
      tier: derived.tier,
      flags: derived.flags,
      superseded: !graph.isHead(graph.entry(ref)),
      critic: criticOf(graph, item),
      quotes,
      computations,
      citedBy: [index + 1],
    })
  }
  // Notices on the sources each claim quotes, read at the head: shown beside the claim, its tier untouched. One the
  // answer's integrity check did not see is marked as learned since.
  const standings = new Map<string, Standing.Read>()
  const standingOf = (source: string) =>
    standings.get(source) ?? standings.set(source, Standing.read(store, graph, source)).get(source)!
  const checked = input.integrity?.verdict.standing
  const shown = (status: Standing.Status) => Standing.BLOCKING.includes(status) || Standing.DISCLOSED.includes(status)
  for (const [index, item] of input.claims.entries()) {
    if (item === undefined) continue
    const number = order.get(Ref.key(ResearchRecord.refOf(item)))!
    const claim = built.get(number)!
    if (claim.citedBy[0] !== index + 1) continue
    const notices = Integrity.sourcesOf(graph, ResearchRecord.refOf(item), graph.lastSeq).flatMap((source) => {
      const reference = numbers.get(source.objectId)
      const standing = standingOf(source.objectId)
      if (reference === undefined || !shown(standing.status)) return []
      const recorded = checked?.find((entry) => entry.source === source.objectId)
      const since =
        input.integrity !== undefined && (recorded?.status !== standing.status || recorded.key !== standing.key)
      return [
        {
          source: reference,
          status: standing.status,
          detail: Standing.describe(standing),
          ...(since ? { since: true } : {}),
        },
      ]
    })
    if (notices.length > 0) built.set(number, { ...claim, notices: notices.toSorted((a, b) => a.source - b.source) })
  }
  // A claim resting only on grade C or D sources is shown as such: the writer may not present it as established.
  // Its supporting sources are read at the position the ratings were made, so a later read of the answer marks the same.
  const rating = new Map((input.ratings?.ratings ?? []).map((item) => [item.source, item]))
  for (const item of input.claims) {
    if (item === undefined || input.ratings === undefined || rating.size === 0) continue
    const number = order.get(Ref.key(ResearchRecord.refOf(item)))!
    const sources = Integrity.sourcesOf(graph, ResearchRecord.refOf(item), input.ratings.asOfSeq, "supports")
    if (sources.length > 0 && sources.every((source) => rating.get(source.objectId)?.weak === true))
      built.set(number, { ...built.get(number)!, weak: true })
  }
  const claims = [...built.values()].toSorted((a, b) => a.number - b.number)
  const denied = new Map(
    (input.contrary === undefined ? [] : Contrary.unresolved(input.contrary)).map((item) => [
      item.sentence,
      item.sources,
    ]),
  )
  const unproven = new Set(input.missing === undefined ? [] : Missing.unresolved(input.missing))
  const withheld = input.single === undefined ? [] : Single.unresolved(input.single)
  const withholds = new Set(withheld.map((finding) => finding.sentence))
  const question = Integrity.questionFor(
    protocolOf(graph, input.run),
    input.integrity === undefined ? undefined : Integrity.versionOf(graph, input.integrity.artifact),
  )
  const sentences = input.sentences.map((sentence, index): AnswerRender.Sentence => {
    const item = input.claims[index]
    const { gap } = sentence
    const state = gap === undefined ? undefined : input.missing?.gaps.find((entry) => Ref.equals(entry.gap, gap))
    const contrary = {
      ...(denied.has(index + 1) ? { contrary: denied.get(index + 1)! } : {}),
      ...(unproven.has(index + 1) ? { unproven: true } : {}),
      ...(gap === undefined ? {} : { gap: state?.status ?? ("unchecked" as const) }),
      ...(withholds.has(index + 1) ? { withheld: true } : {}),
      ...limitOf(input.single, item),
    }
    if (item === undefined) return { text: sentence.text, tier: "unsupported", sources: [], unbacked: [], ...contrary }
    const claim = built.get(order.get(Ref.key(ResearchRecord.refOf(item)))!)!
    return {
      text: sentence.text,
      claim: claim.number,
      tier: claim.tier,
      ...(claim.weak === true ? { weak: true } : {}),
      ...contrary,
      sources: [...new Set(claim.quotes.map((quote) => quote.source))],
      // The integrity check's rule, so what the answer marks is what the check reads: quotes and computation results.
      unbacked: Integrity.unbacked(
        store,
        graph,
        sentence.text,
        ResearchRecord.refOf(item),
        graph.lastSeq,
        Integrity.counts(sentence.text, item),
        question,
      ).map((figure) => figure.written),
    }
  })
  const references = [...numbers].map(([objectId, number]) => {
    const standing = standingOf(objectId).status
    return {
      number,
      citation: citationOf(
        graph,
        ResearchRecord.refOf(graph.latest(objectId)!.revision as ResearchRecord.Revision<"source">),
      ),
      ...(shown(standing) ? { standing } : {}),
      ...(rating.get(objectId) === undefined
        ? {}
        : {
            grade: rating.get(objectId)!.grade,
            use: rating.get(objectId)!.use,
            rating: Rating.line(rating.get(objectId)!),
          }),
    }
  })
  const owed = status(graph, input.run, new Date(), input.usage, input.spent)
  const subquestions = new Map(
    (protocolOf(graph, input.run)?.body.subquestions ?? []).map((item) => [item.id, item.text]),
  )
  // What the run still owes, in terms a reader of the answer has: the claim's note number, or its words.
  const noted = new Map(claims.map((claim) => [claim.id, claim.number]))
  const owing = (item: {
    readonly subquestion?: string
    readonly claim?: string
    readonly detail: string
    readonly close: string
  }): AnswerRender.Owed => {
    if (item.claim === undefined)
      return {
        kind: "subquestion",
        text: item.subquestion === undefined ? item.detail : (subquestions.get(item.subquestion) ?? item.subquestion),
        detail: item.detail,
        close: item.close,
      }
    const found = graph.latest(item.claim)?.revision
    const claim = found?.kind === "claim" ? (found as ResearchRecord.Revision<"claim">) : undefined
    const number = noted.get(item.claim)
    return {
      kind: claim !== undefined && evidenceOf(graph, ResearchRecord.refOf(claim)).length > 0 ? "critic" : "evidence",
      text: claim?.body.text ?? item.claim,
      ...(number === undefined ? {} : { claim: number }),
      detail: item.detail,
      close: item.close,
    }
  }
  // A gap recorded for a fact the answer does state, such as one written before its quote was found.
  const statedIn = (gap: { readonly subquestion: string; readonly missing: string }) => {
    const found = input.single?.gaps.find(
      (item) => item.subquestion === gap.subquestion && item.missing === gap.missing,
    )
    const number = found && order.get(Ref.key(found.claim))
    return number === undefined ? {} : { stated: number }
  }
  const silent = withheld.filter((finding) => finding.how === "left out")
  const leftOut = (input.unused === undefined ? [] : Unused.leftOut(input.unused)).filter(
    (item) => !silent.some((finding) => finding.text === item.text),
  )
  return {
    answer: input.answer,
    run: input.run,
    ...(owed.question === undefined ? {} : { question: owed.question }),
    asOfSeq: graph.lastSeq,
    sentences,
    claims,
    references,
    gaps: gapsOf(graph, input.run).flatMap((gap) =>
      gap.type === "gap"
        ? [
            {
              subquestion: subquestions.get(gap.subquestion) ?? gap.subquestion,
              missing: gap.missing,
              close: gap.close,
              ...statedIn(gap),
            },
          ]
        : [],
    ),
    ...(input.unused === undefined ? {} : { leftOut }),
    ...(silent.length === 0
      ? {}
      : { withheld: silent.map((finding) => ({ text: finding.text, limit: finding.limit })) }),
    open: owed.open.map(owing),
    unfinished: owed.unfinished.map(owing),
    denied: denials(store, input.run).map((item) => ({
      detail: `${item.agent}: ${item.action}${item.resources.length === 0 ? "" : ` ${item.resources.join(", ")}`}`,
    })),
    ...(input.integrity === undefined
      ? {}
      : {
          integrity: integrityView({
            ...input.integrity,
            verdict: Single.excuse(input.integrity.verdict, input.single),
          }),
        }),
    ...(input.reviews === undefined || input.reviews.length === 0 ? {} : { reviews: input.reviews }),
  }
}

function integrityView(input: {
  readonly artifact: string
  readonly verdict: Integrity.Verdict
}): AnswerRender.Integrity {
  return {
    verdict: input.artifact,
    checks: input.verdict.checks.map((item) => ({
      check: item.check,
      status: item.status,
      findings: item.findings.map((finding) => ({
        ...(finding.sentence === undefined ? {} : { sentence: finding.sentence }),
        detail: finding.detail,
        ...(finding.accepted === undefined ? {} : { accepted: finding.accepted.reason }),
      })),
    })),
    disclosed: input.verdict.disclosed.map((item) => ({ detail: item.detail })),
    // A verdict recorded before judgments were listed has none.
    judged: (input.verdict.judged ?? []).map((item) => ({ detail: item.detail })),
    ...(input.verdict.standing === undefined
      ? {}
      : { unchecked: input.verdict.standing.filter((item) => item.status === "unchecked").length }),
  }
}

/**
 * The numbers a sentence states that its evidence does not: none within rounding of a number its claim, quotes or
 * computations state, read as written, as a percentage of a fraction, or as a fraction of a percentage. A sentence's
 * "67%" is backed by a computed 66.67 or 0.6667. Rendering marks them; refusing them is the integrity check's.
 */
export function unbacked(text: string, stated: readonly number[]) {
  return [
    ...new Set(
      [...text.matchAll(NUMBER)].flatMap((match) => {
        const written = match[0]
        const value = Number(written.replaceAll(",", ""))
        const percent = text[match.index + written.length] === "%"
        const decimals = written.split(".")[1]?.length ?? 0
        // Half a unit in the last written place, so 67 matches 66.67 and 1.5 matches 1.46.
        const slack = 0.5 * 10 ** -decimals + 1e-9
        const backed = stated.some((number) =>
          [
            number,
            // A percentage the evidence states as a fraction, such as 67% for 0.6667.
            ...(percent && Math.abs(number) <= 1 ? [number * 100] : []),
            // A fraction the evidence states as a percentage, such as 0.67 for 67%.
            ...(Math.abs(value) < 1 ? [number / 100] : []),
          ].some((candidate) => Math.abs(candidate - value) <= slack),
        )
        return backed ? [] : [written]
      }),
    ),
  ]
}

const withPart = (part: string | undefined) => (part === undefined ? {} : { disputes: part })

/** A revision written by the call's initiator, the agent or the researcher, in the call's context. */
function authored<K extends ResearchRecord.Kind>(
  store: Store.Store,
  call: Call,
  kind: K,
  objectId: string,
  body: unknown,
) {
  return ResearchRecord.create(
    {
      projectId: store.projectId,
      kind,
      schema: `${kind}@1`,
      objectId,
      parent: "none",
      author: call.context.initiator,
      context: call.context,
      body,
    },
    store.algorithm,
  ) as ResearchRecord.Revision<K>
}

/** The newest revision of an object the caller named by id, refused unless it is of the expected kind. */
function head<K extends ResearchRecord.Kind>(graph: Graph.Graph, objectId: string, kind: K) {
  const found = graph.latest(objectId)
  if (found === undefined || found.revision.kind !== kind) throw new Error(`no ${kind} has the id ${objectId}`)
  return found.revision as ResearchRecord.Revision<K>
}

/** The ids of the run's claims, in the order of each claim's newest revision. */
export function claimsOf(graph: Graph.Graph, run: string) {
  return graph
    .inRun(run)
    .filter((entry) => graph.isHead(entry) && entry.revision.kind === "claim")
    .map((entry) => entry.revision.objectId)
}

/** The run's protocol: the newest protocol revision written under that run. */
/**
 * A sub-question is named by its id alone. The refusal lists the ids: in an evaluation run a reader that was briefed with a
 * sub-question's text passed that text, "Q3", "sq2" or "1" dozens of times, and the refusal never told it what to pass.
 */
function known(protocol: NonNullable<ReturnType<typeof protocolOf>>, subquestion: string) {
  if (protocol.body.subquestions.some((item) => item.id === subquestion)) return
  throw new Error(
    `the protocol has no sub-question ${subquestion}; it asks ${protocol.body.subquestions.map((item) => item.id).join(", ")}. Pass one of these ids alone, not the sub-question's text`,
  )
}

export function protocolOf(graph: Graph.Graph, run: string) {
  return graph
    .inRun(run)
    .filter((entry) => graph.isHead(entry))
    .map((entry) => entry.revision)
    .findLast((revision): revision is ResearchRecord.Revision<"protocol"> => revision.kind === "protocol")
}

/** The numbers a quote states, such as 35 in "35%" and 1234.5 in "1,234.5". */
function numbersIn(quote: string) {
  return (quote.match(NUMBER) ?? []).map((match) => Number(match.replaceAll(",", "")))
}

const NUMBER = /\d+(?:,\d{3})*(?:\.\d+)?/g

/** The script receipt that wrote a computation's artifact, or `undefined` when no script wrote it. */
function computedIn(graph: Graph.Graph, artifact: Ref.Exact) {
  return graph
    .writers(artifact)
    .map((entry) => entry.revision)
    .find(
      (revision): revision is ResearchRecord.Revision<"receipt"> =>
        revision.kind === "receipt" && revision.body.step.kind === "script",
    )
}

/** A computation's stored script and result as text; either is missing when its file cannot be read. */
function computationOf(store: Store.Reader, graph: Graph.Graph, run: Ref.Exact) {
  const step = graph.get(run, "receipt").body.step
  const read = (digest: string) => {
    try {
      return new TextDecoder().decode(store.readBlob(digest as Canonical.Digest))
    } catch {
      return undefined
    }
  }
  if (step.kind !== "script") return {}
  const script = read(step.script.digest)
  const result = step.result === "none" ? undefined : read(step.result.digest)
  return { ...(script === undefined ? {} : { script }), ...(result === undefined ? {} : { result }) }
}

function evidenceOf(graph: Graph.Graph, claim: Ref.Exact) {
  return graph
    .referrers(claim.objectId)
    .flatMap((entry) =>
      entry.revision.kind === "evidence" && Ref.equals(entry.revision.body.claim, claim) && graph.isHead(entry)
        ? [entry.revision]
        : [],
    )
}

function sourceOf(graph: Graph.Graph, fragment: ResearchRecord.Revision<"fragment">) {
  const representation = graph.get(fragment.body.representation, "representation")
  const copy = graph.get(representation.body.copy, "copy")
  return graph.get(copy.body.source, "source")
}

/**
 * A source as a reader of the answer knows it: its authors, year and title, as "Western & Rosenfeld (2011). Unions,
 * norms, and the rise in US wage inequality." The record's ids are internal names and never appear here: a source with
 * no title is named by its DOI or arXiv id, else by where it was fetched from, else by the file it was added from.
 */
export function citationOf(graph: Graph.Graph, source: Ref.Exact) {
  const fields = Tier.citation(graph, source, graph.lastSeq)
  const authors = (Array.isArray(fields.author?.value) ? fields.author.value : []).flatMap((author) => {
    const item = author as { family?: unknown; literal?: unknown }
    const name = typeof item.family === "string" ? item.family : typeof item.literal === "string" ? item.literal : ""
    return name === "" ? [] : [name]
  })
  const who =
    authors.length === 0
      ? undefined
      : authors.length === 1
        ? authors[0]
        : authors.length === 2
          ? `${authors[0]} & ${authors[1]}`
          : `${authors[0]} et al.`
  const issued = fields.issued?.value as { "date-parts"?: number[][] } | undefined
  const year = issued?.["date-parts"]?.[0]?.[0]
  const title =
    typeof fields.title?.value === "string" && fields.title.value.trim() !== ""
      ? fields.title.value.trim()
      : untitled(graph, source)
  const when = year === undefined ? "n.d." : String(year)
  if (who === undefined) return `${title.replace(/\.$/, "")} (${when}).`
  return `${who} (${when}). ${title}${/[.?!]$/.test(title) ? "" : "."}`
}

/** What names a source that has no title: its DOI or arXiv id, the address it was fetched from, or the word file. */
function untitled(graph: Graph.Graph, source: Ref.Exact) {
  const revision = graph.get(source, "source")
  const id = revision.body.identifiers.find((item) => item.scheme === "doi" || item.scheme === "arxiv")
  if (id !== undefined) return id.scheme === "doi" ? `doi:${id.value}` : `arXiv:${id.value}`
  const from = graph
    .ofKind("copy")
    .map((entry) => entry.revision)
    .find((copy) => copy.kind === "copy" && copy.body.source.objectId === revision.objectId)
  if (from?.kind === "copy" && from.body.retrieved.from !== "file") {
    const url = new URL(from.body.retrieved.from)
    return `Untitled page at ${url.host}${url.pathname === "/" ? "" : url.pathname}`
  }
  return "Untitled local file"
}

/** The receipt that keeps a request an unattended run denied because nobody was present to approve it (unattended.ts). */
export const DENIED = "research.denied"

const DenialSchema = Schema.Struct({
  action: Schema.String,
  resources: Schema.Array(Schema.String),
  agent: Schema.String,
  reason: Schema.String,
})
export interface Denial extends Schema.Schema.Type<typeof DenialSchema> {}
const decodeDenial = Schema.decodeUnknownOption(Schema.fromJsonString(DenialSchema))

/** The denials kept in a run, and in its lead's session before the protocol started it, oldest first. */
export function denials(store: Store.Reader, run: string): (Denial & { readonly receipt: string })[] {
  if (run === "none") return []
  const graph = store.graph()
  const lead = sessionsOf(graph, run).lead
  const entries = [
    ...(lead === undefined
      ? []
      : graph
          .inSession(lead)
          .filter((entry) => entry.revision.context !== "none" && entry.revision.context.run === "none")),
    ...graph.inRun(run),
  ]
  return entries.flatMap((entry) => {
    const revision = entry.revision
    if (revision.kind !== "receipt" || revision.body.step.kind !== "tool" || revision.body.step.tool !== DENIED)
      return []
    const step = revision.body.step
    const input = Option.flatMap(
      Option.liftThrowable(() => new TextDecoder().decode(store.readBlob(step.input.digest as Canonical.Digest)))(),
      decodeDenial,
    )
    return [
      {
        ...Option.getOrElse(input, () => ({
          action: "unknown",
          resources: [],
          agent: "unknown",
          reason: "unreadable",
        })),
        receipt: revision.objectId,
      },
    ]
  })
}
