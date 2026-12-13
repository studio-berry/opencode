import { Location } from "@opencode/schema/location"
import { Research } from "@opencode/schema/research"
import { Schema } from "effect"
import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"
import { InvalidRequestError, RpcInternalError, ServiceUnavailableError } from "../errors.js"
import { LocationQuery, locationQueryOpenApi } from "./location.js"

/** No research run, session or answer has the id in this location. */
export class ResearchNotFoundError extends Schema.TaggedError<ResearchNotFoundError>()(
  "ResearchNotFoundError",
  { id: Schema.String, message: Schema.String },
  { httpApiStatus: 404 },
) {}

// The server runs the research plugin only with the research flag on; without it these routes answer 503.
const errors = [ServiceUnavailableError, RpcInternalError]

const annotations = (identifier: string, summary: string, description: string) =>
  OpenApi.annotations({
    identifier,
    summary,
    description: `${description} Needs the research flag on the server. Experimental: may change without compatibility guarantees.`,
    transform: (operation) => ({ ...operation, tags: ["experimental"] }),
  })

const params = { id: Schema.String }

export const ResearchGroup = HttpApiGroup.make("server.research")
  .add(
    HttpApiEndpoint.post("research.start", "/api/experimental/research/runs", {
      query: LocationQuery,
      payload: Research.StartInput,
      success: Location.response(Research.Started),
      error: [InvalidRequestError, ResearchNotFoundError, ...errors],
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        annotations(
          "experimental.research.start",
          "Start research run",
          "Start an unattended research run on a question in the requested location, as `opencode research run` does. Returns once the run's first message is queued; read its progress with GET /api/experimental/research/runs/:id.",
        ),
      ),
  )
  .add(
    HttpApiEndpoint.get("research.status", "/api/experimental/research/runs/:id", {
      params,
      query: LocationQuery,
      success: Location.response(Research.Status),
      error: [InvalidRequestError, ResearchNotFoundError, ...errors],
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        annotations(
          "experimental.research.status",
          "Read research run",
          "Read a research run's status by the id start returned (its lead session) or by its run id in the record: stage, sub-question account, open items, budget, cost and denials. Reading it never creates a research record.",
        ),
      ),
  )
  .add(
    HttpApiEndpoint.get("research.answer", "/api/experimental/research/runs/:id/answer", {
      params,
      query: Schema.Struct({ ...LocationQuery.fields, format: Research.AnswerFormat.pipe(Schema.optional) }),
      success: Location.response(Research.Answer),
      error: [InvalidRequestError, ResearchNotFoundError, ...errors],
    })
      .annotateMerge(locationQueryOpenApi)
      .annotateMerge(
        annotations(
          "experimental.research.answer",
          "Read research answer",
          "Read a research run's newest answer. By default the answer view as JSON, for a client that renders it itself (`@opencode/research/answer-render`). With format=html, a standalone HTML document; with format=markdown, Markdown text.",
        ),
      ),
  )
  .annotateMerge(OpenApi.annotations({ title: "research", description: "Research run routes." }))
