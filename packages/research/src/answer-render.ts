export * as AnswerRender from "./answer-render.js"

/**
 * The answer as plain data, and its Markdown and HTML renderings. This file reads no record and imports nothing at run
 * time, so a web view (the desktop app's answer view, #89) can render a view it was sent with the same code the CLI
 * and the research plugin use. `Answer.read` builds a view from the record.
 *
 * The page reads like a short paper with footnotes. Each sentence ends with the number of the note that backs it and
 * how it is backed; the notes give the claim, the quoted passages and their sources. What is fine stays quiet; what
 * needs the reader's attention (an unsupported sentence, a number the sources do not state) stands out.
 */

import type { Table } from "@opencode/research-library"

export type Tier = "unsupported" | "quoted" | "computed" | "adopted"

export interface View {
  /** The answer artifact's id. */
  readonly answer: string
  readonly run: string
  readonly question?: string
  /** The record position the tiers were derived at: the record's head when the view was built. */
  readonly asOfSeq: number
  readonly sentences: readonly Sentence[]
  /** Each claim the answer cites, once, numbered 1, 2, ... in the order the answer first cites it: its notes. */
  readonly claims: readonly Claim[]
  readonly references: readonly Reference[]
  /** Each recorded gap, newest per sub-question, with the sub-question's text. */
  readonly gaps: readonly {
    readonly subquestion: string
    readonly missing: string
    readonly close: string
    /** The note of a claim in the answer that states it after all. */
    readonly stated?: number
  }[]
  /** Facts a quote answers that the answer leaves out, though it was sent back for them, each with its limit. */
  readonly withheld?: readonly { readonly text: string; readonly limit: string }[]
  readonly open: readonly Owed[]
  readonly unfinished: readonly Owed[]
  /**
   * What an unattended run asked for and was denied, because nobody was present to approve it; absent from a view built
   * before denials were kept.
   */
  readonly denied?: readonly { readonly detail: string }[]
  /** Claims with quotes the run wrote and the answer does not use, with the writer's reason if it gave one. */
  readonly leftOut?: readonly { readonly text: string; readonly reason?: string }[]
  /** The integrity check the answer passed before it was written (#63); absent for an answer written before it. */
  readonly integrity?: Integrity
  /** Independent reviews of the answer, oldest first; absent when none was recorded. Advisory only. */
  readonly reviews?: readonly Review[]
}

/** An independent reader's review of the answer, on a model the record names. */
export interface Review {
  readonly focus: "general" | "method" | "statistics" | "citations"
  /** What held up, in the reviewer's words. */
  readonly held: string
  /** The models reviewer and writer ran on, as `providerID/modelID`, or `unknown`. */
  readonly models: { readonly reviewer: string; readonly writer: string }
  /** Whether the two share a model family; absent when the record does not show both. */
  readonly sameFamily?: boolean
  readonly findings: readonly {
    readonly number: number
    readonly sentence: number
    readonly issue: string
    readonly change: string
    /** The researcher's reason, while their acceptance stands. */
    readonly accepted?: string
  }[]
}

/** The deterministic integrity checks, as the answer's verdict recorded them, with any finding the researcher accepted. */
export interface Integrity {
  /** The verdict artifact's id. */
  readonly verdict: string
  readonly checks: readonly {
    readonly check: string
    readonly status: "pass" | "accepted" | "fail"
    readonly findings: readonly {
      readonly sentence?: number
      readonly detail: string
      /** The researcher's reason, when they accepted the finding. */
      readonly accepted?: string
    }[]
  }[]
  /** What the answer discloses rather than refuses: thin evidence a gap names, or a spent budget; a corrected source. */
  readonly disclosed: readonly { readonly detail: string }[]
  /** The critic's judgments that a sub-question's evidence is enough. */
  readonly judged?: readonly { readonly detail: string }[]
  /** How many cited sources were never looked up for retractions when the answer was checked (#59). */
  readonly unchecked?: number
}

/**
 * A notice on a source a claim cites (#59): a retraction, an expression of concern, a notice that needs review, or a
 * correction. It is shown beside the claim and never changes its tier.
 */
export interface Notice {
  /** The reference number of the source. */
  readonly source: number
  /** `retracted`, `retracted-unconfirmed`, `concern`, `needs-review` or `corrected`. */
  readonly status: string
  readonly detail: string
  /** True when the record learned of it after the answer's integrity check, which did not see it. */
  readonly since?: boolean
}

export interface Sentence {
  readonly text: string
  /** The number of the claim (note) it rests on, or none: the sentence is unsupported. */
  readonly claim?: number
  readonly tier: Tier
  /** The reference numbers of the sources its claim quotes. */
  readonly sources: readonly number[]
  /** Numbers the sentence states that neither its claim nor the claim's quotes or computations state. */
  readonly unbacked: readonly string[]
  /** True when its claim rests only on grade C or D sources. */
  readonly weak?: boolean
  /** The sentence says the library does not support something, and these sources' quotes on its claim disagree. */
  readonly contrary?: readonly string[]
  /** The sentence is the program's statement of a gap, and how far the library was searched for it. */
  readonly gap?: "checked" | "unchecked" | "stale"
  /** The sentence says the library lacks something, and no search of every source stands behind it. */
  readonly unproven?: boolean
  /** What the program says after the sentence: its fact rests on evidence the critic judged thin. */
  readonly limit?: string
  /** The sentence withholds or calls missing a fact that a quote in the library answers. */
  readonly withheld?: boolean
}

export interface Claim {
  readonly number: number
  readonly id: string
  readonly text: string
  readonly tier: Tier
  readonly flags: readonly string[]
  /** True when the claim has a newer revision than the one the answer cites; the view shows the cited one. */
  readonly superseded: boolean
  readonly critic: "disputed" | "stands" | "none"
  readonly quotes: readonly Quote[]
  readonly computations: readonly Computation[]
  /** The sentences that cite it, numbered from 1. */
  readonly citedBy: readonly number[]
  /** Notices on the sources it cites. Absent when there are none. */
  readonly notices?: readonly Notice[]
  /** True when every source it quotes is grade C or D (#59): it may not be presented as an established finding. */
  readonly weak?: boolean
}

export interface Quote {
  readonly source: number
  readonly page?: number
  readonly quote: string
  /** For a quote of table rows: the table's title, headings and whole rows, copied by the program, never by a model. */
  readonly table?: Table.Labels
  readonly role: string
  /** A detractor the critic attached: its note says what it disputes. */
  readonly detractor: boolean
  /** The claim's own words this quote disputes, as the critic named them. */
  readonly disputes?: string
  readonly note: string
  /** False when the quote no longer matches its stored text. */
  readonly verified: boolean
}

/** The labels as an agent or a reader is shown them. */
export function tableLines(labels: Table.Labels): string[] {
  return [
    `Table title: ${labels.title?.text ?? "not found in the source"}`,
    `Column headings: ${labels.headings.length === 0 ? "not found in the source" : labels.headings.map((line) => line.text).join(" / ")}`,
    `Whole row: ${labels.rows.map((line) => line.text).join(" / ")}`,
  ]
}

