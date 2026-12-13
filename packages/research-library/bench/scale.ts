/**
 * Gate 2.5 (board #15): with a library of 1,000 documents and 10 million words, `search` and `grep` each return in
 * under 1 second.
 *
 *   bun bench/scale.ts [--docs 1000] [--words 10000] [--dir <path>] [--keep]
 *
 * Builds a library of synthetic Markdown papers through `Add.add` (the same path a file takes in a run), then times
 * search and grep over the whole library three ways:
 *
 * - warm: a session's later calls, with the record open and its texts decoded;
 * - after an add: the first call after a commit, with the record warmed as the research plugin warms it on opening;
 * - cold: the first call on a freshly opened record with nothing decoded, as when a call beats the warm-up.
 *
 * The gate is the first two, which every call in a session gets once the warm-up has run. Cold times are reported
 * but do not fail the gate. Exits 1 when a gated call takes 1 second or more. A `--dir` that already holds a library
 * is reused, so the build runs once (each run adds one more work to it).
 */
import { Store } from "@opencode/research-store"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { parseArgs } from "node:util"
import { Add } from "../src/add.js"
import { Find } from "../src/find.js"
import { Workspace } from "../src/workspace.js"

const { values } = parseArgs({
  options: {
    docs: { type: "string", default: "1000" },
    words: { type: "string", default: "10000" },
    dir: { type: "string" },
    keep: { type: "boolean", default: false },
    runs: { type: "string", default: "5" },
  },
})
const DOCS = Number(values.docs)
const WORDS = Number(values.words)
const RUNS = Number(values.runs)
const LIMIT_MS = 1000

// A seeded generator, so every build of the library is the same library.
function random(seed: number) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// A 20,000-word vocabulary drawn with Zipf weights, roughly as words fall in English prose.
const VOCABULARY = (() => {
  const next = random(7)
  const letters = "abcdefghijklmnopqrstuvwxyz"
  const words = new Set(["the", "of", "and", "to", "in", "a", "is", "that", "for", "as"])
  while (words.size < 20_000) {
    const length = 3 + Math.floor(next() * 9)
    words.add(Array.from({ length }, () => letters[Math.floor(next() * 26)]).join(""))
  }
  return [...words]
})()
const CUMULATIVE = (() => {
  const weights = VOCABULARY.map((_, rank) => 1 / (rank + 1))
  const total = weights.reduce((a, b) => a + b, 0)
  let running = 0
  return weights.map((weight) => (running += weight / total))
})()
function word(next: () => number) {
  const target = next()
  let low = 0
  let high = CUMULATIVE.length - 1
  while (low < high) {
    const middle = (low + high) >> 1
    if (CUMULATIVE[middle] < target) low = middle + 1
    else high = middle
  }
  return VOCABULARY[low]
}

/** One paper of about `WORDS` words: headed sections of paragraphs of sentences, and a reference list. */
function paper(index: number) {
  const next = random(1_000 + index)
  const lines = [`# Paper ${index}: ${word(next)} and ${word(next)}`, ""]
  let count = 0
  let section = 1
  while (count < WORDS) {
    lines.push(`# Section ${section++}`, "")
    for (let paragraph = 0; paragraph < 6 && count < WORDS; paragraph++) {
      const sentences: string[] = []
      for (let sentence = 0; sentence < 5 && count < WORDS; sentence++) {
        const length = 12 + Math.floor(next() * 14)
        const words = Array.from({ length }, () => word(next))
        words[0] = words[0][0].toUpperCase() + words[0].slice(1)
        sentences.push(`${words.join(" ")}.`)
        count += length
      }
      lines.push(sentences.join(" "), "")
    }
  }
  lines.push("# References", "", `Author, A. (2020). ${word(next)} ${word(next)}.`)
  return lines.join("\n")
}

const directory = values.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), "research-scale-"))
fs.mkdirSync(directory, { recursive: true })
const papers = path.join(directory, "papers")
fs.mkdirSync(papers, { recursive: true })

const options: Add.Options = {
  program: "research-scale-bench",
  context: {
    run: "bench",
    session: "bench",
    message: "bench",
    call: "bench",
    initiator: { voice: "agent", id: "bench" },
  },
  allow: () => false,
}

const store = Store.open(directory, { projectId: "scale-bench" })
const have = Find.search(store, { query: "section" }).searched > 0 ? countDocs(store) : 0
const built = Date.now()
for (let index = have; index < DOCS; index++) {
  const file = path.join(papers, `paper-${index}.md`)
  fs.writeFileSync(file, paper(index))
  const added = await Add.add(store, { file }, { ...options, context: { ...options.context, call: `add-${index}` } })
  if (added.status !== "added") throw new Error(`paper ${index} was ${added.status}`)
  if ((index + 1) % 100 === 0)
    console.error(`added ${index + 1}/${DOCS} (${((Date.now() - built) / 1000).toFixed(0)}s)`)
}
store.close()

