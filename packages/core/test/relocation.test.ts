import { $ } from "bun"
import { Database } from "bun:sqlite"
import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { Effect } from "effect"
import { existsSync } from "node:fs"
import fs from "node:fs/promises"
import os from "node:os"
import path from "path"
import { Hash } from "@opencode/util/hash"
import { RelocationFiles } from "../src/relocation/files.js"
import { RelocationMove } from "../src/relocation/move.js"
import { RelocationRecord } from "../src/relocation/record.js"
import { RelocationTarget } from "../src/relocation/target.js"

// Several tests start processes of their own, which a busy machine slows down.
setDefaultTimeout(30_000)

const posix = process.platform !== "win32"
const starter = path.join(import.meta.dir, "fixture/relocation-start.ts")

/** A data folder with what a real one has: databases, private files, read-only files, links and empty folders. */
async function setup() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "opencode-relocation-")))
  const data = path.join(root, "share", "opencode")
  const state = path.join(root, "state")
  await fs.mkdir(path.join(data, "log"), { recursive: true })
  await fs.mkdir(path.join(data, "blob", "ab"), { recursive: true })
  await fs.mkdir(path.join(data, "empty"), { mode: 0o700 })
  await fs.mkdir(state)
  await fs.writeFile(path.join(root, "outside.txt"), "outside")
  await fs.writeFile(path.join(data, "log", "opencode.log"), "started\n")
  await fs.writeFile(path.join(data, "auth.json"), `{"key":"secret"}`, { mode: 0o600 })
  await fs.writeFile(path.join(data, "blob", "ab", "large"), Buffer.alloc(300_000, 7), { mode: 0o444 })
  await fs.writeFile(path.join(data, "script.sh"), "#!/bin/sh\n", { mode: 0o755 })
  await fs.symlink("blob/ab/large", path.join(data, "near"))
  await fs.symlink("../../outside.txt", path.join(data, "far"))
  const db = new Database(path.join(data, "opencode.db"))
  db.run("PRAGMA journal_mode = WAL")
  db.run("CREATE TABLE message (text)")
  db.run("INSERT INTO message VALUES ('hello')")
  db.close()
  await fs.chmod(path.join(data, "opencode.db"), 0o600)
  return {
    root,
    data,
    state,
    store: RelocationRecord.make(state, data),
    target: path.join(root, "disk", "opencode"),
    [Symbol.asyncDispose]: () => fs.rm(root, { recursive: true, force: true }),
  }
}
type Setup = Awaited<ReturnType<typeof setup>>

let count = 0
const schedule = async (at: Setup, to: string) => {
  const record = await Effect.runPromise(at.store.read)
  const link = await fs.readlink(at.data).catch(() => undefined)
  await Effect.runPromise(
    at.store.write({
      ...record,
      job: {
        id: `move${++count}`,
        from: await fs.realpath(at.data),
        to,
        ...(link === undefined ? {} : { link }),
        phase: "scheduled",
        attempts: 0,
      },
    }),
  )
}
const start = (at: Setup, step?: (step: RelocationMove.Step) => void) =>
  Effect.runPromise(RelocationMove.atStart({ data: at.data, state: at.state, ...(step ? { step } : {}) }))
const record = (at: Setup) => Effect.runPromise(at.store.read)

const messages = (data: string) => {
  const db = new Database(path.join(data, "opencode.db"), { readwrite: true, create: false })
  const rows = db.query<{ text: string }, []>("SELECT text FROM message").all()
  db.close()
  return rows.map((row) => row.text)
}

/** The folder works through its usual path and has everything it had. */
async function intact(at: Setup) {
  expect(messages(at.data)).toEqual(["hello"])
  expect(await fs.readFile(path.join(at.data, "auth.json"), "utf8")).toBe(`{"key":"secret"}`)
  expect((await fs.readFile(path.join(at.data, "near"))).length).toBe(300_000)
  expect(await fs.readFile(path.join(at.data, "far"), "utf8")).toBe("outside")
  expect((await fs.stat(path.join(at.data, "empty"))).isDirectory()).toBe(true)
  if (!posix) return
  const mode = async (name: string) => (await fs.stat(path.join(at.data, name))).mode & 0o777
  expect(await mode("auth.json")).toBe(0o600)
  expect(await mode("opencode.db")).toBe(0o600)
  expect(await mode("script.sh")).toBe(0o755)
  expect(await mode("blob/ab/large")).toBe(0o444)
  expect(await mode("empty")).toBe(0o700)
}
const beside = async (folder: string) => (await fs.readdir(folder).catch(() => [])).toSorted()

