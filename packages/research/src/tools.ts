export * as Tools from "./tools.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import {
  Add,
  Card,
  Find,
  Pinned,
  Rating,
  Receipt,
  Script,
  Search,
  Searched,
  Standing,
  Table,
  Workspace,
} from "@opencode/research-library"
import { type Graph, Ref, ResearchRecord } from "@opencode/research-record"
import type { Store } from "@opencode/research-store"
import type { Session } from "@opencode/schema/session"
import { Research } from "@opencode/schema/research"
import { unattended } from "@opencode/schema/session-metadata"
import { Tool } from "@opencode/schema/tool"
import { Cause, Duration, Effect, Option, Schema } from "effect"
import fs from "node:fs"
import { isIP } from "node:net"
import path from "node:path"
import { Answer } from "./answer.js"
import { AnswerRender } from "./answer-render.js"
import { Evidence } from "./evidence.js"
import { Harness } from "./harness.js"
import { Repeats } from "./repeats.js"
import { Single } from "./single.js"
import { Switches } from "./switches.js"
import { Missing } from "./missing.js"
import { Unused } from "./unused.js"
import { GATE, local } from "./gate.js"
import { Integrity } from "./integrity.js"
import { Review } from "./review.js"
import { Screening } from "./screening.js"
import { Searches } from "./searches.js"
import { choose, chosen, DEFAULT, registry, roleOf, sources } from "./skills.js"

/**
 * A count the model passes. Models often send it as a string ("10"); in an evaluation run that refused about 900 calls in 16 standard
 * runs, each one a retry against the call budget, so a numeric string is read as its number.
 */
export const Count = Schema.Union([Schema.Number, Schema.NumberFromString.check(Schema.isFinite())])

export const PROGRAM = "research@2.3.0"

const decodeEffort = Schema.decodeUnknownOption(Research.Effort)

/** True once a count has reached the point where its run's wrap-up starts. */
const reached = (spent: { readonly used: number; readonly wrapUp?: number; readonly limit?: number }) => {
  const at = spent.wrapUp ?? spent.limit
  return at !== undefined && spent.used >= at
}

/** The part of its share a critic may spend searching and reading; the rest is for recording and judging. */
const CRITIC_SEARCHES = 0.75

/**
 * A critic's last model calls, which may only judge: two, so a judgment refused on the first (a claim id left out) can
 * be made again on the second.
 */
const CRITIC_VERDICTS = 2

/** What a critic may still call then. `execute` is a Code Mode program, whose own calls are each checked here. */
const VERDICT_TOOLS = new Set(["evidence_thin", "execute"])

/** The part of the time left before the wrap-up that a reader may take, so what it was not given still has time. */
const READER_TIME = 0.5

/** The part of a reader's time it may spend searching and reading; the rest is for writing claims and gaps. */
const READER_SEARCHES = 0.75

/** Model calls a reader may always make once it may no longer search, so one slow call never costs it its claims. */
const READER_WRITES = 3

/** How many sources one `library_sources` call lists, and how many the protocol's result lists for the lead. */
const SOURCES_LISTED = 100
const SOURCES_AT_START = 30

/** How long a model call the budget stopped waits for its session's interruption to land, so it is never sent. */
const STOP_WAIT = Duration.seconds(10)

/** The permission that starts a run, apart from the rest of `research`: only a lead is given it. */
export const PROTOCOL = "research_protocol"

/** How the protocol's `skills` reads to the lead: what it does and every skill there is to choose from. */
const SKILLS = [
  "The method skills this run works under, by id, chosen before the first search and pinned on every receipt. Leave it out for the defaults. A list replaces the defaults, so it must give every role at least one skill. Each skill goes to the agents of its roles.",
  ...registry.map(
    (skill) =>
      `- ${skill.id} (${skill.roles.join(", ")}${skill.default ? "; default" : ""}${skill.required ? "; always included" : ""}): ${skill.description}`,
  ),
].join("\n")

const failure = (error: unknown) =>
  error instanceof Tool.Error
    ? error
    : new Tool.Error({ message: error instanceof Error ? error.message : String(error) })

/**
 * An unattended run never fetches a URL a model typed (see `allow` in `install`), so there a work named by both DOI
 * and URL is added by its DOI, whose open-access copy the library finds and may fetch.
 */
export const byDoi = <W extends { readonly doi?: string; readonly url?: string }>(work: W, quiet: boolean): W => {
  if (!quiet || work.doi === undefined || work.url === undefined) return work
  const { url: _, ...rest } = work
  return rest as W
}

export const URL_REFUSED =
  "An unattended research run never fetches a URL you type: add the work by its DOI, from a library_find result, instead."

/** A refused fetch of a typed URL, said plainly in an unattended run. */
export const refusal = (message: string, quiet: boolean) =>
  quiet && /^fetching \S+ is not allowed$/.test(message) ? `${message}. ${URL_REFUSED}` : message

/** Every passage is fenced and addressed, so text from a source reads as data and is cited by its address. */
const passage = (item: { readonly address: string; readonly text: string; readonly page?: number }) =>
  `<passage address="${item.address}"${item.page === undefined ? "" : ` page="${item.page}"`}>\n${item.text}\n</passage>`

/** A searched paragraph with its sentences numbered as `library_read` numbers them, so one can be quoted from here. */
const numbered = (item: {
  readonly address: string
  readonly text: string
  readonly page?: number
  readonly sentences: readonly { readonly sentence: number; readonly text: string }[]
}) =>
  item.sentences.length === 0
    ? passage(item)
    : item.sentences.length === 1
      ? passage({ ...item, address: `${item.address}/s${item.sentences[0]!.sentence}` })
      : passage({ ...item, text: item.sentences.map((each) => `[s${each.sentence}] ${each.text}`).join(" ") })

/** A paragraph the model already has in full: its address and the sentence closest to the query, to quote from. */
const repeated = (
  item: { readonly address: string },
  sentences: readonly { readonly sentence: number; readonly text: string }[],
  query: string,
) => {
  const nearest = Find.closest(sentences, query)
  return `<passage address="${item.address}" repeated="in full in another result">\n${nearest === undefined ? "" : `[s${nearest.sentence}] ${nearest.text}`}\n</passage>`
}

/** Input fields only offered while their switch is on. */
const when = <F extends Schema.Struct.Fields>(name: Switches.Name, fields: F): F =>
  Switches.on(name) ? fields : ({} as F)

/** The sentences on either side of a quote, so a quote cut one sentence off is seen and cut again. */
const besideLines = (beside: ReturnType<typeof Evidence.quote>["beside"]) =>
  (["before", "after"] as const).flatMap((side) => {
    const item = beside[side]
    return item === undefined
      ? []
      : [`Not in the quote, the sentence ${side} (${item.address}): ${Unused.clip(item.text)}`]
  })

/** What an agent gets instead of a gap: the passages that come close, and what to do with each source. */
const openLines = (open: Extract<ReturnType<typeof Evidence.gap>, { readonly asked: unknown }>) => [
  `${Missing.OPEN}. The program searched ${open.searched === 1 ? "the 1 readable source" : `all ${open.searched} readable sources`} for this, and ${open.asked.length === 1 ? "1 source comes" : `${open.asked.length} sources come`} close. If a passage states it, quote it with evidence_quote and write the claim: then nothing is missing. If not, call evidence_gap again with the same fields and name each of these sources in dismissed with the reason: ${Missing.REASONS.join(", ")}.`,
  ...open.asked.map((source) =>
    [
      `${source.short}: ${source.title}`,
      ...(source.passages.length === 0
        ? ["(its passages were given before; it still needs a quote or a reason)"]
        : source.passages.map(
            ({ address, excerpt }) =>
              `<match address="${address}">\n${[
                ...(excerpt.beside === undefined ? [] : [excerpt.beside]),
                ...excerpt.sentences.map((sentence) => `[s${sentence.number}] ${sentence.text}`),
              ].join("\n")}\n</match>`,
          )),
    ].join("\n"),
  ),
  ...(open.unquoted.length === 0 ? [] : [`Sources this run has quoted nothing from: ${open.unquoted.join(", ")}`]),
  ...(open.unreadable.length === 0 ? [] : [`Sources with no text to search: ${open.unreadable.join(", ")}`]),
]

/** Gaps to look at again: a source added since a gap was checked holds passages that come close. */
const staleLines = (states: readonly Missing.State[]) =>
  states.flatMap((state) =>
    state.status === "stale"
      ? [
          `- gap ${state.gap.objectId}: sources added since it was checked come close. To close: record it again with evidence_gap, or quote what they say.`,
        ]
      : [],
  )

/** The facts the answer states although their evidence was judged thin: no gap is owed for them. */
const factLines = (facts: readonly Single.Fact[]) =>
  facts.map(
    (fact) =>
      `- ${fact.subquestion}: claim ${fact.claim.objectId} answers it on thin evidence, so the answer states it with that limit ("${fact.limit}"). More evidence would lift the limit; no gap is needed for it.`,
  )

/** How many quotes no claim cites are printed: the newest, since those are what the agent is working on. */
const LOOSE = 6

const looseLines = (quotes: ReturnType<typeof Evidence.looseQuotes>) =>
  quotes.length === 0
    ? []
    : [
        `${quotes.length === 1 ? "1 quote is" : `${quotes.length} quotes are`} on no claim yet${quotes.length > LOOSE ? `; the newest ${LOOSE}` : ""}. Cite each that bears on a sub-question in a claim; leave the rest:`,
        ...quotes
          .slice(-LOOSE)
          .map(
            (item) =>
              `- ${item.fragment}${item.address === undefined ? "" : ` (${item.address})`}: ${Unused.clip(item.quote, 160)}`,
          ),
      ]

