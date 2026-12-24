export * as Answer from "./answer.js"

import { Canonical, Ref, ResearchRecord, type Graph } from "@opencode/research-record"
import type { Store } from "@opencode/research-store"
import { AnswerRender } from "./answer-render.js"
import { Contrary } from "./contrary.js"
import { Evidence } from "./evidence.js"
import { Integrity } from "./integrity.js"
import { Missing } from "./missing.js"
import { Ratings } from "./ratings.js"
import { Review } from "./review.js"
import { Single } from "./single.js"
import { Unused } from "./unused.js"

/**
 * Answers read back from the record, with no model and no session: what `opencode research export` writes and what a
 * server can send the desktop app's answer view (#89). The renderers themselves are in `answer-render.ts`.
 */

export const SCHEMA = "research-answer@1"
export const TRANSFORMATION = "research.answer@1"

/** A stored answer: its artifact, the receipt of the `research.answer` call that wrote it, and that call's run. */
export interface Stored {
  readonly artifact: ResearchRecord.Revision<"artifact">
  readonly receipt: ResearchRecord.Revision<"receipt">
  readonly run: string
}

/** Every answer in the record, oldest first; with `run`, only that run's. */
export function list(graph: Graph.Graph, run?: string): readonly Stored[] {
  return graph.ofKind("artifact").flatMap((entry) => {
    const artifact = entry.revision as ResearchRecord.Revision<"artifact">
    if (artifact.body.transformation !== TRANSFORMATION || artifact.body.output.schema !== SCHEMA) return []
    const receipt = graph
      .writers(ResearchRecord.refOf(artifact))
      .map((writer) => writer.revision)
      .find(
        (revision): revision is ResearchRecord.Revision<"receipt"> =>
          revision.kind === "receipt" &&
          revision.body.step.kind === "tool" &&
          revision.body.step.tool === "research.answer",
      )
    if (receipt === undefined || receipt.context === "none" || receipt.context.run === "none") return []
    if (run !== undefined && receipt.context.run !== run) return []
    return [{ artifact, receipt, run: receipt.context.run }]
  })
}

/** The newest answer, of `run` when given, or none. */
export function latest(graph: Graph.Graph, run?: string) {
  return list(graph, run).at(-1)
}

/** The budget an answer's receipt recorded as spent when it was written, if it recorded one. */
export function budgetOf(store: Store.Reader, stored: Stored): Evidence.Budget | undefined {
  const step = stored.receipt.body.step
  const output = step.kind === "tool" && step.output !== "none" ? step.output.digest : undefined
  return output === undefined ? undefined : (json(store, output) as { readonly budget?: Evidence.Budget }).budget
}

/**
 * The stored answer as a view: its sentences and the exact claim revisions they cite, from the answer artifact; the
 * budget it recorded, from its receipt (an answer written before the budget was recorded counts it now, without token
 * usage). Throws when the record lacks a file or revision the answer names.
 */
export function read(store: Store.Reader, answer: Stored | string): AnswerRender.View {
  const graph = store.graph()
  const stored = typeof answer === "string" ? list(graph).find((item) => item.artifact.objectId === answer) : answer
  if (stored === undefined) throw new Error(`no answer has the id ${answer as string}`)
  const decoded = { sentences: sentencesOf(store, stored) }
  const step = stored.receipt.body.step
  const output = step.kind === "tool" && step.output !== "none" ? step.output.digest : undefined
  const recorded = output === undefined ? undefined : (json(store, output) as { readonly budget?: Evidence.Budget })
  return Evidence.view(store, {
    answer: stored.artifact.objectId,
    run: stored.run,
    sentences: decoded.sentences,
    claims: decoded.sentences.map((sentence) =>
      sentence.claim === "none" ? undefined : graph.get(sentence.claim, "claim"),
    ),
    ...(recorded?.budget === undefined ? {} : { spent: recorded.budget }),
    ...integrityOf(store, graph, stored.artifact),
    ...contraryOf(store, graph, stored.artifact),
    ...missingOf(store, graph, stored.artifact),
    ...unusedOf(store, graph, stored.artifact),
    ...singleOf(store, graph, stored.artifact),
    ...ratingsOf(store, graph, stored.artifact),
    ...reviewsOf(graph, { ...stored, sentences: decoded.sentences }),
  })
}

