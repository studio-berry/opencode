export * as Match from "./match.js"

import type { Metadata } from "./metadata.js"

/**
 * Checks a DOI's registered citation against the copy it was given with, field by field and without a model (#55).
 * A real DOI for another work passes a link check; it does not pass this.
 */
export const SCHEMA = "library-doi-match@1"
export const TRANSFORMATION = "library.doi-match@1"

/** The rules the thresholds below belong to, recorded with every verdict so a reader knows what was applied. */
export const RULES = {
  /** Share of the DOI title's content words a stored title must hold, and of the stored title's the DOI title must. */
  title: { claimed: 0.75, stored: 0.5 },
  /**
   * A main title (before a colon) decides alone only with at least this many content words. A shorter whole title,
   * found as a phrase in the copy's opening, decides with the authors and the year.
   */
  mainTitleWords: 3,
  /** Share of the shorter author list that must match. */
  authors: 0.5,
  /** Years this far apart still match: online-first and print editions. */
  years: 1,
  /** Share of a venue's content words the other venue must hold. */
  venue: 0.75,
  /** How much of a copy's text counts as its opening: PDF pages, or characters for other formats. */
  openingPages: 2,
  openingChars: 8000,
} as const

export type Field = "title" | "author" | "year" | "container-title" | "DOI"
export type Result = "match" | "mismatch" | "unchecked"

export interface Checked {
  readonly field: Field
  readonly result: Result
  /** "field": the copy's own citation field; "text": the opening of the copy's extracted text. */
  readonly against: "field" | "text"
  readonly claimed: Metadata.Fields[string]
  readonly stored?: Metadata.Fields[string]
  /**
   * On a title left unchecked: it has fewer content words than `RULES.mainTitleWords`, so finding it proves little
   * alone. `found` when the whole title is still in the copy's opening as a phrase.
   */
  readonly short?: "found" | "missing"
}

/**
 * `match`: the title (or the DOI itself) was found and nothing disagrees. A short title found as a phrase counts as
 * found only when the authors and the year are found too. `differs`: only the year or the venue
 * disagrees, as a preprint copy of a journal DOI does. `mismatch`: the title or the authors name another work, or the
 * copy names another DOI. `unchecked`: nothing could be compared, so the DOI is not confirmed either way.
 */
export type Verdict = "match" | "differs" | "mismatch" | "unchecked"

export interface Compared {
  readonly verdict: Verdict
  readonly fields: readonly Checked[]
}

export interface Stored {
  /** The copy's own citation fields: an HTML file's or landing page's tags. */
  readonly fields: Metadata.Fields
  /** Whether `fields.title` is a citation tag, rather than a page's `og:title` or `<title>`, which carry site names. */
  readonly citationTitle?: boolean
  /** The opening of the copy's extracted text. */
  readonly text?: string
}

export function compare(doi: string, claimed: Metadata.Fields, stored: Stored): Compared {
  const text = stored.text === undefined ? undefined : words(stored.text)
  const fields = [
    title(claimed.title, stored, text),
    authors(claimed.author, stored.fields.author, text),
    year(claimed.issued, stored.fields.issued, text),
    venue(claimed["container-title"], stored.fields["container-title"], text),
    doiOf(doi, stored.fields.DOI, stored.text),
  ].filter((item) => item !== undefined)
  return { verdict: verdictOf(fields), fields }
}

function verdictOf(fields: readonly Checked[]): Verdict {
  const failed = new Set(fields.filter((item) => item.result === "mismatch").map((item) => item.field))
  if (failed.has("title") || failed.has("author") || failed.has("DOI")) return "mismatch"
  const found = (field: Field) => fields.some((item) => item.field === field && item.result === "match")
  const short = fields.some((item) => item.field === "title" && item.short === "found")
  const matched = found("title") || found("DOI") || (short && found("author") && found("year"))
  if (!matched) return "unchecked"
  return failed.size > 0 ? "differs" : "match"
}

function title(claimed: Metadata.Fields[string] | undefined, stored: Stored, text: readonly string[] | undefined) {
  if (typeof claimed !== "string") return undefined
  const value = stored.fields.title
  if (typeof value === "string") {
    const result = sameTitle(claimed, value, stored.citationTitle ?? true)
    // A page's own <title> that fails may still carry the work's title among site names; its text decides then.
    if (result === "match" || stored.citationTitle !== false || text === undefined)
      return checked("title", result, "field", claimed, value)
  }
  if (text === undefined) return checked("title", "unchecked", "field", claimed)
  const result = titleInText(claimed, text)
  if (result !== "unchecked" || content(words(claimed)).length >= RULES.mainTitleWords)
    return checked("title", result, "text", claimed)
  const short: Checked["short"] = phrase(words(claimed), text) ? "found" : "missing"
  return { ...checked("title", result, "text", claimed), short }
}

