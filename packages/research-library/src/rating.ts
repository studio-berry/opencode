export * as Rating from "./rating.js"

import { Canonical, type Graph, Ref } from "@opencode/research-record"
import type { Store } from "@opencode/research-store"
import { Card } from "./card.js"
import { Standing as Notices } from "./standing.js"
import type { Skill } from "./skill.js"

/**
 * A source's authority rating (board issue #59, part 2): the card turned into a grade with written reasons, by a
 * rubric, with no model. The rubric is data plus prose, pinned like a skill on the receipt that records a rating, so
 * the record shows which rubric version each rating was made under. Rubric v1 is the draft on #59 as Michael adopted it
 * (2026-12-07): CRAAP's authority, accuracy and currency questions, social-science defaults, and his author weights.
 *
 * What metadata cannot settle stays `unknown`, and an unknown never fails a gate or a pillar: a grade is given only on
 * a positive reading of the card. A rating is a pure function of the card, the rubric and the venue list, so reading
 * the record at the same position always gives the same rating, whatever the date.
 */

export interface Rubric {
  readonly id: "authority-rubric"
  readonly version: number
  /** The discipline the thresholds are set for (ACRL: authority is contextual). */
  readonly discipline: string
  /** Whether a journal article in a core journal, whose review the metadata does not state, counts as peer reviewed. */
  readonly presumedPeerReview: boolean
  readonly reception: {
    /** At or above this field-and-year citation percentile, reception is high. */
    readonly high: number
    /** Below this percentile, reception is low. Low citation is not low quality: never a gate. */
    readonly low: number
    /** Under this many years from publication, reception is too new to tell. */
    readonly tooNewYears: number
  }
  /** Crossref relation types that name a later reply or comment on the work: the contest modifier. */
  readonly contest: readonly string[]
  /** OpenAlex types that are not research works: grade D. */
  readonly nonResearch: readonly string[]
}

export const V1: Rubric = {
  id: "authority-rubric",
  version: 1,
  discipline: "social science",
  presumedPeerReview: true,
  reception: { high: 0.9, low: 0.25, tooNewYears: 2 },
  contest: ["has-comment", "has-reply", "is-replied-to-by", "is-commented-on-by"],
  nonResearch: ["paratext", "editorial", "letter", "erratum", "retraction"],
}

/** The rubric's prose, pinned with its parameters. Agents are not given it: they see ratings, which name their reasons. */
export const PROSE = [
  "# Authority rubric v1 (social science)",
  "",
  "Rates a source from its card alone: metadata looked up in Crossref and OpenAlex, never a model's memory.",
  "What the metadata cannot settle is unknown, and an unknown never fails a gate or a pillar.",
  "",
  "## Gates",
  "Failing a gate makes a source not scholarly: it may be cited only as an object of study, never as evidence.",
  "1. Retracted (a retraction notice on record), or the venue is on a configured list of predatory or hijacked venues.",
  "2. No identifiable author or issuing body. Metadata that lists none leaves this unknown, never failed.",
  "",
  "## Grades (the first that applies)",
  "- A: a peer-reviewed journal article (the journal is in DOAJ, or, presumed, an OpenAlex core journal), with no expression of concern. A preprint later published in a core journal (and not listed as retracted) is upgraded, and both are kept.",
  "- B: a preprint or working paper from an author with a listed institution or in a repository series; a report by an author at a university, government body or research institute; a grade-A work with an expression of concern.",
  "- C: a dissertation, or a report or preprint whose listed authors give no institution. Authors that were not read leave the grade unknown, not C.",
  "- D: not a research work (editorial, letter, erratum, paratext). Context only; never supports a claim on its own.",
  "- unknown: anything the metadata cannot place, such as a book whose press type is not on record, or a journal whose review is not on record.",
  "",
  "## Modifiers (shown beside the grade, never changing it)",
  "- Accuracy: a correction on record.",
  "- Currency: superseded by a later version. The field's period of validity waits on the norms standard (#60).",
  "- Reception: the work's citation percentile among works of its field and year (OpenAlex): high from the 90th, low under the 25th, too new under two years. Context only: low citation is not low quality.",
  "- Contest: a published comment or reply on record. The critic adds what it finds.",
  "",
  "## Authors (Michael's weights)",
  "Three pillars, for the field of the claim: official affiliation at the time of the work (a university, a research group or lab, a company, a government body); peer-reviewed results; community respect.",
  "An author who fails two pillars on the record is declined; one who meets two stands. Unknown is neither.",
  "The source grade wins: a grade-A work counts whatever its authors' standing. Author standing declines only works graded B to D, and is always shown.",
  "v1 reads affiliation from the work's own listing and peer review from the work's grade; author records and citing works are not looked up yet, so community respect is unknown.",
].join("\n")

