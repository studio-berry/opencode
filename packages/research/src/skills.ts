export * as Skills from "./skills.js"

import type { Skill as Pinned } from "@opencode/research-library"
import type { Graph } from "@opencode/research-record"
import { Canonical } from "@opencode/research-record"
import type { Store } from "@opencode/research-store"
import { AbsolutePath } from "@opencode/schema/schema"
import type { Permission } from "@opencode/schema/permission"
import { Skill } from "@opencode/schema/skill"
import { Arm } from "./arm.js"
import { FILES } from "./skill-files.js"
import { Switches } from "./switches.js"

/**
 * The research method skills. Each is a folder under `packages/research/skills/<id>/`: a SKILL.md (frontmatter,
 * then the method text) and, optionally, `references/` files. A skill is method text only: it names no tools, asks for
 * no permission and runs nothing, since the research agents have no shell. The registry refuses a skill that tries.
 *
 * A run chooses its skills in its protocol (`research_protocol` `skills`), before the first search, and every receipt
 * of the run pins the skills the calling agent worked under. A protocol that names none gets the defaults, the six
 * skills every run worked under before skills became selectable, so their pins are unchanged.
 */

/** The research agents' roles. The orchestrator leads a research run as `research`. */
export type Role = "research" | "reader" | "critic" | "writer" | "reviewer"
export const ROLES: readonly Role[] = ["research", "reader", "critic", "writer", "reviewer"]

/** The role an agent works in, or `undefined` for an agent outside the research team. */
export function roleOf(agent: string): Role | undefined {
  if (agent === "orchestrator") return "research"
  return (ROLES as readonly string[]).includes(agent) ? (agent as Role) : undefined
}

export interface Method {
  readonly id: string
  readonly title: string
  readonly description: string
  /** The roles whose instructions take this skill when a run chooses it. */
  readonly roles: readonly Role[]
  /** One of the skills a run works under when its protocol names none. */
  readonly default: boolean
  /** Every run must choose it: a check of the harness recognizes the agent's receipts by its pin. */
  readonly required: boolean
  /** The method text the agent is given: SKILL.md after its frontmatter. */
  readonly body: string
  /** `references/` files by path, appended to the body in path order. */
  readonly references: Readonly<Record<string, string>>
}

const ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const TOP = new Set(["name", "description", "metadata", "license"])
const META = new Set(["research/title", "research/roles", "research/default", "research/required"])

const unquote = (value: string) => {
  const text = value.trim()
  if (text.startsWith('"')) return JSON.parse(text) as string
  if (text.startsWith("'") && text.endsWith("'")) return text.slice(1, -1).replaceAll("''", "'")
  return text
}

/**
 * `text` with every CRLF or lone CR line ending as LF. A checkout with `core.autocrlf` turns a skill's files to CRLF,
 * and a skill's pin hashes its text, so the same skill must read the same on every platform: parse and pin the
 * normalized text, never the bytes the checkout happened to write.
 */
export const lf = (text: string) => text.replace(/\r\n?/g, "\n")

/** A `key: value` line split at its first colon, or `undefined` when the key does not match `name`. No backtracking. */
function pair(line: string, name: RegExp): readonly [string, string, string] | undefined {
  const colon = line.indexOf(":")
  if (colon <= 0) return undefined
  const key = line.slice(0, colon)
  return name.test(key) ? [line, key, line.slice(colon + 1).trim()] : undefined
}

/**
 * Reads one skill folder's files into a `Method`, or throws saying what is wrong. The frontmatter is the Agent Skills
 * shape: `name` (the folder's name), `description`, an optional `license`, and `metadata`, where this harness reads
 * `research/title`, `research/roles` (comma separated), `research/default` and `research/required`. Any other key is
 * refused, `allowed-tools` included: a method skill cannot add tools.
 */
