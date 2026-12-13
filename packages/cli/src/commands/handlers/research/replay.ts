import { Integrity } from "@opencode/research/integrity"
import { Ratings } from "@opencode/research/ratings"
import { Compute, Script, Searched } from "@opencode/research-library"
import { Replay } from "@opencode/research-store"
import { Effect, Option } from "effect"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { open, print, scopedReported } from "./shared"

export default Runtime.handler(
  Commands.commands.research.commands.replay,
  Effect.fn("cli.research.replay")(function* (input) {
    const reader = yield* open(input.directory)
    const run = Option.getOrUndefined(input.run)
    // A Code Mode script runs again in its interpreter, every tool call answered from its log: no live call is made.
    // A replay that throws is reported as one line with exit code 1 (scopedReported), not as a crash.
    const report = yield* Effect.tryPromise({
      try: () =>
        Replay.runAsync(reader, {
          script: Replay.engines(Compute.replay, Script.replay),
          // A search reads its stored answers again, with no network: the works it recorded must be theirs.
          recheck: Searched.recheck,
          // An integrity verdict runs its check again over the record at the fence it recorded.
          // So do the authority ratings an answer was composed under, by the rubric they name.
          rerun: (tool, version, bytes) =>
            Integrity.rerun(reader)(tool, version, bytes) ?? Ratings.rerun(reader)(tool, version, bytes),
          ...(run === undefined ? {} : { run }),
        }),
      catch: (error) => (error instanceof Error ? error : new Error(String(error))),
    })
    yield* print([
      ...report.entries.map(
        (entry) => `${String(entry.seq).padStart(5)}  ${entry.status.padEnd(12)} ${entry.step}: ${entry.detail}`,
      ),
      report.entries.length === 0
        ? "nothing to replay"
        : `${report.entries.length} steps, ${report.mismatches} mismatches, ${report.unverifiable} unverifiable`,
    ])
    if (!report.ok) process.exitCode = 2
  }, scopedReported),
)