export const SKILL = "authority-rubric"

/** The rubric as a skill source: what a receipt pins. */
export function source(rubric: Rubric = V1): Skill.Source {
  return { name: SKILL, files: { "SKILL.md": PROSE, "rubric.json": Canonical.json(rubric) } }
}

export function digest(rubric: Rubric = V1) {
  return Canonical.digest(rubric)
}

/** A configured list of predatory or hijacked venues, by ISSN. None ships: no open, authoritative list exists. */
export interface VenueList {
  readonly name: string
  readonly issns: readonly string[]
}

export type Grade = "A" | "B" | "C" | "D" | "unknown"
export type Result = "pass" | "fail" | "unknown"
export type Pillar = "met" | "failed" | "unknown"
export type Standing = "stands" | "declined" | "unknown"

export interface Check {
  readonly result: Result
  readonly reason: string
}

export interface AuthorRating {
  readonly name: string
  readonly pillars: {
    readonly affiliation: { readonly result: Pillar; readonly reason: string }
    readonly peerReviewed: { readonly result: Pillar; readonly reason: string }
    readonly community: { readonly result: Pillar; readonly reason: string }
  }
  readonly standing: Standing
}

export interface Rated {
  readonly rubric: { readonly id: string; readonly version: number; readonly digest: string }
  readonly source: string
  readonly grade: Grade
  readonly reasons: readonly string[]
  readonly gates: { readonly retraction: Check; readonly venue: Check; readonly author: Check }
  /** False when a gate fails: the source is an object of study only. */
  readonly scholarly: boolean | "unknown"
  readonly authors: readonly AuthorRating[]
  readonly authorStanding: Standing
  /**
   * How a claim may lean on it: `evidence`; `context` (grade D, never support on its own); `object-of-study` (a gate
   * failed, or its authors are declined and its grade is not A).
   */
  readonly use: "evidence" | "context" | "object-of-study"
  /** Grade C or D: a claim resting only on such sources is shown as such, never as an established finding. */
  readonly weak: boolean
  readonly modifiers: {
    readonly accuracy: readonly string[]
    readonly currency: readonly string[]
    readonly reception: { readonly level: "high" | "typical" | "low" | "too-new" | "unknown"; readonly reason: string }
    readonly contest: readonly string[]
  }
  /** The stored answers the card fields it read came from. */
  readonly basis: readonly Ref.Exact[]
}

