export * as Review from "./review.js"

import { Canonical, type Graph, Ref, ResearchRecord } from "@opencode/research-record"
import { Receipt } from "@opencode/research-library"
import type { Store } from "@opencode/research-store"

/**
 * The independent review of a composed answer. The critic is adversarial, but it judges the evidence before an
 * answer exists, on the readers' tier. The reviewer reads the finished answer, its claims and its quotes, and nothing a
 * writer or reader noted, on a model of another family where one is connected (core's small tier). Two findings argue
 * for it: model errors are correlated, more so within a provider and architecture (Kim et al., "Correlated Errors in
 * Large Language Models", arXiv:2506.07962, 2025), and a model favours its own outputs when judging (Panickssery et
 * al., NeurIPS 2024, arXiv:2404.13076). A different family reduces shared blind spots without removing them, so each
 * finding must rest on a record address, never on the reviewer's say-so.
 *
 * Advisory by design: no tier, integrity check or refusal reads a review, so a model never gates the record. A missing
 * review (an outage, an absent key, a spent share) leaves the answer standing. Only the researcher accepts a finding,
 * with an attested `review-acceptance`.
 */

/** The reviewer's agent id. */
export const ID = "reviewer"

/** The share of each of a run's limits kept for its review, unless its protocol says otherwise. */
export const SHARE = 0.1

export const FOCUS = ResearchRecord.REVIEW_FOCUS
export type Focus = (typeof FOCUS)[number]

/** A model the program could not tell from the record: no model call of that session was kept. */
export const UNKNOWN = "unknown"

/** A stored answer as a review reads it: the artifact, the receipt that wrote it, its run and its sentences. */
export interface Answer {
  readonly artifact: ResearchRecord.Revision<"artifact">
  readonly receipt: ResearchRecord.Revision<"receipt">
  readonly run: string
  readonly sentences: readonly { readonly text: string; readonly claim: Ref.Exact | "none" }[]
}

type Body = Extract<ResearchRecord.Body<"judgment">, { type: "review" }>
type Acceptance = Extract<ResearchRecord.Body<"decision">, { type: "review-acceptance" }>

/** Region and vendor prefixes some providers put before a model id, such as Bedrock's `us.anthropic.claude-...`. */
const PREFIXES = new Set([
  "us",
  "eu",
  "apac",
  "global",
  "anthropic",
  "amazon",
  "meta",
  "mistral",
  "cohere",
  "deepseek",
  "ai21",
])

/** Model families by the leading word of their ids. OpenAI's `gpt` and `o<digit>` models are one family. */
const FAMILIES: Record<string, string> = {
  claude: "claude",
  gpt: "openai",
  o: "openai",
  gemini: "gemini",
  gemma: "gemini",
  llama: "llama",
  mistral: "mistral",
  mixtral: "mistral",
  codestral: "mistral",
  qwen: "qwen",
  qwq: "qwen",
  deepseek: "deepseek",
  mimo: "mimo",
  hy: "hy",
  hunyuan: "hy",
  glm: "glm",
  kimi: "kimi",
  grok: "grok",
  minimax: "minimax",
  command: "command",
  nova: "nova",
  phi: "phi",
}

/**
 * A model's family, from its id: the leading word of the model id without its provider, such as `claude` for
 * `anthropic/claude-haiku-5-5`, `mimo` for `opencode-go/mimo-v2.6-flash` and `deepseek` for `deepseek-v4.1-flash`. A
 * provider that resells other makers' models (OpenCode Go, a gateway, Bedrock) is not a family, so the provider, a
 * gateway's vendor path (`openrouter/anthropic/claude-...`) and region or vendor prefixes (`us.anthropic.claude-...`)
 * are dropped. A leading word this table does not know is `unknown`, so two unknown models are never called one family
 * or two.
 */
export function family(model: string) {
  if (model === UNKNOWN) return UNKNOWN
  let id = model.toLowerCase().split("/").at(-1) ?? ""
  for (let dot = id.indexOf("."); dot > 0 && PREFIXES.has(id.slice(0, dot)); dot = id.indexOf("."))
    id = id.slice(dot + 1)
  const word = /^o(?=\d)/.test(id) ? "o" : (/^[a-z]+/.exec(id)?.[0] ?? "")
  return FAMILIES[word] ?? UNKNOWN
}

/** True when the record shows both models and they share a family; false when it shows they differ. */
export function sameFamily(models: Body["models"]): boolean | undefined {
  const reviewer = family(models.reviewer)
  const writer = family(models.writer)
  if (reviewer === UNKNOWN || writer === UNKNOWN) return undefined
  return reviewer === writer
}

/**
 * The model a session's newest kept model call went to, as `providerID/modelID`, or `unknown`. With `agent`, only calls
 * that agent made count, so a title or compaction call kept under the session does not name the model; with `through`,
 * only calls at or before that sequence number, so a call made after the answer was written does not either.
 */
