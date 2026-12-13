import { describe, expect, test } from "bun:test"
import { Searches } from "../src/searches"

describe("Searches.mentioned", () => {
  test("names ClinicalTrials.gov only by its name, not the phrase clinical trials", () => {
    expect(Searches.mentioned("ClinicalTrials.gov")).toBe("clinicaltrials")
    expect(Searches.mentioned("ClinicalTrials")).toBe("clinicaltrials")
    expect(Searches.mentioned("clinical trials.gov")).toBe("clinicaltrials")
    expect(Searches.mentioned("clinical trials")).toBeUndefined()
    expect(Searches.mentioned("for clinical trials of union decline in OpenAlex")).toBe("openalex")
  })
})
