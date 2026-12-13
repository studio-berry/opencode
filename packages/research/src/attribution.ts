export * as Attribution from "./attribution.js"

import { Tier, type Graph, type Ref } from "@opencode/research-record"

/**
 * Who a sentence says a finding is from, read without a model (integrity version 5; an evaluation run, where quotes from
 * a 2024 paper were attributed to "Ranehill et al." at the quoted tier and every check passed). A sentence that names
 * an author or a year as a citation ("Ranehill et al.", "Western (2011)", "(Western and Rosenfeld, 2011)") is held to
 * the stored metadata of the sources its claim's quotes come from.
 *
 * Everything here is pinned to version 5: the name normaliser is this file's own, not the library's, so a change to
 * the DOI match never changes what a recorded verdict replays to.
 *
 * Known gap: a sentence naming both the right author and a wrong one ("Smith (2024) and Ranehill et al. (2015) find")
 * passes when Ranehill's name is in the quote, because it reads as Smith reporting Ranehill.
 */

/**
 * Years this far apart still match: a working paper or preprint is often cited by its own year and published years
 * later (NBER 2019, journal 2022).
 */
export const YEARS = 3

/** One author citation in a sentence, as written, with the family names and year it gives. */
export interface Mention {
  readonly written: string
  readonly names: readonly string[]
  readonly year?: number
  /**
   * True for "et al." and for two or more names: a citation whatever the names are. A single name before a year
   * ("Brexit (2016)", "(Germany, 2015)") is read as an author's only when it is one in the library.
   */
  readonly strong: boolean
  /**
   * Names listed before a comma ("Similarly, Western (2024)", "In Sweden, Smith et al."): a word in front of the
   * citation may be one, so each counts only when the library holds a work by that name.
   */
  readonly listed: readonly string[]
  /** True when "the" or "of" comes right before it ("the United States (2019)", "the results of Ranehill (2015)"). */
  readonly afterArticle: boolean
}

// A family name as written: a capital, then letters, apostrophes or hyphens ("O'Brien", "Lévi-Strauss"), optionally
// after particles ("van der Berg") and with a second capitalised word ("García Márquez").
const PARTICLE = String.raw`(?:(?:van|von|de|der|den|del|della|di|da|du|la|le|dos|das|ter|ten|bin|al|el)\s+)`
const WORD = String.raw`\p{Lu}[\p{L}'’\-]*\p{L}`
const NAME = String.raw`${PARTICLE}*${WORD}(?:\s+${WORD})?`
const NAMES = String.raw`${NAME}(?:\s*,\s*${NAME})*(?:\s*,?\s*(?:and|&)\s+${NAME})?`
const YEAR = String.raw`(1[5-9]\d\d|20\d\d)[a-z]?`
const POSSESSIVE = String.raw`(?:['’]s?)?`

/** "Ranehill et al.", "Ranehill et al. (2015)", "Ranehill et al., 2015", "Ranehill et al.'s". */
const ET_AL = new RegExp(
  String.raw`(?<![\p{L}])(${NAMES})\s+et\s+al\.?${POSSESSIVE}(?:\s*\(\s*${YEAR}[^)]*\)|\s*,\s*${YEAR}\b)?`,
  "gu",
)
/** "Western (2011)", "Western and Rosenfeld (2011)", "Western's (2011)". A bare possessive (Cohen's d) is not one. */
const NARRATIVE = new RegExp(String.raw`(?<![\p{L}])(${NAMES})${POSSESSIVE}\s*\(\s*${YEAR}[^)]*\)`, "gu")
/** One citation inside parentheses: "Western, 2011", "see Western and Rosenfeld 2011". */
const PARENTHETICAL = new RegExp(
  String.raw`^\s*(?:(?:see|e\.g\.|cf\.|also)[,\s]+)*(${NAMES})(\s+et\s+al\.?)?\s*,?\s*${YEAR}`,
  "u",
)

/** Common words that come before a name in a sentence ("In Ranehill et al.", "However, Western"), dropped from it. */
const NOT_NAMES = new Set(
  (
    "a an the this that these those in on at by for from of to and or but as with after before during since until " +
    "between among however although while when where whereas thus hence also both each its their his her our unlike " +
    "like following according table figure fig section chapter appendix study studies survey census report wave " +
    "waves phase act law model data panel sample review paper article book volume edition series round year years " +
    "january february march april may june july august september october november december spring summer autumn " +
    "fall winter"
  ).split(" "),
)