export function modelOf(
  graph: Graph.Graph,
  session: string,
  options: { readonly agent?: string; readonly through?: number } = {},
) {
  const calls = graph.inSession(session).flatMap((entry) => {
    const revision = entry.revision
    if (revision.kind !== "receipt" || revision.body.step.kind !== "model") return []
    if (options.through !== undefined && entry.seq > options.through) return []
    if (options.agent !== undefined && (revision.context === "none" || revision.context.initiator.id !== options.agent))
      return []
    return [`${revision.body.step.provider}/${revision.body.step.model}`]
  })
  return calls.at(-1) ?? UNKNOWN
}

/** The model calls a run's reviewers made, as the record kept them: what the review share is checked against. */
export function calls(graph: Graph.Graph, run: string) {
  return graph
    .inRun(run)
    .filter(
      (entry) =>
        entry.revision.kind === "receipt" &&
        entry.revision.body.step.kind === "model" &&
        entry.revision.context !== "none" &&
        entry.revision.context.initiator.id === ID,
    ).length
}

/**
 * The review share of a run's limits, from its protocol's budgets. A protocol written before reviews names no share and
 * takes `SHARE`, so a reviewer sent on an older run is still capped; one that sets 0 or less turns the cap off.
 */
export function share(budgets: Readonly<Record<string, unknown>>) {
  const fraction = budgets.review === undefined ? SHARE : budgets.review
  if (typeof fraction !== "number" || fraction <= 0) return undefined
  const of = (key: string) => {
    const limit = budgets[key]
    return typeof limit === "number" ? Math.max(1, Math.floor(limit * Math.min(fraction, 0.5))) : undefined
  }
  return { fraction, calls: of("modelCalls"), tokens: of("inputTokens") }
}

/**
 * What a finding rests on, as a digest of the sorted heads of its objects: the claim its sentence cites, if any, and its
 * basis. An acceptance binds it, so a claim or basis revised since reopens the finding.
 */
export function restsOf(graph: Graph.Graph, answer: Answer, finding: Body["findings"][number]) {
  const claim = answer.sentences[finding.sentence - 1]?.claim
  const heads = [...(claim === undefined || claim === "none" ? [] : [claim]), finding.basis].map((ref) => {
    const head = graph.latest(ref.objectId)?.revision
    return head === undefined ? ref : ResearchRecord.refOf(head)
  })
  const unique = [...new Map(heads.map((ref) => [Ref.key(ref), ref])).values()].toSorted(Ref.compare)
  return Canonical.digest(unique, Canonical.algorithmOf(answer.artifact.revisionId))
}

const stored = (tool: string, input: unknown, output: unknown): Receipt.Tool => ({
  tool,
  version: "1",
  replay: "stored",
  input,
  output,
  schema: { input: `${tool}-input@1`, output: `${tool}-output@1` },
})

export interface Finding {
  readonly sentence: number
  readonly issue: string
  /** The id of the claim, evidence or fragment the finding rests on. */
  readonly basis: string
  readonly change: string
}

/**
 * Records the reviewer's review of a stored answer: a `review` judgment with what held up and its findings. Refused
 * unless the reviewer calls it, for an answer of its own run, with at least one finding, each on a sentence the answer
 * has and resting on a claim, evidence or fragment the record holds. The models are the program's: the reviewer's
 * session's and the writer's, as their kept model calls show them.
 */
