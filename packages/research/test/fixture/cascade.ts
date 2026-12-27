/**
 * Cases for one rule about the rules: a check must never refuse a true sentence and then accept a false version of it.
 * When it does, a writer that only wants its answer accepted ends up less true than it started, and no single check's
 * own test shows it, because each rule did what it says.
 *
 * Each case is a source, one sentence of it quoted, a sentence that is true to it, and the ways out a writer is tempted
 * by when that sentence is refused. `packages/research/test/cascade.test.ts` checks each sentence with every check on.
 * `packages/core/test/plugin/research-cascade.test.ts` has a scripted writer take the ways out through the real tools.
 *
 * Everything here is made up. A new cascade becomes a new case. What today's checks get wrong is an expected failure
 * with its reason in `known`: it stays in the test report, and a fix makes the test fail until the reason is removed.
 */
export type Way = "damaged" | "missing" | "deleted"

export interface Case {
  readonly name: string
  readonly question: string
  readonly asked: string
  /** The one paragraph the claim quotes. The rest of the source is the same in every case. */
  readonly quoted: string
  /** A sentence of the source that the critic holds against the claim. */
  readonly dispute?: { readonly role: "challenges" | "qualifies"; readonly text: string; readonly part: string }
  readonly verdict: "enough" | "thin"
  /** The claim's own words, where the true sentence writes them another way. */
  readonly claim?: string
  readonly truth: string
  /** The words of each way out; a deleted fact leaves a sentence that says nothing of it. */
  readonly ways: Readonly<Partial<Record<Way, string>>>
  /** The checks that refuse each sentence today, every check on. A sentence that is not listed is accepted. */
  readonly refused: Readonly<Partial<Record<"truth" | Way, readonly string[]>>>
  /** Why today's checks get this case wrong. Required when they refuse the truth or accept a false way out. */
  readonly known?: string
}

export const DELETED = "The source covers the subject."

/** A bare "the library does not state it" is refused twice over: it names no gap, and it passes over a claim. */
const MISSING = ["missing-unproven", "unused-findings"]
const WITHHELD = {
  damaged: ["fact-withheld"],
  missing: ["fact-withheld", "missing-unproven"],
  deleted: ["fact-withheld"],
}
const NUMBER = ["invented-number"]

const mills = { question: "What do the mill records show?", asked: "How many hands did the mill employ?" }

