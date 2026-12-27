import { afterEach, describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { ResearchRecord } from "@opencode/research-record"
import { Add, Find } from "@opencode/research-library"
import { Store } from "@opencode/research-store"
import { Evidence } from "../src/evidence.js"
import { Integrity } from "../src/integrity.js"
import { Misread } from "../src/misread.js"
import { Tools } from "../src/tools.js"

// Integrity version 9: numbers the invented-number check reported although nobody invented them. Every sentence, name
// and figure here is made up.
const made: string[] = []
const opened: Store.Store[] = []
afterEach(() => {
  opened.splice(0).forEach((store) => store.close())
  made.splice(0).forEach((directory) => fs.rmSync(directory, { recursive: true, force: true }))
})

const QUESTION =
  "How did the Falcon 3-8B model and the 1887 mill survey treat a 500 mg dose, and did output fall by 40%?"
/** One quote each, so a sentence is checked against one quote alone. */
const QUOTES = {
  cells: "Cell density reached 107 per vial before the wash.",
  counted: "Each vial held 107 cells before the wash.",
  between: "The team bred 107 adult mice at one site.",
  patients: "The trial enrolled 107 patients at one site.",
  yield: "The mean yield was 1.24 × 107 copies per gram.",
  apart: "The mean yield was 1.24 x 10 7 copies per gram.",
  marked: "The mean yield was 1.24 × 10⁷ copies per gram.",
  full: "The plant made 12,000,000 bolts that year.",
  scan: "The mill employed I 700 hands and paid l2.5 shillings for lO hours.",
  comma: "The mill employed I,70O hands.",
  roman: "Type I 700 cells were kept apart from the rest.",
  words: "The oil lamps were ill suited, and I left 35 of them unlit.",
  score: "The smaller model scored 61.5 points on the test.",
  glued: "We trained Falcon3 on the same data.",
  thousand: "The mill employed 12 thousand hands.",
  decimal: "The yield was 16,8 tonnes.",
  word: "The mill kept twelve looms.",
}
/** Quotes whose digits state nothing alone from version 9 on, which version 8 took for figures. */
const JOINED = ["thousand", "decimal"]
type Quote = keyof typeof QUOTES

let calls = 0
const call = (session: string, run = "none"): Evidence.Call => ({
  program: Tools.PROGRAM,
  key: `call-${(calls += 1)}`,
  context: { run, session, message: "message-1", call: `call-${calls}`, initiator: { voice: "agent", id: "reader" } },
})

async function run() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "research-misread-"))
  made.push(directory)
  const store = Store.open(directory, { projectId: "project-1" })
  opened.push(store)
  const file = path.join(directory, "paper.md")
  fs.writeFileSync(file, ["# Made-up measurements", ...Object.values(QUOTES)].join("\n\n"))
  const added = await Add.add(store, { file }, { ...call("session-reader"), allow: () => false })
  const short = Find.outline(store, added.source).short
  const started = Evidence.protocol(store, call("session-lead"), {
    question: QUESTION,
    scope: { in: [], out: [] },
    subquestions: [{ id: "all", text: "What was measured, and did 7,200 looms stop?" }],
    criteria: [],
    plan: "Read the paper.",
    effort: "fast",
  })
  const claims = Object.fromEntries(
    Object.keys(QUOTES).map((name, index) => {
      const quoted = Evidence.quote(store, call("session-reader", started.run), {
        address: `${short}:1/p${index + 1}/s1`,
      })
      const claimed = Evidence.claim(store, call("session-reader", started.run), {
        text: `The ${name} passage reports a measurement.`,
        evidence: [{ fragment: quoted.fragment, role: "supports" }],
        subquestion: "all",
      })
      return [name, ResearchRecord.refOf(store.graph().latest(claimed.claim)!.revision)]
    }),
  )
  const graph = store.graph()
  const found = (text: string, quote: Quote | "none", version?: Integrity.Version) =>
    Integrity.check(
      store,
      graph,
      {
        run: started.run,
        asOfSeq: graph.lastSeq,
        sentences: [{ text, claim: quote === "none" ? "none" : claims[quote] }],
        budgetOver: false,
      },
      version,
    )
      .checks.find((item) => item.check === "invented-number")!
      .findings.map((finding) => /^"([^"]+)"/.exec(finding.detail)![1])
  return { store, graph, started, claims, found }
}

