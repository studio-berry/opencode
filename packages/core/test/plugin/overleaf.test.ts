import { $ } from "bun"
import { afterAll, beforeAll, describe, expect } from "bun:test"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { pathToFileURL } from "url"
import { Duration, Effect, Layer, Schedule, Stream } from "effect"
import { App } from "@opencode/core/app"
import { ConfigPluginSource } from "@opencode/core/config/plugin/source"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Instance } from "@opencode/core/instance"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-services"
import { KV } from "@opencode/core/kv"
import { OverleafGit } from "@opencode/core/overleaf/git"
import { Plugin } from "@opencode/core/plugin"
import { SdkPlugins } from "@opencode/core/plugin/sdk"
import { Rpc } from "@opencode/core/rpc"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionStore } from "@opencode/core/session/store"
import { Overleaf } from "@opencode/schema/overleaf"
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

const ID = "0123456789abcdef01234567"
const TOKEN = "olp_test-token"
const original = OverleafGit.service.base
const remotes = { root: "" }

beforeAll(async () => {
  remotes.root = await fs.mkdtemp(path.join(os.tmpdir(), "overleaf-remotes-"))
})
afterAll(async () => {
  OverleafGit.service.base = original
  await fs.rm(remotes.root, { recursive: true, force: true })
})

const type = (error: unknown) => (error as { readonly type?: string }).type
const write = (folder: string, files: Record<string, string>) =>
  Effect.promise(async () => {
    for (const [name, text] of Object.entries(files)) {
      await fs.mkdir(path.dirname(path.join(folder, name)), { recursive: true })
      await fs.writeFile(path.join(folder, name), text)
    }
  })
const read = (file: string) => Effect.promise(() => fs.readFile(file, "utf8").catch(() => undefined))
const drop = (file: string) => Effect.promise(() => fs.rm(file))

/** A bare repository in place of Overleaf, with a working copy that plays the co-author on the website. */
const overleaf = (files: Record<string, string>) =>
  Effect.gen(function* () {
    const root = yield* Effect.promise(() => fs.mkdtemp(path.join(remotes.root, "case-")))
    const bare = path.join(root, ID)
    const work = path.join(root, "work")
    OverleafGit.service.base = pathToFileURL(root).href
    yield* Effect.promise(async () => {
      await $`git init -q --bare -b master ${bare}`.quiet()
      await $`git clone -q ${bare} ${work}`.quiet()
      await $`git config user.name Author && git config user.email a@b.c`.cwd(work).quiet()
    })
    const save = Effect.promise(async () => {
      await $`git add -A && git commit -q -m edit && git push -q origin HEAD:master`.cwd(work).quiet()
    })
    const pull = Effect.promise(() => $`git pull -q origin master`.cwd(work).quiet())
    if (Object.keys(files).length > 0) {
      yield* write(work, files)
      yield* save
    }
    return {
      bare,
      work,
      save,
      edit: (changes: Record<string, string>) => pull.pipe(Effect.andThen(write(work, changes)), Effect.andThen(save)),
      delete: (name: string) => pull.pipe(Effect.andThen(drop(path.join(work, name))), Effect.andThen(save)),
      /** What Overleaf holds now. */
      show: (name: string) =>
        Effect.promise(async () => {
          const result = await $`git --git-dir=${bare} show master:${name}`.quiet().nothrow()
          return result.exitCode === 0 ? result.stdout.toString() : undefined
        }),
      commits: Effect.promise(async () =>
        (await $`git --git-dir=${bare} log --format=%an%x09%s master`.quiet().text()).trim().split("\n"),
      ),
    }
  })

const project = Effect.gen(function* () {
  const directory = (yield* tmpdirScoped()).path
  yield* Effect.promise(() => $`git init -q`.cwd(directory).quiet())
  return directory
})
const client = Rpc.Service.pipe(Effect.map((rpc) => rpc.client(Overleaf.Definition)))
const linked = Effect.gen(function* () {
  const api = yield* client
  yield* api.saveToken({ token: ` ${TOKEN}\n` })
  const paper = yield* api.link({ folder: "paper", url: `https://www.overleaf.com/project/${ID}` })
  return { api, paper }
})

// Each sync runs a dozen Git commands, which is slow on a busy machine.
const TIMEOUT = 60_000

