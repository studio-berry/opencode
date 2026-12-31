export * as WorkbenchZip from "./zip.js"

import { inflateRawSync } from "node:zlib"
import { Result } from "effect"

/**
 * Reads a small ZIP archive that came from anywhere. It trusts nothing in it: every name must stay inside the folder it
 * is unpacked to, links and encrypted entries are refused, and sizes are held to limits as the data is inflated, not as
 * the archive states them.
 */

export interface File {
  readonly name: string
  readonly bytes: Uint8Array
}

export const MAX_FILES = 2_000
export const MAX_BYTES = 200 * 1024 * 1024

const END = 0x06054b50
const ENTRY = 0x02014b50
const LOCAL = 0x04034b50
const END_SIZE = 22
const ENTRY_SIZE = 46
const LOCAL_SIZE = 30

const damaged = Result.fail("The ZIP file is damaged.")

/** True for a relative path with forward slashes that cannot leave its folder, on any system. */
export const isSafe = (name: string) =>
  name.length > 0 &&
  !/[\0-\x1f\\:*?"<>|]/.test(name) &&
  !name.startsWith("/") &&
  name.split("/").every((part) => part !== "" && part !== "." && part !== ".." && !/[. ]$/.test(part))

export function read(archive: Uint8Array): Result.Result<readonly File[], string> {
  const buffer = Buffer.from(archive.buffer, archive.byteOffset, archive.byteLength)
  const end = findEnd(buffer)
  if (end === undefined) return Result.fail("This is not a ZIP file.")
  const count = buffer.readUInt16LE(end + 10)
  if (count === 0xffff || count > MAX_FILES) return Result.fail(`The ZIP file holds more than ${MAX_FILES} files.`)

  const files: File[] = []
  const seen = new Set<string>()
  let total = 0
  let at = buffer.readUInt32LE(end + 16)
  for (let index = 0; index < count; index++) {
    if (at + ENTRY_SIZE > buffer.length || buffer.readUInt32LE(at) !== ENTRY) return damaged
    const flags = buffer.readUInt16LE(at + 8)
    const method = buffer.readUInt16LE(at + 10)
    const packed = buffer.readUInt32LE(at + 20)
    const nameLength = buffer.readUInt16LE(at + 28)
    const next = at + ENTRY_SIZE + nameLength + buffer.readUInt16LE(at + 30) + buffer.readUInt16LE(at + 32)
    const unixMode = buffer.readUInt32LE(at + 38) >>> 16
    const local = buffer.readUInt32LE(at + 42)
    if (next > buffer.length) return damaged
    const name = buffer.toString("utf8", at + ENTRY_SIZE, at + ENTRY_SIZE + nameLength)
    at = next

    const folder = name.endsWith("/")
    if (!isSafe(folder ? name.slice(0, -1) : name))
      return Result.fail("The ZIP file names a file outside its own folder, or one that some systems cannot hold.")
    if ((unixMode & 0o170000) === 0o120000)
      return Result.fail("The ZIP file contains a link. Replace it with the file.")
    if (folder || isClutter(name)) continue
    if ((flags & 1) !== 0) return Result.fail("The ZIP file is locked with a password.")
    if (method !== 0 && method !== 8)
      return Result.fail("The ZIP file uses a compression method that is not supported.")
    // Two names that differ only in case are one file on Windows and macOS.
    if (seen.has(name.toLowerCase())) return Result.fail("The ZIP file names the same file twice.")
    seen.add(name.toLowerCase())

    if (local + LOCAL_SIZE > buffer.length || buffer.readUInt32LE(local) !== LOCAL) return damaged
    const start = local + LOCAL_SIZE + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28)
    if (start + packed > buffer.length) return damaged
    const data = buffer.subarray(start, start + packed)
    const bytes = method === 0 ? Result.succeed(data) : inflate(data, MAX_BYTES - total)
    if (Result.isFailure(bytes)) return Result.fail(bytes.failure)
    total += bytes.success.byteLength
    if (total > MAX_BYTES) return Result.fail(tooLarge)
    files.push({ name, bytes: bytes.success })
  }
  return Result.succeed(files)
}

const tooLarge = "The files in the ZIP are too large. Keep them under 200 MB."

const inflate = (data: Uint8Array, room: number) =>
  Result.try({
    try: (): Uint8Array => inflateRawSync(data, { maxOutputLength: Math.max(room, 1) }),
    catch: (error) =>
      error instanceof Error && "code" in error && error.code === "ERR_BUFFER_TOO_LARGE"
        ? tooLarge
        : "The ZIP file is damaged.",
  })

/** The end record, which a comment of up to 64 KB may follow. */
function findEnd(buffer: Buffer) {
  for (let at = buffer.length - END_SIZE; at >= Math.max(0, buffer.length - END_SIZE - 0xffff); at--)
    if (buffer.readUInt32LE(at) === END) return at
  return undefined
}

const isClutter = (name: string) =>
  name.startsWith("__MACOSX/") || name.split("/").some((part) => part === ".DS_Store" || part === "Thumbs.db")
