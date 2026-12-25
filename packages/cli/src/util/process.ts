import { existsSync } from "node:fs"
import path from "node:path"

const entrypoint = process.argv[1] ? path.resolve(process.argv[1]) : undefined

export function selfCommand() {
  const runtime = path.basename(process.execPath, path.extname(process.execPath)).toLowerCase()
  if (runtime !== "bun" && runtime !== "node" && runtime !== "nodejs") return [process.execPath]
  if (!entrypoint) throw new Error("Failed to resolve CLI entrypoint")
  if (runtime === "node" || runtime === "nodejs") return [process.execPath, ...nodeFlags(), entrypoint]
  return [process.execPath, ...sourceFlags(entrypoint), entrypoint]
}

/**
 * Bun reads `bunfig.toml` from the working directory, so a dev CLI run from source elsewhere (say, a research project)
 * starts its own children without packages/cli's preload, and they fail to load the TUI's JSX. Bun also resolves the
 * preload that file names from the working directory, wherever the file is; where that has no `node_modules`, it
 * downloads the newest `@opentui/solid` from npm, unpinned, and can't start offline. So name the installed preload by
 * its path, and never auto-install. The workspace's own config, which has no preload, keeps out one in the working
 * directory. A compiled binary or a bundled entrypoint needs none of this.
 */
function sourceFlags(entry: string) {
  if (!/\.tsx?$/.test(entry)) return []
  // Up to the entrypoint's own package, never past it into an unrelated project.
  for (let dir = path.dirname(entry); ; dir = path.dirname(dir)) {
    if (existsSync(path.join(dir, "bunfig.toml")))
      return [
        "--no-install",
        `--config=${path.resolve(dir, "../../bunfig.toml")}`,
        `--preload=${Bun.resolveSync("@opentui/solid/preload", dir)}`,
      ]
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