function sameTitle(claimed: string, stored: string, citation: boolean): Result {
  const a = words(claimed)
  const b = words(stored)
  if (a.join(" ") === b.join(" ")) return "match"
  const main = (value: string) => words(value.split(/:|\s[-–—]\s/)[0]!)
  const mainA = main(claimed)
  if (content(mainA).length >= RULES.mainTitleWords && mainA.join(" ") === main(stored).join(" ")) return "match"
  const ca = new Set(content(a))
  const cb = new Set(content(b))
  if (ca.size === 0 || cb.size === 0) return "mismatch"
  const shared = [...ca].filter((word) => cb.has(word)).length
  // A page title carries the journal's and publisher's names, so only the DOI title's share is held to the high bar.
  const enough =
    shared / ca.size >= RULES.title.claimed && shared / cb.size >= (citation ? RULES.title.claimed : RULES.title.stored)
  return enough ? "match" : "mismatch"
}

/**
 * A title is found in a copy's opening only as a phrase, in order. Its words scattered over two pages do not count:
 * a sibling paper by the same author names most of them. Scattered words leave the copy unchecked, not matched.
 */
function titleInText(claimed: string, text: readonly string[]): Result {
  const all = words(claimed)
  const main = words(claimed.split(/:|\s[-–—]\s/)[0]!)
  const wanted = content(all)
  // A one- or two-word title ("Introduction") is found in any paper's opening, so finding it proves nothing.
  if (wanted.length < RULES.mainTitleWords) return "unchecked"
  if (phrase(all, text)) return "match"
  if (content(main).length >= RULES.mainTitleWords && phrase(main, text)) return "match"
  const present = new Set(text)
  const found = wanted.filter((word) => present.has(word)).length / wanted.length
  return found >= RULES.title.claimed ? "unchecked" : "mismatch"
}

/**
 * The words in order, with or without the spaces between them: a title hyphenated at a line's end ("Self-
 * supervised") is one word in the text and two in the citation.
 */
function phrase(wanted: readonly string[], text: readonly string[]) {
  if (wanted.length === 0) return false
  if (` ${text.join(" ")} `.includes(` ${wanted.join(" ")} `)) return true
  // Joined, the run must still start and end on the text's word boundaries: "art" is not in "party".
  const target = wanted.join("")
  for (let start = 0; start < text.length; start++) {
    let joined = ""
    for (let end = start; end < text.length && joined.length < target.length; end++) {
      joined += text[end]
      if (joined === target) return true
    }
  }
  return false
}

function authors(
  claimed: Metadata.Fields[string] | undefined,
  stored: Metadata.Fields[string] | undefined,
  text: readonly string[] | undefined,
) {
  if (!isPeople(claimed) || claimed.length === 0) return undefined
  if (isPeople(stored) && stored.length > 0) {
    const shorter = Math.min(claimed.length, stored.length)
    const matched = claimed.filter((person) => stored.some((other) => samePerson(person, other))).length
    const result = matched >= Math.max(1, Math.ceil(shorter * RULES.authors)) ? "match" : "mismatch"
    return checked("author", result, "field", claimed, stored)
  }
  if (text === undefined) return checked("author", "unchecked", "field", claimed)
  // A name missing from the text proves nothing: collaborations, romanised names and anonymised preprints.
  const present = new Set(text)
  const found = claimed.some((person) => surname(person.family).some((word) => present.has(word)))
  return checked("author", found ? "match" : "unchecked", "text", claimed)
}

/**
 * Two people are one when their family names share a word, particles aside ("van der Berg" and "Berg", "García
 * Márquez" and "Garcia-Marquez"). A page that wrote the name in the other order ("Wang Li" read as given Wang,
 * family Li) matches only when both of its words do.
 */
function samePerson(a: Metadata.Person, b: Metadata.Person) {
  const familyA = surname(a.family)
  const familyB = surname(b.family)
  if (familyA.some((word) => familyB.includes(word))) return true
  const givenA = words(a.given ?? "")
  const givenB = words(b.given ?? "")
  return (
    givenA.length > 0 &&
    givenB.length > 0 &&
    familyA.some((word) => givenB.includes(word)) &&
    givenA.some((word) => familyB.includes(word))
  )
}

function year(
  claimed: Metadata.Fields[string] | undefined,
  stored: Metadata.Fields[string] | undefined,
  text: readonly string[] | undefined,
) {
  const wanted = yearOf(claimed)
  if (claimed === undefined || wanted === undefined) return undefined
  const have = yearOf(stored)
  if (have !== undefined)
    return checked("year", Math.abs(have - wanted) <= RULES.years ? "match" : "mismatch", "field", claimed, stored)
  if (text === undefined) return checked("year", "unchecked", "field", claimed)
  const found = text.some((word) => /^\d{4}$/.test(word) && Math.abs(Number(word) - wanted) <= RULES.years)
  return checked("year", found ? "match" : "unchecked", "text", claimed)
}

