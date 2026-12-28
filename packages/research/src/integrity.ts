export * as Integrity from "./integrity.js"

import { Canonical, Graph, Ref, ResearchRecord, Tier } from "@opencode/research-record"
import { Search, Standing } from "@opencode/research-library"
import type { Store } from "@opencode/research-store"
import { Attribution } from "./attribution.js"
import { Critic } from "./critic.js"
import { Harness } from "./harness.js"
import { facts } from "./facts.js"
import { Amounts } from "./amounts.js"
import { Misread } from "./misread.js"
import { Searches } from "./searches.js"

/**
 * The integrity check an answer passes before it renders. Two checks the record decides
 * without a model: an invented number (a figure no quote or computation result states) and a misdescribed method (the
 * answer says the run did something its receipts don't show). The third, thin evidence, is a model's call: the critic
 * judges whether each sub-question the draft answers rests on enough evidence, with an `integrity` judgment whose mode
 * is `thin-evidence` and whose rests are the sub-question's claims and supporting evidence. The check reads that
 * judgment; it refuses a draft whose evidence the critic judged thin, or has not judged as it now stands.
 *
 * The verdict is the program's measurement, so it is recorded as an artifact written by a `research.integrity` receipt
 * that replay reruns: everything it reads is fenced at `asOfSeq`, and the draft and the budget state are its input. A
 * finding blocks the answer until it is fixed or a researcher accepts it with an attested `integrity-acceptance`
 * decision, which stands only while the finding rests on the same revisions.
 *
 * Version 2 adds a fourth check: a claim citing a source that was retracted, drew an expression of concern, or
 * carries a notice the rules cannot settle is a finding; a corrected source is disclosed. Version 1 receipts still
 * replay as version 1, with three checks.
 *
 * Version 3 adds a fifth: a sentence citing a claim of tier `unsupported` is a finding, since the answer
 * would present as support a claim no shown quote supports. Version 2 receipts replay as version 2.
 *
 * Version 4 hands thin evidence to a model: the critic's `thin-evidence` judgment on each sub-question replaces the
 * abstract-or-secondary rule, which earlier receipts still replay with. The verdict lists the judgments it passed on.
 *
 * Version 5 adds a sixth, without a model (an evaluation run, where quotes from a 2024 paper were attributed to "Ranehill
 * et al."): a sentence that names an author or a year as a citation must match the stored metadata of the sources its
 * claim's quotes come from. Version 4 receipts replay as version 4.
 *
 * Version 6 relaxes it (after 34 of the 37 findings on the evaluation's answers were honest second-hand
 * reports): a name none of the cited sources' authors bears passes when the claim's quotes contain it and the sentence
 * says the finding is reported ("as reported in", "according to", "cited by"). Version 5 receipts replay as version 5.
 *
 * Version 7 lets the method check read which databases the run searched: library_find can search OpenAlex,
 * Crossref, Semantic Scholar, Europe PMC and ClinicalTrials.gov, one or several per call, and its receipts store each
 * provider's answer. A sentence that says the run searched one of them passes only when a receipt shows that
 * provider answering; naming any other database is still a finding. Version 6 receipts replay as version 6, where
 * only OpenAlex counted as searched.
 *
 * Version 7 also reads every database a method sentence lists. Earlier versions cut the list at the first comma
 * or full stop, so "we searched PubMed, Scopus and OpenAlex" checked only PubMed and ClinicalTrials.gov arrived as
 * "ClinicalTrials". From version 7 the list runs to a clause boundary (`;`, `:`, a full stop that ends the sentence, a
 * comma before a new clause) and is split at commas, "and", "or" and the Oxford comma; a passive list ("PubMed and
 * Scopus were searched") is read whole too. Version 6 and earlier replay with the cut they ran.
 *
 * Version 8 (screening): a sentence calling the run a systematic review passes only when every source the run
 * added has a screening judgment under its protocol whose head makes a decision, include or exclude. A source left
 * `unsure` is still undecided, so it counts as unscreened (PRISMA 2020, item 8: the selection process decides on each
 * record). A passing sentence lists the screening judgments it passed on in the verdict's `screened`, so the verdict
 * names what it read. Version 7 receipts replay as version 7.
 *
 * Version 9 stops the invented-number check from reporting numbers that are not invented: a power of ten whose
 * superscript the extracted text lost (10^7 quoted as 107), a number a scan misread (1700 quoted as "I 700"), and digits
 * in a name, a symbol or the run's question (`misread.ts`). It also reads one amount written two ways (`amounts.ts`):
 * "12 thousand" as 12,000, "16,8" as 16.8, a quoted "twelve" as 12. The 12 of a quoted "12 thousand" and the 16 of a
 * quoted "16,8" state nothing alone, so these are the numbers version 8 passed and version 9 refuses. Version 8 receipts
 * replay as version 8.
 */

export const TOOL = "research.integrity"
export const VERSION = "9"
export const VERSIONS = ["1", "2", "3", "4", "5", "6", "7", "8", "9"] as const
export type Version = (typeof VERSIONS)[number]
export const SCHEMA = "research-integrity@1"
export const TRANSFORMATION = "research.integrity@1"

export const CHECKS = [
  "invented-number",
  "method",
  "thin-evidence",
  "source-standing",
  "unsupported-claim",
  "attribution",
] as const

/** The mode of the critic's judgment on whether a sub-question's evidence is enough. */
export const THIN = "thin-evidence"
export type Check = (typeof CHECKS)[number]

/** What the check reads besides the record: the draft's sentences with the exact claims they cite, and the budget. */
export interface Input {
  readonly run: string
  readonly asOfSeq: number
  readonly sentences: readonly { readonly text: string; readonly claim: Ref.Exact | "none" }[]
  /** True when the run's budget was spent as the draft was checked: thin or unjudged evidence is then disclosed. */
  readonly budgetOver: boolean
  /**
   * The digest of the critic's skill pin when the draft was checked: a judgment counts as the critic's only when its
   * receipt pins it. Recorded so a rerun reads the same judgments after the skill's text changes.
   */
  readonly critic?: string
}

export interface Finding {
  /** Stable across redrafts: what a researcher's acceptance names. */
  readonly key: string
  /** The sentence it is in, numbered from 1. */
  readonly sentence?: number
  readonly detail: string
  readonly close: string
  /** The revisions the finding rests on, sorted; an acceptance holds only while their digest is unchanged. */
  readonly rests: readonly Ref.Exact[]
  readonly restsDigest: string
  readonly accepted?: { readonly decision: Ref.Exact; readonly reason: string }
}

export interface Result {
  readonly check: Check
  /** `pass`: no finding. `accepted`: every finding accepted by the researcher. `fail`: some finding is open. */
  readonly status: "pass" | "accepted" | "fail"
  readonly findings: readonly Finding[]
}

export interface Verdict {
  readonly schema: typeof SCHEMA
  readonly run: string
  readonly protocol: Ref.Exact
  readonly checks: readonly Result[]
  /**
   * Findings the answer discloses instead: thin evidence a gap names the searches for (or the budget was spent), and a
   * correction to a cited source. In a minimal run (`harness.ts`), which requires no critic, also evidence no critic
   * judged (`not-required`).
   */
  readonly disclosed: readonly {
    readonly key: string
    readonly detail: string
    readonly by: Ref.Exact | "budget" | "not-required"
  }[]
  /** The critic's judgments that a sub-question's evidence is enough, which the thin-evidence check passed on (version 4). */
  readonly judged?: readonly { readonly key: string; readonly detail: string; readonly judgment: Ref.Exact }[]
  /**
   * Version 2: each source the draft's claims cite, with the standing read for it and the stored answers it was read
   * from (none when it was never looked up), so the verdict names everything it read.
   */
  readonly standing?: readonly StandingRead[]
  /**
   * Version 8: the screening judgments a sentence calling the run a systematic review passed on, one entry per such
   * sentence, numbered from 1. Absent when no such sentence passed.
   */
  readonly screened?: readonly { readonly sentence: number; readonly judgments: readonly Ref.Exact[] }[]
}

export interface StandingRead {
  readonly source: string
  readonly status: Standing.Status
  /** The notices' digest: a later read with another key learned something this verdict did not see. */
  readonly key: string
  readonly detail: string
  readonly read: readonly Ref.Exact[]
}

