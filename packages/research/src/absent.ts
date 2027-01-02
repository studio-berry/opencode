export * as Absent from "./absent.js"

import { ALONE, HELD, NOT, NOUN, OPENS, OWN, PATTERNS, REPORTED, STRONGER, WHOLE } from "./denial.js"

/**
 * Whether a sentence tells its reader that the library lacks something: support for an account, or a figure, a date, a
 * period or a measure. Words only, no model. It is wider than `Denial.find`, which leaves missing figures and periods
 * alone because it only matters beside a contrary quote. Here the sentence is held against a search of every source,
 * so "no source gives the 2023 rate", "there are no data after 2016" and "the rate could not be found" all count: a
 * hedge still tells the reader that the fact is missing.
 *
 * It leaves alone what a named work or its authors found, what some of the sources lack, a limit on what one finding
 * shows ("does not by itself establish"), and what the run did not get to ("ran out of time before opening").
 *
 * GUESS: a word rule misses wordings nobody listed, and one sentence in many will be read wrongly. A refusal costs the
 * writer one rewrite, so the check that uses this refuses a bounded number of times.
 */

const TELL =
  "(?:state|give|report|measure|quantify|provide|specify|record|estimate|contain|hold|have|include|offer|present|publish|list|name|cover|reach|extend|examine|study|track|test|say|tell|describe|break down|separate|supply)"
const TELLS =
  "(?:states?|gives?|gave|reports?|reported|measures?|measured|quantif(?:y|ies|ied)|provides?|provided|specif(?:y|ies|ied)|records?|recorded|estimates?|estimated|contains?|contained|holds?|held|has|have|had|includes?|included|offers?|presents?|publish(?:es|ed)?|lists?|names?|covers?|covered|reach(?:es)?|extends?|examines?|examined|stud(?:y|ies|ied)|tracks?|tracked|tests?|tested|says?|tells?|describes?|separates?|suppl(?:y|ies))"
const TOLD =
  "(?:stated|given|reported|measured|quantified|provided|specified|recorded|estimated|found|located|identified|established|determined|verified|confirmed|known|available|covered|included|contained|held|present|presented|published|listed|discussed|mentioned|addressed)"
/** What is said to be missing, when the sentence names no source. */
const DATUM =
  "(?:evidence|data|figures?|estimates?|numbers?|statistics?|quantifications?|measure(?:s|ments?)?|surveys?|sources?|stud(?:y|ies)|papers?|information|rates?|shares?|counts?|reports?|records?)"
const KIND =
  "(?:(?:held|available|direct|recent|later|earlier|reliable|comparable|separate|single|quantitative|empirical|published|exact|precise|overall|national|annual|usable|further|other|such|post-?\\d{4}|pre-?\\d{4}) )"
const ONE = "(?:source|study|paper|work|article|report|document|survey|dataset)"
/** Where the answer's own voice says it: the run, or whoever wrote the answer. */
const RUN = "(?:we|i|(?:this|the|our) (?:run|review|search|searches|report|answer|library search))"
/** The library, or the answer's own stock of claims, or some part of the sources named by what they are. */
const BODY = `(?:${WHOLE}|(?:the|these|this run's) (?:claims|record's claims)|(?:the|its|the library's) (?:other|remaining|same|quantitative|empirical|later|earlier|recent) ${NOUN})`
const FROM = `(?:by|in|from|among|across|anywhere in|with|using) (?:anything in |any of |any )?(?:${BODY}|(?:${HELD} )?${ONE})`