describe("moving the data folder", () => {
  test("moves it, moves it again, and moves it back", async () => {
    await using at = await setup()
    await schedule(at, at.target)
    await start(at)
    expect(await fs.realpath(at.data)).toBe(at.target)
    await intact(at)
    expect(await fs.readlink(path.join(at.target, "near"))).toBe("blob/ab/large")
    const first = await record(at)
    expect(first.last).toMatchObject({ outcome: "done", to: at.target })
    expect(first.job).toBeUndefined()
    expect(first.old).toHaveLength(1)
    expect(messages(first.old[0]!.path)).toEqual(["hello"])

    const second = path.join(at.root, "other disk", "deep", "opencode")
    await schedule(at, second)
    await start(at)
    expect(await fs.realpath(at.data)).toBe(second)
    await intact(at)

    await schedule(at, at.data)
    await start(at)
    expect((await fs.lstat(at.data)).isSymbolicLink()).toBe(false)
    await intact(at)
    const last = await record(at)
    expect(last.last).toMatchObject({ outcome: "done", to: at.data })
    expect(last.old).toHaveLength(3)
    // Only the data, the kept copies and nothing half made.
    expect(await beside(path.dirname(second))).toEqual([path.basename(last.old[0]!.path)])
    expect(await beside(path.dirname(at.data))).toEqual(["opencode", path.basename(first.old[0]!.path)])
  })

  test.if(process.platform === "linux" && existsSync("/dev/shm"))("moves it to another file system", async () => {
    await using at = await setup()
    const disk = await fs.mkdtemp("/dev/shm/opencode-relocation-")
    await schedule(at, path.join(disk, "opencode"))
    await start(at)
    expect(await fs.realpath(at.data)).toBe(path.join(disk, "opencode"))
    expect((await fs.stat(at.data)).dev).not.toBe((await fs.stat(at.root)).dev)
    await intact(at)
    await fs.rm(disk, { recursive: true })
  })

  const steps = [
    "copying",
    "marked",
    "copied",
    "switching",
    "placed",
    "set-aside",
    "unlinked",
    "linked",
    "finished",
  ] as const
  // `placed` is only made on the way out, `unlinked` only on the way back.
  const ways = [
    { way: "out", skip: "unlinked" },
    { way: "back", skip: "placed" },
    { way: "on", skip: "unlinked" },
  ] as const
  for (const { way, skip } of ways)
    test.if(posix).concurrent.each(steps.filter((step) => step !== skip))(
      `recovers on the way ${way} from dying at: %s`,
      async (step) => {
        await using at = await setup()
        const to = { out: at.target, back: at.data, on: path.join(at.root, "third", "opencode") }[way]
        if (way !== "out") {
          await schedule(at, at.target)
          await start(at)
        }
        await schedule(at, to)
        const died = await $`${process.execPath} ${starter} ${at.data} ${at.state} ${step}`.nothrow().quiet()
        expect(died.exitCode).toBe(137)
        // Something else, such as a client's log, may take the usual path while nothing is there.
        if (!existsSync(at.data)) {
          await fs.rm(at.data, { force: true })
          await fs.mkdir(path.join(at.data, "log"), { recursive: true })
          await fs.writeFile(path.join(at.data, "log", "stray.log"), "stray")
        }
        await start(at)
        expect(await fs.realpath(at.data)).toBe(to)
        await intact(at)
        const after = await record(at)
        expect(after.job).toBeUndefined()
        expect(after.last?.outcome).toBe("done")
        expect(messages(after.old[0]!.path)).toEqual(["hello"])
        expect(existsSync(`${to}.partial`)).toBe(false)
        const strays = (await beside(path.dirname(at.data))).filter((name) => name.includes(".stray-"))
        const found = await Promise.all(
          strays.map((name) => fs.readFile(path.join(path.dirname(at.data), name, "log", "stray.log"), "utf8")),
        )
        expect(found.every((text) => text === "stray")).toBe(true)
      },
      30_000,
    )

  test.if(posix)("dying while it undoes a move is recovered too", async () => {
    for (const step of ["undone-source", "undone-link"]) {
      await using at = await setup()
      await schedule(at, at.target)
      await start(at)
      await schedule(at, at.data)
      await $`${process.execPath} ${starter} ${at.data} ${at.state} unlinked`.nothrow().quiet()
      await $`${process.execPath} ${starter} ${at.data} ${at.state} ${step}`.nothrow().quiet()
      await start(at)
      expect((await fs.lstat(at.data)).isDirectory()).toBe(true)
      await intact(at)
    }
  })

  test.if(posix)("gives up after dying three times and leaves the data in place", async () => {
    await using at = await setup()
    await schedule(at, at.target)
    for (const _ of [1, 2, 3])
      await $`${process.execPath} ${starter} ${at.data} ${at.state} set-aside`.nothrow().quiet()
    await start(at)
    expect((await fs.lstat(at.data)).isDirectory()).toBe(true)
    await intact(at)
    expect((await record(at)).last?.outcome).toBe("failed")
    expect(await beside(path.dirname(at.target))).toEqual([])
    expect(await beside(path.dirname(at.data))).toEqual(["opencode"])
  })

  test("a failure at any step puts everything back and is not tried again", async () => {
    for (const way of ["out", "back"] as const)
      for (const step of steps.slice(0, -1)) {
        await using at = await setup()
        if (way === "back") {
          await schedule(at, at.target)
          await start(at)
        }
        const before = await fs.realpath(at.data)
        const kept = (await record(at)).old
        const to = way === "out" ? at.target : at.data
        await schedule(at, to)
        // Takes the copy away, so that whatever comes next cannot work.
        const broken = { at: "" }
        const { id } = (await record(at)).job!
        await start(at, (now) => {
          if (now !== step) return
          broken.at = now
          for (const folder of [`${to}.partial`, to])
            if (existsSync(path.join(folder, RelocationFiles.MARKER))) {
              const mark = require("node:fs").readFileSync(path.join(folder, RelocationFiles.MARKER), "utf8")
              if (mark.trim() === id) require("node:fs").rmSync(folder, { recursive: true })
            }
          if (now === "copying") require("node:fs").mkdirSync(`${to}.partial/in the way`, { recursive: true })
        })
        if (broken.at === "") continue
        expect(await fs.realpath(at.data)).toBe(before)
        await intact(at)
        const after = await record(at)
        expect(after.job).toBeUndefined()
        expect(after.last?.outcome).toBe("failed")
        expect(after.last?.reason).toMatch(/\.$/)
        expect(after.old).toEqual(kept)
      }
  })

  test("waits while a database connection of another process is open", async () => {
    await using at = await setup()
    await schedule(at, at.target)
    const other = Bun.spawn(
      [
        process.execPath,
        "-e",
        `const { Database } = require("bun:sqlite"); const db = new Database(${JSON.stringify(path.join(at.data, "opencode.db"))}); db.query("SELECT * FROM message").all(); console.log("open"); setInterval(() => {}, 1000)`,
      ],
      { stdout: "pipe" },
    )
    await other.stdout.getReader().read()
    await start(at)
    expect((await fs.lstat(at.data)).isDirectory()).toBe(true)
    const waiting = await record(at)
    expect(waiting.job).toMatchObject({ phase: "scheduled", attempts: 0 })
    expect(waiting.job?.reason).toMatch(/using the data folder/)
    // The server that found the folder in use opens it next, so another start leaves it alone for a moment.
    other.kill()
    await other.exited
    await start(at)
    expect((await record(at)).job?.phase).toBe("scheduled")
    const { after: _, ...job } = waiting.job!
    await Effect.runPromise(at.store.write({ ...waiting, job }))
    await start(at)
    expect(await fs.realpath(at.data)).toBe(at.target)
    await intact(at)
  })

  test("notices data written during the switch, and keeps it", async () => {
    await using at = await setup()
    await schedule(at, at.target)
    await start(at, (step) => {
      if (step !== "switching") return
      const db = new Database(path.join(at.data, "opencode.db"))
      db.run("INSERT INTO message VALUES ('late')")
      db.close()
    })
    expect((await fs.lstat(at.data)).isDirectory()).toBe(true)
    expect(messages(at.data)).toEqual(["hello", "late"])
    expect((await record(at)).last?.outcome).toBe("failed")
    expect(existsSync(at.target)).toBe(false)
  })

  test("two servers that start together make the move once", async () => {
    await using at = await setup()
    await schedule(at, at.target)
    const runs = await Promise.all(
      [1, 2, 3].map(() => $`${process.execPath} ${starter} ${at.data} ${at.state}`.nothrow().quiet()),
    )
    expect(runs.map((run) => run.exitCode)).toEqual([0, 0, 0])
    expect(await fs.realpath(at.data)).toBe(at.target)
    expect((await record(at)).old).toHaveLength(1)
    await intact(at)
  })

  test("refuses a damaged database and changes nothing", async () => {
    await using at = await setup()
    const file = path.join(at.data, "opencode.db")
    const bytes = await fs.readFile(file)
    bytes.fill(0xff, 4096, 8192)
    await fs.writeFile(file, bytes)
    await schedule(at, at.target)
    await start(at)
    expect((await record(at)).last?.outcome).toBe("failed")
    expect((await fs.lstat(at.data)).isDirectory()).toBe(true)
    expect((await fs.readFile(file)).equals(bytes)).toBe(true)
    expect(existsSync(at.target)).toBe(false)
  })

  test("never overwrites what came to be at the target", async () => {
    await using at = await setup()
    await schedule(at, at.target)
    await fs.mkdir(at.target, { recursive: true })
    await fs.writeFile(path.join(at.target, "theirs"), "keep")
    await start(at)
    expect((await record(at)).last?.outcome).toBe("failed")
    expect(await fs.readFile(path.join(at.target, "theirs"), "utf8")).toBe("keep")
    await intact(at)
  })

  test("stops a server whose moved data cannot be found, rather than begin with none", async () => {
    await using at = await setup()
    await schedule(at, at.target)
    await start(at)
    await fs.rename(at.target, `${at.target}-unplugged`)
    const error = await Effect.runPromise(Effect.flip(RelocationMove.atStart({ data: at.data, state: at.state })))
    expect(error.reason).toContain("Connect that disk")
    await fs.rename(`${at.target}-unplugged`, at.target)
    await start(at)
    await intact(at)
  })

  test("damaged notes keep no server from data that is in its place", async () => {
    await using at = await setup()
    await schedule(at, at.target)
    const notes = path.join(at.state, "relocation")
    for (const name of await fs.readdir(notes)) await fs.writeFile(path.join(notes, name), "{")
    await start(at)
    await intact(at)
    await fs.rename(at.data, `${at.data}-away`)
    const error = await Effect.runPromise(Effect.flip(RelocationMove.atStart({ data: at.data, state: at.state })))
    expect(error.reason).toContain("cannot be read")
  })

  test("a move that could not be written down is finished later, with what was written since", async () => {
    await using at = await setup()
    await schedule(at, at.target)
    const before = await record(at)
    await start(at)
    const db = new Database(path.join(at.data, "opencode.db"))
    db.run("INSERT INTO message VALUES ('newer')")
    db.close()
    await Effect.runPromise(at.store.write({ ...before, job: { ...before.job!, phase: "switching", attempts: 3 } }))
    await start(at)
    expect(await fs.realpath(at.data)).toBe(at.target)
    expect(messages(at.data)).toEqual(["hello", "newer"])
    expect((await record(at)).last?.outcome).toBe("done")
  })

  test("worktrees the server made keep their chats, their undo history and their repository", async () => {
    await using at = await setup()
    const repository = path.join(at.root, "repository")
    const git = (cwd: string, ...args: string[]) =>
      $`git -c user.name=t -c user.email=t@t ${args}`.cwd(cwd).quiet().text()
    await fs.mkdir(repository)
    await git(repository, "init", "-q")
    await git(repository, "commit", "-q", "--allow-empty", "-m", "first")
    const check = async (name: string) => {
      const worktree = path.join(await fs.realpath(at.data), "worktree", "ab", name)
      const db = new Database(path.join(at.data, "opencode.db"))
      const stored = [
        db.query("SELECT directory FROM worktree WHERE directory LIKE ?").get(`%${name}`),
        db.query("SELECT directory FROM session_v2 WHERE directory LIKE ?").get(`%${name}`),
      ]
      db.close()
      expect(stored).toEqual([{ directory: worktree }, { directory: worktree }])
      expect(existsSync(path.join(at.data, "snapshot", "project", Hash.fast(worktree)))).toBe(true)
      expect(await git(repository, "worktree", "list", "--porcelain")).not.toContain("prunable")
      expect(await git(worktree, "status", "--porcelain")).toBe("")
    }
    const make = async (name: string) => {
      const worktree = path.join(await fs.realpath(at.data), "worktree", "ab", name)
      await git(repository, "worktree", "add", "-q", "--detach", worktree)
      await fs.mkdir(path.join(at.data, "snapshot", "project", Hash.fast(worktree)), { recursive: true })
      const db = new Database(path.join(at.data, "opencode.db"))
      db.run("CREATE TABLE IF NOT EXISTS worktree (project_id, directory, PRIMARY KEY (project_id, directory))")
      db.run("CREATE TABLE IF NOT EXISTS session_v2 (id, directory)")
      db.run("INSERT INTO worktree VALUES ('project', ?)", [worktree])
      db.run("INSERT INTO session_v2 VALUES (?, ?)", [name, worktree])
      db.close()
    }
    await make("one")
    await schedule(at, at.target)
    await start(at)
    await check("one")
    await make("two")
    await schedule(at, at.data)
    await start(at)
    await check("one")
    await check("two")
  })
})