export function record(
  store: Store.Store,
  call: Receipt.Actor,
  answer: Answer,
  input: { readonly focus: Focus; readonly held: string; readonly findings: readonly Finding[] },
) {
  const started = Receipt.now(call)
  if (call.context.initiator.id !== ID)
    throw new Error("only the reviewer records a review; send the reviewer with the answer once it is composed")
  if (call.context.run === "none" || call.context.run !== answer.run)
    throw new Error("the reviewer reviews an answer of its own run")
  const held = input.held.trim()
  if (held === "") throw new Error("say what held up in the answer, in one or two sentences")
  if (input.findings.length === 0)
    throw new Error(
      "a review has at least one finding; if nothing needs changing, say so in your report and record no review",
    )
  const graph = store.graph()
  const findings = input.findings.map((finding, index) => {
    const where = `finding ${index + 1}`
    if (!Number.isSafeInteger(finding.sentence) || finding.sentence < 1 || finding.sentence > answer.sentences.length)
      throw new Error(
        `${where}: the answer has no sentence ${finding.sentence}; its sentences are numbered 1 to ${answer.sentences.length}`,
      )
    const basis = graph.latest(finding.basis.trim())?.revision
    if (basis === undefined || !["claim", "evidence", "fragment"].includes(basis.kind))
      throw new Error(
        `${where}: its basis ${finding.basis} is not a claim, evidence or quote the record holds; name one by its id`,
      )
    const issue = finding.issue.trim()
    const change = finding.change.trim()
    if (issue === "" || change === "") throw new Error(`${where}: say what is wrong and what change you recommend`)
    return { sentence: finding.sentence, issue, basis: ResearchRecord.refOf(basis), change }
  })
  const context = answer.receipt.context
  const through = graph
    .inSession(context === "none" ? "" : context.session)
    .find((entry) => entry.revision.objectId === answer.receipt.objectId)?.seq
  const writer =
    context === "none" ? UNKNOWN : modelOf(graph, context.session, { agent: context.initiator.id, through })
  const body: Body = {
    type: "review",
    reason: held,
    answer: ResearchRecord.refOf(answer.artifact),
    focus: input.focus,
    models: { reviewer: modelOf(graph, call.context.session, { agent: ID }), writer },
    findings: findings as unknown as Body["findings"],
  }
  const judgment = ResearchRecord.create(
    {
      projectId: store.projectId,
      kind: "judgment",
      schema: "judgment@1",
      objectId: Receipt.objectId("judgment"),
      parent: "none",
      author: call.context.initiator,
      context: call.context,
      body,
    },
    store.algorithm,
  ) as ResearchRecord.Revision<"judgment">
  const result = { review: judgment.objectId, findings: findings.length, models: body.models }
  const written = Receipt.commit(store, call, started, stored("research.review", input, result), [judgment])
  const same = sameFamily(body.models)
  return { ...result, ...(same === undefined ? {} : { sameFamily: same }), receipt: written.receipt.objectId }
}

/** A finding as the answer view, `research_status` and `research accept-review` show it. */
export interface Shown {
  readonly number: number
  readonly sentence: number
  readonly issue: string
  readonly change: string
  readonly basis: Ref.Exact
  readonly rests: Canonical.Digest
  /** The researcher's reason, while their acceptance stands. */
  readonly accepted?: string
}

export interface Listed {
  readonly review: ResearchRecord.Revision<"judgment">
  readonly focus: Focus
  readonly held: string
  readonly models: Body["models"]
  readonly sameFamily?: boolean
  readonly findings: readonly Shown[]
}

/**
 * The reviews of an answer, oldest first, each finding with the researcher's acceptance while it stands: an attested
 * `review-acceptance` whose `rests` still matches what the finding rests on.
 */
export function of(graph: Graph.Graph, answer: Answer): readonly Listed[] {
  const answerRef = ResearchRecord.refOf(answer.artifact)
  return graph.ofKind("judgment").flatMap((entry) => {
    const review = entry.revision as ResearchRecord.Revision<"judgment">
    if (review.body.type !== "review" || !Ref.equals(review.body.answer, answerRef)) return []
    if (graph.latest(review.objectId)?.revision.revisionId !== review.revisionId) return []
    const body = review.body
    const findings = body.findings.map((finding, index): Shown => {
      const rests = restsOf(graph, answer, finding)
      const accepted = acceptance(graph, review, index + 1)
      return {
        number: index + 1,
        sentence: finding.sentence,
        issue: finding.issue,
        change: finding.change,
        basis: finding.basis,
        rests,
        ...(accepted !== undefined && accepted.rests === rests ? { accepted: accepted.reason } : {}),
      }
    })
    const same = sameFamily(body.models)
    return [
      {
        review,
        focus: body.focus,
        held: body.reason,
        models: body.models,
        ...(same === undefined ? {} : { sameFamily: same }),
        findings,
      },
    ]
  })
}

/** The standing attested acceptance of a review's finding: the newest attested revision of its decision object. */
function acceptance(graph: Graph.Graph, review: ResearchRecord.Revision<"judgment">, finding: number) {
  const subject: Acceptance = {
    type: "review-acceptance",
    reason: "",
    attestation: { level: "unattested", surface: "" },
    review: ResearchRecord.refOf(review),
    finding,
    answer: (review.body as Body).answer,
    rests: Canonical.digest([], Canonical.algorithmOf(review.revisionId)),
  }
  const objectId = ResearchRecord.decisionObjectId(subject, Canonical.algorithmOf(review.revisionId))
  return graph
    .ofKind("decision")
    .map((entry) => entry.revision as ResearchRecord.Revision<"decision">)
    .filter(
      (revision): revision is ResearchRecord.Revision<"decision"> & { body: Acceptance } =>
        revision.objectId === objectId &&
        revision.body.type === "review-acceptance" &&
        revision.body.attestation.level !== "unattested",
    )
    .at(-1)?.body
}

/** The findings of an answer's reviews no researcher has accepted, numbered as `research accept-review` names them. */
export function open(graph: Graph.Graph, answer: Answer) {
  return of(graph, answer).flatMap((listed) =>
    listed.findings.filter((finding) => finding.accepted === undefined).map((finding) => ({ ...finding, listed })),
  )
}