describe("OverleafPlugin", () => {
  it.live(
    "syncs both ways, pulls and pushes deletions, and keeps what it deletes here",
    () =>
      Effect.gen(function* () {
        const remote = yield* overleaf({
          "main.tex": "one",
          "figures/a.txt": "a",
          "same.bib": "same",
          "old.tex": "old",
          ".latexmkrc": "rc",
        })
        const root = yield* project
        const paper = path.join(root, "paper")
        yield* write(paper, { "same.bib": "same", "notes.tex": "mine", "main.aux": "built", ".DS_Store": "x" })
        const before = yield* Effect.promise(() => fs.readdir(path.join(root, ".git")))
        yield* at(
          root,
          Effect.gen(function* () {
            const { api, paper: first } = yield* linked
            expect(first).toMatchObject({ folder: "paper", pulled: 3, pushed: 1, conflicts: [], auto: false })
            expect(first.problem).toBeUndefined()
            expect(first.synced).toBeGreaterThan(0)
            expect(first.skipped).toEqual([
              { path: ".DS_Store", reason: "hidden" },
              { path: ".latexmkrc", reason: "hidden" },
              { path: "main.aux", reason: "build" },
            ])
            expect(yield* read(path.join(paper, "main.tex"))).toBe("one")
            expect(yield* read(path.join(paper, "figures/a.txt"))).toBe("a")
            expect(yield* read(path.join(paper, ".latexmkrc"))).toBeUndefined()
            expect(yield* remote.show("notes.tex")).toBe("mine")
            // Entries the sync leaves alone stay on Overleaf.
            expect(yield* remote.show(".latexmkrc")).toBe("rc")
            expect(yield* remote.show("main.aux")).toBeUndefined()
            expect((yield* remote.commits)[0]).toBe("Research assistant\tSync paper")

            yield* remote.delete("figures/a.txt")
            yield* remote.edit({ "main.tex": "two" })
            yield* write(paper, { "notes.tex": "mine 2" })
            yield* drop(path.join(paper, "old.tex"))
            const second = yield* api.sync({ id: ID })
            expect(second).toMatchObject({ pulled: 2, pushed: 2, conflicts: [] })
            expect(yield* read(path.join(paper, "main.tex"))).toBe("two")
            expect(yield* Effect.promise(() => fs.readdir(paper))).not.toContain("figures")
            expect(yield* remote.show("notes.tex")).toBe("mine 2")
            expect(yield* remote.show("old.tex")).toBeUndefined()
            const kept = yield* Effect.promise(() => fs.readdir(second.kept!, { recursive: true }))
            expect(kept.some((name) => name.endsWith(path.join("figures", "a.txt")))).toBe(true)

            const commits = yield* remote.commits
            expect(yield* api.sync({ id: ID })).toMatchObject({ pulled: 0, pushed: 0 })
            expect(yield* remote.commits).toEqual(commits)

            const after = yield* api.unlink({ id: ID })
            expect(after.papers).toEqual([])
            expect(yield* read(path.join(paper, "main.tex"))).toBe("two")
            expect(yield* remote.show("main.tex")).toBe("two")
            expect(type(yield* api.sync({ id: ID }).pipe(Effect.flip))).toBe("not_found")
          }),
        )
        // The user's own repository has no new branches, commits or settings.
        expect(yield* Effect.promise(() => fs.readdir(path.join(root, ".git")))).toEqual(before)
        expect(yield* Effect.promise(() => $`git remote`.cwd(root).quiet().text())).toBe("")
      }),
    TIMEOUT,
  )

  it.live(
    "leaves both copies of a conflict alone until the person picks",
    () =>
      Effect.gen(function* () {
        const remote = yield* overleaf({ "a.tex": "A", "b.tex": "B", "c.tex": "C", "d.tex": "D", "e.tex": "E" })
        const root = yield* project
        const paper = path.join(root, "paper")
        yield* write(paper, { "a.tex": "my A" })
        yield* at(
          root,
          Effect.gen(function* () {
            const { api, paper: first } = yield* linked
            expect(first.conflicts.map((item) => [item.path, item.mine, item.theirs])).toEqual([
              ["a.tex", "changed", "changed"],
            ])
            expect(yield* read(path.join(paper, "a.tex"))).toBe("my A")
            expect(yield* remote.show("a.tex")).toBe("A")

            yield* write(paper, { "b.tex": "my B", "c.tex": "my C", "d.tex": "my D" })
            yield* drop(path.join(paper, "e.tex"))
            yield* remote.edit({ "b.tex": "B2", "c.tex": "C2", "e.tex": "E2" })
            yield* remote.delete("d.tex")
            const state = yield* api.sync({ id: ID })
            expect(state).toMatchObject({ pulled: 0, pushed: 0 })
            expect(state.conflicts.map((item) => [item.path, item.mine, item.theirs])).toEqual([
              ["a.tex", "changed", "changed"],
              ["b.tex", "changed", "changed"],
              ["c.tex", "changed", "changed"],
              ["d.tex", "changed", "deleted"],
              ["e.tex", "deleted", "changed"],
            ])
            const pick = (name: string, choice: Overleaf.Choice, from: Overleaf.Paper = state) =>
              api.resolve({
                id: ID,
                path: name,
                choice,
                version: from.conflicts.find((item) => item.path === name)!.version,
              })

            yield* pick("a.tex", "mine")
            expect(yield* remote.show("a.tex")).toBe("my A")

            const theirs = yield* pick("b.tex", "theirs")
            expect(yield* read(path.join(paper, "b.tex"))).toBe("B2")
            const kept = (yield* Effect.promise(() => fs.readdir(theirs.kept!, { recursive: true }))).find((name) =>
              name.endsWith("b.tex"),
            )!
            expect(yield* read(path.join(theirs.kept!, kept))).toBe("my B")

            yield* pick("c.tex", "both")
            expect(yield* read(path.join(paper, "c.tex"))).toBe("my C")
            expect(yield* read(path.join(paper, "c-overleaf.tex"))).toBe("C2")
            expect(yield* remote.show("c.tex")).toBe("my C")
            expect(yield* remote.show("c-overleaf.tex")).toBe("C2")

            expect(type(yield* pick("d.tex", "both").pipe(Effect.flip))).toBe("invalid")
            yield* pick("d.tex", "mine")
            expect(yield* remote.show("d.tex")).toBe("my D")

            // A choice made on a copy that changed since is refused, and the newer copy is shown.
            yield* write(paper, { "e.tex": "my newer E" })
            expect(type(yield* pick("e.tex", "theirs").pipe(Effect.flip))).toBe("conflict")
            expect(yield* read(path.join(paper, "e.tex"))).toBe("my newer E")
            const fresh = (yield* api.state({})).papers[0]!
            expect(fresh.conflicts.map((item) => [item.path, item.mine])).toEqual([["e.tex", "changed"]])
            const last = yield* pick("e.tex", "theirs", fresh)
            expect(last.conflicts).toEqual([])
            expect(yield* read(path.join(paper, "e.tex"))).toBe("E2")
          }),
        )
      }),
    TIMEOUT,
  )

  it.live(
    "compares again when Overleaf moves during a push, and never forces",
    () =>
      Effect.gen(function* () {
        const remote = yield* overleaf({ "main.tex": "one", "other.tex": "x" })
        const root = yield* project
        const paper = path.join(root, "paper")
        yield* at(
          root,
          Effect.gen(function* () {
            const { api } = yield* linked
            // Someone saves on the website while the first push is on its way.
            yield* write(remote.work, { "other.tex": "y" })
            yield* Effect.promise(async () => {
              await $`git add -A && git commit -q -m race && git push -q origin HEAD:refs/heads/late`
                .cwd(remote.work)
                .quiet()
              await fs.writeFile(
                path.join(remote.bare, "hooks", "pre-receive"),
                `#!/bin/sh\nunset GIT_QUARANTINE_PATH\n[ -f raced ] && exit 0\ntouch raced\ngit update-ref refs/heads/master refs/heads/late\nexit 1\n`,
                { mode: 0o755 },
              )
            })
            yield* write(paper, { "main.tex": "two" })
            const result = yield* api.sync({ id: ID })
            expect(result.problem).toBeUndefined()
            expect(result).toMatchObject({ pulled: 1, pushed: 1 })
            expect(yield* read(path.join(paper, "other.tex"))).toBe("y")
            expect(yield* remote.show("main.tex")).toBe("two")
            expect(yield* remote.show("other.tex")).toBe("y")
            expect(yield* remote.commits).toHaveLength(3)

            // A push Overleaf refuses for good stops with a problem, and changes neither side.
            yield* Effect.promise(() =>
              fs.writeFile(
                path.join(remote.bare, "hooks", "pre-receive"),
                "#!/bin/sh\necho secret detail >&2\nexit 1\n",
              ),
            )
            yield* write(paper, { "main.tex": "three" })
            const refused = yield* api.sync({ id: ID })
            expect(refused.problem?.kind).toBe("failed")
            expect(refused.problem?.message).not.toContain("secret")
            expect(yield* remote.show("main.tex")).toBe("two")
            yield* drop(path.join(remote.bare, "hooks", "pre-receive"))
            expect(yield* api.sync({ id: ID })).toMatchObject({ pushed: 1 })
            expect(yield* remote.show("main.tex")).toBe("three")
          }),
        )
      }),
    TIMEOUT,
  )

  it.live(
    "does not take a missing or emptied folder for deletions",
    () =>
      Effect.gen(function* () {
        const remote = yield* overleaf({ "main.tex": "one" })
        const root = yield* project
        const paper = path.join(root, "paper")
        yield* at(
          root,
          Effect.gen(function* () {
            const { api } = yield* linked
            yield* drop(path.join(paper, "main.tex"))
            expect((yield* api.sync({ id: ID })).problem?.kind).toBe("empty")
            yield* Effect.promise(() => fs.rmdir(paper))
            expect((yield* api.sync({ id: ID })).problem?.kind).toBe("folder")
            // A link in its place leads somewhere else.
            const elsewhere = (yield* tmpdirScoped()).path
            yield* write(elsewhere, { "private.tex": "private" })
            yield* Effect.promise(() => fs.symlink(elsewhere, paper))
            expect((yield* api.sync({ id: ID })).problem?.kind).toBe("folder")
            expect(yield* remote.show("main.tex")).toBe("one")
            expect(yield* remote.show("private.tex")).toBeUndefined()
          }),
        )
      }),
    TIMEOUT,
  )

  it.live(
    "refuses addresses and folders it must not link, and links each once",
    () =>
      Effect.gen(function* () {
        yield* overleaf({ "main.tex": "one" })
        const root = yield* project
        const outside = (yield* tmpdirScoped()).path
        yield* Effect.promise(() => fs.symlink(outside, path.join(root, "away")))
        yield* write(root, { "file.txt": "x" })
        yield* at(
          root,
          Effect.gen(function* () {
            const api = yield* client
            const url = `https://www.overleaf.com/project/${ID}`
            const refused = (folder: string, address = url) =>
              api.link({ folder, url: address }).pipe(
                Effect.flip,
                Effect.map((error) => expect(type(error)).toBe("invalid")),
              )
            // No token yet.
            yield* refused("paper")
            yield* api.saveToken({ token: TOKEN })
            for (const folder of [
              "",
              "../x",
              "/etc",
              ".git",
              ".git/hooks",
              ".Research/x",
              "away",
              "away/in",
              "file.txt",
            ])
              yield* refused(folder)
            yield* refused("paper", `https://overleaf.example/project/${ID}`)
            expect(yield* Effect.promise(() => fs.readdir(outside))).toEqual([])
            // An Overleaf project that is not there leaves no link behind.
            yield* refused("paper", "https://www.overleaf.com/project/ffffffffffffffffffffffff")
            expect((yield* api.state({})).papers).toEqual([])

            yield* api.link({ folder: "paper", url })
            yield* refused("other")
            yield* refused("paper/inner", "https://www.overleaf.com/project/ffffffffffffffffffffffff")
          }),
        )
      }),
    TIMEOUT,
  )

  it.live(
    "keeps the token to itself, and gives it to Git only for Overleaf",
    () =>
      Effect.gen(function* () {
        const remote = yield* overleaf({ "main.tex": "one" })
        yield* Effect.promise(() => $`git update-server-info`.cwd(remote.bare).quiet())
        const answers = { status: 401, seen: [] as string[] }
        const server = yield* Effect.acquireRelease(
          Effect.sync(() =>
            Bun.serve({
              port: 0,
              hostname: "127.0.0.1",
              fetch: async (request) => {
                answers.seen.push(request.url)
                if (request.headers.get("authorization") !== `Basic ${btoa(`git:${TOKEN}`)}`)
                  return new Response("no", { status: 401, headers: { "www-authenticate": 'Basic realm="git"' } })
                if (answers.status !== 200) return new Response("no", { status: answers.status })
                const file = Bun.file(path.join(path.dirname(remote.bare), new URL(request.url).pathname))
                return (await file.exists()) ? new Response(file) : new Response("no", { status: 404 })
              },
            }),
          ),
          (server) => Effect.promise(() => server.stop(true)),
        )
        OverleafGit.service.base = `http://127.0.0.1:${server.port}`
        const root = yield* project
        const global = yield* Global.Service
        yield* at(
          root,
          Effect.gen(function* () {
            const api = yield* client
            const url = `https://git@git.overleaf.com/${ID}`
            const problem = api.link({ folder: "paper", url }).pipe(
              Effect.flip,
              Effect.map((error) => (error as { readonly message: string }).message),
            )
            const saved = yield* api.saveToken({ token: "olp_wrong" })
            expect(saved.token).toBe(true)
            expect(JSON.stringify(saved)).not.toContain("olp_")
            expect(yield* problem).toContain("refused the token")
            yield* api.saveToken({ token: TOKEN })
            answers.status = 403
            expect(yield* problem).toContain("plan includes Git integration")
            answers.status = 200
            const paper = yield* api.link({ folder: "paper", url })
            expect(paper.problem).toBeUndefined()
            expect(yield* read(path.join(root, "paper", "main.tex"))).toBe("one")
            expect(answers.seen.join()).not.toContain("olp_")

            const file = path.join(global.data, "overleaf", "token.json")
            if (process.platform !== "win32")
              expect((yield* Effect.promise(() => fs.stat(file))).mode & 0o777).toBe(0o600)
            // The token is in that file and nowhere else.
            const found = yield* Effect.promise(() =>
              $`grep -rl ${TOKEN} ${path.join(global.data, "overleaf")} ${root}`.quiet().nothrow().text(),
            )
            expect(found.trim()).toBe(file)

            // A proxy or a rewritten address asks too, and gets nothing.
            const ask = (prompt: string) =>
              Effect.promise(() =>
                $`sh ${path.join(global.data, "overleaf", "askpass.sh")} ${prompt}`
                  .env({ ...process.env, OVERLEAF_GIT_ORIGIN: "https://git@git.overleaf.com", OVERLEAF_GIT_TOKEN: "t" })
                  .quiet()
                  .nothrow()
                  .text(),
              )
            expect(yield* ask("Password for 'https://git@git.overleaf.com': ")).toBe("t\n")
            expect(yield* ask("Password for 'http://git@git.overleaf.com': ")).toBe("")
            expect(yield* ask("Password for 'https://git@git.overleaf.com.example.org': ")).toBe("")

            yield* Effect.promise(() => server.stop(true))
            yield* api.removeToken({})
            expect(yield* read(file)).toBeUndefined()
            expect((yield* api.sync({ id: ID })).problem?.kind).toBe("token")
            yield* api.saveToken({ token: TOKEN })
            expect((yield* api.state({})).papers[0]!.problem).toBeUndefined()
            expect((yield* api.sync({ id: ID })).problem?.kind).toBe("offline")
          }),
        )
      }),
    TIMEOUT,
  )

  it.live(
    "syncs after a chat turn only where that is on",
    () =>
      Effect.gen(function* () {
        const remote = yield* overleaf({ "main.tex": "one" })
        const root = yield* project
        yield* at(
          root,
          Effect.gen(function* () {
            const { api } = yield* linked
            const sessions = yield* Session.Service
            const bus = yield* Bus.Service
            const location = Location.Ref.make({ directory: AbsolutePath.make(root) })
            const chat = yield* sessions.create({ location })
            const turn = bus.publish(SessionEvent.Execution.Succeeded, { sessionID: chat.id }, { location })
            yield* write(path.join(root, "paper"), { "main.tex": "by an agent" })
            yield* turn
            yield* Effect.sleep("500 millis")
            expect(yield* remote.show("main.tex")).toBe("one")

            expect((yield* api.update({ id: ID, auto: true })).auto).toBe(true)
            yield* turn
            yield* remote.show("main.tex").pipe(
              Effect.flatMap((text) => (text === "by an agent" ? Effect.void : Effect.fail("waiting"))),
              Effect.retry({ times: 100, schedule: Schedule.spaced("50 millis") }),
            )
          }),
        )
      }),
    TIMEOUT,
  )
})
