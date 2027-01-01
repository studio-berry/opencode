import { Model } from "@opencode/core/model"
import { ModelRefresh } from "@opencode/core/model-refresh"
import { ServiceUnavailableError } from "@opencode/protocol/errors"
import { Effect } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../api"
import { response } from "../location"

export const ModelHandler = HttpApiBuilder.group(Api, "server.model", (handlers) =>
  Effect.gen(function* () {
    return handlers
      .handle(
        "model.list",
        Effect.fnUntraced(function* (ctx) {
          const models = yield* Model.Service
          return yield* response(models.available(ctx.query.types))
        }),
      )
      .handle(
        "model.default",
        Effect.fnUntraced(function* () {
          const models = yield* Model.Service
          return yield* response(models.default())
        }),
      )
      .handle(
        "model.refresh",
        Effect.fn("server.model.refresh")(function* () {
          const models = yield* ModelRefresh.Service
          yield* models
            .refresh()
            .pipe(
              Effect.mapError((error) => new ServiceUnavailableError({ message: error.message, service: "models" })),
            )
        }),
      )
  }),
)
