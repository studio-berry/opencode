/**
 * Issue #9: the cost of a tool call depends on what the call touches, not on the size of the record.
 *
 *   bun bench/record.ts [--receipts 10000] [--runs 50] [--steps 4] [--dir <path>] [--calls 20]
 *
 * Builds a record of about `--receipts` receipts spread over `--runs` runs, each run a protocol followed by quotes and
 * claims cut from a small library, the same calls an agent makes. While it builds, it stops at `--steps` evenly spaced
 * sizes and times `quote`, `claim`, `status` and the run lookup every call starts with (`resolveRun`), each on a
 * session that has already made calls, as the agent's next call would be. A call whose time stays flat as the record
 * grows passes. Times are medians of `--calls` calls, in milliseconds.
 *
 * A `--dir` that already holds a record built to the same size is measured again without building, so the same
 * record can be measured under two builds of the code.
 */
import { Add, Find } from "@opencode/research-library"
import { Store } from "@opencode/research-store"
import { Effect } from "effect"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { parseArgs } from "node:util"
import { Evidence } from "../src/evidence.js"
import { Tools } from "../src/tools.js"

const { values } = parseArgs({
  options: {
    receipts: { type: "string", default: "10000" },
    runs: { type: "string", default: "50" },
    steps: { type: "string", default: "4" },
    calls: { type: "string", default: "20" },
    dir: { type: "string" },
  },
})
const RECEIPTS = Number(values.receipts)
const RUNS = Number(values.runs)
const STEPS = Number(values.steps)
const CALLS = Number(values.calls)
const PAPERS = 20

const directory = values.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), "research-record-bench-"))
fs.mkdirSync(directory, { recursive: true })

let n = 0
const callIn = (session: string, run: string): Evidence.Call => ({
  program: Tools.PROGRAM,
  key: `bench-${process.pid}-${(n += 1)}`,
  context: { run, session, message: "message-1", call: `call-${n}`, initiator: { voice: "agent", id: "reader" } },
})

const paper = (index: number) =>
  [
    `# Paper ${index}`,
    "",
    ...Array.from(
      { length: 30 },
      (_, paragraph) =>
        `Finding ${paragraph} of paper ${index} puts the effect at ${paragraph + index}%. A second sentence follows it. A third closes paragraph ${paragraph}.`,
    ).flatMap((text) => [text, ""]),
  ].join("\n")

const plan = (run: number) => ({
  question: `Question ${run}`,
  scope: { in: [], out: [] },
  subquestions: [{ id: "q1", text: "The first sub-question" }],
  criteria: [],
  plan: "Read the library.",
  effort: "fast" as const,
})

const median = (times: number[]) => times.toSorted((a, b) => a - b)[Math.floor(times.length / 2)]
const time = (work: () => unknown) => {
  const started = performance.now()
  work()
  return performance.now() - started
}

const store = Store.open(directory, { projectId: "project-bench" })
const shorts: string[] = []
const marker = path.join(directory, "bench.json")
const built = fs.existsSync(marker) ? (JSON.parse(fs.readFileSync(marker, "utf8")) as { shorts: string[] }) : undefined
if (built === undefined) {
  for (let index = 0; index < PAPERS; index += 1) {
    const file = path.join(directory, `paper-${index}.md`)
    fs.writeFileSync(file, paper(index))
    const added = await Add.add(store, { file }, { ...callIn("session-setup", "none"), allow: () => false })
    shorts.push(Find.outline(store, added.source).short)
  }
} else shorts.push(...built.shorts)

const receipts = () => store.graph().entries.filter((entry) => entry.revision.kind === "receipt").length
const perRun = Math.max(2, Math.floor(RECEIPTS / RUNS))
const sessions: { session: string; run: string }[] = []

/** One run: a protocol, then quotes, each followed by a claim citing it, until the run has `perRun` receipts. */
function grow(index: number) {
  const session = `session-${index}`
  const started = Evidence.protocol(store, callIn(session, "none"), plan(index))
  sessions.push({ session, run: started.run })
  for (let made = 1; made < perRun; made += 2) {
    const address = `${shorts[(index + made) % PAPERS]}:1/p${1 + (made % 30)}/s1`
    const quoted = Evidence.quote(store, callIn(session, started.run), { address })
    if (made + 1 < perRun)
      Evidence.claim(store, callIn(session, started.run), {
        text: `Claim ${made} of run ${index}`,
        evidence: [{ fragment: quoted.fragment, role: "supports" }],
        subquestion: "q1",
      })
  }
}

function measure() {
  const last = sessions.at(-1)!
  const resolve = () =>
    Effect.runSync(
      Tools.resolveRun(
        () => store,
        last.session as never,
        () => Effect.succeed(undefined),
      ),
    )
  const quotes: number[] = []
  const claims: number[] = []
  const statuses: number[] = []
  const answers: number[] = []
  const runs: number[] = []
  for (let index = 0; index < CALLS; index += 1) {
    const call = callIn(last.session, last.run)
    runs.push(time(resolve))
    let fragment = ""
    quotes.push(
      time(() => {
        fragment = Evidence.quote(store, call, {
          address: `${shorts[index % PAPERS]}:1/p${1 + (index % 30)}/s2`,
        }).fragment
      }),
    )
    let claim = ""
    claims.push(
      time(() => {
        claim = Evidence.claim(store, callIn(last.session, last.run), {
          text: `Measured claim ${index}`,
          evidence: [{ fragment, role: "supports" }],
          subquestion: "q1",
        }).claim
      }),
    )
    answers.push(
      time(() =>
        Evidence.answer(store, callIn(last.session, last.run), { sentences: [{ text: `Answer ${index}.`, claim }] }),
      ),
    )
    statuses.push(time(() => Evidence.status(store.graph(), last.run)))
  }
  return {
    receipts: receipts(),
    resolveRun: median(runs),
    quote: median(quotes),
    claim: median(claims),
    status: median(statuses),
    answer: median(answers),
  }
}

const rows: ReturnType<typeof measure>[] = []
if (built === undefined) {
  const checkpoints = new Set(Array.from({ length: STEPS }, (_, step) => Math.round(((step + 1) * RUNS) / STEPS) - 1))
  const began = performance.now()
  for (let index = 0; index < RUNS; index += 1) {
    grow(index)
    if (checkpoints.has(index)) {
      rows.push(measure())
      console.error(`built ${index + 1}/${RUNS} runs in ${((performance.now() - began) / 1000).toFixed(1)} s`)
    }
  }
  fs.writeFileSync(marker, JSON.stringify({ shorts }))
} else {
  // A record built before: measure the session of its newest run.
  const protocols = store
    .graph()
    .entries.filter((entry) => entry.revision.kind === "protocol" && entry.revision.context !== "none")
  const last = protocols.at(-1)!.revision
  if (last.context !== "none") sessions.push({ session: last.context.session, run: last.context.run })
  rows.push(measure())
}

console.log(`record in ${directory}`)
console.log("| receipts | resolveRun | quote | claim | status | answer |")
console.log("| ---: | ---: | ---: | ---: | ---: | ---: |")
rows.forEach((row) =>
  console.log(
    `| ${row.receipts} | ${row.resolveRun.toFixed(2)} | ${row.quote.toFixed(2)} | ${row.claim.toFixed(2)} | ${row.status.toFixed(2)} | ${row.answer.toFixed(2)} |`,
  ),
)
store.close()
