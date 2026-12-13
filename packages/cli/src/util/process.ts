import { existsSync } from "node:fs"
import path from "node:path"

const entrypoint = process.argv[1] ? path.resolve(process.argv[1]) : undefined

export function selfCommand() {
  const runtime = path.basename(process.execPath, path.extname(process.execPath)).toLowerCase()
  if (runtime !== "bun" && runtime !== "node" && runtime !== "nodejs") return [process.execPath]
  if (!entrypoint) throw new Error("Failed to resolve CLI entrypoint")
  if (runtime === "node" || runtime === "nodejs") return [process.execPath, ...nodeFlags(), entrypoint]
  return [process.execPath, ...bunConfig(entrypoint), entrypoint]
}

/**
 * Bun reads `bunfig.toml` from the working directory, so a dev CLI run from source elsewhere (say, a research project)
 * starts its own children without packages/cli's preload, and they fail to load the TUI's JSX. Name the config beside
 * the source entrypoint explicitly. A compiled binary or a bundled entrypoint needs none.
 */
function bunConfig(entry: string) {
  if (!/\.tsx?$/.test(entry)) return []
  // Up to the entrypoint's own package, never past it into an unrelated project.
  for (let dir = path.dirname(entry); ; dir = path.dirname(dir)) {
    const file = path.join(dir, "bunfig.toml")
    if (existsSync(file)) return [`--config=${file}`]
    if (existsSync(path.join(dir, "package.json")) || path.dirname(dir) === dir) return []
  }
}

function nodeFlags() {
  return process.execArgv.flatMap((arg, index, args) => {
    if (index > 0 && args[index - 1] === "--conditions") return []
    if (arg === "--conditions") return args[index + 1] ? [arg, args[index + 1]] : []
    if (arg.startsWith("--conditions=")) return [arg]
    if (
      arg === "--experimental-ffi" ||
      arg === "--use-system-ca" ||
      arg === "--enable-source-maps" ||
      arg === "--no-addons"
    )
      return [arg]
    if (arg === "--no-warnings" || arg.startsWith("--disable-warning=")) return [arg]
    return []
  })
}