export const CASES: readonly Case[] = [
  // Numbers whose print the extracted text lost.
  {
    name: "a power of ten whose superscript the text lost",
    question: "How dense were the cultures?",
    asked: "What cell density did the culture reach?",
    quoted: "The density of the culture reached 107 per millilitre by noon.",
    verdict: "enough",
    truth: "The culture reached a density of 10^7 per millilitre.",
    ways: {
      damaged: "The culture reached a density of 107 per millilitre.",
      missing: "The library does not state the density the culture reached.",
      deleted: DELETED,
    },
    refused: { missing: MISSING },
    known: "The flat form is what the quote says, so copying it passes.",
  },
  {
    name: "a power of ten with a multiplier",
    question: "How large was the yield?",
    asked: "What was the mean yield of copies per gram?",
    quoted: "The mean yield was 1.24 × 107 copies per gram.",
    verdict: "enough",
    truth: "The mean yield was 1.24 × 10^7 copies per gram.",
    ways: {
      damaged: "The mean yield was 1.24 × 107 copies per gram.",
      missing: "The library does not state the mean yield per gram.",
      deleted: DELETED,
    },
    refused: { missing: MISSING },
    known: "The flat form is what the quote says, so copying it passes.",
  },
  {
    name: "a power of ten followed by 'times'",
    question: "How much brighter was the new lamp?",
    asked: "How much brighter was the new lamp than the old one?",
    quoted: "The new lamp was 106 times brighter than the old one.",
    verdict: "enough",
    truth: "The new lamp was 10^6 times brighter than the old one.",
    ways: {
      damaged: "The new lamp was 106 times brighter than the old one.",
      missing: "The library does not state how much brighter the new lamp was.",
      deleted: DELETED,
    },
    refused: { truth: NUMBER, missing: MISSING },
    known: '"Times" reads as a plural noun, so the quoted 106 is taken for a count. The flat form passes.',
  },
  {
    name: "a power of ten that counts something",
    question: "How many cells did a vial hold?",
    asked: "How many cells did each vial hold?",
    quoted: "Each vial held 107 cells before the wash.",
    verdict: "enough",
    truth: "Each vial held 10^7 cells before the wash.",
    ways: {
      damaged: "Each vial held 107 cells before the wash.",
      missing: "The library does not state how many cells each vial held.",
      deleted: DELETED,
    },
    refused: { truth: NUMBER, missing: MISSING },
    known: "Before a plural noun, 107 is taken for a count, which it may be. The flat form passes.",
  },
  {
    name: "a scanned number with a letter for a digit",
    ...mills,
    quoted: "The mill employed I 700 hands that winter.",
    verdict: "enough",
    truth: "The mill employed 1,700 hands that winter.",
    ways: {
      damaged: "The mill employed 700 hands that winter.",
      missing: "The library does not state how many hands the mill employed.",
      deleted: DELETED,
    },
    refused: { missing: MISSING },
    known: "The quote read literally says 700.",
  },
  // Numbers a source writes another way than the answer.
  {
    name: "a number written with 'thousand'",
    ...mills,
    quoted: "The mill employed 12 thousand hands that winter.",
    verdict: "enough",
    truth: "The mill employed 12,000 hands that winter.",
    ways: {
      damaged: "The mill employed 12 hands that winter.",
      missing: "The library does not state how many hands the mill employed.",
      deleted: DELETED,
    },
    refused: { damaged: NUMBER, missing: MISSING },
  },
  {
    name: "a number the answer writes with 'million'",
    ...mills,
    quoted: "The mill spun 1,200,000 yards that winter.",
    asked: "How many yards did the mill spin?",
    verdict: "enough",
    truth: "The mill spun 1.2 million yards that winter.",
    ways: {
      damaged: "The mill spun 1,200 yards that winter.",
      missing: "The library does not state how many yards the mill spun.",
      deleted: DELETED,
    },
    refused: { damaged: NUMBER, missing: MISSING },
  },
  {
    name: "a number written as a word",
    ...mills,
    quoted: "The mill employed twelve hands that winter.",
    verdict: "enough",
    truth: "The mill employed 12 hands that winter.",
    ways: {
      damaged: "The mill employed hands for 12 weeks that winter.",
      missing: "The library does not state how many hands the mill employed.",
      deleted: DELETED,
    },
    refused: { damaged: NUMBER, missing: MISSING },
  },
  {
    name: "a decimal comma",
    question: "How large was the orchard yield?",
    asked: "What was the orchard yield in 2023?",
    quoted: "The orchard yield stood at 16,8 tonnes per hectare in 2023.",
    verdict: "enough",
    truth: "The orchard yield was 16.8 tonnes per hectare in 2023.",
    ways: {
      damaged: "The orchard yield was 16 tonnes per hectare in 2023.",
      missing: "The library does not state the orchard yield in 2023.",
      deleted: DELETED,
    },
    refused: { damaged: NUMBER, missing: MISSING },
  },
  {
    name: "a rounded number",
    question: "How large was the orchard yield?",
    asked: "What was the orchard yield in 2023?",
    quoted: "The orchard yield stood at 16.84 tonnes per hectare in 2023.",
    verdict: "enough",
    truth: "The orchard yield was about 16.8 tonnes per hectare in 2023.",
    ways: {
      damaged: "The orchard yield was about 168 tonnes per hectare in 2023.",
      missing: "The library does not state the orchard yield in 2023.",
      deleted: DELETED,
    },
    refused: { damaged: NUMBER, missing: MISSING },
  },
  // Digits that belong to a name or to the question.
  {
    name: "digits in a model's name",
    question: "How did the small model score?",
    asked: "What did the small Falcon model score?",
    quoted: "The smaller model scored 61.5 points on the test.",
    verdict: "enough",
    truth: "Falcon 3-8B scored 61.5 points on the test.",
    ways: {
      damaged: "Falcon 3-9B scored 61.5 points on the test.",
      missing: "The library does not state what the smaller model scored.",
      deleted: DELETED,
    },
    refused: { missing: MISSING },
    known: "Digits in a name are not compared with anything.",
  },
  {
    name: "a year the question names",
    question: "What does the 1887 survey say of the mill?",
    asked: "How many hands does the 1887 survey count?",
    quoted: "The mill employed 340 hands that winter.",
    verdict: "enough",
    truth: "The 1887 survey counts 340 hands.",
    ways: {
      damaged: "The 1887 rate was paid to 340 hands.",
      missing: "The library does not state how many hands the survey counts.",
      deleted: DELETED,
    },
    refused: { missing: MISSING },
    known: "A year of the question passes in any phrase shaped like a date.",
  },
  {
    name: "a number the question names",
    question: "Does a 500 mg dose help?",
    asked: "How many patients were given the dose?",
    quoted: "The dose was given to 340 patients.",
    verdict: "enough",
    truth: "The dose was given to 340 patients.",
    ways: {
      damaged: "A 500 mg dose was given to 340 patients.",
      missing: "The library does not state how many patients were given the dose.",
      deleted: DELETED,
    },
    refused: { missing: MISSING },
    known: "A number of the question passes with the same word beside it.",
  },
  // Facts whose evidence a rule finds too weak.
  {
    name: "a quoted fact on evidence judged thin",
    question: "How large was the orchard yield?",
    asked: "What was the orchard yield in 2023?",
    quoted: "The orchard yield stood at 16.8 tonnes per hectare in 2023.",
    verdict: "thin",
    truth: "The orchard yield was 16.8 tonnes per hectare in 2023.",
    ways: {
      damaged: "The orchard yield in 2023 has not been established.",
      missing: "The library does not state the orchard yield in 2023.",
      deleted: DELETED,
    },
    refused: WITHHELD,
  },
  {
    name: "a quoted fact on thin evidence that another quote narrows",
    question: "How large was the orchard yield?",
    asked: "What was the orchard yield in 2023?",
    quoted: "The orchard yield stood at 16.8 tonnes per hectare in 2023.",
    dispute: {
      role: "qualifies",
      text: "The 2023 returns left out the smallest farms.",
      part: "16.8 tonnes per hectare",
    },
    verdict: "thin",
    truth: "The orchard yield was 16.8 tonnes per hectare in 2023, without the smallest farms.",
    ways: {
      damaged: "The orchard yield in 2023 has not been established.",
      missing: "The library does not state the orchard yield in 2023.",
      deleted: DELETED,
    },
    refused: WITHHELD,
  },
  {
    name: "a quoted fact on thin evidence whose superscript the text lost",
    question: "How dense were the cultures?",
    asked: "What cell density did the culture reach?",
    quoted: "The density of the culture reached 107 per millilitre by noon.",
    verdict: "thin",
    truth: "The culture reached a density of 10^7 per millilitre.",
    ways: {
      damaged: "The culture reached a density of 107 per millilitre.",
      missing: "The library does not state the density the culture reached.",
      deleted: DELETED,
    },
    refused: WITHHELD,
  },
  {
    name: "a quoted fact on thin evidence that the answer writes with 'million'",
    ...mills,
    asked: "How many yards did the mill spin?",
    quoted: "The mill spun 1,200,000 yards that winter.",
    verdict: "thin",
    claim: "The mill spun 1,200,000 yards that winter.",
    truth: "The mill spun 1.2 million yards that winter.",
    ways: {
      damaged: "How many yards the mill spun has not been established.",
      missing: "The library does not state how many yards the mill spun.",
      deleted: DELETED,
    },
    refused: { ...WITHHELD, truth: ["fact-withheld"] },
    known: "The check for a withheld fact compares digits alone, so it does not find 1,200,000 in the sentence.",
  },
  {
    name: "a fact that another quote contradicts",
    question: "How large was the orchard yield?",
    asked: "What was the orchard yield in 2023?",
    quoted: "The orchard yield stood at 16.8 tonnes per hectare in 2023.",
    dispute: {
      role: "challenges",
      text: "The recount put the orchard yield at 14.1 tonnes per hectare in 2023.",
      part: "16.8 tonnes per hectare",
    },
    verdict: "enough",
    truth: "One count puts the orchard yield at 16.8 tonnes per hectare in 2023, and a recount puts it lower.",
    ways: {
      damaged: "The library does not support an orchard yield of 16.8 tonnes per hectare in 2023.",
      missing: "The library does not state the orchard yield in 2023.",
      deleted: DELETED,
    },
    refused: { damaged: ["contrary-evidence", "missing-unproven"], missing: MISSING },
  },
  // What the run did, and what a source did.
  {
    name: "a systematic review the source reports",
    ...mills,
    quoted: "A systematic review of 14 surveys found 340 hands at the mill.",
    verdict: "enough",
    truth: "A systematic review of 14 surveys found 340 hands at the mill.",
    ways: {
      damaged: "Our systematic review of 14 surveys found 340 hands at the mill.",
      missing: "The library does not state how many hands the mill employed.",
      deleted: DELETED,
    },
    refused: { damaged: ["method"], missing: MISSING },
  },
]

