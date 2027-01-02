export * as Single from "./single.js"

import { Canonical, Graph, Ref, ResearchRecord, Tier } from "@opencode/research-record"
import { Receipt, Standing } from "@opencode/research-library"
import type { Store } from "@opencode/research-store"
import { Absent } from "./absent.js"
import { Critic } from "./critic.js"
import { Integrity } from "./integrity.js"
import type { Unused } from "./unused.js"

/**
 * A fact with one good quote is reported as resting on one source. It is never dropped, or called missing, for want of
 * a second.
 *
 * "Does the quote answer the question?" and "is the evidence enough?" are two questions, and one verdict used to answer
 * both: a sub-question judged thin blocked its answer until a gap was recorded, so a fact the run had quoted ended up
 * reported as not found. Now the critic answers the first on its own, claim by claim (`ANSWERS`). Where it says yes and
 * nothing contradicts the claim, a thin verdict no longer blocks the answer. It becomes a limit the program prints after
 * the sentence, and a draft that withholds the claim is sent back.
 *
 * Only the second question is softened. A claim the critic did not say answers its sub-question, one a quote challenges,
 * and a sub-question with no claim are treated as before, and so is evidence the critic has not judged.
 *
 * The integrity check is not changed and still records the thin verdict as a finding. This check says which of those
 * findings it answers (`excused`). It refuses `DRAFTS` drafts of a run at most, one past the wrap-up, and then lets the
 * answer through with what it withholds printed. No model is asked here: it takes the critic's word that a quote
 * answers the question, and cannot tell a wrong one from a right one.
 */

export const TOOL = "research.single-source"
/**
 * Version 2 finds a claim's figure in a sentence that writes it another way ("1.2 million" for 1,200,000), or rounds it
 * (`Integrity.gives`). Version 1 compared digits alone; its receipts replay as version 1.
 */
export const VERSION = "2"
export const VERSIONS = ["1", "2"] as const
export type Version = (typeof VERSIONS)[number]
export const SCHEMA = "research-single-source@1"
export const TRANSFORMATION = "research.single-source@1"
/** The words a refusal opens with, so that refusals can be told from other failed calls. */
export const REFUSED = "fact-withheld"
/** The mode of the critic's judgment on whether one claim's quotes answer its sub-question. */
export const ANSWERS = "answers-question"
/** How many of a run's drafts are refused for this. */
export const DRAFTS = 2

type Claim = ResearchRecord.Revision<"claim">

/** A claim that answers its sub-question on evidence the critic judged thin, and that nothing contradicts. */
export interface Fact {
  readonly claim: Ref.Exact
  readonly text: string
  readonly subquestion: string
  /** How many distinct sources its supporting quotes come from. */
  readonly sources: number
  /** True when a quote narrows the claim in scope or strength (`qualifies`): the answer states it and says so. */
  readonly narrowed: boolean
  /** What the answer says of it: the thin verdict as a stated limit, and that a quote narrows it. */
  readonly limit: string
  /** The critic's two judgments: that its quotes answer the sub-question, and that the evidence is thin. */
  readonly answers: Ref.Exact
  readonly thin: Ref.Exact
}

export interface Input {
  readonly run: string
  readonly asOfSeq: number
  readonly sentences: readonly {
    readonly text: string
    readonly claim: Ref.Exact | "none"
    readonly gap: Ref.Exact | "none"
  }[]
  readonly leftOut: readonly Unused.LeftOut[]
  /** The run was past its wrap-up point: one draft is refused at most. */
  readonly over: boolean
  /** Too little of the budget is left for the writer to compose again: nothing is refused. */
  readonly last: boolean
  /** The critic's pin in the build that ran the check: only its judgments count. */
  readonly critic: string
}

export interface Finding {
  readonly claim: Ref.Exact
  readonly text: string
  readonly limit: string
  /**
   * `left out`: no sentence rests on the claim. `not established`: a sentence on it says so. `called missing`: another
   * sentence or a gap says the library lacks it. `no figure`: its sentences give none of the figures it states.
   */
  readonly how: "left out" | "not established" | "called missing" | "no figure"
  /** The sentence, numbered from 1; 0 when the claim is left out. */
  readonly sentence: number
  readonly words: string
  readonly status: "refused" | "unresolved"
}

