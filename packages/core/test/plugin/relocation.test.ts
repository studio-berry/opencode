import { $ } from "bun"
import { describe, expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Duration, Effect, Layer, Stream } from "effect"
import { App } from "@opencode/core/app"
import { ConfigPluginSource } from "@opencode/core/config/plugin/source"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Instance } from "@opencode/core/instance"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-services"
import { Plugin } from "@opencode/core/plugin"
import { Rpc } from "@opencode/core/rpc"
import { AbsolutePath } from "@opencode/core/schema"
import { SessionExecution } from "@opencode/core/session/execution"
import { Relocation } from "@opencode/schema/relocation"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { Database } from "../../src/database/database"
import { RelocationMove } from "../../src/relocation/move"
import { RelocationRecord } from "../../src/relocation/record"
import { tempGlobalLayer } from "../fixture/global"
import { makeLocationServiceMap } from "../fixture/location-service-map"
import { offlineModels } from "../fixture/models"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"

const instances = makeGlobalNode({
  service: LocationServiceMap.Service,
  layer: Layer.effect(
    LocationServiceMap.Service,
    Effect.gen(function* () {
      const global = yield* Global.Service
      const map = yield* makeLocationServiceMap(
        (ref: Location.Ref) => Instance.layer(ref, { discovery: false, replacements: bindings }),
        { idleTimeToLive: Duration.infinity },
      )
      const bindings: LayerNode.Replacements = [
        App.node.replace(App.configured({ channel: "dev" })),
        Global.node.replace(Layer.succeed(Global.Service, global)),
        offlineModels,
        ConfigPluginSource.node.replace(
          Layer.succeed(
            ConfigPluginSource.Service,
            ConfigPluginSource.Service.of({ operations: () => Effect.succeed([]), changes: () => Stream.never }),
          ),
        ),
        SessionExecution.node.replace(SessionExecution.noopLayer),
        LocationServiceMap.node.replace(Layer.succeed(LocationServiceMap.Service, map)),
        Instance.node.replace(
          Layer.succeed(Instance.Service, { provide: (session) => Effect.provide(map.get(session.location)) }),
        ),
      ]
      return map
    }),
  ),
  deps: [Global.node],
})

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Global.node, Database.node, LocationServiceMap.node]), [
    Global.node.replace(tempGlobalLayer),
    offlineModels,
    SessionExecution.node.replace(SessionExecution.noopLayer),
    LocationServiceMap.node.replace(instances),
  ]),
)

const at = <A, E, R>(directory: string, body: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const locations = yield* LocationServiceMap.Service
    return yield* Plugin.Service.pipe(
      Effect.flatMap((plugins) => plugins.awaitActivation),
      Effect.andThen(body),
      Effect.scoped,
      Effect.provide(locations.get(Location.Ref.make({ directory: AbsolutePath.make(directory) }))),
    )
  })

const client = Rpc.Service.pipe(Effect.map((rpc) => rpc.client(Relocation.Definition)))
const folder = tmpdirScoped().pipe(Effect.flatMap((made) => Effect.promise(() => fs.realpath(made.path))))
const repository = folder.pipe(Effect.tap((made) => Effect.promise(() => $`git init -q`.cwd(made).quiet())))
/** A data folder with a private file in it, and nothing scheduled. */
const data = Effect.gen(function* () {
  const global = yield* Global.Service
  yield* Effect.promise(() => fs.mkdir(global.data, { recursive: true }))
  yield* Effect.promise(() => fs.writeFile(path.join(global.data, "auth.json"), "secret", { mode: 0o600 }))
  return global
})

describe("RelocationPlugin", () => {
  it.live("schedules a move, says so, and takes it back", () =>
    Effect.gen(function* () {
      const global = yield* data
      const disk = yield* folder
      const target = path.join(disk, "opencode")
      yield* at(
        yield* repository,
        Effect.gen(function* () {
          const rpc = yield* client
          expect(yield* rpc.status({})).toMatchObject({ state: "none", usual: global.data, old: [] })
          expect(yield* rpc.plan({ target })).toMatchObject({ target, home: false, refusals: [] })
          expect(yield* rpc.schedule({ target })).toMatchObject({ state: "scheduled", target })
          expect(yield* rpc.schedule({ target: `${target}2` })).toMatchObject({ target: `${target}2` })
          expect((yield* rpc.cancel({})).state).toBe("none")
          expect(yield* Effect.promise(() => fs.readdir(disk))).toEqual([])
          expect(yield* Effect.promise(() => fs.readFile(path.join(global.data, "auth.json"), "utf8"))).toBe("secret")
        }),
      )
    }),
  )

  it.live("refuses a folder in an open project, in words for the person", () =>
    Effect.gen(function* () {
      yield* data
      const project = yield* repository
      yield* at(
        project,
        Effect.gen(function* () {
          const rpc = yield* client
          const target = path.join(project, "data")
          const plan = yield* rpc.plan({ target })
          expect(plan.refusals.map((item) => item.code)).toEqual(["project"])
          const error = yield* Effect.flip(rpc.schedule({ target }))
          expect(error).toMatchObject({ type: "invalid", message: plan.refusals[0]?.message })
          expect((yield* rpc.status({})).state).toBe("none")
        }),
      )
    }),
  )

  it.live("deletes an old copy only while the moved data is in use", () =>
    Effect.gen(function* () {
      const global = yield* data
      const target = path.join(yield* folder, "opencode")
      const store = RelocationRecord.make(global.state, yield* RelocationRecord.place(global.data))
      yield* at(
        yield* repository,
        Effect.gen(function* () {
          const rpc = yield* client
          yield* rpc.schedule({ target })
          yield* RelocationMove.atStart(global)
          const done = yield* rpc.status({})
          expect(done).toMatchObject({ state: "done", decided: "moved", current: target, target })
          const old = done.old[0]!.path
          expect(yield* Effect.flip(rpc.deleteOld({ path: target }))).toMatchObject({ type: "invalid" })

          // The link leads somewhere else, so the old copy may be the only one.
          const elsewhere = yield* folder
          yield* Effect.promise(() => fs.unlink(global.data))
          yield* Effect.promise(() => fs.symlink(elsewhere, global.data, "junction"))
          expect(yield* Effect.flip(rpc.deleteOld({ path: old }))).toMatchObject({ type: "invalid" })
          expect((yield* rpc.status({})).decided).toBe("link")
          expect(yield* Effect.promise(() => fs.readFile(path.join(old, "auth.json"), "utf8"))).toBe("secret")

          yield* Effect.promise(() => fs.unlink(global.data))
          yield* Effect.promise(() => fs.symlink(target, global.data, "junction"))
          expect((yield* rpc.deleteOld({ path: old })).old).toEqual([])
          expect(yield* gone(old)).toBe(true)
          expect(yield* Effect.promise(() => fs.readFile(path.join(global.data, "auth.json"), "utf8"))).toBe("secret")
          expect((yield* store.read).old).toEqual([])
        }),
      )
    }),
  )
})

const gone = (target: string) =>
  Effect.promise(() =>
    fs.lstat(target).then(
      () => false,
      () => true,
    ),
  )
