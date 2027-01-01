import { $ } from "bun"
import { describe, expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { deflateRawSync } from "node:zlib"
import { Duration, Effect, Exit, Layer, Scope, Stream } from "effect"
import { Agent } from "@opencode/core/agent"
import { App } from "@opencode/core/app"
import { ConfigPluginSource } from "@opencode/core/config/plugin/source"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Instance } from "@opencode/core/instance"
import { InstructionDiscovery } from "@opencode/core/instruction-discovery"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-services"
import { KV } from "@opencode/core/kv"
import { Model } from "@opencode/core/model"
import { Plugin } from "@opencode/core/plugin"
import { SdkPlugins } from "@opencode/core/plugin/sdk"
import { ProjectTable } from "@opencode/core/project/sql"
import { Provider } from "@opencode/core/provider"
import { Reference } from "@opencode/core/reference"
import { Rpc } from "@opencode/core/rpc"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionStore } from "@opencode/core/session/store"
import { Shell } from "@opencode/core/shell"
import { Workbench } from "@opencode/schema/workbench"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { Npm } from "@opencode/util/npm"
import { Bus } from "../../src/bus"
import { Database } from "../../src/database/database"
import { tempGlobalLayer } from "../fixture/global"
import { makeLocationServiceMap } from "../fixture/location-service-map"
import { offlineModels } from "../fixture/models"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"
import { waitUntil } from "../lib/eventually"