export const install = Effect.fn("ResearchTools.install")(function* (
  ctx: Pick<Context, "tool" | "permission" | "session" | "location">,
  store: () => Store.Store,
  /**
   * The record if it already exists, without creating it: the budget checks run on every model call and every writer
   * dispatch in every project, and a project that never researches must not get a `.research/` from them.
   */
  existing: () => Store.Store | undefined = store,
  /** The databases the user allows searches in this project to use, read at each search. None when any may be used. */
  databases: Effect.Effect<readonly Search.Provider[] | undefined> = Effect.succeed(undefined),
) {
  const runOf = (sessionID: Session.ID) =>
    resolveRun(store, sessionID, (id) =>
      ctx.session.get({ sessionID: id }).pipe(
        Effect.map((session) => session.parentID),
        Effect.mapError(failure),
      ),
    )

  // Every tool a Code Mode program calls carries the program's own call id, and a commit key may write only once. So
  // the key numbers the calls made under one call id in this process. A program that runs again after a restart
  // makes the same keys, and its first write is refused as a retry.
  const made = new Map<string, number>()
  const keyOf = (id: string) => {
    const n = made.get(id) ?? 0
    made.set(id, n + 1)
    return `${id}#${n}`
  }

  const callOf = (tool: Tool.Context) =>
    Effect.map(runOf(tool.sessionID), (run) => ({
      program: PROGRAM,
      key: keyOf(tool.id),
      // The skills in the calling agent's instructions, as its run chose them: every receipt the call writes pins them.
      skills: sources(tool.agent, undefined, run === "none" ? DEFAULT : chosen(store(), run)),
      context: {
        run,
        session: tool.sessionID,
        message: tool.messageID,
        call: tool.id,
        initiator: { voice: "agent" as const, id: tool.agent },
      },
    }))

  /** Runs `work` for a tool call; any refusal reaches the agent as the tool's error, with its reason. */
  const run = <T>(tool: Tool.Context, work: (call: Evidence.Call) => T) =>
    Effect.flatMap(callOf(tool), (call) => Effect.try({ try: () => work(call), catch: failure }))

  /**
   * Asks the session's rules before each request, redirects included. A refusal is the tool's error. A request for a URL
   * the program worked out carries the library's gate, which an unattended run allows; one for a URL the model typed
   * (`typed`) does not, so in an unattended run it is denied and kept as a denial. Neither does any request to a typed
   * URL's site (its last two host labels, any subdomain or port), so a URL the program rewrites from a typed one, such
   * as an arXiv abstract's PDF, cannot carry the gate.
   */
  const allow = (tool: Tool.Context, typed: readonly (string | undefined)[] = []) => {
    const named = new Set(typed.flatMap((value) => (value === undefined ? [] : [siteOf(value)])))
    return Effect.map(
      Effect.context<never>(),
      (context) => (url: URL) =>
        Effect.runPromiseWith(context)(
          ctx.permission
            .assert({
              sessionID: tool.sessionID,
              agent: tool.agent,
              action: "webfetch",
              resources: [url.href],
              save: ["*"],
              source: { type: "tool", messageID: tool.messageID, id: tool.id },
              ...(named.has(siteOf(url.href)) ? {} : { metadata: { ...GATE } }),
            })
            .pipe(Effect.as(true)),
        ),
    )
  }

  /**
   * True for a session nobody is present in (`opencode research run`'s). Its library calls never render a page in
   * Chromium: a browser follows redirects without asking the gate. A session that cannot be read counts as unattended.
   */
  const unattendedSession = (sessionID: Session.ID) =>
    ctx.session.get({ sessionID }).pipe(
      Effect.map((session) => unattended(session.metadata)),
      Effect.orElseSucceed(() => true),
    )

  /** The effort the session was started with through the research API, if any (`Research.EFFORT`). */
  const heldEffort = (sessionID: Session.ID) =>
    ctx.session.get({ sessionID }).pipe(
      Effect.map((session) => Option.getOrUndefined(decodeEffort(session.metadata?.[Research.EFFORT]))),
      Effect.orElseSucceed(() => undefined),
    )

  /** A session's usage so far, as OpenCode keeps it; none when the session cannot be read. */
  const tokensOf = (sessionID: Session.ID) =>
    ctx.session.get({ sessionID }).pipe(
      Effect.map(
        (session): Evidence.Usage => ({
          input: session.tokens.input,
          cacheRead: session.tokens.cache.read,
          cacheWrite: session.tokens.cache.write,
          output: session.tokens.output + session.tokens.reasoning,
        }),
      ),
      Effect.option,
    )

  // What the tools say of themselves follows the setting this process runs; what a run requires follows its protocol.
  const minimal = Harness.current() === "minimal"

  // Each session's usage when its user's prompt arrived, so a run started from it counts the lead's scoping calls but
  // not what the session spent before. Kept for a few sessions, in this process only; without it, the lead's usage is
  // taken when the protocol is written.
  const atPrompt = new Map<Session.ID, Evidence.Usage>()
  /**
   * Each reader's time, set as its first model call starts: when it may no longer search or read (`reads`), when it is
   * stopped (`until`), and the model calls it has made since `reads`. In milliseconds since the epoch.
   */
  const readers = new Map<Session.ID, { readonly reads: number; readonly until: number; readonly writes: number }>()
  const repeats = Repeats.make()
  if (Switches.on("repeated-passages"))
    yield* ctx.session.hook("context", (event) => Effect.sync(() => repeats.note(event.sessionID, event.messages)))
  yield* ctx.session.hook("prompt", (event) =>
    tokensOf(event.sessionID).pipe(
      Effect.map((usage) => {
        // A reader sent again starts on a new share of the time left.
        readers.delete(event.sessionID)
        if (Option.isNone(usage)) return
        atPrompt.delete(event.sessionID)
        atPrompt.set(event.sessionID, usage.value)
        if (atPrompt.size > 32) atPrompt.delete(atPrompt.keys().next().value!)
      }),
      // The hook runs for every prompt in the project; nothing here may fail one.
      Effect.catchCause((cause) =>
        Effect.logWarning("research could not read a session's usage at its prompt", { cause }),
      ),
    ),
  )

  /**
   * A run's token usage: the sum of OpenCode's own per-session usage over the sessions the record shows working in the
   * run, the lead's less what it had spent before the run. A session that cannot be read is skipped and counted as
   * unread. Sessions are taken from the record, not the session tree, so a child left from an earlier run of the same
   * lead is not counted again.
   */
  // The lead's usage before a run never changes once the protocol is written, so it is read from the record once.
  const befores = new Map<string, Evidence.Usage | undefined>()
  const beforeOf = (run: string) => {
    if (!befores.has(run)) befores.set(run, Evidence.usageBefore(store(), run))
    return befores.get(run)
  }
  const usageOf = (run: string) =>
    Effect.gen(function* () {
      const ofRun = Evidence.sessionsOf(store().graph(), run)
      const lead = ofRun.lead
      const sessions = ofRun.sessions
      const before = beforeOf(run)
      const read = yield* Effect.forEach(sessions, (id) => tokensOf(id as Session.ID), { concurrency: 8 })
      const sum = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, sessions: 0, unread: 0 }
      read.forEach((usage, index) => {
        if (Option.isNone(usage)) return void (sum.unread += 1)
        const less = sessions[index] === lead && before !== undefined ? before : undefined
        sum.sessions += 1
        sum.input += Math.max(0, usage.value.input - (less?.input ?? 0))
        sum.cacheRead += Math.max(0, usage.value.cacheRead - (less?.cacheRead ?? 0))
        sum.cacheWrite += Math.max(0, usage.value.cacheWrite - (less?.cacheWrite ?? 0))
        sum.output += Math.max(0, usage.value.output - (less?.output ?? 0))
      })
      return sum as Evidence.RunUsage
    })
  /** The run's usage, or none when it cannot be counted, which leaves the token limit unchecked rather than failing. */
  const usageFor = (run: string) =>
    run === "none"
      ? Effect.succeed(undefined)
      : usageOf(run).pipe(
          Effect.catchCause((cause) =>
            Effect.as(Effect.logWarning("research could not count a run's tokens", { cause }), undefined),
          ),
        )

  /** True once the run has an answer: its budget no longer binds, so a lead's later chat is never cut off by it. */
  const answered = (run: string) =>
    store()
      .graph()
      .inRun(run)
      .some(
        (entry) =>
          entry.revision.kind === "receipt" &&
          entry.revision.body.step.kind === "tool" &&
          entry.revision.body.step.tool === "research.answer" &&
          entry.revision.body.outcome.status === "ok",
      )

  /** What the session's unanswered run has spent, or none when it is in no run, is answered, or cannot be counted. */
  const spentBy = (sessionID: Session.ID) =>
    (existing() === undefined ? Effect.succeed("none") : runOf(sessionID)).pipe(
      Effect.flatMap((run) =>
        run === "none" || answered(run)
          ? Effect.succeed(undefined)
          : Effect.map(usageFor(run), (usage) => Evidence.budget(store().graph(), run, new Date(), usage)),
      ),
      Effect.orElseSucceed(() => undefined),
    )
  const SPENDS = new Set(["reader", "critic"])
  // Looking up a cited source's standing spends no model call, and the lead must do it before the writer composes.
  // Screening records a judgment on sources the run already holds, like a claim or a gap: it spends nothing either, nor
  // does listing them.
  const FREE = new Set(["library_standing", "library_card", "library_screen", "library_sources"])
  const spends = (event: { readonly tool: string; readonly input: unknown }) =>
    (event.tool.startsWith("library_") && !FREE.has(event.tool)) ||
    (event.tool === "subagent" &&
      typeof event.input === "object" &&
      event.input !== null &&
      SPENDS.has(String((event.input as { agent?: unknown }).agent)))

  // Once a run reaches the wrap-up point of its budget (the limit less its reserve), nothing in it may search, add or
  // read another source, or send another reader or critic. The lead can still read what is open, record a claim or a
  // gap, and send the writer, which composes the answer from what the run holds. Before that, once readers have used
  // all but the critic's share of each sub-question still owed a judgment, no reader may be sent and only critics may
  // search and read; and a critic that has spent its own share may no longer search or read, only judge.
  yield* ctx.tool.hook("execute.before", (event) =>
    event.agent === "critic"
      ? Effect.flatMap(criticLeft(event.sessionID), (left) =>
          left !== undefined && left < CRITIC_VERDICTS && !VERDICT_TOOLS.has(event.tool)
            ? Effect.fail(
                new Tool.Error({ message: `Your last model calls accept only evidence_thin. ${leftLine(left)}` }),
              )
            : budgeted(event).pipe(
                Effect.mapError((error) =>
                  left === undefined ? error : new Tool.Error({ message: `${error.message}\n\n${leftLine(left)}` }),
                ),
              ),
        )
      : budgeted(event),
  )
  const budgeted = (event: {
    readonly tool: string
    readonly input: unknown
    readonly sessionID: Session.ID
    readonly agent: string
  }): Effect.Effect<void, Tool.Error> =>
    spends(event)
      ? Effect.flatMap(spentBy(event.sessionID), (spent) => {
          if (spent === undefined) return Effect.void
          if (spent.over)
            return Effect.fail(
              new Tool.Error({
                message:
                  spent.harness === "minimal"
                    ? `This run has reached its budget: no more searching, reading or helpers. ${SUBMIT}`
                    : "This run has reached its budget: no more searching, reading, readers or critics. Check research_status, then send the writer, which composes the answer from what the run holds.",
              }),
            )
          const critic = event.agent === "critic" || sendsAgent(event, "critic")
          if (spent.readersOver && !critic) return readersStopped(spent, event.sessionID)
          const time = event.agent === "reader" ? readers.get(event.sessionID) : undefined
          if (time !== undefined && Date.now() >= time.reads) return Effect.fail(new Tool.Error({ message: READ_OUT }))
          return event.agent === "critic" && event.tool.startsWith("library_")
            ? Effect.flatMap(criticSpent(event.sessionID, spent, CRITIC_SEARCHES), (done) =>
                done
                  ? Effect.fail(
                      new Tool.Error({
                        message:
                          "You have spent your share of this run's budget: no more searching or reading. Record evidence_dispute or evidence_stands for the claims you have searched, then judge the sub-question's evidence with evidence_thin now.",
                      }),
                    )
                  : Effect.void,
              )
            : Effect.void
        })
      : sendsWriter(event)
        ? Effect.flatMap(spentBy(event.sessionID), (spent) =>
            spent?.exhausted === true
              ? Effect.fail(
                  new Tool.Error({
                    message:
                      "This run's budget is spent, its wrap-up reserve too: no model call of the run may be made, so no writer can be sent. research_status shows what it holds.",
                  }),
                )
              : accounted(event.sessionID),
          )
        : Effect.void

  /**
   * What a critic or reader is told of its share after a tool, or undefined when it has none. In a minimal run every
   * agent is told the run's clock instead: there are no shares.
   */
  const shareLine = (sessionID: Session.ID, agent: string) => {
    if (minimal)
      return roleOf(agent) === undefined
        ? Effect.succeed(undefined)
        : Effect.map(spentBy(sessionID), (spent) =>
            spent?.harness === "minimal" ? clockLine(spent, roleOf(agent) === "research") : undefined,
          )
    if (agent === "critic")
      return Effect.map(criticLeft(sessionID), (left) => (left === undefined ? undefined : leftLine(left)))
    const time = agent === "reader" ? readers.get(sessionID) : undefined
    if (time === undefined) return Effect.succeed(undefined)
    return Effect.map(spentBy(sessionID), (spent) => (spent === undefined ? undefined : timeLine(time, Date.now())))
  }

  // A critic hears after each tool how many model calls it has left, so it judges before its share stops it, and a
  // reader how much of its time is left. A Code Mode program's inner calls return values, not text for the model: the
  // program's own result carries the line.
  yield* ctx.tool.hook("execute.after", (event) =>
    event.codemode
      ? Effect.void
      : Effect.map(shareLine(event.sessionID, event.agent), (line) => {
          if (line === undefined) return
          if (event.status === "error") {
            // The refusal for want of time says it already.
            if (!event.error.message.includes(line))
              event.error = new Tool.Error({ message: `${event.error.message}\n\n${line}` })
            return
          }
          const content = event.result.content
          event.result = {
            ...event.result,
            content: [
              ...(content === undefined
                ? []
                : typeof content === "string"
                  ? [{ type: "text" as const, text: content }]
                  : content),
              { type: "text" as const, text: line },
            ],
          }
        }),
  )

  /** Why a reader or a search is refused once readers have stopped: what the rest of the budget is kept for. */
  const readersStopped = (spent: Evidence.Budget, sessionID: Session.ID) =>
    runOf(sessionID).pipe(
      Effect.orElseSucceed(() => "none"),
      Effect.flatMap((run) => {
        // By their words: an operator never reads a sub-question's id.
        const subquestions = Evidence.protocolOf(store().graph(), run)?.body.subquestions ?? []
        const texts = (spent.critic?.owed ?? []).flatMap((id) =>
          subquestions.flatMap((item) => (item.id === id ? [item.text] : [])),
        )
        const which =
          texts.length === 0
            ? ""
            : ` to judge ${texts.length === 1 ? "this sub-question" : `these ${texts.length} sub-questions`}: ${texts.map((text) => `"${text}"`).join("; ")}`
        return Effect.fail(
          new Tool.Error({
            message: `Readers have stopped: the program keeps the rest of this run's budget before the wrap-up for the critic${which}. Send the critic now for each sub-question that has claims, and record a gap for one that has none. Each judgment gives readers room again.`,
          }),
        )
      }),
    )

  /**
   * True once a critic's own session has spent `factor` times one critic's share of the model calls or input tokens:
   * at three quarters of it it may no longer search or read, so it has room to record and judge, and at the whole share
   * it is stopped. The run keeps exactly one share per sub-question owed, so no critic eats into another's.
   */
  const criticSpent = (sessionID: Session.ID, spent: Evidence.Budget, factor: number) =>
    Effect.gen(function* () {
      const share = spent.critic
      if (share === undefined) return false
      const calls = callsOf(sessionID)
      if (share.calls !== undefined && calls >= Math.ceil(share.calls * factor)) return true
      if (share.tokens === undefined) return false
      const usage = yield* tokensOf(sessionID)
      return Option.isSome(usage) && Evidence.inputOf(usage.value) >= Math.ceil(share.tokens * factor)
    })

  /**
   * Each critic session's own count of its model calls and its input tokens, taken as each call starts: a call's
   * receipt and usage reach the record only once its response has ended, which can be after its tools run.
   */
  const issued = new Map<Session.ID, { readonly calls: number; readonly tokens: number; readonly size: number }>()
  const recorded = (sessionID: Session.ID) =>
    store()
      .graph()
      .inSession(sessionID)
      .filter((entry) => entry.revision.kind === "receipt" && entry.revision.body.step.kind === "model").length
  const callsOf = (sessionID: Session.ID) => Math.max(recorded(sessionID), issued.get(sessionID)?.calls ?? 0)
  const inputUsed = (sessionID: Session.ID) =>
    Effect.map(tokensOf(sessionID), Option.match({ onNone: () => 0, onSome: (usage) => Evidence.inputOf(usage) }))
  const issue = (sessionID: Session.ID) =>
    Effect.map(inputUsed(sessionID), (tokens) => {
      const last = issued.get(sessionID)
      issued.delete(sessionID)
      issued.set(sessionID, {
        calls: callsOf(sessionID) + 1,
        tokens,
        size: last === undefined ? 0 : Math.max(0, tokens - last.tokens),
      })
      if (issued.size > 256) issued.delete(issued.keys().next().value!)
    })

  /**
   * How many model calls a critic may still make after the one whose tools are running, or undefined when it has no
   * share (no run, an answered run, or a protocol without one). Of the input tokens, the calls left are those that fit
   * if each sends as much as the last one did.
   */
  const criticLeft = (sessionID: Session.ID): Effect.Effect<number | undefined> =>
    Effect.gen(function* () {
      const spent = yield* spentBy(sessionID)
      const share = spent?.critic
      if (share === undefined || (share.calls === undefined && share.tokens === undefined)) return undefined
      const last = issued.get(sessionID)
      const calls = share.calls === undefined ? Infinity : Math.max(0, share.calls - callsOf(sessionID))
      const used = yield* inputUsed(sessionID)
      if (share.tokens === undefined || last === undefined) return calls === Infinity ? undefined : calls
      // The running call's own input may not be counted yet: take it as large as the call before it.
      const size = used > last.tokens ? used - last.tokens : last.size
      if (size === 0) return calls === Infinity ? undefined : calls
      const room = share.tokens - (last.tokens + size)
      return Math.min(calls, room <= 0 ? 0 : Math.max(1, Math.floor(room / size)))
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.as(Effect.logWarning("research could not count a critic's calls", { cause }), undefined),
      ),
    )

  /**
   * Whether an agent has no model calls to spare for another look before it records a gap: past the wrap-up, a reader at
   * the end of its time, or a critic near the calls kept for its judgment.
   */
  const lastTry = (sessionID: Session.ID, agent: string) =>
    Switches.on("missing-claims")
      ? Effect.gen(function* () {
          if (agent === "critic") {
            const left = yield* criticLeft(sessionID)
            if (left !== undefined && left < CRITIC_VERDICTS + 2) return true
          }
          const spent = yield* spentBy(sessionID)
          if (spent?.over === true) return true
          if (agent !== "reader") return false
          const own = readers.get(sessionID)
          return (
            spent?.readersStopped === true ||
            (own !== undefined && (Date.now() >= own.until || own.writes >= READER_WRITES - 1))
          )
        })
      : Effect.succeed(false)

  /** Counts a reader's model call against its time, which its first one sets from the time left before the wrap-up. */
  const time = (sessionID: Session.ID, spent: Evidence.Budget, run: string) => {
    // A minimal run stops no reader early.
    if (spent.harness === "minimal") return
    const now = Date.now()
    const had = readers.get(sessionID)
    if (had !== undefined) {
      if (now >= had.reads) readers.set(sessionID, { ...had, writes: had.writes + 1 })
      return
    }
    const started = Evidence.startedAt(store().graph(), run)
    if (started === undefined || spent.minutes.limit === undefined) return
    const share = (started + (spent.minutes.wrapUp ?? spent.minutes.limit) * 60_000 - now) * READER_TIME
    if (share <= 0) return
    readers.set(sessionID, { reads: now + share * READER_SEARCHES, until: now + share, writes: 0 })
    if (readers.size > 256) readers.delete(readers.keys().next().value!)
  }

  // The writer cannot search or record a gap, so it cannot act on research_answer's refusal while a sub-question is
  // neither answered nor disclosed. The lead can: its call to send the writer is refused until answered plus
  // disclosed equals asked, counted as research_answer counts it, with the run's usage (past the wrap-up point, what is
  // left is disclosed as unfinished).
  const sendsAgent = (event: { readonly tool: string; readonly input: unknown }, agent: string) =>
    event.tool === "subagent" &&
    typeof event.input === "object" &&
    event.input !== null &&
    (event.input as { agent?: unknown }).agent === agent
  const sendsWriter = (event: { readonly tool: string; readonly input: unknown }) => sendsAgent(event, "writer")
  const accounted = (sessionID: Session.ID) =>
    Effect.gen(function* () {
      if (existing() === undefined) return
      const run = yield* runOf(sessionID).pipe(Effect.orElseSucceed(() => "none"))
      if (run === "none") return
      const usage = yield* usageFor(run)
      const graph = store().graph()
      const account = Evidence.status(graph, run, new Date(), usage).account
      if (account.asked.length === 0 || account.missing.length === 0) return
      return yield* Effect.fail(new Tool.Error({ message: Evidence.unaccounted(graph, run, account) }))
    })

  // A refused tool does not stop a model call already under way: a reader or critic sent before the wrap-up point keeps
  // calling the model, and so does everyone once the limit itself is reached. So the
  // model call is stopped where it starts. Once a run is past the wrap-up point of its model calls or input tokens, a
  // reader's or critic's session is interrupted, and its lead hears that it was cancelled. Minutes start the wrap-up but
  // never interrupt. At the limit itself every session of the run is interrupted. Each session is stopped once per run and
  // level (wrap-up, then the limit): a lead the researcher prompts again afterwards is theirs to continue, and never cut off for good. Only a session's
  // own turn is interrupted: a title or compaction call runs in another fiber and is counted, not stopped.
  const stopped = new Set<string>()
  const stop = (event: { readonly sessionID: Session.ID; readonly agent: string; readonly kind: string }) =>
    event.kind !== "primary"
      ? Effect.void
      : Effect.gen(function* () {
          const spent = yield* spentBy(event.sessionID)
          if (spent === undefined) return
          const wrapped = reached(spent.modelCalls) || (spent.inputTokens !== undefined && reached(spent.inputTokens))
          const agent = String(event.agent)
          const run = yield* runOf(event.sessionID).pipe(Effect.orElseSucceed(() => "none"))
          const own = agent === "reader" ? readers.get(event.sessionID) : undefined
          // A reader past the readers' stop point, and a critic past a quarter more than its share, are stopped too.
          const level = spent.exhausted
            ? "limit"
            : wrapped && SPENDS.has(agent)
              ? "wrap-up"
              : spent.readersStopped && agent === "reader"
                ? "readers"
                : own !== undefined && Date.now() >= own.until && own.writes >= READER_WRITES
                  ? "reader-time"
                  : agent === "critic" && (yield* criticSpent(event.sessionID, spent, 1))
                    ? "critic-share"
                    : undefined
          if (level === undefined) {
            if (agent === "critic") yield* issue(event.sessionID)
            if (agent === "reader") time(event.sessionID, spent, run)
            return
          }
          // Keyed by level too: a reader stopped at the wrap-up point and then continued is stopped again at the limit.
          // Readers can stop again once a judgment has let them go on: each stop has fewer sub-questions owed.
          const key = `${run}:${event.sessionID}:${level === "readers" ? `readers-${spent.critic?.owed.length}` : level === "reader-time" ? `${level}-${own?.until}` : level}`
          if (stopped.has(key)) return
          stopped.add(key)
          if (stopped.size > 1024) stopped.delete(stopped.values().next().value!)
          yield* ctx.session.interrupt({ sessionID: event.sessionID } as never).pipe(Effect.ignore)
          yield* Effect.logWarning("research stopped a model call: the run reached its budget", {
            sessionID: event.sessionID,
            agent: event.agent,
            exhausted: spent.exhausted,
            level,
          })
          // The interrupt is forked onto the session's turn, which runs this hook: wait for it, so this call is never
          // sent. Should it not land (the turn was already settling), the call goes after the wait.
          yield* Effect.sleep(STOP_WAIT)
        }).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("research could not check a model call against its run's budget", { cause }),
          ),
        )

  /**
   * The review comes after the answer, when the run's budget no longer binds, so it has its own: the protocol's
   * `review` share of the run's model calls (every reviewer of the run together) and input tokens (each reviewer's
   * session). Past it the reviewer's session is stopped, once, and the answer stands without the rest of the review.
   */
  const reviewSpent = (sessionID: Session.ID, run: string) =>
    Effect.gen(function* () {
      const graph = store().graph()
      const share = Review.share(Evidence.protocolOf(graph, run)?.body.budgets ?? {})
      if (share === undefined) return false
      if (share.calls !== undefined && Review.calls(graph, run) >= share.calls) return true
      if (share.tokens === undefined) return false
      const usage = yield* tokensOf(sessionID)
      return Option.isSome(usage) && Evidence.inputOf(usage.value) >= share.tokens
    })
  const stopReviewer = (event: { readonly sessionID: Session.ID; readonly agent: string; readonly kind: string }) =>
    event.kind !== "primary" || String(event.agent) !== Review.ID || existing() === undefined
      ? Effect.void
      : Effect.gen(function* () {
          const run = yield* runOf(event.sessionID).pipe(Effect.orElseSucceed(() => "none"))
          if (run === "none" || !(yield* reviewSpent(event.sessionID, run))) return
          const key = `${run}:${event.sessionID}:review-share`
          if (stopped.has(key)) return
          stopped.add(key)
          yield* ctx.session.interrupt({ sessionID: event.sessionID } as never).pipe(Effect.ignore)
          yield* Effect.logWarning("research stopped the reviewer: the run's review share is spent", {
            sessionID: event.sessionID,
          })
          yield* Effect.sleep(STOP_WAIT)
        }).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("research could not check the reviewer against its share", { cause }),
          ),
        )
  // One hook for both checks: the reviewer is never a reader or critic, so at most one of them stops a call.
  const stops = (event: { readonly sessionID: Session.ID; readonly agent: string; readonly kind: string }) =>
    String(event.agent) === Review.ID ? stopReviewer(event) : stop(event)
  yield* ctx.session.hook("http.request", stops)
  // A model call over a provider's WebSocket starts with its first frame.
  yield* ctx.session.hook("experimental.ws.send", stops)

  /**
   * The run a session joined through its parent, when it wrote no protocol of its own: a subagent sent by a lead. Such a
   * session never starts a run (a critic wrote a protocol and began a second run).
   */
  const subagentRun = (sessionID: Session.ID) =>
    Effect.gen(function* () {
      const own = store()
        .graph()
        .inSession(sessionID)
        .some((entry) => entry.revision.kind === "protocol")
      if (own) return undefined
      const parent = yield* ctx.session.get({ sessionID }).pipe(
        Effect.map((session) => session.parentID),
        Effect.mapError(failure),
      )
      if (parent === undefined) return undefined
      const run = yield* runOf(parent)
      return run === "none" ? undefined : run
    })

  // Every Code Mode program a run's agents execute is kept as a script receipt: its code, each call it made with its
  // input and what came back, and its result, so replay can run it again from the record with no live call. A
  // program outside a research run is not kept. Keeping it never fails the call.
  yield* ctx.tool.hook("execute.after", (event) =>
    event.script === undefined
      ? Effect.void
      : runOf(event.sessionID).pipe(
          Effect.flatMap((run) =>
            run === "none"
              ? Effect.void
              : Effect.sync(() =>
                  Script.record(
                    store(),
                    {
                      program: PROGRAM,
                      key: `script:${event.id}`,
                      skills: sources(event.agent, undefined, chosen(store(), run)),
                      context: {
                        run,
                        session: event.sessionID,
                        message: event.messageID,
                        call: event.id,
                        initiator: { voice: "agent", id: event.agent },
                      },
                    },
                    Script.codemode(event.script!, new Date().toISOString(), versionOf),
                  ),
                ),
          ),
          Effect.catchCause((cause) => Effect.logWarning("research could not keep a script receipt", { cause })),
        ),
  )

  // Read once, when the plugin loads: a run's search source cannot change under it (see Search.VARIABLE).
  const searchMode = Search.mode()

  /** What `research_status` returns for `run`, read from the record without writing to it. */
  const statusOf = (run: string, usage: Evidence.RunUsage | undefined, quiet: boolean, settled = false) => {
    const graph = store().graph()
    const integrity = Integrity.latest(store(), graph, run)
    // Read after the run (the research API), an answered run is held to the budget its answer recorded, not to the
    // clock now: otherwise the minutes since the answer count as spent and a finished run reads as over budget.
    const answered = settled ? Answer.latest(graph, run) : undefined
    const recorded = answered === undefined ? undefined : Answer.budgetOf(store(), answered)
    // The review's open findings on the latest answer, which the lead owes a revision or a reply.
    const latest = Answer.latest(graph, run)
    const review =
      latest === undefined
        ? []
        : Review.open(graph, Answer.forReview(store(), latest)).map((finding) => ({
            review: finding.listed.review.objectId,
            number: finding.number,
            sentence: finding.sentence,
            issue: finding.issue,
          }))
    return {
      ...Evidence.status(graph, run, new Date(), usage, recorded),
      ...(review.length === 0 ? {} : { review }),
      ...(integrity === undefined ? {} : { integrity }),
      standing: Integrity.standing(store(), graph, run),
      searched: Searches.ofRun(store(), run),
      denied: Evidence.denials(store(), run).map(({ action, resources, agent, receipt }) => ({
        action,
        resources,
        agent,
        receipt,
      })),
      ...(quiet && Pinned.rebindingOff() ? { rebinding: "off" as const } : {}),
    }
  }

  yield* ctx.tool.transform((editor) => {
    editor.namespace({
      name: "library",
      description:
        "The works this project holds. A passage's address names a sentence as ab12:1/p1/s2; every passage comes back with its address, and a quote is cut by it.",
    })
    editor.namespace({
      name: "evidence",
      description:
        "The record: cut quotes, run computations, write claims and record gaps. A claim is refused unless this session cut the quote or ran the computation it cites.",
    })
    editor.namespace({
      name: "research",
      description: "The run: write the protocol, read what is open, compose the answer.",
    })

    editor.add({
      name: "find",
      description: FIND_DESCRIPTION[searchMode],
      options: { namespace: "library", permission: "library" },
      // A run that pins its provider keeps the input it had before providers could be named, so its prompt is the same.
      input: searchMode === "auto" ? FindInput : PinnedFindInput,
      output: FindOutput,
      execute: (raw: { query: string; limit?: unknown; provider?: unknown }, tool) =>
        Effect.gen(function* () {
          // A Code Mode program's call reaches here undecoded, so a limit may arrive as "5". The receipt keeps the
          // number the search used, never the string.
          const limit = findLimit(raw.limit)
          if (limit === undefined)
            return yield* Effect.fail(
              new Tool.Error({
                message: `limit must be a whole number from 1 to 50, not ${JSON.stringify(raw.limit)}`,
              }),
            )
          const asked = askedOf(raw.provider)
          if (asked === undefined)
            return yield* Effect.fail(
              new Tool.Error({
                message: `provider must be auto, or one or more of ${Search.PROVIDERS.join(", ")}, not ${JSON.stringify(raw.provider)}`,
              }),
            )
          // A pinned run searches its one provider: no call may mix another into the cell.
          if (searchMode !== "auto" && asked !== "auto" && asked !== searchMode)
            return yield* Effect.fail(
              new Tool.Error({
                message: `this run pins its search to ${Search.NAME[searchMode]} (${Search.VARIABLE}); search without naming a provider`,
              }),
            )
          const wanted = searchMode === "auto" ? asked : searchMode
          // The user's choice of databases never reaches a pinned run, whose cell must stay what its runner set.
          const allowed = searchMode === "auto" ? yield* databases : undefined
          const refused =
            allowed === undefined || wanted === "auto"
              ? []
              : (typeof wanted === "string" ? [wanted] : wanted).filter((provider) => !allowed.includes(provider))
          if (allowed !== undefined && refused.length > 0)
            return yield* Effect.fail(
              new Tool.Error({
                message: `the user turned off ${refused.map((provider) => Search.NAME[provider]).join(" and ")} in settings; this project may search ${allowed.map((provider) => Search.NAME[provider]).join(", ")}`,
              }),
            )
          const input = {
            query: raw.query,
            limit,
            ...(raw.provider === undefined || searchMode !== "auto" ? {} : { provider: asked }),
          }
          const call = yield* callOf(tool)
          const started = Receipt.now(call)
          const permitted = yield* allow(tool)
          const quiet = yield* unattendedSession(tool.sessionID)
          const options = { allow: (url: URL) => permitted(url).catch(() => false), allowed }
          const found = yield* Effect.tryPromise({
            try: () =>
              pinned(quiet, () =>
                typeof wanted === "string"
                  ? Search.find(input.query, limit, { ...options, mode: wanted }).then((result) => ({
                      results: [result],
                      missed: result.missed,
                    }))
                  : Search.findAll(input.query, limit, wanted, options),
              ),
            catch: failure,
          })
          // Output v3 keeps each provider's raw answer as an artifact the receipt writes, and cites it as the works'
          // origin, so a recheck reads the stored answer and needs no network (v2 named the source alone; v1 was the
          // bare list of works).
          const written = yield* Effect.try({
            try: () => {
              const kept = Searched.store(store(), call, found.results)
              return Receipt.commit(
                store(),
                call,
                started,
                stored(
                  Searched.TOOL,
                  input,
                  { asked: wanted, searches: kept.entries, missed: found.missed } satisfies Searched.Output,
                  Searched.OUTPUT_VERSION,
                ),
                kept.revisions,
              )
            },
            catch: failure,
          })
          const works = found.results.flatMap((result) =>
            result.works.map((work) => ({ ...work, provider: result.source })),
          )
          const missed = found.missed
          const several = found.results.length > 1
          return {
            output: {
              works,
              source: found.results[0]!.source,
              providers: found.results.map((result) => result.source),
              ...(missed.length === 0 ? {} : { missed }),
              receipt: written.receipt.objectId,
            },
            content: [
              ...found.results.flatMap((result) => [
                ...(several ? [`${Search.NAME[result.source]} (${result.works.length}):`] : []),
                ...result.works.map(workLine),
              ]),
              ...(missed.length === 0
                ? []
                : [
                    several || typeof wanted !== "string"
                      ? `could not answer: ${missed.map((miss) => `${Search.NAME[miss.source]} (${miss.reason})`).join("; ")}`
                      : `searched ${Search.NAME[found.results[0]!.source]}: ${missed.map((miss) => `${Search.NAME[miss.source]} could not answer (${miss.reason})`).join("; ")}`,
                  ]),
              `receipt ${written.receipt.objectId}`,
            ].join("\n"),
          }
        }),
    })

    editor.add({
      name: "add",
      description:
        "Add a work by DOI, URL or file, or a registered trial by its ClinicalTrials.gov id (trial, from a library_find result): store its bytes, extract its text and build its structure tree. A trial is a dataset whose text is the registry record's fields (summary, design, interventions, outcomes, eligibility). A URL may be the paper's landing page (a journal, OJS, arXiv, bioRxiv, a repository or archive.org): the PDF it leads to is found and stored, and a DOI's open-access PDF is found through OpenAlex. Sites' robots.txt is obeyed. A PDF is read from its text layer, and every passage says its page; a scanned PDF is stored but has no text until OCR is built. In an unattended research run (opencode research run) a URL you type is never fetched: add by DOI, and given both, the DOI is used.",
      options: { namespace: "library", permission: "library" },
      input: Schema.Struct({
        doi: Schema.optional(Schema.String),
        url: Schema.optional(Schema.String),
        file: Schema.optional(Schema.String.annotate({ description: "A path, relative to the project." })),
        trial: Schema.optional(
          Schema.String.annotate({ description: "A ClinicalTrials.gov id, such as NCT02432287." }),
        ),
        title: Schema.optional(Schema.String),
      }),
      output: AddOutput,
      execute: (input, tool) =>
        Effect.gen(function* () {
          // A relative path names a file in the project, and reading it goes through the session's rules.
          const file = input.file === undefined ? undefined : path.resolve(ctx.location.directory, input.file)
          // The record is not a work: its text is what agents wrote, and adding it would let a model's words pass for a
          // source's (a DOI an unattended run may add, a quote).
          if (file !== undefined && inside(store().layout.root, file))
            return yield* Effect.fail(
              new Tool.Error({ message: "The research record is not a work, so it cannot be added." }),
            )
          if (file !== undefined)
            yield* ctx.permission.assert({
              sessionID: tool.sessionID,
              agent: tool.agent,
              action: "read",
              resources: [file],
              save: ["*"],
            })
          const call = yield* callOf(tool)
          const quiet = yield* unattendedSession(tool.sessionID)
          const work = byDoi(input, quiet)
          const asked = yield* allow(tool, [work.url])
          const added = yield* Effect.tryPromise({
            try: () =>
              pinned(quiet, () =>
                Add.add(
                  store(),
                  { ...work, ...(file === undefined ? {} : { file }) },
                  {
                    ...call,
                    allow: (url) => asked(url).catch(() => false),
                    ...(quiet ? { render: false as const } : {}),
                  },
                ),
              ),
            catch: (error) => {
              const refused = failure(error)
              return new Tool.Error({ message: refusal(refused.message, quiet) })
            },
          })
          return {
            output: added,
            content: [
              `${added.status}: source ${added.source.objectId}${added.doi?.needsReview === true ? " (needs review: its DOI was not confirmed)" : ""}${added.standing?.needsReview === true ? ` (${added.standing.detail})` : ""}`,
              added.representation === undefined ? "no text extracted" : "text extracted",
              ...added.notes,
            ].join("\n"),
          }
        }),
    })

    editor.add({
      name: "add_many",
      description:
        "Add several works at once, by DOI or URL, or trials by their ClinicalTrials.gov id: each is fetched and stored as library_add would, works on different sites are fetched at the same time, and each gets its own receipt. Works the library already holds are not fetched again. One failing does not stop the rest. In an unattended research run (opencode research run) a URL you type is never fetched: give DOIs.",
      options: { namespace: "library", permission: "library" },
      input: Schema.Struct({
        works: Schema.Array(
          Schema.Struct({
            doi: Schema.optional(Schema.String),
            url: Schema.optional(Schema.String),
            trial: Schema.optional(Schema.String),
            title: Schema.optional(Schema.String),
          }),
        ),
      }),
      output: Schema.Struct({
        works: Schema.Array(
          Schema.Union([
            Schema.Struct({ ok: Schema.Literal(true), ...AddOutput.fields }),
            Schema.Struct({ ok: Schema.Literal(false), error: Schema.String }),
          ]),
        ),
      }),
      execute: (input, tool) =>
        Effect.gen(function* () {
          const call = yield* callOf(tool)
          const quiet = yield* unattendedSession(tool.sessionID)
          const wanted = input.works.map((work) => byDoi(work, quiet))
          const asked = yield* allow(
            tool,
            wanted.map((work) => work.url),
          )
          const works = yield* Effect.tryPromise({
            try: () =>
              pinned(quiet, () =>
                Add.addMany(store(), wanted, {
                  ...call,
                  allow: (url) => asked(url).catch(() => false),
                  ...(quiet ? { render: false as const } : {}),
                }),
              ),
            catch: failure,
          })
          return {
            output: { works },
            content: works
              .map((work, index) =>
                work.ok
                  ? `${index + 1}. ${work.status}: source ${work.source.objectId}${work.doi?.needsReview === true ? " (needs review: its DOI was not confirmed)" : ""}${work.standing?.needsReview === true ? ` (${work.standing.detail})` : ""}${work.notes.length === 0 ? "" : ` (${work.notes.at(-1)})`}`
                  : `${index + 1}. failed: ${refusal(work.error, quiet)}`,
              )
              .join("\n"),
          }
        }),
    })

    editor.add({
      name: "standing",
      description:
        "Look up again whether works were retracted, corrected, or drew an expression of concern, in Crossref (Retraction Watch's data among it) and OpenAlex. library_add looks it up once; call this before an answer leans on an older source, or when research_status lists cited sources never looked up. Without a source, every source with a confirmed DOI is looked up. A claim citing a retracted source is held by the answer's integrity check until it is fixed or the researcher accepts it.",
      options: { namespace: "library", permission: "library" },
      input: Schema.Struct({
        sources: Schema.optional(
          Schema.Array(Schema.String).annotate({
            description: "Short addresses, such as ab12. All sources when left out.",
          }),
        ),
      }),
      output: StandingOutput,
      execute: (input, tool) =>
        Effect.gen(function* () {
          const call = yield* callOf(tool)
          const asked = yield* allow(tool)
          const quiet = yield* unattendedSession(tool.sessionID)
          const ids = yield* Effect.try({
            try: () => input.sources?.map((source) => Find.outline(store(), source).source.objectId),
            catch: failure,
          })
          const result = yield* Effect.tryPromise({
            try: () =>
              pinned(quiet, () =>
                Standing.refresh(store(), ids, { ...call, allow: (url) => asked(url).catch(() => false) }),
              ),
            catch: failure,
          })
          return {
            output: { sources: result.sources, receipt: result.receipt.objectId },
            content: [
              ...result.sources.map(
                (item) =>
                  `- source ${item.source}${item.doi === undefined ? "" : ` (${item.doi})`}: ${item.detail}${item.notes.length === 0 ? "" : ` (${item.notes.join("; ")})`}`,
              ),
              `receipt ${result.receipt.objectId}`,
            ].join("\n"),
          }
        }),
    })

    editor.add({
      name: "card",
      description:
        "A source's authority card and rating (#59): its venue, peer review, preprint status, reception, standing, authors and field as Crossref and OpenAlex record them, each with its date, and the grade the rubric gives it with its reasons. Read it instead of judging a source from memory. library_add builds the card; refresh looks it up again. A grade C or D source never establishes a finding on its own, and a source that fails a gate is an object of study only.",
      options: { namespace: "library", permission: "library" },
      input: Schema.Struct({
        sources: Schema.Array(Schema.String).annotate({ description: "Short addresses, such as ab12." }),
        refresh: Schema.optional(
          Schema.Boolean.annotate({ description: "Look the sources up again before reading their cards." }),
        ),
      }),
      output: CardOutput,
      execute: (input, tool) =>
        Effect.gen(function* () {
          const call = yield* callOf(tool)
          const asked = yield* allow(tool)
          const located = yield* Effect.try({
            try: () => input.sources.map((source) => Find.outline(store(), source)),
            catch: failure,
          })
          const refreshed =
            input.refresh === true
              ? yield* Effect.tryPromise({
                  try: () =>
                    Card.refresh(
                      store(),
                      located.map((item) => item.source.objectId),
                      { ...call, allow: (url) => asked(url).catch(() => false) },
                    ),
                  catch: failure,
                })
              : undefined
          const graph = store().graph()
          const cards = located.map((item) => {
            const card = Card.read(store(), graph, item.source.objectId)
            const rated = Rating.rate(card)
            // What the lookup could not do: a service down or refused, or a source with no DOI to look up.
            const notes = refreshed?.sources.find((entry) => entry.source === item.source.objectId)?.notes ?? []
            return {
              source: item.short,
              title: item.title,
              grade: rated.grade,
              use: rated.use,
              rating: Rating.line(rated),
              card: Card.lines(card),
              notes,
            }
          })
          return {
            output: { sources: cards, ...(refreshed === undefined ? {} : { receipt: refreshed.receipt.objectId }) },
            content: [
              ...cards.flatMap((item) => [
                `${item.title} (${item.source}): ${item.rating}`,
                ...item.card.map((line) => `- ${line}`),
                ...item.notes.map((note) => `- lookup: ${note}`),
                "",
              ]),
              ...(refreshed === undefined ? [] : [`receipt ${refreshed.receipt.objectId}`]),
            ]
              .join("\n")
              .trimEnd(),
          }
        }),
    })

    editor.add({
      name: "sources",
      description:
        "List the sources this project already holds: each one's short address, authors, year and title, and whether its text can be read. Reads the record only: it searches nothing and costs no search. Look here before saying that no source covers something.",
      options: { namespace: "library", permission: "library" },
      input: Schema.Struct({
        from: Schema.optional(
          Count.annotate({ description: "The number of the first source to list; 1 when left out." }),
        ),
      }),
      output: SourcesOutput,
      execute: (input, tool) =>
        run(tool, () => sourcesOf(store(), Number(input.from ?? 1), SOURCES_LISTED)).pipe(
          Effect.map((result) => ({ output: result, content: sourcesText(result) })),
        ),
    })

    editor.add({
      name: "outline",
      description: "A work's sections, with how many paragraphs and sentences each holds.",
      options: { namespace: "library", permission: "library" },
      input: Schema.Struct({ source: Schema.String.annotate({ description: "A short address, such as ab12." }) }),
      output: OutlineOutput,
      execute: (input, tool) =>
        run(tool, () => Find.outline(store(), input.source)).pipe(
          Effect.map((result) => ({
            output: result,
            content: [
              `${result.title} (${result.short})`,
              ...result.sections.map(
                (item) =>
                  `${item.section}. ${item.heading}: ${item.paragraphs} paragraphs, ${item.sentences} sentences`,
              ),
              result.note,
            ]
              .filter((line) => line !== "")
              .join("\n"),
          })),
        ),
    })

    editor.add({
      name: "read",
      description: "Read a work from an address onwards. Every sentence comes back with its address.",
      options: { namespace: "library", permission: "library" },
      input: Schema.Struct({
        address: Schema.String.annotate({ description: "ab12, ab12:2 or ab12:2/p3/s1" }),
        limit: Schema.optional(Count),
      }),
      output: ReadOutput,
      execute: (input, tool) =>
        run(tool, () => Find.read(store(), input)).pipe(
          Effect.map((result) => ({
            output: result,
            content: [
              ...result.sentences.map(passage),
              // Never an empty answer: a reader took one for an unreadable work.
              result.sentences.length === 0
                ? `no sentences at or after ${result.address}; library_outline lists the sections that hold text`
                : "",
              result.truncated ? "(more follows)" : "",
              result.note,
            ]
              .filter((line) => line !== "")
              .join("\n\n"),
          })),
        ),
    })

    editor.add({
      name: "grep",
      description:
        "Sentences matching a regular expression across every stored text. Returns a receipt id a gap can cite.",
      options: { namespace: "library", permission: "library" },
      input: Schema.Struct({
        pattern: Schema.String,
        source: Schema.optional(Schema.String),
        limit: Schema.optional(Count),
      }),
      output: GrepOutput,
      execute: (input, tool) =>
        run(tool, (call) => {
          const started = Receipt.now(call)
          const result = Find.grep(store(), input)
          const written = Receipt.commit(store(), call, started, stored("library.grep", input, result), [])
          return { ...result, receipt: written.receipt.objectId }
        }).pipe(
          Effect.map((result) => ({
            output: result,
            content: [
              ...result.hits.map(passage),
              `${result.searched} sentences searched; receipt ${result.receipt}`,
            ].join("\n\n"),
          })),
        ),
    })

    editor.add({
      name: "search",
      description: [
        Switches.on("sentence-numbers")
          ? "Paragraphs ranked by how well they match a query, with each sentence numbered: [s4] in ab12:3/p2 is quoted as ab12:3/p2/s4."
          : "Paragraphs ranked by how well they match a query.",
        ...(Switches.on("repeated-passages")
          ? [
              "A paragraph another result already gave you in full comes back as its address and closest sentence; library_read prints it again.",
            ]
          : []),
        "Returns a receipt id a gap can cite.",
      ].join(" "),
      options: { namespace: "library", permission: "library" },
      input: Schema.Struct({
        query: Schema.String,
        source: Schema.optional(Schema.String),
        limit: Schema.optional(Count),
      }),
      output: SearchOutput,
      execute: (input, tool) =>
        run(tool, (call) => {
          const started = Receipt.now(call)
          const result = Find.search(store(), input)
          const written = Receipt.commit(store(), call, started, stored("library.search", input, result), [])
          return { ...result, receipt: written.receipt.objectId }
        }).pipe(
          Effect.map((result) => {
            // A Code Mode program gets the output, not this text, so nothing it finds counts as shown.
            const once = Switches.on("repeated-passages") && tool.codemode !== true
            const content = [
              ...result.hits.map((hit) => {
                const sentences = Find.numbered(store(), hit.address)
                const full = Switches.on("sentence-numbers") ? numbered({ ...hit, sentences }) : passage(hit)
                if (!once || !repeats.holds(tool.sessionID, full)) return full
                const short = repeated(hit, sentences, input.query)
                return short.length < full.length ? short : full
              }),
              `${result.searched} paragraphs searched; receipt ${result.receipt}`,
            ].join("\n\n")
            if (once) repeats.add(tool.sessionID, content)
            return { output: result, content }
          }),
        ),
    })

    editor.add({
      name: "cites",
      description: "A work's reference list, as printed.",
      options: { namespace: "library", permission: "library" },
      input: Schema.Struct({ source: Schema.String }),
      output: CitesOutput,
      execute: (input, tool) =>
        run(tool, () => Find.cites(store(), input.source)).pipe(
          Effect.map((result) => ({
            output: result,
            content: [...result.entries.map(passage), result.note].filter((line) => line !== "").join("\n\n"),
          })),
        ),
    })

    editor.add({
      name: "screen",
      description: `Screen sources this run added against the protocol's eligibility criteria: include, exclude or unsure, with the reason (an exclusion names the criterion it fails). Writes one screening judgment per source; screening a source again revises its judgment. At most ${Screening.BATCH} sources per call. Returns the run's counts: added, included, excluded, unsure and unscreened. An answer may call the run a systematic review only once every source it added is included or excluded.`,
      options: { namespace: "library", permission: "library" },
      input: Schema.Struct({
        sources: Schema.Array(Schema.String).annotate({
          description: "The sources, by short address (ab12) or object id, each added in this run.",
        }),
        call: Schema.Literals(["include", "exclude", "unsure"]),
        reason: Schema.optional(Schema.String).annotate({
          description: "Why, against the protocol's criteria. Required to exclude.",
        }),
      }),
      output: ScreenOutput,
      execute: (input, tool) =>
        run(tool, (call) => Screening.screen(store(), call, input)).pipe(
          Effect.map((result) => ({
            output: result,
            content: [
              `${input.call}: ${result.screened.map((item) => item.source).join(", ")}${result.changed === result.screened.length ? "" : ` (${result.screened.length - result.changed} already so)`}`,
              result.counts === undefined ? "" : Screening.line(result.counts),
              `receipt ${result.receipt}`,
            ]
              .filter((line) => line !== "")
              .join("\n"),
          })),
        ),
    })

    editor.add({
      name: "quote",
      description: !Switches.on("sentence-numbers")
        ? "Cut a quote by address: the addressed sentence and, with sentences, the ones after it in its paragraph; a sentence cut off at a paragraph's end can run on into the next. Returns the fragment id a claim cites. A quoted table row comes with its table's title and column headings, copied from the source, or a line saying they were not found."
        : "Cut a quote by address: the addressed sentence and, with sentences, the ones after it in its paragraph. Or give words copied from the source, and the program finds the sentence that holds them within the address, which may then be a paragraph, a section or a whole work. Check that the quote that comes back says what you meant to quote. A sentence cut off at a paragraph's end can run on into the next. Returns the fragment id a claim cites. A quoted table row comes with its table's title and column headings, copied from the source, or a line saying they were not found.",
      options: { namespace: "evidence", permission: "evidence" },
      input: Schema.Struct({
        address: Switches.on("sentence-numbers")
          ? Schema.String.annotate({ description: "ab12:2/p3/s1, or with words also ab12:2/p3, ab12:2 or ab12" })
          : Schema.String,
        ...when("sentence-numbers", {
          words: Schema.optional(Schema.String).annotate({
            description: "A few words in a row from the sentence to quote, copied exactly, its figure included.",
          }),
        }),
        sentences: Schema.optional(Count.annotate({ description: "How many sentences, 1 to 20." })),
      }),
      output: QuoteOutput,
      execute: (input, tool) =>
        // Labels are an aid to the quote: a file they cannot be read from never costs the quote itself.
        Effect.promise(() =>
          Promise.resolve()
            .then(() => Evidence.tableAt(store(), input))
            .catch(() => undefined),
        ).pipe(
          Effect.flatMap((table) => run(tool, (call) => Evidence.quote(store(), call, input, table))),
          Effect.map(({ table, beside, ...result }) => ({
            output: { ...result, ...(table === undefined ? {} : { table: AnswerRender.tableLines(table).join("\n") }) },
            content: [
              `fragment ${result.fragment} from ${result.title} at ${result.address}`,
              passage({ address: result.address, text: result.quote, page: result.page }),
              ...(table === undefined ? [] : tableLines(table)),
              ...(table === undefined || (table.title !== undefined && table.headings.length > 0) ? [] : [UNLABELLED]),
              ...(Switches.on("sentence-numbers") ? besideLines(beside) : []),
            ].join("\n"),
          })),
        ),
    })

    editor.add({
      name: "compute",
      description:
        "Compute a number from named inputs: + - * / ^, parentheses, min, max, abs, sqrt, round. Each input names the fragment this session cut that states it, exactly as written there (35 for 35%). The script and its result are recorded so replay can rerun it. Returns the computation id a claim cites.",
      options: { namespace: "evidence", permission: "evidence" },
      input: Schema.Struct({
        expression: Schema.String.annotate({ description: "Such as (before - after) / before * 100" }),
        inputs: Schema.Record(
          Schema.String,
          Schema.Struct({
            value: Schema.Number,
            fragment: Schema.String.annotate({ description: "The id of the fragment that states this number" }),
          }),
        ).annotate({
          description:
            "Each name in the expression with its number and fragment, such as { before: { value: 35, fragment: <id> } }",
        }),
      }),
      output: ComputeOutput,
      execute: (input, tool) =>
        run(tool, (call) => Evidence.compute(store(), call, input)).pipe(
          Effect.map((result) => ({ output: result, content: `computation ${result.computation}\n${result.result}` })),
        ),
    })

    editor.add({
      name: "claim",
      description:
        "Write a claim in your own words, citing fragments this session cut or computations it ran, each with its role. At least one must have the role supports: a claim that nothing cited supports is refused. Name the sub-question it answers.",
      options: { namespace: "evidence", permission: "evidence" },
      input: Schema.Struct({
        text: Schema.String,
        evidence: Schema.Array(
          Schema.Struct({
            fragment: Schema.optional(Schema.String),
            computation: Schema.optional(Schema.String),
            role: Schema.Literals(["supports", "challenges", "qualifies", "contextualizes"]),
          }),
        ),
        subquestion: Schema.optional(Schema.String).annotate({
          description: "The sub-question's id from the protocol, alone (for example SQ1), not its text.",
        }),
      }),
      output: ClaimOutput,
      execute: (input, tool) =>
        run(tool, (call) => ({
          ...Evidence.claim(store(), call, input),
          loose: Evidence.looseQuotes(store(), call.context.run, call.context.session),
        })).pipe(
          Effect.map(({ loose, ...result }) => ({
            output: result,
            content: [`claim ${result.claim}`, ...looseLines(loose)].join("\n"),
          })),
        ),
    })

    editor.add({
      name: "gap",
      description: !Switches.on("missing-claims")
        ? "Record that a sub-question could not be answered: what is missing, the receipt ids of the searches it rests on, and how to close it."
        : "Record that a sub-question, or a fact it asks for, could not be answered from the library: what is missing, how to close it, and the wordings a source might use for it. The program searches every stored source for those wordings, tables included. If a source comes close the gap is not recorded yet and you get its passages: quote one that states the fact, or call again with that source in dismissed and the reason. The program writes the sentence the answer shows.",
      options: { namespace: "evidence", permission: "evidence" },
      input: Schema.Struct({
        subquestion: Schema.String.annotate({
          description: "The sub-question's id from the protocol, alone (for example SQ1), not its text.",
        }),
        missing: Schema.String,
        searched: Schema.Array(Schema.String),
        close: Schema.String,
        ...when("missing-claims", {
          wordings: Schema.Array(Schema.String).annotate({
            description:
              'What is missing, in at least two different wordings a source might print, each a few words, such as ["union membership rate", "workers in unions"]. No years or places here.',
          }),
          when_where: Schema.optional(Schema.Array(Schema.String)).annotate({
            description: 'The period, place or group it is missing for, such as ["1983", "private sector"].',
          }),
          unit: Schema.optional(Schema.Array(Schema.String)).annotate({
            description: 'The unit a figure would have, such as ["percent"].',
          }),
          dismissed: Schema.optional(
            Schema.Array(Schema.Struct({ source: Schema.String, reason: Schema.Literals(Missing.REASONS) })),
          ).annotate({
            description:
              "Only after this tool gave you passages: each source whose passages do not state the fact, by its short id, and why.",
          }),
        }),
      }),
      output: gapOutput(),
      execute: (input, tool) =>
        Effect.flatMap(lastTry(tool.sessionID, tool.agent), (last) =>
          run(tool, (call) => Evidence.gap(store(), call, input, last)),
        ).pipe(
          Effect.map((result) =>
            "asked" in result && result.asked !== undefined
              ? {
                  output: {
                    receipt: result.receipt,
                    open: result.asked.map((source) => ({
                      source: source.short,
                      title: source.title,
                      passages: source.passages.map(({ address, excerpt }) => ({
                        address,
                        text: excerpt.sentences.map((sentence) => sentence.text).join(" "),
                      })),
                    })),
                  },
                  content: openLines(result).join("\n\n"),
                }
              : {
                  output: {
                    gap: result.gap,
                    receipt: result.receipt,
                    ...(result.check === undefined ? {} : { sentence: result.check.sentence }),
                  },
                  content: [`gap ${result.gap}`, ...(result.check === undefined ? [] : [result.check.sentence])].join(
                    "\n",
                  ),
                },
          ),
        ),
    })

    editor.add({
      name: "dispute",
      description: `Attach a detractor to the claim it disputes: a fragment this session cut, with the role challenges (it contradicts the claim) or qualifies (it narrows it), and a note saying what it disputes. The answer shows it beside the claim.${
        Switches.on("single-source")
          ? " Use challenges when the quote gives a different answer or cannot be true together with the claim, and qualifies when it only limits the claim's scope or strength: a challenged claim on thin evidence is not stated, a qualified one is, with the limit."
          : ""
      }`,
      options: { namespace: "evidence", permission: "evidence" },
      input: Schema.Struct({
        claim: Schema.String.annotate({ description: "The id of the claim it disputes, from research_claims." }),
        fragment: Schema.String,
        role: Schema.Literals(["challenges", "qualifies"]),
        note: Schema.String.annotate({ description: "What the quote disputes in the claim, in one sentence." }),
        part: Schema.String.annotate({
          description:
            "The words of the claim the quote disputes, copied exactly from the claim, hedges included. A detractor disputes the claim as it was made, not a stronger one.",
        }),
      }),
      output: Schema.Struct({ evidence: Schema.String, receipt: Schema.String }),
      execute: (input, tool) =>
        run(tool, (call) => Evidence.dispute(store(), call, input)).pipe(
          Effect.map((result) => ({ output: result, content: `detractor ${result.evidence} on claim ${input.claim}` })),
        ),
    })

    editor.add({
      name: "stands",
      description:
        "Record that your searches found no published detractor of a claim, naming the searches by their receipt ids. Use it only after honest searching.",
      options: { namespace: "evidence", permission: "evidence" },
      input: Schema.Struct({
        claim: Schema.String,
        searched: Schema.Array(Schema.String),
        reason: Schema.String.annotate({ description: "What you looked for and did not find, in one sentence." }),
      }),
      output: Schema.Struct({ judgments: Schema.Array(Schema.String), receipt: Schema.String }),
      execute: (input, tool) =>
        run(tool, (call) => Evidence.stands(store(), call, input)).pipe(
          Effect.map((result) => ({ output: result, content: `claim ${input.claim} stands` })),
        ),
    })

    editor.add({
      name: "thin",
      description: `Judge whether a sub-question's evidence is enough for an academic answer, once you have passed over its claims. You judge all of the run's claims on the sub-question and the evidence that counts for them, as they stand now; new evidence asks for a new judgment. ${
        minimal
          ? "Only the critic may call it, and no answer needs it. You also say which claims answer the sub-question, a judgment apart. An answer that rests on evidence judged thin is refused, unless a claim you say answers the sub-question states it, with that limit, or a gap names the search for more."
          : Switches.on("single-source")
            ? "You also say which claims answer the sub-question, a judgment apart: one that does, and that nothing contradicts, is stated in the answer even on thin evidence, with that limit. The answer is refused while it rests on any other claim of a sub-question judged thin, or one not judged."
            : "The answer is refused while a sub-question's evidence is judged thin or not judged."
      }`,
      options: { namespace: "evidence", permission: "evidence" },
      input: Schema.Struct({
        subquestion: Schema.optional(Schema.String).annotate({
          description: "The sub-question's id, from the protocol.",
        }),
        claim: Schema.optional(Schema.String).annotate({
          description: "Only for a claim that answers no sub-question: its id.",
        }),
        claims: Schema.Array(Schema.String).annotate({
          description:
            "The ids of every claim you judge, as research_claims gave them: all of the sub-question's claims. Refused if a reader has added one since.",
        }),
        ...when("single-source", {
          answers: Schema.Array(Schema.String).annotate({
            description:
              "Judge this first, and apart from how many sources there are: the ids of the claims whose own quote states what the claim says and answers the sub-question, for the same measure, group, place and period it asks about, as firmly as the claim puts it. Leave out a claim whose quote is about another year or group, or only touches the subject. An empty list if none does. That a claim rests on one source, or that a quote you attached with the role qualifies narrows it, is never a reason to leave it out.",
          }),
        }),
        verdict: Schema.Literals(["enough", "thin"]),
        reason: Schema.String.annotate({
          description:
            "Why, in one or two sentences: what the evidence is (full texts or abstracts, primary or secondary, how many studies, of what design) and why that is or is not enough for what the claims say.",
        }),
      }),
      output: Schema.Struct({
        judgment: Schema.String,
        verdict: Schema.Literals(["enough", "thin"]),
        rests: Schema.Number,
        receipt: Schema.String,
      }),
      execute: (input, tool) =>
        run(tool, (call) => Evidence.thin(store(), call, input)).pipe(
          Effect.map((result) => ({
            output: result,
            content: `${input.subquestion ?? `claim ${input.claim}`}: evidence judged ${result.verdict} (judgment ${result.judgment})${input.answers === undefined || input.subquestion === undefined ? "" : `; ${input.answers.length === 0 ? "no claim answers it" : `answered by ${input.answers.join(", ")}`}`}`,
          })),
        ),
    })

    editor.add({
      name: "check",
      description: "Recheck the whole record and replay this run's receipts.",
      options: { namespace: "evidence", permission: "evidence" },
      input: Schema.Struct({}),
      output: CheckOutput,
      execute: (_input, tool) =>
        Effect.flatMap(callOf(tool), (call) =>
          Effect.tryPromise({
            try: () => Evidence.check(store(), call.context.run === "none" ? undefined : call.context.run),
            catch: failure,
          }),
        ).pipe(
          Effect.map((result) => ({
            output: result,
            content: [
              result.record.ok ? "the record verifies" : `${result.record.problems.length} problems in the record`,
              `replay: ${result.replay.entries.length} steps, ${result.replay.mismatches} mismatches, ${result.replay.unverifiable} unverifiable`,
            ].join("\n"),
          })),
        ),
    })

    editor.add({
      name: "protocol",
      description:
        "Start a run: the question, scope, sub-questions, criteria, plan, effort and method skills, written before searching. Only the lead starts a run; a reader, critic or writer works in its lead's run.",
      // Its own permission, so the subagents, whose rules allow the rest of `research`, never see it.
      options: { namespace: "research", permission: PROTOCOL },
      input: Schema.Struct({
        question: Schema.String,
        scope: Schema.Struct({ in: Schema.Array(Schema.String), out: Schema.Array(Schema.String) }),
        subquestions: Schema.Array(Schema.Struct({ id: Schema.String, text: Schema.String })),
        criteria: Schema.Array(Schema.String),
        plan: Schema.String,
        effort: Schema.Literals(["fast", "standard", "deep"]),
        skills: Schema.optional(Schema.Array(Schema.String)).annotate({ description: SKILLS }),
      }),
      output: ProtocolOutput,
      execute: (input, tool) =>
        Effect.flatMap(subagentRun(tool.sessionID), (joined) =>
          joined === undefined
            ? Effect.void
            : Effect.fail(
                new Tool.Error({
                  message: `This session works in its lead's run ${joined} and cannot start another. Report back to the lead instead.`,
                }),
              ),
        ).pipe(
          Effect.andThen(
            Effect.map(tokensOf(tool.sessionID), (now) => atPrompt.get(tool.sessionID) ?? Option.getOrUndefined(now)),
          ),
          // A run started through the research API with an effort is held to it: its client asked for that effort,
          // and the same request must start the same kind of run.
          Effect.flatMap((before) =>
            Effect.map(heldEffort(tool.sessionID), (held) => ({
              before,
              held: held === input.effort ? undefined : held,
            })),
          ),
          // The choice of skills is checked and written out in full, defaults included, so the receipt says what the
          // run chose.
          Effect.flatMap(({ before, held }) =>
            Effect.map(
              run(tool, (call) =>
                Evidence.protocol(
                  store(),
                  call,
                  { ...input, skills: choose(input.skills), ...(held === undefined ? {} : { effort: held }) },
                  before,
                ),
              ),
              (result) => ({ result, held }),
            ),
          ),
          // A prompt's figure starts one run: a second protocol from the same prompt starts from its own moment.
          Effect.tap(() => Effect.sync(() => atPrompt.delete(tool.sessionID))),
          Effect.map(({ result, held }) => ({
            output: result,
            content: `protocol ${result.protocol} starts ${result.run}${held === undefined ? "" : `, at effort ${held}: the run was started with that effort`}\n\n${sourcesText(sourcesOf(store(), 1, SOURCES_AT_START))}`,
          })),
        ),
    })

    editor.add({
      name: "claims",
      description:
        "Read this run's claims from the record: each claim's words, tier and critic's pass, and each quote with its address, page and role. Narrow it to one sub-question or one claim.",
      options: { namespace: "research", permission: "research" },
      input: Schema.Struct({
        subquestion: Schema.optional(Schema.String),
        claim: Schema.optional(Schema.String),
      }),
      output: ClaimsOutput,
      execute: (input, tool) =>
        run(tool, (call) => {
          const graph = store().graph()
          const listed = Evidence.claims(store(), graph, call.context.run, input)
          // Each cited source's grade, from its card, so no agent weighs a source from memory.
          const rated = new Map<string, string>()
          const gradesOf = (claim: string) =>
            Integrity.sourcesOf(graph, ResearchRecord.refOf(graph.latest(claim)!.revision), graph.lastSeq).map(
              (source) => {
                const short = Workspace.find(graph, ResearchRecord.refOf(source))?.short ?? source.objectId
                const line =
                  rated.get(source.objectId) ??
                  rated
                    .set(source.objectId, Rating.line(Rating.read(store(), graph, source.objectId)))
                    .get(source.objectId)!
                return `- source ${short}: ${line}`
              },
            )
          // An agent that lost its context to a summary finds here the quotes it had cut and not yet used.
          const loose =
            input.claim === undefined && input.subquestion === undefined
              ? Evidence.looseQuotes(store(), call.context.run, call.context.session)
              : []
          return { loose, claims: listed, grades: new Map(listed.map((item) => [item.claim, gradesOf(item.claim)])) }
        }).pipe(
          Effect.map((result) => ({
            output: {
              claims: result.claims.map((item) => ({
                ...item,
                evidence: item.evidence.map(({ table, ...cite }) => ({
                  ...cite,
                  ...(table === undefined ? {} : { table: AnswerRender.tableLines(table).join("\n") }),
                })),
              })),
            },
            content: [
              result.claims.length === 0
                ? "no claims"
                : result.claims
                    .map((item) =>
                      [
                        `claim ${item.claim}${item.subquestion === undefined ? "" : ` (${item.subquestion})`}, ${item.tier}${item.flags.length === 0 ? "" : ` (${item.flags.join(", ")})`}, by ${item.by}, critic: ${item.critic}`,
                        item.text,
                        ...item.evidence.flatMap((cite) => [
                          cite.quote === undefined
                            ? `- ${cite.role}: computation ${cite.computation}`
                            : `- ${cite.role}${cite.note === "" ? "" : ` (${cite.note})`}: ${passage({ address: cite.address ?? cite.fragment ?? "", text: cite.quote, page: cite.page })}`,
                          ...(cite.table === undefined ? [] : tableLines(cite.table)),
                        ]),
                        ...(result.grades.get(item.claim) ?? []),
                      ].join("\n"),
                    )
                    .join("\n\n"),
              ...(result.loose.length === 0 ? [] : [looseLines(result.loose).join("\n")]),
            ].join("\n\n"),
          })),
        ),
    })

    editor.add({
      name: "status",
      description: minimal
        ? "What this run still owes: sub-questions with neither a claim nor a gap, and claims with no evidence. Also which databases its searches reached (for the method sentence), what was denied because nobody was present to approve it, the screening counts, cited sources that were retracted or never looked up, the integrity check's verdict on the last draft, and what the run has spent against its budget. Once the budget is spent, what is left is listed as unfinished, and the answer discloses it."
        : "What this run still owes, and which databases its searches reached (each provider's searches and works, for the method sentence): sub-questions with neither a claim nor a gap, claims the critic has not passed over, and claims with no evidence. In an unattended run, also what was denied because nobody was present to approve it. Also sub-questions whose evidence the critic has not judged enough or thin, the screening counts under the protocol (sources added, included, excluded, unsure and unscreened), and the integrity check's verdict on the last draft composed (invented numbers, misdescribed method, thin evidence), and what the run has spent against its budget: minutes, model calls and input tokens (fresh, cache read and cache write apart). Once the budget is spent, what is left is listed as unfinished, and the answer discloses it.",
      options: { namespace: "research", permission: "research" },
      input: Schema.Struct({}),
      output: StatusOutput,
      execute: (_input, tool) =>
        Effect.flatMap(runOf(tool.sessionID), usageFor).pipe(
          Effect.flatMap((usage) => Effect.map(unattendedSession(tool.sessionID), (quiet) => ({ usage, quiet }))),
          Effect.flatMap(({ usage, quiet }) =>
            run(tool, (call) => ({
              result: statusOf(call.context.run, usage, quiet),
              stale: Switches.on("missing-claims")
                ? staleLines(Missing.states(store(), store().graph(), call.context.run))
                : [],
              facts: factLines(Single.usable(store(), store().graph(), call.context.run)),
              single: Single.latest(store(), store().graph(), call.context.run),
            })),
          ),
          Effect.map(({ result, stale, facts, single }) => ({
            output: result,
            content:
              result.protocol === undefined
                ? ["no protocol yet: write one with research_protocol", result.rebinding === "off" ? REBINDING_OFF : ""]
                    .filter((line) => line !== "")
                    .join("\n")
                : [
                    `${result.question}: ${result.claims} claims, ${result.gaps} gaps`,
                    `asked ${result.account.asked.length}: ${result.account.answered.length} answered, ${result.account.disclosed.length} disclosed, ${result.account.missing.length} neither`,
                    Searches.line(result.searched),
                    result.screening === undefined ? "" : Screening.line(result.screening),
                    result.budget.harness === "minimal" ? "critic not required" : "",
                    ...result.open.map((item) => `- ${item.detail}. To close: ${item.close}.`),
                    result.open.length === 0 ? "nothing is open" : "",
                    ...stale,
                    ...facts,
                    ...(result.unfinished.length === 0
                      ? []
                      : [
                          "Left unfinished, because the budget is spent (the answer discloses these):",
                          ...result.unfinished.map((item) => `- ${item.detail}`),
                        ]),
                    ...integrityLines(
                      result.integrity === undefined ? undefined : Single.excuse(result.integrity, single),
                    ),
                    ...reviewLines(result.review),
                    ...standingLines(result.standing),
                    ...deniedLines(result.denied),
                    result.rebinding === "off" ? REBINDING_OFF : "",
                    budgetLine(result.budget),
                  ]
                    .filter((line) => line !== "")
                    .join("\n"),
          })),
        ),
    })

    editor.add({
      name: "view",
      description:
        "Read this run's composed answer as stored: each sentence numbered from 1, with the id of the claim it rests on. Read the claims themselves with research_claims.",
      options: { namespace: "research", permission: "research" },
      input: Schema.Struct({}),
      output: ViewOutput,
      execute: (_input, tool) =>
        run(tool, (call) => {
          const stored = Answer.latest(store().graph(), call.context.run)
          if (stored === undefined) throw new Error("this run has no answer yet")
          const sentences = Answer.sentencesOf(store(), stored)
          return {
            answer: stored.artifact.objectId,
            sentences: sentences.map((sentence, index) => ({
              number: index + 1,
              text: sentence.text,
              ...(sentence.claim === "none" ? {} : { claim: sentence.claim.objectId }),
              ...(sentence.gap === undefined ? {} : { gap: sentence.gap.objectId }),
            })),
            limits: sentences.map((sentence) => (sentence.limit === undefined ? "" : ` ${sentence.limit}`)),
          }
        }).pipe(
          Effect.map(({ limits, ...result }) => ({
            output: result,
            content: [
              `answer ${result.answer}:`,
              ...result.sentences.map(
                (item, index) =>
                  `${item.number}. ${item.text}${limits[index]} [${item.claim !== undefined ? `claim ${item.claim}` : item.gap !== undefined ? `gap ${item.gap}, in the program's words` : "no claim"}]`,
              ),
            ].join("\n"),
          })),
        ),
    })

    editor.add({
      name: "review",
      description:
        "Record your review of the run's composed answer: what held up, and each finding on one sentence (its number in research_view), what is wrong, the claim, evidence or quote id it rests on, and the change you recommend. Advisory: the answer stands whatever the review finds. Only the reviewer may call it.",
      options: { namespace: "research", permission: "research" },
      input: Schema.Struct({
        focus: Schema.Literals(Review.FOCUS).annotate({
          description: "What you read the answer for, as your brief names it.",
        }),
        held: Schema.String.annotate({ description: "What held up in the answer, in one or two sentences." }),
        findings: Schema.Array(
          Schema.Struct({
            sentence: Count.annotate({ description: "The sentence's number, from research_view." }),
            issue: Schema.String.annotate({ description: "What is wrong with the sentence, in one sentence." }),
            basis: Schema.String.annotate({
              description:
                "The id of the claim, evidence or quote (fragment) that shows it, from research_claims or research_view.",
            }),
            change: Schema.String.annotate({ description: "The change you recommend, in one sentence." }),
          }),
        ),
      }),
      output: ReviewOutput,
      execute: (input, tool) =>
        run(tool, (call) => {
          const stored = Answer.latest(store().graph(), call.context.run)
          if (stored === undefined) throw new Error("this run has no answer yet: a review reads a composed answer")
          return Review.record(store(), call, Answer.forReview(store(), stored), {
            focus: input.focus,
            held: input.held,
            findings: input.findings.map((finding) => ({ ...finding, sentence: Number(finding.sentence) })),
          })
        }).pipe(
          Effect.map((result) => ({
            output: result,
            content: `review ${result.review}: ${result.findings} findings recorded, on ${result.models.reviewer}${result.sameFamily === undefined ? "" : result.sameFamily ? " (the writer's model family)" : " (another family than the writer's)"}. Only the researcher can accept a finding.`,
          })),
        ),
    })

    editor.add({
      name: "answer",
      description: `Compose the answer: each sentence with the claim id it rests on. The program numbers the citations. ${Switches.on("unused-findings") ? "A claim of the run that no sentence uses goes in leave_out with the reason; a draft that does neither is refused once. " : ""}${Switches.on("missing-claims") ? "To say that something was not found, give a sentence the id of the gap in gap, and no claim: the program writes its words. A sentence that says the sources lack something and names no gap is refused. " : ""}${Switches.on("single-source") ? "A claim the critic found to answer its sub-question is stated even when the evidence is thin, and the program adds that limit after the sentence; a draft that withholds it is refused. " : ""}${minimal ? "Once it is accepted, the run is finished." : "In a run, only the writer may call it."}`,
      options: { namespace: "research", permission: "research" },
      input: Schema.Struct({
        sentences: Schema.Array(
          Schema.Struct({
            text: Schema.String,
            claim: Schema.optional(Schema.String),
            ...when("missing-claims", { gap: Schema.optional(Schema.String) }),
          }),
        ),
        ...when("unused-findings", {
          leave_out: Schema.optional(
            Schema.Array(Schema.Struct({ claim: Schema.String, reason: Schema.String })),
          ).annotate({ description: "Claims the answer does not use, each with why." }),
        }),
      }),
      output: AnswerOutput,
      execute: (input, tool) =>
        runOf(tool.sessionID).pipe(
          // In a run only the writer composes, so the answer is written by the one agent that never saw a reader's
          // prose. The lead, readers and critic hold the same `research` permission for claims and status.
          // A minimal run's lead may submit the answer itself.
          Effect.tap((owner) =>
            owner !== "none" &&
            tool.agent !== "writer" &&
            !(roleOf(tool.agent) === "research" && Evidence.harnessOf(store().graph(), owner) === "minimal")
              ? Effect.fail(
                  new Tool.Error({
                    message:
                      // A minimal lead has no writer to send, so a run begun under the other setting cannot end here.
                      minimal && roleOf(tool.agent) === "research"
                        ? `This run was started under the current harness, where only the writer composes the answer. To finish it, the server must run with ${Harness.VARIABLE}=current.`
                        : "Only the writer composes a run's answer. Send the writer with the claim ids to compose from.",
                  }),
                )
              : Effect.void,
          ),
          Effect.flatMap(usageFor),
          Effect.flatMap((usage) => run(tool, (call) => Evidence.answer(store(), call, input, usage))),
          Effect.map((result) => ({ output: result, content: result.markdown })),
        ),
    })
  })

  /**
   * For the research API: a run's status as `research_status` reports it, with its usage counted, or none where the
   * directory has no record (it is never created here).
   */
  return {
    status: (run: string, quiet: boolean) =>
      existing() === undefined
        ? Effect.succeed(undefined)
        : Effect.map(usageFor(run), (usage) => statusOf(run, usage, quiet, true)),
  }
})

