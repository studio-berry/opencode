export * as PublishingPlugin from "./publishing.js"

import { define } from "@opencode/plugin/effect/plugin"
import { Publishing } from "@opencode/schema/publishing"
import { unattended } from "@opencode/schema/session-metadata"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { AppProcess } from "@opencode/util/process"
import { and, eq, inArray, lt, or } from "drizzle-orm"
import { Effect, Fiber, Stream } from "effect"
import path from "path"
import { Database } from "../database/database.js"
import { KeyedMutex } from "../effect/keyed-mutex.js"
import { Environment } from "../environment/index.js"
import { Location } from "../location.js"
import { Project } from "../project.js"
import { ProjectTable } from "../project/sql.js"
import { PublishingGit } from "../publishing/git.js"
import { PublishingGitHub } from "../publishing/github.js"
import { PublishingInspect } from "../publishing/inspect.js"
import { PublishingStore } from "../publishing/store.js"
import { Session } from "../session.js"
import { SessionTable } from "../session/sql.js"
import { WorktreeTable } from "../worktree/sql.js"

/**
 * Puts a project on GitHub in a private repository and keeps it up to date, through the person's own `gh` sign-in. It
 * serves the settings page over the `opencode.publishing` RPC, uploads committed work after a chat turn when the
 * project's switch is on, and publishes new projects by themselves when the global switch is.
 */

/** Uploads a person waits for may take this long; the ones after a chat turn get less. */
const ASKED_TIMEOUT = "20 minutes"
const SYNC_TIMEOUT = "5 minutes"
/** How long a call waits for its upload. A longer one goes on, and the page follows it. */
const ANSWER_WITHIN = "45 seconds"
/** Checks kept for a `publish` or `push` to name. */
const KEPT_CHECKS = 8

// One upload at a time per clone, whichever of its worktrees asks: they share the remote and its record.
const uploads = KeyedMutex.makeUnsafe<string>()
const working = new Map<string, number>()
/** Clones with an upload after a turn already waiting. It will see every commit made until it starts. */
const waiting = new Set<string>()

const FAILED = {
  missing: "Install the GitHub command line tool first.",
  signed_out: "Sign in to GitHub first.",
  unreachable: "GitHub could not be reached. Try again.",
} as const
const refusal = (failure: PublishingGitHub.Failure) =>
  failure.result === "missing" || failure.result === "signed_out" || failure.result === "unreachable"
    ? FAILED[failure.result]
    : failure.taken
      ? "You already have a repository with this name there. Choose another name."
      : "GitHub did not create the repository. Check that you can create repositories there."