export interface Output {
  readonly schema: typeof SCHEMA
  readonly run: string
  readonly facts: readonly Fact[]
  readonly findings: readonly Finding[]
  /** The integrity check's thin-evidence findings this answers, by key. */
  readonly excused: readonly string[]
  /** Claims the draft cites that keep their sub-question's thin verdict blocking, though another claim answers it. */
  readonly blocking: readonly { readonly subquestion: string; readonly claims: readonly string[] }[]
  /** Recorded gaps that say a stated fact is missing, so that the answer can say where it is stated. */
  readonly gaps: readonly { readonly subquestion: string; readonly missing: string; readonly claim: Ref.Exact }[]
}

// ---------------------------------------------------------------------------------------------------------------
// The critic's judgment on one claim

/** What a judgment on a claim rests on: the claim and what supports it. New support asks for a new judgment. */
export function restsOf(graph: Graph.Graph, claim: Claim, at = graph.lastSeq) {
  return [claim, ...supports(graph, claim, at)].map((revision) => ResearchRecord.refOf(revision)).toSorted(Ref.compare)
}

const supports = (graph: Graph.Graph, claim: Claim, at: number) =>
  Tier.counting(graph, ResearchRecord.refOf(claim), at).filter((link) => link.body.role === "supports")

/** True when a quote contradicts the claim, whoever attached it. One that only narrows it is a limit, not a dispute. */
const disputed = (graph: Graph.Graph, claim: Claim, at: number) => has(graph, claim, at, "challenges")
const has = (graph: Graph.Graph, claim: Claim, at: number, role: "challenges" | "qualifies") =>
  Tier.counting(graph, ResearchRecord.refOf(claim), at).some((link) => link.body.role === role)

/** The critic's latest word on whether the claim's quotes answer its sub-question, over its support as it stands. */
function answering(graph: Graph.Graph, run: string, claim: Claim, at: number, critic: string) {
  const digest = Canonical.digest(restsOf(graph, claim, at), graph.algorithm)
  const found = graph
    .inRun(run)
    .filter((entry) => entry.seq <= at && graph.isHead(entry, at))
    .map((entry) => entry.revision)
    .findLast(
      (revision) =>
        revision.kind === "judgment" &&
        revision.body.type === "integrity" &&
        revision.body.mode === ANSWERS &&
        Canonical.digest(revision.body.rests, graph.algorithm) === digest &&
        Critic.wrote(graph, revision, critic),
    )
  return found?.kind === "judgment" && found.body.type === "integrity" && found.body.verdict === "pass"
    ? ResearchRecord.refOf(found)
    : undefined
}

const limitOf = (sources: number, narrowed: boolean) =>
  `${sources === 1 ? "This rests on one source." : "The critic judged the evidence for this thin."}${narrowed ? " Another quote narrows it; see its note." : ""}`

/**
 * The run's facts at the fence: claims the critic found to answer their sub-question, that nothing contradicts, on
 * evidence it judged thin. None in a run whose critic was not asked, as with the switch off.
 */
export function facts(
  graph: Graph.Graph,
  run: string,
  at = graph.lastSeq,
  critic: string = Critic.pin(graph.algorithm).digest,
): Fact[] {
  const subquestions = Integrity.protocolAt(graph, run, at)?.body.subquestions ?? []
  return subquestions.flatMap((subquestion) => {
    const group = Integrity.thinGroup(graph, run, { subquestion: subquestion.id }, at, critic)
    if (group === undefined) return []
    const thin = Integrity.thinJudgment(graph, run, group, at, critic)
    if (thin?.body.verdict !== "fail") return []
    return group.claims.flatMap((claim): Fact[] => {
      const answers = answering(graph, run, claim, at, critic)
      if (answers === undefined || supports(graph, claim, at).length === 0) return []
      if (disputed(graph, claim, at) || otherYear(subquestion.text, said(graph, claim, at))) return []
      const sources = Integrity.sourcesOf(graph, ResearchRecord.refOf(claim), at, "supports").length
      const narrowed = has(graph, claim, at, "qualifies")
      return [
        {
          claim: ResearchRecord.refOf(claim),
          text: claim.body.text,
          subquestion: subquestion.id,
          sources,
          narrowed,
          limit: limitOf(sources, narrowed),
          answers,
          thin: ResearchRecord.refOf(thin),
        },
      ]
    })
  })
}

