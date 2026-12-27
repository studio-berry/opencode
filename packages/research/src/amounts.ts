export * as Amounts from "./amounts.js"

import type { Stated } from "./integrity.js"

/**
 * One amount written two ways. The integrity check compares digits, and from version 9 on it also reads:
 *
 * - `12 thousand` as 12,000 and `1.2 million` as 1,200,000. In a quote it no longer states the 12 alone.
 * - `16,8` as 16.8, where the comma can only be a decimal one. In a quote it no longer states 16 and 8.
 * - `twelve` as 12, in a quote.
 *
 * All of it is decided from the text alone. Where a text can be read both ways ("12 to 15 thousand", "in 2019,45
 * patients") both readings count, so a sentence that copies its quote is not refused.
 *
 * A number word is held to more than a digit is, since prose is full of them: "twelve" backs 12 only where the same noun
 * follows both, and "twelve percent" backs only 12%. A longer number ("three hundred and forty") backs its figure
 * wherever it stands. A sentence that is refused for this can still use the quote's own word.
 */

/** What the check reads as a number, and where: the pattern of `integrity.ts`, passed in so this file has no copy. */
export interface Rules {
  readonly number: RegExp
  readonly label: RegExp
  readonly counted: RegExp
  readonly backed: (figure: Pick<Stated, "written" | "value" | "percent">, stated: readonly number[]) => boolean
}

interface Token {
  readonly index: number
  readonly end: number
  /** Digits with a decimal point and no separators. */
  readonly digits: string
  /** The comma may be a separator instead, or the number may stand alone, so the plain reading counts too. */
  readonly both: boolean
}

// ---------------------------------------------------------------------------------------------------------------
// Decimal commas

/** 16,8 and 0,812, with thousands set apart by points or spaces: 1.234,5 and 1 234,5. Three decimals need a leading 0. */
const COMMA =
  /(?<![\w.,])(?:(\d{1,3}(?:\.\d{3}){1,4}|\d{1,3}(?:[ \u00a0\u202f]\d{3}){1,4}|\d{1,9}),(\d{1,2}|\d{4,9})|(0),(\d{3}))(?![\d]|[.,]\d|[A-Za-z]+\d)/g
/** Words before numbers that are listed: "refs 12,13", "weeks 4,8". */
const LISTED =
  /(?:\brefs?\.?|\breferences?|\bnos?\.|\bnumbers|\bgrades|\bweeks|\bdays|\bmonths|\byears|\barms|\bitems)\s*$/i

function commas(text: string, rules: Rules): Token[] {
  return [...text.matchAll(COMMA)].flatMap((match) => {
    const whole = (match[1] ?? match[3]).replace(/[^\d]/g, "")
    const part = match[2] ?? match[4]
    const end = match.index + match[0].length
    const before = text.slice(Math.max(0, match.index - 40), match.index)
    const after = text.slice(end, end + 40)
    // A list: "Tables 3,4", "[12,13]", "F(2,45)", "2019,2020".
    if (rules.label.test(before) || LISTED.test(before)) return []
    if (/\[$/.test(before) && /^\]/.test(after)) return []
    if (/\w\($/.test(before) && /^\)/.test(after)) return []
    if (/^\d{4}$/.test(match[1] ?? "") && part.length === 4) return []
    // A date whose space was lost: "Aug. 14,1920".
    if (/^(?:1[5-9]|20)\d\d$/.test(part)) return []
    const both =
      (/\($/.test(before) && /^\)/.test(after)) ||
      /\bage[ds]?\s$/i.test(before) ||
      // The extracted text lost a space after a comma: "In 2019,45 patients", "Of 120,45 hands".
      /^(?:1[5-9]|20)\d\d$/.test(match[1] ?? "") ||
      /\bOf (?:the )?$/.test(before) ||
      rules.counted.test(after)
    return [{ index: match.index, end, digits: `${whole}.${part}`, both }]
  })
}

