export * as WorkbenchPlugin from "./workbench.js"

import { define } from "@opencode/plugin/effect/plugin"
import { Reference } from "@opencode/schema/reference"
import { AbsolutePath } from "@opencode/schema/schema"
import { Workbench } from "@opencode/schema/workbench"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { AppProcess } from "@opencode/util/process"
import { and, eq, isNull } from "drizzle-orm"
import { Effect, Schema, Semaphore, Stream } from "effect"
import { isDeepStrictEqual } from "node:util"
import path from "path"
import { Agent } from "../agent.js"
import { Bus } from "../bus.js"
import { Config } from "../config.js"
import { Database } from "../database/database.js"
import { Environment } from "../environment/index.js"
import { Watcher } from "../filesystem/watcher.js"
import { InstructionDiscovery } from "../instruction-discovery.js"
import { Location } from "../location.js"
import { Model } from "../model.js"
import { Project } from "../project.js"
import { ProjectSchema } from "../project/schema.js"
import { ProjectTable } from "../project/sql.js"
import { Session } from "../session.js"
import { SessionInstructions } from "../session/instructions.js"
import { SessionTable } from "../session/sql.js"
import { SubagentDepth } from "../session/subagent-depth.js"
import { Skill } from "../skill.js"
import { WorkbenchComputer } from "../workbench/computer.js"
import { WorkbenchSkills } from "../workbench/skills.js"
import { WorkbenchStore } from "../workbench/store.js"
import { WorkbenchTemplates } from "../workbench/templates.js"
import { WorkbenchVariables } from "../workbench/variables.js"

/**
 * The settings a person edits in the desktop app that the server keeps and applies: personal instructions, skills,
 * environment variables, literature databases, paper templates, project defaults and sub-agent depth. It serves them
 * over the `opencode.workbench` RPC. Every open project watches the kept files, so a change made in one window, or by
 * hand, reaches the others.
 */

const ALL_DATABASES = Workbench.Database.literals
/** The research tools read this too; a server started with it searches one database whatever the settings say. */
const PINNED = "OPENCODE_RESEARCH_SEARCH"

const refOf = (choice: WorkbenchStore.Choice) => {
  if (choice.model === undefined) return undefined
  const slash = choice.model.indexOf("/")
  return Model.Ref.make({
    providerID: Model.Ref.fields.providerID.make(choice.model.slice(0, slash)),
    id: Model.ID.make(choice.model.slice(slash + 1)),
    ...(choice.effort === undefined ? {} : { variant: Model.VariantID.make(choice.effort) }),
  })
}

const isRef = (value: string) => value.indexOf("/") > 0 && !value.endsWith("/")

