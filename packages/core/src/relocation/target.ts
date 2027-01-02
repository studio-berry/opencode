export * as RelocationTarget from "./target.js"

import type { Relocation } from "@opencode/schema/relocation"
import { FSUtil } from "@opencode/util/fs-util"
import { Effect } from "effect"
import {
  chmod,
  lstat,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  stat,
  statfs,
  symlink,
  writeFile,
} from "node:fs/promises"
import path from "path"
import { RelocationFiles } from "./files.js"

/** Whether a folder can take the data, checked by trying what the server will do there. */

const MESSAGES: Readonly<Record<Relocation.Refusal, string>> = {
  relative: "Enter the full path of a folder.",
  current: "Your data is already in this folder.",
  inside: "Choose a folder outside the current data folder.",
  reserved: "OpenCode uses this folder for something else. Choose another one.",
  project: "This folder is inside a project or a repository. Choose one outside it.",
  occupied: "This folder is not empty. Choose a new or empty one.",
  disk: "This is the top folder of a disk. Choose a folder inside it.",
  unwritable: "OpenCode cannot write to this folder.",
  permissions: "This disk cannot keep your files private. Choose a disk with file permissions.",
  case: "This disk treats names that differ only in capital letters as the same, and your data has such names.",
  database: "Your chats cannot be kept on this disk, because its file locks do not work.",
  link: "Your computer cannot link to this folder from the usual place.",
  space: "There is not enough free space.",
}

/** Free space a move asks for: the data and a tenth more. */
export const needs = (bytes: number) => Math.ceil(bytes * 1.1)

/** The closest folder that exists at or above a path. */
const existing = async (target: string): Promise<string> => {
  const real = await realpath(target).catch(() => undefined)
  if (real !== undefined && (await stat(real)).isDirectory()) return real
  return path.dirname(target) === target ? target : existing(path.dirname(target))
}

const resolved = (target: string): Promise<string> =>
  realpath(target).catch(async () => {
    const parent = path.dirname(target)
    return parent === target ? target : path.join(await resolved(parent), path.basename(target))
  })

/** The path with the links in the folders above it resolved. A link at the path itself is kept. */
export const canonical = (target: string) =>
  Effect.promise(async () => {
    const full = path.resolve(target)
    return path.join(await resolved(path.dirname(full)), path.basename(full))
  })

export const freeAt = (target: string) =>
  Effect.promise(async () => {
    const info = await statfs(await existing(target)).catch(() => undefined)
    return info === undefined ? undefined : info.bavail * info.bsize
  })

export interface Input {
  /** As the person gave it. */
  readonly target: string
  /** The canonical usual path of the data folder. */
  readonly place: string
  /** The real folder that holds the data. */
  readonly from: string
  readonly listing: RelocationFiles.Listing
  /** The server's other own folders. */
  readonly reserved: readonly string[]
  /** The folders of the projects it knows. */
  readonly projects: readonly string[]
}

export const plan = Effect.fn("RelocationTarget.plan")(function* (input: Input): Effect.fn.Return<Relocation.Plan> {
  const bytes = RelocationFiles.size(input.listing)
  const about = { current: input.from, bytes, files: RelocationFiles.count(input.listing) }
  const refuse = (codes: readonly Relocation.Refusal[]) => codes.map((code) => ({ code, message: MESSAGES[code] }))
  if (!path.isAbsolute(input.target))
    return {
      ...about,
      target: input.target,
      home: false,
      refusals: refuse(["relative"]),
      warnings: [],
    }

  const target = yield* canonical(input.target)
  const home = target === input.place
  const free = yield* freeAt(target)
  const place = yield* placing({ ...input, target, home })
  // Trying a place that is refused anyway would only leave traces there.
  const works = place === undefined ? yield* trial({ ...input, target, home }) : []
  // A place that cannot be written to often reports no free space as well, which would only confuse.
  const found: readonly Relocation.Refusal[] = place === undefined ? works : [place]
  const lacking = free !== undefined && free < needs(bytes) && place === undefined && !found.includes("unwritable")
  return {
    ...about,
    target,
    home,
    ...(free === undefined ? {} : { free }),
    sameDisk: yield* Effect.promise(
      async () => (await stat(await existing(target))).dev === (await stat(input.from)).dev,
    ),
    refusals: refuse(lacking ? [...found, "space"] : found),
    warnings: yield* kind(target),
  }
})

type Placed = Input & { readonly home: boolean }

