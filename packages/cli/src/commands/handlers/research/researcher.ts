import { confirm, isCancel } from "@clack/prompts"
import { Answer } from "@opencode/research/answer"
import { Integrity } from "@opencode/research/integrity"
import { Review } from "@opencode/research/review"
import { Add, Receipt } from "@opencode/research-library"
import { type Graph, Ref, ResearchRecord } from "@opencode/research-record"
import type { Store } from "@opencode/research-store"
import path from "node:path"
import { OPENCODE_VERSION } from "../../../version"
import { resolve, short } from "./shared"

/**
 * How a ruling is confirmed. Only a person at a terminal can answer the prompt, so `tty` is recorded only when both
 * stdin and stdout are terminals and the prompt was answered yes; no flag or variable can claim it.
 */
export interface Terminal {
  readonly interactive: () => boolean
  readonly confirm: (message: string) => Promise<boolean>
}

export const terminal: Terminal = {
  interactive: () => Boolean(process.stdin.isTTY && process.stdout.isTTY),
  confirm: async (message) => {
    const answer = await confirm({ message, initialValue: false })
    return !isCancel(answer) && answer === true
  },
}

export type Ruling = "adopt" | "reject"

/**
 * Records the researcher's adoption ruling on a claim's newest revision, naming the evidence they were shown. A ruling
 * is written only when confirmed at a terminal: an unattested one counts for nothing toward a tier, and an agent can
 * run this command too, so outside a terminal it is refused rather than recorded.
 */
export async function rule(
  store: Store.Store,
  input: { readonly claim: string; readonly ruling: Ruling; readonly reason: string; readonly researcher: string },
  prompt: Terminal,
) {
  const graph = store.graph()
  const id = resolve(graph, input.claim, "claim")
  const claim = graph.heads(graph.lastSeq).find((entry) => entry.revision.objectId === id)?.revision
  if (claim?.kind !== "claim") throw new Error(`no claim has the id ${input.claim}`)
  const evidence = graph
    .heads(graph.lastSeq)
    .flatMap((entry) =>
      entry.revision.kind === "evidence" && Ref.equals(entry.revision.body.claim, ResearchRecord.refOf(claim))
        ? [entry.revision]
        : [],
    )
    .toSorted((a, b) => Ref.compare(ResearchRecord.refOf(a), ResearchRecord.refOf(b)))
  const surface = `opencode research ${input.ruling}`
  if (!prompt.interactive())
    throw new Error(
      `${surface} records a ruling only when you confirm it at a terminal; an unattested ruling would count for nothing`,
    )
  const shown = [
    // The revision is what the ruling binds to, so it is shown, as short as a commit's.
    `${input.ruling === "adopt" ? "Adopt" : "Reject"} claim ${short(claim.objectId)} (revision ${claim.revisionId.replace(/^sha256:/, "").slice(0, 8)}):`,
    `  "${claim.body.text}"`,
    evidence.length === 0 ? "with no evidence read." : `having read ${evidence.length} pieces of evidence:`,
    ...evidence.map((item) => `  - ${item.body.role}: ${summary(graph, item)}`),
    ...(input.reason === "" ? [] : [`Reason: ${input.reason}`]),
    "Record this ruling as yours?",
  ].join("\n")
  if (!(await prompt.confirm(shown))) return undefined
  const started = new Date().toISOString()
  const body = {
    type: "adoption" as const,
    reason: input.reason,
    attestation: { level: "tty" as const, surface },
    claim: ResearchRecord.refOf(claim),
    evidence: evidence.map(ResearchRecord.refOf),
    ruling: input.ruling,
  }
  // A decision's object id is derived from the claim, so a later ruling on the same claim revises the earlier one.
  const objectId = ResearchRecord.decisionObjectId(body, store.algorithm)
  const previous = store.latest(objectId)
  const decision = ResearchRecord.create(
    {
      projectId: store.projectId,
      kind: "decision",
      schema: "decision@1",
      objectId,
      parent: previous === undefined ? "none" : ResearchRecord.refOf(previous),
      author: { voice: "researcher", id: input.researcher },
      context: "none",
      body,
    },
    store.algorithm,
  )
  const written = Receipt.command(
    store,
    actor(input.researcher),
    started,
    { command: `research.${input.ruling}`, input: { claim: claim.objectId, reason: input.reason } },
    [decision],
  )
  return { claim: claim.objectId, decision: ResearchRecord.refOf(decision), receipt: written.receipt }
}

