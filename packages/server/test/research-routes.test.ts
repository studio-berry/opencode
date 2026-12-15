import { expect } from "bun:test"
import { SdkPlugins } from "@opencode/core/plugin/sdk"
import { define } from "@opencode/plugin/effect/plugin"
import { Research } from "@opencode/schema/research"
import { Context, Effect, Layer } from "effect"
import { HttpEffect, HttpRouter, HttpServer } from "effect/http"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { createEmbeddedRoutes } from "../src/routes"
import { pluginsLoaded } from "./fixture/routes"

// The research API's routes (#177) call the research plugin's RPC in the requested location. A stub stands in for the
// plugin here, so no run reaches a model; the plugin's own handlers are tested in packages/research/test/api.test.ts.

const routes = (register: boolean) =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped()
    const context = yield* Layer.build(
      createEmbeddedRoutes({
        database: { path: ":memory:" },
        models: { fetch: false },
        config: { directory: directory.path, project: false, content: "{}" },
        fs: { filewatcher: false },
      }).pipe(Layer.provide(HttpServer.layerServices)),
    )
    if (register)
      yield* Context.get(context, SdkPlugins.Service).register(
        define({
          id: "research-stub",
          effect: (ctx) =>
            ctx.rpc
              .register(Research.Definition, {
                start: (input) =>
                  Effect.succeed({ id: "ses-1", sessionID: "ses-1", directory: `${input.effort}:${input.question}` }),
                status: (input, call) =>
                  input.id === "ses-1"
                    ? Effect.succeed({
                        id: "ses-1",
                        sessionID: "ses-1",
                        stage: "scoping" as const,
                        running: true,
                        open: [],
                        unfinished: [],
                        denied: [],
                        screening: { added: 2 },
                      })
                    : Effect.fail(call.error("not_found", `no research run has the id ${input.id}`, {})),
                answer: (input) =>
                  Effect.succeed({
                    run: "run-1",
                    answer: "artifact-1",
                    ...(input.format === "html"
                      ? { text: "<!DOCTYPE html><p>answer</p>" }
                      : input.format === "markdown"
                        ? { text: "# answer" }
                        : { view: { sentences: [] } }),
                  }),
              })
              .pipe(Effect.asVoid, Effect.orDie),
        }),
      )
    const handler = Context.get(context, HttpRouter.HttpRouter)
      .asHttpEffect()
      .pipe(HttpEffect.toWebHandlerWith(context))
    yield* pluginsLoaded(context, directory.path)
    const request = (pathname: string, init?: RequestInit, query: Record<string, string> = {}) => {
      const url = new URL(pathname, "http://opencode.local")
      url.searchParams.set("location[directory]", directory.path)
      Object.entries(query).forEach(([key, value]) => url.searchParams.set(key, value))
      return Effect.promise(() => handler(new Request(url, init)))
    }
    return { request }
  })

it.live("starts a run, reads its status and serves its answer as JSON, HTML or Markdown", () =>
  Effect.gen(function* () {
    const { request } = yield* routes(true)
    const started = yield* request("/api/experimental/research/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ question: "Why did wage inequality rise?", effort: "deep" }),
    })
    expect(started.status).toBe(200)
    expect((yield* Effect.promise(() => started.json())).data).toEqual({
      id: "ses-1",
      sessionID: "ses-1",
      directory: "deep:Why did wage inequality rise?",
    })

    const status = yield* request("/api/experimental/research/runs/ses-1")
    expect(status.status).toBe(200)
    // A field the research plugin adds passes through.
    expect((yield* Effect.promise(() => status.json())).data).toEqual({
      id: "ses-1",
      sessionID: "ses-1",
      stage: "scoping",
      running: true,
      open: [],
      unfinished: [],
      denied: [],
      screening: { added: 2 },
    })

    const missing = yield* request("/api/experimental/research/runs/ses-2")
    expect(missing.status).toBe(404)
    expect(yield* Effect.promise(() => missing.json())).toMatchObject({
      _tag: "ResearchNotFoundError",
      id: "ses-2",
      message: "no research run has the id ses-2",
    })

    const view = yield* request("/api/experimental/research/runs/ses-1/answer")
    expect((yield* Effect.promise(() => view.json())).data).toEqual({
      run: "run-1",
      answer: "artifact-1",
      view: { sentences: [] },
    })
    const html = yield* request("/api/experimental/research/runs/ses-1/answer", undefined, { format: "html" })
    expect(html.status).toBe(200)
    expect(html.headers.get("content-type")).toBe("text/html; charset=utf-8")
    expect(html.headers.get("content-security-policy")).toBe("default-src 'none'; style-src 'unsafe-inline'")
    expect(yield* Effect.promise(() => html.text())).toBe("<!DOCTYPE html><p>answer</p>")
    const markdown = yield* request("/api/experimental/research/runs/ses-1/answer", undefined, { format: "markdown" })
    expect(markdown.headers.get("content-type")).toBe("text/markdown; charset=utf-8")
    expect(yield* Effect.promise(() => markdown.text())).toBe("# answer")
  }),
)

it.live("refuses an empty question", () =>
  Effect.gen(function* () {
    const { request } = yield* routes(true)
    const response = yield* request("/api/experimental/research/runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ question: "" }),
    })
    expect(response.status).toBe(400)
  }),
)

it.live("answers 503 where the server runs no research plugin", () =>
  Effect.gen(function* () {
    const { request } = yield* routes(false)
    const response = yield* request("/api/experimental/research/runs/ses-1")
    expect(response.status).toBe(503)
    expect(yield* Effect.promise(() => response.json())).toMatchObject({
      _tag: "ServiceUnavailableError",
      service: "research",
    })
  }),
)
