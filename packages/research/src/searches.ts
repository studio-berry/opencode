export * as Searches from "./searches.js"

import { Search, Searched } from "@opencode/research-library"
import type { Canonical, ResearchRecord } from "@opencode/research-record"
import type { Store } from "@opencode/research-store"
import { Option } from "effect"

/** What a run asked of one search provider: how many searches it answered, how many works, and their receipts. */
export interface Tally {
  readonly provider: Search.Provider
  readonly name: string
  readonly calls: number
  readonly works: number
  readonly receipts: readonly ResearchRecord.Revision<"receipt">[]
}

/**
 * The providers `receipts` show answering a search, from each `library.find` receipt's stored output, in the
 * order of `Search.PROVIDERS`. A provider asked but not answering is not counted: a method sentence names only the
 * databases whose answers the record holds. A Code Mode program's searches are counted from the find receipts its
 * calls wrote, never twice from its script receipt.
 */
export function tally(store: Store.Reader, receipts: readonly ResearchRecord.Revision<"receipt">[]): readonly Tally[] {
  const asked = receipts.flatMap((receipt) => {
    const step = receipt.body.step
    if (receipt.body.outcome.status !== "ok" || step.kind !== "tool" || step.tool !== Searched.TOOL) return []
    if (step.output === "none") return []
    const output = step.output
    const bytes = Option.liftThrowable(() => store.readBlob(output.digest as Canonical.Digest))()
    return Option.isNone(bytes)
      ? []
      : Searched.providers(output.schema, bytes.value).map((item) => ({ ...item, receipt }))
  })
  return Search.PROVIDERS.flatMap((provider) => {
    const mine = asked.filter((item) => item.provider === provider)
    return mine.length === 0
      ? []
      : [
          {
            provider,
            name: Search.NAME[provider],
            calls: mine.length,
            works: mine.reduce((total, item) => total + item.works, 0),
            receipts: mine.map((item) => item.receipt),
          },
        ]
  })
}

/** The providers a run's searches reached, for `research_status`. */
export function ofRun(store: Store.Reader, run: string) {
  if (run === "none") return []
  return tally(
    store,
    store
      .graph()
      .inRun(run)
      .flatMap((entry) => (entry.revision.kind === "receipt" ? [entry.revision] : [])),
  ).map(({ provider, name, calls, works }) => ({ provider, name, calls, works }))
}

/** `searched OpenAlex 3 times (60 works), Europe PMC once (12 works)`, or nothing before a search. */
export function line(tallies: readonly { readonly name: string; readonly calls: number; readonly works: number }[]) {
  if (tallies.length === 0) return ""
  const times = (count: number) => (count === 1 ? "once" : count === 2 ? "twice" : `${count} times`)
  return `searched ${tallies.map((item) => `${item.name} ${times(item.calls)} (${item.works} works)`).join(", ")}`
}

/**
 * How an answer names each provider, as the method check reads a name from a sentence: whole from version 7
 * ("ClinicalTrials.gov"), while a name cut at a full stop ("ClinicalTrials") still matches. The registry is matched
 * only as one word or with its domain, so the ordinary phrase "clinical trials" never names it.
 */
export const MENTION: Record<Search.Provider, RegExp> = {
  openalex: /\bopen\s?alex\b/i,
  crossref: /\bcross\s?ref\b/i,
  semanticscholar: /\bsemantic\s+scholar\b/i,
  europepmc: /\beurope\s?pmc\b/i,
  clinicaltrials: /\bclinicaltrials(?:\.gov)?\b|\bclinical\s+trials\.gov\b/i,
}

/** The provider `name` refers to, if any. */
export const mentioned = (name: string) => Search.PROVIDERS.find((provider) => MENTION[provider].test(name))