function venue(
  claimed: Metadata.Fields[string] | undefined,
  stored: Metadata.Fields[string] | undefined,
  text: readonly string[] | undefined,
) {
  if (typeof claimed !== "string") return undefined
  if (typeof stored === "string")
    return checked("container-title", sameVenue(claimed, stored), "field", claimed, stored)
  if (text === undefined) return checked("container-title", "unchecked", "field", claimed)
  const wanted = content(words(claimed))
  const present = new Set(text)
  const found = wanted.length > 0 && wanted.filter((word) => present.has(word)).length / wanted.length >= RULES.venue
  return checked("container-title", found ? "match" : "unchecked", "text", claimed)
}

function sameVenue(claimed: string, stored: string): Result {
  const a = words(claimed)
  const b = words(stored)
  if (a.join(" ") === b.join(" ")) return "match"
  const [short, long] = a.length <= b.length ? [a, content(b)] : [b, content(a)]
  if (abbreviates(short, long)) return "match"
  const ca = new Set(content(a))
  const cb = new Set(content(b))
  const shared = [...ca].filter((word) => cb.has(word)).length
  // Measured against the longer name, so "Nature" is not "Nature Communications".
  return ca.size > 0 && cb.size > 0 && shared / Math.max(ca.size, cb.size) >= RULES.venue ? "match" : "mismatch"
}

/**
 * Whether `short` abbreviates `long` ("J Am Chem Soc", "Journal of the American Chemical Society"): every word of it
 * starts a word of the long name, in order, as many words as the long name has, and at least one is cut short.
 */
function abbreviates(short: readonly string[], long: readonly string[]) {
  if (short.length < 2 || short.length !== long.length) return false
  return (
    short.every((word, index) => long[index]!.startsWith(word)) && short.some((word, index) => word !== long[index])
  )
}

/** The copy's own DOI tag naming another DOI is a mismatch; the DOI printed in its opening text is a match. */
function doiOf(doi: string, tagged: Metadata.Fields[string] | undefined, text: string | undefined) {
  const wanted = normalDoi(doi)
  if (typeof tagged === "string")
    return checked("DOI", normalDoi(tagged) === wanted ? "match" : "mismatch", "field", doi, tagged)
  const escaped = wanted.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  // Not inside a longer DOI: 10.1000/abc1 is not 10.1000/abc12.
  if (text === undefined || !new RegExp(`${escaped}(?![\\w/-]|\\.\\w)`).test(text.toLowerCase())) return undefined
  return checked("DOI", "match", "text", doi)
}

export function normalDoi(value: string) {
  return value
    .trim()
    .replace(/^(https?:\/\/(dx\.)?doi\.org\/|doi:\s*)/i, "")
    .toLowerCase()
}

function checked(
  field: Field,
  result: Result,
  against: Checked["against"],
  claimed: Metadata.Fields[string],
  stored?: Metadata.Fields[string],
): Checked {
  return { field, result, against, claimed, ...(stored === undefined ? {} : { stored }) }
}

function isPeople(value: Metadata.Fields[string] | undefined): value is readonly Metadata.Person[] {
  return Array.isArray(value)
}

function yearOf(value: Metadata.Fields[string] | undefined) {
  if (value === undefined || typeof value === "string" || Array.isArray(value)) return undefined
  const year = (value as { readonly "date-parts": number[][] })["date-parts"][0]?.[0]
  return typeof year === "number" && Number.isFinite(year) ? year : undefined
}

const PARTICLES = new Set([
  "van",
  "von",
  "de",
  "der",
  "den",
  "del",
  "della",
  "di",
  "da",
  "du",
  "la",
  "le",
  "dos",
  "das",
  "ter",
  "ten",
  "bin",
  "al",
  "el",
])

function surname(family: string) {
  const all = words(family)
  const kept = all.filter((word) => !PARTICLES.has(word))
  return kept.length > 0 ? kept : all
}

const STOP = new Set(
  "a an and are as at by for from in into is of on or the to with its it this that than their these those via vs".split(
    " ",
  ),
)

function content(list: readonly string[]) {
  return list.filter((word) => !STOP.has(word))
}

const FOLD: Record<string, string> = { ß: "ss", æ: "ae", œ: "oe", ø: "o", ł: "l", đ: "d", ð: "d", þ: "th", ı: "i" }

/**
 * Lowercase words with accents, markup and punctuation gone. A hyphen at a line's end joins the word it split
 * ("in- equality"), and a hyphen inside a name splits it ("Lévi-Strauss" is "levi strauss").
 */
export function words(value: string): string[] {
  return value
    .replace(/<[^>]+>/g, " ")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[ßæœøłđðþı]/g, (letter) => FOLD[letter] ?? letter)
    .replace(/(\p{L})-\s+(\p{L})/gu, "$1$2")
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word !== "")
}
