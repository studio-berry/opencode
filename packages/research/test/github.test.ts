import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { ResearchRecord } from "@opencode/research-record"
import { Store } from "@opencode/research-store"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { GitHub } from "../src/github"

// Real git over real bare repositories; only GitHub's REST API is played, by a local server that answers from them.
const root = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-github-"))
const remotes = path.join(root, "remotes")
const saved = process.env.GIT_CONFIG_GLOBAL
const posted: { route: string; body: Record<string, unknown> }[] = []
const publicRepositories = new Set<string>()
let made = 0

async function sh(cwd: string, ...args: string[]) {
  const child = Bun.spawn(args, { cwd, stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  return { stdout: stdout.trim(), stderr: stderr.trim(), code }
}

async function bare(fullName: string, format: string) {
  const directory = path.join(remotes, `${fullName}.git`)
  fs.mkdirSync(directory, { recursive: true })
  await sh(directory, "git", "init", "--quiet", "--bare", `--object-format=${format}`, "--initial-branch=main")
  // As GitHub does. Fetching single missing files stays off, so a publish that needed one would fail.
  await sh(directory, "git", "config", "uploadpack.allowFilter", "true")
  return directory
}

const info = (fullName: string) => ({
  full_name: fullName,
  html_url: `https://github.com/${fullName}`,
  private: !publicRepositories.has(fullName),
  default_branch: "main",
})

const server = Bun.serve({
  port: 0,
  async fetch(request) {
    const url = new URL(request.url)
    if (request.headers.get("authorization") !== "Bearer good")
      return Response.json({ message: "Bad credentials" }, { status: 401 })
    if (url.pathname === "/user") return Response.json({ login: "Me" })
    if (request.method === "POST") {
      const body = (await request.json()) as Record<string, unknown>
      posted.push({ route: url.pathname, body })
      const owner = url.pathname === "/user/repos" ? "me" : url.pathname.split("/")[2]
      const fullName = `${owner}/${body.name}`
      // One name stands for a GitHub that ignores the hash parameter.
      await bare(fullName, body.name === "ignored" ? "sha1" : "sha256")
      if (body.private === false) publicRepositories.add(fullName)
      return Response.json(info(fullName), { status: 201 })
    }
    const [, owner, name, rest] = /^\/repos\/([^/]+)\/([^/]+)(\/.*)?$/.exec(url.pathname)!
    const directory = path.join(remotes, `${owner}/${name}.git`)
    if (!fs.existsSync(directory)) return Response.json({ message: "Not Found" }, { status: 404 })
    if (rest === undefined) return Response.json(info(`${owner}/${name}`))
    if (rest === "/hash-algorithm")
      return Response.json({ hash_algorithm: (await sh(directory, "git", "rev-parse", "--show-object-format")).stdout })
    const shown = await sh(directory, "git", "show", `${url.searchParams.get("ref")}:manifest.json`)
    return shown.code === 0 ? new Response(shown.stdout) : Response.json({ message: "Not Found" }, { status: 404 })
  },
})
const host = { api: server.url.origin, git: pathToFileURL(remotes).href }

beforeAll(() => {
  fs.mkdirSync(remotes, { recursive: true })
  const config = path.join(root, "gitconfig")
  fs.writeFileSync(path.join(root, "ignore"), "*.bin\nblobs/\n")
  // A person's settings that would change bytes or leave files out, were the export not protected from them.
  fs.writeFileSync(
    config,
    `[user]\n\tname = Someone\n\temail = someone@example.com\n[core]\n\tautocrlf = true\n\texcludesFile = ${path.join(root, "ignore").replaceAll("\\", "/")}\n`,
  )
  process.env.GIT_CONFIG_GLOBAL = config
})
afterAll(() => {
  if (saved === undefined) delete process.env.GIT_CONFIG_GLOBAL
  else process.env.GIT_CONFIG_GLOBAL = saved
  void server.stop(true)
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 })
})

const claim = (id: string, projectId = "project-1") =>
  ResearchRecord.create({
    projectId,
    kind: "claim",
    schema: "claim@1",
    objectId: id,
    parent: "none",
    author: { voice: "researcher", id: "me" },
    context: "none",
    body: { text: `Union density fell (${id}).`, scope: "", addresses: "none" },
  })

/** A record of `commits` claims. The same count makes the same history, up to `last`. */
function record(commits: number, last?: string) {
  const store = Store.open(path.join(root, `record-${made++}`), { projectId: "project-1" })
  for (const index of Array(commits).keys())
    store.commit({ revisions: [claim(index === commits - 1 && last ? last : `claim-${index}`)] })
  return store
}

const publish = (reader: Store.Reader, name: string, options: { public?: boolean; token?: string } = {}) =>
  GitHub.publish({
    reader,
    repository: GitHub.parse(name),
    token: options.token ?? "good",
    host,
    public: options.public,
  })
const check = (reader: Store.Reader, name: string) =>
  GitHub.check({ reader, repository: GitHub.parse(name), token: "good", host })
const refusal = (promise: Promise<unknown>) =>
  promise.then(
    () => "it was not refused",
    (error: Error) => error.message,
  )
const log = (name: string, format: string) =>
  sh(path.join(remotes, `${name}.git`), "git", "log", `--format=${format}`, "main").then((result) => result.stdout)

const postedFor = (name: string) => posted.filter((item) => item.body.name === name)