export const Plugin = define({
  id: "opencode.workbench",
  effect: Effect.fn("WorkbenchPlugin")(function* (ctx) {
    const agents = yield* Agent.Service
    const bus = yield* Bus.Service
    const config = yield* Config.Service
    const { db } = yield* Database.Service
    const environment = yield* Environment.Service
    const fs = yield* FSUtil.Service
    const global = yield* Global.Service
    const instructions = yield* InstructionDiscovery.Service
    const location = yield* Location.Service
    const models = yield* Model.Service
    const processes = yield* AppProcess.Service
    const registry = yield* Skill.Service
    const sessions = yield* Session.Service
    const watcher = yield* Watcher.Service

    const projectID = location.project.id
    const store = WorkbenchStore.make(fs, global.data)
    const skills = WorkbenchSkills.make(fs, store, global.config)
    const templates = WorkbenchTemplates.make(fs, store)
    const computer = WorkbenchComputer.make(fs, processes.run)
    const withFiles = Effect.provideService(FSUtil.Service, fs)

    // ── What this project's agents get ───────────────────────────────────────────────────────────────────────────

    type Applied = {
      readonly choice: WorkbenchStore.Choice
      readonly unavailable: boolean
      readonly notes: string
      readonly templates: WorkbenchStore.Templates
    }
    const loaded: { current: Applied } = {
      current: { choice: {}, unavailable: false, notes: "", templates: [] },
    }
    const notesFile = store.notes(projectID)
    const lock = Semaphore.makeUnsafe(1)

    const load = Effect.gen(function* () {
      const settings = yield* store.settings.get
      const choice = settings.projects[projectID]?.defaults ?? {}
      const available = yield* models.available()
      return {
        choice,
        unavailable:
          choice.model !== undefined && !available.some((model) => `${model.providerID}/${model.id}` === choice.model),
        notes: (yield* fs.readFileStringSafe(notesFile).pipe(Effect.orDie)) ?? "",
        templates: yield* store.templates.get,
      } satisfies Applied
    })

    const refresh = Effect.fn("WorkbenchPlugin.refresh")(
      function* () {
        const before = loaded.current
        const next = yield* load
        loaded.current = next
        if (!isDeepStrictEqual([before.choice, before.unavailable], [next.choice, next.unavailable])) {
          yield* agents.reload()
          yield* models.reload()
        }
        if (before.notes !== next.notes) yield* instructions.reload()
        if (!isDeepStrictEqual(before.templates, next.templates)) yield* ctx.reference.reload()
      },
      (effect) =>
        lock.withPermit(effect).pipe(
          // A file broken by hand keeps the last good settings.
          Effect.catchCause((cause) => Effect.logWarning("failed to load workbench settings", { cause })),
        ),
    )

    yield* Effect.forEach([store.root, path.dirname(notesFile)], (directory) => fs.ensureDir(directory)).pipe(
      Effect.catchCause((cause) => Effect.logWarning("failed to prepare the workbench folder", { cause })),
    )
    const changes = yield* Effect.all([
      watcher.subscribe({
        path: store.root,
        type: "entries",
        names: [WorkbenchStore.SETTINGS, WorkbenchStore.TEMPLATES],
      }),
      watcher.subscribe({ path: path.dirname(notesFile), type: "entries", names: [path.basename(notesFile)] }),
    ])
    yield* Stream.mergeAll(changes, { concurrency: "unbounded" }).pipe(
      Stream.debounce("100 millis"),
      Stream.runForEach(refresh),
      Effect.forkScoped({ startImmediately: true }),
    )
    // A model can appear once its provider connects, or go away.
    yield* ctx.event
      .subscribe({ types: ["model.updated"] })
      .pipe(Stream.runForEach(refresh), Effect.forkScoped({ startImmediately: true }))
    yield* refresh()

    // What each field would be without the project's choice, seen just before it is applied.
    const inherited: { agent?: Agent.ID; models: Map<string, Model.Ref | undefined>; model?: string } = {
      models: new Map(),
    }
    yield* agents.transform((editor) => {
      const { choice, unavailable } = loaded.current
      const primary = editor.list().filter((agent) => agent.mode !== "subagent" && !agent.hidden)
      inherited.agent = editor.selected()
      inherited.models = new Map(primary.map((agent) => [agent.id, agent.model && { ...agent.model }]))
      if (choice.agent !== undefined && primary.some((agent) => agent.id === choice.agent))
        editor.default(Agent.ID.make(choice.agent))
      const ref = refOf(choice)
      if (ref === undefined || unavailable) return
      // An agent's own model wins over the default model, so the choice goes on every agent a chat can start with.
      // Agents they send keep their own.
      for (const agent of primary)
        if (agent.mode === "primary" || agent.id === choice.agent)
          editor.update(agent.id, (current) => void (current.model = ref))
    })
    yield* models.transform((editor) => {
      const { choice, unavailable } = loaded.current
      const current = editor.default.get()
      inherited.model = current && `${current.providerID}/${current.modelID}`
      const ref = refOf(choice)
      if (ref !== undefined && !unavailable) editor.default.set(ref.providerID, ref.id)
    })
    yield* instructions.transform((editor) => {
      const { notes } = loaded.current
      if (notes.trim() !== "") editor.add(new InstructionDiscovery.File({ path: notesFile, content: notes }))
    })
    yield* ctx.reference.transform((editor) => {
      for (const entry of loaded.current.templates)
        editor.add(
          `template-${entry.id}`,
          Reference.LocalSource.make({
            type: "local",
            path: AbsolutePath.make(store.template(entry.id)),
            description: WorkbenchTemplates.guidance(entry),
          }),
        )
    })

    // Only commands on this computer get the variables: a remote machine would receive the secrets.
    if (environment.local)
      yield* ctx.shell.hook("create.before", (event) =>
        store.variables.get.pipe(
          Effect.map((variables) => void Object.assign(event.env, WorkbenchVariables.applied(variables, projectID))),
          Effect.catchCause((cause) => Effect.logWarning("failed to read environment variables", { cause })),
        ),
      )

    // ── The settings, for the app ────────────────────────────────────────────────────────────────────────────────

    const globalFile = path.join(global.config, "AGENTS.md")
    const fileOf = (scope: Workbench.Scope) => (scope === "global" ? globalFile : notesFile)

    const readInstructions = Effect.fnUntraced(function* (scope: Workbench.Scope) {
      const file = fileOf(scope)
      const text = yield* fs.readFileStringSafe(file).pipe(Effect.orDie)
      const other = path.join(global.home, ".claude", "CLAUDE.md")
      const replaces =
        scope === "global" && text === undefined && instructions.claude && (yield* fs.isFile(other)) ? other : undefined
      return {
        scope,
        path: file,
        text: text ?? "",
        version: WorkbenchSkills.versionOf(text),
        bytes: Buffer.byteLength(text ?? ""),
        tokens: Math.ceil((text ?? "").length / 4),
        limit: SessionInstructions.MAX_BYTES,
        ...(replaces === undefined ? {} : { replaces }),
      } satisfies Workbench.Instructions
    })

    const pinned = () => {
      const value = process.env[PINNED]?.trim().toLowerCase()
      return Schema.is(Workbench.Database)(value) ? value : undefined
    }
    const databases = Effect.gen(function* () {
      const settings = yield* store.settings.get
      const all = settings.databases ?? ALL_DATABASES
      const project = settings.projects[projectID]?.databases
      const only = pinned()
      return {
        global: all,
        ...(project === undefined ? {} : { project }),
        active: only === undefined ? (project ?? all) : [only],
        ...(only === undefined ? {} : { pinned: only }),
      } satisfies Workbench.Databases
    })

    const updateProject = (change: (current: WorkbenchStore.Settings["projects"][string]) => object) =>
      store.settings.update((settings) => {
        const next = change(settings.projects[projectID] ?? {})
        return Effect.succeed({
          ...settings,
          projects:
            Object.keys(next).length === 0
              ? WorkbenchStore.without(settings.projects, projectID)
              : { ...settings.projects, [projectID]: next },
        })
      })

    const defaults = Effect.gen(function* () {
      const { choice, unavailable } = loaded.current
      const agent = choice.agent !== undefined && inherited.models.has(choice.agent) ? choice.agent : inherited.agent
      const available = new Set((yield* models.available()).map((model) => `${model.providerID}/${model.id}`))
      const ref = agent === undefined ? undefined : inherited.models.get(agent)
      const own = ref && `${ref.providerID}/${ref.id}`
      // A model whose provider is not connected cannot start a chat, so it is not shown.
      const model = [own, inherited.model].find((item) => item !== undefined && available.has(item))
      return {
        projectID,
        own: choice,
        inherited: {
          ...(model === undefined ? {} : { model }),
          ...(model !== undefined && model === own && ref?.variant !== undefined ? { effort: ref.variant } : {}),
          ...(inherited.agent === undefined ? {} : { agent: inherited.agent }),
        },
        unavailable,
      } satisfies Workbench.Defaults
    })

    const removable = projectID !== Project.ID.global && !projectID.startsWith("scratch-")
    const roots = db
      .select({ id: SessionTable.id })
      .from(SessionTable)
      .where(and(eq(SessionTable.project_id, projectID), isNull(SessionTable.parent_id)))
      .all()
      .pipe(Effect.orDie)

    const nesting = Effect.gen(function* () {
      const set = (yield* config.entries()).findLast(
        (entry) => entry.type === "document" && entry.info.experimental?.subagent_depth !== undefined,
      )
      const file = set?.type === "document" ? set.path : undefined
      return {
        depth: yield* SubagentDepth.limit(config),
        default: SubagentDepth.DEFAULT,
        ...(file === undefined || FSUtil.contains(global.config, file) ? {} : { overriddenBy: file }),
      }
    })

    const summary = (skill: Skill.Info) => ({
      id: skill.id,
      name: skill.name,
      ...(skill.description === undefined ? {} : { description: skill.description }),
      ...(Skill.isUri(skill.path) ? {} : { path: skill.path }),
    })
    const sourceOf = (skill: Skill.Info) => {
      // A skill without a file comes with the app, unless a connected server lists it.
      if (Skill.isUri(skill.path)) return skill.content === "" ? ("shared" as const) : ("builtin" as const)
      return FSUtil.contains(location.project.directory, skill.path) ? ("project" as const) : ("shared" as const)
    }

    yield* ctx.rpc
      .register(Workbench.Definition, {
        instructions: ({ scope }) => readInstructions(scope),
        saveInstructions: Effect.fnUntraced(function* (input, call) {
          const current = yield* readInstructions(input.scope)
          if (current.version !== input.version)
            return yield* Effect.fail(call.error("conflict", "The file changed since you opened it.", {}))
          if (Buffer.byteLength(input.text) > current.limit)
            return yield* Effect.fail(call.error("invalid", "The text is too long for agents to read.", {}))
          // Without a file, agents fall back to what they read before; an empty one would hide it.
          yield* (
            input.text.trim() === ""
              ? fs.remove(current.path, { force: true })
              : fs.writeWithDirs(current.path, input.text)
          ).pipe(Effect.orDie)
          yield* refresh()
          return yield* readInstructions(input.scope)
        }),

        skills: Effect.fnUntraced(function* () {
          const personal = (yield* skills.personal).map((item) => item.skill)
          const own = new Set(personal.map((skill) => skill.path))
          // The registry drops a removed skill a moment after its file goes, so its own files are read from disk only.
          const others = (yield* registry.list()).filter((skill) => !own.has(skill.path) && !skills.owns(skill.path))
          return {
            skills: [
              ...[...new Map(personal.map((skill) => [skill.id, skill])).values()].map((skill) => ({
                ...summary(skill),
                source: "personal" as const,
              })),
              ...others.map((skill) => ({ ...summary(skill), source: sourceOf(skill) })),
            ].toSorted((a, b) => a.name.localeCompare(b.name)),
            removed: yield* skills.removed,
            directory: skills.directory,
          }
        }, withFiles),
        skill: ({ id }, call) =>
          skills.get(id).pipe(
            withFiles,
            Effect.mapError((error) => call.error("not_found", error.message, {})),
          ),
        saveSkill: (input, call) =>
          registry.list().pipe(
            Effect.flatMap((all) =>
              skills.save(input, (id) => all.some((skill) => skill.id === id && !skills.owns(skill.path))),
            ),
            withFiles,
            Effect.mapError((error) => call.error(error.type, error.message, {})),
          ),
        removeSkill: ({ id }, call) =>
          skills.remove(id).pipe(
            withFiles,
            Effect.mapError((error) => call.error("not_found", error.message, {})),
          ),
        restoreSkill: ({ key }, call) =>
          skills.restore(key).pipe(
            withFiles,
            Effect.mapError((error) =>
              call.error(error.type === "not_found" ? "not_found" : "invalid", error.message, {}),
            ),
          ),

        variables: () =>
          store.variables.get.pipe(
            Effect.map((all) => {
              const project = all.projects[projectID] ?? {}
              return {
                global: WorkbenchVariables.list(all.global, project),
                project: WorkbenchVariables.list(project, {}),
              }
            }),
          ),
        saveVariable: Effect.fnUntraced(function* (input, call) {
          const refused =
            WorkbenchVariables.refuseName(input.name) ??
            (input.value === undefined ? undefined : WorkbenchVariables.refuseValue(input.value))
          if (refused !== undefined) return yield* Effect.fail(call.error("invalid", refused, {}))
          const next = yield* store.variables.update((all) => {
            const values = input.scope === "global" ? all.global : (all.projects[projectID] ?? {})
            const existing = Object.hasOwn(values, input.name) ? values[input.name] : undefined
            const value = input.value ?? existing?.value
            if (value === undefined) return Effect.fail(call.error("invalid", "Enter a value.", {}))
            // Showing a saved secret would hand it to anyone at the screen, so it has to be typed again.
            if (input.value === undefined && existing?.secret === true && !input.secret)
              return Effect.fail(call.error("invalid", "Enter the value again to stop hiding it.", {}))
            const saved = { ...values, [input.name]: { value, secret: input.secret } }
            return Effect.succeed(
              input.scope === "global"
                ? { ...all, global: saved }
                : { ...all, projects: { ...all.projects, [projectID]: saved } },
            )
          })
          const project = next.projects[projectID] ?? {}
          return WorkbenchVariables.info(
            input.name,
            (input.scope === "global" ? next.global : project)[input.name]!,
            input.scope === "global" && Object.hasOwn(project, input.name),
          )
        }),
        removeVariable: Effect.fnUntraced(function* (input, call) {
          yield* store.variables.update((all) => {
            const values = input.scope === "global" ? all.global : (all.projects[projectID] ?? {})
            if (!Object.hasOwn(values, input.name))
              return Effect.fail(call.error("not_found", "This variable is no longer there.", {}))
            const left = WorkbenchStore.without(values, input.name)
            return Effect.succeed(
              input.scope === "global"
                ? { ...all, global: left }
                : { ...all, projects: { ...all.projects, [projectID]: left } },
            )
          })
          return {}
        }),

        databases: () => databases,
        saveDatabases: Effect.fnUntraced(function* (input, call) {
          if (input.enabled?.length === 0)
            return yield* Effect.fail(call.error("invalid", "Keep at least one database on.", {}))
          const enabled = input.enabled && ALL_DATABASES.filter((item) => input.enabled!.includes(item))
          if (input.scope === "global")
            yield* store.settings.update(({ databases: _, ...settings }) =>
              Effect.succeed(enabled === undefined ? settings : { ...settings, databases: enabled }),
            )
          else
            yield* updateProject(({ databases: _, ...project }) =>
              enabled === undefined ? project : { ...project, databases: enabled },
            )
          return yield* databases
        }),

        templates: () => templates.list.pipe(Effect.map((list) => ({ templates: list }))),
        addTemplate: Effect.fnUntraced(function* (input, call) {
          const added = yield* templates
            .add(input.path, input.name)
            .pipe(Effect.mapError((message) => call.error("invalid", message, {})))
          yield* refresh()
          return added
        }),
        updateTemplate: Effect.fnUntraced(function* ({ id, ...change }, call) {
          const updated = yield* templates
            .update(id, change)
            .pipe(Effect.mapError((message) => call.error("invalid", message, {})))
          if (updated === undefined)
            return yield* Effect.fail(call.error("not_found", "This template is no longer there.", {}))
          yield* refresh()
          return updated
        }),
        removeTemplate: Effect.fnUntraced(function* ({ id }, call) {
          if (!(yield* templates.remove(id)))
            return yield* Effect.fail(call.error("not_found", "This template is no longer there.", {}))
          yield* refresh()
          return {}
        }),

        defaults: () => defaults,
        saveDefaults: Effect.fnUntraced(function* (input, call) {
          const invalid = (message: string) => Effect.fail(call.error("invalid", message, {}))
          const kept = loaded.current.choice
          if (input.effort !== undefined && input.model === undefined) return yield* invalid("Choose a model first.")
          // A model whose provider is offline stays as it was saved; only a new choice must be available.
          if (input.model !== undefined && (input.model !== kept.model || input.effort !== kept.effort)) {
            const model = isRef(input.model)
              ? (yield* models.available()).find((item) => `${item.providerID}/${item.id}` === input.model)
              : undefined
            if (model === undefined) return yield* invalid("This model is not available.")
            if (input.effort !== undefined && !model.variants.some((variant) => variant.id === input.effort))
              return yield* invalid("This model does not have that effort level.")
          }
          if (input.agent !== undefined && input.agent !== kept.agent && !inherited.models.has(input.agent))
            return yield* invalid("This agent cannot start a chat.")
          yield* updateProject(({ defaults: _, ...project }) =>
            Object.values(input).every((value) => value === undefined) ? project : { ...project, defaults: input },
          )
          yield* refresh()
          return yield* defaults
        }),

        removal: Effect.fnUntraced(function* () {
          const chats = yield* roots
          const active = yield* sessions.active
          return {
            projectID,
            directory: location.project.canonical,
            chats: chats.length,
            running: chats.filter((chat) => active.has(chat.id)).length,
            removable,
          }
        }),
        removeProject: Effect.fnUntraced(function* (input, call) {
          // The id is the one the person confirmed; a folder can have become part of another project since.
          if (input.projectID !== projectID || !removable)
            return yield* Effect.fail(call.error("invalid", "This project cannot be removed.", {}))
          const chats = yield* roots
          yield* Effect.forEach(chats, (chat) => sessions.remove(chat.id).pipe(Effect.ignore), { discard: true })
          yield* updateProject(() => ({}))
          yield* store.variables.update((all) =>
            Effect.succeed({ ...all, projects: WorkbenchStore.without(all.projects, projectID) }),
          )
          yield* fs.remove(notesFile, { force: true }).pipe(Effect.orDie)
          yield* refresh()
          const row = yield* db
            .update(ProjectTable)
            .set({ name: null, icon_url_override: null, icon_color: null, commands: null, time_archived: Date.now() })
            .where(eq(ProjectTable.id, projectID))
            .returning()
            .get()
            .pipe(Effect.orDie)
          if (row !== undefined)
            yield* bus.publish(ProjectSchema.Event.Updated, {
              id: row.id,
              canonical: row.worktree,
              vcs: row.vcs ?? undefined,
              time: {
                created: row.time_created,
                updated: row.time_updated,
                active: row.time_active,
                archived: row.time_archived ?? undefined,
              },
              sandboxes: row.sandboxes,
            })
          return { chats: chats.length }
        }),

        nesting: () => nesting,
        saveNesting: Effect.fnUntraced(function* (input, call) {
          if (config.update === undefined)
            return yield* Effect.fail(call.error("invalid", "This server's settings cannot be changed.", {}))
          yield* config
            .update({
              experimental: { subagent_depth: input.depth === SubagentDepth.DEFAULT ? null : input.depth },
            })
            .pipe(Effect.orDie)
          return yield* nesting
        }),

        storage: () =>
          computer.storage([
            { id: "data", path: global.data },
            { id: "config", path: global.config },
            { id: "cache", path: global.cache },
            { id: "state", path: global.state },
          ]),
        computer: () => computer.computer,
      })
      .pipe(Effect.orDie)
  }),
})
