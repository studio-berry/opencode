export * as OverleafPlugin from "./overleaf.js"

import { define } from "@opencode/plugin/effect/plugin"
import { Overleaf } from "@opencode/schema/overleaf"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { AppProcess } from "@opencode/util/process"
import { Effect, Fiber, Scope, Stream } from "effect"
import path from "path"
import { Environment } from "../environment/index.js"
import { Location } from "../location.js"
import { OverleafNames } from "../overleaf/names.js"
import { OverleafStore } from "../overleaf/store.js"
import { OverleafSync } from "../overleaf/sync.js"

/**
 * Keeps paper folders in step with Overleaf projects through Overleaf's Git integration, and serves the
 * `opencode.overleaf` RPC. It works on a private copy in the server's data folder, so the user's own Git repository is
 * never read or changed.
 */

const MAX_TOKEN = 512
const AUTO_LIMIT = "3 minutes"
const MANUAL_LIMIT = "15 minutes"
/** Folders in a project that hold what the app and Git keep, not a paper. */
const REFUSED = new Set([".git", ".research"])

// One server process serves every project, and two windows can have the same one open.
const syncing = new Set<string>()
const waiting = new Set<string>()

export const Plugin = define({
  id: "opencode.overleaf",
  effect: Effect.fn("OverleafPlugin")(function* (ctx) {
    const environment = yield* Environment.Service
    const fs = yield* FSUtil.Service
    const global = yield* Global.Service
    const location = yield* Location.Service
    const processes = yield* AppProcess.Service
    const scope = yield* Scope.Scope

    const store = OverleafStore.make(fs, global.data)
    const engine = OverleafSync.make(fs, processes, store)
    const root = environment.local ? yield* fs.resolve(location.project.directory) : undefined
    const keyOf = (id: string) => `${store.root}|${id}`

    const own = store.links.get.pipe(Effect.map((all) => all.filter((link) => link.root === root)))
    const find = (id: string) => own.pipe(Effect.map((links) => links.find((link) => link.id === id)))

    const paper = Effect.fnUntraced(function* (link: OverleafStore.Link) {
      const { base: _, ...status } = yield* store.status.get(link.id)
      const kept = store.kept(link.id)
      return {
        ...status,
        id: link.id,
        folder: link.folder,
        url: OverleafNames.pageOf(link.id),
        auto: link.auto,
        syncing: syncing.has(keyOf(link.id)),
        ...((yield* fs.isDir(kept)) ? { kept } : {}),
      } satisfies Overleaf.Paper
    })

    const state = Effect.gen(function* () {
      return {
        available: root !== undefined,
        token: (yield* store.token.get) !== undefined,
        papers: yield* Effect.forEach(yield* own, paper),
      } satisfies Overleaf.State
    })

    /** Runs `effect` alone for this paper, to its end even when whoever asked stops waiting. */
    const alone = <A, E>(id: string, effect: Effect.Effect<A, E>) =>
      OverleafStore.lockFor(keyOf(id))
        .withPermit(
          Effect.sync(() => syncing.add(keyOf(id))).pipe(
            Effect.andThen(effect),
            Effect.ensuring(Effect.sync(() => syncing.delete(keyOf(id)))),
          ),
        )
        .pipe(Effect.forkIn(scope, { startImmediately: true }), Effect.flatMap(Fiber.join))

    /** Syncs unless the paper was unlinked meanwhile. A sync over the limit saves why it stopped. */
    const sync = (id: string, limit: typeof AUTO_LIMIT | typeof MANUAL_LIMIT) =>
      find(id).pipe(
        Effect.flatMap((link) => (link === undefined ? Effect.void : engine.run(link))),
        Effect.timeoutOption(limit),
        Effect.asVoid,
      )

    const auto = Effect.fnUntraced(function* (link: OverleafStore.Link) {
      const key = keyOf(link.id)
      // One that has not started yet will see what this turn changed too.
      if (waiting.has(key)) return
      // Asking again with a token Overleaf refused can only fail. Saving a token clears this.
      if ((yield* store.status.get(link.id)).problem?.kind === "token") return
      waiting.add(key)
      yield* alone(
        link.id,
        Effect.sync(() => waiting.delete(key)).pipe(Effect.andThen(sync(link.id, AUTO_LIMIT))),
      ).pipe(Effect.ensuring(Effect.sync(() => waiting.delete(key))))
    })

    if (root !== undefined)
      yield* ctx.event.subscribe({ types: ["session.execution.succeeded"] }).pipe(
        Stream.runForEach((event) =>
          Effect.gen(function* () {
            const links = (yield* own).filter((link) => link.auto)
            if (links.length === 0) return
            // A sub-agent finishing is not the end of the chat's turn.
            if ((yield* ctx.session.get({ sessionID: event.data.sessionID })).parentID !== undefined) return
            yield* Effect.forEach(links, auto, { concurrency: "unbounded", discard: true })
          }).pipe(
            Effect.catchCause((cause) => Effect.logWarning("failed to sync a paper after a chat turn", { cause })),
            Effect.forkIn(scope),
          ),
        ),
        Effect.forkScoped({ startImmediately: true }),
      )

    /** The folder's real path, made if it is missing, or why it cannot be linked. */
    const claim = Effect.fnUntraced(function* (project: string, folder: string) {
      const refuse = (message: string) => Effect.fail(message)
      if (folder.trim() === "" || folder.includes("\0")) return yield* refuse("Choose the paper's folder.")
      const wanted = path.resolve(project, folder.trim())
      if (!FSUtil.contains(project, wanted)) return yield* refuse("Choose a folder inside this project.")
      const missing = path.relative(project, wanted).split(path.sep)
      // The deepest part that exists decides where a link leads, before anything is made.
      const existing = yield* Effect.findFirst(
        missing.map((_, index) => path.join(project, ...missing.slice(0, missing.length - index))).concat(project),
        (candidate) => fs.exists(candidate).pipe(Effect.orElseSucceed(() => false)),
      )
      const start = existing._tag === "Some" ? existing.value : project
      const real = path.join(yield* fs.resolve(start), path.relative(start, wanted))
      if (!FSUtil.contains(project, real)) return yield* refuse("This folder is a link to one outside the project.")
      if (
        path
          .relative(project, real)
          .split(path.sep)
          .some((part) => REFUSED.has(part.toLowerCase()))
      )
        return yield* refuse("This folder belongs to Git or the app. Choose the paper's own folder.")
      if (FSUtil.overlaps(yield* fs.resolve(store.root), real))
        return yield* refuse("This folder holds the app's own data. Choose the paper's own folder.")
      if (!(yield* fs.isDir(start))) return yield* refuse("This is a file. Choose a folder.")
      return real
    })

    yield* ctx.rpc
      .register(Overleaf.Definition, {
        state: () => state,
        saveToken: Effect.fnUntraced(function* (input, call) {
          const token = input.token.trim()
          if (token === "") return yield* Effect.fail(call.error("invalid", "Paste your Overleaf token.", {}))
          if (!/^[\x21-\x7e]+$/.test(token) || token.length > MAX_TOKEN)
            return yield* Effect.fail(call.error("invalid", "This does not look like an Overleaf token.", {}))
          yield* store.token.set(token)
          // What Overleaf said about the old token no longer holds.
          yield* Effect.forEach(
            yield* store.links.get,
            (link) =>
              store.status
                .get(link.id)
                .pipe(
                  Effect.flatMap(({ problem, ...status }) =>
                    problem?.kind === "token" ? store.status.set(link.id, status) : Effect.void,
                  ),
                ),
            { discard: true },
          )
          return yield* state
        }),
        removeToken: () => store.token.remove.pipe(Effect.andThen(state)),

        link: Effect.fnUntraced(function* (input, call) {
          const invalid = (message: string) => call.error("invalid", message, {})
          if (root === undefined)
            return yield* Effect.fail(invalid("This project's files are on another computer. Link the paper there."))
          const id = OverleafNames.parseProject(input.url)
          if (id === undefined)
            return yield* Effect.fail(
              invalid(
                "Open the project on overleaf.com and copy its address. It starts with https://www.overleaf.com/project/.",
              ),
            )
          const real = yield* claim(root, input.folder).pipe(Effect.mapError(invalid))
          const link = {
            id,
            root,
            folder: path.relative(root, real).split(path.sep).join("/") || ".",
            auto: false,
          } satisfies OverleafStore.Link

          yield* alone(
            id,
            Effect.gen(function* () {
              const others = Effect.fnUntraced(function* (all: readonly OverleafStore.Link[]) {
                const placed = yield* Effect.forEach(all, (item) =>
                  fs
                    .isDir(path.join(item.root, item.folder))
                    .pipe(Effect.map((there) => ({ item, there, folder: path.join(item.root, item.folder) }))),
                )
                // A link whose folder is gone, such as one in a project that moved, gives way to a new one.
                const live = placed.filter((entry) => entry.there || entry.item.id !== id)
                const same = live.find((entry) => entry.item.id === id)
                if (same)
                  return yield* Effect.fail(invalid(`This Overleaf project is already linked to ${same.folder}.`))
                const near = live.find((entry) =>
                  FSUtil.overlaps(OverleafNames.fold(entry.folder), OverleafNames.fold(real)),
                )
                if (near) return yield* Effect.fail(invalid(`${near.folder} is already linked to an Overleaf project.`))
                return live.map((entry) => entry.item)
              })
              yield* others(yield* store.links.get)
              yield* store.forget(id)
              yield* engine.check(id).pipe(
                Effect.timeoutOrElse({
                  duration: "1 minute",
                  orElse: () => Effect.fail({ message: "Overleaf took too long to answer. Try again." }),
                }),
                Effect.tapError(() => store.forget(id)),
                Effect.mapError((problem) => invalid(problem.message)),
              )
              yield* fs
                .ensureDir(real)
                .pipe(Effect.mapError(() => invalid("The folder could not be created. Check its permissions.")))
              yield* store.links.update((all) => others(all).pipe(Effect.map((kept) => [...kept, link])))
              yield* sync(id, MANUAL_LIMIT)
            }),
          )
          return yield* paper(link)
        }),

        update: Effect.fnUntraced(function* (input, call) {
          const link = yield* find(input.id)
          if (link === undefined)
            return yield* Effect.fail(call.error("not_found", "This paper is no longer linked.", {}))
          yield* store.links.update((all) =>
            Effect.succeed(all.map((item) => (item.id === input.id ? { ...item, auto: input.auto } : item))),
          )
          return yield* paper({ ...link, auto: input.auto })
        }),

        sync: Effect.fnUntraced(function* (input, call) {
          if ((yield* find(input.id)) !== undefined) yield* alone(input.id, sync(input.id, MANUAL_LIMIT))
          const link = yield* find(input.id)
          if (link === undefined)
            return yield* Effect.fail(call.error("not_found", "This paper is no longer linked.", {}))
          return yield* paper(link)
        }),

        resolve: Effect.fnUntraced(function* (input, call) {
          const gone = call.error("not_found", "This paper is no longer linked.", {})
          yield* alone(
            input.id,
            Effect.gen(function* () {
              const link = yield* find(input.id)
              if (link === undefined) return yield* Effect.fail(gone)
              yield* engine.settle(link, input).pipe(
                // A sync shows the person what is there now, before they pick again.
                Effect.tapError((error) =>
                  "type" in error && error.type === "conflict" ? sync(input.id, MANUAL_LIMIT) : Effect.void,
                ),
                Effect.mapError((error) => call.error("type" in error ? error.type : "invalid", error.message, {})),
              )
              yield* sync(input.id, MANUAL_LIMIT)
            }),
          )
          const link = yield* find(input.id)
          if (link === undefined) return yield* Effect.fail(gone)
          return yield* paper(link)
        }),

        unlink: Effect.fnUntraced(function* (input, call) {
          yield* alone(
            input.id,
            Effect.gen(function* () {
              if ((yield* find(input.id)) === undefined)
                return yield* Effect.fail(call.error("not_found", "This paper is no longer linked.", {}))
              yield* store.links.update((all) => Effect.succeed(all.filter((item) => item.id !== input.id)))
              yield* store.forget(input.id)
            }),
          )
          return yield* state
        }),
      })
      .pipe(Effect.orDie)
  }),
})
