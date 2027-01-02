import { GitHub } from "@opencode/research/github"
import { Publish } from "@opencode/research/publish"
import { Effect } from "effect"
import { Commands } from "../../commands"
import { Runtime } from "../../../framework/runtime"
import { attempt, open, print, scopedReported } from "./shared"

export default Runtime.handler(
  Commands.commands.research.commands.publish,
  Effect.fn("cli.research.publish")(function* (input) {
    const reader = yield* open(input.directory)
    const published = yield* attempt(async (signal) =>
      GitHub.publish({
        reader,
        repository: GitHub.parse(input.repository),
        token: await GitHub.signIn(),
        public: input.public,
        signal,
      }),
    )
    yield* print(Publish.summary(published))
  }, scopedReported),
)