/** The card's source rated under `rubric`. */
export function rate(card: Card.Card, rubric: Rubric = V1, venues?: VenueList): Rated {
  const graded = gradeOf(card, rubric)
  const gates = gatesOf(card, venues)
  const authors = authorsOf(card, graded.grade)
  const authorStanding: Standing = authors.some((item) => item.standing === "stands")
    ? "stands"
    : authors.length > 0 && authors.every((item) => item.standing === "declined")
      ? "declined"
      : "unknown"
  const failed = Object.values(gates).some((gate) => gate.result === "fail")
  const scholarly = failed ? false : Object.values(gates).every((gate) => gate.result === "pass") ? true : "unknown"
  const declined = isDeclined(graded.grade, authorStanding)
  const use = useOf(graded.grade, failed, authorStanding)
  return {
    rubric: { id: rubric.id, version: rubric.version, digest: digest(rubric) },
    source: card.source,
    grade: graded.grade,
    reasons: [
      ...graded.reasons,
      ...Object.values(gates)
        .filter((gate) => gate.result === "fail")
        .map((gate) => `not scholarly: ${gate.reason}`),
      ...(declined ? ["its authors are declined as authorities for this field, so it is an object of study only"] : []),
    ],
    gates,
    scholarly,
    authors,
    authorStanding,
    use,
    weak: graded.grade === "C" || graded.grade === "D",
    modifiers: {
      accuracy: card.standing.history
        .filter((item) => item.kind === "correction")
        .map((item) => `a correction is on record${item.date === undefined ? "" : ` (${item.date})`}`),
      currency: [
        ...(card.publishedAs === undefined || known(card.work.preprint) !== true
          ? []
          : [`superseded by the published version ${card.publishedAs.value.doi}; both are kept`]),
        ...card.standing.history
          .filter((item) => item.kind === "update")
          .map((item) => `a newer version is on record${item.date === undefined ? "" : ` (${item.date})`}`),
      ],
      reception: receptionOf(card, rubric),
      contest:
        card.relations.value === "unknown"
          ? []
          : card.relations.value
              .filter((item) => rubric.contest.includes(item.type))
              .map((item) => `Crossref lists a ${item.type.replace(/^(has|is)-/, "").replace(/-by$/, "")}: ${item.id}`),
    },
    basis: basisOf(card),
  }
}

/**
 * Precedence (Michael, 2026-12-04): the source grade wins. A grade-A work counts even when its authors fail two
 * pillars, because peer review judged the work itself; author standing declines only works graded B to D.
 */
export function isDeclined(grade: Grade, authorStanding: Standing) {
  return grade !== "A" && grade !== "unknown" && authorStanding === "declined"
}

/** How a claim may lean on a source, from its grade, whether a gate failed, and its authors' standing. */
export function useOf(grade: Grade, gateFailed: boolean, authorStanding: Standing): Rated["use"] {
  if (gateFailed || isDeclined(grade, authorStanding)) return "object-of-study"
  return grade === "D" ? "context" : "evidence"
}

/** A source's rating read from the record at `asOfSeq`. */
export function read(
  store: Store.Reader,
  graph: Graph.Graph,
  sourceObjectId: string,
  asOfSeq = graph.lastSeq,
  rubric: Rubric = V1,
  venues?: VenueList,
) {
  return rate(Card.read(store, graph, sourceObjectId, asOfSeq), rubric, venues)
}

/** The rating in one line, with its reasons: what readers, the critic and the writer see. */
export function line(rated: Rated) {
  const grade = rated.grade === "unknown" ? "grade unknown" : `grade ${rated.grade}`
  const use = rated.use === "evidence" ? "" : rated.use === "context" ? "; context only" : "; object of study only"
  const modifiers = [
    ...rated.modifiers.accuracy,
    ...rated.modifiers.currency,
    ...(rated.modifiers.reception.level === "unknown" ? [] : [`reception ${rated.modifiers.reception.level}`]),
    ...rated.modifiers.contest,
  ]
  return `${grade}${use} (${rated.reasons.join("; ")})${modifiers.length === 0 ? "" : `; ${modifiers.join("; ")}`}`
}

// ---------------------------------------------------------------------------------------------------------------