function countDocs(reader: Store.Reader) {
  return reader.graph().entries.filter((entry) => entry.revision.kind === "representation").length
}

const reader = Store.openReadOnly(directory)
const docs = countDocs(reader)
const sentences = Find.grep(reader, { pattern: "^", limit: 1 }).searched
const totalWords = (() => {
  let total = 0
  for (const file of fs.readdirSync(papers))
    total += fs.readFileSync(path.join(papers, file), "utf8").split(/\s+/).length
  return total
})()
reader.close()

type Call = (reader: Store.Reader) => { readonly hits: readonly unknown[]; readonly searched: number }
const QUERIES: Record<string, { name: string; call: Call }[]> = {
  search: [
    { name: "common words", call: (r) => Find.search(r, { query: "the of and" }) },
    { name: "mid-frequency terms", call: (r) => Find.search(r, { query: `${VOCABULARY[500]} ${VOCABULARY[2_000]}` }) },
    { name: "rare term", call: (r) => Find.search(r, { query: VOCABULARY[19_000] }) },
  ],
  grep: [
    { name: "literal", call: (r) => Find.grep(r, { pattern: VOCABULARY[1_000] }) },
    { name: "regex", call: (r) => Find.grep(r, { pattern: `\\b${VOCABULARY[300]}\\s+\\w+\\s+${VOCABULARY[40]}\\b` }) },
    { name: "no match", call: (r) => Find.grep(r, { pattern: "zzzzzzzzzzzzzz" }) },
  ],
}

// Cold: a freshly opened record and an empty tree cache, as the first call after the server starts. Warm: the
// median of the calls after it, as every later call in a session that keeps its store open.
const results: { tool: string; query: string; coldMs: number; warmMs: number; hits: number; searched: number }[] = []
for (const [tool, queries] of Object.entries(QUERIES)) {
  for (const query of queries) {
    Workspace.clearCache()
    const fresh = Store.openReadOnly(directory)
    const timings: number[] = []
    let last: { hits: readonly unknown[]; searched: number } = { hits: [], searched: 0 }
    for (let run = 0; run < RUNS; run++) {
      const started = performance.now()
      last = query.call(fresh)
      timings.push(performance.now() - started)
    }
    fresh.close()
    const warm = timings.slice(1).toSorted((a, b) => a - b)
    results.push({
      tool,
      query: query.name,
      coldMs: Math.round(timings[0]),
      warmMs: Math.round(warm[Math.floor(warm.length / 2)] ?? timings[0]),
      hits: last.hits.length,
      searched: last.searched,
    })
  }
}

// In a run: the plugin opens the record and warms it in the background, then works are added between searches. A
// commit gives a new graph, so this times the first search and grep after one.
Workspace.clearCache()
const live = Store.open(directory, { projectId: "scale-bench" })
const warmed = performance.now()
await Find.warm(live)
const warmMs = Math.round(performance.now() - warmed)
const extra = path.join(papers, `paper-extra-${Date.now()}.md`)
fs.writeFileSync(extra, paper(DOCS + 1).replace("# Paper", `# Extra ${Date.now()}`))
await Add.add(live, { file: extra }, { ...options, context: { ...options.context, call: "add-extra" } })
for (const [tool, call] of [
  ["search", QUERIES.search[0].call],
  ["grep", QUERIES.grep[0].call],
] as const) {
  const started = performance.now()
  const result = call(live)
  results.push({
    tool,
    query: "first call after an add, warmed",
    coldMs: Math.round(performance.now() - started),
    warmMs: Math.round(performance.now() - started),
    hits: result.hits.length,
    searched: result.searched,
  })
}
live.close()
fs.rmSync(extra)

const gated = results.map((result) => (result.query.startsWith("first call after") ? result.coldMs : result.warmMs))
const slowest = Math.max(...gated)
const slowestCold = Math.max(
  ...results.filter((result) => !result.query.startsWith("first call after")).map((result) => result.coldMs),
)
const summary = {
  docs,
  words: totalWords,
  sentences,
  limitMs: LIMIT_MS,
  warmUpMs: warmMs,
  passed: slowest < LIMIT_MS,
  slowestMs: slowest,
  slowestColdMs: slowestCold,
  results,
  machine: {
    platform: process.platform,
    arch: process.arch,
    cpus: os.cpus().length,
    cpu: os.cpus()[0]?.model,
    bun: Bun.version,
  },
}
console.log(JSON.stringify(summary, null, 2))
if (!values.keep && values.dir === undefined) fs.rmSync(directory, { recursive: true, force: true })
process.exit(summary.passed ? 0 : 1)