export function parse(folder: string, files: Readonly<Record<string, string>>): Method {
  const fail = (problem: string): never => {
    throw new Error(`research skill ${folder}: ${problem}`)
  }
  if (!ID.test(folder)) fail("its folder name must be lower case words joined by hyphens")
  for (const path of Object.keys(files))
    if (path !== "SKILL.md" && !/^references\/[A-Za-z0-9._-]+\.md$/.test(path))
      fail(`${path} is not SKILL.md or a references/*.md file; a method skill holds text only`)
  const text = lf(files["SKILL.md"] ?? fail("it has no SKILL.md"))
  const match = /^---\n([\s\S]*?)\n---\n\n?/.exec(text) ?? fail("SKILL.md does not open with --- frontmatter ---")
  const top = new Map<string, string>()
  const meta = new Map<string, string>()
  let inMeta = false
  for (const line of match[1].split("\n")) {
    if (line.trim() === "") continue
    const nested = line.startsWith("  ") ? pair(line.slice(2), /^[A-Za-z0-9/_-]+$/) : undefined
    if (nested !== undefined && inMeta) {
      if (!META.has(nested[1])) fail(`metadata key ${nested[1]} is not one this harness reads`)
      meta.set(nested[1], unquote(nested[2]))
      continue
    }
    const key = pair(line, /^[A-Za-z0-9_-]+$/) ?? fail(`cannot read the frontmatter line "${line}"`)
    if (!TOP.has(key[1]))
      fail(
        key[1] === "allowed-tools"
          ? "a method skill cannot add tools (allowed-tools)"
          : `frontmatter key ${key[1]} is not allowed in a method skill`,
      )
    inMeta = key[1] === "metadata"
    if (!inMeta) top.set(key[1], unquote(key[2]))
  }
  if (top.get("name") !== folder) fail(`its name must be its folder's name, ${folder}`)
  const description = top.get("description") ?? fail("it has no description")
  const roles = (meta.get("research/roles") ?? fail("it names no research/roles")).split(",").map((role) => role.trim())
  for (const role of roles) if (roleOf(role) !== role) fail(`${role} is not a research role (${ROLES.join(", ")})`)
  const flag = (key: string) => {
    const value = meta.get(key) ?? "false"
    if (value !== "true" && value !== "false") fail(`${key} must be "true" or "false"`)
    return value === "true"
  }
  const body = text.slice(match[0].length).replace(/\n$/, "")
  if (body.trim() === "") fail("its SKILL.md has no method text")
  const references = Object.fromEntries(
    Object.keys(files)
      .filter((path) => path !== "SKILL.md")
      .toSorted()
      .map((path) => [path, lf(files[path]).replace(/\n$/, "")]),
  )
  return {
    id: folder,
    title: meta.get("research/title") ?? folder,
    description,
    roles: roles as Role[],
    default: flag("research/default"),
    required: flag("research/required"),
    body,
    references,
  }
}

/** Every method skill this build ships, in the order the registry lists them. */
export const registry: readonly Method[] = FILES.map((entry) => parse(entry.folder, entry.files))

{
  const ids = registry.map((skill) => skill.id)
  const twice = ids.find((id, index) => ids.indexOf(id) !== index)
  if (twice !== undefined) throw new Error(`research skill ${twice} is listed twice`)
  const bad = registry.find((skill) => skill.required && !skill.default)
  if (bad !== undefined) throw new Error(`research skill ${bad.id} is required, so it must be a default too`)
}

/** The skills a run works under when its protocol names none. */
export const DEFAULT: readonly string[] = registry.filter((skill) => skill.default).map((skill) => skill.id)

/** The skill the registry holds under `id`, or `undefined`. */
export const find = (id: string) => registry.find((skill) => skill.id === id)

/** What an agent is given of `skill`: its method text, then each reference file. */
export function text(skill: Method) {
  return [skill.body, ...Object.values(skill.references)].join("\n\n")
}

/** The skills, as the skill service lists them, so the lean arm's agents can load theirs with the skill tool. */
export const skills: readonly Skill.Info[] = registry.map((skill) =>
  Skill.Info.make({
    id: Skill.ID.make(skill.id),
    name: Skill.Name.make(skill.title),
    description: skill.description,
    path: AbsolutePath.make(`skill://${skill.id}/SKILL.md`),
    content: text(skill),
  }),
)

/** The default skills of each role, as they were hard-wired before skills became selectable. */
export const roles: Readonly<Record<Role, readonly string[]>> = Object.fromEntries(
  ROLES.map((role) => [role, DEFAULT.filter((id) => find(id)!.roles.includes(role))]),
) as unknown as Record<Role, readonly string[]>

/**
 * A protocol's choice of skills, checked: every id is a skill this build ships, none is named twice, and every
 * required skill is there. Leaving it out chooses the defaults. Throws saying what is wrong and what can be chosen.
 */
