#!/usr/bin/env bun
// Fork-only (studio-berry/opencode). Lets `bun install`, and so the pre-push hook, succeed in Claude Code cloud sessions.
// Bun downloads `github:` dependencies as tarballs from api.github.com, which the cloud proxy refuses (403) for repos
// outside the session's GitHub access. `git clone` of the same public repos is allowed, so this script clones each
// `github:` dependency in bun.lock at its pinned commit and writes it where bun's cache would have put the tarball.
// It is a no-op for dependencies already cached, so running it on a machine with full GitHub access is harmless.
// Usage: bun script/cloud/prefetch-github-deps.ts [--install]
//   --install  also runs `bun install` and fails, naming the dependency, if any `github:` package is still missing.
import { $ } from "bun"
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"

type Dependency = { name: string; owner: string; repo: string; commit: string; cacheKey: string }

const root = path.resolve(import.meta.dir, "../..")
const lock = await Bun.file(path.join(root, "bun.lock")).text()
const cache = (await $`bun pm cache`.cwd(root).quiet().text()).trim()
const dependencies = parse(lock)

const fetched = await Promise.all(dependencies.map(prefetch))
dependencies.forEach((dependency, index) =>
  console.log(
    `${fetched[index] ? "fetched" : "cached "} ${dependency.name} ${dependency.owner}/${dependency.repo}#${dependency.commit}`,
  ),
)

if (process.argv.includes("--install")) await install()

// Lockfile entries look like:
//   "ghostty-web": ["ghostty-web@github:anomalyco/ghostty-web#e91e38a", {}, "anomalyco-ghostty-web-e91e38a", "sha512-..."],
function parse(text: string): Dependency[] {
  const entry = /\["((?:@[^"@/]+\/)?[^"@]+)@github:([^/"]+)\/([^#"]+)#([0-9a-f]+)",\s*\{[^\]]*?\},\s*"([^"]+)"/g
  const found = [...text.matchAll(entry)].map(([, name, owner, repo, commit, cacheKey]) => ({
    name,
    owner,
    repo,
    commit,
    cacheKey,
  }))
  return [...new Map(found.map((dependency) => [dependency.cacheKey, dependency])).values()]
}

// Bun's cache folder for a GitHub tarball is `@GH@<owner>-<repo>-<short commit>@@@1` (bun 1.4).
function cacheDir(dependency: Dependency) {
  return path.join(cache, `@GH@${dependency.cacheKey}@@@1`)
}

async function prefetch(dependency: Dependency) {
  const target = cacheDir(dependency)
  if (existsSync(target) && readdirSync(target).length > 0) return false
  const clone = mkdtempSync(path.join(tmpdir(), "prefetch-"))
  try {
    const url = `https://github.com/${dependency.owner}/${dependency.repo}.git`
    await $`git clone --quiet --filter=blob:none --no-checkout ${url} ${clone}`.quiet()
    await $`mkdir -p ${target}`
    // Same tree GitHub's tarball has: tracked files at that commit, without submodule contents.
    await $`git -C ${clone} archive ${dependency.commit} | tar -x -C ${target}`.quiet()
    return true
  } catch (error) {
    rmSync(target, { recursive: true, force: true })
    throw new Error(`could not clone ${dependency.owner}/${dependency.repo} at ${dependency.commit}: ${error}`)
  } finally {
    rmSync(clone, { recursive: true, force: true })
  }
}

async function install() {
  const result = await $`bun install`.cwd(root).nothrow()
  const missing = dependencies.filter(
    (dependency) => !existsSync(path.join(root, "node_modules/.bun", installedName(dependency))),
  )
  if (missing.length === 0 && result.exitCode === 0) return
  console.error(
    [
      "",
      `bun install did not install: ${missing.map((dependency) => dependency.name).join(", ") || "(see bun output above)"}.`,
      "If the folders above were written, bun probably changed how it names GitHub tarballs in its cache",
      `(this script writes ${missing[0] ? cacheDir(missing[0]) : "@GH@<owner>-<repo>-<commit>@@@1"}).`,
      "This is a cloud setup problem, not a typecheck bug: fix cacheDir() in script/cloud/prefetch-github-deps.ts.",
    ].join("\n"),
  )
  process.exit(1)
}

// node_modules/.bun/ghostty-web@github+anomalyco+ghostty-web+e91e38a
function installedName(dependency: Dependency) {
  return `${dependency.name.replace("/", "+")}@github+${dependency.owner}+${dependency.repo}+${dependency.commit}`
}