/** Runs the three checks over a draft. Pure over the record at `input.asOfSeq`. */
export function check(store: Store.Reader, graph: Graph.Graph, input: Input, version: Version = VERSION): Verdict {
  const at = input.asOfSeq
  const protocol = protocolOf(graph, input.run, at)
  if (protocol === undefined) throw new Error("an integrity check belongs to a run with a protocol")
  const claims = input.sentences.map((sentence) =>
    sentence.claim === "none" ? undefined : graph.get(sentence.claim, "claim"),
  )
  const accepted = acceptances(graph, protocol, at)
  const decide = (name: Check, findings: readonly Draft[]): Result => {
    const settled = findings.map((finding) => {
      const rests = [...new Map(finding.rests.map((ref) => [Ref.key(ref), ref])).values()].toSorted(Ref.compare)
      const restsDigest = Canonical.digest(rests, store.algorithm)
      const decision = accepted.find(
        (item) => item.body.check === name && item.body.finding === finding.key && item.body.rests === restsDigest,
      )
      return {
        key: finding.key,
        ...(finding.sentence === undefined ? {} : { sentence: finding.sentence }),
        detail: finding.detail,
        close: finding.close,
        rests,
        restsDigest,
        ...(decision === undefined
          ? {}
          : { accepted: { decision: ResearchRecord.refOf(decision), reason: decision.body.reason } }),
      }
    })
    // One finding per key: the same number twice in a sentence, or one claim cited twice, is one thing to fix.
    const unique = [...new Map(settled.map((item) => [item.key, item])).values()]
    return {
      check: name,
      status: unique.length === 0 ? "pass" : unique.every((item) => item.accepted) ? "accepted" : "fail",
      findings: unique,
    }
  }
  const method = methodFindings(
    graph,
    input,
    protocol,
    claims,
    version,
    Number(version) >= 7 ? store : undefined,
    Number(version) >= 8,
  )
  const critic = input.critic ?? Critic.pin(store.algorithm).digest
  // Version 4 on: the critic, a model, judges whether evidence is thin. Earlier versions replay with the rule they ran.
  const judging = Number(version) >= 4
  const thin = judging
    ? thinFindings(graph, input, protocol, claims, critic)
    : { ...ruleThinFindings(graph, input, protocol, claims), judged: [] }
  // A minimal run whose draft no critic judged anything of says so in `disclosed`: a passed check would claim a judgment.
  const unjudged =
    thin.disclosed.some((item) => item.by === "not-required") &&
    thin.disclosed.every((item) => item.by === "not-required") &&
    thin.findings.length === 0 &&
    thin.judged.length === 0
  const checks = [
    decide("invented-number", numberFindings(store, graph, input, claims, method.counted, protocol, version)),
    decide("method", method.findings),
    ...(unjudged ? [] : [decide("thin-evidence", thin.findings)]),
  ]
  if (version === "1")
    return {
      schema: SCHEMA,
      run: input.run,
      protocol: ResearchRecord.refOf(protocol),
      checks,
      disclosed: thin.disclosed,
    }
  const standing = standingFindings(store, graph, input, claims)
  return {
    schema: SCHEMA,
    run: input.run,
    protocol: ResearchRecord.refOf(protocol),
    checks: [
      ...checks,
      decide("source-standing", standing.findings),
      ...(version === "2" ? [] : [decide("unsupported-claim", unsupportedFindings(store, graph, input, claims))]),
      ...(Number(version) >= 5
        ? [decide("attribution", attributionFindings(graph, input, claims, Number(version) >= 6))]
        : []),
    ],
    disclosed: [...thin.disclosed, ...standing.disclosed],
    standing: standing.read,
    ...(judging ? { judged: thin.judged } : {}),
    ...(method.screened.length === 0 ? {} : { screened: method.screened }),
  }
}

/**
 * The run's latest recorded verdict, for `research_status`: each check with its findings and the refs they rest on.
 * A finding the researcher has accepted since the verdict was recorded shows as accepted now.
 */
export function latest(store: Store.Reader, graph: Graph.Graph, run: string) {
  const artifact = inRun(graph, run, graph.lastSeq).findLast(
    (revision): revision is ResearchRecord.Revision<"artifact"> =>
      revision.kind === "artifact" && revision.body.transformation === TRANSFORMATION,
  )
  return artifact === undefined ? undefined : read(store, graph, artifact)
}

/** A recorded verdict by its artifact, with acceptances read at the record's head. Undefined when it is not one. */
export function read(store: Store.Reader, graph: Graph.Graph, artifact: ResearchRecord.Revision<"artifact">) {
  if (artifact.body.transformation !== TRANSFORMATION || artifact.body.output.schema !== SCHEMA) return undefined
  let verdict: Verdict
  try {
    verdict = JSON.parse(new TextDecoder().decode(store.readBlob(artifact.body.output.digest as Canonical.Digest)))
  } catch {
    return undefined
  }
  const protocol = graph.get(verdict.protocol, "protocol")
  const accepted = acceptances(graph, protocol, graph.lastSeq)
  const checks = verdict.checks.map((result): Result => {
    const findings = result.findings.map((finding) => {
      if (finding.accepted !== undefined) return finding
      const decision = accepted.find(
        (item) =>
          item.body.check === result.check &&
          item.body.finding === finding.key &&
          item.body.rests === finding.restsDigest,
      )
      return decision === undefined
        ? finding
        : { ...finding, accepted: { decision: ResearchRecord.refOf(decision), reason: decision.body.reason } }
    })
    return {
      check: result.check,
      status: findings.length === 0 ? "pass" : findings.every((item) => item.accepted) ? "accepted" : "fail",
      findings,
    }
  })
  return {
    verdict: artifact.objectId,
    artifact: ResearchRecord.refOf(artifact),
    protocol: verdict.protocol,
    checks,
    disclosed: verdict.disclosed,
    judged: verdict.judged ?? [],
    screened: verdict.screened ?? [],
  }
}

/** Replays a `research.integrity` receipt: the check run again over the record at the fence its input names. */
export function rerun(store: Store.Reader) {
  return (tool: string, version: string, input: Uint8Array) => {
    if (tool !== TOOL || !(VERSIONS as readonly string[]).includes(version)) return undefined
    const parsed = JSON.parse(new TextDecoder().decode(input)) as Input
    return new TextEncoder().encode(Canonical.json(check(store, store.graph(), parsed, version as Version)))
  }
}

/** The findings that still block: neither fixed nor accepted. */
export function blocking(verdict: Pick<Verdict, "checks">) {
  return numbered(verdict).filter((finding) => finding.accepted === undefined)
}

/** Every finding of a verdict with its number, counted from 1 across the checks: how a refusal and `accept` name it. */
export function numbered(verdict: Pick<Verdict, "checks">) {
  return verdict.checks
    .flatMap((result) => result.findings.map((finding) => ({ ...finding, check: result.check })))
    .map((finding, index) => ({ ...finding, number: index + 1 }))
}

/** The refs a verdict artifact names as its inputs: the protocol, what each finding rests on, and what settled it. */
export function inputs(verdict: Verdict) {
  const refs = [
    verdict.protocol,
    ...verdict.checks.flatMap((result) =>
      result.findings.flatMap((finding) => [
        ...finding.rests,
        ...(finding.accepted === undefined ? [] : [finding.accepted.decision]),
      ]),
    ),
    ...verdict.disclosed.flatMap((item) => (typeof item.by === "string" ? [] : [item.by])),
    ...(verdict.judged ?? []).map((item) => item.judgment),
    ...(verdict.standing ?? []).flatMap((item) => item.read),
    ...(verdict.screened ?? []).flatMap((item) => item.judgments),
  ]
  return [...new Map(refs.map((ref) => [Ref.key(ref), ref])).values()].toSorted(Ref.compare)
}

/** Why an answer is refused: each open finding, or those given, numbered as the researcher accepts it. */
export function refusal(verdict: Verdict, artifact: string, open = blocking(verdict)) {
  return [
    `The integrity check found ${open.length} ${open.length === 1 ? "problem" : "problems"} in this draft (verdict ${artifact}). Fix each and compose again:`,
    ...open.map(
      (item) =>
        `${item.number}. ${item.check}${item.sentence === undefined ? "" : `, sentence ${item.sentence}`}: ${item.detail}. To fix: ${item.close}.`,
    ),
    `Only the researcher can accept a finding instead, at a terminal (\`opencode research accept ${artifact} <number>\`); an agent cannot.`,
  ].join("\n")
}

interface Draft {
  readonly key: string
  readonly sentence?: number
  readonly detail: string
  readonly close: string
  readonly rests: readonly Ref.Exact[]
}

type Claims = readonly (ResearchRecord.Revision<"claim"> | undefined)[]

// ---------------------------------------------------------------------------------------------------------------
// Invented numbers

/**
 * A number as written: digits with optional thousands commas and decimals, or a bare decimal such as .05. A unit may
 * follow it (500mg), but not an ordinal or plural ending (20th, 1980s), and not when it is part of a name (H1N1).
 */
const NUMBER = /(?<![\w.])(?:\d+(?:,\d{3})*(?:\.\d+)?|\.\d+)(?![\d.]?\d|(?:st|nd|rd|th|s)\b|[A-Za-z]+\d)/g

/** Words before a number that make it a label, not a figure: pages, sections, tables, waves and the like. */
const LABEL =
  /(?:\bp\.|\bpp\.|\bpages?|\bsections?|\bsec\.|§|\bchapters?|\bch\.|\btables?|\bfigures?|\bfigs?\.|\bappendix|\beq\.|\bequations?|\bwaves?|\bphases?|\bsteps?|\bfootnotes?|\bnotes?|\bvol\.|\bvolumes?|\bno\.|\bissues?|\bitems?|\bpart|\bstudy|\bexperiment|\bhypothesis)\s*$/i

/** Words before a bare four-digit number that make it a year. */
const YEAR_WORD =
  /\b(?:in|since|by|from|until|till|between|after|before|during|circa|c\.|ca\.|year|years|through|spring|summer|autumn|fall|winter|january|february|march|april|may|june|july|august|september|october|november|december)\s*$/i

/** Words after a four-digit number that make it a count, not a year: "2000 participants". */
const COUNTED =
  /^\s+(?:participants|patients|people|persons|respondents|workers|members|cases|children|adults|students|households|firms|employees|individuals|subjects|observations|units|women|men|deaths|jobs|sites|schools|unions)\b/i

/** One number a sentence states, as the checks read it. */
export interface Stated {
  readonly written: string
  readonly index: number
  readonly value: number
  readonly percent: boolean
}