export function choose(ids: readonly string[] | undefined): readonly string[] {
  if (ids === undefined) return DEFAULT
  const unknown = ids.filter((id) => find(id) === undefined)
  if (unknown.length > 0)
    throw new Error(
      `no research skill has the id ${unknown.join(", ")}. The skills are: ${registry.map((skill) => skill.id).join(", ")}.`,
    )
  const twice = ids.find((id, index) => ids.indexOf(id) !== index)
  if (twice !== undefined) throw new Error(`the skill ${twice} is named twice`)
  const missing = registry.filter((skill) => skill.required && !ids.includes(skill.id))
  if (missing.length > 0)
    throw new Error(
      `every run works under ${missing.map((skill) => skill.id).join(", ")}: the program recognizes the ${missing.flatMap((skill) => skill.roles).join(", ")}'s work by its pin. Add it to skills.`,
    )
  // A list replaces the defaults, so a role it leaves without any skill would lose its method text and pins.
  const bare = ROLES.filter((role) => roles[role].length > 0 && !ids.some((id) => find(id)!.roles.includes(role)))
  if (bare.length > 0)
    throw new Error(
      `a skills list replaces the defaults, and this one leaves the ${bare.join(", ")} with no skill. ${bare
        .map(
          (role) =>
            `For the ${role}: ${registry
              .filter((skill) => skill.roles.includes(role))
              .map((skill) => skill.id)
              .join(" or ")}`,
        )
        .join(". ")}.`,
    )
  return ids
}

/** The skills `agent` works under in a run that chose `chosen`, in the order the protocol named them. */
export function of(agent: string, chosen: readonly string[] = DEFAULT): readonly Method[] {
  const role = roleOf(agent)
  if (role === undefined) return []
  return chosen.flatMap((id) => {
    const skill = find(id)
    return skill !== undefined && skill.roles.includes(role) ? [skill] : []
  })
}

/** The source a lean-arm receipt pins beside the skills: the instructions the agent was given instead of them. */
export const LEAN_PIN = "lean-prompt"

/** The same for a minimal run's receipts. */
export const MINIMAL_PIN = "minimal-prompt"

/**
 * What a receipt pins for a call by `agent`: each skill's id and its files, SKILL.md as the method text the agent is
 * given (so the defaults' pins are those of every record before skills became selectable). In the full arm the skills are pasted into the
 * agent's instructions; in the lean arm they are only offered through the skill tool, and the receipt also pins the
 * lean instructions (`lean-prompt`), so a record says which arm wrote it, and a minimal run's are pinned the same way. What was switched off is pinned in either arm.
 */
export function sources(
  agent: string,
  arm: Arm.Name = Arm.current(),
  chosen: readonly string[] = DEFAULT,
): readonly Pinned.Source[] {
  const pinned = of(agent, chosen).map((skill) => ({
    name: skill.id,
    files: { "SKILL.md": skill.body, ...skill.references },
  }))
  const role = roleOf(agent)
  const short = role === undefined ? undefined : Arm.prompts(arm)?.[role]
  if (role === undefined) return pinned
  return [
    ...pinned,
    ...(short === undefined ? [] : [{ name: arm === "lean" ? LEAN_PIN : MINIMAL_PIN, files: { "PROMPT.md": short } }]),
    ...Switches.pins(),
  ]
}

/**
 * In the lean arm an agent's skills are not pasted into its instructions; it may load them with the skill tool when it
 * chooses. Every skill of its role is allowed here, since the rules are set before any run chooses; the tool hook in
 * `install` refuses one its run did not choose. The rest stay denied by the agent's rules. In the minimal arm the same
 * holds, but its lead may load every skill, since any part of the work may be its own.
 */
export function optional(agent: string, arm: Exclude<Arm.Name, "full"> = "lean"): Permission.Rule[] {
  const role = roleOf(agent)
  return registry
    .filter((skill) => role !== undefined && (skill.roles.includes(role) || (arm === "minimal" && role === "research")))
    .map((skill) => ({ action: "skill", resource: skill.id, effect: "allow" }) as const)
}

/** The skill rules an agent gets in the given arm: none in the full arm, which pastes the skills in. */
export const loadable = (agent: string, arm: Arm.Name = Arm.current()) => (arm === "full" ? [] : optional(agent, arm))

/** The method section appended to `agent`'s instructions: its skills, in full. */
export function method(agent: string, chosen: readonly string[] = DEFAULT) {
  const given = of(agent, chosen)
  if (given.length === 0) return ""
  return ["", "", "Work by these skills.", "", ...given.map(text).flatMap((item) => [item, ""])].join("\n").trimEnd()
}

/** The tool that writes a protocol; its receipt keeps the choice in its stored input. */
export const PROTOCOL_STEP = "research.protocol"

const cache = new WeakMap<object, Map<string, readonly string[]>>()

