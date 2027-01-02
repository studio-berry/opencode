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
import { KV } from "@opencode/core/kv"
import { Plugin } from "@opencode/core/plugin"
import { SdkPlugins } from "@opencode/core/plugin/sdk"
import { PublishingGitHub } from "@opencode/core/publishing/github"
import { PublishingInspect } from "@opencode/core/publishing/inspect"
import { Rpc } from "@opencode/core/rpc"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionStore } from "@opencode/core/session/store"
import { Publishing } from "@opencode/schema/publishing"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { Npm } from "@opencode/util/npm"
import { Bus } from "../../src/bus"
import { Database } from "../../src/database/database"
import { withEnv } from "../fixture/env"
import { install } from "../fixture/gh"
import { git, initGit } from "../fixture/git"
import { tempGlobalLayer } from "../fixture/global"
import { makeLocationServiceMap } from "../fixture/location-service-map"
import { offlineModels } from "../fixture/models"
import { tmpdirScoped } from "../fixture/tmpdir"
import { eventually } from "../lib/eventually"
import { testEffect } from "../lib/effect"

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

const publishing = Rpc.Service.pipe(Effect.map((rpc) => rpc.client(Publishing.Definition)))
const type = (error: unknown) => (error as { readonly type?: string }).type
// Built here, so that no scanner takes this file for one that holds a token.
const token = (letter: string) => `gh${"p"}_${letter.repeat(36)}`

const commit = (directory: string, files: Record<string, string | undefined>) =>
  Effect.promise(async () => {
    for (const [name, text] of Object.entries(files)) {
      const file = path.join(directory, name)
      if (text === undefined) await fs.rm(file)
      else {
        await fs.mkdir(path.dirname(file), { recursive: true })
        await fs.writeFile(file, text)
      }
    }
    await git(directory, "add", "-A")
    await git(directory, "commit", "-m", "change")
  })
const output = (cwd: string, ...args: string[]) =>
  Effect.promise(() => new Response(Bun.spawn(["git", ...args], { cwd, stderr: "ignore" }).stdout).text()).pipe(
    Effect.map((text) => text.trim()),
  )

/** A project with one commit, on a computer signed in to the stand-in for GitHub. */
const withProject = <A, E, R>(
  body: (context: {
    readonly project: string
    readonly gh: Awaited<ReturnType<typeof install>>
  }) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const root = yield* tmpdirScoped()
    const project = path.join(root.path, "Field notes")
    const gh = yield* Effect.promise(async () => {
      await fs.mkdir(project)
      await initGit(project, "-b", "main")
      const gh = await install(root.path)
      await gh.route(project)
      return gh
    })
    yield* commit(project, { "notes.md": "one" })
    return yield* withEnv({ PATH: `${gh.bin}${path.delimiter}${process.env.PATH}` }, () => body({ project, gh }))
  })

/** Ends a chat turn in `directory`, as the runner would. */
const turn = (directory: string, options?: { readonly unattended?: boolean; readonly subagent?: boolean }) =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const bus = yield* Bus.Service
    const location = Location.Ref.make({ directory: AbsolutePath.make(directory) })
    const parent = yield* sessions.create({
      location,
      ...(options?.unattended ? { metadata: { unattended: true } } : {}),
    })
    const session = options?.subagent ? yield* sessions.create({ parentID: parent.id }) : parent
    yield* bus.publish(SessionEvent.Execution.Succeeded, { sessionID: session.id })
  })

const published = (name = "field-notes") =>
  Effect.gen(function* () {
    const api = yield* publishing
    const check = yield* api.check({})
    return yield* api.publish({ owner: "ada", name, fingerprint: check.fingerprint, acknowledged: true })
  })