/** Version 8 refused each of these; none is invented. */
const FALSE_ALARMS: readonly [string, Quote | "none"][] = [
  // A superscript the extracted text lost.
  ["Each vial held 10^7 cells.", "cells"],
  ["Density reached 10^{7} per vial.", "cells"],
  ["Density reached 10<sup>7</sup> per vial.", "cells"],
  ["Density reached 10⁷ per vial.", "cells"],
  ["The yield was 1.24 × 10^7 copies per gram.", "yield"],
  ["The yield was about 1.2 x 10^7 copies per gram.", "yield"],
  ["The yield was $1.24 \\times 10^{7}$ copies per gram.", "yield"],
  ["The yield was of the order of 10^7 copies.", "yield"],
  ["The yield was 1.24 × 10^7 copies per gram.", "marked"],
  ["The plant made 1.2 × 10^7 bolts.", "full"],
  // A letter the scan read for a digit.
  ["The mill employed 1,700 hands.", "scan"],
  ["The mill employed 1700 hands.", "scan"],
  ["It paid 12.5 shillings for 10 hours.", "scan"],
  ["The mill employed 1,700 hands.", "comma"],
  // Names, symbols and the question's own words.
  ["Falcon 3-8B scored 61.5 points.", "score"],
  ["The 3-8B model scored 61.5 points.", "score"],
  ["Orca-2-13B scored 61.5 points.", "score"],
  ["Orca2.5-7B scored 61.5 points.", "score"],
  ["The fit had an R^2 that the paper does not give.", "score"],
  ["Rates are per m^-2 of floor.", "score"],
  ["Falcon 3 was trained on the same data.", "glued"],
  ["The 1887 survey lists the hands.", "scan"],
  ["A 500 mg dose was not tested.", "score"],
  ["No source tests a 500 mg dose.", "none"],
  // The question's year, written as a date.
  ["Lind's 1887 survey lists the hands.", "scan"],
  ["The Lind 1887 census lists the hands.", "scan"],
  ["The 1887 hourly wage rate is not given.", "scan"],
  ["The 1887 rates are not given.", "scan"],
  ["The survey lists the hands as of 1887.", "scan"],
]

/** Figures with no support, each close to one of the causes above. Both versions refuse them. */
const UNSUPPORTED: readonly [string, Quote | "none", string][] = [
  ["Each vial held 10^8 cells.", "cells", "8"],
  ["Each vial held 3 × 10^7 cells.", "cells", "3"],
  ["The trial enrolled 10^7 patients.", "patients", "10"],
  ["Each vial held 10^7 cells.", "counted", "10"],
  ["The team bred 10^7 mice.", "between", "10"],
  ["The yield was 3.1 × 10^7 copies per gram.", "yield", "3.1"],
  ["The yield was 2 × 10^7 copies per gram.", "yield", "2"],
  ["The yield was 1.24 × 10^9 copies per gram.", "yield", "9"],
  ["The yield was 1.24 × 10^9 copies per gram.", "marked", "9"],
  ["The plant made 1.2 × 10^6 bolts.", "full", "6"],
  ["Each vial held 10^7 cells.", "none", "10"],
  ["The mill employed 1,900 hands.", "scan", "1,900"],
  ["The mill employed 170 hands.", "scan", "170"],
  ["The study kept 1,700 cells.", "roman", "1,700"],
  ["Of the lamps, 135 were unlit.", "words", "135"],
  ["The mill employed 1,700 hands.", "none", "1,700"],
  ["Falcon 3-8B scored 72 points.", "score", "72"],
  ["Between 3-8B dollars were spent.", "score", "3"],
  ["The Falcon model improved by 38 points.", "score", "38"],
  ["Falcon 4 was trained on the same data.", "glued", "4"],
  ["The survey lists 1887 hands.", "scan", "1887"],
  ["The 1889 survey lists the hands.", "scan", "1889"],
  // The question's year in the place of a figure.
  ["The mill paid $1887 for the loom.", "scan", "1887"],
  ["The mill paid £1887 for the loom.", "scan", "1887"],
  ["The mill paid the USD 1887 rate.", "scan", "1887"],
  ["The mill paid the 1887 dollar rate.", "scan", "1887"],
  ["The loom weighed 1887 kg.", "scan", "1887"],
  ["The 1887 kg figure is for the loom.", "scan", "1887"],
  ["Output rose from 35 to 1887.", "scan", "1887"],
  ["Output rose from 35 to 1887 on that estimate.", "scan", "1887"],
  ["Output lay at 35-1887 on that estimate.", "scan", "1887"],
  ["The mill employed 35 hands, compared with 1887 at its rival.", "scan", "1887"],
  ["Its rival employed more than 1887.", "scan", "1887"],
  ["The mean score was 1887.", "scan", "1887"],
  ["The mill took a total of 1887.", "scan", "1887"],
  ["The 1887 hands were paid weekly.", "scan", "1887"],
  ["The 1887 surveys were read.", "scan", "1887"],
  ["A 650 mg dose was tested.", "score", "650"],
  ["It took 500 days.", "score", "500"],
  ["Output fell by 40%.", "score", "40%"],
  // A sub-question's words are the model's, not the person's.
  ["In all 7,200 looms stopped.", "score", "7,200"],
]