/** A verdict's findings, numbered from 1 as its refusal and `accept` name them, and which of them are still open. */
export function findings(store: Store.Reader, verdict: string) {
  const graph = store.graph()
  const artifact = graph.latest(verdict)?.revision
  const read = artifact?.kind === "artifact" ? Integrity.read(store, graph, artifact) : undefined
  if (read === undefined) throw new Error(`no integrity verdict has the id ${verdict}`)
  // Numbered across the whole verdict, as its refusal numbered them, so accepting one does not renumber the rest.
  const all = Integrity.numbered(read)
  return { ...read, all, open: all.filter((finding) => finding.accepted === undefined) }
}

/**
 * Records the researcher's acceptance of one integrity finding, so the answer may be composed with it standing. Like a
 * ruling it is written only when confirmed at a terminal, and it needs a reason. It holds only while the finding rests
 * on the same revisions: changed evidence or a revised claim reopens it.
 */
export async function accept(
  store: Store.Store,
  input: { readonly verdict: string; readonly finding: number; readonly reason: string; readonly researcher: string },
  prompt: Terminal,
) {
  const read = findings(store, input.verdict)
  const finding = read.open.find((item) => item.number === input.finding)
  if (finding === undefined)
    throw new Error(
      read.open.length === 0
        ? `verdict ${input.verdict} has no open finding`
        : `verdict ${input.verdict} has no open finding ${input.finding}; its open findings are ${read.open.map((item) => item.number).join(", ")}`,
    )
  if (input.reason.trim() === "")
    throw new Error("say why you accept it with --reason; an acceptance records its reason")
  const surface = "opencode research accept"
  if (!prompt.interactive())
    throw new Error(`${surface} records an acceptance only when you confirm it at a terminal; an agent cannot accept`)
  const shown = [
    `Accept this ${finding.check} finding in verdict ${input.verdict}:`,
    `  ${finding.sentence === undefined ? "" : `sentence ${finding.sentence}: `}${finding.detail}`,
    `  it rests on: ${finding.rests.length === 0 ? "the sentence alone" : finding.rests.map((ref) => short(ref.objectId)).join(", ")}`,
    `Reason: ${input.reason}`,
    "The answer may then be composed with it standing. Record this acceptance as yours?",
  ].join("\n")
  if (!(await prompt.confirm(shown))) return undefined
  const started = new Date().toISOString()
  const body = {
    type: "integrity-acceptance" as const,
    reason: input.reason,
    attestation: { level: "tty" as const, surface },
    protocol: read.protocol,
    check: finding.check,
    finding: finding.key,
    rests: finding.restsDigest,
    verdict: read.artifact,
  }
  const objectId = ResearchRecord.decisionObjectId(body, store.algorithm)
  const previous = store.latest(objectId)
  const decision = ResearchRecord.create(
    {
      projectId: store.projectId,
      kind: "decision",
      schema: "decision@1",
      objectId,
      parent: previous === undefined ? "none" : ResearchRecord.refOf(previous),
      author: { voice: "researcher", id: input.researcher },
      context: "none",
      body,
    },
    store.algorithm,
  )
  const written = Receipt.command(
    store,
    actor(input.researcher),
    started,
    { command: "research.accept", input: { verdict: input.verdict, finding: finding.key, reason: input.reason } },
    [decision],
  )
  return { decision: ResearchRecord.refOf(decision), receipt: written.receipt, finding }
}

/** A review's findings, numbered from 1 as `research_status` and `accept-review` name them, with which are open. */
export function reviewFindings(store: Store.Reader, review: string) {
  const graph = store.graph()
  const judgment = graph.latest(resolve(graph, review, "judgment"))?.revision
  if (judgment?.kind !== "judgment" || judgment.body.type !== "review")
    throw new Error(`no review has the id ${review}`)
  const answerId = judgment.body.answer.objectId
  const stored = Answer.list(graph).find((item) => item.artifact.objectId === answerId)
  if (stored === undefined) throw new Error(`review ${review} is on no stored answer`)
  const answer = Answer.forReview(store, stored)
  const listed = Review.of(graph, answer).find((item) => item.review.objectId === judgment.objectId)
  if (listed === undefined) throw new Error(`no review has the id ${review}`)
  return {
    listed,
    answer,
    open: listed.findings.filter((finding) => finding.accepted === undefined),
  }
}

/**
 * Records the researcher's acceptance of one review finding. Like an integrity acceptance it is written only when
 * confirmed at a terminal and needs a reason, and it holds only while the finding rests on the same revisions. Accepting
 * a finding changes nothing in the answer: the review is advisory, and the acceptance records that the researcher
 * agrees the change is needed.
 */
