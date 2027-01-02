import { describe, expect, test } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Effect } from "effect"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { FSUtil } from "@opencode/util/fs-util"
import { OverleafFolder } from "../src/overleaf/folder"
import { OverleafGit } from "../src/overleaf/git"
import { OverleafNames } from "../src/overleaf/names"
import { OverleafPlan } from "../src/overleaf/plan"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"

const it = testEffect(LayerNode.compile(FSUtil.node))
const ID = "0123456789abcdef01234567"

test("OverleafNames reads a project's address and nothing else", () => {
  for (const address of [
    `https://www.overleaf.com/project/${ID}`,
    ` https://overleaf.com/project/${ID}/?x=1#y `,
    `https://git.overleaf.com/${ID}`,
    `git clone https://git@git.overleaf.com/${ID}`,
  ])
    expect(OverleafNames.parseProject(address)).toBe(ID)
  for (const address of [
    ID,
    `http://www.overleaf.com/project/${ID}`,
    `https://www.overleaf.com.example.org/project/${ID}`,
    `https://example.org/www.overleaf.com/project/${ID}`,
    `https://www.overleaf.com@example.org/project/${ID}`,
    `https://git:olp_x@git.overleaf.com/${ID}`,
    `https://git.overleaf.com:8443/${ID}`,
    `https://git.overleaf.com/${ID}/../x`,
    `https://git.overleaf.com/${ID}/x`,
    `https://www.overleaf.com/read/abcdefghijkl`,
    `https://www.overleaf.com/project/${ID}0`,
  ])
    expect(OverleafNames.parseProject(address)).toBeUndefined()
})

test("OverleafNames keeps names that are unsafe on any system out", () => {
  for (const name of ["main.tex", "figures/é 1.pdf", "console.tex", "log/a.tex", "a.b.c"])
    expect(OverleafNames.skip(name)).toBeUndefined()
  for (const name of ["../x", "/x", "a//b", "a\\b", "C:x", "aux.tex", "x/CON", "a.", "a ", "a\nb", "\uFFFD.tex"])
    expect(OverleafNames.skip(name)).toBe("name")
  for (const name of [".git/config", "a/.hidden/b"]) expect(OverleafNames.skip(name)).toBe("hidden")
  for (const name of ["main.log", "main.synctex.gz", "main.run.xml", "main.tex~"])
    expect(OverleafNames.skip(name)).toBe("build")
})

describe("OverleafPlan", () => {
  const side = (files: Record<string, string>, skipped: OverleafPlan.Side["skipped"] = []) => ({
    files: new Map(Object.entries(files)),
    skipped,
  })
  const base = (files: Record<string, string>) => new Map(Object.entries(files))

  test("never reads a skipped entry as a deletion", () => {
    const plan = OverleafPlan.make(
      base({ "big.pdf": "1", "figures/a.png": "2" }),
      side({ "main.tex": "3" }, [
        { path: "big.pdf", reason: "large" },
        { path: "figures", reason: "link" },
      ]),
      side({ "big.pdf": "1", "figures/a.png": "2", "main.tex": "3" }),
    )
    expect(plan.push).toEqual([])
    expect(plan.pull).toEqual([])
    expect(plan.conflicts).toEqual([])
  })

  test("leaves names alone that are one file on some systems, or a file here and a folder there", () => {
    const plan = OverleafPlan.make(
      base({}),
      side({ "Fig.png": "1", notes: "2" }),
      side({ "fig.png": "3", "notes/a.tex": "4", "x/One.tex": "5", "X/two.tex": "6", "ok.tex": "7" }),
    )
    expect(plan.pull.map((item) => item.path)).toEqual(["ok.tex"])
    expect(plan.push).toEqual([])
    expect(plan.skipped.map((item) => [item.path, item.reason])).toEqual(
      ["Fig.png", "X/two.tex", "fig.png", "notes", "notes/a.tex", "x/One.tex"].map((name) => [name, "clash"]),
    )
  })

  test("carries a rename that changes only case, deleting first", () => {
    const here = OverleafPlan.make(base({ "Fig.png": "1" }), side({ "fig.png": "1" }), side({ "Fig.png": "1" }))
    expect(here.push).toEqual([
      { path: "Fig.png", mine: undefined },
      { path: "fig.png", mine: "1" },
    ])
    const there = OverleafPlan.make(base({ "a.png": "1" }), side({ "a.png": "1" }), side({ "A.png": "1" }))
    expect(there.pull.map((item) => [item.path, item.theirs])).toEqual([
      ["a.png", undefined],
      ["A.png", "1"],
    ])
  })
})

