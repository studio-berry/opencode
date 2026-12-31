export * as WorkbenchVariables from "./variables.js"

import type { Workbench } from "@opencode/schema/workbench"
import type { WorkbenchStore } from "./store.js"

type Values = WorkbenchStore.Variables["global"]

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
const MAX_VALUE = 32 * 1024

// Names that change which program runs or what it loads. Setting one here would change every command an agent runs,
// without the command showing it.
const REFUSED = new Set([
  "PATH",
  "PATHEXT",
  "HOME",
  "USERPROFILE",
  "SHELL",
  "COMSPEC",
  "IFS",
  "ENV",
  "BASH_ENV",
  "ZDOTDIR",
  "PROMPT_COMMAND",
  "NODE_OPTIONS",
  "PYTHONSTARTUP",
  "PYTHONHOME",
  "PERL5OPT",
  "RUBYOPT",
  "JAVA_TOOL_OPTIONS",
  "GIT_SSH",
  "GIT_SSH_COMMAND",
  "GIT_EXEC_PATH",
])
const REFUSED_PREFIX = ["LD_", "DYLD_", "OPENCODE_", "BASH_FUNC_"]

const SECRET_NAME = /(^|_)(API_?KEY|KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|CREDENTIALS?)(_|$)/i
const SECRET_VALUE =
  /^(sk-|sk_|ghp_|gho_|ghs_|github_pat_|glpat-|hf_|xox[abpr]-|AKIA|AIza|-----BEGIN [A-Z ]*PRIVATE KEY)/

/** Why a name cannot be set, or none. */
export function refuseName(name: string) {
  if (!NAME.test(name)) return "Use letters, digits and underscores, and start with a letter or an underscore."
  const upper = name.toUpperCase()
  if (REFUSED.has(upper) || REFUSED_PREFIX.some((prefix) => upper.startsWith(prefix)))
    return `${name} controls which programs run, so it cannot be set here.`
  return undefined
}

/** Why a value cannot be set, or none. */
export function refuseValue(value: string) {
  if (value.includes("\0")) return "The value contains a character that a variable cannot hold."
  if (value.length > MAX_VALUE) return "The value is too long. Keep it under 32 KB."
  return undefined
}

/** True for a value that looks like a key or a password. */
export const looksSecret = (name: string, value: string) =>
  SECRET_VALUE.test(value) || (SECRET_NAME.test(name) && value.length >= 8)

export const info = (name: string, entry: Values[string], overridden: boolean): Workbench.Variable => ({
  name,
  secret: entry.secret,
  ...(entry.secret ? {} : { value: entry.value }),
  exposed: !entry.secret && looksSecret(name, entry.value),
  overridden,
})

/** The variables a command in `projectID` gets: the project's over the global ones. */
export const applied = (variables: WorkbenchStore.Variables, projectID: string): Record<string, string> =>
  Object.fromEntries(
    Object.entries({ ...variables.global, ...variables.projects[projectID] })
      // The file can be edited by hand, so names are checked again where they take effect.
      .filter(([name]) => refuseName(name) === undefined)
      .map(([name, entry]) => [name, entry.value]),
  )

export const list = (values: Values, over: Values): Workbench.Variable[] =>
  Object.entries(values)
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([name, entry]) => info(name, entry, Object.hasOwn(over, name)))