// ---------------------------------------------------------------------------------------------------------------
// Scales

const SCALES: Readonly<Record<string, number>> = { hundred: 2, thousand: 3, million: 6, billion: 9, trillion: 12 }
const SCALE = String.raw`(?:hundred|thousand|million|billion|trillion)s?`
const SCALED = new RegExp(String.raw`^[\s-]{1,2}(${SCALE}(?:\s${SCALE})?)\b`, "i")
/** Read in an answer alone, beside the plain reading. */
const SHORT = /^\s?(mn|mln|bn)\b/i
/** Units as well: "5 K" is a temperature, "5 m" a length. They scale an amount of money alone, as in "$5K". */
const SHORT_MONEY = /^\s?(k|m|mn|mln|bn|b|tn)\b/i
const MONEYED = /[$£€¥]\s?(?:\d[\d.,]{0,15}\s?(?:k|m|b|[mbt]n)?(?:\s?[-–—]\s?| (?:to|and|or) ))?$/i
const SHORTS: Readonly<Record<string, number>> = { k: 3, m: 6, mn: 6, mln: 6, bn: 9, b: 9, tn: 12 }
/** The rest of a range or list whose last number carries the scale: the "to 15 thousand" of "12 to 15 thousand". */
const SHARED = new RegExp(
  String.raw`^(?: in \d{4})?(?:(?:\s?[-–—/,]\s?|,? (?:and|or|to|versus|vs\.?) )(?:(?:about|almost|nearly|over|some) )?[$£€]?(?:\d{1,3}(?:,\d{3}){1,4}|\d{1,12})(?:\.\d{1,6})?(?![\d.]?\d)(?: in \d{4})?){1,6}[\s-]{1,2}(${SCALE})\b`,
  "i",
)
/** "in thousands", "(million)": a scale the sentence states once for all its numbers. */
const STATED = new RegExp(String.raw`(?:\bin |\()(?:[\w$£€]{1,12} (?:of )?)?(${SCALE})\b`, "gi")

const power = (words: string) =>
  words
    .toLowerCase()
    .split(/\s/)
    .reduce((sum, word) => sum + SCALES[word.replace(/s$/, "")], 0)
const times = (digits: string, exponent: number) => Number(`${digits}e${exponent}`)
const plain = (written: string) => written.replaceAll(",", "")

// ---------------------------------------------------------------------------------------------------------------
// Number words

const ONES =
  "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(
    " ",
  )
const TENS = "twenty thirty forty fifty sixty seventy eighty ninety".split(" ")
const WORD = `(?:${[...ONES].reverse().concat(TENS, Object.keys(SCALES)).join("|")})`
const WORDS = new RegExp(String.raw`(?<![\w-])(?:an? )?${WORD}(?:(?:-|\s|\sand\s)${WORD}){0,12}(?!\w)`, "gi")
/** What makes the words before it a part or a place: "two-thirds", "twenty-first", "one half". */
const PART =
  /^[\s-](?:half|halves|quarters?|first|second|(?:third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|twentieth|hundredth|thousandth|millionth)s?)\b/i
/** "Type two cells": a name's number, as after the labels of `integrity.ts`. */
const NAMED =
  /\b(?:groups?|types?|class|stage|grade|level|model|war|act|title|category|cohort|arm|factor|division|schedule|sample|panel|zone|region|cluster|list|book|volume|series|half|quarter)\s+$/i
const STOP =
  /^(?:and|or|but|nor|while|who|whom|whose|that|which|than|then|in|at|on|for|with|by|from|to|as|per|is|are|was|were|be|been|has|had|have|did|does)$/i
const PERCENT = /^\s?(?:%|per\s?cent\b)/i
const MONEY: Readonly<Record<string, string>> = { $: "dollar", "£": "pound", "€": "euro", "¥": "yen" }

