import fs from "node:fs/promises"
import path from "node:path"
import { expect } from "bun:test"
import { ModelRefresh } from "@opencode/core/model-refresh"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Effect, Layer } from "effect"
import { tmpdir } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

/** Posts a model refresh to a server whose ModelRefresh runs `refresh`. */
const request = (refresh: ModelRefresh.Interface["refresh"]) =>
  Effect.gen(function* () {
    const tmp = yield* Effect.acquireDisposable(Effect.promise(() => tmpdir("opencode-model-refresh-")))
    const global = path.join(tmp.path, "global")
    yield* Effect.promise(() => fs.mkdir(global))
    const handler = yield* ServerFetch.make(
      {
        database: { path: ":memory:" },
        config: { directory: global },
        fs: { filewatcher: false },
        models: { fetch: false },
      },
      {
        overrides: [
          ModelRefresh.node.replace(
            makeLocationNode({
              service: ModelRefresh.Service,
              layer: Layer.succeed(ModelRefresh.Service, ModelRefresh.Service.of({ refresh })),
              deps: [],
            }),
          ),
        ],
      },
    )
    const url = new URL("/api/model/refresh", "http://opencode.local")
    url.searchParams.set("location[directory]", tmp.path)
    const response = yield* Effect.promise(() => handler(new Request(url, { method: "POST" })))
    return { status: response.status, body: yield* Effect.promise(() => response.text()) }
  })

it.live("fetches the model lists again", () =>
  Effect.gen(function* () {
    let runs = 0
    const response = yield* request(() => Effect.sync(() => void runs++))
    expect(response).toEqual({ status: 204, body: "" })
    expect(runs).toBe(1)
  }),
)

it.live("says when the model list can't be fetched", () =>
  Effect.gen(function* () {
    const response = yield* request(() =>
      Effect.fail(new ModelRefresh.FetchError({ message: "Could not fetch the model list." })),
    )
    expect(response.status).toBe(503)
    expect(JSON.parse(response.body)).toMatchObject({ message: "Could not fetch the model list." })
  }),
)