/** The facts an answer may state: a claim that rests on a retracted source stays out of it, as before. */
export function usable(store: Store.Reader, graph: Graph.Graph, run: string, at?: number, critic?: string) {
  const fence = at ?? graph.lastSeq
  return facts(graph, run, fence, critic).filter((fact) =>
    Integrity.sourcesOf(graph, fact.claim, fence).every(
      (source) => !Standing.BLOCKING.includes(Standing.read(store, graph, source.objectId, fence).status),
    ),
  )
}

/** A claim's words and those of its supporting quotes. */
const said = (graph: Graph.Graph, claim: Claim, at: number) =>
  [
    claim.body.text,
    ...supports(graph, claim, at).flatMap((link) =>
      Integrity.fragmentsOf(graph, link).map((item) => item.fragment.body.selector.quote),
    ),
  ].join("\n")

/**
 * True when a sub-question asks about one year and neither the claim nor its quotes name it. The critic is asked to
 * leave such a claim out; this holds when it does not. A question that names several years, or a span, is left to it.
 */
function otherYear(question: string, text: string) {
  const years = new Set(question.match(/\b(?:1[5-9]|20)\d{2}\b/g) ?? [])
  const [year] = years
  if (years.size !== 1 || !new RegExp(`\\b(?:in|for|during|of) ${year}\\b(?!\\s*[-\u2013])`, "i").test(question))
    return false
  return !new RegExp(`\\b${year}\\b`).test(text)
}

// ---------------------------------------------------------------------------------------------------------------
// What a draft does with them

const EVIDENCE = "(?:evidence|sources?|quotes?|claims?|library|record|data)"
const SETTLED = "(?:established|determined|known|verified|settled|proven|confirmed)"
/** "Not confirmed by a second source" says how much stands behind a fact, which is a limit and not a denial. */
const SECOND =
  "(?! (?:by|in|with|from) (?:an? |any |the )?(?:second|other|another|further|independent|separate|different)\\b)"
const WITHHELD = [
  `\\b(?:is|are|was|were|has|have|had) ?(?:not|n't|never)(?: yet)?(?: been)?(?: (?:firmly|fully|well|reliably|clearly|conclusively))? ${SETTLED}\\b${SECOND}`,
  `\\b(?:cannot|can't|could not|couldn't) be (?:${SETTLED}|stated|given|answered|reported|concluded)\\b${SECOND}`,
  `\\b${EVIDENCE} (?:does|do|did|can|could)(?: ?not|n't)(?: (?:firmly|fully|reliably|clearly|conclusively))? (?:establish|settle|determine|answer|confirm)\\b`,
  `\\b(?:too (?:thin|weak|limited|little|sparse)|insufficient|inadequate|not (?:enough|sufficient|adequate)|not strong enough)(?: evidence)? to (?:establish|say|state|determine|conclude|answer|confirm|give|report|support|settle)\\b`,
  `\\b(?:remains?|is|are|was|were) (?:unclear|unknown|unestablished|undetermined|unsettled|unresolved|an open question)\\b`,
  `\\bno (?:firm|reliable|established|conclusive|definite) (?:figure|answer|evidence|estimate|conclusion|value|rate)\\b`,
].map((source) => new RegExp(source, "i"))

/** The words in a sentence that say a thing is missing or not established, or undefined. Word patterns only. */
export function withheld(text: string) {
  const absent = Absent.find(text)
  if (absent !== undefined) return absent
  const flat = text
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\s+/g, " ")
    .trim()
  return WITHHELD.map((pattern) => pattern.exec(flat)?.[0]).find((words) => words !== undefined)
}