const MORE = [
  // The program's own sentence for a gap, copied without naming the gap.
  `^not (?:found|checked):`,
  // "The sources do not state how much", "the library does not cover the years after 2015".
  `${OPENS}${BODY} ${NOT} (?:${TELL}|support|show)\\b`,
  // "The library lacks a figure for", "the sources provide no figure for", "the library has no post-2016 figure".
  `${OPENS}${BODY} (?:lacks?|(?:is|are) without|(?:is|are) missing)\\b`,
  `${OPENS}${BODY} ${TELLS} (?:no|neither|nothing|little or no)\\b`,
  // "None of the sources report", "no source in the library gives", "neither source gives", "nothing in the library says".
  `\\bnone of ${WHOLE} ${TELLS}\\b`,
  `\\bno ${KIND}{0,2}${ONE}s?(?: (?:${HELD}|here|(?:in|from|of) ${WHOLE})){0,2} ${TELLS}\\b`,
  // "No stored source converts technology into a share": of the held sources, whatever they are said not to do.
  `\\bno (?:other )?(?:${HELD}|stored) ${ONE}s? (?:(?:here|(?:in|from|of) ${WHOLE}) )?[a-z]{3,}s\\b`,
  `\\bneither (?:of )?(?:the )?(?:${ONE}|${NOUN}) ${TELLS}\\b`,
  `\\bnothing (?:in|from|among) ${WHOLE} ${TELLS}\\b`,
  // "No source measuring demand after 1991", "no data after 2010", "no figure for 2023".
  `${OPENS}no ${KIND}{0,2}${DATUM} (?:(?:${HELD}|here) )?(?:measuring|covering|giving|reporting|on|for|after|since|before|from|about|beyond|through|in the library)\\b`,
  // "There are no data on turnout"; "there is no evidence of X" may be a result, so it must name the sources.
  `\\bthere(?: is| are| was| were|'s) (?:little or )?(?:no|not any) ${KIND}{0,2}${DATUM}\\b(?! of\\b)`,
  `\\bthere(?: is| are| was| were|'s) (?:little or )?(?:no|not any) ${KIND}{0,2}${DATUM} of [^.;:]{1,100} (?:in|from|among) ${WHOLE}\\b`,
  // "No direct measure of soil depth was available", "no figure for 2023 is given in the sources".
  `\\bno ${KIND}{0,2}${DATUM}(?: (?:for|of|that|on|after|since|before)\\b[^.;:]{0,100})? (?:is|are|was|were|could be|can be) (?:found|given|offered|provided|available|held|present|located)\\b`,
  // "The rate could not be established from the sources", "the 2023 rate is not reported in the library".
  `\\b(?:(?:is|are|was|were|be|been) ?(?:not|n't|never)|(?:cannot|can't|could not|couldn't) be|not) (?:${TOLD}|[a-z]{3,}ed) ${FROM}\\b`,
  `\\b(?:does|do|did) ?(?:not|n't) (?:appear|figure|feature) ${FROM}\\b`,
  // "The 1983 rate was not found", "the dose could not be located": nobody is named as the one who looked.
  `\\b(?:(?:was|were|is|are) ?(?:not|n't)|(?:cannot|can't|could not|couldn't) be) (?:found|located)(?=[.;,]|$)`,
  `\\b(?:is|are|was|were) (?:not available|unavailable|absent|missing) ${FROM}\\b`,
  // "I could not find the 2023 rate", "this run found no estimate", "we were unable to find".
  `\\b${RUN} (?:(?:could|can|did|do|does|was|were|am|is) ?(?:not|n't)(?: able to)?|cannot|(?:was|were|am|is) unable to|failed to) (?:find|locate|see|uncover|establish|determine|verify|confirm|identify)\\b`,
  `\\b${RUN} (?:found|find|finds|saw|located|uncovered|turned up) (?:no|nothing)\\b`,
].map((source) => new RegExp(source, "g"))

/** The statement is itself denied: "it is not true that no source measures demand". */
const DENIED = /\bnot (?:(?:true|the case|right|correct) )?that\b/

/** The words in `text` that say the library lacks something, as written, or undefined when it says no such thing. */
export function find(text: string): string | undefined {
  // Curly apostrophes and runs of white space are one character each, so an index here is an index in `flat`.
  const flat = text
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\s+/g, " ")
    .trim()
  const lower = flat.toLowerCase()
  if (DENIED.test(lower)) return undefined
  if (/^according to (?!the (?:library|sources|evidence))/.test(lower)) return undefined
  // "…, Lind (2011) writes." at the end of the sentence.
  if (
    /, [a-z][^,]{0,60} (?:writes?|wrote|argues?|argued|says?|said|concludes?|concluded|reports?|reported)\.?$/.test(
      lower,
    )
  )
    return undefined
  for (const pattern of [...PATTERNS, ...MORE])
    for (const match of lower.matchAll(pattern)) {
      const before =
        lower.slice(Math.max(0, match.index - 200), match.index) + (/\bthat $/.exec(match[0].slice(0, 5))?.[0] ?? "")
      const after = lower.slice(match.index + match[0].length)
      if (REPORTED.test(before) && !OWN.test(before)) continue
      if (STRONGER.test(after) || ALONE.test(after)) continue
      return flat.slice(match.index, match.index + match[0].length).replace(/^[\s,;:(\u2013\u2014-]+/, "")
    }
  return undefined
}