export interface Computation {
  readonly id: string
  /** The stored script, as text; missing when its file cannot be read. */
  readonly script?: string
  /** The stored result, as text; missing when there is none or its file cannot be read. */
  readonly result?: string
  readonly role: string
  /** False when the computation does not run again to its recorded result. */
  readonly replayed: boolean
}

export interface Reference {
  readonly number: number
  readonly citation: string
  /** The source's standing, when a notice is recorded on it: `retracted`, `concern` and the like. */
  readonly standing?: string
  /** The source's authority grade under the rubric the answer was composed under (#59): A to D, or unknown. */
  readonly grade?: string
  /** How a claim may lean on it: evidence, context, or object-of-study. */
  readonly use?: string
  /** The rating in a line, with its reasons. */
  readonly rating?: string
}

/** Something the run still owes: a claim no critic has checked, a claim with no evidence, or an unanswered question. */
export interface Owed {
  readonly kind: "critic" | "evidence" | "subquestion"
  /** The claim's words, or the sub-question's. */
  readonly text: string
  /** The claim's note number, when the answer cites it. */
  readonly claim?: number
  /** The run's own wording of the item and how to close it, for agents. */
  readonly detail: string
  readonly close: string
}

// ---------------------------------------------------------------------------------------------------------------
// Words. Both renderings say the same things in the same words.

const TIER_LABEL: Record<Tier, string> = {
  quoted: "quoted",
  computed: "computed",
  adopted: "adopted",
  unsupported: "unsupported",
}

const TIER_MEANING: Record<Tier, string> = {
  quoted: "a source says it, and the note quotes the passage word for word",
  computed: "a calculation on quoted figures gives it, and rerunning the calculation gives the same result",
  adopted: "you reviewed the claim and accepted it",
  unsupported: "nothing in the research record holds up as support for it",
}

const TIERS: readonly Tier[] = ["quoted", "computed", "adopted", "unsupported"]

const ROLE: Record<string, string> = {
  supports: "Supports the claim",
  challenges: "Contradicts the claim",
  qualifies: "Narrows the claim",
  contextualizes: "Gives context",
}

const FLAG: Record<string, string> = {
  "abstract-only": "the reader read only the abstract",
  secondary: "secondary source",
  ocr: "the text comes from OCR",
  "agent-metadata": "the agent filled in the citation details and nobody checked them",
  "doi-unverified": "the library could not confirm the source's DOI against its copy, so the DOI may name another work",
  contested: "contested",
  stale: "the source changed after the reader quoted it",
  rejected: "you rejected this claim",
}

const role = (name: string) => ROLE[name] ?? capitalize(name)

function capitalize(text: string) {
  return text.length === 0 ? text : text[0].toUpperCase() + text.slice(1)
}