interface Worded {
  readonly value: number
  readonly percent: boolean
  /** One word long, so it counts only for the nouns that follow it. */
  readonly short: boolean
  readonly nouns: readonly string[]
  /** Nothing follows it in its clause: "the count was twelve". */
  readonly last: boolean
}

/** The value of number words that make one number, or undefined. "And" joins only after a hundred or more. */
function valueOf(words: readonly string[]): number | undefined {
  let total = 0
  // What stands before the next scale, and the largest part it may still take: 100 after "hundred", 10 after "twenty".
  let group = 0
  let room = 1_000
  let ceiling = Infinity
  let open = false
  for (const [index, word] of words.entries()) {
    if (word === "and") {
      if (index === 0 || index === words.length - 1 || !(words[index - 1] in SCALES)) return undefined
      continue
    }
    const one = ONES.indexOf(word)
    const ten = TENS.indexOf(word)
    if (one >= 0 || ten >= 0) {
      const value = one >= 0 ? one : (ten + 2) * 10
      if (value >= room || (value === 0 && words.length > 1)) return undefined
      group += value
      room = ten >= 0 ? 10 : 0
      open = true
      continue
    }
    if (!open) return undefined
    if (word === "hundred") {
      if (group === 0 || group >= 100) return undefined
      group *= 100
      room = 100
      continue
    }
    const scale = 10 ** SCALES[word]
    if (scale >= ceiling) return undefined
    total += group * scale
    ceiling = scale
    group = 0
    room = 1_000
    open = false
  }
  return total + group
}

