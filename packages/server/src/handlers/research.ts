import { Rpc } from "@opencode/core/rpc"
import { InvalidRequestError, RpcInternalError, ServiceUnavailableError } from "@opencode/protocol/errors"
import { ResearchNotFoundError } from "@opencode/protocol/groups/research"
import { Research } from "@opencode/schema/research"
import { Effect, Schema } from "effect"
import { HttpServerResponse } from "effect/http"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../api"
import { response } from "../location"

/**
 * The research API (fork-only). Each route calls the research plugin's `opencode.research` RPC in the requested
 * location; the server keeps its own auth and location handling, and the plugin reads and writes the record.
 */

const UNAVAILABLE =
  "the server has no research plugin here; turn the research flag on with OPENCODE_FLAGS=research or experimental.research"

const call = <A>(
  method: keyof typeof Research.Definition.methods,
  input: unknown,
  schema: Schema.Decoder<A>,
  id = "",
) =>
  Effect.gen(function* () {
    const rpc = yield* Rpc.Service
    const output = yield* rpc.call(Research.Definition.id, method, input).pipe(
      Effect.mapError((error) => {
        if (error.type === "rpc.unavailable" || error.type === "rpc.method_not_found")
          return new ServiceUnavailableError({ message: UNAVAILABLE, service: "research" })
        if (error.type === "not_found") return new ResearchNotFoundError({ id, message: error.message })
        if (error.type === "failed" || error.type === "rpc.invalid_input")
          return new InvalidRequestError({ message: error.message })
        return new RpcInternalError({
          type: error.type === "rpc.invalid_output" ? "rpc.invalid_output" : "rpc.internal",
          message: error.message,
        })
      }),
    )
    return yield* Schema.decodeUnknownEffect(schema)(output).pipe(
      Effect.mapError(
        (error) =>
          new RpcInternalError({ type: "rpc.invalid_output", message: `research ${method}: ${error.message}` }),
      ),
    )
  }).pipe(
    // Defects are logged, never echoed to the client.
    Effect.catchDefect((defect) =>
      Effect.logError("research call failed", { method, defect }).pipe(
        Effect.andThen(Effect.fail(new RpcInternalError({ type: "rpc.internal", message: "research call failed" }))),
      ),
    ),
  )

// The rendered answer comes from source text the run quoted: it is served with no scripts and nothing fetched.
const RENDERED = {
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
  "x-content-type-options": "nosniff",
  "cache-control": "private, no-cache",
}

export const ResearchHandler = HttpApiBuilder.group(Api, "server.research", (handlers) =>
  handlers
    .handle("research.start", ({ payload }) => response(call("start", payload, Research.Started)))
    .handle("research.status", ({ params }) => response(call("status", { id: params.id }, Research.Status, params.id)))
    .handle("research.answer", ({ params, query }) => {
      const format = query.format ?? "view"
      const answer = call("answer", { id: params.id, format }, Research.Answer, params.id)
      if (format === "view") return response(answer)
      return Effect.map(answer, (result) =>
        HttpServerResponse.text(result.text ?? "", {
          contentType: format === "html" ? "text/html; charset=utf-8" : "text/markdown; charset=utf-8",
          headers: RENDERED,
        }),
      )
    }),
)