// Each test has its own repositories, and spends its time waiting for git.
describe.concurrent("GitHub", () => {
  test("creates a private SHA-256 repository whose clone verifies, and names the head in the commit", async () => {
    const store = record(2)
    const published = await publish(store, "me/record")
    expect(postedFor("record")).toEqual([
      {
        route: "/user/repos",
        body: expect.objectContaining({ name: "record", private: true, hash_algorithm: "sha256" }),
      },
    ])
    const head = store.head()!
    expect(published).toMatchObject({
      created: true,
      changed: true,
      private: true,
      headSeq: 2,
      headDigest: head.digest,
    })
    expect(published.commit).toMatch(/^[0-9a-f]{64}$/)
    expect(await log("me/record", "%B")).toContain(`Research-Head: 2 ${head.digest}`)

    // Cloned with the settings that turn line endings into CRLF and ignore packed.bin.
    const clone = path.join(root, "clone")
    await sh(root, "git", "clone", "--quiet", `${host.git}/me/record.git`, clone)
    expect(await sh(clone, "node", "verify.mjs")).toMatchObject({ code: 0 })
    store.close()
  }, 60_000)

  test("adds a commit for what is new, pushes nothing when nothing is, and keeps files added on GitHub", async () => {
    const store = record(1)
    const first = await publish(store, "team/shared")
    expect(postedFor("shared")[0]?.route).toBe("/orgs/team/repos")
    expect(await publish(store, "team/shared")).toMatchObject({ changed: false, created: false, commit: first.commit })

    const clone = path.join(root, "edited")
    await sh(root, "git", "clone", "--quiet", `${host.git}/team/shared.git`, clone)
    fs.writeFileSync(path.join(clone, "LICENSE"), "CC0\n")
    await sh(clone, "git", "add", "LICENSE")
    await sh(clone, "git", "commit", "--quiet", "-m", "Add a licence")
    await sh(clone, "git", "push", "--quiet")

    store.commit({ revisions: [claim("claim-new")] })
    expect(await publish(store, "https://github.com/team/shared.git")).toMatchObject({ changed: true, headSeq: 2 })
    expect((await log("team/shared", "%s")).split("\n")).toEqual([
      "Publish the research record at commit 2",
      "Add a licence",
      "Publish the research record at commit 1",
    ])
    const files = await sh(path.join(remotes, "team/shared.git"), "git", "ls-tree", "--name-only", "main")
    expect(files.stdout.split("\n")).toContain("LICENSE")
    store.close()
  }, 60_000)

  test("refuses a SHA-1 repository, one that exists and one GitHub makes, before pushing anything", async () => {
    const store = record(1)
    await bare("me/old", "sha1")
    expect(await refusal(publish(store, "me/old"))).toContain("me/old is a SHA-1 repository")
    expect(await refusal(publish(store, "me/ignored"))).toContain("GitHub made me/ignored a SHA-1 repository")
    expect(await log("me/ignored", "%s")).toBe("")
    store.close()
  }, 60_000)

  test("refuses a public repository unless it was asked for, and one that holds other files", async () => {
    const store = record(1)
    await bare("me/open", "sha256")
    publicRepositories.add("me/open")
    expect(await refusal(publish(store, "me/open"))).toContain("me/open is public")
    expect(await publish(store, "me/open", { public: true })).toMatchObject({ private: false, changed: true })

    await bare("me/code", "sha256")
    const clone = path.join(root, "code")
    await sh(root, "git", "clone", "--quiet", `${host.git}/me/code.git`, clone)
    fs.writeFileSync(path.join(clone, "main.c"), "int main;\n")
    await sh(clone, "git", "add", "main.c")
    await sh(clone, "git", "commit", "--quiet", "-m", "Code")
    await sh(clone, "git", "push", "--quiet", "origin", "HEAD:main")
    expect(await refusal(publish(store, "me/code"))).toContain("already holds other files")
    expect(await log("me/code", "%s")).toBe("Code")
    store.close()
  }, 60_000)

  test("shows a record that was cut short or rewritten after it was published, and does not publish over it", async () => {
    const store = record(3)
    await publish(store, "me/witness")
    expect(await check(store, "me/witness")).toMatchObject({ headSeq: 3, problem: undefined })
    store.commit({ revisions: [claim("claim-later")] })
    expect((await check(store, "me/witness")).problem).toBeUndefined()

    const short = record(2)
    expect(short.verify().ok).toBe(true)
    expect((await check(short, "me/witness")).problem).toContain("this one ends at commit 2")
    const rewritten = record(3, "claim-changed")
    expect(rewritten.verify().ok).toBe(true)
    expect((await check(rewritten, "me/witness")).problem).toContain("its history was rewritten")
    expect(await refusal(publish(rewritten, "me/witness"))).toContain("Nothing was published")
    expect(await log("me/witness", "%s")).toBe("Publish the research record at commit 3")
    ;[store, short, rewritten].forEach((item) => item.close())
  }, 60_000)

  test("says why when the sign-in, the name or the record cannot be used", async () => {
    const store = record(1)
    expect(await refusal(publish(store, "me/unused", { token: "stale" }))).toContain("GitHub refused the sign-in")
    expect(await refusal(check(store, "me/nowhere"))).toContain("me/nowhere does not exist")
    expect(() => GitHub.parse("record")).toThrow("name one as owner/repo")
    expect(() => GitHub.parse("me/..")).toThrow("name one as owner/repo")
    const empty = record(0)
    expect(await refusal(publish(empty, "me/empty"))).toContain("nothing to publish")
    expect([...postedFor("unused"), ...postedFor("empty")]).toEqual([])
    ;[store, empty].forEach((item) => item.close())
  })
})