/** The stored answer's sentences, each with the exact claim revision it cites or the gap it discloses, from the answer artifact. */
export function sentencesOf(store: Store.Reader, stored: Stored) {
  return (
    json(store, stored.artifact.body.output.digest) as {
      readonly sentences: readonly {
        readonly text: string
        readonly claim: Ref.Exact | "none"
        readonly gap?: Ref.Exact
        /** What the program says of a fact on thin evidence, after the sentence. */
        readonly limit?: string
      }[]
    }
  ).sentences
}

/** A stored answer as a review reads it, with its sentences. */
export function forReview(store: Store.Reader, stored: Stored): Review.Answer {
  return { ...stored, sentences: sentencesOf(store, stored) }
}

/** The answer's independent reviews, each finding with the researcher's acceptance while it stands. */
function reviewsOf(graph: Graph.Graph, answer: Review.Answer) {
  const listed = Review.of(graph, answer)
  if (listed.length === 0) return {}
  return {
    reviews: listed.map((item) => ({
      focus: item.focus,
      held: item.held,
      models: item.models,
      ...(item.sameFamily === undefined ? {} : { sameFamily: item.sameFamily }),
      findings: item.findings.map((finding) => ({
        number: finding.number,
        sentence: finding.sentence,
        issue: finding.issue,
        change: finding.change,
        ...(finding.accepted === undefined ? {} : { accepted: finding.accepted }),
      })),
    })),
  }
}

/** The integrity verdict an answer passed: the verdict artifact among its inputs, if it was written under one. */
function integrityOf(store: Store.Reader, graph: Graph.Graph, artifact: ResearchRecord.Revision<"artifact">) {
  const verdict = artifact.body.inputs
    .map((ref) => graph.get(ref))
    .find(
      (revision): revision is ResearchRecord.Revision<"artifact"> =>
        revision.kind === "artifact" && revision.body.transformation === Integrity.TRANSFORMATION,
    )
  if (verdict === undefined) return {}
  return {
    integrity: {
      artifact: verdict.objectId,
      verdict: json(store, verdict.body.output.digest) as Integrity.Verdict,
    },
  }
}

/** The check for sentences that call contrary evidence missing, if it let one through when the answer was written. */
function contraryOf(store: Store.Reader, graph: Graph.Graph, artifact: ResearchRecord.Revision<"artifact">) {
  const output = Contrary.ofAnswer(store, graph, artifact)
  return output === undefined ? {} : { contrary: output }
}

/** The check for sentences that say something is missing, if it found one or read a gap when the answer was written. */
function missingOf(store: Store.Reader, graph: Graph.Graph, artifact: ResearchRecord.Revision<"artifact">) {
  const output = Missing.ofAnswer(store, graph, artifact)
  return output === undefined ? {} : { missing: output }
}

/** The claims the answer left out, if the check found any when it was written. */
function unusedOf(store: Store.Reader, graph: Graph.Graph, artifact: ResearchRecord.Revision<"artifact">) {
  const output = Unused.ofAnswer(store, graph, artifact)
  return output === undefined ? {} : { unused: output }
}

/** The check for facts on thin evidence, if the run had any when the answer was written. */
function singleOf(store: Store.Reader, graph: Graph.Graph, artifact: ResearchRecord.Revision<"artifact">) {
  const output = Single.ofAnswer(store, graph, artifact)
  return output === undefined ? {} : { single: output }
}

/** The cited sources' ratings the answer was composed under, if it was written with them. */
function ratingsOf(store: Store.Reader, graph: Graph.Graph, artifact: ResearchRecord.Revision<"artifact">) {
  const output = Ratings.ofAnswer(store, graph, artifact)
  return output === undefined ? {} : { ratings: output }
}

/** The stored answer rendered: Markdown, a standalone HTML document, or an HTML fragment for a host page. */
export function render(store: Store.Reader, answer: Stored | string, format: "markdown" | "html" | "fragment") {
  const view = read(store, answer)
  if (format === "markdown") return AnswerRender.markdown(view)
  if (format === "html") return AnswerRender.html(view)
  return AnswerRender.fragment(view)
}

function json(store: Store.Reader, digest: string) {
  return JSON.parse(new TextDecoder().decode(store.readBlob(digest as Canonical.Digest))) as unknown
}