function gradeOf(card: Card.Card, rubric: Rubric): { grade: Grade; reasons: string[] } {
  if (card.lookups.crossref.status !== "answered" && card.lookups.openalex.status !== "answered")
    return { grade: "unknown", reasons: [nothing(card)] }
  const crossrefType = known(card.work.crossrefType)
  const openalexType = known(card.work.openalexType)
  const types = [crossrefType, openalexType].filter((item) => item !== undefined)
  const concern = card.standing.notices.some((item) => item.kind === "expression-of-concern")
  const peerReview = known(card.work.peerReview)
  const institution = (known(card.authors) ?? []).some((item) => item.institutions.length > 0)
  const venueType = known(card.venue.type)

  if (openalexType !== undefined && rubric.nonResearch.includes(openalexType))
    return { grade: "D", reasons: [`not a research work: OpenAlex types it as ${openalexType}`] }

  if (known(card.work.preprint) === true) {
    const published = card.publishedAs?.value
    // Upgraded only into a journal whose review the rubric presumes, and never into a version OpenAlex lists as retracted.
    if (
      published !== undefined &&
      published.venueType === "journal" &&
      published.core === true &&
      rubric.presumedPeerReview &&
      published.retracted !== true
    )
      return {
        grade: "A",
        reasons: [
          `a preprint later published as ${published.doi}${published.venue === undefined ? "" : ` in ${published.venue}`}, a core journal: upgraded, and both are kept`,
        ],
      }
    if (institution || venueType === "repository")
      return {
        grade: "B",
        reasons: [
          `a preprint or working paper${institution ? " by an author with a listed institution" : " in a repository series"}, not peer reviewed`,
        ],
      }
    if (card.authors.value === "unknown")
      return {
        grade: "unknown",
        reasons: [`a preprint whose authors' institutions were not read (${reasonOf(card.authors)})`],
      }
    return { grade: "C", reasons: ["a preprint whose listed authors give no institution, outside a repository series"] }
  }

  if (peerReview === "stated" || (peerReview === "presumed" && rubric.presumedPeerReview)) {
    const basis =
      peerReview === "stated" ? "a journal article in a DOAJ journal" : "a journal article in an OpenAlex core journal (review presumed)"
    if (concern) return { grade: "B", reasons: [`${basis}, but with an expression of concern on record`] }
    return { grade: "A", reasons: [`peer reviewed: ${basis}`] }
  }

  if (types.some((item) => item === "dissertation")) return { grade: "C", reasons: ["a dissertation"] }
  if (types.some((item) => item === "report")) {
    if (card.authors.value === "unknown")
      return { grade: "unknown", reasons: [`a report whose authors were not read (${reasonOf(card.authors)})`] }
    const places = card.authors.value.flatMap((item) => item.institutions)
    const official = places.find((place) => ["government", "facility", "education"].includes(place.type ?? ""))
    return official !== undefined
      ? { grade: "B", reasons: [`a report or working paper by an author at ${official.name} (${official.type})`] }
      : { grade: "C", reasons: ["a report whose listed authors give no university, government body or research institute"] }
  }
  if (types.some((item) => ["book", "monograph", "edited-book", "book-chapter", "reference-book"].includes(item)))
    return {
      grade: "unknown",
      reasons: ["a book or chapter: whether its press is a university or academic press is not in the metadata"],
    }
  if (venueType === "journal")
    return {
      grade: "unknown",
      reasons: ["a journal piece whose review is not on record: the journal is neither in DOAJ nor an OpenAlex core journal"],
    }
  if (venueType === "conference")
    return { grade: "unknown", reasons: ["a conference paper: whether the conference reviewed it is not on record"] }
  return { grade: "unknown", reasons: ["the metadata does not say what kind of work it is"] }
}

function gatesOf(card: Card.Card, venues: VenueList | undefined) {
  const status = card.standing.status
  const retraction: Check =
    status === "retracted"
      ? { result: "fail", reason: Notices.describe(card.standing) }
      : status === "unchecked"
        ? { result: "unknown", reason: "its standing was never looked up" }
        : status === "retracted-unconfirmed" || status === "needs-review"
          ? { result: "unknown", reason: `${Notices.describe(card.standing)}: no retraction notice confirms it` }
          : card.publishedAs?.value.retracted === true
            ? { result: "unknown", reason: `OpenAlex lists the published version ${card.publishedAs.value.doi} as retracted; its notices were not looked up` }
            : { result: "pass", reason: "no retraction notice on record" }
  const issn = known(card.venue.issn)
  const venue: Check =
    venues === undefined
      ? { result: "unknown", reason: "no list of predatory or hijacked venues is configured" }
      : issn === undefined
        ? { result: "unknown", reason: "the venue's ISSN is not known" }
        : venues.issns.map(normalIssn).includes(normalIssn(issn))
          ? { result: "fail", reason: `the venue (ISSN ${issn}) is on ${venues.name}` }
          : { result: "pass", reason: `the venue is not on ${venues.name}` }
  const authors = known(card.authors) ?? []
  const issuer = known(card.venue.publisher) ?? known(card.venue.name)
  const author: Check =
    authors.length > 0
      ? { result: "pass", reason: `${authors.length} ${authors.length === 1 ? "author is" : "authors are"} listed` }
      : issuer !== undefined
        ? { result: "pass", reason: `issued by ${issuer}` }
        : { result: "unknown", reason: "no author or issuing body is on record" }
  return { retraction, venue, author }
}