export async function acceptReview(
  store: Store.Store,
  input: { readonly review: string; readonly finding: number; readonly reason: string; readonly researcher: string },
  prompt: Terminal,
) {
  const read = reviewFindings(store, input.review)
  const finding = read.open.find((item) => item.number === input.finding)
  if (finding === undefined)
    throw new Error(
      read.open.length === 0
        ? `review ${input.review} has no open finding`
        : `review ${input.review} has no open finding ${input.finding}; its open findings are ${read.open.map((item) => item.number).join(", ")}`,
    )
  if (input.reason.trim() === "")
    throw new Error("say why you accept it with --reason; an acceptance records its reason")
  const surface = "opencode research accept-review"
  if (!prompt.interactive())
    throw new Error(`${surface} records an acceptance only when you confirm it at a terminal; an agent cannot accept`)
  const sentence = read.answer.sentences[finding.sentence - 1]?.text ?? ""
  const shown = [
    `Accept finding ${finding.number} of review ${short(read.listed.review.objectId)} (${read.listed.models.reviewer}):`,
    `  sentence ${finding.sentence}: "${sentence}"`,
    `  issue: ${finding.issue}`,
    `  change: ${finding.change}`,
    `Reason: ${input.reason}`,
    "The answer does not change; the record shows you agree the change is needed. Record this acceptance as yours?",
  ].join("\n")
  if (!(await prompt.confirm(shown))) return undefined
  const started = new Date().toISOString()
  const body = {
    type: "review-acceptance" as const,
    reason: input.reason,
    attestation: { level: "tty" as const, surface },
    review: ResearchRecord.refOf(read.listed.review),
    finding: finding.number,
    answer: ResearchRecord.refOf(read.answer.artifact),
    rests: finding.rests,
  }
  const objectId = ResearchRecord.decisionObjectId(body, store.algorithm)
  const previous = store.latest(objectId)
  const decision = ResearchRecord.create(
    {
      projectId: store.projectId,
      kind: "decision",
      schema: "decision@1",
      objectId,
      parent: previous === undefined ? "none" : ResearchRecord.refOf(previous),
      author: { voice: "researcher", id: input.researcher },
      context: "none",
      body,
    },
    store.algorithm,
  )
  const written = Receipt.command(
    store,
    actor(input.researcher),
    started,
    {
      command: "research.accept-review",
      input: { review: read.listed.review.objectId, finding: finding.number, reason: input.reason },
    },
    [decision],
  )
  return { decision: ResearchRecord.refOf(decision), receipt: written.receipt, finding }
}

/**
 * Adds a file or a URL to the library as the researcher. A title they give is their own citation field: attested
 * when they confirm it at a terminal, and otherwise recorded unattested, which the citation ignores until a later
 * attested title. Declining the prompt writes nothing.
 */
export async function add(
  store: Store.Store,
  input: { readonly target: string; readonly title?: string; readonly researcher: string; readonly cwd: string },
  prompt: Terminal,
) {
  const url = /^https?:\/\//i.test(input.target) ? input.target : undefined
  const file = url === undefined ? path.resolve(input.cwd, input.target) : undefined
  const interactive = input.title !== undefined && prompt.interactive()
  if (
    interactive &&
    !(await prompt.confirm(`Add ${url ?? file} and record "${input.title}" as its title, as your own citation field?`))
  )
    return undefined
  return Add.add(
    store,
    { ...(url === undefined ? { file } : { url }), ...(input.title === undefined ? {} : { title: input.title }) },
    {
      ...actor(input.researcher),
      // The researcher asked for this URL themselves, so every request it makes, redirects included, is theirs.
      allow: () => true,
      attestation: { level: interactive ? "tty" : "unattested", surface: "opencode research add" },
    },
  )
}

/**
 * What `research add` prints. Bytes the library already held say so first, in words a script can look for
 * (`already in the library`): several URLs that answer with the same bytes (one error page for all) resolve to one
 * source, and a build that took them for added works would miss them silently (#154).
 */
export function report(added: Add.Added) {
  if (added.status === "existing")
    return [`already in the library: source ${short(added.source.objectId)}`, ...added.notes]
  return [
    `${added.status}: source ${short(added.source.objectId)}`,
    added.representation === undefined ? "no text extracted" : "text extracted",
    ...added.notes,
  ]
}

/** The researcher at a terminal, outside any run. */
export function actor(researcher: string): Receipt.Actor {
  return {
    program: `opencode@${OPENCODE_VERSION}`,
    context: {
      run: "none",
      session: "none",
      message: "none",
      call: "none",
      initiator: { voice: "researcher", id: researcher },
    },
  }
}

/** The researcher's name as the record shows it: the account running the command. */
export function researcher() {
  return process.env.USER ?? process.env.USERNAME ?? "researcher"
}

/** What an evidence link rests on, as one line: its first quote, or the computation it cites. */
function summary(graph: Graph.Graph, evidence: ResearchRecord.Revision<"evidence">) {
  const basis = evidence.body.basis
  if (basis.kind === "computation") return `a computation (${short(basis.output.objectId)})`
  return basis.cited.map((cited) => `"${graph.get(cited.fragment, "fragment").body.selector.quote}"`).join(" ")
}