describe("OverleafGit", () => {
  test("finds the main branch, also of an empty project or an old server", () => {
    const sha = "a".repeat(40)
    expect(OverleafGit.parseHead(`ref: refs/heads/main\tHEAD\n${sha}\tHEAD\n${sha}\trefs/heads/main\n`)).toEqual({
      branch: "main",
      commit: sha,
    })
    expect(OverleafGit.parseHead(`${sha}\tHEAD\n${sha}\trefs/heads/work\n`)).toEqual({ branch: "work", commit: sha })
    expect(OverleafGit.parseHead("")).toEqual({ branch: "master" })
  })

  test("tells a bad token, no access and no connection apart", () => {
    const url = `https://git.overleaf.com/${ID}/`
    expect(OverleafGit.classify(`fatal: Authentication failed for '${url}'`)).toBe("token")
    expect(OverleafGit.classify(`fatal: unable to access '${url}': The requested URL returned error: 403`)).toBe(
      "access",
    )
    expect(OverleafGit.classify(`fatal: repository '${url}' not found`)).toBe("access")
    expect(OverleafGit.classify(`fatal: unable to access '${url}': Could not resolve host: git.overleaf.com`)).toBe(
      "offline",
    )
    expect(OverleafGit.classify("error: failed to push some refs")).toBe("failed")
  })
})

describe("OverleafFolder", () => {
  it.live("changes a file only while it is the one that was compared", () =>
    Effect.gen(function* () {
      const root = (yield* tmpdirScoped()).path
      const paper = path.join(root, "paper")
      const outside = path.join(root, "outside")
      yield* Effect.promise(async () => {
        await fs.mkdir(paper)
        await fs.mkdir(outside)
        await fs.writeFile(path.join(paper, "a.tex"), "edited since")
        await fs.symlink(outside, path.join(paper, "away"))
      })
      const folder = OverleafFolder.make(yield* FSUtil.Service, paper, path.join(root, "kept"))
      const bytes = Buffer.from("from Overleaf")
      const compared = OverleafFolder.idOf(Buffer.from("as compared"))

      expect(yield* folder.put("a.tex", bytes, compared)).toBe(false)
      expect(yield* folder.put("a.tex", bytes, undefined)).toBe(false)
      expect(yield* folder.remove("a.tex", compared)).toBe(false)
      expect(yield* folder.put("away/b.tex", bytes, undefined)).toBe(false)
      expect(yield* Effect.promise(() => fs.readFile(path.join(paper, "a.tex"), "utf8"))).toBe("edited since")
      expect(yield* Effect.promise(() => fs.readdir(outside))).toEqual([])
      expect((yield* folder.scan).skipped).toEqual([{ path: "away", reason: "link" }])

      const now = OverleafFolder.idOf(Buffer.from("edited since"))
      expect(yield* folder.put("a.tex", bytes, now)).toBe(true)
      expect(yield* folder.put("new/b.tex", bytes, undefined)).toBe(true)
      expect(yield* folder.remove("a.tex", OverleafFolder.idOf(bytes))).toBe(true)
      expect((yield* Effect.promise(() => fs.readdir(paper))).toSorted()).toEqual(["away", "new"])
      expect(yield* Effect.promise(() => fs.readFile(path.join(root, "kept", "a.tex"), "utf8"))).toBe("from Overleaf")
    }),
  )
})