// What each tool returns to the program that called it. A tool that returns `output` must declare its schema, or core
// refuses the result after the record has already been written. Fields not named here are dropped on the way out.
// Enumerations owned by the library and the store are typed as strings here, so a new value there never fails a call.

const Passage = Schema.Struct({ address: Schema.String, text: Schema.String })

const Sentence = Schema.Struct({ ...Passage.fields, start: Schema.Number, end: Schema.Number })

const Located = { source: Ref.Exact, short: Schema.String, title: Schema.String }

const Provider = Schema.Literals(Search.PROVIDERS)

const PinnedFindInput = Schema.Struct({
  query: Schema.String.annotate({ description: "Keywords in the field's own vocabulary." }),
  limit: Schema.optional(Count.annotate({ description: "How many works, from 1 to 50." })),
})

const FindInput = Schema.Struct({
  ...PinnedFindInput.fields,
  provider: Schema.optional(
    Schema.Union([Schema.Literal("auto"), Provider, Schema.Array(Provider)]).annotate({
      description:
        "auto (the default), one provider, or several to search each and keep each one's results: openalex, crossref, semanticscholar, europepmc, clinicaltrials.",
    }),
  ),
})

const FindOutput = Schema.Struct({
  works: Schema.Array(
    Schema.Struct({
      title: Schema.String,
      doi: Schema.optional(Schema.String),
      year: Schema.optional(Schema.Number),
      trial: Schema.optional(Schema.String),
      pmid: Schema.optional(Schema.String),
      provider: Provider,
    }),
  ),
  /** The first provider that answered: the only one, unless several were asked. */
  source: Provider,
  providers: Schema.Array(Provider),
  missed: Schema.optional(Schema.Array(Schema.Struct({ source: Provider, reason: Schema.String }))),
  receipt: Schema.String,
})

