import { describe, expect, test } from "bun:test"
import { byDoi, refusal, URL_REFUSED } from "../src/tools.ts"

describe("library_add in an unattended run", () => {
  test("a work named by DOI and URL is added by its DOI, which the library may fetch", () => {
    const work = { doi: "10.1126/sciadv.aau6200", url: "https://pmc.ncbi.nlm.nih.gov/articles/PMC6340613/", title: "T" }
    expect(byDoi(work, true)).toEqual({ doi: work.doi, title: "T" })
    // With someone present, the URL is asked about as before; a URL alone is left for the refusal to explain.
    expect(byDoi(work, false)).toBe(work)
    expect(byDoi({ url: work.url }, true)).toEqual({ url: work.url })
  })

  test("a refused typed URL says to add by DOI instead", () => {
    const message = "fetching https://www.nber.org/papers/w35184 is not allowed"
    expect(refusal(message, true)).toBe(`${message}. ${URL_REFUSED}`)
    expect(refusal(message, false)).toBe(message)
    expect(refusal("Crossref does not know the DOI 10.7910/dvn/fmegs6", true)).toBe(
      "Crossref does not know the DOI 10.7910/dvn/fmegs6",
    )
  })
})
