export * as Misread from "./misread.js"

import type { Stated } from "./integrity.js"

/**
 * Why a number that no quote states, read literally, is still not an invented one. The integrity check asks this from
 * version 9 on, and only about a number version 8 would report, so version 9 never refuses what version 8 passed.
 *
 * Three causes, each decided from the text alone and without a model:
 *
 * - `power`: the answer writes 10^7 and the extracted text of the paper lost the superscript, so the quote reads 107.
 *   The whole expression has to match, its multiplier included: "3 x 10^7" is not backed by "1.2 x 107".
 * - `scan`: the text recognition of a scanned page read a letter for a digit, so the quote reads "I 700" for 1700.
 *   Only numbers that hold such a letter are read again, and only I, l, i (1) and O, o (0) count.
 * - `label`: the digits belong to a name or a symbol ("Falcon 3-8B", "Orca-2-13B", R^2), or repeat the run's question: a
 *   year it names, or a number with the same word beside it. A percentage is never a label.
 *
 * What it cannot tell: whether a quote's 107 was printed as 10^7 or as 107. A quote that counts something ("107
 * patients") does not back a power, and any other 107 does.
 */
export type Cause = "power" | "scan" | "label"

export interface Given {
  /** The words of the claim's quotes. */
  readonly quotes: readonly string[]
  /** The numbers the claim's quotes and computations state, as version 8 reads them. */
  readonly numbers: readonly number[]
  /** The run's question, as its protocol records it. */
  readonly question: string
  /** The integrity check's own rules, passed in so this file holds no second copy of them. */
  readonly rules: {
    readonly backed: (figure: Pick<Stated, "written" | "value" | "percent">, stated: readonly number[]) => boolean
    readonly figures: (text: string) => readonly Stated[]
    readonly counted: RegExp
    readonly label: RegExp
  }
}

export function cause(text: string, figure: Stated, given: Given): Cause | undefined {
  const power = powerAt(text, figure.index)
  if (power !== undefined) return powerBacked(power, given) ? "power" : undefined
  if (
    given.rules.backed(
      figure,
      given.quotes.flatMap((quote) => rescanned(quote, given.rules.label)),
    )
  )
    return "scan"
  if (!figure.percent && labelled(text, figure, given)) return "label"
  return undefined
}

// ---------------------------------------------------------------------------------------------------------------
// Powers of ten

const DECIMAL = String.raw`\d+(?:,\d{3})*(?:\.\d+)?`
const TIMES = String.raw`\s?(?:[×xX*·⋅∙]|\\times|\\cdot)\s?`
/** A power of ten whose exponent is marked: 10^7, 10^{-3}, 10**7, 10<sup>7</sup>, 10⁷, each with or without "1.2 ×". */
const POWER = new RegExp(
  String.raw`(?<![\w.])(?:(${DECIMAL})${TIMES})?10\s?(?:(?:\^|\*\*|<sup>)\s?\{?\s?([-−–+]?\d+(?:\.\d+)?)|([⁻⁺]?[⁰¹²³⁴⁵⁶⁷⁸⁹]+))`,
  "g",
)
/** "1.2 × 107": a multiplier says that what follows is a power, so its exponent may be set apart or signed. */
const FLAT = new RegExp(
  String.raw`(?<![\w.])(${DECIMAL})${TIMES}10\s?([-−–+]?)\s?([1-9]\d?(?:\.\d+)?)(?![\w%]|[.,]\d)`,
  "g",
)
/** "107" alone. */
const BARE = /(?<![\w.]|\d,)10([1-9]\d?(?:\.\d+)?)(?![\w%]|[.,]\d|\s?(?:%|per ?cent\b))/g

const SUPERSCRIPT = "⁰¹²³⁴⁵⁶⁷⁸⁹"

export interface Power {
  readonly written: string
  readonly index: number
  /** The multiplier as written, or undefined for a bare power. */
  readonly times?: string
  readonly exponent: number
}

const plain = (written: string) => Number(written.replaceAll(",", ""))

