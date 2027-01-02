import { describe, expect } from "bun:test"
import { $ } from "bun"
import fs from "node:fs/promises"
import path from "node:path"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Project } from "@opencode/core/project"
import { AbsolutePath } from "@opencode/core/schema"
import { Evidence } from "@opencode/research/evidence"
import { Record as ResearchRecord } from "@opencode/research/record"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Effect } from "effect"
import { initGit } from "../fixture/git"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"

// A project's id follows its origin remote, else its root commit, else its folder. A research record is hashed under
// the id it was created with, so it must keep opening, under that id, when the project's own id changes.

const it = testEffect(AppNodeBuilder.build(LayerNode.group([Project.node, Database.node, Bus.node])))

/** Starts a run as the research plugin does: on the record opened under the project id OpenCode resolves now. */
const research = Effect.fn(function* (directory: string) {
  const project = yield* Project.Service
  const id = (yield* project.resolve(AbsolutePath.make(directory))).id
  return yield* Effect.acquireUseRelease(
    Effect.sync(() => ResearchRecord.handle(directory, id)),
    (handle) =>
      Effect.sync(() => {
        const store = handle.get()!
        Evidence.protocol(
          store,
          {
            program: "research@test",
            context: {
              run: "none",
              session: "session-lead",
              message: "message-1",
              call: "call-1",
              initiator: { voice: "agent", id: "research" },
            },
          },
          {
            question: "Why did wage inequality rise?",
            scope: { in: ["United States"], out: [] },
            subquestions: [{ id: "unions", text: "How much did union decline contribute?" }],
            criteria: [],
            plan: "Read the labour economics literature.",
            effort: "fast",
          },
        )
        const verified = store.verify()
        return { id, record: store.projectId, commits: verified.headSeq, problems: verified.problems }
      }),
    (handle) => Effect.sync(handle.release),
  )
})

describe("a research record outlives its project's id", () => {
  it.live("when an origin remote is added, and then changed", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      yield* Effect.promise(async () => {
        await initGit(tmp.path)
        await $`git commit --allow-empty -m root`.cwd(tmp.path).quiet()
      })
      const created = yield* research(tmp.path)
      expect(created).toEqual({ id: created.id, record: created.id, commits: 1, problems: [] })

      yield* Effect.promise(() => $`git remote add origin git@github.com:owner/repo.git`.cwd(tmp.path).quiet())
      const added = yield* research(tmp.path)
      expect(added.id).not.toBe(created.id)
      expect(added).toEqual({ id: added.id, record: created.id, commits: 2, problems: [] })

      yield* Effect.promise(() => $`git remote set-url origin git@github.com:other/fork.git`.cwd(tmp.path).quiet())
      const changed = yield* research(tmp.path)
      expect(changed.id).not.toBe(added.id)
      expect(changed).toEqual({ id: changed.id, record: created.id, commits: 3, problems: [] })
    }),
  )

  it.live("when a folder outside git is moved", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const before = path.join(tmp.path, "before")
      const after = path.join(tmp.path, "after")
      yield* Effect.promise(() => fs.mkdir(before))
      const created = yield* research(before)
      yield* Effect.promise(() => fs.rename(before, after))
      const moved = yield* research(after)
      expect(moved.id).not.toBe(created.id)
      expect(moved).toEqual({ id: moved.id, record: created.id, commits: 2, problems: [] })
    }),
  )
})