const placing = (input: Placed) =>
  Effect.promise(async (): Promise<Relocation.Refusal | undefined> => {
    if (input.target === input.from) return "current"
    if (FSUtil.contains(input.from, input.target) || FSUtil.contains(input.target, input.from)) return "inside"
    if (!input.home && FSUtil.contains(input.place, input.target)) return "inside"
    // Real paths, as `target` is one. A folder that does not exist holds nothing.
    const real = (folders: readonly string[]) =>
      Promise.all(folders.map((folder) => realpath(folder).catch(() => folder)))
    if ((await real(input.reserved)).some((folder) => FSUtil.contains(folder, input.target))) return "reserved"
    const info = await lstat(input.target).catch(() => undefined)
    if (info !== undefined && !input.home) {
      if (!info.isDirectory()) return "occupied"
      const above = await stat(path.dirname(input.target))
      if (info.dev !== above.dev || path.dirname(input.target) === input.target) return "disk"
      const names = await readdir(input.target).catch(() => undefined)
      if (names === undefined) return "unwritable"
      if (names.length > 0) return "occupied"
    }
    if (input.home) return undefined
    // A project or repository that holds the usual path too, such as a home folder kept in Git, is no reason.
    const holds = (folder: string) =>
      FSUtil.contains(folder, input.target) && !FSUtil.contains(folder, path.dirname(input.place))
    if ((await real(input.projects)).some(holds)) return "project"
    const above = function* (folder: string): Generator<string> {
      yield folder
      if (path.dirname(folder) !== folder) yield* above(path.dirname(folder))
    }
    for (const folder of above(path.dirname(input.target))) {
      if (!holds(folder)) break
      const marks = await Promise.all(
        [".git", ".hg"].map((name) => lstat(path.join(folder, name)).catch(() => undefined)),
      )
      if (marks.some((mark) => mark !== undefined)) return "project"
    }
    return undefined
  })

/** Makes a small folder beside the target and does there what the server will do. */
const trial = (input: Placed) =>
  Effect.acquireUseRelease(
    Effect.promise(async () => {
      const folder = await existing(path.dirname(input.target))
      return mkdtemp(path.join(folder, ".opencode-check-")).catch(() => undefined)
    }),
    (folder) =>
      Effect.gen(function* () {
        if (folder === undefined) return ["unwritable"] satisfies Relocation.Refusal[]
        const found = yield* Effect.promise(async (): Promise<Relocation.Refusal[]> => {
          const file = path.join(folder, "check")
          const written = await writeFile(file, "check", { mode: 0o600 }).then(
            () => true,
            () => false,
          )
          if (!written) return ["unwritable"]
          const refusals: Relocation.Refusal[] = []
          if (process.platform !== "win32") {
            const kept = await chmod(file, 0o600).then(
              async () => ((await stat(file)).mode & 0o077) === 0,
              () => false,
            )
            if (!kept) refusals.push("permissions")
          }
          const caseless = await stat(path.join(folder, "CHECK")).then(
            () => true,
            () => false,
          )
          if (caseless && RelocationFiles.collides(input.listing)) refusals.push("case")
          // A link at the usual path is what makes the move work, except when the data goes back there.
          const link = `${input.place}.${path.basename(folder)}`
          const linked = input.home
            ? true
            : await symlink(folder, link, "junction")
                .then(() => readFile(path.join(link, "check"), "utf8"))
                .then(
                  (text) => text === "check",
                  () => false,
                )
          await rm(link, { force: true })
          return linked ? refusals : [...refusals, "link"]
        })
        if (found.includes("unwritable") || (yield* RelocationFiles.canHoldDatabase(folder))) return found
        return [...found, "database" as const]
      }),
    (folder) =>
      Effect.promise(async () => {
        if (folder !== undefined) await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
      }),
  )

const NETWORK =
  /^(nfs\d?|cifs|smb\w*|smbfs|afpfs|webdav|davfs|9p|ceph|glusterfs|lustre|fuse\.(sshfs|rclone|davfs2?|s3fs|gcsfuse|glusterfs))$/

/** Whether the folder is on a network or removable disk, as far as the system tells. */
const kind = (target: string) =>
  Effect.promise(async (): Promise<Relocation.Warning[]> => {
    if (process.platform === "win32") return target.startsWith("\\\\") ? ["network"] : []
    if (process.platform === "darwin")
      // Disks other than the system's appear here, an unplugged one and a mounted share alike.
      return target.startsWith("/Volumes/") ? ["removable"] : []
    const mounts = parseMounts(await readFile("/proc/self/mountinfo", "utf8").catch(() => ""))
    const mount = mounts
      .filter((item) => FSUtil.contains(item.path, target))
      .reduce<Mount | undefined>((best, item) => (best && best.path.length > item.path.length ? best : item), undefined)
    if (mount === undefined) return []
    if (NETWORK.test(mount.type)) return ["network"]
    if (/^\/(media|run\/media)\//.test(mount.path)) return ["removable"]
    const device = await readlink(`/sys/dev/block/${mount.device}`).catch(() => undefined)
    if (device === undefined) return []
    // A partition's own folder is inside its disk's, which says whether the disk can be taken out.
    const disk = path.resolve("/sys/dev/block", device)
    const flags = await Promise.all(
      [disk, path.dirname(disk)].map((folder) => readFile(path.join(folder, "removable"), "utf8").catch(() => "")),
    )
    return flags.some((flag) => flag.trim() === "1") ? ["removable"] : []
  })

interface Mount {
  readonly device: string
  readonly path: string
  readonly type: string
}

/** Reads `/proc/self/mountinfo`, which writes a space in a path as `\040`. */
export const parseMounts = (text: string): Mount[] =>
  text.split("\n").flatMap((line) => {
    const [front, back] = line.split(" - ")
    const fields = front?.split(" ") ?? []
    const device = fields[2]
    const mounted = fields[4]
    const type = back?.split(" ")[0]
    if (device === undefined || mounted === undefined || type === undefined) return []
    return [{ device, path: mounted.replace(/\\(\d{3})/g, (_, code) => String.fromCharCode(parseInt(code, 8))), type }]
  })
