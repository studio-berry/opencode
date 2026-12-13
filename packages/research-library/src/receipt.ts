export * as Receipt from "./receipt.js"

import { Canonical, Ref, ResearchRecord } from "@opencode/research-record"
import type { Store, StoreError } from "@opencode/research-store"
import { randomBytes } from "node:crypto"
import { Skill } from "./skill.js"

/** Who is acting: the program that writes measurements, and the context of the call that asked for them. */
export interface Actor {
  /** The program's id, such as `research@2.3.0`. */
  readonly program: string
  readonly context: ResearchRecord.Context
  /** Names the tool call, so a retry of it replays its commit instead of writing twice. */
  readonly key?: string
  readonly now?: () => Date
  /**
   * The skills the calling agent was given. Its receipts pin them, and the first commit that pins a skill stores its
   * files too, so the record alone can show the method an agent worked under. A researcher's command has none.
   */
  readonly skills?: readonly Skill.Source[]
}

export interface Tool {
  readonly tool: string
  readonly version: string
  /** Searches and fetches are `stored`: the library they ran against changes, so replay answers from their output. */
  readonly replay: "rerun" | "stored"
  readonly input: unknown
  readonly output: unknown
  readonly schema: { readonly input: string; readonly output: string }
}

/**
 * How many times a commit refused with `writer-busy` is made in all. Each attempt waits the store's busy timeout for
 * the lock, so at the default 2 s a tool call waits up to about 6 s before it fails. Separate processes writing one
 * record queue for one lock, and one slow commit can hold the last writer in line past a single timeout.
 */
export const COMMIT_ATTEMPTS = 3

export interface Written extends Store.Committed {
  /** How many times the commit was made: 1 unless another writer held the lock past the busy timeout. */
  readonly attempts: number
}

/**
 * Commits `request`, making it again while the store refuses it with `writer-busy`, up to `attempts` times in all; the
 * last refusal is thrown. A commit refused at the lock wrote nothing, and the handle still holds the bytes it admitted,
 * so the same request is sent again. It is never rebuilt: a rebuilt receipt has a new id, and only the same revisions
 * replay a commit that landed.
 */
export function write(
  store: Pick<Store.Store, "commit">,
  request: Store.CommitRequest,
  attempts = COMMIT_ATTEMPTS,
): Written {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return { ...store.commit(request), attempts: attempt }
    } catch (error) {
      if ((error as Partial<StoreError> | undefined)?.code !== "writer-busy" || attempt >= attempts) throw error
    }
  }
}

/** A new object id: `<kind>-<16 hex>`. The random part is what a short address abbreviates. */
export function objectId(kind: ResearchRecord.Kind) {
  return `${kind}-${randomBytes(8).toString("hex")}`
}

/** A program revision of `kind` in the store's project, written in the actor's context. */
export function program<K extends ResearchRecord.Kind>(
  store: Store.Reader,
  actor: Actor,
  kind: K,
  body: unknown,
  id = objectId(kind),
) {
  return ResearchRecord.create(
    {
      projectId: store.projectId,
      kind,
      schema: `${kind}@1`,
      objectId: id,
      parent: "none",
      author: { voice: "program", id: actor.program },
      context: actor.context,
      body,
    },
    store.algorithm,
  ) as ResearchRecord.Revision<K>
}

/**
 * The actor's skill pins, sorted, and the artifacts that store the files of each skill the record does not hold yet:
 * one artifact per file (`Skill.FILE`), and one whose output is the file map the pin digests and whose inputs are
 * those files (`Skill.SKILL`). Verify then requires every byte a pin names, and anyone can recompute the pin from them.
 * The revisions go in the same commit as the receipt, which names them in `written`.
 */
export function skills(store: Store.Store, actor: Actor) {
  const prepared = [
    ...new Map(
      (actor.skills ?? [])
        .map((source) => Skill.prepare(source, store.algorithm))
        .map((item) => [item.pin.digest, item]),
    ).values(),
  ]
  const revisions = prepared
    .filter((item) => !Skill.stored(store, item.pin.digest))
    .flatMap((item) => {
      const files = item.files.map((file) =>
        program(store, actor, "artifact", {
          inputs: [],
          output: {
            digest: store.admit(file.bytes).digest,
            schema: "none",
            mediaType: file.path.endsWith(".md") ? "text/markdown" : "text/plain",
          },
          transformation: Skill.FILE,
        }),
      )
      const map = program(store, actor, "artifact", {
        inputs: files.map(ResearchRecord.refOf).toSorted(Ref.compare),
        output: { digest: store.admit(item.map).digest, schema: Skill.FILES, mediaType: "application/json" },
        transformation: Skill.SKILL,
      })
      return [...files, map]
    })
  return { pins: Skill.sorted(prepared.map((item) => item.pin)), revisions }
}

