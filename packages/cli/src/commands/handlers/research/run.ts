import { OpenCode } from "@opencode/client"
import { Service } from "@opencode/client/effect/service"
import { Duration, Effect, Option, Schedule } from "effect"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { ServerConnection } from "../../../services/server-connection"
import { waitForPlugins } from "../../../services/plugin-startup"
import { Arm } from "@opencode/research/arm"
import { Evidence } from "@opencode/research/evidence"
import { Screening } from "@opencode/research/screening"
import { Pinned } from "@opencode/research-library"
import { UNATTENDED } from "@opencode/schema/session-metadata"
import { open, runsSince, short } from "./shared"
import { Preflight } from "./preflight"

const AGENT_WAIT = Duration.seconds(30)

const PROMPT = [
  "Assess what the sources support; a sub-question they support only in part, or not at all, is a finding too.",
  "Scope it first and write the protocol with research_protocol, then send one reader per sub-question.",
  "Quote before you claim, record every gap, and once answered plus disclosed equals asked, send the writer with the claim ids to compose the answer.",
]

export default Runtime.handler(
  Commands.commands.research.commands.run,
  Effect.fn("cli.research.run")(function* (input) {
    const { reportRunError, runNonInteractive } = yield* Effect.promise(() => import("../../../run/run"))
    const report = (message: string) => Effect.sync(() => reportRunError({ format: "default" }, message))
    const server = yield* ServerConnection.resolve({ autostart: false }).pipe(
      Effect.tapError((error) => Effect.logError("research could not resolve its server", { cause: error })),
      Effect.catch((error) => report(error.message)),
    )
    if (!server) return
    // The research agent exists only where the server runs the research plugin, which the research flag turns on.
    const client = OpenCode.make({ baseUrl: server.endpoint.url, headers: Service.headers(server.endpoint) })
    yield* waitForPlugins(client, process.cwd())
    // A server that has just started lists its agents before the research plugin has added its own: wait for them.
    // Each request is bounded, and the last failure is kept, so a server that cannot answer is not reported as one
    // with the research flag off.
    let failed: string | undefined
    const listed = yield* Effect.tryPromise((signal) =>
      client.agent.list({ location: { directory: process.cwd() } }, { signal }),
    ).pipe(
      Effect.timeout(Duration.seconds(5)),
      Effect.tapError((error) => Effect.sync(() => void (failed = error.message))),
      Effect.option,
      Effect.repeat({
        until: (result) => Option.isSome(result) && result.value.data.some((agent) => agent.id === "research"),
        schedule: Schedule.spaced("100 millis").pipe(Schedule.upTo({ duration: AGENT_WAIT })),
      }),
    )
    if (Option.isNone(listed))
      return yield* report(
        `the server did not list its agents within ${Duration.format(AGENT_WAIT)}: ${failed ?? "no answer"}`,
      )
    const agents = listed.value
    if (!agents.data.some((agent) => agent.id === "research"))
      return yield* report(
        `the server has no research agent after ${Duration.format(AGENT_WAIT)}; turn the research flag on with OPENCODE_FLAGS=research or experimental.research`,
      )
    // A user's config adds its permission rules after the research plugin's, so it can take away what a run needs. Say
    // so and stop, rather than override the user's config or run a team that cannot work.
    const blocked = Preflight.blocked(agents.data)
    if (blocked.length > 0) return yield* report(Preflight.message(blocked))
    // Behind a proxy the library cannot pin a fetch to the address it checked, since the proxy resolves the name: say so
    // before the run starts. research_status says it too, from the server's own settings.
    if (Pinned.rebindingOff())
      yield* Effect.sync(() =>
        process.stderr.write(
          "A proxy is set, so library fetches to hosts NO_PROXY does not name go through it: DNS rebinding protection is off for those hosts, and the proxy's own rules decide.\n",
        ),
      )
    // SIGINT and SIGTERM interrupt this fiber; the abort signal cancels the run first. A failed run is reported.
    const since = new Date()
    yield* Effect.tryPromise({
      try: (signal) =>
        runNonInteractive(
          {
            server,
            // The lean arm sends the question alone: how to work is the lead's to decide.
            message: [
              [
                "Research this question:",
                "",
                input.question.join(" "),
                "",
                ...(Arm.current() === "lean" ? Arm.LEAN_RUN : PROMPT),
              ].join("\n"),
            ],
            continue: false,
            session: undefined,
            fork: false,
            worktree: undefined,
            model: undefined,
            agent: "research",
            format: "default",
            file: [],
            title: undefined,
            archived: false,
            thinking: false,
            auto: false,
            // Nobody answers a prompt in this run: the server denies anything that would ask, records the denial, and
            // the answer discloses it. Its subagents inherit the marker.
            metadata: { [UNATTENDED]: true },
          },
          signal,
        ),
      catch: (error) => (error instanceof Error ? error.message : String(error)),
    }).pipe(Effect.catch(report))
    if (process.exitCode !== undefined && process.exitCode !== 0) return
    // The session ended: the record must show a run it started that ended in an answer, which the research plugin
    // composes only once answered plus disclosed equals asked. A run with gaps, or one the sources do not support, has
    // such an answer and exits 0.
    // Every run started in this project since the command began counts, so another run started meanwhile in the same
    // directory is checked too.
    const found = yield* Effect.scoped(
      Effect.map(open(Option.none()), (reader) => {
        const runs = runsSince(reader.graph(), since)
        // A lead's denials before its protocol belong to each run it starts: count each receipt once.
        const receipts = new Set(
          runs.flatMap((item) => Evidence.denials(reader, item.run).map((denial) => denial.receipt)),
        )
        // Each run's screening counts under its protocol, the numbers a PRISMA-style flow reports.
        const screening = runs.flatMap((item) => {
          const counts = Screening.counts(reader.graph(), item.run)
          return counts === undefined || counts.added === 0 ? [] : [`run ${short(item.run)} ${Screening.line(counts)}`]
        })
        return { runs, denied: receipts.size, screening }
      }),
    ).pipe(Effect.catch((error) => Effect.as(report(error.message), undefined)))
    if (found === undefined) return
    const runs = found.runs
    if (runs.length === 0) return yield* report("the run wrote no protocol, so it never started")
    if (found.screening.length > 0)
      yield* Effect.sync(() => process.stderr.write(found.screening.map((line) => `${line}\n`).join("")))
    // Nothing waited on a prompt: each request that would have asked was denied and kept, and the answer discloses it.
    if (found.denied > 0)
      yield* Effect.sync(() =>
        process.stderr.write(
          `${found.denied} request${found.denied === 1 ? " was" : "s were"} denied because nobody was present to approve ${found.denied === 1 ? "it" : "them"}; research_status and the answer list ${found.denied === 1 ? "it" : "them"}.\n`,
        ),
      )
    const unanswered = runs.filter((item) => !item.answered)
    if (unanswered.length === 0) return
    yield* Effect.sync(() => {
      process.stderr.write(
        `${unanswered.map((item) => `run ${short(item.run)}`).join(", ")} ended without an answer: answered plus disclosed must equal asked. See research_status, or \`opencode research show\` for the protocol.\n`,
      )
      process.exitCode = 2
    })
  }),
)