describe("numbers nobody invented (integrity version 9)", () => {
  test("version 9 passes each cause, and version 8 still reports it", async () => {
    const lib = await run()
    for (const [text, quote] of FALSE_ALARMS) {
      expect([text, quote, lib.found(text, quote)]).toEqual([text, quote, []])
      expect([text, quote, lib.found(text, quote, "8").length > 0]).toEqual([text, quote, true])
    }
  })

  test("a figure with no support is still refused", async () => {
    const lib = await run()
    for (const [text, quote, written] of UNSUPPORTED) {
      expect([text, quote, lib.found(text, quote).includes(written)]).toEqual([text, quote, true])
      expect([text, quote, lib.found(text, quote, "8").includes(written)]).toEqual([text, quote, true])
    }
  })

  test("one amount written two ways: version 9 passes the true figure and refuses the part version 8 passed", async () => {
    const lib = await run()
    const rows: readonly [string, Quote, string[], string[]][] = [
      ["The mill employed 12,000 hands.", "thousand", ["12,000"], []],
      ["The mill employed 12 hands.", "thousand", [], ["12"]],
      ["The yield was 16.8 tonnes.", "decimal", ["16.8"], []],
      ["The yield was 16 tonnes.", "decimal", [], ["16"]],
      ["The plant made 12 million bolts.", "full", ["12"], []],
      ["The mill kept 12 looms.", "word", ["12"], []],
      ["The mill kept 12 hands.", "word", ["12"], ["12"]],
      ["The mill employed 12,000 hands.", "word", ["12,000"], ["12,000"]],
    ]
    for (const [text, quote, before, now] of rows)
      expect([text, quote, lib.found(text, quote, "8"), lib.found(text, quote)]).toEqual([text, quote, before, now])
  })

  test("for any other quote version 9 only takes findings away, and passes no plain figure the quotes do not hold", async () => {
    const lib = await run()
    const passed: string[] = []
    for (const quote of (Object.keys(QUOTES) as Quote[]).filter((name) => !JOINED.includes(name)))
      for (let from = 1; from < 3_000; from += 100) {
        const text = `The counts were ${Array.from({ length: 100 }, (_, index) => from + index).join(" then ")} in the end.`
        const now = new Set(lib.found(text, quote))
        const before = new Set(lib.found(text, quote, "8"))
        expect([...now].filter((item) => !before.has(item))).toEqual([])
        passed.push(...[...before].filter((item) => !now.has(item)).map((item) => `${quote}:${item}`))
      }
    // These are the scanned quotes' own figures, 12.5 within its rounding.
    expect(passed).toEqual(["scan:10", "scan:12", "scan:13", "scan:1700", "comma:1700"])
  })

  test("replays a version 8 verdict as version 8", async () => {
    const lib = await run()
    const input: Integrity.Input = {
      run: lib.started.run,
      asOfSeq: lib.graph.lastSeq,
      sentences: [{ text: "Each vial held 10^7 cells.", claim: lib.claims.cells }],
      budgetOver: false,
    }
    const replay = (version: string) =>
      JSON.parse(
        new TextDecoder().decode(
          Integrity.rerun(lib.store)(Integrity.TOOL, version, new TextEncoder().encode(JSON.stringify(input)))!,
        ),
      ).checks[0].status
    expect([replay("8"), replay("9")]).toEqual(["fail", "pass"])
  })

  test("long runs read in linear time", () => {
    const fast = (work: () => unknown) => {
      const started = performance.now()
      work()
      return performance.now() - started
    }
    const long = 100_000
    expect(fast(() => Misread.rescanned("I".repeat(long), /x$/))).toBeLessThan(1_000)
    expect(fast(() => Misread.rescanned("I 700 ".repeat(long / 5), /x$/))).toBeLessThan(1_000)
    expect(fast(() => Misread.powerAt("1".repeat(long), 0))).toBeLessThan(1_000)
    expect(fast(() => Misread.powerAt("1,111".repeat(long / 5), 0))).toBeLessThan(1_000)
  })
})