describe("PublishingPlugin", () => {
  it.live("says who is signed in, and what to do when nobody is", () =>
    withProject(({ project, gh }) =>
      at(
        project,
        Effect.gen(function* () {
          const api = yield* publishing
          expect(yield* api.account({})).toEqual({
            state: "signed_in",
            login: "ada",
            owners: [
              { login: "ada", kind: "person" },
              { login: "lab-notes", kind: "organization" },
            ],
            command: "gh auth login",
          })
          gh.update(({ login: _, ...state }) => state)
          expect((yield* api.account({})).state).toBe("signed_in")
          expect(yield* api.account({ refresh: true })).toEqual({
            state: "signed_out",
            owners: [],
            command: "gh auth login",
          })
          gh.update((state) => ({ ...state, offline: true }))
          expect((yield* api.account({ refresh: true })).state).toBe("unreachable")
          const empty = yield* tmpdirScoped()
          yield* withEnv({ PATH: empty.path }, () =>
            api.account({ refresh: true }).pipe(Effect.map((account) => expect(account.state).toBe("missing"))),
          )
        }),
      ),
    ),
  )

  it.live("publishes the checked commit to a new private repository, beside the remote there is", () =>
    withProject(({ project, gh }) =>
      Effect.gen(function* () {
        yield* Effect.promise(async () => {
          await git(project, "remote", "add", "origin", "https://secret-user:hunter2@git.example.org/notes.git")
          await git(project, "tag", "draft")
          await fs.writeFile(path.join(project, ".git", "hooks", "pre-push"), "#!/bin/sh\ncat > hook.log\n", {
            mode: 0o755,
          })
        })
        yield* at(
          project,
          Effect.gen(function* () {
            const api = yield* publishing
            const before = yield* api.project({})
            expect(before).toEqual({ state: "other", branch: "main", working: false, suggestedName: "Field-notes" })
            const check = yield* api.check({})
            expect(check).toMatchObject({ commits: 1, files: 1, large: [], secrets: [], more: 0, complete: true })
            expect(check.bytes).toBeGreaterThan(0)

            const refused = (input: { owner?: string; name?: string; fingerprint?: string }) =>
              api
                .publish({ owner: "ada", name: "notes", fingerprint: check.fingerprint, ...input })
                .pipe(Effect.flip, Effect.map(type))
            expect(yield* refused({ owner: "readers" })).toBe("invalid")
            expect(yield* refused({ name: "a/b" })).toBe("invalid")
            expect(yield* refused({ fingerprint: "other" })).toBe("conflict")

            const after = yield* api.publish({ owner: "ada", name: "notes", fingerprint: check.fingerprint })
            expect(after).toMatchObject({
              state: "github",
              repository: {
                owner: "ada",
                name: "notes",
                url: "https://github.com/ada/notes",
                remote: "github",
                visibility: "private",
                ahead: 0,
                behind: 0,
              },
              publication: { uploaded: true, sync: false },
              last: { action: "publish", result: "done" },
              working: false,
            })
            expect(
              type(
                yield* api.publish({ owner: "ada", name: "again", fingerprint: check.fingerprint }).pipe(Effect.flip),
              ),
            ).toBe("invalid")
            expect(JSON.stringify([before, after])).not.toContain("hunter2")
          }),
        )
        expect(gh.calls()).toContain("private=true")
        expect(yield* output(project, "remote", "get-url", "origin")).toContain("git.example.org")
        expect(yield* output(gh.repository("ada/notes"), "for-each-ref", "--format=%(refname) %(objectname)")).toBe(
          `refs/heads/main ${yield* output(project, "rev-parse", "HEAD")}`,
        )
        expect(yield* Effect.promise(() => fs.readFile(path.join(project, "hook.log"), "utf8"))).toContain(
          "refs/heads/main",
        )
      }),
    ),
  )

  it.live("finds secrets in files and in history, and uploads them only once the person agrees", () =>
    withProject(({ project, gh }) =>
      Effect.gen(function* () {
        yield* commit(project, {
          ".env": "PASSWORD=1",
          ".env.example": "PASSWORD=",
          "old.txt": `key ${token("a")}`,
          "analysis/run.py": `KEY = "${token("b")}"`,
        })
        yield* commit(project, { ".env": undefined, "old.txt": "none" })
        yield* at(
          project,
          Effect.gen(function* () {
            const api = yield* publishing
            const check = yield* api.check({})
            expect(check.secrets).toEqual([
              { path: "analysis/run.py", kind: "token", current: true },
              { path: ".env", kind: "environment", current: false },
              { path: "old.txt", kind: "token", current: false },
            ])
            expect(JSON.stringify(check)).not.toContain(token("a"))
            const input = { owner: "lab-notes", name: "notes", fingerprint: check.fingerprint }
            expect(type(yield* api.publish(input).pipe(Effect.flip))).toBe("invalid")
            expect(gh.calls()).not.toContain("POST")
            expect((yield* api.publish({ ...input, acknowledged: true })).publication?.uploaded).toBe(true)
            // What was agreed to is not asked about again.
            yield* commit(project, { "notes.md": "two" })
            expect(yield* api.check({})).toMatchObject({ commits: 1, files: 1, secrets: [] })
          }),
        )
        const kept = yield* Global.Service.pipe(
          Effect.flatMap((global) =>
            Effect.promise(() => fs.readFile(path.join(global.data, "publishing", "settings.json"), "utf8")),
          ),
        )
        expect(kept).not.toContain(token("b"))
      }),
    ),
  )

  it.live("refuses a file over GitHub's limit, and a check the project has moved past", () =>
    withProject(({ project, gh }) =>
      at(
        project,
        Effect.gen(function* () {
          const api = yield* publishing
          const stale = yield* api.check({})
          yield* Effect.promise(async () => {
            await fs.writeFile(path.join(project, "scan.raw"), "")
            await fs.truncate(path.join(project, "scan.raw"), 100 * 1024 * 1024 + 1)
          })
          yield* commit(project, {})
          const send = (fingerprint: string) =>
            api
              .publish({ owner: "ada", name: "notes", fingerprint, acknowledged: true })
              .pipe(Effect.flip, Effect.map(type))
          expect(yield* send(stale.fingerprint)).toBe("conflict")
          yield* commit(project, { "scan.raw": undefined })
          const check = yield* api.check({})
          expect(check.large).toEqual([{ path: "scan.raw", bytes: 100 * 1024 * 1024 + 1, current: false }])
          expect(yield* send(check.fingerprint)).toBe("invalid")
          expect(gh.calls()).not.toContain("POST")
        }),
      ),
    ),
  )

  it.live("keeps a repository whose upload failed for the next try, and leaves a taken name alone", () =>
    withProject(({ project, gh }) =>
      at(
        project,
        Effect.gen(function* () {
          const api = yield* publishing
          gh.update((state) => ({ ...state, broken: true, repositories: { "ada/taken": { private: true } } }))
          expect(type(yield* published("taken").pipe(Effect.flip))).toBe("invalid")
          expect((yield* api.project({})).publication).toBeUndefined()

          const failed = yield* published()
          expect(failed.publication).toEqual({ uploaded: false, sync: false })
          expect(failed.last).toMatchObject({ action: "publish", result: "failed" })
          expect(type(yield* api.saveSync({ enabled: true }).pipe(Effect.flip))).toBe("invalid")

          yield* Effect.promise(() => git(project, "init", "-q", "--bare", gh.repository("ada/field-notes")))
          expect((yield* published()).publication?.uploaded).toBe(true)
          expect(
            gh
              .calls()
              .split("\n")
              .filter((call) => call.includes("name=field-notes")),
          ).toHaveLength(1)
          expect(yield* output(project, "remote")).toBe("github")
        }),
      ),
    ),
  )

  it.live("uploads after a chat turn while the switch is on, and says why when it does not", () =>
    withProject(({ project, gh }) =>
      at(
        project,
        Effect.gen(function* () {
          const api = yield* publishing
          yield* published()
          const remote = gh.repository("ada/field-notes")
          const uploaded = output(remote, "rev-parse", "main")
          const first = yield* uploaded
          const after = (result: Publishing.Result) =>
            eventually(
              api.project({}),
              (state) => !state.working && state.last?.action === "sync" && state.last.result === result,
            )

          // Off by default. The turn that does upload comes last, so the ones before it have been seen by then.
          yield* commit(project, { "notes.md": "two" })
          yield* turn(project)
          yield* api.saveSync({ enabled: true })
          yield* turn(project, { unattended: true })
          yield* turn(project, { subagent: true })
          // Nothing tells of an upload that must not begin, so give a wrong one the time to.
          yield* Effect.sleep("500 millis")
          expect(yield* uploaded).toBe(first)
          yield* turn(project)
          yield* after("done")
          expect(yield* uploaded).toBe(yield* output(project, "rev-parse", "HEAD"))

          yield* commit(project, { ".env": "PASSWORD=1" })
          const held = yield* uploaded
          yield* turn(project)
          expect((yield* after("secrets")).repository).toMatchObject({ ahead: 1, behind: 0 })
          expect(yield* uploaded).toBe(held)
          const check = yield* api.check({})
          expect(check.secrets.map((item) => item.path)).toEqual([".env"])
          expect(type(yield* api.push({ fingerprint: check.fingerprint }).pipe(Effect.flip))).toBe("invalid")
          expect((yield* api.push({ fingerprint: check.fingerprint, acknowledged: true })).last?.result).toBe("done")

          // Someone else's commit is never overwritten.
          const other = yield* tmpdirScoped()
          yield* Effect.promise(async () => {
            await git(other.path, "clone", "-q", "-b", "main", remote, "copy")
            await fs.writeFile(path.join(other.path, "copy", "theirs.md"), "theirs")
            await git(path.join(other.path, "copy"), "add", "-A")
            await git(
              path.join(other.path, "copy"),
              "-c",
              "user.name=B",
              "-c",
              "user.email=b@example.org",
              "commit",
              "-m",
              "theirs",
            )
            await git(path.join(other.path, "copy"), "push", "-q")
          })
          const theirs = yield* uploaded
          yield* commit(project, { "notes.md": "three" })
          yield* turn(project)
          yield* after("behind")
          expect(yield* uploaded).toBe(theirs)

          // A second address would get the upload too.
          const elsewhere = "https://github.com/someone/else.git"
          yield* output(project, "config", "remote.github.pushurl", elsewhere)
          yield* turn(project)
          yield* after("remote_changed")
          yield* output(project, "config", "--unset", "remote.github.pushurl")

          gh.update((state) => ({ ...state, repositories: { "ada/field-notes": { private: false } } }))
          yield* turn(project)
          yield* after("public")
          expect(type(yield* api.saveSync({ enabled: true }).pipe(Effect.flip))).toBe("invalid")

          const left = yield* api.disconnect({})
          expect(left.publication).toBeUndefined()
          expect(left.repository?.remote).toBe("github")
          expect(yield* uploaded).toBe(theirs)
        }),
      ),
    ),
  )

  it.live("stops for the project's own pre-push hook", () =>
    withProject(({ project }) =>
      at(
        project,
        Effect.gen(function* () {
          yield* Effect.promise(() =>
            fs.writeFile(path.join(project, ".git", "hooks", "pre-push"), "#!/bin/sh\nexit 1\n", { mode: 0o755 }),
          )
          expect((yield* published()).last?.result).toBe("hook")
        }),
      ),
    ),
  )

  it.live("publishes only projects first opened after the switch was turned on, and only clean ones", () =>
    withProject(({ project, gh }) =>
      Effect.gen(function* () {
        const make = (name: string, files: Record<string, string>) =>
          Effect.gen(function* () {
            const directory = path.join(path.dirname(project), name)
            yield* Effect.promise(async () => {
              await fs.mkdir(directory)
              await initGit(directory, "-b", "main")
              await gh.route(directory)
            })
            if (Object.keys(files).length > 0) yield* commit(directory, files)
            return directory
          })
        const settled = (directory: string, result: Publishing.Result) =>
          at(
            directory,
            publishing.pipe(
              Effect.flatMap((api) =>
                eventually(
                  api.project({}),
                  (state) => !state.working && state.last?.action === "new" && state.last.result === result,
                ),
              ),
            ),
          )
        yield* at(
          project,
          Effect.gen(function* () {
            const api = yield* publishing
            expect(type(yield* api.saveNewProjects({ owner: "readers" }).pipe(Effect.flip))).toBe("invalid")
            expect((yield* api.saveNewProjects({ owner: "lab-notes" })).newProjects).toEqual({ owner: "lab-notes" })
          }),
        )
        const clean = yield* make("clean", { "a.md": "a" })
        expect(yield* settled(clean, "done")).toMatchObject({
          repository: { owner: "lab-notes", name: "clean", visibility: "private" },
          publication: { uploaded: true, sync: false },
        })
        const secret = yield* make("secret", { ".env": "A=1" })
        expect((yield* settled(secret, "secrets")).publication).toBeUndefined()

        const empty = yield* make("empty", {})
        yield* settled(empty, "no_commits")
        yield* commit(empty, { "a.md": "a" })
        yield* turn(empty)
        yield* settled(empty, "done")

        // The project from before the switch was seen by a turn, and stays where it is.
        yield* turn(project)
        yield* at(
          project,
          Effect.gen(function* () {
            const api = yield* publishing
            expect((yield* api.project({})).state).toBe("no_remote")
            expect((yield* api.saveNewProjects({})).newProjects).toBeUndefined()
          }),
        )
        expect(gh.calls()).not.toContain("name=Field-notes")
        expect(gh.calls()).not.toContain("name=secret")
      }),
    ),
  )

  it.live("tells GitHub addresses, names and secret files apart", () =>
    Effect.sync(() => {
      const notes = { owner: "ada", name: "notes" }
      for (const address of [
        "https://github.com/ada/notes.git",
        "https://x-access-token:abc@github.com/ada/notes",
        "git@github.com:ada/notes.git",
        "ssh://git@github.com/ada/notes.git",
        "ssh://git@ssh.github.com:443/ada/notes.git",
      ])
        expect(PublishingGitHub.parse(address)).toEqual(notes)
      for (const address of [
        "https://github.com.example.org/ada/notes",
        "https://gitlab.com/ada/notes",
        "../github.com/ada/notes",
      ])
        expect(PublishingGitHub.parse(address)).toBeUndefined()
      expect(["Étude no. 2", "..", "論文", "x.git"].map(PublishingGitHub.suggestName)).toEqual([
        "Etude-no.-2",
        "project",
        "project",
        "project",
      ])
      const kinds = Object.fromEntries(
        [
          "a/.env",
          ".env.local",
          ".env.sample",
          "prod.env",
          "id_rsa",
          "id_rsa.pub",
          "x/credentials.json",
          "talk.key",
          "environment.yml",
        ].map((file) => [file, PublishingInspect.kindOf(file)]),
      )
      expect(kinds).toEqual({
        "a/.env": "environment",
        ".env.local": "environment",
        ".env.sample": undefined,
        "prod.env": "environment",
        id_rsa: "private_key",
        "id_rsa.pub": undefined,
        "x/credentials.json": "credentials",
        "talk.key": undefined,
        "environment.yml": undefined,
      })
    }),
  )
})
