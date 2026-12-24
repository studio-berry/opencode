export * as Denial from "./denial.js"

/**
 * Whether a sentence says the library or its sources do not support something, or hold nothing on it. Words only, no
 * model: it reads the ways English says this of a body of sources ("the library does not support", "none of the sources
 * back", "there is no evidence that", "is not supported by the sources", "the sources are silent on") and knows nothing
 * of any topic.
 *
 * It leaves alone what is not that statement: sources said to disagree, a figure, date or ranking said not to be given
 * ("the sources do not state how much"), support said to be partial ("does not fully support", "not X alone"), some of
 * the sources ("two of the sources do not support"), an exception named in the sentence ("apart from Lind"), and what a
 * named work says ("Lind found no evidence that").
 *
 * A word rule misses wordings nobody listed. A match here only matters when the record holds a contrary quote (see
 * `contrary.ts`), so the rule is kept to plain statements rather than widened to catch every paraphrase.
 */

/** The pieces below are shared with `absent.ts`. A change to any changes what both read, and so both checks' versions. */
export const NOUN =
  "(?:sources|evidence|literature|record|papers|studies|documents|articles|reports|materials|research|works|passages|quotes)"
export const PLACE = "(?:library|collection|corpus)"
export const HELD =
  "(?:available|held|cited|stored|reviewed|collected|gathered|existing|current|underlying|retrieved|quoted|read|used)"
const COUNT = "(?:\\d{1,3}|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|dozen)"

/** The library or its sources as a whole. "Two of the sources" and "the ministry's records" are not that. */
export const WHOLE = [
  "(?:(?:the|this|these|our|its|all|any|all of the|any of the|either of the) )?",
  `(?:${COUNT} )?(?:${HELD} )?`,
  `(?:${PLACE}(?:'s)?(?: ${COUNT})?(?: ${HELD})?(?: ${NOUN})?|${NOUN})`,
  `(?: (?:${HELD}|here|(?:we|i) (?:hold|held|have|read)|themselves|itself|as a whole|(?:in|of|from) (?:the|this|our) (?:${PLACE}|record|run))){0,3}`,
].join("")

/** Where a subject may start: the sentence, a clause, or after a word that opens one. */
export const OPENS =
  "(?:^|[,;:(\\u2013\\u2014-] ?|\\b(?:that|and|but|so|because|while|whereas|although|though|since|yet|as|thus|therefore|overall|here|currently) )"

export const NOT =
  "(?:(?:do|does|did|can|could|would)(?: not|n't)|cannot|can't|fails? to|failed to|never)(?:,? (?:actually|really|in fact|however|itself|themselves|at all),?)?"

/** What sources do when they back something, or speak of it at all. */
const BACK =
  "(?:support|back(?: up)?|bear out|substantiate|corroborate|endorse|favou?r|mention|address|discuss|cover|document|link|connect|tie|attribute|blame|identify|point to|(?:show|indicate|suggest|report|find|say) that)"
const BACKS =
  "(?:supports?|backs?(?: up)?|bears? out|substantiates?|corroborates?|endorses?|favou?rs?|mentions?|address(?:es)?|discuss(?:es)?|covers?|documents?|links?|connects?|ties?|attributes?|blames?|identif(?:y|ies)|points? to|(?:shows?|indicates?|suggests?|reports?|finds?|says?) that)"
const BACKED =
  "(?:supported|backed(?: up)?|borne out|substantiated|corroborated|endorsed|mentioned|addressed|discussed|covered|documented|found)"
const HAS = "(?:contain|hold|have|include|offer|provide|give|find|present|supply)"
const HASS =
  "(?:contains?|holds?|has|have|includes?|offers?|provides?|gives?|finds?|found|presents?|suppl(?:y|ies)|shows?|yields?)"

/** What a library holds on a subject, when it holds something. */
export const THING =
  "(?:supporting |relevant |published |empirical )?(?:evidence|support|backing|sources?|stud(?:y|ies)|papers?|works?|research|articles?|reports?|documents?|indication|basis|reason|mention|discussion|data|information|material)"

