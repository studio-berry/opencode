export * as Unattended from "./unattended.js"

import { Plugin } from "@opencode/plugin/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Find, Receipt, Resolve } from "@opencode/research-library"
import type { Canonical } from "@opencode/research-record"
import type { Store } from "@opencode/research-store"
import type { Session } from "@opencode/schema/session"
import { unattended } from "@opencode/schema/session-metadata"
import { Tool } from "@opencode/schema/tool"
import { Effect, Option } from "effect"
import { randomBytes } from "node:crypto"
import dns from "node:dns/promises"
import { isIP } from "node:net"
import { Evidence } from "./evidence.js"
import { Record as ResearchRecordHandle } from "./record.js"
import { GATE, hostnameOf, local } from "./gate.js"
import { chosen, sources } from "./skills.js"
import { PROGRAM, resolveRun, stored } from "./tools.js"

export { GATE, local }

/**
 * A deep run never waits on a person. `opencode research run` marks its session unattended in the session's metadata
 * (`UNATTENDED`), and the subagents it sends inherit the mark. In such a session:
 *
 * - a permission request that would ask is denied, and the denial is kept in the record as a `research.denied`
 *   receipt, which research_status lists and the answer discloses. The one exception is the library's own gate: the
 *   requests library_find, library_add, library_add_many, library_standing and library_card make for a URL the program worked out (an
 *   index's API, a DOI's resolution, the PDF a landing page links to, a redirect), never one a model typed, and never to
 *   a private or local address. Those obey robots.txt and keep a receipt of what they fetched, so they are allowed;
 * - the agents are offered the research team's tools only (`OFFERED`): no shell, no raw web fetch or search, no edits,
 *   and no question to a person. A call to any other tool, from a Code Mode program too, is refused and kept the same
 *   way.
 *
 * Core denies an unattended session's asks on its own (`Permission.Unattended`), so a run stays unattended when this
 * hook is missing. A plugin that turns an ask into an allow before this hook runs is trusted, as everywhere else.
 * Nothing here ever allows a researcher's act: accepting a finding, or adopting or rejecting a claim, are terminal
 * commands that no agent has a tool for.
 */

const DENIED = Evidence.DENIED
export { DENIED }
export const denials = Evidence.denials

/**
 * The tools an unattended session is offered, by name: the research team's own, and core's that ask nobody. Named one
 * by one, so an MCP server called `library` cannot slip its tools in by prefix.
 */
export const OFFERED: ReadonlySet<string> = new Set([
  ...[
    "find",
    "add",
    "add_many",
    "standing",
    "sources",
    "card",
    "outline",
    "read",
    "grep",
    "search",
    "cites",
    "screen",
  ].map((name) => `library_${name}`),
  ...["quote", "compute", "claim", "gap", "dispute", "stands", "thin", "check"].map((name) => `evidence_${name}`),
  ...["protocol", "claims", "status", "answer", "view", "review"].map((name) => `research_${name}`),
  "subagent",
  "message_parent",
  "todowrite",
  "skill",
  // core's harness-run advisor: one model call that asks nobody and returns text, recorded like any other call.
  "advisor",
  "read",
  "glob",
  "grep",
  // Code Mode: each call its program makes passes this same check.
  "execute",
])

export const offered = (tool: string) => OFFERED.has(tool)

export type Denial = Evidence.Denial

export const reason = (action: string, resources: readonly string[]) =>
  `Nobody is present to approve ${action}${resources.length === 0 ? "" : ` (${resources.join(", ")})`} in this unattended research run, so it was not done. The record keeps the denial: if it leaves a sub-question unanswered, record a gap that says so.`

const refusal = (tool: string) =>
  tool === "question"
    ? "Nobody is present to answer a question in this unattended research run. Decide for yourself, and state the assumption in the protocol's plan or in a gap; the record keeps that you asked."
    : `${tool} is not offered in an unattended research run: its agents search, add and read sources through the library tools, and nobody is present to approve anything else. The record keeps the refusal; if it leaves a sub-question unanswered, record a gap that says so.`

const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null

/** Every address a host name resolves to. */
export type Lookup = (hostname: string) => Promise<readonly string[]>

const systemLookup: Lookup = (hostname) =>
  dns.lookup(hostname, { all: true, verbatim: true }).then((found) => found.map((item) => item.address))

/** How long a host name may take to resolve before the request is denied. */
const LOOKUP_MS = 5_000

/**
 * True when any of `hrefs` names, or resolves to, this machine or a private network. A public name that resolves to a
 * private address is caught here, by resolving it; a name that cannot be resolved in time counts as local, so the
 * request is denied. A server that answers with another address between this lookup and the fetch's own (DNS
 * rebinding) is not caught.
 */