/** The author citations a sentence makes, in order. A name that is an acronym or a common word is left out. */
export function mentions(sentence: string): Mention[] {
  // Whitespace is made single spaces first. The name patterns put `\s*` and `\s+` side by side (`\s*,?\s*`), which is
  // polynomial on a long run of whitespace; with single spaces each can only take one. Nothing returned is an offset.
  const text = sentence.replace(/\s+/g, " ")
  const found: (Mention & { readonly at: number; readonly end: number })[] = []
  const add = (at: number, written: string, names: string, year: string | undefined, etAl: boolean) => {
    // The last comma group is the citation's own ("Western and Rosenfeld"); groups before it may be words in front.
    // Whitespace is made single spaces first, so the separators below match in linear time (`\s*,\s*` is quadratic
    // on a long run of whitespace with no comma in it).
    const groups = names.replace(/\s+/g, " ").split(/ ?, ?(?! ?(?:and|&) )/)
    const core = split(groups.at(-1)!)
    const listed = groups.slice(0, -1).flatMap(split)
    const list = [...listed, ...core]
    if (list.length === 0) return
    const end = at + written.length
    // One citation is read once: "(Ranehill et al., 2015)" is both an "et al." and a bracketed citation.
    if (found.some((item) => at < item.end && item.at < end)) return
    found.push({
      at,
      end,
      // Shown from the first name: "In Ranehill et al." is read as "Ranehill et al.".
      written: written.slice(Math.max(0, written.indexOf((core[0] ?? list.at(-1))!))).trim(),
      names: core.length === 0 ? listed.slice(-1) : core,
      ...(year === undefined ? {} : { year: Number(year) }),
      strong: etAl || core.length > 1,
      listed: core.length === 0 ? listed.slice(0, -1) : listed,
      afterArticle: /\b(?:the|of)\s+$/i.test(text.slice(0, at)),
    })
  }
  for (const match of text.matchAll(ET_AL)) add(match.index, match[0], match[1]!, match[2] ?? match[3], true)
  for (const match of text.matchAll(NARRATIVE)) add(match.index, match[0], match[1]!, match[2], false)
  for (const group of text.matchAll(/\(([^()]*)\)/g)) {
    let offset = group.index + 1
    for (const part of group[1]!.split(";")) {
      const match = PARENTHETICAL.exec(part)
      if (match !== null) add(offset, part, match[1]!, match[3], match[2] !== undefined)
      offset += part.length + 1
    }
  }
  return found.toSorted((a, b) => a.at - b.at).map(({ at: _, end: __, ...item }) => item)
}

/**
 * The family names in a list as written ("Western and Rosenfeld"). Common words in front are dropped ("In Ranehill",
 * "However, Ranehill"), and a name that is an acronym or only common words is left out.
 */
