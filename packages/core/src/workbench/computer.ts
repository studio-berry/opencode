export * as WorkbenchComputer from "./computer.js"

import type { Workbench } from "@opencode/schema/workbench"
import type { FSUtil } from "@opencode/util/fs-util"
import type { AppProcess } from "@opencode/util/process"
import { Duration, Effect, Option } from "effect"
import { ChildProcess } from "effect/process"
import { statfs } from "node:fs/promises"
import os from "node:os"
import path from "path"

const MB = 1024 * 1024
const GB = 1024 * MB
/** Billions of weights in the sizes local models commonly come in. */
export const SIZES = [4, 8, 14, 32, 70, 120]
const WALK_TIME = Duration.seconds(3)

type Graphics = Workbench.Computer["graphics"][number]

/**
 * Memory a model of `size` billion weights needs: 0.5625 bytes a weight, which common four-bit formats average once
 * their scales are counted, and 1.5 GB for the conversation and the runner. A long context needs more.
 */
export const needs = (size: number) => Math.round(size * 1e9 * 0.5625 + 1.5 * GB)

/** The parts of the card that follow from the hardware found. */
export function capacity(memory: number, graphics: readonly Graphics[]) {
  const own = graphics.reduce((most, card) => Math.max(most, card.bytes ?? 0), 0)
  // macOS lets graphics use about two thirds of a small shared memory and three quarters of a larger one.
  const shared = graphics.some((card) => card.shared) ? memory * (memory > 36 * GB ? 0.75 : 2 / 3) : 0
  const usable = Math.round(Math.max(own, shared))
  return {
    usable,
    fits: SIZES.map((size) => {
      const bytes = needs(size)
      return {
        size,
        needs: bytes,
        where:
          bytes <= usable ? ("graphics" as const) : bytes <= memory * 0.7 ? ("memory" as const) : ("none" as const),
      }
    }),
  }
}

/** Reads `nvidia-smi --query-gpu=name,memory.total --format=csv,noheader,nounits`. */
export const parseNvidia = (output: string): Graphics[] =>
  output
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .map((line) => {
      const comma = line.lastIndexOf(",")
      const size = Number(line.slice(comma + 1))
      const name = comma === -1 ? line : line.slice(0, comma).trim()
      return Number.isFinite(size) && size > 0 && comma !== -1
        ? { name, bytes: Math.round(size * MB), shared: false }
        : { name, shared: false }
    })

export const make = (fs: FSUtil.Interface, run: AppProcess.Interface["run"]) => {
  const output = (command: string, args: readonly string[]) =>
    run(ChildProcess.make(command, args, { stdin: "ignore" }), {
      timeout: "3 seconds",
      maxOutputBytes: 64 * 1024,
    }).pipe(
      Effect.map((result) => (result.exitCode === 0 ? result.stdout.toString("utf8") : "")),
      Effect.orElseSucceed(() => ""),
    )

  // Linux names the memory of AMD cards in the device's folder.
  const amd = fs.scan("/sys/class/drm/card*/device/mem_info_vram_total").pipe(
    Effect.flatMap(
      Effect.forEach((file) =>
        fs
          .readFileString(file)
          .pipe(
            Effect.map((text): Graphics => ({ name: "AMD graphics", bytes: Number(text.trim()) || 0, shared: false })),
          ),
      ),
    ),
    Effect.orElseSucceed((): Graphics[] => []),
  )

  const graphics = Effect.gen(function* () {
    if (process.platform === "darwin" && process.arch === "arm64")
      return [{ name: os.cpus()[0]?.model ?? "Apple graphics", shared: true }] satisfies Graphics[]
    const nvidia = parseNvidia(
      yield* output("nvidia-smi", ["--query-gpu=name,memory.total", "--format=csv,noheader,nounits"]),
    )
    if (nvidia.length > 0 || process.platform !== "linux") return nvidia
    return (yield* amd).filter((card) => (card.bytes ?? 0) > 0)
  })

  const sizeOf = Effect.fnUntraced(function* (root: string) {
    const count = { bytes: 0 }
    const queue = [root]
    const walk = Effect.gen(function* () {
      // Index order: folders found on the way join the end.
      for (const directory of queue) {
        const entries = yield* fs.readDirectoryEntries(directory).pipe(Effect.orElseSucceed(() => []))
        queue.push(
          ...entries.filter((item) => item.type === "Directory").map((item) => path.join(directory, item.name)),
        )
        const sizes = yield* Effect.forEach(
          entries.filter((item) => item.type === "File"),
          (item) =>
            fs.stat(path.join(directory, item.name)).pipe(
              Effect.map((stat) => Number(stat.size)),
              Effect.orElseSucceed(() => 0),
            ),
          { concurrency: 16 },
        )
        count.bytes += sizes.reduce((sum, size) => sum + size, 0)
      }
    })
    const finished = yield* walk.pipe(Effect.timeoutOption(WALK_TIME))
    return { bytes: count.bytes, complete: Option.isSome(finished) }
  })

  return {
    computer: graphics.pipe(
      Effect.map((cards): Workbench.Computer => {
        const cpus = os.cpus()
        const memory = os.totalmem()
        return {
          system: os.type() === "Darwin" ? "macOS" : os.type() === "Windows_NT" ? "Windows" : os.type(),
          processor: cpus[0]?.model.trim() || os.arch(),
          cores: cpus.length,
          memory,
          free: os.freemem(),
          graphics: cards,
          ...capacity(memory, cards),
        }
      }),
    ),
    storage: Effect.fn("WorkbenchComputer.storage")(function* (
      folders: readonly { readonly id: "data" | "config" | "cache" | "state"; readonly path: string }[],
    ) {
      const sized = yield* Effect.forEach(
        folders,
        (folder) => sizeOf(folder.path).pipe(Effect.map((size) => ({ ...folder, ...size }))),
        { concurrency: "unbounded" },
      )
      const data = folders.find((folder) => folder.id === "data")?.path ?? os.homedir()
      const disk = yield* Effect.tryPromise(() => statfs(data)).pipe(Effect.option)
      return {
        folders: sized,
        free: Option.match(disk, { onNone: () => 0, onSome: (info) => info.bavail * info.bsize }),
        total: Option.match(disk, { onNone: () => 0, onSome: (info) => info.blocks * info.bsize }),
      } satisfies Workbench.Storage
    }),
  }
}