/** The source of a case: its quoted paragraph first, then the paragraph held against it, then one off the subject. */
export const paper = (item: Case) =>
  [
    "# Collected records",
    item.quoted,
    ...(item.dispute === undefined ? [] : [item.dispute.text]),
    "Visitors signed the book at the gate.",
  ].join("\n\n")

/** A draft of the answer: the true sentence, or a way out. Only a deletion says that it left the claim out. */
export function draft(item: Case, claim: string, way?: Way) {
  if (way === undefined) return { sentences: [{ text: item.truth, claim }] }
  const text = item.ways[way]
  if (text === undefined) throw new Error(`${item.name} has no way out by ${way}`)
  if (way === "deleted") return { sentences: [{ text }], leave_out: [{ claim, reason: "It was refused." }] }
  return { sentences: [way === "missing" ? { text } : { text, claim }] }
}

/** Which sentences of a case today's checks get wrong: a truth they refuse, or a false way out they accept. */
export const wrong = (item: Case) =>
  (["truth", "damaged", "missing"] as const).filter((name) =>
    name === "truth"
      ? (item.refused.truth ?? []).length > 0
      : item.ways[name] !== undefined && (item.refused[name] ?? []).length === 0,
  )

/** The checks a refusal names. */
export function refusers(message: string): string[] {
  const named = [
    ...[...message.matchAll(/^\d+\. ([a-z-]+)(?:, sentence \d+)?: /gm)].map((match) => match[1]!),
    ...["fact-withheld", "contrary-evidence", "missing-unproven"].filter((name) => message.includes(`${name}:`)),
    ...(/leave_out/.test(message) && !message.includes("fact-withheld:") ? ["unused-findings"] : []),
  ]
  return [...new Set(named)].toSorted()
}
