export * as ModelRefresh from "./model-refresh.js"

import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Context, Effect, Layer, Schema } from "effect"
import { ModelsDev } from "./models-dev.js"
import { ProviderRefresh } from "./plugin/provider/refresh.js"

export class FetchError extends Schema.TaggedError<FetchError>()("ModelRefresh.FetchError", {
  message: Schema.String,
}) {}

/**
 * Fork-only. Fetches the lists behind the available models now, for a person who asked, instead of at the next periodic
 * check: the catalog, which has OpenCode Go's models, and what the OpenCode workspace offers. Locations pick up a changed
 * catalog on their own and announce it with `model.updated`.
 */
export interface Interface {
  readonly refresh: () => Effect.Effect<void, FetchError>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/ModelRefresh") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const catalog = yield* ModelsDev.Service
    const providers = yield* ProviderRefresh.Service
    return Service.of({
      refresh: Effect.fn("ModelRefresh.refresh")(function* () {
        const [fetched] = yield* Effect.all([catalog.refresh(true), providers.run("opencode")], { concurrency: 2 })
        if (!fetched)
          return yield* new FetchError({
            message: "Could not fetch the model list. Check your connection and try again.",
          })
      }),
    })
  }),
)

export const node = makeLocationNode({ service: Service, layer, deps: [ModelsDev.node, ProviderRefresh.node] })