function split(names: string) {
  return names
    .replace(/\s+/g, " ")
    .split(/ ?, ?| (?:and|&) /)
    .map((name) => {
      const tokens = name.trim().split(/\s+/)
      while (tokens.length > 0 && NOT_NAMES.has(words(tokens[0]!).join(" "))) tokens.shift()
      return tokens.join(" ").replace(/['’]s?$/, "")
    })
    .filter((name) => name !== "" && !/^[\p{Lu}\d\-]+$/u.test(name.replace(/\s+/g, "")))
}

/** A cited source as the check reads it: its authors, year and title, from the program's and the researcher's fields. */
export interface Cited {
  readonly authors: readonly { readonly family: string; readonly given?: string }[]
  readonly year?: number
  readonly title?: string
  readonly container?: string
}

/**
 * A source's citation fields at the fence. An agent's own metadata judgment is left out: a reader that typed an author
 * for a source must not be able to make a wrong attribution pass.
 */
export function cited(graph: Graph.Graph, source: Ref.Exact, asOfSeq: number): Cited {
  const fields = Tier.citation(graph, source, asOfSeq)
  const value = (name: string) => (fields[name]?.from === "agent" ? undefined : fields[name]?.value)
  const author = value("author")
  const issued = value("issued")
  const parts =
    typeof issued === "object" && issued !== null && "date-parts" in issued && Array.isArray(issued["date-parts"])
      ? issued["date-parts"][0]
      : undefined
  const year = Array.isArray(parts) && typeof parts[0] === "number" ? parts[0] : undefined
  const title = value("title")
  const container = value("container-title")
  return {
    authors: Array.isArray(author) ? author.flatMap(person) : [],
    ...(year === undefined ? {} : { year }),
    ...(typeof title === "string" ? { title } : {}),
    ...(typeof container === "string" ? { container } : {}),
  }
}

/** A stored CSL name: a person's family name, or a body's `literal` name. */
function person(value: unknown) {
  if (typeof value !== "object" || value === null) return []
  const item = value as { readonly family?: unknown; readonly given?: unknown; readonly literal?: unknown }
  const family = typeof item.family === "string" ? item.family : item.literal
  if (typeof family !== "string" || family === "") return []
  return [{ family, ...(typeof item.given === "string" ? { given: item.given } : {}) }]
}

/**
 * True when a name as written is one of the source's authors: a word of it is a word of their family name. Given
 * names never count: "Thomas et al." is not a paper by Thomas Smith.
 */
export function authored(name: string, source: Cited) {
  const wanted = surname(name)
  return source.authors.some((item) => surname(item.family).some((word) => wanted.includes(word)))
}

/** The problem with one citation, or undefined when the record backs it or cannot check it. */
export type Problem =
  | {
      readonly kind: "author"
      readonly name: string
      /** True when the claim's quotes name the author: their finding, reported second-hand by the cited source. */
      readonly quoted: boolean
    }
  | { readonly kind: "year"; readonly name: string; readonly years: readonly number[] }

export interface Context {
  /** The sentence the citation is in. */
  readonly sentence: string
  /** The words of the claim's quotes. */
  readonly quoted: string
  /** The sources cited by the answer's other sentences: a contrast ("Unlike Smith (2020)") may name one of them. */
  readonly elsewhere: readonly Cited[]
  /**
   * Every source the library holds at the fence, read only when needed: a single name counts as an author's only when
   * it is an author of one of these.
   */
  readonly library: () => readonly Cited[]
  /**
   * Version 6: true when the sentence says its finding is reported ("as reported in",
   * "according to", "cited by"), in its own words or, for a follow-on sentence, in the words of the sentence before it
   * on the same source. A name none of the cited sources' authors bears then passes when the claim's quotes contain it.
   */
  readonly reported?: boolean
}

/**
 * Words that say a finding comes second-hand: "as reported in", "according to", "cited by", "reviewed in", "as
 * summarised in an umbrella review", "a later commentary reports that", "the 2024 study describes", "is described as",
 * "second-hand". A sentence that has its own words for the study ("Ranehill et al. describe the original") does not. Read as version 6 reads them: a change to
 * this list is a new check version.
 */
const REPORTED = new RegExp(
  [
    String.raw`\b(?:reported|cited|reviewed|summari[sz]ed|described|noted|discussed|quoted|recounted|surveyed|synthesi[sz]ed)\s+(?:in|by)\b`,
    String.raw`\baccording\s+to\b`,
    String.raw`\b(?:citing|quoting)\b`,
    String.raw`\b(?:reports?|notes?|describes?|summari[sz]es?|recounts?|cites?)\s+that\b`,
    String.raw`\b(?:review|reviews|commentary|comment|meta-analysis|summary|secondary\s+(?:paper|source|account|study))\b[^.;]*?\b(?:reports?|reported|notes?|noted|describes?|described|summari[sz]es?|summari[sz]ed|cites?|cited|recounts?)\b`,
    String.raw`\b(?:study|studies|paper|papers|authors|review|reviews|commentary|replication|replications)\s+(?:describes?|identif(?:y|ies)|reports?|notes?|lists?|cites?|summari[sz]es?|says?)\b`,
    String.raw`\b(?:is|are|was|were)\s+(?:described|reported|listed|cited|summari[sz]ed)\s+(?:as|by|in)\b`,
    String.raw`\bsecond-?hand\b`,
  ].join("|"),
  "i",
)

/** True when a sentence says its finding is reported by another work, as version 6 reads it. */
export function reports(sentence: string) {
  return REPORTED.test(sentence)
}

/**
 * Checks one citation against the claim's sources. When any cited source has no stored authors, the citation cannot be
 * checked and passes: missing data is never a failing grade. A name that is a word of a cited source's title or venue
 * ("World Values Survey (2019)") is the work's name. A name found in the claim's quotes passes when the sentence also
 * names an author of a cited source: "Smith (2024), citing Ranehill et al. (2015)" says who reports it. A name that is
 * an author of a source another sentence cites passes, as a contrast. A year fails only when no cited source by that
 * author is within `YEARS` of it.
 *
 * A single name before a year is read as an author's when the library holds a work by that name, or when the claim's
 * quotes name it and the sentence names no author of the cited sources: that case in its one-author form,
 * "Ranehill (2015)" credited with what a 2024 paper reports. Otherwise "Brexit (2016)" and "the United States (2019)"
 * are left alone.
 */
export function problem(mention: Mention, sources: readonly Cited[], context: Context): Problem | undefined {
  if (sources.length === 0 || sources.some((source) => source.authors.length === 0)) return undefined
  const sentence = new Set(words(context.sentence))
  const quoted = new Set(words(context.quoted))
  const inLibrary = (name: string) => context.library().some((source) => authored(name, source))
  const named = (source: Cited) =>
    source.authors.some((item) => surname(item.family).every((word) => sentence.has(word)))
  if (!mention.strong && !inLibrary(mention.names[0]!)) {
    const reported = surname(mention.names[0]!).every((word) => quoted.has(word)) && !sources.some(named)
    if (mention.afterArticle || !reported) return undefined
  }
  for (const name of [...mention.listed.filter(inLibrary), ...mention.names]) {
    const by = sources.filter((source) => authored(name, source))
    if (by.length > 0) {
      if (mention.year === undefined || name !== mention.names[0]) continue
      const years = by.flatMap((source) => (source.year === undefined ? [] : [source.year]))
      if (years.length === 0 || years.some((year) => Math.abs(year - mention.year!) <= YEARS)) continue
      return { kind: "year", name, years: [...new Set(years)].toSorted() }
    }
    const wanted = surname(name)
    const titled = sources.some((source) => {
      const own = new Set(words(`${source.title ?? ""} ${source.container ?? ""}`))
      return wanted.every((word) => own.has(word))
    })
    if (titled) continue
    if (wanted.every((word) => quoted.has(word)) && sources.some(named)) continue
    if (context.reported === true && wanted.every((word) => quoted.has(word))) continue
    if (context.elsewhere.some((source) => authored(name, source))) continue
    return { kind: "author", name, quoted: wanted.every((word) => quoted.has(word)) }
  }
  return undefined
}

/** A cited source as an operator reads it: its authors, year and title, never its id. */
export function describe(source: Cited) {
  const families = source.authors.map((item) => item.family)
  const authors =
    families.length === 0
      ? "an unnamed author"
      : families.length > 3
        ? `${families[0]} et al.`
        : families.length === 1
          ? families[0]!
          : `${families.slice(0, -1).join(", ")} and ${families.at(-1)}`
  return `${authors}${source.year === undefined ? "" : ` (${source.year})`}${source.title === undefined ? "" : `, "${source.title}"`}`
}

/** A source as a sentence cites it: "Barel (2024)", "Barel and Cohen (2024)", "Barel et al. (2024)". */
export function short(source: Cited) {
  const families = source.authors.map((item) => item.family)
  const authors =
    families.length === 0
      ? "its authors"
      : families.length === 1
        ? families[0]!
        : families.length === 2
          ? `${families[0]} and ${families[1]}`
          : `${families[0]} et al.`
  return `${authors}${source.year === undefined ? "" : ` (${source.year})`}`
}

/** A citation as a finding's key names it: its words folded, so a redraft that keeps the citation keeps the key. */
export function key(mention: Mention) {
  return words(mention.written).join(" ")
}

const PARTICLES = new Set("van von de der den del della di da du la le dos das ter ten bin al el".split(" "))

/** A family name's words without particles ("van der Berg" is "berg"). */
function surname(family: string) {
  const all = words(family)
  const kept = all.filter((word) => !PARTICLES.has(word))
  return kept.length > 0 ? kept : all
}

const FOLD: Record<string, string> = { ß: "ss", æ: "ae", œ: "oe", ø: "o", ł: "l", đ: "d", ð: "d", þ: "th", ı: "i" }

/** Lowercase words with accents and punctuation gone; a hyphen inside a name splits it ("Lévi-Strauss"). */
function words(value: string): string[] {
  // `[^<>]`, not `[^>]`: a scan for a tag's end stops at the next `<`, so many unclosed `<` stay linear.
  return value
    .replace(/<[^<>]+>/g, " ")
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[ßæœøłđðþı]/g, (letter) => FOLD[letter] ?? letter)
    .replace(/(\p{L})-\s+(\p{L})/gu, "$1$2")
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word !== "")
}