function powers(text: string): Power[] {
  return [...text.matchAll(POWER)].map((match) => {
    const exponent = (match[2] ?? match[3])
      .replace(/[−–⁻]/, "-")
      .replace(/[+⁺]/, "")
      .replace(/[⁰¹²³⁴⁵⁶⁷⁸⁹]/g, (digit) => String(SUPERSCRIPT.indexOf(digit)))
    return {
      written: match[0],
      index: match.index,
      ...(match[1] === undefined ? {} : { times: match[1] }),
      exponent: Number(exponent),
    }
  })
}

/** The power of ten a sentence writes at this position, when the number there is part of one. */
export function powerAt(text: string, index: number) {
  return powers(text).find((power) => power.index <= index && index < power.index + power.written.length)
}

function powerBacked(power: Power, given: Given) {
  const quoted = given.quotes.flatMap((quote) => [
    ...powers(quote).map((item) => ({ times: plain(item.times ?? "1"), exponent: item.exponent })),
    ...[...quote.matchAll(FLAT)].map((match) => ({
      times: plain(match[1]),
      exponent: Number(match[3]) * (/[-−–]/.test(match[2]) ? -1 : 1),
    })),
    ...[...quote.matchAll(BARE)]
      .filter((match) => !given.rules.counted.test(quote.slice(match.index + match[0].length)))
      .map((match) => ({ times: 1, exponent: Number(match[1]) })),
  ])
  // The plain numbers too: 12,000,000 states 1.2 x 10^7.
  const all = [...quoted, ...given.numbers.map((number) => ({ times: number, exponent: 0 }))]
  const times = plain(power.times ?? "1")
  // A multiplier is read as rounded where it was written; a bare power is exact.
  const slack = power.times === undefined ? 1e-9 : 0.5 * 10 ** -(power.times.split(".")[1]?.length ?? 0) + 1e-9
  return all.some((item) => Math.abs(item.times * 10 ** (item.exponent - power.exponent) - times) <= slack)
}

// ---------------------------------------------------------------------------------------------------------------
// Letters read for digits

/** A number with letters among its digits, or a lone I before a group of three. A group holds a digit, or is all O. */
const SCANNED =
  /(?<![\p{L}\p{N}_.,-])([\dIliOo]+)((?:(?:, ?| )(?:(?=[IliOo]{0,2}\d)[\dIliOo]{3}|[Oo]{3})(?![\p{L}\p{N}]))*)(\.[\dIliOo]+)?(?![\p{L}\p{N}_])/gu

/** Words before a Roman I: "Type I 700 cells" does not say 1700. */
const ROMAN =
  /\b(?:groups?|types?|class|stage|grade|level|model|war|act|title|category|cohort|arm|factor|division|schedule|sample|panel|zone|region|cluster|list|book|volume|series|and|or)\s*$/i

/** The numbers a scanned quote states once letters are read as the digits they look like. */
export function rescanned(quote: string, label: RegExp): number[] {
  return [...quote.matchAll(SCANNED)].flatMap((match) => {
    const [written, first, groups, decimals = ""] = match
    if (!/[IliOo]/.test(written)) return []
    const lone = /^[Il]$/.test(first)
    // "lO" and "IOO" are ten and a hundred; "oil", "Il" and a lone "I" are words.
    if (!/\d/.test(first) && !/^[Il]O+$/.test(first) && !(lone && (groups !== "" || /\d/.test(decimals)))) return []
    if (groups !== "" && first.length > 3) return []
    if (lone) {
      const before = quote.slice(Math.max(0, match.index - 40), match.index)
      if (label.test(before) || ROMAN.test(before)) return []
    }
    return [Number(written.replace(/[Ili]/g, "1").replace(/[Oo]/g, "0").replace(/[, ]/g, ""))]
  })
}

// ---------------------------------------------------------------------------------------------------------------
// Names, symbols and the question's own words

/** Capitalized only because they start a sentence, so no name: "Between 3-8B". */
const OPENER =
  /^(?:about|above|across|after|all|almost|an?|and|approximately|around|as|at|before|below|between|but|by|for|from|in|just|least|most|nearly|of|on|only|or|over|roughly|some|than|the|these|those|to|under|up|with)$/i
