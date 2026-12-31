import { Plugin } from "@opencode/plugin/effect"
import { Workbench } from "@opencode/schema/workbench"
import { Effect } from "effect"
import { Agents } from "./agents.js"
import { Api } from "./api.js"
import { Arm } from "./arm.js"
import { Method } from "./method.js"
import { Record } from "./record.js"
import { skills } from "./skills.js"
import { Team } from "./team.js"
import { Tools } from "./tools.js"

export { Capture } from "./capture.js"
export { Team } from "./team.js"
export { Unattended } from "./unattended.js"

// The research harness. Core registers it only when the `research` flag is on.
export default Plugin.define({
  id: "opencode.research",
  effect: Effect.fn("ResearchPlugin")(function* (ctx) {
    // The record is opened on the first research call, so a project that never researches gets no `.research/`.
    const record = Record.handle(ctx.location.directory, ctx.location.project.id)
    const store = () => record.get()!
    yield* Effect.addFinalizer(() => Effect.sync(record.release))

    // Read at each search, so a change in settings holds from the next one. A server without the workbench allows all.
    const databases = ctx
      .rpc(Workbench.Definition)
      .databases({})
      .pipe(
        Effect.map((choice) => choice.active),
        Effect.orElseSucceed(() => undefined),
      )
    const tools = yield* Tools.install(ctx, store, () => record.get({ create: false }), databases)
    // The research API's RPC, which the server's `/api/experimental/research/runs` routes call. It never creates the record.
    yield* Api.install(ctx, () => record.get({ create: false }), tools.status)
    yield* Team.install(ctx, store)
    yield* Method.install(ctx, () => record.get({ create: false }))
    yield* ctx.agent.transform((editor) => Agents.install(editor, ctx.location.directory))
    yield* ctx.skill.transform((editor) => skills.forEach((skill) => editor.add(skill)))
    yield* ctx.command.transform((editor) =>
      editor.add({
        name: "research",
        description: "research a question, with a cited answer",
        execute: (input) =>
          Effect.gen(function* () {
            const question = input.prompt.text.trim()
            if (question === "") return yield* Effect.fail(new Error("Usage: /research <question>"))
            yield* ctx.session.synthetic({
              sessionID: input.sessionID,
              text: [
                "Research this question:",
                "",
                question,
                "",
                ...(Arm.current() === "lean"
                  ? Arm.LEAN_RUN
                  : [
                      "Scope it first and write the protocol with research_protocol, then send one reader to survey every sub-question before any is studied in depth. Quote before you claim, record every gap, and finish with the answer.",
                    ]),
              ].join("\n"),
            })
          }),
      }),
    )
  }),
})
export { Pinned } from "@opencode/research-library"
