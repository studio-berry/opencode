export * as Screening from "./screening.js"

import { Graph, ResearchRecord } from "@opencode/research-record"
import { Receipt, Workspace } from "@opencode/research-library"
import type { Store } from "@opencode/research-store"
import { Integrity } from "./integrity.js"

/**
 * Screening: each source a run added is checked against the eligibility criteria its protocol fixed before the
 * first search, and the call is recorded as a `screening` judgment on the source and the protocol. The counts at each
 * stage are what a PRISMA 2020 flow diagram reports (Page et al., BMJ 2021;372:n71, doi:10.1136/bmj.n71): records
 * identified, screened, excluded with reasons, and included. Without them a run cannot honestly be called a systematic
 * review, and the integrity check refuses an answer that says so (`Integrity`, method check).
 *
 * The judgment exists in the contract since revision 1; this module only writes and counts it. One judgment object per
 * source and protocol: screening a source again revises its judgment (the graph keeps the earlier call in the object's
 * history, and refuses a revision that changes the source or the protocol), so the counts read each object's head.
 */

export type Call = "include" | "exclude" | "unsure"

/** Sources one call may screen: a batch keeps a commit, and the receipt that names it, small. */
export const BATCH = 50

export const TOOL = "library.screen"

export interface Input {
  /** The sources, by short address or object id; each must have been added in this run. */
  readonly sources: readonly string[]
  readonly call: Call
  readonly reason?: string
}

export interface Counts {
  /** The sources the run added: what screening has to cover. */
  readonly added: number
  readonly included: number
  readonly excluded: number
  readonly unsure: number
  /** Added sources with no screening judgment under the protocol. */
  readonly unscreened: number
}

/** The default reason for a call made without one. An exclusion always gives its own (see `screen`). */
const REASON: Record<Exclude<Call, "exclude">, string> = {
  include: "meets the protocol's criteria",
  unsure: "cannot be settled against the protocol's criteria from what was read",
}

/**
 * Writes one `screening` judgment per source, in one commit, against the run's protocol. Refused: a run with no
 * protocol (criteria precede evidence), a protocol that states no criteria (there is nothing to screen against), an
 * empty list, more than `BATCH` sources, a source not in the library, a source not added in this run, and an
 * exclusion without a reason (PRISMA 2020 reports why records were excluded). A source whose head judgment already
 * makes the same call with the same reason is left as it is.
 */
export function screen(store: Store.Store, call: Receipt.Actor, input: Input) {
  const started = Receipt.now(call)
  const graph = store.graph()
  const protocol = Integrity.protocolAt(graph, call.context.run, graph.lastSeq)
  if (protocol === undefined)
    throw new Error(
      "screening applies the run's protocol, and this run has none: write it with research_protocol first",
    )
  if (protocol.body.criteria.length === 0)
    throw new Error(
      "the run's protocol states no eligibility criteria, so there is nothing to screen against; criteria are fixed in the protocol before the first search",
    )
  if (input.sources.length === 0) throw new Error("name at least one source to screen")
  if (input.sources.length > BATCH)
    throw new Error(`screen at most ${BATCH} sources in one call; split the rest into further calls`)
  const reason = input.reason?.trim() ?? ""
  if (input.call === "exclude" && reason === "")
    throw new Error("say why the sources are excluded, naming the criterion they fail")
  const added = new Set(Integrity.addedIn(graph, call.context.run, graph.lastSeq))
  const named = new Map<string, Workspace.Entry>()
  for (const source of input.sources) {
    const entry = Workspace.find(graph, source)
    if (entry === undefined) throw new Error(`no source ${source} is in the library`)
    if (!added.has(entry.source.objectId))
      throw new Error(
        `source ${entry.short} was not added in this run: screening covers what this run identified, so add it with library_add first`,
      )
    named.set(entry.source.objectId, entry)
  }
  const heads = judgments(graph, call.context.run, protocol.objectId, graph.lastSeq)
  const protocolRef = ResearchRecord.refOf(protocol)
  const body = (source: Workspace.Entry) => ({
    type: "screening" as const,
    reason: reason === "" ? REASON[input.call as Exclude<Call, "exclude">] : reason,
    source: ResearchRecord.refOf(source.source),
    protocol: protocolRef,
    call: input.call,
  })
  const screened: { readonly source: string; readonly judgment: string }[] = []
  const revisions: ResearchRecord.Revision<"judgment">[] = []
  for (const entry of named.values()) {
    const content = body(entry)
    const previous = heads.get(entry.source.objectId)
    if (previous !== undefined && previous.body.call === content.call && previous.body.reason === content.reason) {
      screened.push({ source: entry.short, judgment: previous.objectId })
      continue
    }
    const revision = ResearchRecord.create(
      {
        projectId: store.projectId,
        kind: "judgment",
        schema: "judgment@1",
        objectId: previous?.objectId ?? Receipt.objectId("judgment"),
        parent: previous === undefined ? "none" : ResearchRecord.refOf(previous),
        author: call.context.initiator,
        context: call.context,
        body: content,
      },
      store.algorithm,
    ) as ResearchRecord.Revision<"judgment">
    revisions.push(revision)
    screened.push({ source: entry.short, judgment: revision.objectId })
  }
  const result = { screened, changed: revisions.length }
  const written = Receipt.commit(
    store,
    call,
    started,
    {
      tool: TOOL,
      version: "1",
      replay: "stored",
      input,
      output: result,
      schema: { input: `${TOOL}-input@1`, output: `${TOOL}-output@1` },
    },
    revisions,
  )
  return { ...result, counts: counts(store.graph(), call.context.run), receipt: written.receipt.objectId }
}

/** The head screening judgment on each source under the protocol, in the run, at the fence; keyed by source id. The
 * integrity check reads the same function, so its verdict and these counts never disagree. */
export const judgments = Integrity.screeningHeads

export type ScreeningJudgment = Integrity.ScreeningHead

/**
 * The run's screening counts under its protocol: the numbers a PRISMA-style flow reports. A run has one protocol, so
 * these are per protocol. Undefined when the run has no protocol.
 */
export function counts(graph: Graph.Graph, run: string, asOfSeq = graph.lastSeq): Counts | undefined {
  const protocol = Integrity.protocolAt(graph, run, asOfSeq)
  if (protocol === undefined) return undefined
  const added = Integrity.addedIn(graph, run, asOfSeq)
  const heads = judgments(graph, run, protocol.objectId, asOfSeq)
  const of = (call: Call) => added.filter((source) => heads.get(source)?.body.call === call).length
  return {
    added: added.length,
    included: of("include"),
    excluded: of("exclude"),
    unsure: of("unsure"),
    unscreened: added.filter((source) => !heads.has(source)).length,
  }
}

/** The counts as one line, for `research_status` and the CLI. */
export function line(counts: Counts) {
  return `screening: ${counts.added} added, ${counts.included} included, ${counts.excluded} excluded, ${counts.unsure} unsure, ${counts.unscreened} unscreened`
}
