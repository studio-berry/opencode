import { Effect } from "effect"
import { RelocationMove } from "../../src/relocation/move.js"

// Runs a server's start in a process of its own, and with a step named dies there as if the computer had lost power.
const [data, state, die] = process.argv.slice(2)
if (data === undefined || state === undefined) throw new Error("Usage: relocation-start <data> <state> [step]")
const problem = await Effect.runPromise(
  RelocationMove.atStart({
    data,
    state,
    step: (step) => {
      if (step === die) process.kill(process.pid, "SIGKILL")
    },
  }).pipe(
    Effect.as(undefined),
    Effect.catch((error) => Effect.succeed(error.reason)),
  ),
)
if (problem !== undefined) {
  console.error(problem)
  process.exit(1)
}
