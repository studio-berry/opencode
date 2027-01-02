export * as WorkbenchSkills from "./skills.js"

import type { Workbench } from "@opencode/schema/workbench"
import { FSUtil } from "@opencode/util/fs-util"
import { Clock, Effect } from "effect"
import matter from "gray-matter"
import { createHash } from "node:crypto"
import path from "path"
import { ConfigMarkdown } from "../config/markdown.js"
import { SkillFile } from "../config/plugin/skill-file.js"
import { SkillScan } from "../config/plugin/skill-scan.js"
import type { Skill } from "../skill.js"
import type { WorkbenchStore } from "./store.js"

const ID = /^[a-z0-9]+(-[a-z0-9]+)*$/
const MAX_ID = 64
const MAX_DESCRIPTION = 1024
const KEY = /^(\d{1,16})-(.+)$/
/** How long a removed skill can be put back. */
export const KEEP_MS = 30 * 24 * 60 * 60 * 1000

export const versionOf = (text: string | undefined) =>
  text === undefined ? "none" : createHash("sha256").update(text).digest("hex").slice(0, 32)

export interface Refusal {
  readonly type: "invalid" | "conflict" | "not_found"
  readonly message: string
}
const refuse = (type: Refusal["type"], message: string) => Effect.fail<Refusal>({ type, message })

/** The user's own skills: the files under the global config folder, which is where agents find them. */
export const make = (fs: FSUtil.Interface, store: WorkbenchStore.Store, config: string) => {
  const directory = path.join(config, "skills")
  const roots = [path.join(config, "skill"), directory]

  const personal = Effect.forEach(roots, (root) =>
    SkillScan.scan(root).pipe(
      Effect.flatMap(
        Effect.forEach((file) =>
          fs.readFileStringSafe(file).pipe(
            Effect.orElseSucceed(() => undefined),
            Effect.map((text) => {
              const parsed = text === undefined ? undefined : SkillFile.parse(root, file, text)
              return text !== undefined && parsed?._tag === "Parsed" ? [{ skill: parsed.skill, text }] : []
            }),
          ),
        ),
      ),
    ),
  ).pipe(Effect.map((found) => found.flat(2)))

  // As agents see it, a later file with the same id replaces an earlier one.
  const find = (id: string) => personal.pipe(Effect.map((all) => all.findLast((item) => item.skill.id === id)))

  const textOf = (item: { readonly skill: Skill.Info; readonly text: string }): Workbench.SkillText => ({
    id: item.skill.id,
    name: item.skill.name,
    description: item.skill.description ?? "",
    body: item.skill.content.trim(),
    version: versionOf(item.text),
  })

  const removed = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    const names = yield* fs.readDirectory(store.removedSkills).pipe(Effect.orElseSucceed(() => []))
    const entries = names.flatMap((key) => {
      const match = KEY.exec(key)
      return match ? [{ key, id: match[2]!, removed: Number(match[1]) }] : []
    })
    yield* Effect.forEach(
      entries.filter((entry) => now - entry.removed > KEEP_MS),
      (entry) => fs.remove(path.join(store.removedSkills, entry.key), { recursive: true, force: true }),
      { discard: true },
    ).pipe(Effect.ignore)
    return entries
      .filter((entry) => now - entry.removed <= KEEP_MS)
      .toSorted((a, b) => b.removed - a.removed) satisfies (typeof Workbench.RemovedSkill.Type)[]
  })

  // The config and data folders can be on different disks, where a rename fails.
  const move = (from: string, to: string) =>
    fs
      .ensureDir(path.dirname(to))
      .pipe(
        Effect.andThen(
          fs
            .rename(from, to)
            .pipe(Effect.catch(() => fs.copy(from, to).pipe(Effect.andThen(fs.remove(from, { recursive: true }))))),
        ),
        Effect.orDie,
      )

  return {
    directory,
    personal,
    removed,
    /** True for a file where the user's own skills are kept. */
    owns: (file: string) => roots.some((root) => FSUtil.contains(root, file)),
    get: (id: string) =>
      find(id).pipe(
        Effect.flatMap((item) =>
          item === undefined ? refuse("not_found", "This skill is no longer there.") : Effect.succeed(textOf(item)),
        ),
      ),
    save: Effect.fn("WorkbenchSkills.save")(function* (
      input: Omit<Workbench.SkillText, "version"> & { readonly version?: string },
      taken: (id: string) => boolean,
    ) {
      const name = input.name.trim()
      const description = input.description.trim()
      const body = input.body.trim()
      if (name === "") return yield* refuse("invalid", "Name the skill.")
      if (description === "")
        return yield* refuse("invalid", "Describe when to use the skill. Agents choose skills by their description.")
      if (description.length > MAX_DESCRIPTION)
        return yield* refuse("invalid", `Keep the description under ${MAX_DESCRIPTION} characters.`)
      if (body === "") return yield* refuse("invalid", "Write the skill's instructions.")

      const current = yield* find(input.id)
      if (input.version === undefined) {
        if (!ID.test(input.id) || input.id.length > MAX_ID)
          return yield* refuse("invalid", "Use lowercase letters, digits and hyphens for the folder name.")
        if (current !== undefined || taken(input.id))
          return yield* refuse("invalid", "A skill with this folder name already exists.")
      } else {
        if (current === undefined) return yield* refuse("not_found", "This skill is no longer there.")
        if (versionOf(current.text) !== input.version)
          return yield* refuse("conflict", "The skill changed since you opened it.")
      }

      const file = current?.skill.path ?? path.join(directory, input.id, "SKILL.md")
      // Header fields this page does not show, such as a licence, are kept.
      const header = current === undefined ? {} : (ConfigMarkdown.parseOption(current.text)?.data ?? {})
      const text = matter.stringify(`\n${body}\n`, { ...header, name, description })
      const parsed = SkillFile.parse(path.dirname(path.dirname(file)), file, text)
      if (parsed._tag !== "Parsed") return yield* refuse("invalid", "Agents could not read this skill.")
      yield* fs.writeWithDirs(file, text).pipe(Effect.orDie)
      return { id: input.id, name, description, body, version: versionOf(text) } satisfies Workbench.SkillText
    }),
    remove: Effect.fn("WorkbenchSkills.remove")(function* (id: string) {
      const item = yield* find(id)
      if (item === undefined) return yield* refuse("not_found", "This skill is no longer there.")
      const file = item.skill.path
      const removed = yield* Clock.currentTimeMillis
      const key = `${removed}-${id}`
      // A skill is its folder, or one Markdown file directly in the skills folder.
      const single = path.basename(file) !== "SKILL.md"
      yield* move(
        single ? file : path.dirname(file),
        single
          ? path.join(store.removedSkills, key, path.basename(file))
          : path.join(store.removedSkills, key, "skill"),
      )
      return { key, id, removed }
    }),
    restore: Effect.fn("WorkbenchSkills.restore")(function* (key: string) {
      const entry = (yield* removed).find((item) => item.key === key)
      if (entry === undefined) return yield* refuse("not_found", "This skill can no longer be put back.")
      if ((yield* find(entry.id)) !== undefined)
        return yield* refuse("invalid", "A skill with this folder name exists now. Remove it first.")
      const kept = path.join(store.removedSkills, key)
      const folder = yield* fs.isDir(path.join(kept, "skill"))
      yield* move(
        path.join(kept, folder ? "skill" : `${entry.id}.md`),
        folder ? path.join(directory, entry.id) : path.join(directory, `${entry.id}.md`),
      )
      yield* fs.remove(kept, { recursive: true, force: true }).pipe(Effect.ignore)
      return { id: entry.id }
    }),
  }
}