/** The nouns after a number, up to the next clause or preposition. "Of" is read past: "twelve of the forty hands". */
function nouns(after: string) {
  const near = after.slice(0, 60).split(/[.,;:()[\]!?"”]/)[0]
  const words = near.split(/[^\p{L}\d]+/u).filter((word) => word !== "")
  const stop = words.findIndex((word) => STOP.test(word))
  return words
    .slice(0, stop === -1 ? 5 : Math.min(stop, 5))
    .filter((word) => /^\p{L}{2,}$/u.test(word) && !/^(?:of|the|its|their|other|more|new)$/i.test(word))
    .filter((word) => !new RegExp(`^${WORD}$`, "i").test(word))
    .map((word) => word.toLowerCase().replace(/(?<=\w{2})s$/, ""))
}
const ends = (after: string) => /^\s*(?:[.,;:)!?]|$)/.test(after)

function worded(quote: string, rules: Rules): Worded[] {
  return [...quote.matchAll(WORDS)].flatMap((match) => {
    const before = quote.slice(Math.max(0, match.index - 40), match.index)
    if (rules.label.test(before) || NAMED.test(before)) return []
    // "12 thousand" is read with its digits; "half a million" is no million.
    if (/[\d.,][\s-]$|\bhalf (?:of )?$/i.test(before)) return []
    const article = /^an? /i.test(match[0])
    // "A hundred" is one hundred; the "a" of "a two" counts nothing.
    const text = article ? match[0].replace(/^an? /i, "").toLowerCase() : match[0].toLowerCase()
    const first = text.split(/[\s-]/)[0]
    const one = article && first in SCALES
    const words = [...(one ? ["one"] : []), ...text.split(/[\s-]+/)]
    const found: { value: number; from: number; to: number }[] = []
    for (let from = 0; from < words.length; ) {
      let to = words.length
      while (to > from && (words[to] in SCALES || valueOf(words.slice(from, to)) === undefined)) to -= 1
      // "Nineteen eighty-seven" and "two hundred thousandfold" are no plain numbers.
      if (to === from || (to < words.length && words[to] !== "and")) return []
      found.push({ value: valueOf(words.slice(from, to))!, from, to })
      from = to + 1
    }
    const after = quote.slice(match.index + match[0].length, match.index + match[0].length + 80)
    return found.flatMap((item) => {
      const final = item.to === words.length
      if (final && PART.test(after)) return []
      const length = item.to - item.from
      return [
        {
          value: item.value,
          percent: final && PERCENT.test(after),
          short: length === 1 || (one && length === 2 && item.from === 0),
          nouns: final ? nouns(after) : [],
          last: final && ends(after),
        },
      ]
    })
  })
}

// ---------------------------------------------------------------------------------------------------------------
// What a quote states, and whether it backs a figure

export interface Quoted {
  readonly numbers: readonly number[]
  readonly words: readonly Worded[]
}

/** The numbers a quote states. A scale or a decimal comma is read with its digits, which then state nothing alone. */
export function quoted(quote: string, rules: Rules): Quoted {
  const decimals = commas(quote, rules)
  const within = new Map(
    decimals.flatMap((item) =>
      Array.from({ length: item.end - item.index }, (_, at) => [item.index + at, item] as const),
    ),
  )
  const literal = [...quote.matchAll(rules.number)].map((match) => {
    const decimal = within.get(match.index)
    return {
      index: match.index,
      end: match.index + match[0].length,
      digits: plain(match[0]),
      both: false,
      dropped: decimal !== undefined && !decimal.both,
    }
  })
  const tokens = [...literal.filter((item) => !item.dropped), ...decimals]
  return {
    numbers: tokens.flatMap((item) => {
      const after = quote.slice(item.end, item.end + 120)
      const scale = SCALED.exec(after)?.[1]
      if (scale !== undefined) return [times(item.digits, power(scale))]
      const shared = SHARED.exec(after)?.[1]
      return [Number(item.digits), ...(shared === undefined ? [] : [times(item.digits, power(shared))])]
    }),
    words: worded(quote, rules),
  }
}

/** Whether a figure of a sentence is one of these amounts, however either is written. */
export function backs(
  text: string,
  figure: Stated,
  given: { readonly numbers: readonly number[]; readonly words: readonly Worded[] },
  rules: Rules,
) {
  if (rules.backed(figure, given.numbers)) return true
  const decimal = commas(text, rules).find((item) => item.index <= figure.index && figure.index < item.end)
  const digits = decimal?.digits ?? plain(figure.written)
  const end = decimal?.end ?? figure.index + figure.written.length
  const after = text.slice(end, end + 120)
  const percent = PERCENT.test(after)
  const value = Number(digits)
  if (decimal !== undefined && rules.backed({ written: digits, value, percent }, given.numbers)) return true
  if (!percent) {
    const paid = MONEYED.test(text.slice(Math.max(0, figure.index - 40), figure.index))
    const short = (paid ? SHORT_MONEY : SHORT).exec(after)?.[1]
    const own = SCALED.exec(after)?.[1]
    const scales =
      own !== undefined
        ? [power(own)]
        : [
            ...(short === undefined ? [] : [SHORTS[short.toLowerCase()]]),
            ...[SHARED.exec(after)?.[1], ...[...text.matchAll(STATED)].map((match) => match[1])].flatMap((word) =>
              word === undefined ? [] : [power(word)],
            ),
          ]
    const places = digits.split(".")[1]?.length ?? 0
    // Rounded where it was written: 1.2 million is 1,234,567 to one decimal.
    if (
      scales.some((scale) =>
        given.numbers
          .concat(given.words.filter((word) => !word.short && !word.percent).map((word) => word.value))
          .some((number) => Math.abs(number - times(digits, scale)) <= 0.5 * 10 ** (scale - places) + 1e-9),
      )
    )
      return true
    if (own !== undefined) return false
  }
  const money = MONEY[/([$£€¥])\s?$/.exec(text.slice(0, figure.index))?.[1] ?? ""]
  const beside = [...nouns(after), ...(money === undefined ? [] : [money])]
  return given.words.some(
    (word) =>
      word.value === value &&
      word.percent === percent &&
      (percent ||
        !word.short ||
        word.nouns.some((noun) => beside.includes(noun)) ||
        // "The two" ends a clause in any prose; a larger number there is a count.
        (word.last && word.value > 2 && ends(after) && money === undefined)),
  )
}
