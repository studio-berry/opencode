export * as Replay from "./replay.js"

import { Canonical, Ref, ResearchRecord } from "@opencode/research-record"
import { StoreError } from "./error.js"
import type { Store } from "./store.js"

export type Status = "match" | "mismatch" | "unverifiable"

export interface Entry {
  readonly seq: number
  readonly receipt: Ref.Exact
  /** `tool <name>`, `script <engine>`, `model <provider>/<model>` or `command <name>`. */
  readonly step: string
  readonly status: Status
  readonly detail: string
}

export interface Report {
  /** True only when there is something to replay and every step matched: an unverifiable step is not a pass. */
  readonly ok: boolean
  readonly entries: readonly Entry[]
  readonly mismatches: number
  readonly unverifiable: number
}

type Receipt = ResearchRecord.Revision<"receipt">
export type ScriptStep = Extract<Receipt["body"]["step"], { kind: "script" }>

export interface Options {
  /** Replays only the receipts of this run. */
  readonly run?: string
  /**
   * Runs a deterministic tool again on its recorded input and returns its output bytes, or `undefined` when the tool
   * cannot run here. Without it, every step recorded as `rerun` is unverifiable.
   */
  readonly rerun?: (tool: string, version: string, input: Uint8Array) => Uint8Array | undefined
  /**
   * Runs a script again in its engine, with the step's recorded clock and seed, and returns its result bytes, or
   * `undefined` when the engine cannot run here. A script that called tools is answered from its call log: `read` gives
   * the bytes of each call's stored input and output, and throws when one is missing or damaged. An engine may also
   * return why the script cannot be replayed as `{ unverifiable }`. Without it, every script is unverifiable.
   */
  readonly script?: (step: ScriptStep, script: Uint8Array, read: (digest: string) => Uint8Array) => Engine
  /**
   * Rechecks a tool recorded as `stored` from what it stored, once its files are intact: a search reads its stored
   * answers again and compares the works it recorded. Returns `undefined` for a step it has no recheck for, which is
   * then judged on intact files alone, as without it.
   */
  readonly recheck?: (
    step: ToolStep,
    output: Uint8Array,
    read: (digest: string) => Uint8Array,
  ) => { readonly ok: boolean; readonly detail: string } | undefined
}

export type ToolStep = Extract<Receipt["body"]["step"], { kind: "tool" }>

/** What an engine gives back for a script: its result bytes, or why it cannot replay it here. */
export type Engine = Uint8Array | { readonly unverifiable: string } | undefined

/** Options for `runAsync`, whose engines may run a script asynchronously, such as Code Mode's. */
export interface AsyncOptions extends Omit<Options, "script"> {
  readonly script?: (
    step: ScriptStep,
    script: Uint8Array,
    read: (digest: string) => Uint8Array,
  ) => Engine | Promise<Engine>
}

/** Tries each engine in turn and gives the first answer that is not `undefined`. */
export function engines(...list: readonly NonNullable<AsyncOptions["script"]>[]): NonNullable<AsyncOptions["script"]> {
  return async (step, script, read) => {
    for (const engine of list) {
      const answer = await engine(step, script, read)
      if (answer !== undefined) return answer
    }
    return undefined
  }
}

/**
 * Walks the record's receipts in commit order and rechecks each step without trusting it. A tool recorded as `rerun`
 * and a script run again and their outputs are compared by digest; a tool recorded as `stored`, a model call and a
 * command are answered from their stored files, which must be intact. A step that cannot be rechecked is reported as
 * unverifiable, never counted as a pass.
 */
export function run(reader: Store.Reader, options: Options = {}): Report {
  return report(receipts(reader, options).map((ref) => receipt(reader, ref, options)))
}

/**
 * `run`, with engines that may be asynchronous: a Code Mode script is run again in its interpreter, with every tool call
 * answered from its log. Receipts are rechecked one at a time, in commit order.
 */
export async function runAsync(reader: Store.Reader, options: AsyncOptions = {}): Promise<Report> {
  const entries: Entry[] = []
  for (const ref of receipts(reader, options)) {
    const found = reader.graph().get(ref, "receipt")
    const step = found.body.step
    const checked =
      step.kind === "script"
        ? await settle(step, prepare(reader, found, step), (bytes) =>
            options.script === undefined ? undefined : options.script(step, bytes, reading(reader)),
          )
        : check(reader, found, { ...options, script: undefined })
    entries.push({ seq: reader.graph().entry(ref).seq, receipt: ref, step: describe(step), ...checked })
  }
  return report(entries)
}

function receipts(reader: Store.Reader, options: Pick<Options, "run">) {
  const graph = reader.graph()
  // One run's receipts come from the graph's index of that run, not the whole record.
  return (options.run === undefined ? graph.ofKind("receipt") : graph.inRun(options.run))
    .filter(
      (entry) =>
        entry.revision.kind === "receipt" && (options.run === undefined || runOf(entry.revision) === options.run),
    )
    .map((entry) => ResearchRecord.refOf(entry.revision))
}

function report(entries: Entry[]): Report {
  const mismatches = entries.filter((entry) => entry.status === "mismatch").length
  const unverifiable = entries.filter((entry) => entry.status === "unverifiable").length
  return { ok: entries.length > 0 && mismatches === 0 && unverifiable === 0, entries, mismatches, unverifiable }
}

/** Rechecks one receipt, as `run` does each. */
export function receipt(reader: Store.Reader, ref: Ref.Exact, options: Options = {}): Entry {
  const graph = reader.graph()
  const found = graph.get(ref, "receipt")
  return {
    seq: graph.entry(ref).seq,
    receipt: ResearchRecord.refOf(found),
    step: describe(found.body.step),
    ...check(reader, found, options),
  }
}

type Checked = { readonly status: Status; readonly detail: string }

