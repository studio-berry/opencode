export * as OverleafSync from "./sync.js"

import type { Overleaf } from "@opencode/schema/overleaf"
import { FSUtil } from "@opencode/util/fs-util"
import type { AppProcess } from "@opencode/util/process"
import { Clock, Effect, Exit } from "effect"
import path from "path"
import { OverleafFolder } from "./folder.js"
import { OverleafGit } from "./git.js"
import { OverleafNames } from "./names.js"
import { OverleafPlan } from "./plan.js"
import { OverleafProblem } from "./problem.js"
import { OverleafStore } from "./store.js"

/** Brings one paper's folder and its Overleaf project together, and settles conflicts the way the person picks. */

/** How often a sync compares again when either side changes under it. */
const ROUNDS = 4
const MAX_SKIPPED = 200

export type Refusal = { readonly type: "conflict" | "invalid"; readonly message: string }

export const make = (fs: FSUtil.Interface, processes: AppProcess.Interface, store: OverleafStore.Store) => {
  const open = Effect.fnUntraced(function* (id: string) {
    const token = yield* store.token.get
    if (token === undefined) return yield* OverleafProblem.failure("token", "Add your Overleaf token to sync.")
    yield* fs.writeWithDirs(store.askpass, OverleafGit.ASKPASS, 0o700).pipe(Effect.orDie)
    return OverleafGit.make(fs, processes, { clone: store.clone(id), askpass: store.askpass, token, id })
  })

  const folderOf = Effect.fnUntraced(function* (link: OverleafStore.Link) {
    const root = path.join(link.root, ...link.folder.split("/"))
    // The folder was inside the project when it was linked. A link put in its place could lead anywhere.
    const real = yield* fs.realPath(root).pipe(Effect.orElseSucceed(() => undefined))
    if (real === undefined || !FSUtil.contains(link.root, real) || path.relative(root, real) !== "")
      return yield* OverleafProblem.failure("folder")
    const stamp = new Date(yield* Clock.currentTimeMillis).toISOString().replaceAll(/[:.]/g, "-")
    return OverleafFolder.make(fs, real, path.join(store.kept(link.id), stamp))
  })

  /** One sync. What it got done is saved even when it stops early, so the next one starts from there. */
  const run = Effect.fnUntraced(function* (link: OverleafStore.Link) {
    const before = yield* store.status.get(link.id)
    const base = new Map(Object.entries(before.base))
    const done = { pulled: 0, pushed: 0 }
    const seen: { plan?: OverleafPlan.Plan } = {}

    const work = Effect.gen(function* () {
      const clone = yield* open(link.id)
      const folder = yield* folderOf(link)

      const round = (left: number): Effect.Effect<void, OverleafProblem.Failure> =>
        Effect.gen(function* () {
          const head = yield* clone.head
          const theirs = yield* clone.files(head)
          const mine = yield* folder.scan
          const plan = OverleafPlan.make(base, mine, theirs)
          // An unmounted disk or a project emptied by accident looks like everything was deleted.
          if (
            (mine.files.size === 0 && plan.push.some((item) => item.mine === undefined)) ||
            (theirs.files.size === 0 && plan.pull.some((item) => item.theirs === undefined))
          )
            return yield* OverleafProblem.failure("empty")
          seen.plan = plan
          for (const item of plan.settled) settle(base, item.path, item.id)

          // Each file is read again here, and what is pushed is exactly what was compared.
          const ready = yield* Effect.forEach(plan.push, (item) =>
            Effect.gen(function* () {
              if (item.mine === undefined)
                return (yield* folder.current(item.path)) === undefined ? [{ path: item.path, id: undefined }] : []
              const bytes = yield* folder.read(item.path, item.mine)
              return bytes === undefined ? [] : [{ path: item.path, id: yield* clone.store(bytes) }]
            }),
          ).pipe(Effect.map((items) => items.flat()))
          const pushed = ready.length === 0 || (yield* clone.push(head, theirs.commit, ready))
          if (pushed) {
            for (const item of ready) settle(base, item.path, item.id)
            done.pushed += ready.length
          }

          const pulled = yield* Effect.forEach(plan.pull, (item) =>
            (item.theirs === undefined
              ? // Nothing here to delete would have been settled, so `mine` is always there.
                folder.remove(item.path, item.mine!)
              : clone.read(item.theirs).pipe(Effect.flatMap((bytes) => folder.put(item.path, bytes, item.mine)))
            ).pipe(
              Effect.tap((applied) =>
                Effect.sync(() => {
                  if (!applied) return
                  settle(base, item.path, item.theirs)
                  done.pulled += 1
                }),
              ),
            ),
          )
          if (pushed && ready.length === plan.push.length && pulled.every((applied) => applied)) return
          if (left <= 1) return yield* OverleafProblem.failure("busy")
          return yield* round(left - 1)
        })
      yield* round(ROUNDS)
    })

    const save = Effect.fnUntraced(function* (problem: Overleaf.Problem | undefined) {
      const skipped = seen.plan?.skipped ?? before.skipped
      const now = yield* Clock.currentTimeMillis
      const synced = problem === undefined ? now : before.synced
      yield* store.status.set(link.id, {
        base: Object.fromEntries(base),
        ...(synced === undefined ? {} : { synced }),
        pulled: done.pulled,
        pushed: done.pushed,
        conflicts: seen.plan?.conflicts ?? before.conflicts,
        skipped: skipped.slice(0, MAX_SKIPPED),
        skippedTotal: seen.plan === undefined ? before.skippedTotal : skipped.length,
        ...(problem === undefined ? {} : { problem: { kind: problem.kind, message: problem.message } }),
      })
    })

    yield* work.pipe(
      Effect.matchEffect({
        onSuccess: () => save(undefined),
        onFailure: (problem) =>
          save(problem).pipe(
            Effect.andThen(
              // The private copy can be made again, and a lock a killed Git left in it would stop every later sync.
              problem.kind === "failed"
                ? fs.remove(store.clone(link.id), { recursive: true, force: true }).pipe(Effect.ignore)
                : Effect.void,
            ),
          ),
      }),
      Effect.onExit((exit) =>
        Exit.isSuccess(exit)
          ? Effect.void
          : save(OverleafProblem.failure("failed", "The sync was stopped before it finished. Sync again to finish.")),
      ),
    )
  })

  return {
    run,
    /** Fails with the reason when Overleaf cannot be reached or refuses. */
    check: (id: string) =>
      open(id).pipe(
        Effect.flatMap((clone) => clone.head),
        Effect.asVoid,
      ),
    /**
     * Makes the person's choice the only change left for a file, so the next `run` carries it out like any other. The
     * paper's status is new either way.
     */
    settle: Effect.fnUntraced(function* (
      link: OverleafStore.Link,
      input: { readonly path: string; readonly version: string; readonly choice: Overleaf.Choice },
    ) {
      const refuse = (type: Refusal["type"], message: string) => Effect.fail<Refusal>({ type, message })
      const status = yield* store.status.get(link.id)
      if (!status.conflicts.some((item) => item.path === input.path))
        return yield* refuse("conflict", "This conflict is already settled.")
      const clone = yield* open(link.id)
      const folder = yield* folderOf(link)
      const theirs = yield* clone.files(yield* clone.head)
      const mine = yield* folder.current(input.path)
      const there = theirs.files.get(input.path)
      if (OverleafPlan.versionOf(mine, there) !== input.version)
        return yield* refuse("conflict", "The file changed since you looked. Check it again.")

      if (input.choice === "both") {
        if (mine === undefined || there === undefined)
          return yield* refuse("invalid", "One side deleted this file, so there is only one copy to keep.")
        const taken = new Set(
          [...(yield* folder.scan).files.keys(), ...theirs.files.keys()].map((name) => OverleafNames.fold(name)),
        )
        const bytes = yield* clone.read(there)
        const name = siblings(input.path).find((name) => !taken.has(OverleafNames.fold(name)))
        if (name === undefined || !(yield* folder.put(name, bytes, undefined)))
          return yield* refuse("conflict", "The folder changed meanwhile. Try again.")
      }
      // Overleaf's copy is about to take the place of this one, which no history holds yet.
      if (input.choice === "theirs" && mine !== undefined && there !== undefined) yield* folder.copy(input.path)

      const base = new Map(Object.entries(status.base))
      settle(base, input.path, input.choice === "theirs" ? mine : there)
      yield* store.status.set(link.id, {
        ...status,
        base: Object.fromEntries(base),
        conflicts: status.conflicts.filter((item) => item.path !== input.path),
      })
    }),
  }
}
export type Sync = ReturnType<typeof make>

function settle(base: Map<string, string>, file: string, id: string | undefined) {
  if (id === undefined) return void base.delete(file)
  base.set(file, id)
}

/** Names for Overleaf's copy next to `file`, best first, that LaTeX can take without quoting. */
function siblings(file: string) {
  const extension = path.posix.extname(file)
  const stem = file.slice(0, file.length - extension.length)
  return Array.from({ length: 99 }, (_, index) => `${stem}-overleaf${index === 0 ? "" : `-${index + 1}`}${extension}`)
}
