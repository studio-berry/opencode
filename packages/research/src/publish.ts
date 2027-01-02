export * as Publish from "./publish.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import type { Store } from "@opencode/research-store"
import { Effect } from "effect"
import { GitHub } from "./github.js"

const INTEGRATION = "github"
const USAGE = "Usage: /research-publish owner/repo [--public]"

/**
 * GitHub in the app: a `github` connection, and `/research-publish`, which publishes the record over it. A command and
 * not a tool, so that a person starts it and no agent is offered it.
 */
export const install = Effect.fn("ResearchPublish.install")(function* (
  ctx: Pick<Context, "command" | "integration" | "session">,
  existing: () => Store.Reader | undefined,
) {
  yield* ctx.integration.transform((editor) => {
    editor.update(INTEGRATION, (integration) => {
      integration.name = "GitHub"
    })
    editor.method.update({
      integrationID: INTEGRATION,
      method: {
        id: "gh",
        type: "command",
        label: "Use the GitHub CLI's sign-in",
        command: ["gh", "auth", "token", "--hostname", "github.com"],
      },
    })
    editor.method.update({ integrationID: INTEGRATION, method: { type: "key", label: "Personal access token" } })
    editor.method.update({
      integrationID: INTEGRATION,
      method: { type: "env", names: ["GH_TOKEN", "GITHUB_TOKEN"] },
    })
  })

  yield* ctx.command.transform((editor) =>
    editor.add({
      name: "research-publish",
      description: "publish the research record to a GitHub repository, private unless --public is given",
      execute: (input) =>
        Effect.gen(function* () {
          const words = input.prompt.text.split(/\s+/).filter((word) => word !== "")
          const [name, ...rest] = words.filter((word) => word !== "--public")
          if (name === undefined || rest.length > 0) return yield* Effect.fail(new Error(USAGE))
          const repository = yield* attempt(() => GitHub.parse(name))
          const reader = yield* attempt(existing)
          if (reader === undefined)
            return yield* Effect.fail(new Error("This project has no research record yet; /research starts one"))
          const connection = yield* ctx.integration.connection.active(INTEGRATION)
          const credential =
            connection === undefined ? undefined : yield* ctx.integration.connection.resolve(connection)
          if (credential?.type !== "key")
            return yield* Effect.fail(new Error("Connect GitHub first: /connect, then GitHub"))
          const published = yield* Effect.tryPromise({
            try: (signal) =>
              GitHub.publish({
                reader,
                repository,
                token: credential.key,
                public: words.includes("--public"),
                signal,
              }),
            catch: failure,
          })
          const text = summary(published).join("\n")
          yield* ctx.session.synthetic({
            sessionID: input.sessionID,
            text: `The user ran /research-publish, and it finished:\n${text}\nTell the user in a line or two; there is nothing else to do.`,
            description: text,
          })
        }),
    }),
  )
})

/** What a publish did, a line each, as the command and the CLI report it. */
export function summary(published: GitHub.Published) {
  const kind = published.private ? "private" : "public"
  return [
    published.changed
      ? `published to ${published.url} (${kind}${published.created ? ", created with SHA-256" : ""})`
      : `${published.url} (${kind}) already holds this record as it is`,
    `head ${published.headSeq} ${published.headDigest}`,
    `check against it with: opencode research verify --github ${published.repository}`,
  ]
}

const failure = (error: unknown) => (error instanceof Error ? error : new Error(String(error)))
const attempt = <A>(run: () => A) => Effect.try({ try: run, catch: failure })
