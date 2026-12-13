import { Plugin } from "@opencode/plugin/effect"
import { Receipt } from "@opencode/research-library"
import type { Session } from "@opencode/schema/session"
import { Effect } from "effect"
import { randomBytes } from "node:crypto"
import { Record } from "./record.js"
import { PROGRAM, resolveRun } from "./tools.js"
import { MODEL_CALL } from "./evidence.js"

/** The lead research agent: its calls before the protocol is written are kept for the run it then starts. */
const LEAD = "research"
const EARLY_PER_SESSION = 8
const EARLY_SESSIONS = 8
/** The frame types that end a Responses call on its socket: `response.completed`, or how it failed. */
const SOCKET_END = /"type"\s*:\s*"(response\.completed|response\.failed|response\.incomplete|error)"/

interface Kept {
  readonly run: string
  readonly started: string
  readonly body: Uint8Array
}

interface Done {
  readonly session: Session.ID
  readonly agent: string
  readonly provider: string
  readonly model: string
  readonly started: string
  readonly body: Uint8Array
  readonly response: { readonly body?: Uint8Array; readonly error?: string }
}

/**
 * Model-call capture: every HTTP model call a research run makes is kept on the record as a `model` receipt, with the
 * exact request body and the response body as received. It is an audit trail of what the model was sent and said, and
 * the count the run's model-call budget is checked against. No tier or claim depends on it: the shown set is the
 * session's own cuts.
 *
 * It is a plugin of its own because hooks run in registration order, and only a hook registered after every plugin that
 * rewrites requests sees the body that was sent (check C1). Core registers it last, behind the `research` flag. Calls
 * from sessions outside a research run, and in projects without a record, are not kept. A call over a provider's
 * WebSocket is kept the same way, as the frames sent and the frames received. A plugin's own `experimental.generate`
 * call belongs to no session, so it belongs to no run and is not kept. The lead's calls before it
 * writes the protocol, and the session's title call, are held in memory, a few per session, and kept once the session
 * has a run.
 */