export const Plugin = define({
  id: "opencode.publishing",
  effect: Effect.fn("PublishingPlugin")(function* (ctx) {
    const { db } = yield* Database.Service
    const environment = yield* Environment.Service
    const fs = yield* FSUtil.Service
    const global = yield* Global.Service
    const location = yield* Location.Service
    const processes = yield* AppProcess.Service
    const sessions = yield* Session.Service
    const scope = yield* Effect.scope

    const store = PublishingStore.make(fs, global.data)
    const git = PublishingGit.make(processes.run, fs, location.directory)
    const github = PublishingGitHub.make(processes.run, location.directory)
    const inspect = PublishingInspect.make(git, processes.runStream)
    // An app-made folder or a machine elsewhere is not a project of this computer to publish.
    const eligible =
      environment.local && location.project.id !== Project.ID.global && !location.project.id.startsWith("scratch-")
    const facts = eligible ? git.facts : Effect.undefined
    const suggestedName = PublishingGitHub.suggestName(path.basename(location.project.canonical))

    const [account, forgetAccount] = yield* Effect.cachedInvalidateWithTTL(Effect.exit(github.account), "1 minute")
    const checks = new Map<string, PublishingInspect.Inspection>()

    // ── What the page shows ──────────────────────────────────────────────────────────────────────────────────────

    const accountInfo = Effect.gen(function* () {
      const answer = yield* Effect.flatten(account).pipe(Effect.result)
      const state = yield* store.get
      const base = {
        command: PublishingGitHub.SIGN_IN,
        ...(state.newProjects === undefined ? {} : { newProjects: { owner: state.newProjects.owner } }),
      }
      if (answer._tag === "Success") return { ...base, state: "signed_in" as const, ...answer.success }
      const result = answer.failure.result
      return {
        ...base,
        state: result === "missing" || result === "signed_out" ? result : ("unreachable" as const),
        owners: [],
      }
    })

    const target = (found: PublishingGit.Facts, entry: PublishingStore.Entry | undefined) => {
      const published = entry?.repository
      if (published !== undefined) {
        const remote = found.remotes.find((item) => item.name === published.remote)
        return { ...published, intact: remote?.github !== undefined && PublishingGitHub.same(remote.github, published) }
      }
      const remote =
        found.remotes.find((item) => item.name === "origin" && item.github) ?? found.remotes.find((item) => item.github)
      return remote?.github && { ...remote.github, remote: remote.name, intact: true }
    }

    const project = Effect.gen(function* () {
      const found = yield* facts
      if (found === undefined)
        return { state: eligible ? ("not_git" as const) : ("unsupported" as const), working: false, suggestedName }
      const entry = yield* store.entry(found.key)
      const goal = target(found, entry)
      const [visibility, distance] = yield* Effect.all(
        [
          goal === undefined
            ? Effect.undefined
            : github.repository(goal).pipe(
                Effect.map((repository) => (repository.private ? ("private" as const) : ("public" as const))),
                Effect.orElseSucceed(() => undefined),
              ),
          goal === undefined || found.branch === undefined || found.head === undefined
            ? Effect.undefined
            : git.distance(goal.remote, found.branch),
        ],
        { concurrency: "unbounded" },
      )
      const state = () => {
        if (found.head === undefined) return "no_commits" as const
        if (goal !== undefined) return "github" as const
        return found.remotes.length === 0 ? ("no_remote" as const) : ("other" as const)
      }
      return {
        state: state(),
        ...(found.branch === undefined ? {} : { branch: found.branch }),
        ...(goal === undefined
          ? {}
          : {
              repository: {
                owner: goal.owner,
                name: goal.name,
                url: PublishingGitHub.url(goal),
                remote: goal.remote,
                ...(visibility === undefined ? {} : { visibility }),
                ...distance,
              },
            }),
        ...(entry?.repository === undefined ? {} : { publication: { uploaded: entry.uploaded, sync: entry.sync } }),
        working: working.has(found.key),
        ...(entry?.last === undefined ? {} : { last: entry.last }),
        suggestedName,
      }
    })

    const changed: Effect.Effect<void> = Effect.suspend(() => rpc.events.emit("changed", {})).pipe(
      Effect.catchCause((cause) => Effect.logWarning("failed to announce publishing", { cause })),
    )

    // ── Uploads ──────────────────────────────────────────────────────────────────────────────────────────────────

    /** Runs `body` as the clone's one upload, shown as working. */
    const exclusive = <A, E>(key: string, body: Effect.Effect<A, E>) =>
      Effect.acquireUseRelease(
        Effect.sync(() => working.set(key, (working.get(key) ?? 0) + 1)).pipe(Effect.andThen(changed)),
        () => uploads.withLock(key)(body),
        () =>
          Effect.sync(() => {
            const left = (working.get(key) ?? 1) - 1
            if (left === 0) working.delete(key)
            else working.set(key, left)
          }).pipe(Effect.andThen(changed)),
      )

    /** Notes how an attempt ended. One whose repository was disconnected or replaced meanwhile leaves no trace. */
    const record = (
      key: string,
      repository: PublishingStore.Repository | undefined,
      action: Publishing.Last["action"],
      result: Publishing.Result,
    ) =>
      store.change(key, (entry) => {
        const now = entry?.repository
        const unchanged =
          repository === undefined
            ? now === undefined && entry?.disconnected !== true
            : now !== undefined && PublishingGitHub.same(now, repository)
        if (!unchanged) return undefined
        const base = entry ?? PublishingStore.EMPTY
        return {
          ...base,
          uploaded: base.uploaded || (result === "done" && repository !== undefined),
          last: { action, result, time: Date.now() },
        }
      })

    /** Sends one checked commit, once GitHub confirms that the repository is still private. */
    const send = Effect.fnUntraced(function* (
      repository: PublishingStore.Repository,
      inspected: { readonly head: string; readonly branch: string },
      timeout: typeof ASKED_TIMEOUT | typeof SYNC_TIMEOUT,
    ) {
      const confirmed = yield* github.repository(repository).pipe(Effect.result)
      if (confirmed._tag === "Failure")
        return confirmed.failure.status === 404 ? ("remote_changed" as const) : confirmed.failure.result
      if (!confirmed.success.private) return "public" as const
      const now = yield* git.facts
      if (now === undefined || target(now, { ...PublishingStore.EMPTY, repository })?.intact !== true)
        return "remote_changed" as const
      return yield* git.push({ remote: repository.remote, ...inspected, timeout })
    })

    /** Uploads in the background, waits a while for it, and answers with the project as it is then. */
    const deliver = Effect.fnUntraced(function* (
      key: string,
      repository: PublishingStore.Repository,
      inspected: PublishingInspect.Inspection,
      action: Publishing.Last["action"],
    ) {
      const fiber = yield* exclusive(
        key,
        send(repository, inspected, ASKED_TIMEOUT).pipe(
          Effect.tap((result) => record(key, repository, action, result)),
        ),
      ).pipe(Effect.forkIn(scope, { startImmediately: true }))
      yield* Fiber.await(fiber).pipe(Effect.timeoutOption(ANSWER_WITHIN))
      return yield* project
    })

    const blocked = (inspected: PublishingInspect.Inspection): Publishing.Result | undefined => {
      if (inspected.check.large.length > 0) return "large"
      if (inspected.keys.length > 0) return "secrets"
      return inspected.check.complete ? undefined : "unchecked"
    }

    /** The check a person agreed to, if the project is still as they saw it. */
    const agreed = Effect.fnUntraced(function* (input: {
      readonly fingerprint: string
      readonly acknowledged?: boolean
    }) {
      const refuse = (type: "invalid" | "conflict", message: string) => Effect.fail({ type, message })
      const found = yield* facts
      const inspected = checks.get(input.fingerprint)
      if (
        found === undefined ||
        inspected === undefined ||
        found.head !== inspected.head ||
        found.branch !== inspected.branch
      )
        return yield* refuse("conflict", "The project changed since it was checked. Check it again.")
      const reason = blocked(inspected)
      if (reason === "large") return yield* refuse("invalid", "GitHub does not take files over 100 MB.")
      if (reason !== undefined && input.acknowledged !== true)
        return yield* refuse("invalid", "Confirm that you want to upload what the check found.")
      const entry = yield* store.entry(found.key)
      return {
        key: found.key,
        entry,
        inspected,
        accepted: [...new Set([...(entry?.accepted ?? []), ...inspected.keys])],
      }
    })

    /** Notes the project's repository on GitHub and gives the project a git remote for it. */
    const attach = Effect.fnUntraced(function* (
      key: string,
      named: { readonly owner: string; readonly name: string },
      accepted: readonly string[],
    ) {
      const remote = git.remoteFor(named, (yield* git.facts)?.remotes ?? [])
      const repository = { ...named, remote: remote.name }
      // Noted before anything else can fail, so a retry finds the repository instead of a taken name.
      yield* store.change(key, () => ({ repository, uploaded: false, sync: false, accepted }))
      if (!remote.exists) yield* git.addRemote(remote.name, named)
      return repository
    })

    // ── After a chat turn, and for a new project ─────────────────────────────────────────────────────────────────

    const sync = Effect.fn("PublishingPlugin.sync")(function* (key: string) {
      waiting.delete(key)
      const entry = yield* store.entry(key)
      const found = yield* git.facts
      if (entry?.repository === undefined || !entry.sync || !entry.uploaded || found?.head === undefined) return
      if (found.branch === undefined) return
      const repository = entry.repository
      if ((yield* git.commit(PublishingGit.tracking(repository.remote, found.branch))) === found.head) {
        // Uploaded another way since the last attempt failed.
        if (entry.last !== undefined && entry.last.result !== "done") yield* record(key, repository, "sync", "done")
        return
      }
      const inspected = yield* inspect({
        head: found.head,
        branch: found.branch,
        remote: repository.remote,
        accepted: entry.accepted,
      })
      const result = blocked(inspected) ?? (yield* send(repository, inspected, SYNC_TIMEOUT))
      yield* record(key, repository, "sync", result)
    })

    /** True when OpenCode knew this folder, or another clone of it, before `since`. */
    const known = Effect.fnUntraced(function* (since: number) {
      const folders = [...new Set([location.project.canonical, location.project.directory])]
      const rows = yield* Effect.all([
        db
          .select({ id: ProjectTable.id })
          .from(ProjectTable)
          .where(
            and(
              or(eq(ProjectTable.id, location.project.id), inArray(ProjectTable.worktree, folders)),
              lt(ProjectTable.time_created, since),
            ),
          )
          .limit(1)
          .all(),
        db
          .select({ id: WorktreeTable.project_id })
          .from(WorktreeTable)
          .where(and(inArray(WorktreeTable.directory, folders), lt(WorktreeTable.time_created, since)))
          .limit(1)
          .all(),
        // Chats from before the folder became a git project.
        db
          .select({ id: SessionTable.id })
          .from(SessionTable)
          .where(and(inArray(SessionTable.directory, folders), lt(SessionTable.time_created, since)))
          .limit(1)
          .all(),
      ]).pipe(Effect.orDie)
      return rows.some((found) => found.length > 0)
    })

    const publishNew = Effect.fn("PublishingPlugin.publishNew")(function* (key: string) {
      const { newProjects, projects } = yield* store.get
      const entry = projects[key]
      if (newProjects === undefined || entry?.repository !== undefined || entry?.disconnected === true) return
      // Folders the app keeps for itself, such as copies of repositories.
      if (
        [global.data, global.cache, global.state].some((folder) => FSUtil.contains(folder, location.project.directory))
      )
        return
      const found = yield* git.facts
      if (found === undefined || found.remotes.length > 0) return
      if (yield* known(newProjects.since)) return
      const note = (result: Publishing.Result) =>
        entry?.last?.result === result ? Effect.void : record(key, undefined, "new", result)
      if (found.head === undefined) return yield* note("no_commits")
      if (found.branch === undefined) return yield* note("no_branch")
      const inspected = yield* inspect({ head: found.head, branch: found.branch, accepted: [] })
      const reason = blocked(inspected)
      if (reason !== undefined) return yield* note(reason)
      const signedIn = yield* Effect.flatten(account).pipe(Effect.result)
      if (signedIn._tag === "Failure") return yield* note(signedIn.failure.result)
      const owner = signedIn.success.owners.find((item) => item.login === newProjects.owner)
      if (owner === undefined) return yield* note("owner")
      const created = yield* github.create(owner, suggestedName).pipe(Effect.result)
      if (created._tag === "Failure") return yield* note(created.failure.taken ? "name_taken" : created.failure.result)
      const repository = yield* attach(key, { owner: owner.login, name: suggestedName }, [])
      yield* record(key, repository, "new", yield* send(repository, inspected, SYNC_TIMEOUT))
    })

    /** Does what the switches ask for, away from any chat. Whatever goes wrong shows on the page only. */
    const settle = Effect.gen(function* () {
      const state = yield* store.get
      if (state.newProjects === undefined && !Object.values(state.projects).some((entry) => entry.sync)) return
      const found = yield* git.facts
      if (found === undefined || waiting.has(found.key)) return
      const entry = state.projects[found.key]
      if (entry?.sync !== true && (state.newProjects === undefined || entry?.repository !== undefined)) return
      waiting.add(found.key)
      yield* exclusive(found.key, publishNew(found.key).pipe(Effect.andThen(sync(found.key)))).pipe(
        Effect.ensuring(Effect.sync(() => waiting.delete(found.key))),
      )
    }).pipe(
      Effect.catchCause((cause) => Effect.logWarning("failed to keep the project on GitHub up to date", { cause })),
    )

    // ── For the app ──────────────────────────────────────────────────────────────────────────────────────────────

    const rpc = yield* ctx.rpc
      .register(Publishing.Definition, {
        account: ({ refresh }) => (refresh === true ? Effect.andThen(forgetAccount, accountInfo) : accountInfo),
        saveNewProjects: Effect.fnUntraced(function* ({ owner }, call) {
          if (owner !== undefined) {
            const signedIn = yield* Effect.flatten(account).pipe(
              Effect.mapError((failure) => call.error("invalid", refusal(failure), {})),
            )
            if (!signedIn.owners.some((item) => item.login === owner))
              return yield* Effect.fail(call.error("invalid", "You cannot create repositories there.", {}))
          }
          yield* store.update(({ newProjects, ...state }) =>
            // Another owner is not a new start: `since` keeps the projects that were there out.
            owner === undefined ? state : { ...state, newProjects: { owner, since: newProjects?.since ?? Date.now() } },
          )
          return yield* accountInfo
        }),

        project: () => project,
        check: Effect.fnUntraced(function* (_, call) {
          const invalid = (message: string) => Effect.fail(call.error("invalid", message, {}))
          const found = yield* facts
          if (found === undefined) return yield* invalid("This project is not a git repository.")
          if (found.head === undefined) return yield* invalid("Commit your work first.")
          if (found.branch === undefined) return yield* invalid("Check out a branch first.")
          const entry = yield* store.entry(found.key)
          const inspected = yield* inspect({
            head: found.head,
            branch: found.branch,
            ...(entry?.uploaded === true ? { remote: entry.repository?.remote } : {}),
            accepted: entry?.accepted ?? [],
          })
          checks.delete(inspected.check.fingerprint)
          checks.set(inspected.check.fingerprint, inspected)
          for (const old of [...checks.keys()].slice(0, -KEPT_CHECKS)) checks.delete(old)
          return inspected.check
        }),

        publish: Effect.fnUntraced(function* (input, call) {
          const invalid = (message: string) => Effect.fail(call.error("invalid", message, {}))
          const checked = yield* agreed(input).pipe(
            Effect.mapError((error) => call.error(error.type, error.message, {})),
          )
          const { key, entry, inspected, accepted } = checked
          if (entry?.repository !== undefined && entry.uploaded)
            return yield* invalid("This project is published already.")
          const refused = PublishingGitHub.refuseName(input.name)
          if (refused !== undefined) return yield* invalid(refused)
          const signedIn = yield* Effect.flatten(account).pipe(
            Effect.mapError((failure) => call.error("invalid", refusal(failure), {})),
          )
          const owner = signedIn.owners.find((item) => item.login === input.owner)
          if (owner === undefined) return yield* invalid("You cannot create repositories there.")
          const named = { owner: owner.login, name: input.name }
          // Only a repository this project made and never filled is used again.
          const made = entry?.repository !== undefined && PublishingGitHub.same(entry.repository, named)
          const create = github.create(owner, input.name)
          yield* (
            made
              ? github
                  .repository(named)
                  .pipe(Effect.catch((failure) => (failure.status === 404 ? create : Effect.fail(failure))))
              : create
          ).pipe(Effect.mapError((failure) => call.error("invalid", refusal(failure), {})))
          const repository = yield* attach(key, named, accepted)
          return yield* deliver(key, repository, inspected, "publish")
        }),
        push: Effect.fnUntraced(function* (input, call) {
          const { key, entry, inspected, accepted } = yield* agreed(input).pipe(
            Effect.mapError((error) => call.error(error.type, error.message, {})),
          )
          const repository = entry?.repository
          if (repository === undefined || !entry!.uploaded)
            return yield* Effect.fail(call.error("invalid", "Publish this project first.", {}))
          yield* store.change(key, (current) => current && { ...current, accepted })
          return yield* deliver(key, repository, inspected, "push")
        }),

        saveSync: Effect.fnUntraced(function* ({ enabled }, call) {
          const invalid = (message: string) => Effect.fail(call.error("invalid", message, {}))
          const found = yield* facts
          if (found === undefined) return yield* invalid("This project is not a git repository.")
          const entry = yield* store.entry(found.key)
          if (!enabled) {
            yield* store.change(found.key, (current) => current && { ...current, sync: false })
            return yield* project
          }
          const goal = target(found, entry)
          if (goal === undefined || (entry?.repository !== undefined && !entry.uploaded))
            return yield* invalid("Publish this project first.")
          if (!goal.intact) return yield* invalid("The project's git remote no longer leads to this repository.")
          const confirmed = yield* github
            .repository(goal)
            .pipe(
              Effect.mapError((failure) =>
                call.error(
                  "invalid",
                  failure.result === "refused"
                    ? "GitHub did not show this repository to your account."
                    : refusal(failure),
                  {},
                ),
              ),
            )
          if (!confirmed.private)
            return yield* invalid("This repository is public. Only private repositories are kept up to date.")
          yield* store.change(found.key, (current) => ({
            accepted: current?.accepted ?? [],
            ...(current?.last === undefined ? {} : { last: current.last }),
            repository: { owner: goal.owner, name: goal.name, remote: goal.remote },
            uploaded: true,
            sync: true,
          }))
          return yield* project
        }),
        disconnect: Effect.fnUntraced(function* () {
          const found = yield* facts
          if (found !== undefined)
            yield* store.change(
              found.key,
              (current) => current && { uploaded: false, sync: false, accepted: current.accepted, disconnected: true },
            )
          return yield* project
        }),
      })
      .pipe(Effect.orDie)

    if (eligible) {
      yield* settle.pipe(Effect.forkScoped)
      yield* ctx.event
        .subscribe({
          types: ["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"],
        })
        .pipe(
          Stream.runForEach((event) =>
            Effect.gen(function* () {
              if (event.type === "session.execution.interrupted" && event.data.reason !== "user") return
              const session = yield* sessions.get(Session.ID.make(event.data.sessionID))
              if (
                session.location.directory !== location.directory ||
                session.location.workspaceID !== location.workspaceID ||
                // A subagent's work is part of its chat's turn, and a run nobody attends uploads nothing.
                session.parentID !== undefined ||
                unattended(session.metadata)
              )
                return
              yield* settle.pipe(Effect.forkIn(scope))
            }).pipe(Effect.ignore),
          ),
          Effect.forkScoped({ startImmediately: true }),
        )
    }
  }),
})
