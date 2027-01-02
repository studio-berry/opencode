import { GitHub } from "@opencode/research/github"
import { Effect, Option } from "effect"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { attempt, open, print, scopedReported } from "./shared"

export default Runtime.handler(
  Commands.commands.research.commands.verify,
  Effect.fn("cli.research.verify")(function* (input) {
    const reader = yield* open(input.directory)
    const verified = reader.verify()
    yield* print([
      ...verified.problems.map((problem) =>
        [
          problem.reason.padEnd(20),
          problem.seq === undefined ? "" : `commit ${problem.seq}`,
          problem.revisionId ?? problem.digest ?? "",
          problem.message ?? "",
        ]
          .filter((part) => part !== "")
          .join(" "),
      ),
      `head ${verified.headSeq} ${verified.headDigest}`,
      verified.ok ? "the record verifies" : `${verified.problems.length} problems`,
    ])
    if (!verified.ok) {
      process.exitCode = 2
      return
    }
    if (Option.isNone(input.github)) return
    const named = input.github.value
    const witness = yield* attempt(async (signal) =>
      GitHub.check({ reader, repository: GitHub.parse(named), token: await GitHub.signIn(), signal }),
    )
    yield* print([
      witness.problem ?? `${witness.repository} holds commit ${witness.headSeq} of this record, ${witness.headDigest}`,
    ])
    if (witness.problem !== undefined) process.exitCode = 2
  }, scopedReported),
)
