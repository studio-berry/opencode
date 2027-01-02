import { spawnSync } from "child_process"
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "fs"
import fs from "fs/promises"
import path from "path"
import { pathToFileURL } from "url"

/**
 * A stand-in for the `gh` command line tool. Run as a program, it answers `gh api` from a state file and makes bare
 * repositories in a folder that stands for GitHub. A project reaches them once `route` rewrites GitHub's address.
 */

export interface State {
  readonly login?: string
  readonly offline?: boolean
  readonly organizations: Readonly<Record<string, boolean>>
  readonly repositories: Readonly<Record<string, { readonly private: boolean }>>
  /** New repositories cannot be reached by git. */
  readonly broken?: boolean
}

export async function install(root: string) {
  const bin = path.join(root, "bin")
  const state = path.join(root, "gh.json")
  const calls = path.join(root, "calls.log")
  const save = (next: State) => writeFileSync(state, JSON.stringify(next))
  save({ login: "ada", organizations: { "lab-notes": true, readers: false }, repositories: {} })
  writeFileSync(calls, "")
  await fs.mkdir(bin, { recursive: true })
  const command = `"${process.execPath}" "${import.meta.path}" "${root}"`
  if (process.platform === "win32") await fs.writeFile(path.join(bin, "gh.cmd"), `@${command} %*\r\n`)
  else await fs.writeFile(path.join(bin, "gh"), `#!/bin/sh\nexec ${command} "$@"\n`, { mode: 0o755 })
  return {
    bin,
    repository: (name: string) => path.join(root, "github", `${name}.git`),
    calls: () => readFileSync(calls, "utf8"),
    update: (change: (state: State) => State) => save(change(JSON.parse(readFileSync(state, "utf8")))),
    /** Sends a project's GitHub addresses to the folder of bare repositories. */
    route: (project: string) =>
      fs.appendFile(
        path.join(project, ".git", "config"),
        `[url "${pathToFileURL(path.join(root, "github")).href}/"]\n\tinsteadOf = https://github.com/\n`,
      ),
  }
}

function main(root: string, args: readonly string[]) {
  const file = path.join(root, "gh.json")
  const state: State = JSON.parse(readFileSync(file, "utf8"))
  appendFileSync(path.join(root, "calls.log"), `${JSON.stringify(args)}\n`)
  const answer = (value: unknown, status = 200) => {
    process.stdout.write(JSON.stringify(value))
    if (status < 400) return 0
    process.stderr.write(`gh: ${status} (HTTP ${status})\n`)
    return 1
  }
  if (state.offline) {
    process.stderr.write("error connecting to api.github.com\n")
    return 1
  }
  if (state.login === undefined) {
    process.stderr.write("To get started with GitHub CLI, please run:  gh auth login\n")
    return 4
  }
  const rest = args.slice(3)
  if (rest[0] === "graphql")
    return answer({
      data: {
        viewer: {
          login: state.login,
          organizations: {
            nodes: Object.entries(state.organizations).map(([login, allowed]) => ({
              login,
              viewerCanCreateRepositories: allowed,
            })),
          },
        },
      },
    })
  if (rest[0] === "--method") {
    const owner = rest[2] === "user/repos" ? state.login : rest[2]!.split("/")[1]!
    const name = `${owner}/${rest.find((item) => item.startsWith("name="))!.slice("name=".length)}`
    if (state.repositories[name]) return answer({ errors: [{ message: "name already exists on this account" }] }, 422)
    const created = { private: rest.includes("private=true") }
    writeFileSync(file, JSON.stringify({ ...state, repositories: { ...state.repositories, [name]: created } }))
    const folder = path.join(root, "github", `${name}.git`)
    if (!state.broken && !existsSync(folder)) spawnSync("git", ["init", "-q", "--bare", folder])
    return answer(created, 201)
  }
  const found = state.repositories[rest[0]!.slice("repos/".length)]
  return found ? answer(found) : answer({ message: "Not Found" }, 404)
}

if (import.meta.main) process.exitCode = main(process.argv[2]!, process.argv.slice(3))
