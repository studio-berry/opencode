export * as RelocationPlugin from "./relocation.js"

import { define } from "@opencode/plugin/effect/plugin"
import { Relocation } from "@opencode/schema/relocation"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { Effect } from "effect"
import { realpath, readlink } from "node:fs/promises"
import { Database } from "../database/database.js"
import { Location } from "../location.js"
import { ProjectTable } from "../project/sql.js"
import { RelocationFiles } from "../relocation/files.js"
import { RelocationRecord } from "../relocation/record.js"
import { RelocationTarget } from "../relocation/target.js"

/**
 * Plans, schedules and reports moves of the server's data folder over the `opencode.relocation` RPC. The move itself is
 * made by the next server start (`../relocation/move.ts`), as this server has the folder open.
 */
export const Plugin = define({
  id: "opencode.relocation",
  effect: Effect.fn("RelocationPlugin")(function* (ctx) {
    const { db } = yield* Database.Service
    const global = yield* Global.Service
    const location = yield* Location.Service
    const place = yield* RelocationRecord.place(global.data)
    const store = RelocationRecord.make(global.state, place)
    const folder = Effect.promise(() => realpath(place).catch(() => place))

    const status = Effect.fn("RelocationPlugin.status")(function* () {
      const record = yield* store.read
      const current = yield* folder
      const linked = yield* Effect.promise(() => readlink(place).catch(() => undefined))
      const moved = record.now !== undefined && (yield* RelocationFiles.isMarked(place, record.now.id))
      const old = yield* Effect.filter(record.old, (item) =>
        RelocationFiles.exists(item.path).pipe(Effect.map((info) => info?.isDirectory() === true)),
      )
      const last = record.job === undefined ? record.last : undefined
      const reason = record.job?.reason ?? last?.reason
      return {
        state: record.job === undefined ? (last?.outcome ?? "none") : "scheduled",
        usual: global.data,
        current,
        decided:
          linked !== undefined ? (moved ? "moved" : "link") : process.env.XDG_DATA_HOME ? "environment" : "usual",
        ...(record.job === undefined && last === undefined ? {} : { target: record.job?.to ?? last?.to }),
        ...(reason === undefined ? {} : { reason }),
        ...(last === undefined ? {} : { time: last.time }),
        old,
      } satisfies Relocation.Status
    })

    const plan = Effect.fn("RelocationPlugin.plan")(function* (target: string) {
      const from = yield* folder
      const projects = yield* db.select({ worktree: ProjectTable.worktree }).from(ProjectTable).all().pipe(Effect.orDie)
      return yield* RelocationTarget.plan({
        target,
        place,
        from,
        listing: yield* RelocationFiles.list(from),
        reserved: [global.config, global.cache, global.state, global.tmp],
        projects: [...projects.map((project) => project.worktree), location.project.directory],
      })
    })

    /** Whether the data in use is what the last move put there, with every database that the old copy has. */
    const holds = Effect.fnUntraced(function* (now: RelocationRecord.Record["now"], current: string, old?: string) {
      if (now === undefined || now.to !== current || !(yield* RelocationFiles.isMarked(current, now.id))) return false
      const names = yield* RelocationFiles.databases(current)
      return old === undefined || (yield* RelocationFiles.databases(old)).every((name) => names.includes(name))
    })

    /** Runs a change of the record while no server start makes a move. */
    const change = <A, E>(effect: Effect.Effect<A, E>) =>
      Effect.scoped(
        store.lock.pipe(
          Effect.flatMap(
            (held): Effect.Effect<A, E | RelocationRecord.Stopped> =>
              held ? effect : Effect.fail(RelocationRecord.stopped("Your data is being moved now.")),
          ),
        ),
      )

    yield* ctx.rpc
      .register(Relocation.Definition, {
        status: () => status().pipe(Effect.orDie),
        plan: (input, call) =>
          plan(input.target).pipe(Effect.mapError((error) => call.error("invalid", error.reason, {}))),

        schedule: (input, call) =>
          change(
            Effect.gen(function* () {
              const record = yield* store.read
              if (record.job !== undefined && record.job.phase !== "scheduled")
                return yield* RelocationRecord.stopped("Restart OpenCode to finish the last move first.")
              const found = yield* plan(input.target)
              const refusal = found.refusals[0]
              if (refusal !== undefined) return yield* RelocationRecord.stopped(refusal.message)
              const link = yield* Effect.promise(() => readlink(place).catch(() => undefined))
              yield* store.write({
                ...record,
                job: {
                  id: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
                  from: found.current,
                  to: found.target,
                  ...(link === undefined ? {} : { link }),
                  phase: "scheduled",
                  attempts: 0,
                },
              })
              return yield* status()
            }),
          ).pipe(Effect.mapError((error) => call.error("invalid", error.reason, {}))),

        cancel: (_, call) =>
          change(
            Effect.gen(function* () {
              const { job, ...record } = yield* store.read
              if (job !== undefined && job.phase !== "scheduled")
                return yield* RelocationRecord.stopped("The move has begun. Restart OpenCode to finish it.")
              if (job !== undefined) yield* store.write(record)
              return yield* status()
            }),
          ).pipe(Effect.mapError((error) => call.error("invalid", error.reason, {}))),

        deleteOld: (input, call) =>
          change(
            Effect.gen(function* () {
              const record = yield* store.read
              const old = record.old.find((item) => item.path === input.path)
              if (old === undefined) return yield* RelocationRecord.stopped("This old copy is no longer there.")
              const current = yield* folder
              const real = yield* Effect.promise(() => realpath(old.path).catch(() => undefined))
              // A link, or a folder around or inside the data, is not what the move left behind.
              const safe =
                real === undefined ||
                (real === old.path && !FSUtil.contains(real, current) && !FSUtil.contains(current, real))
              if (
                !safe ||
                (record.job?.phase ?? "scheduled") !== "scheduled" ||
                !(yield* holds(record.now, current, real))
              )
                return yield* RelocationRecord.stopped("The old copy was kept, because the moved data was not found.")
              if (real !== undefined) yield* RelocationFiles.remove(old.path)
              yield* store.write({ ...record, old: record.old.filter((item) => item.path !== old.path) })
              return yield* status()
            }),
          ).pipe(Effect.mapError((error) => call.error("invalid", error.reason, {}))),
      })
      .pipe(Effect.orDie)
  }),
})