/** One work as a search lists it. */
const workLine = (work: Search.Work) =>
  `- ${work.title} (${work.year ?? "n.d."})${work.doi === undefined ? "" : ` doi:${work.doi}`}${work.trial === undefined ? "" : ` trial:${work.trial}`}`

/**
 * What a call asks to search: `auto`, one provider, or several, each named once. Code Mode passes input undecoded, so
 * a comma-separated string is read too. Undefined when a name is not a provider.
 */
export function askedOf(value: unknown): Search.Mode | readonly Search.Provider[] | undefined {
  if (value === undefined || value === null) return "auto"
  const names = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : undefined
  if (names === undefined) return undefined
  const cleaned = names.map((name) => (typeof name === "string" ? name.trim().toLowerCase() : ""))
  if (cleaned.length === 1 && cleaned[0] === "auto") return "auto"
  if (cleaned.length === 0 || !cleaned.every(Search.isProvider)) return undefined
  const unique = [...new Set(cleaned)]
  return unique.length === 1 ? unique[0] : unique
}

/**
 * The find tool's description in each search mode. Pinned to OpenAlex it is the text runs had before Crossref was
 * added, word for word, so a pinned run's prompt is the same as theirs.
 */
const FIND_DESCRIPTION: Record<Search.Mode, string> = {
  openalex:
    "Search OpenAlex for works matching a query. Returns titles, years and DOIs, and a receipt id a gap can cite.",
  crossref:
    "Search Crossref for works matching a query. Returns titles, years and DOIs, and a receipt id a gap can cite.",
  semanticscholar:
    "Search Semantic Scholar for works matching a query. Returns titles, years and DOIs, and a receipt id a gap can cite.",
  europepmc:
    "Search Europe PMC (the life sciences: PubMed, PMC and preprints) for works matching a query. Returns titles, years, DOIs and PubMed ids, and a receipt id a gap can cite.",
  clinicaltrials:
    "Search ClinicalTrials.gov for registered trials matching a query. Returns titles, start years and trial ids (add one with library_add's trial), and a receipt id a gap can cite.",
  auto: "Search scholarly indexes for works matching a query. By default OpenAlex, or Crossref or Semantic Scholar when OpenAlex cannot answer; the result names which. Name a provider, or several to search each at once and keep each one's results: openalex, crossref, semanticscholar, europepmc (the life sciences: PubMed, PMC, preprints) or clinicaltrials (ClinicalTrials.gov, for trials journals miss; add one with library_add's trial). Each provider searched is recorded, so the method can name every database. Returns titles, years and DOIs or trial ids, and a receipt id a gap can cite.",
}