/**
 * Commits `revisions` with the receipt of the tool call that wrote them, in one commit, as the contract requires. The
 * call's input and output are stored as files the receipt names.
 */
export function commit(
  store: Store.Store,
  actor: Actor,
  started: string,
  tool: Tool,
  revisions: readonly ResearchRecord.Revision[],
) {
  const input = store.admit(new TextEncoder().encode(Canonical.json(tool.input))).digest
  const output = store.admit(new TextEncoder().encode(Canonical.json(tool.output))).digest
  const pinned = skills(store, actor)
  const all = [...revisions, ...pinned.revisions]
  const receipt = program(store, actor, "receipt", {
    at: { started, ended: now(actor) },
    step: {
      kind: "tool",
      tool: tool.tool,
      version: tool.version,
      replay: tool.replay,
      input: { digest: input, schema: tool.schema.input },
      output: { digest: output, schema: tool.schema.output },
    },
    // The contract keeps `written` sorted, so one set of revisions has one receipt.
    written: all.map(ResearchRecord.refOf).toSorted(Ref.compare),
    skills: pinned.pins,
    lenses: [],
    outcome: { status: "ok" },
  })
  const committed = write(store, {
    ...(actor.key === undefined ? {} : { key: actor.key }),
    revisions: [...all, receipt],
  })
  return {
    receipt: ResearchRecord.refOf(receipt),
    seq: committed.seq,
    replayed: committed.replayed,
    attempts: committed.attempts,
  }
}

/**
 * Commits a researcher's command, such as a ruling typed at a terminal, with the receipt that names the command and
 * stores its input. The revisions it wrote are the researcher's own; the receipt is the program's account of them.
 */
export function command(
  store: Store.Store,
  actor: Actor,
  started: string,
  input: { readonly command: string; readonly input: unknown },
  revisions: readonly ResearchRecord.Revision[],
) {
  const stored = store.admit(new TextEncoder().encode(Canonical.json(input.input))).digest
  const pinned = skills(store, actor)
  const all = [...revisions, ...pinned.revisions]
  const receipt = program(store, actor, "receipt", {
    at: { started, ended: now(actor) },
    step: { kind: "command", command: input.command, input: { digest: stored, schema: `${input.command}-input@1` } },
    written: all.map(ResearchRecord.refOf).toSorted(Ref.compare),
    skills: pinned.pins,
    lenses: [],
    outcome: { status: "ok" },
  })
  const committed = write(store, {
    ...(actor.key === undefined ? {} : { key: actor.key }),
    revisions: [...all, receipt],
  })
  return { receipt: ResearchRecord.refOf(receipt), seq: committed.seq, attempts: committed.attempts }
}

/** One model call as it went over the wire: the request body sent, and the response body or why there was none. */
export interface Model {
  readonly provider: string
  readonly model: string
  /** The exact request body. Headers are left out: they carry the credential. */
  readonly request: Uint8Array
  /** The response body as received, streamed bodies included. Absent when the call failed before a body arrived. */
  readonly response?: Uint8Array
  /** Set when the call failed, such as `http-503`. */
  readonly error?: string
}

/** The blob schemas of a captured call: the provider's own wire format, opaque to the record. */
export const MODEL_REQUEST = "provider-http-request-body@1"
export const MODEL_RESPONSE = "provider-http-response-body@1"

/**
 * Commits the receipt of one model call, with the request and response bodies stored as blobs. It writes nothing
 * else: the call is an audit trail of what the model was sent and said, and no tier or claim depends on it.
 */
export function model(store: Store.Store, actor: Actor, started: string, call: Model) {
  const request = store.admit(call.request).digest
  const response = call.response === undefined ? undefined : store.admit(call.response).digest
  const receipt = program(store, actor, "receipt", {
    at: { started, ended: now(actor) },
    step: {
      kind: "model",
      provider: call.provider,
      model: call.model,
      request: { digest: request, schema: MODEL_REQUEST },
      response: response === undefined ? "none" : { digest: response, schema: MODEL_RESPONSE },
    },
    written: [],
    skills: [],
    lenses: [],
    outcome: call.error === undefined ? { status: "ok" } : { status: "failed", error: call.error },
  })
  const committed = write(store, { ...(actor.key === undefined ? {} : { key: actor.key }), revisions: [receipt] })
  return { receipt: ResearchRecord.refOf(receipt), seq: committed.seq, attempts: committed.attempts }
}

export function now(actor: Actor) {
  return (actor.now?.() ?? new Date()).toISOString()
}