/** The numbers in a sentence that state a figure: labels, years in year context and glued tokens are left out. */
export function figures(text: string, years: readonly number[] = []): Stated[] {
  return [...text.matchAll(NUMBER)].flatMap((match) => {
    const written = match[0]
    const index = match.index
    const before = text.slice(0, index)
    const after = text.slice(index + written.length)
    // Glued to a word by a hyphen, such as COVID-19 or H1N1-like names: a name, not a figure.
    if (/[A-Za-z]-$/.test(before)) return []
    if (LABEL.test(before)) return []
    // A numbered list item, such as the 1 in "(1) adults".
    if (/\($/.test(before) && /^\)/.test(after) && /^\d{1,2}$/.test(written)) return []
    // A confidence level is a convention, not a finding: the 95 in "95% CI".
    if (/^%\s*(?:CI|confidence)\b/i.test(after) && ["90", "95", "99"].includes(written)) return []
    const value = Number(written.replaceAll(",", ""))
    const percent = /^\s?%|^\s?per ?cent\b/i.test(after)
    if (/^\d{4}$/.test(written) && value >= 1500 && value <= 2100 && !percent && !COUNTED.test(after)) {
      const yearContext =
        YEAR_WORD.test(before) ||
        (/\($|\(\s*[A-Z][^()=<>]*,\s*$/.test(before) && /^\s*[);]/.test(after)) ||
        /^\s*[–-]\s*\d{4}\b/.test(after) ||
        /\d{4}\s*[–-]\s*$/.test(before) ||
        /\b(?:between|from)\s+\d{4}\s+(?:and|to)\s*$/i.test(before) ||
        years.includes(value)
      if (yearContext) return []
    }
    return [{ written, index, value, percent }]
  })
}

/**
 * True when a figure is within rounding of a stated number: half a unit in its last written place, read as written,
 * as a percentage of a fraction, or as a fraction of a percentage. "67%" is backed by 66.67 or 0.6667.
 */
export function backed(figure: Pick<Stated, "written" | "value" | "percent">, stated: readonly number[]) {
  const decimals = figure.written.split(".")[1]?.length ?? 0
  const slack = 0.5 * 10 ** -decimals + 1e-9
  return stated.some((number) =>
    [
      number,
      ...(figure.percent && Math.abs(number) <= 1 ? [number * 100] : []),
      ...(Math.abs(figure.value) < 1 ? [number / 100] : []),
    ].some((candidate) => Math.abs(candidate - figure.value) <= slack),
  )
}

/** The rules `amounts.ts` and `misread.ts` read numbers by, so neither holds a copy. */
export const RULES = { number: NUMBER, backed, figures, counted: COUNTED, label: LABEL }

/** The numbers a text states, as plain values: what a quote or a computation's result holds. */
export function numbersIn(text: string) {
  return [...text.matchAll(NUMBER)].map((match) => Number(match[0].replaceAll(",", "")))
}

/** What a claim's evidence states: the numbers in its quotes and in its computations' results, never its own words. */
export function stated(store: Store.Reader, graph: Graph.Graph, claim: Ref.Exact, asOfSeq: number) {
  return evidenceOf(graph, claim, asOfSeq).flatMap((link) => {
    if (link.body.basis.kind === "quote")
      return link.body.basis.cited.flatMap((cited) =>
        numbersIn(graph.get(cited.fragment, "fragment").body.selector.quote),
      )
    const result = resultOf(store, graph, link.body.basis.run)
    return result === undefined ? [] : numbersIn(result)
  })
}

/** The numbers in the results of a claim's computations. */
function computed(store: Store.Reader, graph: Graph.Graph, claim: Ref.Exact, asOfSeq: number) {
  return evidenceOf(graph, claim, asOfSeq).flatMap((link) => {
    const result = link.body.basis.kind === "quote" ? undefined : resultOf(store, graph, link.body.basis.run)
    return result === undefined ? [] : numbersIn(result)
  })
}

/** The years of the sources a claim cites, so "Smith (2019)" in a sentence reads as a citation. */
function yearsOf(graph: Graph.Graph, claim: Ref.Exact, asOfSeq: number) {
  return sourcesOf(graph, claim, asOfSeq).flatMap((source) => {
    const issued = Tier.citation(graph, ResearchRecord.refOf(source), asOfSeq).issued?.value as
      | { "date-parts"?: number[][] }
      | undefined
    const year = issued?.["date-parts"]?.[0]?.[0]
    return typeof year === "number" ? [year] : []
  })
}

/** The figures a sentence states that its claim's evidence does not. What the answer marks and the check refuses. */
export function unbacked(
  store: Store.Reader,
  graph: Graph.Graph,
  text: string,
  claim: Ref.Exact | undefined,
  asOfSeq: number,
  skip: readonly number[] = [],
  /** The run's question, from version 9 on; without it numbers are read as version 8 read them. */
  question?: string,
) {
  const years = claim === undefined ? [] : yearsOf(graph, claim, asOfSeq)
  const read = figures(text, years).filter((figure) => !skip.includes(figure.index))
  if (question === undefined) {
    const numbers = claim === undefined ? [] : stated(store, graph, claim, asOfSeq)
    return read.filter((figure) => !backed(figure, numbers))
  }
  if (read.length === 0) return []
  const quotes = claim === undefined ? [] : quotesOf(graph, claim, asOfSeq)
  const amounts = quotes.map((quote) => Amounts.quoted(quote, RULES))
  const numbers = [
    ...amounts.flatMap((item) => item.numbers),
    // A computation's result is a program's own output, which writes a number one way.
    ...(claim === undefined ? [] : computed(store, graph, claim, asOfSeq)),
  ]
  const words = amounts.flatMap((item) => item.words)
  const missing = read.filter((figure) => !Amounts.backs(text, figure, { numbers, words }, RULES))
  const given: Misread.Given = { quotes, numbers, question, rules: RULES }
  return missing.filter((figure) => Misread.cause(text, figure, given) === undefined)
}

/**
 * True when a sentence gives one of the figures a claim's words state, however either writes it: "1.2 million" for
 * 1,200,000, "about 17" for 16.8, "twelve hands" for 12 hands, 10^7 for a 107 that lost its superscript. True as well of
 * a claim with no figure. A year or a label the two share is no figure of the claim, so it does not count.
 */
export function gives(sentence: string, claim: string) {
  const own = figures(claim)
  if (own.length === 0) return true
  const said = Amounts.quoted(sentence, RULES)
  if (own.some((figure) => Amounts.backs(claim, figure, said, RULES))) return true
  const others = numbersIn(claim).filter((number) => !own.some((figure) => figure.value === number))
  const numbers = Amounts.quoted(claim, RULES).numbers.filter((number) => !others.includes(number))
  const given: Misread.Given = { quotes: [claim], numbers, question: "", rules: RULES }
  return figures(sentence).some(
    (figure) =>
      Amounts.backs(sentence, figure, { numbers, words: [] }, RULES) ||
      ["power", "scan"].includes(Misread.cause(sentence, figure, given) ?? ""),
  )
}

/** The words of a claim's quotes. */
function quotesOf(graph: Graph.Graph, claim: Ref.Exact, asOfSeq: number) {
  return evidenceOf(graph, claim, asOfSeq).flatMap((link) =>
    link.body.basis.kind === "quote"
      ? link.body.basis.cited.map((cited) => graph.get(cited.fragment, "fragment").body.selector.quote)
      : [],
  )
}

/** The question `unbacked` reads numbers against for a verdict of this version: none before version 9. */
export function questionFor(protocol: ResearchRecord.Revision<"protocol"> | undefined, version: string = VERSION) {
  return Number(version) >= 9 ? protocol?.body.question : undefined
}

/** The version of the check that wrote a verdict, from its receipt, so an old answer is marked as it was checked. */
export function versionOf(graph: Graph.Graph, verdict: string) {
  const artifact = graph.latest(verdict)?.revision
  if (artifact === undefined) return VERSION
  const step = graph
    .writers(ResearchRecord.refOf(artifact))
    .flatMap((entry) => (entry.revision.kind === "receipt" ? [entry.revision.body.step] : []))
    .find((item) => item.kind === "tool" && item.tool === TOOL)
  return step?.kind === "tool" ? step.version : VERSION
}

function numberFindings(
  store: Store.Reader,
  graph: Graph.Graph,
  input: Input,
  claims: Claims,
  counted: ReadonlyMap<number, readonly number[]>,
  protocol: ResearchRecord.Revision<"protocol">,
  version: Version,
): Draft[] {
  const question = questionFor(protocol, version)
  return input.sentences.flatMap((sentence, index) => {
    const claim = claims[index]
    const ref = claim === undefined ? undefined : ResearchRecord.refOf(claim)
    const missing = unbacked(store, graph, sentence.text, ref, input.asOfSeq, counted.get(index) ?? [], question)
    const links = ref === undefined ? [] : evidenceOf(graph, ref, input.asOfSeq)
    return missing.map((figure) => ({
      // The figure's value, so 67% and 0.67 are one finding; a claim-less sentence keys on its own words.
      key: `${claim?.objectId ?? `sentence-${Canonical.hexOf(Canonical.digest(sentence.text, graph.algorithm)).slice(0, 12)}`}:${figure.percent ? figure.value / 100 : figure.value}`,
      sentence: index + 1,
      detail:
        claim === undefined
          ? `"${figure.written}${figure.percent ? "%" : ""}" is stated with no claim, so nothing backs it`
          : `"${figure.written}${figure.percent ? "%" : ""}" is in no quote or computation result of claim ${claim.objectId}`,
      close:
        claim === undefined
          ? "cite the claim whose quote states it, or drop the number"
          : "use the figure the quote states, cite a quote or computation that states it, or drop the number",
      rests: ref === undefined ? [] : [ref, ...links.map(ResearchRecord.refOf)],
    }))
  })
}

// ---------------------------------------------------------------------------------------------------------------
// Misdescribed method

/** A sentence about the run itself: first person, "this review", or a claim-less passive about searching. */
function aboutRun(text: string, claim: ResearchRecord.Revision<"claim"> | undefined) {
  // "US" is a country, so only a lower-case "us" is the run.
  if (/\b(?:we|our|ourselves)\b/i.test(text) || /\bus\b/.test(text)) return true
  // "This review" may be a cited source's; "this answer" is the run's.
  if (/\bthis (?:answer|report|synthesis|search|run|summary)\b/i.test(text)) return true
  return (
    claim === undefined && /\b(?:was|were) (?:searched|screened|included|reviewed|identified|retrieved)\b/i.test(text)
  )
}

const METHOD = String.raw`(?:systematic(?:ally)?|scoping review|meta-?analy\w*|PRISMA)`
/** The run called systematic: "our systematic review", "we systematically searched", "this answer is a meta-analysis". */
const SYSTEMATIC = new RegExp(
  String.raw`\b(?:our|this (?:answer|report|synthesis|search|run|summary))\s+(?:\w+[\s-]+){0,2}${METHOD}|\bwe\s+(?:\w+\s+){0,3}(?:(?:a|an)\s+(?:\w+\s+)?)?${METHOD}|\b(?:is|was|as)\s+(?:a|an)\s+${METHOD}`,
  "i",
)
/** "We found no systematic review": a statement about the literature, not the run's method. */
const NEGATED = new RegExp(String.raw`\b(?:no|not|without|never|nor|any)\s+(?:\w+\s+){0,2}${METHOD}`, "i")
const NUMBER_WORDS = [
  "zero",
  "one",
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
  "nine",
  "ten",
  "eleven",
  "twelve",
  "thirteen",
  "fourteen",
  "fifteen",
  "sixteen",
  "seventeen",
  "eighteen",
  "nineteen",
  "twenty",
]
const COUNT = new RegExp(
  String.raw`\b(\d+|${NUMBER_WORDS.join("|")})\s+((?:(?:peer-reviewed|empirical|primary|eligible|relevant|included|unique|distinct|full-text|published|qualitative|quantitative|separate|different|additional|more|other)\s+){0,2})(stud(?:y|ies)|papers?|articles?|works?|sources?|trials?|reviews?|publications?|reports?|documents?)\b`,
  "gi",
)
/** A count of what the run itself found or read. Anything else in a sentence about the run counts a claim's sources. */
const RUN_COUNT =
  /\b(?:we|this (?:search|answer))\s+(?:\w+\s+){0,2}(?:found|identified|included|reviewed|read|added|searched|screened|retrieved|collected|located|examined|analy[sz]ed|drew on|draw on|used)\b/i
/**
 * Read over `spaced` text, whose whitespace runs are one character each (see `spaced`): `\s+` before and after the lazy
 * list rescans a long run of whitespace from every position in it.
 */
const SEARCHED =
  /\b(?:searched|searches? of|searching|queried|a query of|queries of)[ \n](.+?)(?=[ \n](?:for|with|using|on|in|to|from|between|which|that|and found|and identified|but)\b|[,.;:]|$)/gi
const PASSIVE = /((?:[A-Z][\w-]*\s?){1,4})\s+(?:was|were)\s+searched\b/g

/**
 * Version 7 on: the same opening, but the list runs past commas and dotted names ("ClinicalTrials.gov") to a
 * clause boundary. A comma ends it only before a new clause, which `CLAUSE` decides. A list never opens with a
 * preposition, so "searched in May" names no database.
 */
const SEARCHED_LIST =
  /\b(?:searched|searches? of|searching|queried|a query of|queries of)[ \n](?!(?:for|with|using|on|in|to|from|between)\b)(.+?)(?=[ \n](?:for|with|using|on|in|to|from|between|which|that|and found|and identified|but)\b|[;:]|\.(?=[ \n"')\]]|$)|$)/gi
/**
 * What may follow a comma that ends a list of databases: a new clause or a qualifier, never another database. Case
 * matters: a lower-case word ending in -ing or -ed ("limited to", "covering") is a participle, while "PubMed" is a name.
 */
const CLAUSE =
  /, ?(?=(?:(?:and|or) )?(?:[a-z]+(?:ing|ed)\b|\d|(?:then|but|yet|so|thus|hence|which|who|whose|where|when|while|whereas|after|before|since|because|although|though|as|if|unless|until|we|i|it|its|they|this|these|those|there|each|all|both|none|most|some|many|only|again|also|too|respectively|e\.g\.|i\.e\.|etc)\b))/
/**
 * Version 7 on: a passive list, "PubMed, Scopus and OpenAlex were searched". Each item is up to four capitalised words
 * (dots allowed, so "ClinicalTrials.gov"), joined by a comma, "and", "or" or the Oxford comma.
 */
const NAME = String.raw`[A-Z][\w.-]*(?: [A-Z][\w.-]*){0,3}`
const PASSIVE_LIST = new RegExp(String.raw`(?:^|[^\w.-])(${NAME}(?:(?: ?, ?(?:(?:and|or) )?| (?:and|or) )${NAME})*) $`)
const PASSIVE_VERB = / (?:was|were) searched\b/g
/** How far before "were searched" a passive list is read, so a long run of names costs a bounded scan. */
const PASSIVE_REACH = 240

/**
 * The databases a sentence says the run searched, as written. Version 6 and earlier cut each list at the first comma
 * or full stop, as they ran; version 7 on reads the whole list.
 */
export function searchedNames(text: string, version: Version = VERSION): string[] {
  const flat = spaced(text)
  if (Number(version) < 7)
    return [
      ...[...flat.matchAll(SEARCHED)].flatMap((match) => split(match[1])),
      ...[...flat.matchAll(PASSIVE)].flatMap((match) => split(match[1])),
    ]
  return [
    ...[...flat.matchAll(SEARCHED_LIST)].flatMap((match) => splitList(untilClause(match[1]))),
    ...[...flat.matchAll(PASSIVE_VERB)].flatMap((verb) => {
      const list = flat.slice(Math.max(0, verb.index - PASSIVE_REACH), verb.index + 1).match(PASSIVE_LIST)
      return list === null ? [] : splitList(list[1])
    }),
  ]
}

/** The list up to the first comma that opens a new clause: "PubMed, Scopus, limited to English" is PubMed and Scopus. */
function untilClause(list: string) {
  const at = list.search(CLAUSE)
  return at === -1 ? list : list.slice(0, at)
}
const LIBRARY = /\b(?:librar(?:y|ies)|collection|corpus|stored|held|texts|our sources|the sources|full texts?)\b/i

function methodFindings(
  graph: Graph.Graph,
  input: Input,
  protocol: ResearchRecord.Revision<"protocol">,
  claims: Claims,
  version: Version,
  // Given from version 7 on: the providers are read from the find receipts' stored outputs.
  providersFrom?: Store.Reader,
  /** Version 8: only a decision (include or exclude) screens a source, and a passing sentence names its judgments. */
  decided = false,
) {
  const at = input.asOfSeq
  const protocolRef = ResearchRecord.refOf(protocol)
  const receipts = inRun(graph, input.run, at).flatMap((revision) => (revision.kind === "receipt" ? [revision] : []))
  const ran = (tools: readonly string[]) =>
    receipts.filter(
      (receipt) => receipt.body.outcome.status === "ok" && toolsOf(receipt).some((tool) => tools.includes(tool)),
    )
  const added = addedIn(graph, input.run, at)
  const adds = ran(["library.add"]).map(ResearchRecord.refOf)
  const searches = ran(["library.find", "library.search", "library.grep"]).map(ResearchRecord.refOf)
  const tallies = providersFrom === undefined ? undefined : Searches.tally(providersFrom, receipts)
  const screened = inRun(graph, input.run, at).flatMap((revision) =>
    revision.kind === "judgment" &&
    revision.body.type === "screening" &&
    revision.body.protocol.objectId === protocol.objectId
      ? [{ ref: ResearchRecord.refOf(revision), source: revision.body.source.objectId, call: revision.body.call }]
      : [],
  )
  const heads = decided ? screeningHeads(graph, input.run, protocol.objectId, at) : new Map<string, ScreeningHead>()
  const headRefs = [...heads.values()].map(ResearchRecord.refOf).toSorted(Ref.compare)
  const findings: Draft[] = []
  const passed: { sentence: number; judgments: Ref.Exact[] }[] = []
  // The positions of counts the method check owns, so the number check does not read them again.
  const counted = new Map<number, number[]>()
  input.sentences.forEach((sentence, index) => {
    const claim = claims[index]
    if (!aboutRun(sentence.text, claim)) return
    const text = sentence.text
    const at1 = index + 1

    if (SYSTEMATIC.test(text) && !NEGATED.test(text)) {
      // Version 8 reads one head judgment per source (the rule the screening counts use); earlier versions read every
      // screening revision in the run, as they ran.
      const unscreened = decided
        ? added.filter((source) => {
            const head = heads.get(source)
            return head === undefined || head.body.call === "unsure"
          })
        : added.filter((source) => !screened.some((item) => item.source === source))
      const undecided = decided ? added.filter((source) => heads.get(source)?.body.call === "unsure").length : 0
      const included = decided ? added.filter((source) => heads.get(source)?.body.call === "include").length : 0
      const ok =
        protocol.body.criteria.length > 0 && added.length > 0 && unscreened.length === 0 && (!decided || included > 0)
      if (ok && decided)
        passed.push({
          sentence: at1,
          judgments: added
            .flatMap((source) => {
              const head = heads.get(source)
              return head === undefined ? [] : [ResearchRecord.refOf(head)]
            })
            .toSorted(Ref.compare),
        })
      if (!ok)
        findings.push({
          key: "systematic",
          sentence: at1,
          detail:
            protocol.body.criteria.length === 0
              ? "the answer calls the run systematic, but its protocol states no inclusion criteria"
              : added.length === 0
                ? "the answer calls the run systematic, but the run added no sources"
                : unscreened.length === 0
                  ? `the answer calls the run systematic, but screening included none of the ${added.length} sources it added`
                  : `the answer calls the run systematic, but ${unscreened.length} of the ${added.length} sources it added were never screened against the protocol${undecided === 0 ? "" : ` (${undecided} left unsure)`}`,
          close: "describe what the run did (a search and a reading of the sources it holds), not a systematic review",
          rests: [protocolRef, ...(decided ? headRefs : screened.map((item) => item.ref)), ...adds],
        })
    }

    const targets = searchedNames(text, version)
    for (const target of targets) {
      const name = target.replace(/^(?:the|our|its|their)\s+/i, "").trim()
      if (name === "") continue
      const lower = name.toLowerCase()
      const key = `searched:${lower.replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}`
      if (tallies !== undefined) {
        const provider = Searches.mentioned(name)
        const backing =
          provider !== undefined
            ? (tallies.find((item) => item.provider === provider)?.receipts ?? [])
            : LIBRARY.test(lower) || LIBRARY.test(target)
              ? ran(["library.search", "library.grep"])
              : /^[A-Z]/.test(name)
                ? []
                : ran(["library.find", "library.search", "library.grep"])
        if (backing.length > 0) continue
        const reached = tallies.map((item) => item.name)
        findings.push({
          key,
          sentence: at1,
          detail:
            provider !== undefined
              ? `the answer says the run searched ${Search.NAME[provider]}, but no receipt shows ${Search.NAME[provider]} answering a search of this run`
              : /^[A-Z]/.test(name)
                ? `the answer says the run searched ${name}, but no tool here searches it (library_find searches ${Search.PROVIDERS.map((each) => Search.NAME[each]).join(", ")}; library_search and library_grep the project's library)`
                : `the answer says the run searched ${name}, but the run has no such search receipt`,
          close: `name only the searches the run made: ${reached.length === 0 ? "" : `${reached.join(", ")} (library_find), or `}the library (library_search, library_grep)`,
          rests: [protocolRef, ...searches],
        })
        continue
      }
      const backing = /openalex/i.test(name)
        ? ran(["library.find"])
        : LIBRARY.test(lower) || LIBRARY.test(target)
          ? ran(["library.search", "library.grep"])
          : /^[A-Z]/.test(name)
            ? []
            : ran(["library.find", "library.search", "library.grep"])
      if (backing.length > 0) continue
      findings.push({
        key,
        sentence: at1,
        detail:
          /^[A-Z]/.test(name) && !/openalex/i.test(name)
            ? `the answer says the run searched ${name}, but no tool here searches it (OpenAlex and the project's library only)`
            : `the answer says the run searched ${name}, but the run has no such search receipt`,
        close:
          "name only the searches the run made: OpenAlex (library_find) or the library (library_search, library_grep)",
        rests: [protocolRef, ...searches],
      })
    }

    const runCount = RUN_COUNT.test(text)
    for (const match of text.matchAll(COUNT)) {
      const written = match[1].toLowerCase()
      const n = /^\d+$/.test(written) ? Number(written) : NUMBER_WORDS.indexOf(written)
      const noun = match[3].toLowerCase()
      counted.set(index, [...(counted.get(index) ?? []), match.index])
      const cited = claim === undefined ? undefined : sourcesOf(graph, ResearchRecord.refOf(claim), at).length
      const against = runCount || cited === undefined ? added.length : cited
      if (n === against) continue
      findings.push({
        key: `count:${n}:${noun.replace(/(?:ies|s)$/, "")}`,
        sentence: at1,
        detail:
          runCount || cited === undefined
            ? `the answer says ${match[0].trim()}, but the run added ${added.length} ${added.length === 1 ? "source" : "sources"}`
            : `the answer says ${match[0].trim()}, but claim ${claim!.objectId} cites ${cited} ${cited === 1 ? "source" : "sources"}`,
        close: "state the count the record shows, or drop it",
        rests: claim === undefined ? [protocolRef, ...adds] : [protocolRef, ResearchRecord.refOf(claim), ...adds],
      })
    }
  })
  // Version 8: a sentence resting on a source that screening excluded, or left unsure, cites what the protocol's
  // criteria did not admit. The judgment is the program's record, so the finding names it.
  if (decided)
    input.sentences.forEach((_, index) => {
      const claim = claims[index]
      if (claim === undefined) return
      for (const source of sourcesOf(graph, ResearchRecord.refOf(claim), at)) {
        const head = heads.get(source.objectId)
        if (head === undefined || head.body.call === "include") continue
        findings.push({
          key: `screened-out:${claim.objectId}:${source.objectId}`,
          sentence: index + 1,
          detail:
            head.body.call === "exclude"
              ? `the sentence rests on a source that screening excluded against the protocol (${head.body.reason})`
              : "the sentence rests on a source that screening left unsure against the protocol",
          close:
            head.body.call === "exclude"
              ? "drop the sentence, or screen the source again if the exclusion was wrong"
              : "screen the source (include or exclude) before the answer rests on it",
          rests: [protocolRef, ResearchRecord.refOf(head), ResearchRecord.refOf(claim)],
        })
      }
    })
  return { findings, counted, screened: passed }
}

/** Where a sentence about the run counts studies or sources: the method check reads those, not the number check. */
export function counts(text: string, claim: ResearchRecord.Revision<"claim"> | undefined) {
  return aboutRun(text, claim) ? [...text.matchAll(COUNT)].map((match) => match.index) : []
}

/**
 * Each run of whitespace as one character: a newline when the run holds a line break, which `.` does not cross, and a
 * space otherwise. The patterns read over it match as they would over the text, in linear time.
 */
function spaced(text: string) {
  return text.replace(/\s+/g, (run) => (/[\n\r\u2028\u2029]/.test(run) ? "\n" : " "))
}

/**
 * Version 7 on: split at a comma, "and", "or", "as well as", "&" or the Oxford comma (", and"), drop a leading
 * "both" or "either", so "both PubMed and Scopus" is two names, and a trailing note in brackets ("Embase (via Ovid)").
 */
function splitList(list: string) {
  return list
    .replace(/\s+/g, " ")
    .split(/ ?, ?(?:(?:and|or) )?| (?:and|or|as well as|&) /)
    .map((item) => item.replace(/^(?:both|either) /i, "").replace(/ ?\([^()]*\)$/, ""))
    .filter((item) => item.trim() !== "")
}

function split(list: string) {
  // Single spaces first, so the separators match in linear time (`\s*,\s*` is quadratic on a long run of whitespace).
  return list
    .replace(/\s+/g, " ")
    .split(/ ?, ?| and | or /)
    .filter((item) => item.trim() !== "")
}

// ---------------------------------------------------------------------------------------------------------------
// Thin evidence

/**
 * The evidence a thin-evidence judgment is about: a sub-question's claims in the run (or one claim that names no
 * sub-question) and the evidence that counts for them, as it stands at `asOfSeq`. A critic's judgment holds only while
 * it rests on exactly these revisions, so a new claim or new evidence on the sub-question asks for a new judgment.
 * Undefined when nothing supports the claims: there is no evidence to judge, and the tier says so already.
 */
export function thinGroup(
  graph: Graph.Graph,
  run: string,
  target: { readonly subquestion: string } | { readonly claim: ResearchRecord.Revision<"claim"> },
  asOfSeq: number,
  critic: string = Critic.pin(graph.algorithm).digest,
) {
  const protocol = protocolOf(graph, run, asOfSeq)
  if (protocol === undefined) return undefined
  const claims =
    "claim" in target
      ? [target.claim]
      : inRun(graph, run, asOfSeq).filter(
          (revision): revision is ResearchRecord.Revision<"claim"> =>
            revision.kind === "claim" &&
            subquestionOf(revision, protocol) === target.subquestion &&
            !Critic.wrote(graph, revision, critic),
        )
  const supports = claims.flatMap((claim) =>
    Tier.counting(graph, ResearchRecord.refOf(claim), asOfSeq).filter((link) => link.body.role === "supports"),
  )
  if (supports.length === 0) return undefined
  const rests = [
    ...new Map(
      [...claims, ...supports].map((revision) => [revision.revisionId, ResearchRecord.refOf(revision)]),
    ).values(),
  ].toSorted(Ref.compare)
  const key = "claim" in target ? `claim:${target.claim.objectId}` : `subquestion:${target.subquestion}`
  const subject = "claim" in target ? `claim ${target.claim.objectId}` : `sub-question ${target.subquestion}`
  return {
    key,
    subject,
    ...("subquestion" in target ? { subquestion: target.subquestion } : {}),
    protocol,
    claims,
    supports,
    rests,
    digest: Canonical.digest(rests, graph.algorithm),
    hint: hint(graph, supports),
  }
}

export type ThinGroup = NonNullable<ReturnType<typeof thinGroup>>

/** The group a claim belongs to: its sub-question's, or its own when it answers none or is the critic's objection. */
export function thinTarget(
  graph: Graph.Graph,
  claim: ResearchRecord.Revision<"claim">,
  protocol: ResearchRecord.Revision<"protocol">,
  critic: string = Critic.pin(graph.algorithm).digest,
): Parameters<typeof thinGroup>[2] {
  const subquestion = subquestionOf(claim, protocol)
  return subquestion === undefined || Critic.wrote(graph, claim, critic) ? { claim } : { subquestion }
}

/**
 * Every group of evidence in the run the critic owes a thin-evidence judgment, with the state of its judgment: each
 * sub-question a claim answers, and each claim that answers none. `open` is what still blocks an answer.
 */
export function thinGroups(graph: Graph.Graph, run: string, asOfSeq: number = graph.lastSeq) {
  const protocol = protocolOf(graph, run, asOfSeq)
  if (protocol === undefined) return []
  const targets = new Map<string, Parameters<typeof thinGroup>[2]>()
  for (const revision of inRun(graph, run, asOfSeq)) {
    if (revision.kind !== "claim" || Critic.wrote(graph, revision)) continue
    const target = thinTarget(graph, revision, protocol)
    targets.set("claim" in target ? `claim:${revision.objectId}` : `subquestion:${target.subquestion}`, target)
  }
  return [...targets.values()].flatMap((target) => {
    const group = thinGroup(graph, run, target, asOfSeq)
    if (group === undefined) return []
    const judgment = thinJudgment(graph, run, group, asOfSeq)
    const gap = judgment?.body.verdict === "fail" ? disclosingGap(graph, run, group, asOfSeq) : undefined
    return [{ ...group, judgment, gap }]
  })
}

/** The critic's latest judgment on whether a group's evidence is enough, if it rests on the group as it stands. */
export function thinJudgment(
  graph: Graph.Graph,
  run: string,
  group: ThinGroup,
  asOfSeq: number,
  critic: string = Critic.pin(graph.algorithm).digest,
) {
  return judgmentsOn(graph, run, group, asOfSeq, critic).at(-1)
}

function judgmentsOn(graph: Graph.Graph, run: string, group: ThinGroup, asOfSeq: number, critic: string) {
  return inRun(graph, run, asOfSeq).filter(
    (
      revision,
    ): revision is ResearchRecord.Revision<"judgment"> & {
      body: Extract<ResearchRecord.Body<"judgment">, { type: "integrity" }>
    } =>
      revision.kind === "judgment" &&
      revision.body.type === "integrity" &&
      revision.body.mode === THIN &&
      Canonical.digest(revision.body.rests, graph.algorithm) === group.digest &&
      Critic.wrote(graph, revision, critic),
  )
}

/**
 * A gap on the group's sub-question that discloses evidence the critic judged thin: recorded after the first such
 * judgment on the evidence as it stands, naming this run's later search of OpenAlex or a fetch, a search for better.
 */
export function disclosingGap(
  graph: Graph.Graph,
  run: string,
  group: ThinGroup,
  asOfSeq: number,
  critic: string = Critic.pin(graph.algorithm).digest,
) {
  const subquestion = group.subquestion
  if (subquestion === undefined) return undefined
  const fail = judgmentsOn(graph, run, group, asOfSeq, critic).find((item) => item.body.verdict === "fail")
  if (fail === undefined) return undefined
  const judgedAt = graph.entry(ResearchRecord.refOf(fail)).seq
  return inRun(graph, run, asOfSeq).findLast(
    (item): item is ResearchRecord.Revision<"judgment"> =>
      item.kind === "judgment" &&
      item.body.type === "gap" &&
      item.body.subquestion === subquestion &&
      item.body.protocol.objectId === group.protocol.objectId &&
      graph.entry(ResearchRecord.refOf(item)).seq > judgedAt &&
      item.body.searched.some((ref) => {
        const receipt = graph.get(ref, "receipt")
        return (
          receipt.context !== "none" &&
          receipt.context.run === run &&
          graph.entry(ref).seq > judgedAt &&
          toolsOf(receipt).some((tool) => tool === "library.find" || tool === "library.add")
        )
      }),
  )
}

/** What the record can say about a group's evidence without judging it: what the critic weighs, not a verdict. */
function hint(graph: Graph.Graph, supports: readonly ResearchRecord.Revision<"evidence">[]) {
  const sources = new Set<string>()
  let abstracts = 0
  let secondary = 0
  const computed = supports.filter((link) => link.body.basis.kind !== "quote").length
  for (const link of supports)
    for (const item of fragmentsOf(graph, link)) {
      const representation = graph.get(item.fragment.body.representation, "representation")
      sources.add(graph.get(representation.body.copy, "copy").body.source.objectId)
      if (item.secondary) secondary++
      else if (abstractOnly(graph, item.fragment)) abstracts++
    }
  const quoted = supports.length - computed
  return [
    `${quoted} supporting ${quoted === 1 ? "quote" : "quotes"}${computed === 0 ? "" : ` and ${computed} ${computed === 1 ? "computation" : "computations"}`} from ${sources.size} ${sources.size === 1 ? "source" : "sources"}`,
    ...(abstracts === 0 ? [] : [`${abstracts} quoted from an abstract only`]),
    ...(secondary === 0 ? [] : [`${secondary} a secondary citation`]),
  ].join(", ")
}

function subquestionOf(claim: ResearchRecord.Revision<"claim">, protocol: ResearchRecord.Revision<"protocol">) {
  return claim.body.addresses !== "none" && claim.body.addresses.protocol.objectId === protocol.objectId
    ? claim.body.addresses.subquestion
    : undefined
}

function thinFindings(
  graph: Graph.Graph,
  input: Input,
  protocol: ResearchRecord.Revision<"protocol">,
  claims: Claims,
  critic: string,
) {
  const at = input.asOfSeq
  // Each sub-question the draft answers, judged as a whole: the run's claims on it, not only the ones the draft cites.
  const targets = new Map<string, { target: Parameters<typeof thinGroup>[2]; first: number }>()
  claims.forEach((claim, index) => {
    if (claim === undefined) return
    const target = thinTarget(graph, claim, protocol, critic)
    const key = "claim" in target ? `claim:${claim.objectId}` : `subquestion:${target.subquestion}`
    if (!targets.has(key)) targets.set(key, { target, first: index + 1 })
  })
  const findings: Draft[] = []
  const disclosed: Verdict["disclosed"][number][] = []
  const judged: NonNullable<Verdict["judged"]>[number][] = []
  const required = Harness.of(protocol) === "current"
  for (const { target, first } of targets.values()) {
    const group = thinGroup(graph, input.run, target, at, critic)
    if (group === undefined) continue
    const judgment = thinJudgment(graph, input.run, group, at, critic)
    if (judgment?.body.verdict === "pass") {
      judged.push({
        key: group.key,
        detail: `the critic judged the evidence on ${group.subject} enough: ${judgment.body.reason}`,
        judgment: ResearchRecord.refOf(judgment),
      })
      continue
    }
    if (judgment === undefined) {
      const detail = `the critic has not judged whether the evidence on ${group.subject} is enough as it now stands (${group.hint})`
      if (!required) {
        disclosed.push({
          key: group.key,
          detail: `this run did not require a critic, and none judged whether the evidence on ${group.subject} is enough (${group.hint})`,
          by: "not-required",
        })
        continue
      }
      if (input.budgetOver) {
        disclosed.push({ key: group.key, detail, by: "budget" })
        continue
      }
      findings.push({
        key: group.key,
        sentence: first,
        detail,
        close: `send the critic with ${group.subject} and its claims; it judges whether the evidence is enough with evidence_thin`,
        rests: group.rests,
      })
      continue
    }
    const detail = `the critic judged the evidence on ${group.subject} thin: ${judgment.body.reason}`
    const gap = disclosingGap(graph, input.run, group, at, critic)
    if (gap !== undefined) {
      disclosed.push({ key: group.key, detail, by: ResearchRecord.refOf(gap) })
      continue
    }
    if (input.budgetOver) {
      disclosed.push({ key: group.key, detail, by: "budget" })
      continue
    }
    findings.push({
      key: group.key,
      sentence: first,
      detail,
      close: THIN_CLOSE,
      rests: [...group.rests, ResearchRecord.refOf(judgment)],
    })
  }
  return { findings, disclosed, judged }
}

/** How evidence the critic judged thin is closed. */
export const THIN_CLOSE =
  "find and quote stronger evidence (the full text, the primary source, further studies) and send the critic to judge it again, or record a gap on the sub-question naming the OpenAlex search or fetch that failed to find it"

function ruleThinFindings(
  graph: Graph.Graph,
  input: Input,
  protocol: ResearchRecord.Revision<"protocol">,
  claims: Claims,
) {
  const at = input.asOfSeq
  const groups = new Map<string, { subquestion?: string; claims: ResearchRecord.Revision<"claim">[]; first: number }>()
  claims.forEach((claim, index) => {
    if (claim === undefined) return
    const subquestion =
      claim.body.addresses !== "none" && claim.body.addresses.protocol.objectId === protocol.objectId
        ? claim.body.addresses.subquestion
        : undefined
    const key = subquestion === undefined ? `claim:${claim.objectId}` : `subquestion:${subquestion}`
    const group = groups.get(key) ?? {
      ...(subquestion === undefined ? {} : { subquestion }),
      claims: [],
      first: index + 1,
    }
    if (!group.claims.some((item) => item.revisionId === claim.revisionId)) group.claims.push(claim)
    groups.set(key, group)
  })
  const gaps = inRun(graph, input.run, at).flatMap((revision) =>
    revision.kind === "judgment" && revision.body.type === "gap" ? [revision] : [],
  )
  const findings: Draft[] = []
  const disclosed: Verdict["disclosed"][number][] = []
  for (const [key, group] of groups) {
    const supports = group.claims.flatMap((claim) =>
      Tier.counting(graph, ResearchRecord.refOf(claim), at).filter((link) => link.body.role === "supports"),
    )
    // Evidence that reads no text (a computation over typed numbers) neither thins nor thickens: its tier shows that.
    const reading = supports.filter((link) => fragmentsOf(graph, link).length > 0)
    if (reading.length === 0 || !reading.every((link) => thinRule(graph, link))) continue
    const kinds = new Set(reading.flatMap((link) => thinKinds(graph, link)))
    const what = [...kinds].join(" and ")
    const latest = Math.max(...reading.map((link) => graph.entry(ResearchRecord.refOf(link)).seq))
    // A gap recorded after the evidence, naming a search of OpenAlex or a fetch, discloses that no better text was found.
    const gap = gaps.findLast(
      (item) =>
        item.body.type === "gap" &&
        group.subquestion !== undefined &&
        item.body.subquestion === group.subquestion &&
        item.body.protocol.objectId === protocol.objectId &&
        graph.entry(ResearchRecord.refOf(item)).seq > latest &&
        // The search or fetch it names is this run's, made after the thin evidence: a search for something better.
        item.body.searched.some((ref) => {
          const receipt = graph.get(ref, "receipt")
          return (
            receipt.context !== "none" &&
            receipt.context.run === input.run &&
            graph.entry(ref).seq > latest &&
            toolsOf(receipt).some((tool) => tool === "library.find" || tool === "library.add")
          )
        }),
    )
    const subject =
      group.subquestion === undefined ? `claim ${group.claims[0].objectId}` : `sub-question ${group.subquestion}`
    const detail = `${subject} rests only on ${what} evidence`
    if (gap !== undefined) {
      disclosed.push({ key, detail, by: ResearchRecord.refOf(gap) })
      continue
    }
    if (input.budgetOver) {
      disclosed.push({ key, detail, by: "budget" })
      continue
    }
    findings.push({
      key,
      sentence: group.first,
      detail,
      close:
        "find and quote the full text or the primary source, or record a gap on the sub-question naming the OpenAlex search or fetch that failed to find it",
      rests: [...group.claims.map(ResearchRecord.refOf), ...reading.map(ResearchRecord.refOf)],
    })
  }
  return { findings, disclosed }
}

/** True when every text the evidence reads is an abstract or a secondary citation. */
function thinRule(graph: Graph.Graph, link: ResearchRecord.Revision<"evidence">) {
  return fragmentsOf(graph, link).every((item) => item.secondary || abstractOnly(graph, item.fragment))
}

function thinKinds(graph: Graph.Graph, link: ResearchRecord.Revision<"evidence">) {
  return fragmentsOf(graph, link).map((item) => (abstractOnly(graph, item.fragment) ? "abstract-only" : "secondary"))
}

// ---------------------------------------------------------------------------------------------------------------
// Unsupported claims (version 3)

/**
 * A sentence citing a claim of tier `unsupported` is a finding: the answer would cite as support a claim that no quote
 * this run was shown, verified and left standing supports. That is a claim whose evidence only qualifies or challenges
 * it, cites a quote that fails verification or that its session never cut, or rests on a computation that does not
 * replay, or evidence a ruling upheld a challenge to. The tier is derived at the draft's fence, as replay derives it.
 * Not disclosable by budget: it is a misstatement, not thin evidence. One finding per claim, at its first sentence.
 */
function unsupportedFindings(store: Store.Reader, graph: Graph.Graph, input: Input, claims: Claims) {
  const at = input.asOfSeq
  const known = facts(store, graph)
  const findings: Draft[] = []
  const seen = new Set<string>()
  claims.forEach((claim, index) => {
    // One finding per claim, at the first sentence citing it.
    if (claim === undefined || seen.has(claim.objectId)) return
    seen.add(claim.objectId)
    const ref = ResearchRecord.refOf(claim)
    if (Tier.derive({ graph, claim: ref, asOfSeq: at, facts: known }).tier !== "unsupported") return
    const evidence = Tier.counting(graph, ref, at)
    const roles = [...new Set(evidence.map((link) => link.body.role))]
    findings.push({
      key: `unsupported:${claim.objectId}`,
      sentence: index + 1,
      detail: `claim ${claim.objectId} ("${claim.body.text}") is unsupported: ${
        roles.length === 0
          ? "it has no standing evidence"
          : roles.includes("supports")
            ? "its supporting evidence does not hold (a quote that fails verification or was never shown to its session, or a computation that does not replay)"
            : `its evidence only ${roles.join(" and ")} it`
      }`,
      close:
        "cite a claim whose quotes support what the sentence says, such as one stating what the sources do find, or leave the sentence without a claim so the answer marks it unsupported",
      rests: [ref, ...evidence.map(ResearchRecord.refOf)],
    })
  })
  return findings
}

// ---------------------------------------------------------------------------------------------------------------
// Attribution (version 5)

/**
 * A sentence that names an author or a year as a citation ("Ranehill et al. (2015)", "(Western, 2011)") is held to
 * the stored metadata of the sources its claim's quotes come from: each name must be an author of one of them, and a
 * year given with the first name must be within three years of that source's. A source with no stored authors leaves the
 * citation unchecked, and a sentence with no claim is left to the answer, which already marks it unsupported.
 *
 * The finding's key names the claim and the citation as written, so it survives a redraft of the rest of the
 * sentence, and it rests on the claim and its evidence: new evidence on the claim reopens an acceptance.
 */
function attributionFindings(graph: Graph.Graph, input: Input, claims: Claims, reported: boolean) {
  const at = input.asOfSeq
  const citedBy = claims.map((claim) =>
    claim === undefined
      ? []
      : sourcesOf(graph, ResearchRecord.refOf(claim), at).map((source) =>
          Attribution.cited(graph, ResearchRecord.refOf(source), at),
        ),
  )
  // Read only when a sentence makes a citation: every source the library holds at the fence.
  let library: Attribution.Cited[] | undefined
  const held = () =>
    (library ??= graph
      .ofKind("source")
      .filter((entry) => entry.seq <= at && graph.isHead(entry, at))
      .map((entry) => Attribution.cited(graph, ResearchRecord.refOf(entry.revision), at)))
  // Version 6: whether each sentence says its finding is reported. A follow-on sentence with no such words of its own
  // ("Taylor et al.'s separate pooling found…" after "Taylor et al., as reported in an umbrella review, …") takes the
  // sentence before it at its word when both rest on the same claim or a common source.
  const sourceIds = claims.map((claim) =>
    claim === undefined
      ? new Set<string>()
      : new Set(sourcesOf(graph, ResearchRecord.refOf(claim), at).map((source) => source.objectId)),
  )
  const hedged = input.sentences.reduce<boolean[]>((done, sentence, index) => {
    const own = Attribution.reports(sentence.text)
    const previous = index > 0 && done[index - 1] === true
    const same =
      index > 0 &&
      claims[index] !== undefined &&
      (claims[index]!.objectId === claims[index - 1]?.objectId ||
        [...sourceIds[index]!].some((id) => sourceIds[index - 1]!.has(id)))
    return [...done, own || (previous && same)]
  }, [])
  return input.sentences.flatMap((sentence, index): Draft[] => {
    const claim = claims[index]
    // A sentence with no claim is already shown as unsupported in the answer.
    if (claim === undefined) return []
    const found = Attribution.mentions(sentence.text)
    if (found.length === 0) return []
    const ref = ResearchRecord.refOf(claim)
    const evidence = evidenceOf(graph, ref, at)
    const cited = citedBy[index]!
    const context = {
      sentence: sentence.text,
      quoted: evidence
        .flatMap((link) => fragmentsOf(graph, link).map((item) => item.fragment.body.selector.quote))
        .join(" "),
      elsewhere: citedBy.filter((_, other) => other !== index).flat(),
      library: held,
      reported: reported && hedged[index] === true,
    }
    return found.flatMap((mention) => {
      const problem = Attribution.problem(mention, cited, context)
      if (problem === undefined) return []
      const sources = cited.map(Attribution.describe).join("; ")
      // Version 6 says whose words the quote is and how to credit them, so the writer can mend the sentence rather than
      // drop the finding (a writer dropped Ranehill from the answer altogether).
      const reporter = cited.map(Attribution.short).join(" and ")
      const repair =
        !reported || problem.kind !== "author"
          ? undefined
          : problem.quoted
            ? `${problem.name}'s finding reaches the record only through ${reporter}, which the quote is from, and the sentence presents it as cited directly`
            : `the quoted words are ${reporter}'s, and they do not name ${problem.name}`
      return [
        {
          key: `attribution:${claim.objectId}:${Attribution.key(mention)}`,
          sentence: index + 1,
          detail:
            problem.kind === "author"
              ? `the sentence names ${mention.written}, but ${problem.name} wrote none of the sources its claim quotes: ${sources}${repair === undefined ? "" : `; ${repair}`}`
              : `the sentence dates ${problem.name}'s work to ${mention.year}, but the source its claim quotes is from ${problem.years.join(" or ")}: ${sources}`,
          close:
            repair === undefined || problem.kind !== "author"
              ? 'name the authors and year of the source the quote comes from, or drop the name; if that source reports another study, say so ("Smith (2024), citing Ranehill et al. (2015)"), or rest the sentence on a claim that quotes the named work itself'
              : problem.quoted
                ? `say that it is reported: "${mention.written}, as reported by ${reporter}, …", or rest the sentence on a claim that quotes ${problem.name}'s own work`
                : `credit the words to ${reporter} ("${reporter} describe…"); name ${problem.name} only in a sentence whose quote names them, or one resting on a claim that quotes ${problem.name}'s own work`,
          rests: [ref, ...evidence.map(ResearchRecord.refOf)],
        },
      ]
    })
  })
}

// ---------------------------------------------------------------------------------------------------------------
// Source standing

/**
 * A claim citing a retracted source, one under an expression of concern, one only OpenAlex flags as retracted, or one
 * with a notice the rules cannot settle is a finding: the researcher drops the claim, cites another source, or accepts
 * it (a sentence about the retraction itself). A corrected source is disclosed. A source never looked up, or with no
 * notice, is neither: missing data is never a failing grade.
 *
 * The finding's key names the claim, the source and the notices, and it rests on the claim alone: a re-check that
 * finds the same notices keeps an acceptance, a new notice reopens it, and a source revised for another reason (a DOI
 * confirmed later) does not.
 */
function standingFindings(store: Store.Reader, graph: Graph.Graph, input: Input, claims: Claims) {
  const at = input.asOfSeq
  const read = new Map<string, Standing.Read>()
  const standingOf = (source: string) =>
    read.get(source) ?? read.set(source, Standing.read(store, graph, source, at)).get(source)!
  const findings: Draft[] = []
  const disclosed: Verdict["disclosed"][number][] = []
  claims.forEach((claim, index) => {
    if (claim === undefined) return
    const ref = ResearchRecord.refOf(claim)
    for (const source of sourcesOf(graph, ref, at)) {
      const standing = standingOf(source.objectId)
      const key = `standing:${claim.objectId}:${source.objectId}:${standing.key}`
      const detail = `claim ${claim.objectId} cites source ${source.objectId}${standing.doi === undefined ? "" : ` (${standing.doi})`}, which is ${Standing.describe(standing)}`
      if (Standing.BLOCKING.includes(standing.status))
        findings.push({
          key,
          sentence: index + 1,
          detail,
          close:
            "drop the claim or support it from another source; if the sentence is about the notice itself, the researcher can accept it",
          rests: [ref],
        })
      else if (Standing.DISCLOSED.includes(standing.status) && standing.notices[0] !== undefined)
        disclosed.push({ key, detail, by: standing.notices[0].origin })
    }
  })
  return {
    findings,
    // One per disclosure: a corrected source cited by two sentences of one claim is disclosed once.
    disclosed: [...new Map(disclosed.map((item) => [item.key, item])).values()],
    read: [...read.values()]
      .map((item) => ({
        source: item.source,
        status: item.status,
        key: item.key,
        detail: Standing.describe(item),
        read: item.read,
      }))
      .toSorted((a, b) => a.source.localeCompare(b.source)),
  }
}

/**
 * The standing of every source the run's claims cite, at the record's head, for `research_status`: the sources with a
 * notice, each with the claims that cite it, and how many cited sources were never looked up.
 */
export function standing(store: Store.Reader, graph: Graph.Graph, run: string) {
  const at = graph.lastSeq
  const citing = new Map<string, string[]>()
  for (const revision of inRun(graph, run, at)) {
    if (revision.kind !== "claim") continue
    for (const source of sourcesOf(graph, ResearchRecord.refOf(revision), at))
      citing.set(source.objectId, [...(citing.get(source.objectId) ?? []), revision.objectId])
  }
  const read = [...citing.keys()].map((source) => Standing.read(store, graph, source, at))
  return {
    flagged: read
      .filter((item) => Standing.BLOCKING.includes(item.status) || Standing.DISCLOSED.includes(item.status))
      .map((item) => ({
        source: item.source,
        ...(item.doi === undefined ? {} : { doi: item.doi }),
        status: item.status,
        detail: Standing.describe(item),
        claims: citing.get(item.source) ?? [],
      })),
    unchecked: read.filter((item) => item.status === "unchecked").map((item) => item.source),
    // A DOI given for a copy that its check could not confirm may name another work: every claim quoting the source
    // carries the `doi-unverified` flag until a later add confirms one.
    unconfirmed: [...citing.entries()].flatMap(([source, claims]) => {
      const head = graph.latest(source, at)?.revision
      if (head?.kind !== "source") return []
      const doi = head.body.identifiers.find((each) => each.scheme === Tier.DOI_UNVERIFIED)
      return doi === undefined ? [] : [{ source, doi: doi.value, claims }]
    }),
  }
}

/** The fragments a piece of evidence reads: its quotes', or the ones its computation's artifact names. */
export function fragmentsOf(graph: Graph.Graph, link: ResearchRecord.Revision<"evidence">) {
  if (link.body.basis.kind === "quote")
    return link.body.basis.cited.map((cited) => ({
      fragment: graph.get(cited.fragment, "fragment"),
      secondary: cited.secondary !== "no",
    }))
  return graph.get(link.body.basis.output, "artifact").body.inputs.flatMap((ref) => {
    const revision = graph.get(ref)
    return revision.kind === "fragment" ? [{ fragment: revision, secondary: false }] : []
  })
}

function abstractOnly(graph: Graph.Graph, fragment: ResearchRecord.Revision<"fragment">) {
  const representation = graph.get(fragment.body.representation, "representation")
  return graph.get(representation.body.copy, "copy").body.content === "abstract"
}

// ---------------------------------------------------------------------------------------------------------------
// Record reads, all fenced at the check's sequence

function inRun(graph: Graph.Graph, run: string, asOfSeq: number) {
  return graph
    .inRun(run)
    .filter((entry) => entry.seq <= asOfSeq && graph.isHead(entry, asOfSeq))
    .map((entry) => entry.revision)
}

/** The run's protocol at the fence: the newest protocol revision written under it. */
export function protocolAt(graph: Graph.Graph, run: string, asOfSeq: number) {
  return protocolOf(graph, run, asOfSeq)
}

function protocolOf(graph: Graph.Graph, run: string, asOfSeq: number) {
  return inRun(graph, run, asOfSeq).findLast(
    (revision): revision is ResearchRecord.Revision<"protocol"> => revision.kind === "protocol",
  )
}

function evidenceOf(graph: Graph.Graph, claim: Ref.Exact, asOfSeq: number) {
  return Tier.referring(graph, claim.objectId, asOfSeq).filter(
    (revision): revision is ResearchRecord.Revision<"evidence"> =>
      revision.kind === "evidence" && Ref.equals(revision.body.claim, claim),
  )
}

/** The distinct sources a claim's evidence reads, at the fence; with `role`, only that role's evidence. */
export function sourcesOf(graph: Graph.Graph, claim: Ref.Exact, asOfSeq: number, role?: string) {
  const found = new Map<string, ResearchRecord.Revision<"source">>()
  for (const link of evidenceOf(graph, claim, asOfSeq).filter((item) => role === undefined || item.body.role === role))
    for (const item of fragmentsOf(graph, link)) {
      const representation = graph.get(item.fragment.body.representation, "representation")
      const source = graph.get(graph.get(representation.body.copy, "copy").body.source, "source")
      found.set(source.objectId, source)
    }
  return [...found.values()]
}

export type ScreeningHead = ResearchRecord.Revision<"judgment"> & {
  readonly body: Extract<ResearchRecord.Body<"judgment">, { type: "screening" }>
}

/** The head screening judgment on each source under the protocol, in the run, at the fence; keyed by source id. */
export function screeningHeads(graph: Graph.Graph, run: string, protocol: string, asOfSeq: number) {
  const found = new Map<string, ScreeningHead>()
  for (const entry of graph.inRun(run)) {
    if (entry.seq > asOfSeq || !graph.isHead(entry, asOfSeq)) continue
    const revision = entry.revision
    if (revision.kind !== "judgment" || revision.body.type !== "screening") continue
    if (revision.body.protocol.objectId !== protocol) continue
    found.set(revision.body.source.objectId, revision as ScreeningHead)
  }
  return found
}

/** The source objects `library.add` wrote in the run: what screening has to cover. */
export function addedIn(graph: Graph.Graph, run: string, asOfSeq: number) {
  const ids = new Set<string>()
  for (const revision of inRun(graph, run, asOfSeq)) {
    if (revision.kind !== "receipt" || revision.body.outcome.status !== "ok") continue
    if (!toolsOf(revision).includes("library.add")) continue
    for (const ref of revision.body.written) if (graph.get(ref).kind === "source") ids.add(ref.objectId)
  }
  return [...ids]
}

/** The tools a receipt ran: its own, or each one a script called. */
function toolsOf(receipt: ResearchRecord.Revision<"receipt">) {
  const step = receipt.body.step
  if (step.kind === "tool") return [step.tool]
  if (step.kind === "script") return step.calls.map((call) => call.tool)
  return []
}

/** The standing, attested acceptances of findings in this protocol's run. */
function acceptances(graph: Graph.Graph, protocol: ResearchRecord.Revision<"protocol">, asOfSeq: number) {
  return Tier.attested(graph, asOfSeq).flatMap((revision) =>
    revision.body.type === "integrity-acceptance" && revision.body.protocol.objectId === protocol.objectId
      ? [
          revision as ResearchRecord.Revision<"decision"> & {
            body: Extract<ResearchRecord.Body<"decision">, { type: "integrity-acceptance" }>
          },
        ]
      : [],
  )
}

/** A computation's recorded result, read from its stored file; undefined when it cannot be read. */
function resultOf(store: Store.Reader, graph: Graph.Graph, run: Ref.Exact) {
  const step = graph.get(run, "receipt").body.step
  if (step.kind !== "script" || step.result === "none") return undefined
  try {
    return new TextDecoder().decode(store.readBlob(step.result.digest as Canonical.Digest))
  } catch {
    return undefined
  }
}