export const PATTERNS = [
  // "The library does not support X", "the sources fail to back X", "nor do the sources support X".
  `${OPENS}${WHOLE}(?:, [^.;:,]{1,30},)? ${NOT} ${BACK}\\b`,
  `\\bn(?:or|either) (?:do|does|did|can|could) ${WHOLE} ${BACK}\\b`,
  // "The library does not hold any evidence for X".
  `${OPENS}${WHOLE} ${NOT} ${HAS} (?:any |a |an )?${THING}\\b`,
  // "The library holds no evidence for X", "the sources say nothing about X", "the library has nothing on X".
  `${OPENS}${WHOLE} ${HASS} (?:little or )?no ${THING}\\b`,
  `${OPENS}${WHOLE} (?:says?|${HASS}) nothing (?:on|about|to support|that|to suggest|to show|linking)\\b`,
  `${OPENS}${WHOLE} (?:gives?|offers?|lends?) [^.;:,]{1,60} no (?:support|backing)\\b`,
  `${OPENS}${WHOLE} (?:lacks?|(?:is|are) without) (?:any |a )?${THING}\\b`,
  `${OPENS}${WHOLE} (?:is|are|remains?) silent (?:on|about|as to)\\b`,
  // "None of the sources support X", "no source in the library links X to Y", "neither source supports X".
  `\\bnone of ${WHOLE} ${BACKS}\\b`,
  `\\bnone of ${WHOLE} ${HASS} (?:any )?${THING}\\b`,
  `\\bno (?:${HELD} )?(?:source|study|paper|work|article|report|document|evidence|research)s?(?: (?:${HELD}|here|(?:in|from|of) ${WHOLE})){0,2} ${BACKS}\\b`,
  `\\bno (?:sources|studies|papers|works|articles|reports|documents)(?: (?:${HELD}|here|(?:in|from|of) ${WHOLE})){0,2} ${BACK}\\b`,
  `\\bneither (?:the |of the )?(?:source|study|paper|${NOUN})(?: nor (?:the )?${NOUN})?(?: (?:in|from|of) ${WHOLE})? ${BACKS}\\b`,
  `\\bnothing (?:in|from|among) ${WHOLE} (?:${BACKS}|points? to|speaks? (?:to|of|for))\\b`,
  // "There is no evidence that X", "no evidence was found for X", "we found no support for X".
  // "No evidence of X" is as often a result ("no evidence of earlier trends"), so it counts only when it names the sources.
  `\\bthere(?: is| are| was| were|'s) (?:little or )?(?:no|not any) ${THING}\\b(?! of\\b)`,
  `\\bthere(?: is| are| was| were|'s) (?:little or )?(?:no|not any) ${THING} of [^.;:,]{1,100} (?:in|from|among) ${WHOLE}\\b`,
  `\\bno (?:evidence|support|backing|indication|mention)(?: (?:for|of|that|on)\\b[^.;:]{0,100})? (?:is|was|were|could be|can be) (?:found|given|offered|provided|available|held|present|located)\\b`,
  `\\b(?:we|i|this (?:run|review|search|report|answer)|the (?:run|review|search|searches)) (?:found|find|finds|saw|located|uncovered|turned up) (?:no ${THING}|nothing (?:on|about|to|that))\\b`,
  `\\b(?:we|i|this (?:run|review|search|report|answer)|the (?:run|review|search|searches)) (?:(?:could|can|did|do|does) ?(?:not|n't)|cannot) (?:find|locate|see|uncover) (?:any )?${THING}\\b`,
  // "X is not supported by the sources", "X is unsupported in the library", "X finds no support in the sources".
  `\\b(?:(?:is|are|was|were|be|been) ?(?:not|n't|never)|cannot be|can't be|not) ${BACKED} (?:by|in|from|among|anywhere in) (?:anything in |any of )?${WHOLE}\\b`,
  `\\bunsupported (?:by|in) ${WHOLE}\\b`,
  // "X is not supported.", "X is not supported as a cause", "X is not a supported explanation".
  `\\b(?:is|are|was|were) ?(?:not|n't) (?:supported|backed|borne out)(?: as (?:a|an|the) [a-z-]+)?(?=[.;:,]|$| by ${WHOLE}\\b)`,
  `\\b(?:is|are|was|were) ?(?:not|n't) (?:a )?supported (?:cause|reason|explanation|account|factor|claim|view)s?\\b`,
  `\\b(?:goes|go|is|are) unmentioned (?:by|in|among) ${WHOLE}\\b`,
  `\\b(?:do|does|did) ?(?:not|n't) (?:appear|figure|feature) (?:anywhere )?in ${WHOLE}\\b`,
  `\\b(?:ha(?:s|ve|d)|finds?|found|receives?|gets?|enjoys?) no (?:support|backing|basis) (?:in|from|among) ${WHOLE}\\b`,
  `\\blacks? (?:any )?(?:support|backing|evidence) (?:in|from|among) ${WHOLE}\\b`,
  // "Evidence for X is absent", "support for X is missing from the library".
  `\\b(?:evidence|support|backing)\\b[^.;:]{0,100} (?:is|are|was) (?:absent|missing|lacking|non-?existent)(?= (?:from|in|here|and|but)\\b|[.;:,]|$)`,
].map((source) => new RegExp(source, "g"))

