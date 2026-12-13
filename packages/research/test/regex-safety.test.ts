import { describe, expect, test } from "bun:test"
import { AnswerRender } from "../src/answer-render.js"
import { Attribution } from "../src/attribution.js"

// CodeQL's js/polynomial-redos alerts on the research package. Each input below took quadratic time with the regular
// expression the code used before; the bound is loose (linear work here is a few milliseconds) so the test is not flaky.
const LONG = 200_000
const fast = (run: () => unknown) => {
  const started = performance.now()
  run()
  return performance.now() - started
}

const view = (sentence: Partial<AnswerRender.Sentence>, title = "Card, D. (2001). Unions."): AnswerRender.View => ({
  answer: "a1",
  run: "r1",
  asOfSeq: 1,
  sentences: [{ text: "It fell.", claim: 1, tier: "quoted", sources: [1], unbacked: [], ...sentence }],
  claims: [],
  references: [{ number: 1, citation: title }],
  gaps: [],
  open: [],
  unfinished: [],
})

describe("answer render", () => {
  test("unbacked numbers are listed with 'or', also when a number holds a comma", () => {
    // The old `/ and ([^,]*)$/` rewrite skipped the last item when it held a comma ("3,500").
    const markdown = AnswerRender.markdown(view({ unbacked: ["20", "3,500"] }))
    expect(markdown).toContain("the sources do not state 20 or 3,500")
    expect(markdown).not.toContain("20 and 3,500")
    expect(AnswerRender.markdown(view({ unbacked: ["1", "2", "3"] }))).toContain("the sources do not state 1, 2 or 3")
  })
})

describe("attribution", () => {
  test("names split as before on commas, 'and' and '&'", () => {
    expect(
      Attribution.mentions(
        "The rise is large (Western  and\nRosenfeld, 2011; see also Card ,  Lemieux & Riddell, 2004).",
      ).map((mention) => mention.names),
    ).toEqual([
      ["Western", "Rosenfeld"],
      // "Card" is before a comma, so it is listed (a word in front of the citation), not one of its names.
      ["Lemieux", "Riddell"],
    ])
  })

  test("long runs of whitespace or unclosed '<' read in linear time", () => {
    expect(fast(() => Attribution.mentions(`(Card${"\t".repeat(LONG)}x, 2004)`))).toBeLessThan(1_000)
    expect(fast(() => Attribution.mentions(`Western${" ".repeat(LONG)}x (2011)`))).toBeLessThan(1_000)
    expect(fast(() => Attribution.mentions(`(${"<".repeat(LONG)} et al., 2004)`))).toBeLessThan(1_000)
  })
})