const AddOutput = Schema.Struct({
  status: Schema.String,
  source: Ref.Exact,
  copy: Schema.optional(Ref.Exact),
  representation: Schema.optional(Ref.Exact),
  doi: Schema.optional(
    Schema.Struct({
      doi: Schema.String,
      verdict: Schema.String,
      needsReview: Schema.Boolean,
      fields: Schema.Array(Schema.String),
      artifact: Ref.Exact,
    }),
  ),
  standing: Schema.optional(
    Schema.Struct({
      doi: Schema.String,
      status: Schema.String,
      needsReview: Schema.Boolean,
      detail: Schema.String,
      artifacts: Schema.Array(Ref.Exact),
    }),
  ),
  receipt: Ref.Exact,
  seq: Schema.Number,
  notes: Schema.Array(Schema.String),
})

const StandingOutput = Schema.Struct({
  sources: Schema.Array(
    Schema.Struct({
      source: Schema.String,
      doi: Schema.optional(Schema.String),
      asked: Schema.Boolean,
      status: Schema.String,
      detail: Schema.String,
      notes: Schema.Array(Schema.String),
    }),
  ),
  receipt: Schema.String,
})

const CardOutput = Schema.Struct({
  sources: Schema.Array(
    Schema.Struct({
      source: Schema.String,
      title: Schema.String,
      grade: Schema.String,
      use: Schema.String,
      rating: Schema.String,
      card: Schema.Array(Schema.String),
      notes: Schema.Array(Schema.String),
    }),
  ),
  receipt: Schema.optional(Schema.String),
})

