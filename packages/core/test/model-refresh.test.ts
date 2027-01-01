import { expect } from "bun:test"
import { ModelRefresh } from "@opencode/core/model-refresh"
import { ModelsDev } from "@opencode/core/models-dev"
import { ProviderRefresh } from "@opencode/core/plugin/provider/refresh"
import { Effect, Exit, Layer } from "effect"
import { it } from "./lib/effect"

const run = (fetched: boolean) =>
  Effect.gen(function* () {
    const forced: (boolean | undefined)[] = []
    const reloaded: string[] = []
    const catalog = ModelsDev.Service.of({
      get: () => Effect.succeed([]),
      refresh: (force) => Effect.sync(() => (forced.push(force), fetched)),
    })
    const providers = ProviderRefresh.Service.of({
      register: () => Effect.void,
      request: () => Effect.void,
      run: (integrationID) => Effect.sync(() => void reloaded.push(integrationID)),
    })
    const exit = yield* ModelRefresh.Service.use((service) => service.refresh()).pipe(
      Effect.provide(
        ModelRefresh.layer.pipe(
          Layer.provide(Layer.succeed(ModelsDev.Service, catalog)),
          Layer.provide(Layer.succeed(ProviderRefresh.Service, providers)),
        ),
      ),
      Effect.exit,
    )
    return { exit, forced, reloaded }
  })

it.effect("fetches the catalog past its age check and reloads the OpenCode workspace", () =>
  Effect.gen(function* () {
    const result = yield* run(true)
    expect(Exit.isSuccess(result.exit)).toBe(true)
    expect(result.forced).toEqual([true])
    expect(result.reloaded).toEqual(["opencode"])
  }),
)

it.effect("fails when the catalog can't be fetched", () =>
  Effect.gen(function* () {
    const result = yield* run(false)
    expect(Exit.isFailure(result.exit)).toBe(true)
  }),
)