const unexpected = (pkg: string) =>
  Effect.fail(new Npm.InstallFailedError({ add: [pkg], dir: "", cause: new Error(`Unexpected Npm call: ${pkg}`) }))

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
        Npm.node.replace(
          Layer.succeed(
            Npm.Service,
            Npm.Service.of({
              add: unexpected,
              resolve: (name) => Effect.succeed({ directory: "", name }),
              check: () => Effect.succeed(false),
              update: unexpected,
              follows: () => Effect.succeed(false),
              reject: () => Effect.succeed(false),
              which: () => Effect.undefined,
            }),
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
  AppNodeBuilder.build(
    LayerNode.group([
      Global.node,
      Database.node,
      Bus.node,
      KV.node,
      Session.node,
      SessionStore.node,
      SdkPlugins.node,
      LocationServiceMap.node,
    ]),
    [
      Global.node.replace(tempGlobalLayer),
      offlineModels,
      SessionExecution.node.replace(SessionExecution.noopLayer),
      LocationServiceMap.node.replace(instances),
    ],
  ),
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

const repository = tmpdirScoped().pipe(
  Effect.tap((project) => Effect.promise(() => $`git init -q`.cwd(project.path).quiet())),
)
const workbench = Rpc.Service.pipe(Effect.map((rpc) => rpc.client(Workbench.Definition)))
const type = (error: unknown) => (error as { readonly type?: string }).type
const read = (file: string) => Effect.promise(() => fs.readFile(file, "utf8"))

describe("WorkbenchPlugin", () => {
  it.live("saves instructions agents read, and refuses to overwrite a change it has not shown", () =>
    Effect.gen(function* () {
      const project = yield* repository
      const global = yield* Global.Service
      yield* at(
        project.path,
        Effect.gen(function* () {
          const api = yield* workbench
          const empty = yield* api.instructions({ scope: "project" })
          expect(empty.text).toBe("")
          const saved = yield* api.saveInstructions({ scope: "project", text: "Cite DOIs.", version: empty.version })
          expect(saved.path.startsWith(global.data)).toBe(true)
          expect(saved.tokens).toBe(3)
          const files = yield* (yield* InstructionDiscovery.Service).list()
          expect(Array.isArray(files) && files.some((file) => file.content === "Cite DOIs.")).toBe(true)

          const stale = yield* api
            .saveInstructions({ scope: "project", text: "Other.", version: empty.version })
            .pipe(Effect.flip)
          expect(type(stale)).toBe("conflict")
          expect(yield* read(saved.path)).toBe("Cite DOIs.")

          const shared = yield* api.instructions({ scope: "global" })
          expect(shared.path).toBe(path.join(global.config, "AGENTS.md"))
          const long = yield* api
            .saveInstructions({ scope: "global", text: "x".repeat(shared.limit + 1), version: shared.version })
            .pipe(Effect.flip)
          expect(type(long)).toBe("invalid")
        }),
      )
      // The project's own folder holds nothing new.
      expect(yield* Effect.promise(() => fs.readdir(project.path))).not.toContain("AGENTS.md")
    }),
  )

  it.live("adds, edits, removes and restores a skill, keeping header fields it does not show", () =>
    Effect.gen(function* () {
      const project = yield* repository
      const global = yield* Global.Service
      yield* at(
        project.path,
        Effect.gen(function* () {
          const api = yield* workbench
          const input = {
            id: "effect-sizes",
            name: "Effect sizes",
            description: "Use for effect sizes.",
            body: "Report d.",
          }
          expect(type(yield* api.saveSkill({ ...input, id: "../out" }).pipe(Effect.flip))).toBe("invalid")
          expect(type(yield* api.saveSkill({ ...input, description: " " }).pipe(Effect.flip))).toBe("invalid")
          yield* api.saveSkill(input)
          expect(type(yield* api.saveSkill(input).pipe(Effect.flip))).toBe("invalid")

          const file = path.join(global.config, "skills", "effect-sizes", "SKILL.md")
          yield* Effect.promise(async () =>
            fs.writeFile(file, (await fs.readFile(file, "utf8")).replace("---\n", "---\nlicense: MIT\n")),
          )
          const opened = yield* api.skill({ id: input.id })
          yield* api.saveSkill({ ...opened, body: "Report d and its interval." })
          expect(yield* read(file)).toContain("license: MIT")
          expect(yield* read(file)).toContain("Report d and its interval.")
          expect(type(yield* api.saveSkill({ ...opened, body: "Old." }).pipe(Effect.flip))).toBe("conflict")

          const gone = yield* api.removeSkill({ id: input.id })
          const after = yield* api.skills({})
          expect(after.skills.some((skill) => skill.id === input.id)).toBe(false)
          expect(after.removed.map((entry) => entry.key)).toEqual([gone.key])
          expect(yield* api.restoreSkill({ key: gone.key })).toEqual({ id: input.id })
          const back = yield* api.skills({})
          expect(back.skills.find((skill) => skill.id === input.id)?.source).toBe("personal")
          expect(back.removed).toEqual([])
          expect(type(yield* api.restoreSkill({ key: "../../etc" }).pipe(Effect.flip))).toBe("not_found")
        }),
      )
    }),
  )

  it.live("gives commands the variables, the project's over the global ones, and never sends a secret back", () =>
    Effect.gen(function* () {
      const project = yield* repository
      const other = yield* repository
      const global = yield* Global.Service
      const run = (command: string) =>
        Effect.gen(function* () {
          const shell = yield* Shell.Service
          const started = yield* shell.create({ command })
          yield* shell.wait(started.id)
          return (yield* shell.output(started.id)).output.trim()
        })
      yield* at(
        project.path,
        Effect.gen(function* () {
          const api = yield* workbench
          yield* api.saveVariable({ scope: "global", name: "CORPUS", value: "all", secret: false })
          yield* api.saveVariable({ scope: "project", name: "CORPUS", value: "trials", secret: false })
          const secret = yield* api.saveVariable({
            scope: "global",
            name: "API_KEY",
            value: "abcdefgh1",
            secret: false,
          })
          expect(secret.exposed).toBe(true)
          const hidden = yield* api.saveVariable({ scope: "global", name: "API_KEY", secret: true })
          expect(hidden).toEqual({ name: "API_KEY", secret: true, exposed: false, overridden: false })
          expect(
            type(yield* api.saveVariable({ scope: "global", name: "API_KEY", secret: false }).pipe(Effect.flip)),
          ).toBe("invalid")
          for (const name of ["PATH", "ld_preload", "NODE_OPTIONS", "1A", "A-B"])
            expect(
              type(yield* api.saveVariable({ scope: "global", name, value: "x", secret: false }).pipe(Effect.flip)),
            ).toBe("invalid")
          const listed = yield* api.variables({})
          expect(JSON.stringify(listed)).not.toContain("abcdefgh1")
          expect(listed.global.find((item) => item.name === "CORPUS")?.overridden).toBe(true)
          expect(yield* run("echo $CORPUS-$API_KEY")).toBe("trials-abcdefgh1")
        }),
      )
      const mode = yield* Effect.promise(() => fs.stat(path.join(global.data, "workbench", "variables.json")))
      if (process.platform !== "win32") expect(mode.mode & 0o777).toBe(0o600)
      yield* at(
        other.path,
        Effect.gen(function* () {
          expect(yield* run("echo $CORPUS")).toBe("all")
        }),
      )
    }),
  )

  it.live("holds database choices globally and per project, and lets a pinned server ignore them", () =>
    Effect.gen(function* () {
      const project = yield* repository
      yield* at(
        project.path,
        Effect.gen(function* () {
          const api = yield* workbench
          expect((yield* api.databases({})).active).toHaveLength(5)
          yield* api.saveDatabases({ scope: "global", enabled: ["crossref", "openalex"] })
          yield* api.saveDatabases({ scope: "project", enabled: ["europepmc"] })
          expect(yield* api.databases({})).toEqual({
            global: ["openalex", "crossref"],
            project: ["europepmc"],
            active: ["europepmc"],
          })
          expect(type(yield* api.saveDatabases({ scope: "project", enabled: [] }).pipe(Effect.flip))).toBe("invalid")
          expect((yield* api.saveDatabases({ scope: "project" })).active).toEqual(["openalex", "crossref"])
          yield* Effect.acquireUseRelease(
            Effect.sync(() => void (process.env.OPENCODE_RESEARCH_SEARCH = "crossref")),
            () => api.databases({}).pipe(Effect.map((choice) => expect(choice.active).toEqual(["crossref"]))),
            () => Effect.sync(() => void delete process.env.OPENCODE_RESEARCH_SEARCH),
          )
        }),
      )
    }),
  )

  it.live("adds a zipped template, tells agents where it is, and removes it", () =>
    Effect.gen(function* () {
      const project = yield* repository
      const archive = path.join(project.path, "Journal of Tests.zip")
      yield* Effect.promise(() =>
        fs.writeFile(
          archive,
          zip({
            "journal/sections/intro.tex": "\\section{Introduction}",
            "journal/paper.tex": "% \\documentclass{old}\n\\documentclass{article}",
            "journal/extra.tex": "\\documentclass{letter}",
            "__MACOSX/journal/._paper.tex": "x",
          }),
        ),
      )
      yield* at(
        project.path,
        Effect.gen(function* () {
          const api = yield* workbench
          const references = yield* Reference.Service
          const added = yield* api.addTemplate({ path: archive })
          expect(added).toMatchObject({
            id: "journal-of-tests",
            name: "Journal of Tests",
            main: "paper.tex",
            mains: ["paper.tex", "extra.tex"],
            files: 3,
          })
          const told = (yield* references.list()).find((item) => item.name === "template-journal-of-tests")
          expect(told?.path).toBe(AbsolutePath.make(added.path))
          expect(told?.description).toContain("paper.tex")
          expect((yield* api.updateTemplate({ id: added.id, main: "extra.tex" })).main).toBe("extra.tex")
          expect(type(yield* api.updateTemplate({ id: added.id, main: "../../x.tex" }).pipe(Effect.flip))).toBe(
            "invalid",
          )
          expect((yield* api.addTemplate({ path: archive })).id).toBe("journal-of-tests-2")
          yield* api.removeTemplate({ id: added.id })
          expect((yield* api.templates({})).templates.map((item) => item.id)).toEqual(["journal-of-tests-2"])
          expect((yield* references.list()).some((item) => item.name === "template-journal-of-tests")).toBe(false)
          expect(type(yield* api.addTemplate({ path: path.join(project.path, "none.zip") }).pipe(Effect.flip))).toBe(
            "invalid",
          )
        }),
      )
    }),
  )

  it.live("starts chats with the project's agent, and goes back to the inherited one", () =>
    Effect.gen(function* () {
      const project = yield* repository
      yield* at(
        project.path,
        Effect.gen(function* () {
          const api = yield* workbench
          const agents = yield* Agent.Service
          const before = yield* api.defaults({})
          expect(before.own).toEqual({})
          const chosen = (yield* agents.list()).find(
            (agent) => agent.mode === "primary" && !agent.hidden && agent.id !== before.inherited.agent,
          )!
          const saved = yield* api.saveDefaults({ agent: chosen.id })
          expect(saved.own).toEqual({ agent: chosen.id })
          expect(saved.inherited.agent).toBe(before.inherited.agent)
          expect((yield* agents.resolve())?.id).toBe(chosen.id)
          expect(type(yield* api.saveDefaults({ agent: "nobody" }).pipe(Effect.flip))).toBe("invalid")
          expect(type(yield* api.saveDefaults({ model: "nowhere/none" }).pipe(Effect.flip))).toBe("invalid")
          expect(type(yield* api.saveDefaults({ effort: "high" }).pipe(Effect.flip))).toBe("invalid")
          yield* api.saveDefaults({})
          expect((yield* agents.resolve())?.id).toBe(Agent.ID.make(before.inherited.agent!))
        }),
      )
    }),
  )

  it.live("runs each type of agent on the project's model for it, and on its chat's model without one", () =>
    Effect.gen(function* () {
      const project = yield* repository
      yield* at(
        project.path,
        Effect.gen(function* () {
          const api = yield* workbench
          const agents = yield* Agent.Service
          const providers = yield* Provider.Service
          const provider = Provider.ID.make("fixture")
          const connected = yield* Scope.make()
          yield* providers
            .transform((editor) => {
              for (const id of ["lead", "small"])
                editor.models.update(provider, Model.ID.make(id), (model) => {
                  model.variants = [{ id: Model.VariantID.make("high") }]
                })
            })
            .pipe(Scope.provide(connected))
          const model = (id: string) => agents.get(Agent.ID.make(id)).pipe(Effect.map((agent) => agent?.model))
          const ref = (id: string, effort?: string) =>
            Model.Ref.make({
              providerID: provider,
              id: Model.ID.make(id),
              ...(effort === undefined ? {} : { variant: Model.VariantID.make(effort) }),
            })
          const before = yield* api.defaults({})
          const lead = before.inherited.agent!
          const plan = yield* model("plan")
          const explore = yield* model("explore")
          expect(before.agents.map((agent) => agent.id)).toEqual(expect.arrayContaining(["general", "explore", "plan"]))
          expect(before.agents.map((agent) => agent.id)).not.toContain(lead)
          expect(before.agents.some((agent) => agent.unavailable)).toBe(false)

          const saved = yield* api.saveDefaults({
            model: "fixture/lead",
            agents: { general: { model: "fixture/small", effort: "high" }, [lead]: { model: "fixture/small" } },
          })
          expect(saved.own.agents?.general).toEqual({ model: "fixture/small", effort: "high" })
          expect(yield* model("general")).toEqual(ref("small", "high"))
          // The agent that leads the chats takes the project's model, whatever is saved for it.
          expect(yield* model(lead)).toEqual(ref("lead"))
          // The rest keep what they had, so a change of model in the chat reaches them.
          expect(yield* model("plan")).toEqual(plan)
          expect(yield* model("explore")).toEqual(explore)

          const refused = (agents: Record<string, Workbench.AgentModel>) =>
            api.saveDefaults({ agents }).pipe(Effect.flip, Effect.map(type))
          expect(yield* refused({ explore: { model: "nowhere/none" } })).toBe("invalid")
          expect(yield* refused({ explore: { model: "fixture/small", effort: "extreme" } })).toBe("invalid")
          expect(yield* refused({ nobody: { model: "fixture/small" } })).toBe("invalid")

          yield* Scope.close(connected, Exit.void)
          yield* waitUntil(
            api
              .defaults({})
              .pipe(Effect.map((value) => value.agents.find((agent) => agent.id === "general")?.unavailable === true)),
          )
          expect((yield* model("general"))?.providerID).not.toBe(provider)
          // What was saved for a model that is away can be kept, and saved with other changes.
          const kept = (yield* api.defaults({})).own
          expect((yield* api.saveDefaults(kept)).own).toEqual(kept)
          yield* api.saveDefaults({ agents: {} })
          expect((yield* api.defaults({})).own).toEqual({})
        }),
      )
    }),
  )

  it.live("removes a project's chats and settings, and leaves its folder alone", () =>
    Effect.gen(function* () {
      const project = yield* repository
      yield* Effect.promise(() => fs.writeFile(path.join(project.path, "notes.md"), "kept"))
      const removed = yield* at(
        project.path,
        Effect.gen(function* () {
          const api = yield* workbench
          const sessions = yield* Session.Service
          const location = Location.Ref.make({ directory: AbsolutePath.make(project.path) })
          const session = yield* sessions.create({ location })
          yield* api.saveVariable({ scope: "project", name: "CORPUS", value: "trials", secret: false })
          const plan = yield* api.removal({})
          expect(plan).toMatchObject({ chats: 1, running: 0, removable: true, directory: project.path })
          expect(type(yield* api.removeProject({ projectID: "another" }).pipe(Effect.flip))).toBe("invalid")
          expect(yield* api.removeProject({ projectID: plan.projectID })).toEqual({ chats: 1 })
          expect((yield* api.variables({})).project).toEqual([])
          expect(yield* (yield* SessionStore.Service).get(session.id)).toBeUndefined()
          return plan.projectID
        }),
      )
      const { db } = yield* Database.Service
      const rows = yield* db.select().from(ProjectTable).all()
      expect(rows.find((row) => row.id === removed)?.time_archived).not.toBeNull()
      expect(yield* read(path.join(project.path, "notes.md"))).toBe("kept")
    }),
  )

  it.live("sets how deep agents start agents, and reports the computer and its folders", () =>
    Effect.gen(function* () {
      const project = yield* repository
      const global = yield* Global.Service
      yield* at(
        project.path,
        Effect.gen(function* () {
          const api = yield* workbench
          expect(yield* api.nesting({})).toEqual({ depth: 2, default: 2 })
          // These locations read no config files, so the saved file is what shows the change.
          yield* api.saveNesting({ depth: 0 })
          expect(yield* read(path.join(global.config, "opencode.jsonc"))).toContain('"subagent_depth": 0')
          yield* api.saveNesting({ depth: 2 })
          expect(yield* read(path.join(global.config, "opencode.jsonc"))).not.toContain("subagent_depth")
          expect((yield* api.computer({})).memory).toBeGreaterThan(0)
          const storage = yield* api.storage({})
          expect(storage.folders.map((folder) => folder.id)).toEqual(["data", "config", "cache", "state"])
          expect(storage.total).toBeGreaterThanOrEqual(storage.free)
        }),
      )
    }),
  )
})

/** A ZIP archive of `files`, deflated. */
function zip(files: Record<string, string>) {
  const parts = Object.entries(files).reduce<{ locals: Buffer[]; entries: Buffer[]; offset: number }>(
    (all, [name, text]) => {
      const data = deflateRawSync(Buffer.from(text))
      const local = Buffer.alloc(30)
      local.writeUInt32LE(0x04034b50, 0)
      local.writeUInt16LE(8, 8)
      local.writeUInt32LE(data.length, 18)
      local.writeUInt16LE(Buffer.byteLength(name), 26)
      const entry = Buffer.alloc(46)
      entry.writeUInt32LE(0x02014b50, 0)
      entry.writeUInt16LE(8, 10)
      entry.writeUInt32LE(data.length, 20)
      entry.writeUInt16LE(Buffer.byteLength(name), 28)
      entry.writeUInt32LE(all.offset, 42)
      return {
        locals: [...all.locals, local, Buffer.from(name), data],
        entries: [...all.entries, entry, Buffer.from(name)],
        offset: all.offset + 30 + Buffer.byteLength(name) + data.length,
      }
    },
    { locals: [], entries: [], offset: 0 },
  )
  const directory = Buffer.concat(parts.entries)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(Object.keys(files).length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(parts.offset, 16)
  return Buffer.concat([...parts.locals, directory, end])
}