const SourcesOutput = Schema.Struct({
  total: Schema.Number,
  from: Schema.Number,
  sources: Schema.Array(Schema.Struct({ source: Schema.String, citation: Schema.String, readable: Schema.Boolean })),
})

const OutlineOutput = Schema.Struct({
  ...Located,
  representation: Schema.optional(Ref.Exact),
  sections: Schema.Array(
    Schema.Struct({
      section: Schema.Number,
      heading: Schema.String,
      path: Schema.Array(Schema.String),
      paragraphs: Schema.Number,
      sentences: Schema.Number,
    }),
  ),
  note: Schema.String,
})

const ReadOutput = Schema.Struct({
  source: Ref.Exact,
  short: Schema.String,
  representation: Ref.Exact,
  address: Schema.String,
  sentences: Schema.Array(Sentence),
  truncated: Schema.Boolean,
  note: Schema.String,
})

const GrepOutput = Schema.Struct({
  hits: Schema.Array(Schema.Struct({ ...Sentence.fields, ...Located })),
  truncated: Schema.Boolean,
  searched: Schema.Number,
  receipt: Schema.String,
})

const SearchOutput = Schema.Struct({
  hits: Schema.Array(Schema.Struct({ ...Passage.fields, ...Located, score: Schema.Number })),
  truncated: Schema.Boolean,
  searched: Schema.Number,
  receipt: Schema.String,
})