function check(reader: Store.Reader, receipt: Receipt, options: Options): Checked {
  const step = receipt.body.step
  if (step.kind === "script") {
    const prepared = prepare(reader, receipt, step)
    if (!(prepared instanceof Uint8Array)) return prepared
    try {
      return compare(step, options.script === undefined ? undefined : options.script(step, prepared, reading(reader)))
    } catch (error) {
      return unreadable(error)
    }
  }
  if (step.kind === "command") return stored(reader, [step.input], "the command's input is stored intact")
  if (step.kind === "model") {
    if (step.response === "none") return unverifiable("the model call recorded no response")
    return stored(reader, [step.request, step.response], "answered from the stored response, with no model call")
  }
  if (step.output === "none") return unverifiable("the tool recorded no output to compare")
  if (step.replay === "stored") {
    const intact = stored(reader, [step.input, step.output], "the stored output is intact")
    if (intact.status !== "match" || options.recheck === undefined) return intact
    const output = load(reader, step.output.digest)
    if (typeof output === "string") return { status: "mismatch" as const, detail: output }
    const rechecked = options.recheck(step, output, reading(reader))
    if (rechecked === undefined) return intact
    return { status: rechecked.ok ? ("match" as const) : ("mismatch" as const), detail: rechecked.detail }
  }
  const input = load(reader, step.input.digest)
  if (typeof input === "string") return { status: "mismatch" as const, detail: input }
  if (options.rerun === undefined) return unverifiable(`no rerun for ${step.tool}`)
  const output = options.rerun(step.tool, step.version, input)
  if (output === undefined) return unverifiable(`${step.tool} ${step.version} cannot run here`)
  if (Canonical.isDigest(step.output.digest) && Canonical.blobMatches(output, step.output.digest))
    return { status: "match" as const, detail: "the rerun's output has the recorded digest" }
  return { status: "mismatch" as const, detail: "the rerun's output differs from the recorded one" }
}

/**
 * What replaying a script needs before its engine runs: a result to compare, the stored script, and every artifact the
 * run wrote holding that result, so an artifact a claim cites cannot differ from what the script computes. Gives the
 * script's bytes, or the verdict when it cannot get that far.
 */
function prepare(reader: Store.Reader, receipt: Receipt, step: ScriptStep): Uint8Array | Checked {
  if (step.result === "none") return unverifiable("the script recorded no result to compare")
  const result = step.result.digest
  const graph = reader.graph()
  // Only artifacts of the result's schema hold the result: the same commit may also store the files of a skill the
  // receipt pins, which are artifacts too.
  const schema = step.result.schema
  if (
    receipt.body.written.some((ref) => {
      const written = graph.get(ref)
      return (
        written.kind === "artifact" && written.body.output.schema === schema && written.body.output.digest !== result
      )
    })
  )
    return { status: "mismatch" as const, detail: "an artifact the script wrote does not hold its result" }
  const bytes = load(reader, step.script.digest)
  if (typeof bytes === "string") return { status: "mismatch" as const, detail: bytes }
  return bytes
}

/** Runs the engine on a prepared script and compares its answer; a stored call file it cannot read is a mismatch. */
async function settle(
  step: ScriptStep,
  prepared: Uint8Array | Checked,
  engine: (bytes: Uint8Array) => Engine | Promise<Engine>,
): Promise<Checked> {
  if (!(prepared instanceof Uint8Array)) return prepared
  try {
    return compare(step, await engine(prepared))
  } catch (error) {
    return unreadable(error)
  }
}

function unreadable(error: unknown): Checked {
  if (error instanceof StoreError)
    return { status: "mismatch", detail: `a stored call file cannot be read: ${error.message}` }
  throw error
}

/** Compares an engine's answer with the step's recorded result. */
function compare(step: ScriptStep, answer: Engine): Checked {
  if (step.result === "none") return unverifiable("the script recorded no result to compare")
  if (answer === undefined) return unverifiable(`no engine for ${step.engine.id} ${step.engine.version} here`)
  if (!(answer instanceof Uint8Array)) return unverifiable(answer.unverifiable)
  if (Canonical.isDigest(step.result.digest) && Canonical.blobMatches(answer, step.result.digest))
    return { status: "match" as const, detail: "the script's result has the recorded digest" }
  return { status: "mismatch" as const, detail: "the script's result differs from the recorded one" }
}

/** Reads a stored file for an engine; a missing or damaged one throws, which replay reports as a mismatch. */
function reading(reader: Store.Reader) {
  return (digest: string) => reader.readBlob(digest as Canonical.Digest)
}

function stored(reader: Store.Reader, blobs: readonly ResearchRecord.Blob[], detail: string) {
  const failure = blobs.map((blob) => load(reader, blob.digest)).find((loaded) => typeof loaded === "string")
  if (failure !== undefined) return { status: "mismatch" as const, detail: failure }
  return { status: "match" as const, detail }
}

/** The bytes of a stored file, or why they could not be read: a missing or damaged file is a mismatch. */
function load(reader: Store.Reader, digest: string): Uint8Array | string {
  try {
    return reader.readBlob(digest as Canonical.Digest)
  } catch (error) {
    if (error instanceof StoreError) return `the stored file ${digest} cannot be read: ${error.message}`
    throw error
  }
}

function runOf(revision: ResearchRecord.Revision) {
  return revision.context === "none" ? undefined : revision.context.run
}

function unverifiable(detail: string) {
  return { status: "unverifiable" as const, detail }
}

function describe(step: Receipt["body"]["step"]) {
  if (step.kind === "tool") return `tool ${step.tool}`
  if (step.kind === "model") return `model ${step.provider}/${step.model}`
  if (step.kind === "command") return `command ${step.command}`
  return `script ${step.engine.id}`
}