/** A size range in a name, which would otherwise read as an amount: the 3-8B of "Falcon 3-8B". */
const SIZE = /^\d+(?:\.\d+)?-\d+(?:\.\d+)?[BMK]$/
const KIND = /^["'”’)]*\s+(?:models?|variants?|versions?|checkpoints?|configurations?)\b/i

function labelled(text: string, figure: Stated, given: Given) {
  const before = text.slice(Math.max(0, figure.index - 80), figure.index)
  const after = text.slice(figure.index + figure.written.length, figure.index + figure.written.length + 80)
  // The exponent of a symbol or a unit: R^2, m^-2.
  if (/[\p{L})\]]\s?(?:\^\s?\{?|<sup>)\s?[-−–+]?$/u.test(before)) return true
  const head = /[\w.-]*$/.exec(before)![0]
  const tail = /^[\w-]*(?:\.\w+)*/.exec(after)![0]
  // Inside a hyphenated name: the 13 of Orca-2-13B.
  if (/^[A-Za-z]/.test(head) && head.endsWith("-") && (/[A-Z\d]/.test(head) || /^[A-Za-z]/.test(tail))) return true
  const ahead = before.slice(0, before.length - head.length)
  const name = /(?:^|[^\w])([A-Z]\w*) $/.exec(ahead)?.[1]
  if (
    SIZE.test(head + figure.written + tail) &&
    ((name !== undefined && !OPENER.test(name)) || KIND.test(after.slice(tail.length)))
  )
    return true
  // A name the evidence or the question writes in one piece: "Falcon 3" for Falcon3.
  if (name !== undefined && head === "" && !OPENER.test(name) && /[A-Za-z]/.test(name)) {
    const glued = new RegExp(String.raw`(?<!\w)${name}${escape(figure.written)}(?![\d]|[.,]\d)`, "i")
    if ([given.question, ...given.quotes].some((source) => glued.test(source))) return true
  }
  return asked(text, figure, given)
}

/** Repeats the question: a year it names, or its number with the same word beside it ("500 mg", "8-hour"). */
function asked(text: string, figure: Stated, given: Given) {
  const year = isYear(text, figure, given)
  const beside = neighbours(text, figure)
  return given.rules
    .figures(given.question)
    .concat(years(given.question))
    .some((item) => {
      if (item.percent || item.value !== figure.value) return false
      if (year && isYear(given.question, item, given)) return true
      const there = neighbours(given.question, item)
      return (
        (beside.next !== undefined && beside.next === there.next) ||
        (beside.name !== undefined && beside.name === there.name)
      )
    })
}

/** Every four-digit number, since the check's own reading leaves out a year in year context. */
function years(text: string): Stated[] {
  return [...text.matchAll(/(?<![\w.,])\d{4}(?![\w%]|[.,]\d)/g)].map((match) => ({
    written: match[0],
    index: match.index,
    value: Number(match[0]),
    percent: false,
  }))
}

/** A year, unless it counts something: "1887 hands" is a count, "the 1887 hands" and "the 1887 survey" are not. */
function isYear(text: string, figure: Stated, given: Given) {
  const after = text.slice(figure.index + figure.written.length)
  return (
    /^\d{4}$/.test(figure.written) &&
    figure.value >= 1500 &&
    figure.value <= 2100 &&
    !given.rules.counted.test(after) &&
    (!/^ [a-z]+[^\Ws]s\b/.test(after) ||
      /\b(?:the|this|that|its|their|our|each|every) $/i.test(text.slice(Math.max(0, figure.index - 10), figure.index)))
  )
}

function neighbours(text: string, figure: Stated) {
  const next = /^[ -]?([A-Za-z]+)/.exec(text.slice(figure.index + figure.written.length))?.[1]
  const name = /(?:^|\W)([A-Z]\w*)[ -]$/.exec(text.slice(Math.max(0, figure.index - 40), figure.index))?.[1]
  return {
    next:
      next === undefined || OPENER.test(next) || /^(?:is|are|was|were|has|had|have)$/i.test(next)
        ? undefined
        : singular(next),
    name: name === undefined || OPENER.test(name) ? undefined : name,
  }
}

const singular = (word: string) => word.toLowerCase().replace(/(?<=\w{2})s$/, "")
const escape = (text: string) => text.replace(/[.\\]/g, "\\$&")