export const reachesLocal = (hrefs: readonly string[], lookup: Lookup = systemLookup) =>
  Effect.forEach(
    hrefs,
    (href) => {
      if (local(href)) return Effect.succeed(true)
      const host = hostnameOf(href)!
      if (isIP(host) !== 0) return Effect.succeed(false)
      return Effect.tryPromise(() => lookup(host)).pipe(
        Effect.timeout(LOOKUP_MS),
        Effect.map(
          (addresses) =>
            addresses.length === 0 ||
            addresses.some((address) => local(isIP(address) === 6 ? `http://[${address}]/` : `http://${address}/`)),
        ),
        Effect.orElseSucceed(() => true),
      )
    },
    { concurrency: "unbounded" },
  ).pipe(Effect.map((each) => each.some(Boolean)))

export const install = Effect.fn("ResearchUnattended.install")(function* (
  ctx: Pick<Context, "permission" | "session" | "tool">,
  store: () => Store.Store,
  options: { readonly lookup?: Lookup } = {},
) {
  const get = (sessionID: Session.ID) => ctx.session.get({ sessionID })
  /** The session's own metadata, which its subagents inherit. A session that cannot be read is not unattended. */
  const isMarked = (sessionID: Session.ID) =>
    get(sessionID).pipe(
      Effect.map((session) => unattended(session.metadata)),
      Effect.orElseSucceed(() => false),
    )

  // A tool may ask whether it would be denied before it asks (`assertNotDenied`), and then ask: one denial is kept.
  const kept = new Set<string>()
  /** Keeps a denial in the record. Keeping it never fails the request: the denial stands either way. */
  const keep = (sessionID: Session.ID, call: string | undefined, denial: Denial) =>
    Effect.gen(function* () {
      const key = JSON.stringify([sessionID, call ?? randomBytes(8).toString("hex"), denial.action, denial.resources])
      if (kept.has(key)) return
      const run = yield* resolveRun(store, sessionID, (id) => Effect.map(get(id), (session) => session.parentID))
      const actor: Receipt.Actor = {
        program: PROGRAM,
        key: `denied:${randomBytes(8).toString("hex")}`,
        skills: sources(denial.agent, undefined, chosen(store(), run)),
        context: {
          run,
          session: sessionID,
          message: "none",
          call: call ?? "none",
          initiator: { voice: "agent", id: denial.agent },
        },
      }
      yield* Effect.sync(() => {
        Receipt.commit(store(), actor, Receipt.now(actor), stored(DENIED, denial, { denied: true }), [])
        kept.add(key)
        if (kept.size > 4096) kept.delete(kept.values().next().value!)
      })
    }).pipe(
      Effect.catchCause((cause) => Effect.logWarning("research could not keep a denial in the record", { cause })),
    )

  yield* ctx.permission.hook("evaluate", (event) =>
    event.effect === "deny" || (event.effect === "allow" && event.action !== "webfetch")
      ? Effect.void
      : Effect.gen(function* () {
          if (!(yield* isMarked(event.sessionID))) return
          // A config that allows every fetch still does not reach this machine or its network from an unattended run,
          // by address or by a name that resolves to one.
          const near = event.action === "webfetch" && (yield* reachesLocal(event.resources, options.lookup))
          if (event.effect === "allow" && !near) return
          if (event.action === "webfetch" && record(event.metadata) && event.metadata.gate === GATE.gate && !near) {
            event.effect = "allow"
            return
          }
          event.effect = "deny"
          event.message = reason(event.action, event.resources)
          yield* keep(event.sessionID, event.source?.id, {
            action: event.action,
            resources: [...event.resources],
            agent: event.agent ?? "unknown",
            reason: event.message,
          })
        }),
  )

  // An unattended session is offered the research team's tools only.
  const prune = (event: { readonly sessionID: Session.ID; tools: Record<string, unknown> }) =>
    Object.keys(event.tools).every(offered)
      ? Effect.void
      : Effect.map(isMarked(event.sessionID), (yes) => {
          if (yes) for (const name of Object.keys(event.tools)) if (!offered(name)) delete event.tools[name]
        })
  yield* ctx.session.hook("context", prune)
  yield* ctx.session.hook("generate", prune)
  // The DOIs in the question a person put to an unattended run: its root session's prompts, never a subagent's, which
  // a model writes. Kept per root session, so one run's question does not open DOIs to another.
  const asked = new Map<string, Set<string>>()
  yield* ctx.session.hook("prompt", (event) =>
    Effect.gen(function* () {
      const session = yield* get(event.sessionID)
      if (session.parentID !== undefined || !unattended(session.metadata)) return
      const dois = asked.get(event.sessionID) ?? asked.set(event.sessionID, new Set()).get(event.sessionID)!
      for (const doi of doisIn(JSON.stringify(event.prompt))) dois.add(doi)
    }).pipe(Effect.orElseSucceed(() => undefined)),
  )
  /** The question's DOIs for the run `sessionID` belongs to: its root session's. */
  const askedOf = (sessionID: Session.ID) =>
    Effect.gen(function* () {
      let current = sessionID
      for (let depth = 0; depth < 64; depth++) {
        const parent = (yield* get(current)).parentID
        if (parent === undefined) break
        current = parent
      }
      return asked.get(current) ?? new Set<string>()
    }).pipe(Effect.orElseSucceed(() => new Set<string>()))
  /** The run `sessionID` works in, and the key its adds count under: the run, or its root session before a protocol. */
  const runOrRoot = (sessionID: Session.ID) =>
    Effect.gen(function* () {
      const run = yield* resolveRun(store, sessionID, (id) => Effect.map(get(id), (session) => session.parentID))
      if (run !== "none") return { run, key: `run:${run}` }
      let current = sessionID
      for (let depth = 0; depth < 64; depth++) {
        const parent = (yield* get(current)).parentID
        if (parent === undefined) break
        current = parent
      }
      return { run, key: `session:${current}` }
    }).pipe(Effect.orElseSucceed(() => ({ run: "none", key: `session:${sessionID}` })))
  /** Marked, or not readable: a DOI check fails closed. */
  const markedOrUnknown = (sessionID: Session.ID) =>
    get(sessionID).pipe(
      Effect.map((session) => unattended(session.metadata)),
      Effect.orElseSucceed(() => true),
    )

  // A DOI a model makes up is a way out: whoever holds its prefix sees the request. An unattended run adds only DOIs the
  // program has seen (`seen`), whether given as a DOI or as a URL that names one (doi.org, arXiv, bioRxiv), and sends
  // each in its normal form, so its spelling carries nothing either. Which seen works it adds is still the model's
  // choice, and each add tells the host that serves the work which one: so a run may add only so many (`ADDS`).
  const added = new Map<string, number>()
  yield* ctx.tool.hook("execute.before", (event) =>
    (event.tool !== "library_add" && event.tool !== "library_add_many") || !record(event.input)
      ? Effect.void
      : Effect.gen(function* () {
          const input = event.input as { doi?: unknown; url?: unknown; works?: unknown }
          const works = (
            event.tool === "library_add" ? [input] : Array.isArray(input.works) ? input.works.filter(record) : []
          ) as { doi?: unknown; url?: unknown }[]
          if (!(yield* markedOrUnknown(event.sessionID))) return
          const refuse = (resources: readonly string[], message: string) =>
            Effect.gen(function* () {
              yield* keep(event.sessionID, event.id, {
                action: event.tool,
                resources: [...resources],
                agent: event.agent,
                reason: message,
              })
              return yield* Effect.fail(new Tool.Error({ message }))
            })
          const dois = works.flatMap((work) => {
            const named = typeof work.doi === "string" && work.doi.trim() !== "" ? [work.doi] : []
            const url =
              typeof work.url === "string"
                ? Option.getOrUndefined(Option.liftThrowable(() => new URL(work.url as string))())
                : undefined
            const derived = url === undefined ? undefined : Resolve.doiOf(url)
            return derived === undefined ? named : [...named, derived]
          })
          if (dois.length > 0) {
            const question = yield* askedOf(event.sessionID)
            const unseen = yield* Effect.sync(() => dois.filter((doi) => !seen(store(), doi, question)))
            if (unseen.length > 0)
              return yield* refuse(
                unseen,
                `${unseen.join(", ")} ${unseen.length === 1 ? "is" : "are"} not a DOI this unattended run has seen: it adds only DOIs that a library_find result, a stored work's text or reference list, or the question names. Find the work with library_find first, or leave it out. The record keeps the refusal.`,
              )
          }
          // The cap counts works asked for, added or not: the request is what a host sees.
          const run = yield* runOrRoot(event.sessionID)
          const limit = yield* Effect.sync(() => adds(store(), run.run))
          // The count lives in this process; a run resumed after a restart starts from the adds its record holds.
          const used = Math.max(added.get(run.key) ?? 0, yield* Effect.sync(() => recordedAdds(store(), run.run)))
          if (used + works.length > limit)
            return yield* refuse(
              [`${used + works.length} of ${limit}`],
              `This unattended run may add at most ${limit} works, and it has asked for ${used}${works.length > 1 ? `, so ${works.length} more would pass the cap: add at most ${Math.max(0, limit - used)}` : ""}. Each add tells the site that serves the work which one the run chose, so the program caps them. Work with the sources the run holds, and record a gap for what they leave open. The record keeps the refusal.`,
            )
          added.set(run.key, used + works.length)
          if (dois.length === 0) return
          // A new input, never an edit of the old one: a direct call's input is the session's stored, frozen tool call.
          const normal = (work: { doi?: unknown }) =>
            typeof work.doi === "string" ? { ...work, doi: normalDoi(work.doi) } : work
          event.input =
            event.tool === "library_add"
              ? normal(input)
              : {
                  ...input,
                  works: Array.isArray(input.works)
                    ? input.works.map((work) => (record(work) ? normal(work) : work))
                    : input.works,
                }
        }),
  )

  yield* ctx.tool.hook("execute.before", (event) =>
    offered(event.tool)
      ? Effect.void
      : Effect.gen(function* () {
          if (!(yield* isMarked(event.sessionID))) return
          const message = refusal(event.tool)
          yield* keep(event.sessionID, event.id, {
            action: event.tool,
            resources: [],
            agent: event.agent,
            reason: message,
          })
          return yield* Effect.fail(new Tool.Error({ message }))
        }),
  )
})