/** Straight after the statement: what is missing is a measure or an answer to a question, not support. */
const MEASURE = new RegExp(
  "^(?: (?:for|on|of|about|as to|that|to|with|giving|stating|any|a|an|the|either|its|their|such|enough|reliable|usable|separate|precise|exact|specific|overall|single|comparable|annual|direct|numerical|quantitative)\\b){0,4} (?:how|whether|which|when|where|why|who|what|figures?|estimates?|numbers?|rates?|percentages?|shares?|sizes?|amounts?|magnitudes?|values?|dates?|breakdowns?|rankings?|statistics?|counts?|measure(?:s|ments?)?|comparisons?|totals?|averages?)\\b",
)
/** Straight after "support": a stronger or narrower statement than the thing itself. */
export const STRONGER =
  /^(?: (?:a|an|any|the|such|more|very))? (?:single|sole|only|precise|exact|specific|definitive|definite|firm|firmer|strong|stronger|sweeping|general|simple|causal|larger|broad|broader|universal|uniform|choosing|ranking|putting|preferring)\b/
/** Later in the same clause: the denial is of the thing alone, or of all of it. */
export const ALONE =
  /^[^.;:,]{0,160}?\b(?:alone|solely|exclusively|entirely|wholly|equally|by itself|by themselves|on its own|on their own|the only|the sole|every|all of|all the)\b/
/** Material on a period: "no data after 2010", "no evidence for 1983". */
const PERIOD = /^ (?:after|before|for|from|since|until|on|in|covering|between)(?: the)? (?:years? )?(?:1[5-9]|20)\d\d/
const EXCEPTION =
  /\b(?:apart from|except(?: for)?|other than|aside from|besides|with the exception of|with one exception|save for|not that|not true that|not the case that)\b/
/** Before the statement: a named work or its authors say it, not the answer. */
export const REPORTED =
  /\b(?:argu|conclud|report|claim|writ|wrote|stat|say|said|maintain|contend|find|found|note|assert|caution|warn|object|repl)[a-z]* (?:in \S{1,40} )?that (?:[^.;:]{0,60} )?$/
export const OWN =
  /\b(?:we|i|this (?:run|review|search|report|answer)|the (?:run|review|search|answer|library|sources|evidence)) (?:\w+ )?(?:argu|conclud|report|claim|writ|wrote|stat|say|said|find|found|note)[a-z]* (?:in \S{1,40} )?that (?:[^.;:]{0,60} )?$/

/** The words in `text` that deny support, as written, or undefined when it says no such thing. */
export function find(text: string): string | undefined {
  // Curly apostrophes and runs of white space are one character each, so an index here is an index in `flat`.
  const flat = text
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\s+/g, " ")
    .trim()
  const lower = flat.toLowerCase()
  if (EXCEPTION.test(lower)) return undefined
  if (/^according to (?!the (?:library|sources|evidence))/.test(lower)) return undefined
  // "…, Lind (2011) writes." at the end of the sentence.
  if (
    /, [a-z][^,]{0,60} (?:writes?|wrote|argues?|argued|says?|said|concludes?|concluded|reports?|reported)\.?$/.test(
      lower,
    )
  )
    return undefined
  for (const pattern of PATTERNS)
    for (const match of lower.matchAll(pattern)) {
      const before =
        lower.slice(Math.max(0, match.index - 200), match.index) + (/\bthat $/.exec(match[0].slice(0, 5))?.[0] ?? "")
      const after = lower.slice(match.index + match[0].length)
      if (REPORTED.test(before) && !OWN.test(before)) continue
      if (MEASURE.test(after) || STRONGER.test(after) || ALONE.test(after) || PERIOD.test(after)) continue
      return flat.slice(match.index, match.index + match[0].length).replace(/^[\s,;:(\u2013\u2014-]+/, "")
    }
  return undefined
}