const CitesOutput = Schema.Struct({
  source: Ref.Exact,
  short: Schema.String,
  entries: Schema.Array(Passage),
  note: Schema.String,
})

const ScreenCounts = Schema.Struct({
  added: Schema.Number,
  included: Schema.Number,
  excluded: Schema.Number,
  unsure: Schema.Number,
  unscreened: Schema.Number,
})

const ScreenOutput = Schema.Struct({
  screened: Schema.Array(Schema.Struct({ source: Schema.String, judgment: Schema.String })),
  changed: Schema.Number,
  counts: Schema.optional(ScreenCounts),
  receipt: Schema.String,
})

/** A quoted row's labels as an agent reads them, under the quote. */
const tableLines = (table: Table.Labels) => [
  "Its table, as the source prints it:",
  ...AnswerRender.tableLines(table).map((line) => `  ${line}`),
]

const UNLABELLED =
  "What the row's figures are, or for when, is not known from the source here. Quote a sentence that says it, or say in the claim only what the row itself shows."

const QuoteOutput = Schema.Struct({
  fragment: Schema.String,
  address: Schema.String,
  quote: Schema.String,
  before: Schema.String,
  after: Schema.String,
  title: Schema.String,
  table: Schema.optional(Schema.String),
  receipt: Schema.String,
})

const ComputeOutput = Schema.Struct({
  computation: Schema.String,
  result: Schema.String,
  value: Schema.Number,
  receipt: Schema.String,
})

const ClaimOutput = Schema.Struct({
  claim: Schema.String,
  evidence: Schema.Array(Schema.String),
  receipt: Schema.String,
})

const GapOutput = Schema.Struct({ gap: Schema.String, receipt: Schema.String })

const CheckedGapOutput = Schema.Struct({
  /** Absent while the gap is not recorded. */
  gap: Schema.optional(Schema.String),
  /** What the answer says of it, in the program's words. */
  sentence: Schema.optional(Schema.String),
  receipt: Schema.String,
  /** The sources that come close, to be quoted or dismissed before the gap is recorded. */
  open: Schema.optional(
    Schema.Array(Schema.Struct({ source: Schema.String, title: Schema.String, passages: Schema.Array(Passage) })),
  ),
})

const gapOutput = () =>
  Switches.on("missing-claims") ? CheckedGapOutput : (GapOutput as unknown as typeof CheckedGapOutput)

const CheckOutput = Schema.Struct({
  record: Schema.Struct({
    ok: Schema.Boolean,
    headSeq: Schema.Number,
    headDigest: Schema.String,
    problems: Schema.Array(
      Schema.Struct({
        reason: Schema.String,
        seq: Schema.optional(Schema.Number),
        revisionId: Schema.optional(Schema.String),
        digest: Schema.optional(Schema.String),
        message: Schema.optional(Schema.String),
      }),
    ),
  }),
  replay: Schema.Struct({
    ok: Schema.Boolean,
    entries: Schema.Array(
      Schema.Struct({
        seq: Schema.Number,
        receipt: Ref.Exact,
        step: Schema.String,
        status: Schema.String,
        detail: Schema.String,
      }),
    ),
    mismatches: Schema.Number,
    unverifiable: Schema.Number,
  }),
})

const ProtocolOutput = Schema.Struct({ protocol: Schema.String, run: Schema.String, receipt: Schema.String })

const Spent = Schema.Struct({
  used: Schema.Number,
  limit: Schema.optional(Schema.Number),
  /** Where the wrap-up starts: the limit less the protocol's reserve. Absent on budgets recorded before it existed. */
  wrapUp: Schema.optional(Schema.Number),
  /** Where readers stop, so the critic can judge what is still owed a judgment. Absent before the critic's share. */
  readersStop: Schema.optional(Schema.Number),
})

const ClaimsOutput = Schema.Struct({
  claims: Schema.Array(
    Schema.Struct({
      claim: Schema.String,
      text: Schema.String,
      subquestion: Schema.optional(Schema.String),
      by: Schema.String,
      tier: Schema.String,
      flags: Schema.Array(Schema.String),
      critic: Schema.String,
      evidence: Schema.Array(
        Schema.Struct({
          evidence: Schema.String,
          role: Schema.String,
          by: Schema.String,
          note: Schema.String,
          fragment: Schema.optional(Schema.String),
          quote: Schema.optional(Schema.String),
          address: Schema.optional(Schema.String),
          title: Schema.optional(Schema.String),
          page: Schema.optional(Schema.Number),
          table: Schema.optional(Schema.String),
          computation: Schema.optional(Schema.String),
        }),
      ),
    }),
  ),
})

const OpenItem = Schema.Struct({
  subquestion: Schema.optional(Schema.String),
  claim: Schema.optional(Schema.String),
  detail: Schema.String,
  close: Schema.String,
})

const StatusOutput = Schema.Struct({
  protocol: Schema.optional(Schema.String),
  /** Each search provider the run's receipts show answering, with its searches and works. */
  searched: Schema.Array(
    Schema.Struct({ provider: Provider, name: Schema.String, calls: Schema.Number, works: Schema.Number }),
  ),
  account: Schema.Struct({
    asked: Schema.Array(Schema.String),
    answered: Schema.Array(Schema.String),
    disclosed: Schema.Array(Schema.String),
    missing: Schema.Array(Schema.String),
  }),
  question: Schema.optional(Schema.String),
  claims: Schema.Number,
  gaps: Schema.Number,
  /** The run's screening counts under its protocol, as a PRISMA 2020 flow diagram reports them. */
  screening: Schema.optional(ScreenCounts),
  open: Schema.Array(OpenItem),
  unfinished: Schema.Array(OpenItem),
  budget: Schema.Struct({
    minutes: Spent,
    modelCalls: Schema.Struct({ ...Spent.fields, missing: Schema.Number }),
    inputTokens: Schema.optional(
      Schema.Struct({
        ...Spent.fields,
        fresh: Schema.Number,
        cacheRead: Schema.Number,
        cacheWrite: Schema.Number,
        output: Schema.Number,
        sessions: Schema.Number,
        unread: Schema.Number,
      }),
    ),
    critic: Schema.optional(
      Schema.Struct({
        owed: Schema.Array(Schema.String),
        calls: Schema.optional(Schema.Number),
        tokens: Schema.optional(Schema.Number),
      }),
    ),
    /** Set in a minimal run, which requires no critic and keeps no share for one. */
    harness: Schema.optional(Schema.Literal("minimal")),
    readersOver: Schema.optional(Schema.Boolean),
    readersStopped: Schema.optional(Schema.Boolean),
    over: Schema.Boolean,
    exhausted: Schema.optional(Schema.Boolean),
  }),
  integrity: Schema.optional(
    Schema.Struct({
      verdict: Schema.String,
      checks: Schema.Array(
        Schema.Struct({
          check: Schema.String,
          status: Schema.String,
          findings: Schema.Array(
            Schema.Struct({
              key: Schema.String,
              sentence: Schema.optional(Schema.Number),
              detail: Schema.String,
              close: Schema.String,
              rests: Schema.Array(Ref.Exact),
              accepted: Schema.optional(Schema.Struct({ decision: Ref.Exact, reason: Schema.String })),
            }),
          ),
        }),
      ),
      disclosed: Schema.Array(Schema.Struct({ key: Schema.String, detail: Schema.String })),
      judged: Schema.Array(Schema.Struct({ key: Schema.String, detail: Schema.String, judgment: Ref.Exact })),
    }),
  ),
  review: Schema.optional(
    Schema.Array(
      Schema.Struct({ review: Schema.String, number: Schema.Number, sentence: Schema.Number, issue: Schema.String }),
    ),
  ),
  standing: Schema.Struct({
    flagged: Schema.Array(
      Schema.Struct({
        source: Schema.String,
        doi: Schema.optional(Schema.String),
        status: Schema.String,
        detail: Schema.String,
        claims: Schema.Array(Schema.String),
      }),
    ),
    unchecked: Schema.Array(Schema.String),
    /** Cited sources whose DOI was not confirmed against their copy: claims quoting them carry `doi-unverified`. */
    unconfirmed: Schema.Array(
      Schema.Struct({ source: Schema.String, doi: Schema.String, claims: Schema.Array(Schema.String) }),
    ),
  }),
  /** What this unattended run asked for and was denied, because nobody was present to approve it. */
  denied: Schema.Array(
    Schema.Struct({
      action: Schema.String,
      resources: Schema.Array(Schema.String),
      agent: Schema.String,
      receipt: Schema.String,
    }),
  ),
  /**
   * `off` in an unattended run whose library fetches go through a proxy for some hosts: the proxy resolves their names,
   * so the library cannot pin them to the address it checked, and DNS rebinding protection is the proxy's to give.
   */
  rebinding: Schema.optional(Schema.Literal("off")),
})