/** A DOI as compared here: no resolver prefix, lower case. */
export const normalDoi = (value: string) =>
  value
    .trim()
    .replace(/^(https?:\/\/(dx\.)?doi\.org\/|doi:\s*)/i, "")
    .toLowerCase()

/** The DOIs printed in `text`, normalized, without trailing punctuation. */
export function doisIn(text: string) {
  return [...text.matchAll(/10\.\d{4,9}\/[^\s"'<>\\]+/gi)].map((match) =>
    normalDoi(match[0].replace(/[.,;:)\]}]+$/, "")),
  )
}

// The DOIs each library.find receipt's answer named, by receipt id. A receipt never changes, so this is never stale.
const found = new Map<string, readonly string[]>()

/**
 * True when the program has seen `doi`: a library_find answer named it, the library holds a work with it, a stored work
 * prints it (its text or reference list), or `extra` (the question's DOIs) holds it.
 */
export function seen(store: Store.Reader, doi: string, extra: ReadonlySet<string> = new Set()) {
  const wanted = normalDoi(doi)
  if (!/^10\.\d{4,9}\/\S+$/.test(wanted)) return false
  if (extra.has(wanted)) return true
  const graph = store.graph()
  for (const entry of graph.ofKind("source")) {
    const revision = entry.revision
    if (revision.kind === "source" && revision.body.identifiers.some((each) => normalDoi(each.value) === wanted))
      return true
  }
  for (const entry of graph.ofKind("receipt")) {
    const revision = entry.revision
    if (revision.kind !== "receipt" || revision.body.step.kind !== "tool" || revision.body.step.tool !== "library.find")
      continue
    const output = revision.body.step.output
    if (output === "none") continue
    const named =
      found.get(revision.objectId) ??
      found
        .set(
          revision.objectId,
          Option.getOrElse(
            Option.map(Option.liftThrowable(() => store.readBlob(output.digest as Canonical.Digest))(), (bytes) =>
              doisIn(new TextDecoder().decode(bytes)),
            ),
            () => [],
          ),
        )
        .get(revision.objectId)!
    if (named.includes(wanted)) return true
  }
  return Find.mentions(store, wanted)
}