function authorsOf(card: Card.Card, grade: Grade): AuthorRating[] {
  return (known(card.authors) ?? []).map((author) => {
    const affiliation =
      author.institutions.length > 0
        ? {
            result: "met" as const,
            reason: `listed at ${author.institutions.map((item) => item.name).join(", ")} at the time of the work`,
          }
        : { result: "unknown" as const, reason: "the work lists no institution for the author" }
    const peerReviewed =
      grade === "A"
        ? { result: "met" as const, reason: "this work is peer reviewed, in its own field" }
        : { result: "unknown" as const, reason: "the author's other work is not looked up yet" }
    const community = { result: "unknown" as const, reason: "author records and citing works are not looked up yet" }
    const results: Pillar[] = [affiliation.result, peerReviewed.result, community.result]
    const met = results.filter((item) => item === "met").length
    const failed = results.filter((item) => item === "failed").length
    return {
      name: author.name,
      pillars: { affiliation, peerReviewed, community },
      standing: met >= 2 ? "stands" : failed >= 2 ? "declined" : "unknown",
    }
  })
}

function receptionOf(card: Card.Card, rubric: Rubric): Rated["modifiers"]["reception"] {
  const age = known(card.reception.age)
  if (age !== undefined && age < rubric.reception.tooNewYears)
    return { level: "too-new", reason: `${age} ${age === 1 ? "year" : "years"} from publication to retrieval` }
  const percentile = known(card.reception.percentile)
  if (percentile === undefined) return { level: "unknown", reason: reasonOf(card.reception.percentile) }
  const at = `the ${Math.round(percentile.value * 100)}th percentile of its field and year`
  if (percentile.value >= rubric.reception.high) return { level: "high", reason: at }
  if (percentile.value < rubric.reception.low) return { level: "low", reason: `${at}; low citation is not low quality` }
  return { level: "typical", reason: at }
}

function nothing(card: Card.Card) {
  if (card.doi === undefined) return "nothing was looked up: the source has no confirmed DOI"
  const missed = [
    ...(card.lookups.crossref.status === "not-found" ? ["Crossref"] : []),
    ...(card.lookups.openalex.status === "not-found" ? ["OpenAlex"] : []),
  ]
  return missed.length > 0
    ? `${missed.join(" and ")} ${missed.length === 1 ? "does" : "do"} not know the DOI, and nothing else was looked up`
    : "Crossref and OpenAlex were not asked about the DOI"
}

function known<T>(field: Card.Field<T>) {
  return field.value === "unknown" ? undefined : (field.value as T)
}

function reasonOf(field: Card.Field<unknown>) {
  return field.value === "unknown" ? (field as Card.Unknown).reason : ""
}

function normalIssn(issn: string) {
  return issn.replace(/[^0-9xX]/g, "").toUpperCase()
}

/** Every stored answer a card field names, once, in a stable order. */
function basisOf(card: Card.Card) {
  const refs = new Map<string, Ref.Exact>()
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) return value.forEach(visit)
    if (typeof value !== "object" || value === null) return
    const origin = (value as { origin?: unknown }).origin
    if (typeof origin === "object" && origin !== null && "revisionId" in origin) {
      const ref = origin as Ref.Exact
      refs.set(Ref.key(ref), ref)
    }
    Object.values(value).forEach(visit)
  }
  visit(card)
  card.standing.read.forEach((ref) => refs.set(Ref.key(ref), ref))
  return [...refs.values()].toSorted(Ref.compare)
}