/** Words that say that something is missing or frame it, and so do not say what. */
const FRAME = new Set(
  `a an the of in on at for to from by with and or as is are was were be been it its this that these those there any
  all some what which who how much many no not nor none never neither nothing cannot can could did does do has have
  had about into than then so such only also but if we our run search searched searches source sources library
  evidence data figure figures number numbers value estimate estimates information study studies found find finds
  finding give gives given state states stated report reports reported show shows shown say says provide provides
  provided establish established determine determined determines know known unknown missing absent lack lacks
  available confirm confirmed verify verified unclear remains remain held stored quote quotes quoted claim claims
  exact precise specific checked readable passages answer answered question thin single one record recorded`.split(
    /\s+/,
  ),
)
const stem = (word: string) =>
  word
    .replace(/'s$/, "")
    .replace(/ies$/, "y")
    .replace(/(?:ing|ed|es|s)$/, (end) => (word.length - end.length < 3 ? end : ""))
const terms = (text: string) =>
  (
    text
      .toLowerCase()
      .replaceAll("\u2019", "'")
      .match(/\d+(?:[.,]\d+)*|[\p{L}][\p{L}']+/gu) ?? []
  ).flatMap((word) => (/^\d/.test(word) ? [word.replaceAll(",", "")] : FRAME.has(word) ? [] : [stem(word)]))

/** What a gap in the program's words was searched for, without its unit and the count of what was searched. */
const subject = (statement: string) =>
  statement
    .replace(/^Not (?:found|checked): /, "")
    .replace(/(?: \([^()]*\))?\. (?:Searched \d|Passages in \d)[^]*$/, "")

/**
 * True when a statement that something is missing is about what the claim states: each of its words that says what is
 * missing, and each number, is in the claim or its quotes. One that names another place, group or year is not.
 */
export function about(statement: string, held: string) {
  const asked = [...new Set(terms(subject(statement)))]
  const found = new Set(terms(held))
  return asked.length >= 2 && asked.every((term) => found.has(term))
}

/** Version 1: whether the sentences hold one of a text's figures, digit for digit, or the text has none. */
function digits(text: string, sentences: readonly string[]) {
  const figures = Integrity.figures(text)
  const given = Integrity.numbersIn(sentences.join("\n"))
  return figures.length === 0 || figures.some((figure) => Integrity.backed(figure, given))
}

/** The facts of a run that a draft withholds. Pure over the record at the fence. */
export function check(store: Store.Reader, graph: Graph.Graph, input: Input, version: Version = VERSION): Output {
  const at = input.asOfSeq
  const known = usable(store, graph, input.run, at, input.critic)
  const drafts = refusals(store, graph, input.run, at)
  const status = !input.last && drafts < (input.over ? 1 : DRAFTS) ? ("refused" as const) : ("unresolved" as const)
  const cited = new Map<string, Claim>()
  for (const { claim } of input.sentences) if (claim !== "none") cited.set(claim.objectId, graph.get(claim, "claim"))
  const subquestionOf = (claim: Claim) =>
    claim.body.addresses === "none" ? undefined : claim.body.addresses.subquestion
  const missing = (gap: Ref.Exact) => {
    const { body } = graph.get(gap, "judgment")
    return body.type === "gap" ? body.missing : ""
  }
  const findings = known.flatMap((fact): Finding[] => {
    const found = (how: Finding["how"], sentence: number, words = ""): Finding => ({
      claim: fact.claim,
      text: fact.text,
      limit: fact.limit,
      how,
      sentence,
      words,
      status,
    })
    const held = said(graph, graph.get(fact.claim, "claim"), at)
    // A claim that itself says something is unknown is stated by saying so.
    const denies = withheld(fact.text) !== undefined
    const own = input.sentences.flatMap((sentence, index) =>
      sentence.claim !== "none" && sentence.claim.objectId === fact.claim.objectId
        ? [{ text: sentence.text, number: index + 1 }]
        : [],
    )
    const denied = denies
      ? []
      : own.flatMap((sentence) => {
          const words = withheld(sentence.text)
          return words === undefined ? [] : [found("not established", sentence.number, words)]
        })
    const elsewhere = denies
      ? []
      : input.sentences.flatMap((sentence, index) => {
          if (sentence.claim !== "none" && sentence.claim.objectId === fact.claim.objectId) return []
          const words = sentence.gap === "none" ? withheld(sentence.text) : missing(sentence.gap)
          const statement = sentence.gap === "none" ? sentence.text : missing(sentence.gap)
          return words === undefined || !about(statement, held) ? [] : [found("called missing", index + 1, words)]
        })
    if (own.length > 0) {
      const silent =
        denied.length === 0 &&
        (version === "1"
          ? !digits(
              fact.text,
              own.map((sentence) => sentence.text),
            )
          : !own.some((sentence) => Integrity.gives(sentence.text, fact.text)))
      return [...denied, ...(silent ? [found("no figure", own[0]!.number)] : []), ...elsewhere]
    }
    // Two claims that say the same need one sentence: the reason must name the claim that is used in its place.
    const reason = input.leftOut.find((item) => item.claim === fact.claim.objectId)?.reason ?? ""
    const same = [...cited.values()].some(
      (claim) => subquestionOf(claim) === fact.subquestion && reason.includes(claim.objectId),
    )
    return [...(same ? [] : [found("left out", 0)]), ...elsewhere]
  })
  const isFact = new Set(known.map((fact) => fact.claim.objectId))
  const groups = [...new Set(known.map((fact) => fact.subquestion))].map((subquestion) => ({
    subquestion,
    claims: [...cited.values()]
      .filter(
        (claim) =>
          subquestionOf(claim) === subquestion &&
          !isFact.has(claim.objectId) &&
          !Critic.wrote(graph, claim, input.critic),
      )
      .map((claim) => claim.objectId),
  }))
  const gaps = graph
    .inRun(input.run)
    .filter((entry) => entry.seq <= at && graph.isHead(entry, at))
    .flatMap(({ revision }) => {
      if (revision.kind !== "judgment" || revision.body.type !== "gap") return []
      const gap = revision.body
      const fact = known.find(
        (item) => cited.has(item.claim.objectId) && about(gap.missing, said(graph, graph.get(item.claim, "claim"), at)),
      )
      return fact === undefined ? [] : [{ subquestion: gap.subquestion, missing: gap.missing, claim: fact.claim }]
    })
  return {
    schema: SCHEMA,
    run: input.run,
    facts: known,
    findings,
    excused: groups.filter((group) => group.claims.length === 0).map((group) => `subquestion:${group.subquestion}`),
    blocking: groups.filter((group) => group.claims.length > 0),
    gaps,
  }
}

/** Records a check of a run that has such facts, and returns its artifact; nothing is written otherwise. */
export function record(store: Store.Store, call: Receipt.Actor, input: Input) {
  const output = check(store, store.graph(), input)
  if (output.facts.length === 0) return undefined
  const digest = store.admit(new TextEncoder().encode(Canonical.json(output))).digest
  const inputs = output.facts.flatMap((fact) => [fact.claim, fact.answers, fact.thin])
  const unique = [...new Map(inputs.map((ref) => [Ref.key(ref), ref])).values()].toSorted(Ref.compare)
  // The draft and the fence are part of the id, so each checked draft has its own artifact and receipt.
  const objectId = `artifact-${Canonical.hexOf(Canonical.digest({ single: digest, inputs: unique, draft: Canonical.json(input) }, store.algorithm)).slice(0, 16)}`
  const existing = store.graph().latest(objectId)
  if (existing?.revision.kind === "artifact")
    return { artifact: existing.revision as ResearchRecord.Revision<"artifact">, output }
  const started = Receipt.now(call)
  const artifact = Receipt.program(
    store,
    call,
    "artifact",
    {
      inputs: unique,
      output: { digest, schema: SCHEMA, mediaType: "application/json" },
      transformation: TRANSFORMATION,
    },
    objectId,
  ) as ResearchRecord.Revision<"artifact">
  Receipt.commit(
    store,
    { ...call, ...(call.key === undefined ? {} : { key: `${call.key}#single` }) },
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

/** How many of a run's drafts this check has refused. */
function refusals(store: Store.Reader, graph: Graph.Graph, run: string, at: number) {
  return graph
    .inRun(run)
    .filter(
      (entry) =>
        entry.seq <= at &&
        entry.revision.kind === "artifact" &&
        entry.revision.body.transformation === TRANSFORMATION &&
        read(store, entry.revision as ResearchRecord.Revision<"artifact">).findings.some(
          (finding) => finding.status === "refused",
        ),
    ).length
}

const HOW = {
  "left out": () => "no sentence rests on it",
  "not established": (finding: Finding) => `sentence ${finding.sentence} says it is not ("${finding.words} …")`,
  "called missing": (finding: Finding) => `sentence ${finding.sentence} calls it missing ("${finding.words}")`,
  "no figure": (finding: Finding) => `sentence ${finding.sentence} rests on it and gives none of its figures`,
} as const

/** What the writer is told: each fact its draft withholds, how, and what the program will add. */
export function refusal(output: Output) {
  const open = output.findings.filter((finding) => finding.status === "refused")
  if (open.length === 0) return undefined
  return [
    `${REFUSED}: the critic found that ${open.length === 1 ? "a quote answers its sub-question" : "these quotes answer their sub-questions"} and nothing contradicts ${open.length === 1 ? "it" : "them"}, but the draft withholds what ${open.length === 1 ? "it says" : "they say"}. Thin evidence is a limit on a fact, not a reason to leave it out. State each and compose again:`,
    ...open.map((finding) => `- ${finding.claim.objectId}: ${finding.text} Here ${HOW[finding.how](finding)}.`),
    'To fix: rest a sentence on the claim that states it with its figure, and drop any sentence or gap that calls it missing or not established. The program adds the limit after the sentence, such as "This rests on one source.", so do not write it; where a quote narrows the claim, say how. Only a claim that says the same as another may be left out: name that other claim\'s id in the reason in leave_out.',
  ].join("\n")
}

/** What to do when a sub-question's thin verdict still blocks a draft, though one of its claims may be stated. */
export function advice(output: Output) {
  return output.blocking.map((group) => {
    const usable = output.facts.filter((fact) => fact.subquestion === group.subquestion)
    return `On sub-question ${group.subquestion} the draft may state ${usable.map((fact) => fact.claim.objectId).join(", ")} on thin evidence, but not ${group.claims.join(", ")}: the critic did not find that ${group.claims.length === 1 ? "it answers" : "they answer"} the sub-question, or a quote contradicts ${group.claims.length === 1 ? "it" : "them"}. Leave ${group.claims.length === 1 ? "that claim" : "those claims"} out of the draft.`
  })
}

/** An integrity verdict's checks, with the thin-evidence findings this check answers moved to what is disclosed. */
export function excuse<V extends Pick<Integrity.Verdict, "checks" | "disclosed">>(
  verdict: V,
  output: Pick<Output, "excused" | "facts"> | undefined,
): V {
  if (output === undefined || output.excused.length === 0) return verdict
  const keys = new Set(output.excused)
  const moved: Integrity.Verdict["disclosed"][number][] = []
  const checks = verdict.checks.map((result): Integrity.Result => {
    if (result.check !== Integrity.THIN) return result
    const findings = result.findings.filter((finding) => {
      if (finding.accepted !== undefined || !keys.has(finding.key)) return true
      const fact = output.facts.find((item) => `subquestion:${item.subquestion}` === finding.key)!
      moved.push({ key: finding.key, detail: finding.detail, by: fact.thin })
      return false
    })
    return {
      ...result,
      findings,
      status: findings.length === 0 ? "pass" : findings.every((item) => item.accepted) ? "accepted" : "fail",
    }
  })
  return { ...verdict, checks, disclosed: [...verdict.disclosed, ...moved] }
}

/** What an answer was let through with. */
export const unresolved = (output: Output) => output.findings.filter((finding) => finding.status === "unresolved")

/** The check an answer was written under, if its run had such facts: the artifact among the answer's inputs. */
export function ofAnswer(store: Store.Reader, graph: Graph.Graph, answer: ResearchRecord.Revision<"artifact">) {
  const found = answer.body.inputs
    .map((ref) => graph.get(ref))
    .find(
      (revision): revision is ResearchRecord.Revision<"artifact"> =>
        revision.kind === "artifact" && revision.body.transformation === TRANSFORMATION,
    )
  return found === undefined ? undefined : read(store, found)
}

/** The run's latest check, beside the integrity verdict on the same draft. */
export function latest(store: Store.Reader, graph: Graph.Graph, run: string) {
  const found = graph
    .inRun(run)
    .findLast(({ revision }) => revision.kind === "artifact" && revision.body.transformation === TRANSFORMATION)
  return found === undefined ? undefined : read(store, found.revision as ResearchRecord.Revision<"artifact">)
}

function read(store: Store.Reader, artifact: ResearchRecord.Revision<"artifact">) {
  return JSON.parse(new TextDecoder().decode(store.readBlob(artifact.body.output.digest as Canonical.Digest))) as Output
}

/** Replays a `research.single-source` receipt: the check run again over the record at the fence its input names. */
export function rerun(store: Store.Reader) {
  return (tool: string, version: string, input: Uint8Array) => {
    if (tool !== TOOL || !(VERSIONS as readonly string[]).includes(version)) return undefined
    const parsed = JSON.parse(new TextDecoder().decode(input)) as Input
    return new TextEncoder().encode(Canonical.json(check(store, store.graph(), parsed, version as Version)))
  }
}