/** A sentence from a fragment of one: capitalized, with a full stop unless it already ends in punctuation. */
function sentenceOf(text: string) {
  const trimmed = text.trim()
  return capitalize(/[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`)
}

function times(n: number) {
  return n === 1 ? "once" : n === 2 ? "twice" : `${n} times`
}

function count(n: number, one: string, many = `${one}s`) {
  return `${n} ${n === 1 ? one : many}`
}

function and(items: readonly string[]) {
  return list(items, "and")
}

/** A list joined with a conjunction before its last item: "1, 2 and 3". */
function list(items: readonly string[], conjunction: "and" | "or") {
  if (items.length <= 1) return items.join("")
  return `${items.slice(0, -1).join(", ")} ${conjunction} ${items.at(-1)}`
}

/** `text` without the full stops it ends with. A loop, not `/\.+$/`, which is quadratic on a long run of dots. */
function trimStops(text: string) {
  let end = text.length
  while (end > 0 && text[end - 1] === ".") end--
  return text.slice(0, end)
}

/** "3 quoted and 1 unsupported", in tier order. */
function tierCounts(view: View) {
  return and(
    TIERS.flatMap((tier) => {
      const n = view.sentences.filter((sentence) => sentence.gap === undefined && sentence.tier === tier).length
      return n === 0 ? [] : [`${n} ${TIER_LABEL[tier]}`]
    }).concat(
      view.sentences.some((sentence) => sentence.gap !== undefined)
        ? [`${view.sentences.filter((sentence) => sentence.gap !== undefined).length} on what was not found`]
        : [],
    ),
  )
}

function usedTiers(view: View) {
  return TIERS.filter((tier) => view.sentences.some((sentence) => sentence.gap === undefined && sentence.tier === tier))
}

function unbackedText(numbers: readonly string[]) {
  return `the sources do not state ${list(numbers, "or")}`
}

function contraryText(sources: readonly string[]) {
  return `the library holds evidence on both sides; ${and(sources)} ${sources.length === 1 ? "disagrees" : "disagree"} with the claim`
}

/** How a gap's sentence is marked: what the program did to find the missing fact. */
const GAP_LABEL = {
  checked: "gap, every source searched",
  unchecked: "gap, not checked",
  stale: "gap, sources added since",
} as const
const gapOf = (gap: string) => GAP_LABEL[gap in GAP_LABEL ? (gap as keyof typeof GAP_LABEL) : "unchecked"]

const UNPROVEN = "says something is missing, which no search of every source shows"
const WITHHOLDS = "withholds a fact that a quote in the library states"
const WITHHELD_HEADING = "Quoted but not stated"
const withheldLine = (item: { readonly text: string; readonly limit: string }) =>
  `${sentenceOf(item.text)} ${item.limit}`
const statedText = (gap: { readonly stated?: number }) =>
  gap.stated === undefined ? "" : ` Claim ${gap.stated} in the answer states it.`
/** A sentence as the reader sees it: its words, and the limit the program adds. */
const worded = (sentence: Sentence) =>
  sentence.limit === undefined ? sentence.text : `${sentence.text} ${sentence.limit}`

function captionOf(quote: Quote, references: ReadonlyMap<number, string>) {
  const source = trimStops(references.get(quote.source) ?? `Source ${quote.source}`)
  return `${source}${quote.page === undefined ? "" : `, p. ${quote.page}`}`
}

/** A computation as a reader reads it: the formula, its inputs and its result, when the stored files have that shape. */
function formulaOf(computation: Computation): {
  /** Why the calculation or its result cannot be shown. */
  readonly missing?: string
  readonly formula?: string
  readonly inputs?: string
  readonly result?: string
} {
  if (computation.script === undefined) return { missing: "the record cannot read the stored calculation" }
  const parsed = parse(computation.script) as { expression?: unknown; inputs?: unknown } | undefined
  const value = (parse(computation.result ?? "") as { value?: unknown } | undefined)?.value
  if (typeof parsed?.expression !== "string")
    return {
      formula: computation.script,
      ...(computation.result === undefined
        ? { missing: "the record cannot read its stored result" }
        : { result: computation.result }),
    }
  const inputs =
    typeof parsed.inputs === "object" && parsed.inputs !== null
      ? Object.entries(parsed.inputs).map(([name, input]) => `${name} = ${JSON.stringify(input)}`)
      : []
  return {
    formula: parsed.expression,
    ...(inputs.length === 0 ? {} : { inputs: inputs.join(", ") }),
    ...(value === undefined
      ? { missing: "the record cannot read its stored result" }
      : { result: typeof value === "number" ? round(value) : JSON.stringify(value) }),
  }
}

/** A result as a reader reads it: at most two decimals, or three significant digits below 1. Never rounds digits away. */
function round(value: number) {
  if (Number.isInteger(value) || !Number.isFinite(value)) return String(value)
  return String(Math.abs(value) < 1 ? Number(value.toPrecision(3)) : Number(value.toFixed(2)))
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/**
 * The actions a reader can take on what the run still owes. Each is a chip naming the action; a host that can run it
 * (the desktop answer view) wires the chip by its `data-action`, and the static page shows the same chip as a label.
 */
export const ACTION = {
  critic: "Run Critic Now",
  evidence: "Find Evidence Now",
  subquestion: "Search Again Now",
  gap: "Find More Sources",
} as const
export type Action = keyof typeof ACTION

/** What the run still owes, as a sentence a reader of the answer understands, and the action that would close it. */
function owedText(item: Owed): { text: string; action: Action } {
  const named = item.claim === undefined ? `“${item.text}”` : `Note ${item.claim}`
  if (item.kind === "critic")
    return { text: `${named}: no critic has searched yet for sources that dispute it.`, action: "critic" }
  if (item.kind === "evidence") return { text: `${named} has no evidence.`, action: "evidence" }
  return {
    text: `No claim answers the question “${item.text}”, and no gap records the search.`,
    action: "subquestion",
  }
}

/**
 * The prompt an action chip starts a new session with: the host puts it in a new chat's message box for the reader to
 * send or edit. It names the original question so the new session has the context, and never a record id.
 */
export function actionPrompt(
  view: Pick<View, "question">,
  action: Action,
  item: { readonly text: string; readonly missing?: string; readonly close?: string },
) {
  const from = view.question === undefined ? "" : ` It comes from the research on ${closing(view.question)}`
  const quoted = closing(item.text)
  if (action === "gap")
    return [
      `Find more sources on this question: ${quoted}${from}`,
      item.missing === undefined ? "" : capitalize(sentenceOf(item.missing.trim())),
      item.close === undefined ? "" : capitalize(sentenceOf(item.close.trim())),
    ]
      .filter((line) => line !== "")
      .join(" ")
  if (action === "critic") return `Run the critic on this claim: ${quoted}${from} Search for sources that dispute it.`
  if (action === "evidence")
    return `Find evidence for this claim: ${quoted}${from} Cite a passage that supports it, or drop the claim.`
  return `Search again for an answer to this question: ${quoted}${from} If nothing answers it, record a gap that names the searches.`
}

/** Text in quotes that ends a sentence: “… rise.” as it is, and “… rise”. when the text has no closing mark. */
function closing(text: string) {
  const trimmed = text.trim()
  return /[.?!]$/.test(trimmed) ? `“${trimmed}”` : `“${trimmed}”.`
}

/** An action chip: a button with a play sign, carrying what a host needs to run it. Inputs are escaped. */
function actionChip(action: Action, data: Readonly<Record<string, string | number | undefined>>, title?: string) {
  const attributes = [
    `type="button"`,
    `class="chip chip-action"`,
    `data-action="${action}"`,
    ...Object.entries(data).flatMap(([key, value]) =>
      value === undefined ? [] : [`data-${key}="${escape(String(value))}"`],
    ),
    ...(title === undefined ? [] : [`title="${escape(title)}"`]),
  ].join(" ")
  return `<button ${attributes}><span class="chip-slot">▶</span><span class="chip-label">${ACTION[action]}</span></button>`
}

/** What a quote's caption says after the source: nothing for an ordinary supporting quote, else its role. */
function quoteRole(quote: Quote) {
  const note = quote.note.trim() === "" ? "." : `: ${sentenceOf(quote.note)}`
  const part =
    quote.disputes === undefined || quote.disputes.trim() === "" ? "" : ` (the part “${quote.disputes.trim()}”)`
  if (quote.detractor) return `The critic found this. ${role(quote.role)}${part}${note}`
  return quote.role === "supports" ? "" : `${role(quote.role)}.`
}

/** The status line under a claim: its tier, caveats, and the critic's finding when it disputes the claim. */
function statusOf(claim: Claim) {
  const caveats = claim.flags.map((flag) => FLAG[flag] ?? flag)
  return {
    tier: capitalize(TIER_LABEL[tierOf(claim.tier)]),
    caveats: caveats.join("; "),
    disputed: claim.critic === "disputed" ? "The critic found a source that disputes it; see below." : "",
  }
}

const STANDING: Record<string, string> = {
  retracted: "Retracted",
  "retracted-unconfirmed": "OpenAlex alone lists it as retracted",
  concern: "Expression of concern",
  "needs-review": "Notice needs review",
  corrected: "Corrected",
}

export const standingLabel = (status: string) => STANDING[status] ?? capitalize(status)

const WEAK_MARK = "grey sources only"
const WEAK_TEXT = "Every source it quotes is grade C or D, so it is not an established finding."

/** A source's grade as the Sources list shows it, with how a claim may use it when that is limited. */
export function gradeLabel(reference: Pick<Reference, "grade" | "use">) {
  if (reference.grade === undefined) return ""
  const grade = reference.grade === "unknown" ? "Grade unknown" : `Grade ${reference.grade}`
  if (reference.use === "object-of-study") return `${grade}, object of study only`
  if (reference.use === "context") return `${grade}, context only`
  return grade
}

/** A notice on a cited source, naming the source by its citation. */
function noticeText(notice: Notice, references: ReadonlyMap<number, string>) {
  const source = trimStops(references.get(notice.source) ?? `Source ${notice.source}`)
  return `${standingLabel(notice.status)}. ${source} is ${notice.detail.trim().replace(/\.$/, "")}.${notice.since ? " The record learned this after the integrity check ran." : ""}`
}

const CHECK: Record<string, string> = {
  "invented-number": "Every number appears in a quoted passage or a calculation result",
  method: "The answer describes the method as the record shows it",
  "thin-evidence": "The critic judged the evidence for each question enough",
  "source-standing": "No claim rests on a retracted source or one under an expression of concern",
  "unsupported-claim": "No sentence cites a claim its quotes do not support",
  attribution: "Every author and year a sentence names matches the source it quotes",
}

/** Each check as one word: the parameter it checks. The full wording is its tooltip and its line when it fails. */
const CHECK_LABEL: Record<string, string> = {
  "invented-number": "Numbers",
  method: "Method",
  "thin-evidence": "Evidence",
  "source-standing": "Retractions",
  "unsupported-claim": "Citations",
  attribution: "Authors",
}

const checkLabel = (check: string) => CHECK_LABEL[check] ?? capitalize(check.replaceAll("-", " "))
const checkName = (check: string) => CHECK[check] ?? capitalize(check.replaceAll("-", " "))
/** The sign and tone of a check's result, the same in Markdown and on the chip. */
const CHECK_MARK = {
  pass: { slot: "✓", tone: "quoted", word: "passed" },
  accepted: { slot: "!", tone: "warning", word: "you accepted the finding" },
  fail: { slot: "✗", tone: "unsupported", word: "failed" },
} as const

/** The integrity checks in one line for the top of the page: all passed, or what did not. */
function checksSummary(integrity: Integrity | undefined) {
  if (integrity === undefined || integrity.checks.length === 0) return ""
  const failed = integrity.checks.filter((item) => item.status === "fail").length
  const accepted = integrity.checks.filter((item) => item.status === "accepted").length
  if (failed === 0 && accepted === 0) return `All ${count(integrity.checks.length, "integrity check")} passed.`
  return `Integrity checks: ${and([
    ...(failed === 0 ? [] : [`${failed} failed`]),
    ...(accepted === 0 ? [] : [`${accepted} you accepted`]),
    `${integrity.checks.length - failed - accepted} passed`,
  ])}.`
}

/** The start of a sentence, for naming it where the page has no sentence numbers. */
const FOCUS_TEXT: Record<Review["focus"], string> = {
  general: "the whole answer",
  method: "its method",
  statistics: "its statistics",
  citations: "its citations",
}

/** Who read the answer and how far to trust the reading: the reviewer's model and whether it shares the writer's family. */
function reviewIntro(review: Review) {
  const model = review.models.reviewer === "unknown" ? "a model the record does not name" : review.models.reviewer
  const family =
    review.sameFamily === undefined
      ? "The record does not show both models, so it cannot say whether reviewer and writer share a model family."
      : review.sameFamily
        ? "It shares the writer's model family, so weigh it as a second reading, not an independent one."
        : "It belongs to another model family than the writer's."
  return `An independent reviewer read ${FOCUS_TEXT[review.focus]} on ${model}. ${family} The review advises; it changes nothing in the answer.`
}

function findingText(view: View, finding: Review["findings"][number]) {
  return {
    where: `sentence ${finding.sentence}, ${sentenceRef(view, finding.sentence)}`,
    text: `${sentenceOf(finding.issue)} Change: ${sentenceOf(finding.change)}`,
    status: finding.accepted === undefined ? "Open." : `Accepted: ${sentenceOf(finding.accepted)}`,
  }
}

function sentenceRef(view: View, number: number) {
  const text = view.sentences[number - 1]?.text.trim() ?? ""
  const words = text.split(/\s+/)
  return words.length <= 8 ? `“${text}”` : `“${words.slice(0, 8).join(" ")} …”`
}

/**
 * The integrity section as a set of parameters: every check as one labelled result, in the verdict's order, then the
 * details as label and text rows: the findings of a check that did not pass, and what the check disclosed or noted.
 */
function integrityItems(view: View, integrity: Integrity) {
  return {
    checks: integrity.checks.map((item) => ({
      label: checkLabel(item.check),
      full: `${checkName(item.check)}.`,
      mark: CHECK_MARK[item.status],
    })),
    details: [
      ...integrity.checks
        .filter((item) => item.status !== "pass")
        .map((item) => ({
          label: checkLabel(item.check),
          mark: CHECK_MARK[item.status] as (typeof CHECK_MARK)[keyof typeof CHECK_MARK] | undefined,
          text: `${capitalize(CHECK_MARK[item.status].word)}: ${checkName(item.check).replace(/^\w/, (first) => first.toLowerCase())}.`,
          findings: item.findings.map((finding) => ({
            ...(finding.sentence === undefined
              ? {}
              : { sentence: finding.sentence, where: sentenceRef(view, finding.sentence) }),
            text: `${sentenceOf(finding.detail)}${finding.accepted === undefined ? "" : ` You accepted it: ${sentenceOf(finding.accepted)}`}`,
          })),
        })),
      ...integrity.disclosed.map((item) => note("Disclosed", sentenceOf(item.detail.trim()))),
      ...((integrity.unchecked ?? 0) === 0
        ? []
        : [
            note(
              "Lookup skipped",
              `The check did not look up ${count(integrity.unchecked!, "cited source")} for retractions or corrections.`,
            ),
          ]),
      ...(integrity.judged ?? []).map((item) => {
        // The verdict words it "the critic judged the evidence on <subject> enough: <reason>"; the label says the first
        // half, so the row reads "Sufficient evidence | Unions. The full text states the figures directly."
        const parts = /^the critic judged the evidence on (?:sub-question )?(.+?) enough:\s*(.*)$/is.exec(
          item.detail.trim(),
        )
        return note(
          "Sufficient evidence",
          parts === null
            ? sentenceOf(item.detail)
            : `${capitalize(sentenceOf(parts[1]!))} ${capitalize(sentenceOf(parts[2]!))}`,
        )
      }),
    ],
  }
}

function note(label: string, text: string) {
  return {
    label,
    mark: undefined,
    text: capitalize(text),
    findings: [] as { sentence?: number; where?: string; text: string }[],
  }
}

const LEFT_OUT_HEADING = "Found but not used"
const leftOutLine = (item: { readonly text: string; readonly reason?: string }) =>
  `${sentenceOf(item.text)} ${item.reason === undefined ? "No reason was given." : `Left out: ${sentenceOf(item.reason)}`}`

const DENIED_HEADING = "Needed your approval"

/** The opening line of the answer: how many sentences, how each is backed, and how to read the markers. */
function summaryOf(view: View) {
  const denied = view.sentences.filter((sentence) => sentence.contrary !== undefined).length
  const unproven = view.sentences.filter((sentence) => sentence.unproven === true).length
  const withheld = view.sentences.filter((sentence) => sentence.withheld === true).length + (view.withheld ?? []).length
  const checks = [
    checksSummary(view.integrity),
    denied === 0
      ? ""
      : `${count(denied, "sentence")} ${denied === 1 ? "calls" : "call"} evidence missing that the library holds, and ${denied === 1 ? "is" : "are"} marked.`,
    unproven === 0
      ? ""
      : `${count(unproven, "sentence")} ${unproven === 1 ? "says" : "say"} something is missing without a search of every source, and ${unproven === 1 ? "is" : "are"} marked.`,
    withheld === 0
      ? ""
      : `${count(withheld, "place")} in this answer ${withheld === 1 ? "withholds" : "withhold"} a fact the library states, and ${withheld === 1 ? "is" : "are"} marked or listed.`,
  ]
    .filter((line) => line !== "")
    .join(" ")
  if (view.sentences.length === 0) return `The answer has no sentences.${checks === "" ? "" : ` ${checks}`}`
  return `${count(view.sentences.length, "sentence")}: ${tierCounts(view)}.${checks === "" ? "" : ` ${checks}`} Each sentence ends with the number of its note and what backs it.`
}

const TIER_NAMES = new Set<string>(TIERS)
/** A tier from a view that arrived over the wire, which is not trusted to hold only tiers. */
const tierOf = (tier: string): Tier => (TIER_NAMES.has(tier) ? (tier as Tier) : "unsupported")

/** Text as one Markdown code span, whatever newlines or backticks it holds. */
function code(text: string) {
  // Each run of whitespace that holds a newline becomes one space. `\s+` matches a whole run from wherever it starts,
  // so this is linear; `/\s*\n\s*/` rescans a long run of spaces from every position in it.
  const flat = text.replace(/\s+/g, (run) => (run.includes("\n") ? " " : run))
  return flat.includes("`") ? `\`\` ${flat} \`\`` : `\`${flat}\``
}

// ---------------------------------------------------------------------------------------------------------------
// Markdown

/** What follows a sentence in Markdown: its note number and tier, or `unsupported`, and any number its evidence lacks. */
function marker(sentence: Sentence) {
  if (sentence.gap !== undefined)
    return ` [${gapOf(sentence.gap)}${sentence.withheld === true ? `; **${WITHHOLDS}**` : ""}]`
  const tier = tierOf(sentence.tier)
  const backed =
    sentence.claim === undefined
      ? "**unsupported**"
      : tier === "unsupported"
        ? `${sentence.claim}, **unsupported**`
        : `${sentence.claim}, ${TIER_LABEL[tier]}`
  const warning = sentence.unbacked.length === 0 ? "" : `; **${unbackedText(sentence.unbacked)}**`
  const weak = sentence.weak === true ? `; **${WEAK_MARK}**` : ""
  const contrary = sentence.contrary === undefined ? "" : `; **${contraryText(sentence.contrary)}**`
  const unproven = sentence.unproven === true ? `; **${UNPROVEN}**` : ""
  const withheld = sentence.withheld === true ? `; **${WITHHOLDS}**` : ""
  return ` [${backed}${warning}${weak}${contrary}${unproven}${withheld}]`
}

/** The answer in Markdown: the text with a marker after each sentence, then the notes, sources and open items. */
export function markdown(view: View) {
  const references = new Map(view.references.map((reference) => [reference.number, reference.citation]))
  const notes = view.claims.flatMap((claim) => {
    const status = statusOf(claim)
    return [
      `**${claim.number}. ${sentenceOf(claim.text)}**`,
      "",
      `${status.tier}${status.caveats === "" ? "" : ` (${status.caveats})`}.${status.disputed === "" ? "" : ` ${status.disputed}`} The answer cites it ${times(claim.citedBy.length)}.${claim.superseded ? " The claim changed since; this note shows the version the answer cites." : ""}`,
      "",
      ...(claim.notices ?? []).flatMap((notice) => [
        noticeText(notice, references).replace(/^[^.]*\./, (label) => `**${label}**`),
        "",
      ]),
      ...(claim.weak === true ? [`**${WEAK_TEXT}**`, ""] : []),
      ...claim.quotes.flatMap((quote) => [
        ...quote.quote.split(/\r?\n/).map((line) => `> ${line}`),
        ...(quote.table === undefined ? [] : tableLines(quote.table).flatMap((line) => [">", `> ${line}`])),
        ">",
        `> — ${captionOf(quote, references)}.${quoteRole(quote) === "" ? "" : ` ${quoteRole(quote)}`}${quote.verified ? "" : " **This quote no longer matches the stored text.**"}`,
        "",
      ]),
      ...claim.computations.flatMap((computation) => {
        const shown = formulaOf(computation)
        return [
          `Calculation${shown.formula === undefined ? "" : `: ${code(shown.formula)}${shown.inputs === undefined ? "" : `, with ${shown.inputs}`}${shown.result === undefined ? "" : `, gives ${shown.result}`}`}.${shown.missing === undefined ? "" : ` **Note that ${shown.missing}.**`}${computation.role === "supports" ? "" : ` ${role(computation.role)}.`}${computation.replayed ? "" : " **Rerunning it gives a different result from the recorded one.**"}`,
          "",
        ]
      }),
      ...(claim.critic === "stands" ? ["The critic searched for sources that dispute this and found none.", ""] : []),
    ]
  })
  const owed = (items: readonly Owed[]) =>
    items.map((item) => {
      const shown = owedText(item)
      return `- ${shown.text} **[${ACTION[shown.action]}]**`
    })
  const used = usedTiers(view)
  return [
    `# ${view.question ?? "Answer"}`,
    "",
    `${summaryOf(view)}${view.sentences.length === 0 ? "" : " The markers mean:"}`,
    "",
    ...used.map((tier) => `- **${capitalize(TIER_LABEL[tier])}:** ${TIER_MEANING[tier]}.`),
    "",
    "## Answer",
    "",
    view.sentences.map((sentence) => `${worded(sentence)}${marker(sentence)}`).join(" "),
    "",
    ...(notes.length === 0 ? [] : ["## Evidence", "", ...notes]),
    ...(view.references.length === 0
      ? []
      : [
          "## Sources",
          "",
          ...view.references.map(
            (reference) =>
              `- ${reference.citation}${reference.standing === undefined ? "" : ` **${standingLabel(reference.standing)}.**`}${reference.grade === undefined ? "" : ` *${reference.rating === undefined ? gradeLabel(reference) : capitalize(reference.rating)}.*`}`,
          ),
          "",
        ]),
    ...(view.gaps.length === 0
      ? []
      : [
          "## Unanswered questions",
          "",
          ...view.gaps.map(
            (gap) => `- **${gap.subquestion}** ${sentenceOf(gap.missing)}${statedText(gap)} **[${ACTION.gap}]**`,
          ),
          "",
        ]),
    ...(view.open.length === 0 ? [] : ["## Open items", "", ...owed(view.open), ""]),
    ...(view.unfinished.length === 0 ? [] : ["## Stopped at the budget", "", ...owed(view.unfinished), ""]),
    ...((view.withheld ?? []).length === 0
      ? []
      : [`## ${WITHHELD_HEADING}`, "", ...(view.withheld ?? []).map((item) => `- ${withheldLine(item)}`), ""]),
    ...((view.leftOut ?? []).length === 0
      ? []
      : [`## ${LEFT_OUT_HEADING}`, "", ...(view.leftOut ?? []).map((item) => `- ${leftOutLine(item)}`), ""]),
    ...((view.denied ?? []).length === 0
      ? []
      : [`## ${DENIED_HEADING}`, "", ...(view.denied ?? []).map((item) => `- ${sentenceOf(item.detail)}`), ""]),
    ...(view.integrity === undefined
      ? []
      : [
          "## Integrity checks",
          "",
          ...(() => {
            const items = integrityItems(view, view.integrity!)
            return [
              items.checks.map((item) => `${item.mark.slot} ${item.label}`).join(" · "),
              "",
              ...items.details.flatMap((item) => [
                `- **${item.mark === undefined ? item.label : `${item.mark.slot} ${item.label}`}:** ${item.text}`,
                ...item.findings.map(
                  (finding) => `  - ${finding.where === undefined ? "" : `In ${finding.where}: `}${finding.text}`,
                ),
              ]),
            ]
          })(),
          "",
        ]),
    ...(view.reviews ?? []).flatMap((review) => [
      "## Review",
      "",
      reviewIntro(review),
      "",
      `**Held up:** ${sentenceOf(review.held)}`,
      "",
      ...review.findings.map((finding) => {
        const shown = findingText(view, finding)
        return `- In ${shown.where}: ${shown.text} **${shown.status}**`
      }),
      "",
    ]),
  ].join("\n")
}

// ---------------------------------------------------------------------------------------------------------------
// HTML

/** Escapes text for HTML element content and quoted attribute values. */
export function escape(text: string) {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")
}

const tierClass = tierOf
const int = (value: number) => (Number.isSafeInteger(value) ? value : 0)

/** The colours a chip can take: a tier's, or a warning's. */
type Tone = Tier | "warning" | "note"

/**
 * The page's one marker: a pill with a slot on the left for a number (or a sign) and a label on the right, in the
 * colour of its tier. The same chip marks sentences, explains itself in the key, heads each note, links open items to
 * their notes and gives each integrity check its result, so a reader learns it once. `slot` and `label` are escaped.
 */
export function chip(input: {
  readonly tone: Tone
  readonly slot?: string
  readonly label: string
  readonly href?: string
  readonly title?: string
}) {
  const tag = input.href === undefined ? "span" : "a"
  const attributes = [
    `class="chip chip-${input.tone}"`,
    ...(input.href === undefined ? [] : [`href="${escape(input.href)}"`]),
    ...(input.title === undefined ? [] : [`title="${escape(input.title)}"`]),
  ].join(" ")
  return `<${tag} ${attributes}>${input.slot === undefined ? "" : `<span class="chip-slot">${escape(input.slot)}</span>`}<span class="chip-label">${escape(input.label)}</span></${tag}>`
}

function htmlSentence(sentence: Sentence, index: number) {
  const id = `s-${index + 1}`
  if (sentence.gap !== undefined)
    return `<span class="sentence" id="${id}">${escape(sentence.text)}</span> ${chip({ tone: "warning", slot: "?", label: gapOf(sentence.gap) })}${sentence.withheld === true ? ` ${chip({ tone: "warning", slot: "!", label: WITHHOLDS })}` : ""}`
  const tier = tierOf(sentence.tier)
  const mark =
    sentence.claim === undefined
      ? chip({ tone: "unsupported", slot: "!", label: "unsupported", title: TIER_MEANING.unsupported })
      : chip({
          tone: tier,
          slot: String(int(sentence.claim)),
          label: TIER_LABEL[tier],
          href: `#note-${int(sentence.claim)}`,
          title: `Note ${int(sentence.claim)}: ${TIER_MEANING[tier]}`,
        })
  const warning = [
    ...(sentence.unbacked.length === 0
      ? []
      : [chip({ tone: "warning", slot: "!", label: unbackedText(sentence.unbacked) })]),
    ...(sentence.weak === true ? [chip({ tone: "warning", slot: "!", label: WEAK_MARK, title: WEAK_TEXT })] : []),
    ...(sentence.contrary === undefined
      ? []
      : [chip({ tone: "warning", slot: "!", label: contraryText(sentence.contrary) })]),
    ...(sentence.unproven === true ? [chip({ tone: "warning", slot: "!", label: UNPROVEN })] : []),
    ...(sentence.withheld === true ? [chip({ tone: "warning", slot: "!", label: WITHHOLDS })] : []),
  ].join(" ")
  return `<span class="sentence${tier === "unsupported" || sentence.claim === undefined ? " sentence-unsupported" : ""}" id="${id}">${escape(worded(sentence))}</span> ${mark}${warning === "" ? "" : ` ${warning}`}`
}

const ORDINAL = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth"]

function htmlNote(claim: Claim, references: ReadonlyMap<number, string>) {
  const status = statusOf(claim)
  const back =
    claim.citedBy.length === 1
      ? [`<a href="#s-${int(claim.citedBy[0])}">↩ Back to the answer</a>`]
      : [
          `↩ Back to the answer:`,
          ...claim.citedBy.map(
            (number, index) => `<a href="#s-${int(number)}">${ORDINAL[index] ?? `${index + 1}th`} use</a>`,
          ),
        ]
  const quotes = claim.quotes.map(
    (quote) =>
      `<figure class="passage${quote.detractor ? " passage-against" : ""}"><blockquote>${escape(quote.quote).replace(/\r?\n/g, "<br>")}</blockquote>${quote.table === undefined ? "" : `<p class="table">${tableLines(quote.table).map(escape).join("<br>")}</p>`}<figcaption><cite>${escape(captionOf(quote, references))}</cite>.${quoteRole(quote) === "" ? "" : ` <strong>${escape(quoteRole(quote))}</strong>`}${quote.verified ? "" : ` <strong class="warning">This quote no longer matches the stored text.</strong>`}</figcaption></figure>`,
  )
  const computations = claim.computations.map((computation) => {
    const shown = formulaOf(computation)
    return `<figure class="calculation">${shown.formula === undefined ? `<strong class="warning">The record cannot read the stored calculation.</strong>` : `<pre><code>${escape(shown.formula)}</code></pre>`}${shown.inputs === undefined ? "" : `<span class="inputs">with ${escape(shown.inputs)}</span>`}${shown.result === undefined ? "" : `<span class="result">= ${escape(shown.result)}</span>`}${shown.missing === undefined ? "" : `<strong class="warning">${escape(capitalize(shown.missing))}.</strong>`}${computation.role === "supports" && computation.replayed ? "" : `<figcaption>${computation.role === "supports" ? "" : `${escape(role(computation.role))}.`}${computation.replayed ? "" : ` <strong class="warning">Rerunning it gives a different result from the recorded one.</strong>`}</figcaption>`}</figure>`
  })
  return [
    `<div class="note" id="note-${int(claim.number)}" data-claim="${escape(claim.id)}">`,
    `<p class="claim">${chip({ tone: tierClass(claim.tier), slot: String(int(claim.number)), label: TIER_LABEL[tierClass(claim.tier)] })} ${escape(sentenceOf(claim.text))}</p>`,
    `<p class="status">${status.caveats === "" ? "" : `<span class="caveats">${escape(status.caveats)}</span>`}${status.disputed === "" ? "" : `<span class="caveats">${escape(status.disputed)}</span>`}</p>`,
    ...(claim.superseded
      ? [`<p class="aside">The claim changed since; this note shows the version the answer cites.</p>`]
      : []),
    ...(claim.notices ?? []).map(
      (notice) =>
        `<p class="notice notice-${notice.status === "corrected" ? "corrected" : "serious"}">${escape(noticeText(notice, references))}</p>`,
    ),
    ...(claim.weak === true ? [`<p class="notice notice-corrected">${escape(WEAK_TEXT)}</p>`] : []),
    ...quotes,
    ...computations,
    ...(claim.critic === "stands"
      ? [`<p class="aside">The critic searched for sources that dispute this and found none.</p>`]
      : []),
    `<p class="footer">${back.join(" ")}</p>`,
    `</div>`,
  ]
    .filter((line) => line !== `<p class="status"></p>`)
    .join("\n")
}

function htmlOwed(view: View, items: readonly Owed[]) {
  return items.map((item) => {
    const shown = owedText(item)
    const action = actionChip(shown.action, {
      note: item.claim === undefined ? undefined : int(item.claim),
      text: item.text,
      prompt: actionPrompt(view, shown.action, item),
    })
    if (item.claim === undefined) return `<li>${escape(shown.text)} ${action}</li>`
    const lead = chip({ tone: "note", slot: String(int(item.claim)), label: "note", href: `#note-${int(item.claim)}` })
    const rest = escape(shown.text.replace(/^Note \d+:? /, ""))
    return `<li class="row">${lead}<span>${capitalize(rest)} ${action}</span></li>`
  })
}

function htmlIntegrity(view: View, integrity: Integrity) {
  const items = integrityItems(view, integrity)
  return [
    `<p class="checks">${items.checks
      .map((item) =>
        chip({
          tone: item.mark.tone,
          slot: item.mark.slot,
          label: item.label,
          title: `${capitalize(item.mark.word)}. ${item.full}`,
        }),
      )
      .join(" ")}</p>`,
    ...(items.details.length === 0
      ? []
      : [
          `<dl class="params">`,
          ...items.details.map(
            (item) =>
              `<div><dt>${item.mark === undefined ? escape(item.label) : chip({ tone: item.mark.tone, slot: item.mark.slot, label: item.label })}</dt><dd>${escape(item.text)}${
                item.findings.length === 0
                  ? ""
                  : `<ul>${item.findings
                      .map(
                        (finding) =>
                          `<li>${finding.sentence === undefined ? "" : `In <a href="#s-${int(finding.sentence)}">${escape(finding.where ?? "")}</a>: `}${escape(finding.text)}</li>`,
                      )
                      .join("")}</ul>`
              }</dd></div>`,
          ),
          `</dl>`,
        ]),
  ]
}

function section(className: string, heading: string, body: readonly string[], count?: number) {
  if (body.length === 0) return []
  const tally = count === undefined ? "" : ` <span class="count">${int(count)}</span>`
  return [`<section class="${className}">`, `<h2>${heading}${tally}</h2>`, ...body, `</section>`]
}

/**
 * The answer as an HTML fragment with no document shell, styles or scripts: for a host that supplies its own, such as
 * the desktop app's answer view. Every text from the record is escaped. Ids (`s-1`, `note-1`, `source-1`) are local to
 * the fragment, so a host showing two answers at once should give each its own frame.
 */
export function fragment(view: View) {
  const references = new Map(view.references.map((reference) => [reference.number, reference.citation]))
  const used = usedTiers(view)
  return [
    `<article class="research-answer" data-answer="${escape(view.answer)}" data-run="${escape(view.run)}" data-as-of-seq="${int(view.asOfSeq)}">`,
    `<header>`,
    `<h1>${escape(view.question ?? "Answer")}</h1>`,
    `<p class="summary">${escape(summaryOf(view))}</p>`,
    `<dl class="key">`,
    ...used.map(
      (tier) =>
        `<div><dt>${chip(tier === "unsupported" ? { tone: tier, slot: "!", label: TIER_LABEL[tier] } : { tone: tier, slot: "n", label: TIER_LABEL[tier] })}</dt><dd>${escape(capitalize(TIER_MEANING[tier]))}.</dd></div>`,
    ),
    `</dl>`,
    `</header>`,
    `<section class="answer">`,
    `<p>${view.sentences.map(htmlSentence).join(" ")}</p>`,
    `</section>`,
    ...section(
      "notes",
      "Evidence",
      view.claims.map((claim) => htmlNote(claim, references)),
      view.claims.length,
    ),
    ...section(
      "sources",
      "Sources",
      view.references.length === 0
        ? []
        : [
            `<ul>`,
            ...view.references.map(
              (reference) =>
                `<li id="source-${int(reference.number)}">${escape(reference.citation)}${reference.standing === undefined ? "" : ` <strong class="notice notice-${reference.standing === "corrected" ? "corrected" : "serious"}">${escape(standingLabel(reference.standing))}.</strong>`}${reference.grade === undefined ? "" : ` <span class="grade"${reference.rating === undefined ? "" : ` title="${escape(reference.rating)}"`}>${escape(gradeLabel(reference))}.</span>`}</li>`,
            ),
            `</ul>`,
          ],
      view.references.length,
    ),
    ...section(
      "gaps",
      "Unanswered questions",
      view.gaps.length === 0
        ? []
        : [
            `<ul>`,
            ...view.gaps.map(
              (gap) =>
                `<li><strong>${escape(gap.subquestion)}</strong> ${escape(`${sentenceOf(gap.missing)}${statedText(gap)}`)} ${actionChip("gap", { subquestion: gap.subquestion, prompt: actionPrompt(view, "gap", { text: gap.subquestion, missing: gap.missing, close: gap.close }) })}</li>`,
            ),
            `</ul>`,
          ],
      view.gaps.length,
    ),
    ...section(
      "open",
      "Open items",
      view.open.length === 0 ? [] : [`<ul>`, ...htmlOwed(view, view.open), `</ul>`],
      view.open.length,
    ),
    ...section(
      "unfinished",
      "Stopped at the budget",
      view.unfinished.length === 0 ? [] : [`<ul>`, ...htmlOwed(view, view.unfinished), `</ul>`],
      view.unfinished.length,
    ),
    ...section(
      "withheld",
      WITHHELD_HEADING,
      (view.withheld ?? []).length === 0
        ? []
        : [`<ul>`, ...(view.withheld ?? []).map((item) => `<li>${escape(withheldLine(item))}</li>`), `</ul>`],
      (view.withheld ?? []).length,
    ),
    ...section(
      "left-out",
      LEFT_OUT_HEADING,
      (view.leftOut ?? []).length === 0
        ? []
        : [`<ul>`, ...(view.leftOut ?? []).map((item) => `<li>${escape(leftOutLine(item))}</li>`), `</ul>`],
      (view.leftOut ?? []).length,
    ),
    ...section(
      "denied",
      DENIED_HEADING,
      (view.denied ?? []).length === 0
        ? []
        : [`<ul>`, ...(view.denied ?? []).map((item) => `<li>${escape(sentenceOf(item.detail))}</li>`), `</ul>`],
      (view.denied ?? []).length,
    ),
    ...(view.integrity === undefined
      ? []
      : section("integrity", "Integrity checks", htmlIntegrity(view, view.integrity))),
    ...(view.reviews ?? []).flatMap((review) =>
      section(
        "review",
        "Review",
        [
          `<p>${escape(reviewIntro(review))}</p>`,
          `<p><strong>Held up:</strong> ${escape(sentenceOf(review.held))}</p>`,
          `<ul>`,
          ...review.findings.map((finding) => {
            const shown = findingText(view, finding)
            return `<li>In <a href="#s-${int(finding.sentence)}">${escape(shown.where)}</a>: ${escape(shown.text)} <strong class="${finding.accepted === undefined ? "review-open" : "review-accepted"}">${escape(shown.status)}</strong></li>`
          }),
          `</ul>`,
        ],
        review.findings.length,
      ),
    ),
    `</article>`,
  ].join("\n")
}

const STYLE = `
:root {
  color-scheme: light dark;
  --text: #1f2328; --muted: #59636e; --rule: #d8dee4; --surface: #f6f8fa; --link: #0b5cad;
  --quoted: #1a7f37; --computed: #6639ba; --adopted: #0b5cad;
  --unsupported: #b42318; --unsupported-bg: #fdecea;
  --warning: #8a4b00; --warning-bg: #fff4d6;
  --sans: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  --serif: Charter, "Bitstream Charter", "Sitka Text", Cambria, Georgia, serif;
  --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  --small: .875rem;
}
@media (prefers-color-scheme: dark) {
  :root {
    --text: #e6edf3; --muted: #9da7b3; --rule: #30363d; --surface: #161b22; --link: #6cb6ff;
    --quoted: #57ab5a; --computed: #b083f0; --adopted: #6cb6ff;
    --unsupported: #ff8182; --unsupported-bg: #3d1517;
    --warning: #e3b341; --warning-bg: #3a2a07;
  }
}
* { box-sizing: border-box; }
body { margin: 0; color: var(--text); background: Canvas; }
.research-answer { max-width: 42rem; margin: 0 auto; padding: 2.25rem 1.5rem 3rem; font: 1.0625rem/1.6 var(--sans); }
.research-answer p { margin: 0; }
a { color: var(--link); text-decoration: none; }
a:hover { text-decoration: underline; }

/* Header */
h1 { font-size: 1.5rem; line-height: 1.25; font-weight: 650; margin: 0 0 .4rem; }
.summary { color: var(--muted); font-size: var(--small); margin-bottom: .75rem; }
.key { display: grid; grid-template-columns: max-content 1fr; gap: .3rem .75rem; align-items: baseline;
  font-size: var(--small); line-height: 1.4; color: var(--muted); margin: 0 0 1.5rem; padding: .6rem .8rem; background: var(--surface); border-radius: 6px; }
.key div { display: contents; }
.key dd { margin: 0; }

/* Answer: the one part set in a reading face */
.answer p { font: 1.125rem/1.7 var(--serif); }
.sentence-unsupported { background: var(--unsupported-bg); box-decoration-break: clone; -webkit-box-decoration-break: clone; padding: 0 .1em; }

/* Sections */
h2 { display: flex; align-items: center; gap: .5rem; font-size: 1.15rem; font-weight: 700; letter-spacing: -.005em;
  color: var(--text); margin: 1.9rem 0 .7rem; padding-top: .9rem; border-top: 1px solid var(--rule); }
h2 .count { font-size: .72rem; font-weight: 650; color: var(--muted); background: var(--surface);
  border: 1px solid var(--rule); border-radius: 999px; padding: .15em .55em; font-variant-numeric: tabular-nums; }
ul { margin: 0; padding: 0; list-style: none; }
.row { display: flex; gap: .45rem; align-items: baseline; }
.row > .chip { flex: none; }
.integrity .checks { display: flex; flex-wrap: wrap; gap: .4rem; margin: 0 0 .8rem; }
.checks .chip { margin: 0; font-size: .74rem; }
.params { display: grid; grid-template-columns: max-content 1fr; gap: .3rem .9rem; margin: 0; font-size: var(--small); }
.params > div { display: contents; }
.params dt { color: var(--muted); font-weight: 600; }
.params dd { margin: 0; color: var(--muted); }
.params dd ul { margin-top: .2rem; padding-left: .9rem; list-style: disc; }
.integrity ul ul { padding-left: .9rem; list-style: disc; }
li { margin: 0 0 .35rem; }
.sources, .gaps, .open, .unfinished, .withheld, .left-out, .denied, .integrity, .review { font-size: .95rem; line-height: 1.5; }
.aside { font-size: var(--small); color: var(--muted); }

/* Notes */
.note { margin: 0 0 1rem; }
.claim { font-weight: 600; margin-bottom: .3rem; }
.claim .chip { margin-right: .35rem; }
.status { font-size: var(--small); margin: -.1rem 0 .35rem; }
.caveats { color: var(--warning); margin-right: .6rem; }
.passage { margin: 0 0 .4rem; }
blockquote { margin: 0; padding: 0 0 0 .8rem; border-left: 3px solid var(--rule); font: 1rem/1.55 var(--serif); }
.passage .table { font-size: var(--small); margin: .3rem 0 0 .95rem; line-height: 1.45; }
.passage-against blockquote { border-left-color: var(--warning); }
figcaption { font-size: var(--small); color: var(--muted); margin: .15rem 0 0 .95rem; line-height: 1.45; }
cite { font-style: normal; }
.calculation { margin: 0 0 .4rem; padding: .45rem .8rem; background: var(--surface); border-radius: 6px; font-size: .9rem; line-height: 1.45; }
.calculation pre { margin: 0; white-space: pre-wrap; }
.calculation code { font: .9rem/1.45 var(--mono); }
.calculation .inputs, .calculation .result { display: block; color: var(--muted); }
.calculation .result { color: var(--text); font-weight: 600; }
.calculation figcaption { margin-left: 0; }
.footer { font-size: .8rem; color: var(--muted); display: flex; gap: .5rem; flex-wrap: wrap; }
.notice { font-size: var(--small); margin: 0 0 .35rem; }
.notice-serious { color: var(--unsupported); font-weight: 600; }
.notice-corrected { color: var(--warning); }
.grade { font-size: var(--small); color: var(--muted); }
.warning { color: var(--unsupported); }
.integrity ul ul { margin-top: .25rem; }

/* The chip: one marker for the whole page */
.chip {
  display: inline-flex; align-items: center; vertical-align: .1em; padding-left: .16em;
  font: 600 .68rem/1 var(--sans); letter-spacing: .01em;
  border: 1px solid color-mix(in srgb, var(--tone) 45%, transparent); border-radius: 999px; overflow: hidden;
  color: var(--tone); background: color-mix(in srgb, var(--tone) 9%, Canvas);
  white-space: nowrap; text-decoration: none;
}
a.chip:hover { text-decoration: none; background: color-mix(in srgb, var(--tone) 18%, Canvas); }
/* The slot is a circle inset in the pill's round end, so its number sits at the circle's center both ways. */
.chip-slot { display: inline-grid; place-items: center; flex: none; box-sizing: border-box; min-width: 1.36em; height: 1.36em;
  padding: 0 .3em; border-radius: 999px; background: var(--tone); color: Canvas;
  font-variant-numeric: tabular-nums lining-nums; line-height: 1; text-box: trim-both cap alphabetic; }
.chip-label { padding: .28em .55em .28em .36em; }
.chip-quoted { --tone: var(--quoted); }
.chip-computed { --tone: var(--computed); }
.chip-adopted { --tone: var(--adopted); }
.chip-unsupported { --tone: var(--unsupported); }
.chip-warning { --tone: var(--warning); }
.chip-note { --tone: var(--link); }
.chip-action { --tone: var(--link); cursor: pointer; margin-left: .3rem; padding-right: 0; appearance: none; }
button.chip-action:hover { background: color-mix(in srgb, var(--tone) 18%, Canvas); }
button.chip-action:focus-visible { outline: 2px solid var(--tone); outline-offset: 2px; }
.integrity .chip { margin-right: .3rem; }

:target { scroll-margin-top: 1.5rem; }
.sentence:target { background: var(--warning-bg); }
.note:target .claim { background: var(--warning-bg); }
@media (max-width: 34rem) {
  .research-answer { padding: 1.5rem 1rem 2.5rem; }
  .key { grid-template-columns: 1fr; }
}
@media print {
  .research-answer { max-width: none; padding: 0; font-size: 10.5pt; }
  a { color: inherit; }
  .key { background: none; border: 1px solid var(--rule); }
  .chip-slot { color: #fff; }
  .chip-action { display: none; }
}
`.trim()

/** The answer as a standalone HTML document: inline styles, no scripts, nothing fetched. */
export function html(view: View) {
  return [
    "<!DOCTYPE html>",
    `<html lang="en">`,
    `<head>`,
    `<meta charset="utf-8">`,
    `<meta name="viewport" content="width=device-width, initial-scale=1">`,
    `<title>${escape(view.question ?? "Answer")}</title>`,
    `<style>`,
    STYLE,
    `</style>`,
    `</head>`,
    `<body>`,
    fragment(view),
    `</body>`,
    `</html>`,
    "",
  ].join("\n")
}