const REBINDING_OFF =
  "A proxy is set (HTTPS_PROXY, HTTP_PROXY or ALL_PROXY), so library fetches to hosts NO_PROXY does not name go through it and are not pinned to the address checked for them: DNS rebinding protection is off for those hosts, and the proxy's own rules decide."

/** The run's denials, as `research_status` prints them. */
function deniedLines(
  denied: readonly {
    readonly action: string
    readonly resources: readonly string[]
    readonly agent: string
    readonly receipt: string
  }[],
) {
  return denied.length === 0
    ? []
    : [
        "denied, because nobody is present to approve them (the answer discloses these; record a gap for any sub-question one leaves unanswered):",
        ...denied.map(
          (item) =>
            `- ${item.agent}: ${item.action}${item.resources.length === 0 ? "" : ` ${item.resources.join(", ")}`} (receipt ${item.receipt})`,
        ),
      ]
}

/** The notices on sources the run's claims cite, as `research_status` prints them. */
function standingLines(standing: ReturnType<typeof Integrity.standing>) {
  return [
    ...(standing.flagged.length === 0
      ? []
      : [
          "sources with a notice (an answer citing a retracted one is held until it is fixed or the researcher accepts it):",
          ...standing.flagged.map(
            (item) =>
              `- source ${item.source}: ${item.detail}; cited by ${item.claims.map((claim) => `claim ${claim}`).join(", ")}`,
          ),
        ]),
    ...(standing.unchecked.length === 0
      ? []
      : [
          `${standing.unchecked.length} cited ${standing.unchecked.length === 1 ? "source was" : "sources were"} never looked up for retractions (library_standing looks them up): ${standing.unchecked.join(", ")}`,
        ]),
    ...(standing.unconfirmed.length === 0
      ? []
      : [
          "sources whose DOI the library could not confirm against their copy, so the DOI may name another work (claims quoting them carry doi-unverified; library_add with the right DOI confirms one):",
          ...standing.unconfirmed.map(
            (item) =>
              `- source ${item.source}: DOI ${item.doi}; cited by ${item.claims.map((claim) => `claim ${claim}`).join(", ")}`,
          ),
        ]),
  ]
}

/** The last draft's integrity verdict as `research_status` prints it. */
/** The answer's open review findings: advisory, so they are listed, never owed. */
function reviewLines(
  review:
    | readonly { readonly review: string; readonly number: number; readonly sentence: number; readonly issue: string }[]
    | undefined,
) {
  if (review === undefined || review.length === 0) return []
  return [
    "review findings no researcher has accepted (advisory; the answer stands, and only the researcher can accept one):",
    ...review.map(
      (item) => `- review ${item.review}, finding ${item.number}, sentence ${item.sentence}: ${item.issue}`,
    ),
  ]
}

function integrityLines(integrity: ReturnType<typeof Integrity.latest>) {
  if (integrity === undefined) return []
  return [
    `integrity check on the last draft (verdict ${integrity.verdict}):`,
    ...integrity.checks.flatMap((result) => [
      `- ${result.check}: ${result.status}`,
      ...result.findings.map(
        (finding) =>
          `  - ${finding.sentence === undefined ? "" : `sentence ${finding.sentence}: `}${finding.detail}${finding.accepted === undefined ? `. To fix: ${finding.close}.` : `. Accepted by the researcher: ${finding.accepted.reason}`}`,
      ),
    ]),
    ...integrity.disclosed.map((item) => `- disclosed: ${item.detail}`),
    ...integrity.judged.map((item) => `- judged: ${item.detail}`),
  ]
}

/** What a critic hears after each tool: the model calls it has left, and that the last ones are for judging. */
const leftLine = (left: number) =>
  left === 0
    ? "Your share of this run's budget is spent: this was your last model call."
    : left < CRITIC_VERDICTS
      ? `You have ${left} model call left. It accepts only evidence_thin: judge every sub-question you were given that has no judgment yet, one evidence_thin call each, all in one reply. If every one is judged, finish with your report.`
      : left === CRITIC_VERDICTS
        ? `You have ${left} model calls left, and they accept only evidence_thin. Judge now every sub-question you were given that has no judgment yet, one evidence_thin call each, all in one reply. If every one is judged, finish with your report.`
        : `You have ${left} model calls left. The last ${CRITIC_VERDICTS} accept only evidence_thin.`

/** What a minimal run's lead hears once searching is over. */
const SUBMIT =
  "Submit the answer with research_answer now, from what the run holds. What is left is disclosed as unfinished."

/** What a minimal run's agents hear after each tool: the run's clock. */
const clockLine = (spent: Evidence.Budget, lead: boolean) => {
  const clock = `Clock: ${of(spent.minutes)} minutes used.`
  if (spent.over) return `${clock} Searching and reading are over. ${lead ? SUBMIT : "Report back now."}`
  return `${clock}${spent.minutes.wrapUp === undefined ? "" : ` Searching and reading end at minute ${spent.minutes.wrapUp}.`}`
}

/** What a reader hears once it may no longer search or read. */
const READ_OUT =
  "Your time for searching and reading is over. Now write a quoted claim, or a gap, for every sub-question you were given that has neither, as many as you can in one reply. Then finish with your report."

/** What a reader hears after each tool: how long it may still search and read. */
const timeLine = (time: { readonly reads: number }, now: number) => {
  const left = time.reads - now
  if (left <= 0) return READ_OUT
  const minutes = Math.floor(left / 60_000)
  return `You may search and read for ${minutes < 1 ? "less than a minute" : `about ${minutes} more minute${minutes === 1 ? "" : "s"}`}. Every sub-question you were given needs a quoted claim or a gap by then.`
}

/** The library's sources from the `from`th on, in the order they were added, without writing to the record. */
function sourcesOf(reader: Store.Reader, from: number, limit: number) {
  const graph = reader.graph()
  const entries = Workspace.entries(graph)
  const start = Math.max(1, Math.floor(from))
  return {
    total: entries.length,
    from: start,
    sources: entries.slice(start - 1, start - 1 + limit).map((entry) => ({
      source: entry.short,
      citation: `${Evidence.citationOf(graph, ResearchRecord.refOf(entry.source))}${beginning(reader, graph, entry)}`
        .replace(/\s+/g, " ")
        .trim(),
      readable: entry.representations.length > 0,
    })),
  }
}

/** How the text of a source with no title begins, so it can be told from the others. */
function beginning(reader: Store.Reader, graph: Graph.Graph, entry: Workspace.Entry) {
  if (entry.title !== entry.source.objectId) return ""
  const text = Workspace.locate(reader, graph, entry)
    ?.tree.nodes.find((node) => node.text.trim() !== "")
    ?.text.trim()
  return text === undefined ? "" : ` Begins "${text.length > 100 ? `${text.slice(0, 100)}…` : text}"`
}

function sourcesText(listed: ReturnType<typeof sourcesOf>) {
  if (listed.total === 0) return "The library holds no sources yet."
  const next = listed.from + listed.sources.length
  return [
    `The library holds ${listed.total} source${listed.total === 1 ? "" : "s"}:`,
    ...listed.sources.map((item) => `- ${item.source}: ${item.citation}${item.readable ? "" : " (no text to read)"}`),
    ...(next <= listed.total ? [`${listed.total - next + 1} more: call library_sources with from ${next}.`] : []),
  ].join("\n")
}

const of = (spent: { readonly used: number; readonly limit?: number }) =>
  spent.limit === undefined ? `${spent.used}` : `${spent.used} of ${spent.limit}`

/** Where the wrap-up starts for each limit that keeps a reserve, such as "54 model calls". */
const wrapUps = (budget: Evidence.Budget) =>
  (
    [
      [budget.minutes, "minutes"],
      [budget.modelCalls, "model calls"],
      [budget.inputTokens, "input tokens"],
    ] as const
  ).flatMap(([spent, unit]) =>
    spent?.wrapUp === undefined || spent.wrapUp === spent.limit ? [] : [`${spent.wrapUp} ${unit}`],
  )

function budgetLine(budget: Evidence.Budget) {
  const tokens = budget.inputTokens
  const line = [
    `budget: ${of(budget.minutes)} minutes, ${of(budget.modelCalls)} model calls${budget.modelCalls.missing === 0 ? "" : ` (${budget.modelCalls.missing} more were made but not kept on the record)`}`,
    tokens === undefined
      ? "input tokens not counted (session usage could not be read)"
      : `${of(tokens)} input tokens (fresh ${tokens.fresh}, cache read ${tokens.cacheRead}, cache write ${tokens.cacheWrite}; output ${tokens.output}${tokens.unread === 0 ? "" : `; ${tokens.unread} sessions could not be read`})`,
  ].join(", ")
  const reserve = wrapUps(budget)
  const owed = budget.critic?.owed.length ?? 0
  const stops = [
    ...(budget.modelCalls.readersStop === undefined ? [] : [`${budget.modelCalls.readersStop} model calls`]),
    ...(tokens?.readersStop === undefined ? [] : [`${tokens.readersStop} input tokens`]),
  ]
  const critics =
    owed === 0 || stops.length === 0
      ? ""
      : ` Readers stop at ${stops.join(", ")}, so the critic can still judge the ${owed === 1 ? "sub-question" : `${owed} sub-questions`} not judged yet. Once every sub-question has had its first look, send a critic for those that have claims.`
  if (!budget.over && budget.readersOver === true)
    return `${line}. Readers have stopped: the program keeps the rest before the wrap-up${reserve.length === 0 ? "" : ` (${reserve.join(", ")})`} for the critic. Send the critic now for each sub-question that has claims, and record a gap for one that has none.`
  if (!budget.over && reserve.length > 0) return `${line}. The wrap-up starts at ${reserve.join(", ")}.${critics}`
  if (budget.exhausted === true)
    return `${line}. The budget is spent: no model call of this run may be made, and every session in it is stopped.`
  if (budget.over && budget.harness === "minimal")
    return `${line}. The run has reached its wrap-up point: searching, reading and helpers are refused. ${SUBMIT} At the limit of model calls or input tokens every session of the run is stopped.`
  return budget.over
    ? `${line}. The run has reached its wrap-up point: searching, reading, readers and critics are refused, and running readers and critics are stopped. Send the writer now to compose the answer from what the run holds; what is left is disclosed as unfinished. At the limit itself every session of the run is stopped, the writer's too.`
    : line
}

const ViewOutput = Schema.Struct({
  answer: Schema.String,
  sentences: Schema.Array(
    Schema.Struct({ number: Schema.Number, text: Schema.String, claim: Schema.optional(Schema.String) }),
  ),
})

const ReviewOutput = Schema.Struct({
  review: Schema.String,
  findings: Schema.Number,
  models: Schema.Struct({ reviewer: Schema.String, writer: Schema.String }),
  sameFamily: Schema.optional(Schema.Boolean),
  receipt: Schema.String,
})

const AnswerOutput = Schema.Struct({ answer: Schema.String, receipt: Schema.String, markdown: Schema.String })

/**
 * The run a session works in: the newest protocol it wrote, or else its parent's run. A reader or writer runs in a
 * child session, so it joins the run of the session that sent it, never another run in the same project.
 */
/** The version a script receipt gives a call: this program's for its own tools, else the host's. */
const OWN = ["library.", "evidence.", "research."]
const versionOf = (tool: string) => (OWN.some((prefix) => tool.startsWith(prefix)) ? PROGRAM : "opencode")

export function resolveRun<E>(
  store: () => Store.Reader,
  sessionID: Session.ID,
  parentOf: (sessionID: Session.ID) => Effect.Effect<Session.ID | undefined, E>,
): Effect.Effect<string, E> {
  return Effect.gen(function* () {
    const own = store()
      .graph()
      .inSession(sessionID)
      .findLast((entry) => entry.revision.kind === "protocol")
    if (own !== undefined && own.revision.context !== "none") return own.revision.context.run
    const parent = yield* parentOf(sessionID)
    return parent === undefined ? "none" : yield* resolveRun(store, parent, parentOf)
  })
}

/**
 * Runs a library call; in an unattended session its fetches connect only to the addresses they checked, never to this
 * machine or a private network, so DNS rebinding cannot reach one either (`Pinned`).
 */
const pinned = <T>(quiet: boolean, work: () => Promise<T>) =>
  quiet
    ? Pinned.run(
        { refuse: (address) => local(isIP(address) === 6 ? `http://[${address}]/` : `http://${address}/`) },
        work,
      )
    : work()

/**
 * A URL's site: its host name's last two labels, lower case, without a trailing dot. Two hosts of one site share it,
 * such as export.arxiv.org and arxiv.org. Text that is no URL is its own site, which then matches no request.
 */
const siteOf = (value: string) => {
  try {
    return new URL(value.trim()).hostname.toLowerCase().replace(/\.$/, "").split(".").slice(-2).join(".")
  } catch {
    return value
  }
}

export function stored(tool: string, input: unknown, output: unknown, outputVersion = 1): Receipt.Tool {
  return {
    tool,
    version: "1",
    replay: "stored",
    input,
    output,
    schema: { input: `${tool}-input@1`, output: `${tool}-output@${outputVersion}` },
  }
}

/** A search's size: 20 when none is given; a number or numeric string, rounded and capped at 50; else undefined. */
export function findLimit(value: unknown) {
  if (value === undefined || value === null) return 20
  const number =
    typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : NaN
  if (!Number.isFinite(number) || number < 1) return undefined
  return Math.min(Math.round(number), 50)
}

/** True when `file`, symbolic links followed where it exists, is `root` or inside it. */
function inside(root: string, file: string) {
  const real = (at: string) => {
    try {
      return fs.realpathSync(at)
    } catch {
      return path.resolve(at)
    }
  }
  const relative = path.relative(real(root), real(file))
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative))
}
