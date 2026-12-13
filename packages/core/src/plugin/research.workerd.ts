import { Plugin } from "@opencode/plugin/effect"
import type { AgentEditor } from "@opencode/plugin/effect/agent"
import type * as Research from "@opencode/research"
import { Effect } from "effect"

export type * from "@opencode/research"

// The research harness needs Bun and the filesystem, so on workerd `#research` resolves here. Core's research plugins
// check only the `research` flag before importing it, so with the flag on (as with `all_flags`) they reach this module.
// Each export is a no-op with the shape core uses (`internal.ts`), so the plugins load and do nothing instead of
// failing. The research tools, agents, and model-call capture are absent on workerd.

export default Plugin.define({
  id: "opencode.research",
  effect: () => Effect.void,
}) satisfies typeof Research.default

export const Capture = Plugin.define({
  id: "opencode.research.capture",
  effect: () => Effect.void,
}) satisfies typeof Research.Capture

export const Unattended = {
  plugin: Plugin.define({
    id: "opencode.research.unattended",
    effect: () => Effect.void,
  }),
} satisfies Pick<typeof Research.Unattended, "plugin">

// Leaves every agent as config left it: workerd has no research team to seal.
export const Team = {
  seal: (_editor: AgentEditor) => {},
} satisfies Pick<typeof Research.Team, "seal">