describe("checking a target", () => {
  const plan = async (at: Setup, target: string, input?: Partial<RelocationTarget.Input>) =>
    Effect.runPromise(
      RelocationTarget.plan({
        target,
        place: at.data,
        from: await fs.realpath(at.data),
        listing: await Effect.runPromise(RelocationFiles.list(at.data)),
        reserved: [at.state],
        projects: [],
        ...input,
      }),
    )
  const codes = async (...input: Parameters<typeof plan>) => (await plan(...input)).refusals.map((item) => item.code)

  test("accepts a new or empty folder and leaves nothing behind", async () => {
    await using at = await setup()
    const before = await beside(at.root)
    const found = await plan(at, at.target)
    expect(found).toMatchObject({ target: at.target, home: false, sameDisk: true, refusals: [] })
    expect(found.bytes).toBeGreaterThan(300_000)
    expect(found.free ?? 0).toBeGreaterThan(0)
    await fs.mkdir(at.target, { recursive: true })
    expect(await codes(at, at.target)).toEqual([])
    expect(await beside(at.root)).toEqual([...before, "disk"].toSorted())
    expect(await beside(path.dirname(at.data))).toEqual(["opencode"])
    expect(await beside(path.dirname(at.target))).toEqual(["opencode"])
  })

  test("refuses places that cannot or should not hold the data", async () => {
    await using at = await setup()
    const other = path.join(at.root, "other")
    await fs.mkdir(path.join(other, ".git"), { recursive: true })
    await fs.writeFile(path.join(at.root, "file"), "")
    await fs.symlink(at.data, path.join(at.root, "alias"))
    expect(await codes(at, "disk/opencode")).toEqual(["relative"])
    expect(await codes(at, at.data)).toEqual(["current"])
    expect(await codes(at, path.join(at.data, "inner"))).toEqual(["inside"])
    expect(await codes(at, path.join(at.root, "alias", "inner"))).toEqual(["inside"])
    expect(await codes(at, path.dirname(at.data))).toEqual(["inside"])
    expect(await codes(at, path.join(at.state, "data"))).toEqual(["reserved"])
    expect(await codes(at, path.join(other, "deep", "data"))).toEqual(["project"])
    expect(await codes(at, path.join(at.root, "work", "data"), { projects: [path.join(at.root, "work")] })).toEqual([
      "project",
    ])
    expect(await codes(at, other)).toEqual(["occupied"])
    expect(await codes(at, path.join(at.root, "file"))).toEqual(["occupied"])
    if (process.platform === "linux") expect(await codes(at, "/proc/opencode/data")).toEqual(["unwritable"])
  })

  test("a repository or project that holds the usual path as well is no reason to refuse", async () => {
    await using at = await setup()
    await fs.mkdir(path.join(at.root, ".git"))
    expect(await codes(at, at.target, { projects: [at.root, path.parse(at.root).root] })).toEqual([])
  })

  test("asks for the size of the data and a tenth more", async () => {
    await using at = await setup()
    const huge: RelocationFiles.Listing = new Map([["huge", { type: "file", size: 2 ** 52, mode: 0o600, time: 0 }]])
    expect(await codes(at, at.target, { listing: huge })).toEqual(["space"])
    expect(RelocationTarget.needs(1000)).toBe(1100)
  })

  test("reads the kernel's list of mounts", () => {
    expect(
      RelocationTarget.parseMounts(
        "36 35 98:0 / /media/My\\040Disk rw,noatime master:1 - ext4 /dev/sdb1 rw\n37 35 0:40 / /net rw - nfs4 host:/x rw\n",
      ),
    ).toEqual([
      { device: "98:0", path: "/media/My Disk", type: "ext4" },
      { device: "0:40", path: "/net", type: "nfs4" },
    ])
  })
})
