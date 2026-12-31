export * as OverleafNames from "./names.js"

import type { Overleaf } from "@opencode/schema/overleaf"

/** Which Overleaf project an address names, and which file names a sync leaves alone. */

const PROJECT = /^[0-9a-f]{24}$/
const PROJECT_HOSTS = new Set(["overleaf.com", "www.overleaf.com"])
const GIT_HOST = "git.overleaf.com"

/** The project's id from its page's address or its Git address, or none for any other text. */
export function parseProject(input: string): string | undefined {
  // Overleaf's Git dialog offers the whole command to copy.
  const text = input.trim().replace(/^git\s+clone\s+/, "")
  if (!URL.canParse(text)) return undefined
  const url = new URL(text)
  if (url.protocol !== "https:" || url.port !== "" || url.password !== "") return undefined
  const parts = url.pathname.split("/").filter((part) => part !== "")
  if (PROJECT_HOSTS.has(url.hostname) && url.username === "" && parts[0] === "project" && PROJECT.test(parts[1] ?? ""))
    return parts[1]
  if (
    url.hostname === GIT_HOST &&
    (url.username === "" || url.username === "git") &&
    parts.length === 1 &&
    PROJECT.test(parts[0]!)
  )
    return parts[0]
  return undefined
}

export const pageOf = (id: string) => `https://www.overleaf.com/project/${id}`

/** Two names with the same fold are one file on Windows and macOS. */
export const fold = (name: string) => name.normalize("NFC").toLowerCase()

const BUILD =
  /(\.(aux|log|toc|lof|lot|out|bbl|bcf|blg|run\.xml|fls|fdb_latexmk|synctex|synctex\.gz|synctex\(busy\)|dvi|xdv|nav|snm|vrb|idx|ilg|ind|acn|acr|alg|glg|glo|gls)|~)$/i
const CLUTTER = new Set(["thumbs.db", "desktop.ini"])
const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i

/** Why a file or folder with this name does not sync, or none. `path` is relative, with forward slashes. */
export function skip(path: string): Overleaf.SkipReason | undefined {
  const parts = path.split("/")
  // Names from Overleaf reach the disk, so each must stay inside the folder and mean the same file on every system.
  // Text that was not valid UTF-8 holds U+FFFD, and no longer names the file it came from.
  if (
    parts.some(
      (part) =>
        part === "" ||
        part === "." ||
        part === ".." ||
        /[\0-\x1f\x7f\\:*?"<>|\uFFFD]/.test(part) ||
        /[. ]$/.test(part) ||
        RESERVED.test(part),
    )
  )
    return "name"
  if (parts.some((part) => part.startsWith("."))) return "hidden"
  const name = parts.at(-1)!
  if (BUILD.test(name) || CLUTTER.has(name.toLowerCase())) return "build"
  return undefined
}