/**
 * The skills `run` chose, as its protocol's receipt records them. The receipt that wrote the protocol keeps the tool's
 * input, `skills` included, in the same commit, so the choice is in the hash chain before the first search. A run
 * recorded before skills became selectable, whose input has no `skills`, worked under the defaults. Ids this build does not ship are kept,
 * so a reader sees them; `of` passes over them.
 */
export function chosen(reader: Pick<Store.Reader, "graph" | "readBlob">, run: string): readonly string[] {
  if (run === "none") return DEFAULT
  const known = cache.get(reader)?.get(run)
  if (known !== undefined) return known
  const graph = reader.graph()
  const receipt = protocolReceipt(graph, run)
  if (receipt === undefined) return DEFAULT
  const step = receipt.body.step
  if (step.kind !== "tool") return DEFAULT
  let ids: readonly string[] = DEFAULT
  try {
    const input = JSON.parse(new TextDecoder().decode(reader.readBlob(step.input.digest as Canonical.Digest)))
    if (Array.isArray(input?.skills) && input.skills.every((id: unknown) => typeof id === "string")) ids = input.skills
  } catch {
    return DEFAULT
  }
  const runs = cache.get(reader) ?? new Map<string, readonly string[]>()
  runs.set(run, ids)
  cache.set(reader, runs)
  return ids
}

/** The receipt that started `run`: the first one in it that ran `research.protocol`. */
function protocolReceipt(graph: Graph.Graph, run: string) {
  for (const entry of graph.inRun(run)) {
    const revision = entry.revision
    if (revision.kind === "receipt" && revision.body.step.kind === "tool" && revision.body.step.tool === PROTOCOL_STEP)
      return revision
  }
  return undefined
}

export interface Listing {
  /** The skills the protocol chose, with the roles each serves. */
  readonly chosen: readonly { readonly id: string; readonly roles: readonly Role[]; readonly known: boolean }[]
  /** Whether the protocol's receipt records the choice. A run recorded before skills became selectable does not; it worked under the defaults. */
  readonly recorded: boolean
  /** Each skill pinned on the run's receipts: how many receipts pin it, and under which digests. */
  readonly pinned: readonly { readonly name: string; readonly receipts: number; readonly digests: readonly string[] }[]
}

/** A run's skills for `research show`: what its protocol chose, and what its receipts pinned. */
export function listing(reader: Pick<Store.Reader, "graph" | "readBlob">, run: string): Listing {
  const graph = reader.graph()
  const ids = chosen(reader, run)
  const receipt = protocolReceipt(graph, run)
  let recorded = false
  if (receipt !== undefined && receipt.body.step.kind === "tool") {
    try {
      const input = JSON.parse(
        new TextDecoder().decode(reader.readBlob(receipt.body.step.input.digest as Canonical.Digest)),
      )
      recorded = Array.isArray(input?.skills)
    } catch {
      recorded = false
    }
  }
  const pins = new Map<string, { receipts: number; digests: Set<string> }>()
  for (const entry of graph.inRun(run)) {
    const revision = entry.revision
    if (revision.kind !== "receipt") continue
    for (const pin of revision.body.skills) {
      const seen = pins.get(pin.name) ?? { receipts: 0, digests: new Set<string>() }
      seen.receipts += 1
      seen.digests.add(pin.digest)
      pins.set(pin.name, seen)
    }
  }
  return {
    chosen: ids.map((id) => ({ id, roles: find(id)?.roles ?? [], known: find(id) !== undefined })),
    recorded,
    pinned: [...pins]
      .toSorted(([a], [b]) => a.localeCompare(b))
      .map(([name, seen]) => ({ name, receipts: seen.receipts, digests: [...seen.digests].toSorted() })),
  }
}

/** `listing` as lines of text. */
export function lines(list: Listing) {
  return [
    list.recorded
      ? "Skills chosen in the protocol, before the first search:"
      : "Skills (recorded before runs chose them: the defaults):",
    ...list.chosen.map(
      (skill) => `  ${skill.id}${skill.known ? ` (${skill.roles.join(", ")})` : " (not a skill this build ships)"}`,
    ),
    "Pinned on the run's receipts:",
    ...(list.pinned.length === 0
      ? ["  none"]
      : list.pinned.map(
          (pin) =>
            `  ${pin.name}: ${pin.receipts} receipt${pin.receipts === 1 ? "" : "s"}, ${pin.digests.map((digest) => digest.slice(0, 19)).join(", ")}`,
        )),
  ]
}