/** The library adds a run's record holds: one library.add receipt for each work it asked for and the library took. */
export function recordedAdds(store: Store.Reader, run: string) {
  if (run === "none") return 0
  return store
    .graph()
    .inRun(run)
    .filter(
      (entry) =>
        entry.revision.kind === "receipt" &&
        entry.revision.body.step.kind === "tool" &&
        entry.revision.body.step.tool === "library.add",
    ).length
}

/**
 * How many works an unattended run may ask the library to add: twice the sources its protocol's budget plans for (sub-
 * questions times sources for each), which leaves room for the critic's detractors and for adds that fail. Before a
 * protocol, or for one without a budget, the deep run's: 192.
 */
export function adds(store: Store.Reader, run: string) {
  const planned = run === "none" ? undefined : Evidence.protocolOf(store.graph(), run)?.body.budgets
  const count = (value: unknown, otherwise: number) =>
    typeof value === "number" && Number.isInteger(value) && value > 0 ? value : otherwise
  return 2 * count(planned?.subquestions, 8) * count(planned?.sourcesPerSubquestion, 12)
}

/**
 * The plugin core registers last (in `ResearchCapture`), so its permission hook runs after every other plugin's and
 * its tool hook refuses what earlier transforms added.
 */
export const make = (options: { readonly lookup?: Lookup } = {}) =>
  Plugin.define({
    id: "opencode.research.unattended",
    effect: Effect.fn("ResearchUnattendedPlugin")(function* (ctx) {
      const handle = ResearchRecordHandle.handle(ctx.location.directory, ctx.location.project.id)
      yield* Effect.addFinalizer(() => Effect.sync(handle.release))
      yield* install(ctx, () => handle.get()!, options)
    }),
  })

export const plugin = make()