export const Capture = Plugin.define({
  id: "opencode.research.capture",
  effect: Effect.fn("ResearchCapturePlugin")(function* (ctx) {
    const record = Record.handle(ctx.location.directory, ctx.location.project.id)
    yield* Effect.addFinalizer(() => Effect.sync(record.release))

    // Requests being kept, by the request object the response event hands back. This hook runs last, so no later hook
    // replaces the object between the two events.
    const pending = new WeakMap<Request, Kept>()
    // Numbers the calls kept for each run in this process. The number goes in the receipt's call id with this process's
    // id, so a call that never reached the record shows as a hole in the numbers (`Evidence.status`).
    const instance = randomBytes(4).toString("hex")
    const count = new Map<string, number>()
    // The lead's calls before it writes the protocol, such as scoping the question, belong to no run yet. They are held
    // here, a few per session, and committed to the run once the session has one.
    const early = new Map<Session.ID, Done[]>()

    // The session's title is asked of the model, under the title agent, while the lead is still scoping: it is the run's
    // call too, and its tokens are in the session's usage.
    const held = (event: { readonly agent: string; readonly kind: string }) =>
      event.agent === LEAD || event.kind === "title"

    const runOf = (sessionID: Session.ID) => {
      const store = record.get({ create: false })
      if (store === undefined) return Effect.succeed("none")
      return resolveRun(
        () => store,
        sessionID,
        (id) =>
          ctx.session.get({ sessionID: id }).pipe(
            Effect.map((session) => session.parentID),
            Effect.orElseSucceed(() => undefined),
          ),
      )
    }

    const commit = (done: Done, run: string) => {
      const store = record.get({ create: false })
      if (store === undefined) return
      const n = (count.get(run) ?? 0) + 1
      count.set(run, n)
      try {
        Receipt.model(
          store,
          {
            program: PROGRAM,
            key: `model:${instance}#${n}:${run}`,
            context: {
              run,
              session: done.session,
              message: "none",
              call: `${MODEL_CALL}${instance}#${n}`,
              initiator: { voice: "agent", id: done.agent },
            },
          },
          done.started,
          {
            provider: done.provider,
            model: done.model,
            request: done.body,
            ...(done.response.body === undefined ? {} : { response: done.response.body }),
            ...(done.response.error === undefined ? {} : { error: done.response.error }),
          },
        )
      } catch (cause) {
        // The model call goes on; the missing number shows on the record as a call that was not kept.
        console.warn("research capture could not commit a model call", cause)
      }
    }

    /** Commits a finished call, after any calls its session made before it had a run. */
    const finish = (done: Done, run: string) => {
      if (run === "none") {
        const held = early.get(done.session) ?? []
        if (held.length >= EARLY_PER_SESSION) return
        early.delete(done.session)
        early.set(done.session, [...held, done])
        // Forget the session held longest once too many sessions are waiting for a run.
        if (early.size > EARLY_SESSIONS) early.delete(early.keys().next().value!)
        return
      }
      const held = early.get(done.session) ?? []
      early.delete(done.session)
      ;[...held, done].forEach((item) => commit(item, run))
    }

    yield* Effect.addFinalizer(() => Effect.sync(() => early.clear()))

    yield* ctx.session.hook("http.request", (event) =>
      Effect.gen(function* () {
        const run = yield* runOf(event.sessionID)
        // Outside a run, only the lead's calls and the session's title are held, in case it is about to write a protocol.
        if (run === "none" && !held(event)) return
        const started = new Date().toISOString()
        // A copy of the body; the hook keeps the request object, so the original is sent as is.
        const body = new Uint8Array(yield* Effect.promise(() => event.request.clone().arrayBuffer()))
        pending.set(event.request, { run, started, body })
      }).pipe(Effect.catchCause((cause) => Effect.logWarning("research capture could not read a request", { cause }))),
    )

    // A WebSocket model call (the OpenAI Responses socket, used by providers that offer it) is the frames sent for one
    // request and the frames received until the response ends. Each session has one socket and one call at a time.
    const sockets = new Map<Session.ID, Kept & { sent: string[]; received: string[] }>()
    const encode = (frames: readonly string[]) => new TextEncoder().encode(frames.join("\n"))

    yield* ctx.session.hook("experimental.ws.send", (event) =>
      Effect.gen(function* () {
        const open = sockets.get(event.sessionID)
        if (open !== undefined && open.received.length === 0) return void open.sent.push(event.frame)
        const run = yield* runOf(event.sessionID)
        if (run === "none" && !held(event)) return
        sockets.set(event.sessionID, {
          run,
          started: new Date().toISOString(),
          body: new Uint8Array(),
          sent: [event.frame],
          received: [],
        })
      }).pipe(Effect.catchCause((cause) => Effect.logWarning("research capture could not read a frame", { cause }))),
    )

    yield* ctx.session.hook("experimental.ws.receive", (event) =>
      Effect.gen(function* () {
        const open = sockets.get(event.sessionID)
        if (open === undefined) return
        open.received.push(event.frame)
        const ended = SOCKET_END.exec(event.frame)
        if (ended === null) return
        sockets.delete(event.sessionID)
        const run = open.run === "none" ? yield* runOf(event.sessionID) : open.run
        finish(
          {
            session: event.sessionID,
            agent: event.agent,
            provider: String(event.model.providerID),
            model: String(event.model.id),
            started: open.started,
            body: encode(open.sent),
            response: {
              body: encode(open.received),
              ...(ended[1] === "response.completed" ? {} : { error: `ws-${ended[1]}` }),
            },
          },
          run,
        )
      }).pipe(Effect.catchCause((cause) => Effect.logWarning("research capture could not keep a frame", { cause }))),
    )

    yield* ctx.session.hook("http.response", (event) =>
      Effect.gen(function* () {
        const kept = pending.get(event.request)
        if (kept === undefined) return
        pending.delete(event.request)
        // A call made before the protocol is committed once its session has a run; look again now the call is done.
        const run = kept.run === "none" ? yield* runOf(event.sessionID) : kept.run
        const error = event.response.ok ? undefined : `http-${event.response.status}`
        const save = (response: Done["response"]) =>
          finish(
            {
              session: event.sessionID,
              agent: event.agent,
              provider: String(event.model.providerID),
              model: String(event.model.id),
              started: kept.started,
              body: kept.body,
              response,
            },
            run,
          )
        if (event.response.body === null) return save({ body: new Uint8Array(), ...(error ? { error } : {}) })
        // Read a copy as it streams, without holding up the model call.
        const [forward, copy] = event.response.body.tee()
        event.response = new Response(forward, {
          status: event.response.status,
          statusText: event.response.statusText,
          headers: event.response.headers,
        })
        void new Response(copy).arrayBuffer().then(
          (buffer) => save({ body: new Uint8Array(buffer), ...(error ? { error } : {}) }),
          (cause) => save({ error: `stream-${cause instanceof Error ? cause.name : "error"}` }),
        )
      }).pipe(Effect.catchCause((cause) => Effect.logWarning("research capture could not keep a response", { cause }))),
    )
  }),
})
