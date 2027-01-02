export * as PluginInternal from "./internal.js"

import type { Context as PluginContext, Plugin } from "@opencode/plugin/effect/plugin"
import { LayerNode } from "@opencode/util/effect/layer-node"
import type { Generation } from "./service.js"
import { httpClient, httpFetch } from "@opencode/util/effect/app-node-platform"
import { AppProcess } from "@opencode/util/process"
import { Context, Effect, Scope } from "effect"
import { Agent } from "../agent.js"
import { App } from "../app.js"
import { Artifact } from "../artifact.js"
import { BlobStore } from "../blob-store.js"
import { Model } from "../model.js"
import { Provider } from "../provider.js"
import { Command } from "../command.js"
import { Config } from "../config.js"
import { Credential } from "../credential.js"
import { Database } from "../database/database.js"
import { aiClient, aiHttpClient } from "../effect/app-node-platform.js"
import { ConfigAgentPlugin } from "../config/plugin/agent.js"
import { ConfigCommandPlugin } from "../config/plugin/command.js"
import { ConfigFormatterPlugin } from "../config/plugin/formatter.js"
import { ConfigIdentityPlugin } from "../config/plugin/identity.js"
import { ConfigInstructionPlugin } from "../config/plugin/instruction.js"
import { ConfigMcpPlugin } from "../config/plugin/mcp.js"
import { ConfigObservers } from "../config/plugin/observers.js"
import { ConfigProviderPlugin } from "../config/plugin/provider.js"
import { ConfigPolicyPlugin } from "../config/plugin/policy.js"
import { ConfigReferencePlugin } from "../config/plugin/reference.js"
import { ConfigSessionSearchPlugin } from "../config/plugin/session-search.js"
import { ConfigSkillPlugin } from "../config/plugin/skill.js"
import { VideoGeneration } from "../video-generation.js"
import { Worktree } from "../worktree.js"
import { WorktreeStrategies } from "../worktree/strategies.js"
import { Bus } from "../bus.js"
import { Environment } from "../environment/index.js"
import { FileAccess } from "../file-access.js"
import { FileMutation } from "../file-mutation.js"
import { FileWrite } from "../file-write.js"
import { Flag } from "../flag.js"
import { Formatter } from "../formatter.js"
import { Generate } from "../generate.js"
import { Form } from "../form.js"
import { FileSystem } from "../filesystem.js"
import { LocationWatcherPolicy } from "../filesystem/location-watcher-policy.js"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { Identity } from "../identity.js"
import { Image } from "../image.js"
import { InstructionDiscovery } from "../instruction-discovery.js"
import { Integration } from "../integration.js"
import { Job } from "../job.js"
import { KV } from "../kv.js"
import { Location } from "../location.js"
import { Machines } from "../machine/machines.js"
import { ModelsDev } from "../models-dev.js"
import { ModelResolver } from "../model-resolver.js"
import { Mcp } from "../mcp/index.js"
import { Npm } from "@opencode/util/npm"
import { Permission } from "../permission.js"
import { Reference } from "../reference.js"
import { WebSearch } from "../websearch.js"
import { Ripgrep } from "../ripgrep.js"
import { RipgrepBinary } from "../ripgrep/binary.js"
import { Automation } from "../automation.js"
import { Session } from "../session.js"
import { SessionCompaction } from "../session/compaction.js"
import { SessionContext } from "../session/context.js"
import { SessionInstructions } from "../session/instructions.js"
import { SessionSearch } from "../session/search.js"
import { SessionSearchBuild } from "../session/search-build.js"
import { SessionStore } from "../session/store.js"
import { SubagentJob } from "../session/subagent-job.js"
import { SharedCache } from "../shared-cache.js"
import { Shell } from "../shell.js"
import { ShellSelect } from "../shell/select.js"
import { Snapshot } from "../snapshot.js"
import { Skill } from "../skill.js"
import { SkillDiscovery } from "../skill/discovery.js"
import { Watcher } from "../filesystem/watcher.js"
import { PatchTool } from "../tool/plugin/patch.js"
import { EditTool } from "../tool/plugin/edit.js"
import { GlobTool } from "../tool/plugin/glob.js"
import { GrepTool } from "../tool/plugin/grep.js"
import { ClassifyTool } from "../tool/plugin/classify.js"
import { ImageGenerateTool } from "../tool/plugin/image-generate.js"
import { VideoGenerateTool } from "../tool/plugin/video-generate.js"
import { CdTool } from "../tool/plugin/cd.js"
import { MachineTools } from "../tool/plugin/machine.js"
import { McpEventTools } from "../tool/plugin/mcp-events.js"
import { McpResourceTools } from "../tool/plugin/mcp-resource.js"
import { OpenCodeTools } from "../tool/plugin/opencode.js"
import { QuestionTool } from "../tool/plugin/question.js"
import { HandoffTool } from "../tool/plugin/handoff.js"
import { ReadTool } from "../tool/plugin/read.js"
import { ArtifactTools } from "../tool/plugin/artifact.js"
import { AutomationTools } from "../tool/plugin/automation.js"
import { CrossSessionTools } from "../tool/plugin/cross-session.js"
import { SessionInterruptTool } from "../tool/plugin/session-interrupt.js"
import { CancelTool } from "../tool/plugin/cancel.js"
import { SessionSearchTools } from "../tool/plugin/session-search.js"
import { ShellTool } from "../tool/plugin/shell.js"
import { SkillTool } from "../tool/plugin/skill.js"
import { SubagentTool } from "../tool/plugin/subagent.js"
import { CodeModeAgentsPlugin } from "../tool/plugin/codemode-agents.js"
import { CodeModeAgents } from "../codemode/agents.js"
import { CodeModeApi } from "../codemode/api.js"
import { CodeModeRepl } from "../codemode/repl.js"
import { TodoTool } from "../tool/plugin/todo.js"
import { Tool } from "../tool.js"
import { ToolOutput } from "../tool-output.js"
import { WebSearchTool } from "../tool/plugin/websearch.js"
import { WellKnown } from "../wellknown.js"
import { WriteTool } from "../tool/plugin/write.js"
import { AgentPlugin } from "./agent.js"
import { BrowsePlugin } from "./browse.js"
import { ChecklistPlugin } from "./checklist.js"
import { CommandPlugin } from "./command.js"
import { IdentityPlugin } from "./identity.js"
import { OrchestratorPlugin } from "./orchestrator.js"
import { ThreadsPlugin } from "./threads.js"
import { LoopPlugin } from "./loop.js"
import { GoalPlugin } from "./goal.js"
import { ForkNoticePlugin } from "./fork-notice.js"
import { HomeMemoryPlugin } from "./home-memory.js"
import { PlanPlugin } from "./plan.js"
import { DeliveryPlugin } from "./delivery.js"
import { ModelsDevPlugin } from "./models-dev.js"
import { McpCodeModeDefaultsPlugin } from "./mcp-codemode-defaults.js"
import { ProviderPlugins } from "./provider.js"
import { ProviderRefresh } from "./provider/refresh.js"
import { GatewayDiscoveryPlugin } from "./provider/discovery.js"
import { DynamicProviderPlugin } from "./provider/dynamic.js"
import { OpencodePlugin } from "./provider/opencode.js"
import { ClaudeWebSearch } from "./provider/claude-agent/claude/websearch.js"
import { WebSearchPlugins } from "./websearch/index.js"
import { SkillPlugin } from "./skill.js"
import { McpSkillPlugin } from "./mcp-skill.js"
import { VcsHgPlugin } from "./vcs/hg.js"
import { ToolInputRepairPlugin } from "./tool-input-repair.js"
import { OptimizePlugin } from "./optimize.js"
// Fork-only: paper sync with Overleaf.
import { OverleafPlugin } from "./overleaf.js"
// Fork-only: publishing a project to GitHub.
import { PublishingPlugin } from "./publishing.js"
import { ConsultPlugin } from "./consult.js"
import { VcsGitPlugin } from "./vcs/git.js"
import { VerbosityPlugin } from "./verbosity.js"
// Fork-only: moves of the data folder.
import { RelocationPlugin } from "./relocation.js"
import { WarmingPlugin } from "./warming.js"
import { WorkbenchPlugin } from "./workbench.js"
import { WellKnownPlugin } from "../wellknown/plugin.js"

const nodes = [
  Agent.node,
  // Activation clears the ambient context, so built-ins see the configured build channel only through this.
  App.node,
  Artifact.node,
  AppProcess.node,
  BlobStore.node,
  ClaudeWebSearch.node,
  CodeModeAgents.node,
  CodeModeApi.node,
  CodeModeRepl.node,
  Provider.node,
  Model.node,
  ModelResolver.node,
  Command.node,
  Config.node,
  Credential.node,
  Database.node,
  Bus.node,
  Environment.node,
  FileAccess.node,
  FileMutation.node,
  FileWrite.node,
  Flag.node,
  Formatter.node,
  Generate.node,
  GoalPlugin.locksNode,
  LocationWatcherPolicy.node,
  FileSystem.node,
  FSUtil.node,
  Global.node,
  httpClient,
  httpFetch,
  Identity.node,
  Image.node,
  InstructionDiscovery.node,
  Integration.node,
  Job.node,
  KV.node,
  aiClient,
  aiHttpClient,
  Location.node,
  Machines.node,
  ModelsDev.node,
  Mcp.node,
  Npm.node,
  Permission.node,
  Form.node,
  ProviderRefresh.node,
  Reference.node,
  WebSearch.node,
  Ripgrep.node,
  RipgrepBinary.node,
  Automation.node,
  Session.node,
  SessionCompaction.node,
  SessionContext.node,
  SessionInstructions.node,
  SessionSearch.node,
  SessionSearchBuild.node,
  SessionStore.node,
  SubagentJob.node,
  SharedCache.node,
  Shell.node,
  ShellSelect.node,
  Snapshot.node,
  Skill.node,
  SkillDiscovery.node,
  Tool.node,
  ToolOutput.node,
  Watcher.node,
  WellKnown.node,
  VideoGeneration.node,
  Worktree.node,
  WorktreeStrategies.node,
] as const

// Built-in plugins see exactly these nodes' services, each declared with its `service` so it can be picked.
export const requirements = LayerNode.group(nodes)

export type Requirements = LayerNode.Output<typeof requirements>

export type InternalPlugin = Plugin<Requirements | Scope.Scope>

/**
 * With the research flag on, a research agent's session compacts automatically when its context reaches 400k tokens,
 * not near the top of the window. Other agents, such as a coding session's, keep core's default.
 * It is a fixed count, whatever the window, and the user's own `compaction.buffer` still applies: a smaller window,
 * or a larger buffer, compacts sooner.
 */
export const RESEARCH_COMPACT_AT = 400_000
const RESEARCH_AGENTS = ["research", "reader", "critic", "writer", "reviewer"]

// The research harness is loaded only when its flag is on, so `@opencode/research` (Bun-only, unpublished) stays out of
// core's runtime dependencies and the packed SDK. Its plugin ids are written out here for the same reason.
const Research = {
  id: "opencode.research",
  effect: Effect.fn("ResearchPlugin")(function* (ctx: PluginContext) {
    if (!(yield* Flag.enabled("research"))) return
    const compaction = yield* SessionCompaction.Service
    yield* compaction.transform((editor) =>
      editor.configure({
        agents: Object.fromEntries(RESEARCH_AGENTS.map((agent) => [agent, { at: RESEARCH_COMPACT_AT }])),
      }),
    )
    const research = yield* Effect.promise(() => import("#research"))
    yield* research.default.effect(ctx)
  }),
}

// Registered last, so its `http.request` hook sees the request body as sent, after every rewrite, its
// agent transform puts the writer's rules after every rule config added, and its unattended permission hook runs after
// every other plugin's.
const ResearchCapture = {
  id: "opencode.research.capture",
  effect: Effect.fn("ResearchCapturePlugin")(function* (ctx: PluginContext) {
    if (!(yield* Flag.enabled("research"))) return
    const research = yield* Effect.promise(() => import("#research"))
    yield* research.Capture.effect(ctx)
    // A session `opencode research run` marked unattended never waits on a person: asks are denied and kept, tools
    // narrowed to the research team's. Last, so no later permission hook turns its denial back into an ask.
    yield* research.Unattended.plugin.effect(ctx)
    // After config's agent rules, so a config that allows tools for every agent does not reach the writer.
    yield* ctx.agent.transform((editor) => research.Team.seal(editor))
  }),
}

const Delivery = {
  id: DeliveryPlugin.Plugin.id,
  effect: Effect.fn("DeliveryPlugin")(function* (ctx: PluginContext) {
    if (!(yield* Flag.enabled("live_delivery"))) return
    yield* DeliveryPlugin.Plugin.effect(ctx)
  }),
}

// Fork-only: loop mode replaces upstream's GoalPlugin only while the opt-in `loop_mode` flag is on. Exactly one of the
// two serves the goal RPC.
const Loop = {
  id: LoopPlugin.Plugin.id,
  effect: Effect.fn("LoopPlugin")(function* (ctx: PluginContext) {
    if (!(yield* Flag.enabled("loop_mode"))) return
    yield* LoopPlugin.Plugin.effect(ctx)
  }),
}

const Goal = {
  id: GoalPlugin.Plugin.id,
  effect: Effect.fn("GoalPlugin")(function* (ctx: PluginContext) {
    if (yield* Flag.enabled("loop_mode")) return
    yield* GoalPlugin.Plugin.effect(ctx)
  }),
}

const pre = [
  ToolInputRepairPlugin.Plugin,
  ConfigObservers.worktree,
  ConfigMcpPlugin.Plugin,
  BrowsePlugin.Plugin,
  McpCodeModeDefaultsPlugin.Plugin,
  WellKnownPlugin.Plugin,
  VcsGitPlugin.Plugin,
  AgentPlugin.Plugin,
  // Fork-only: makes the orchestrator the default agent and adds message_parent.
  OrchestratorPlugin.Plugin,
  // Fork-only: loop mode, an experiment loop (loop.ts), behind the opt-in `loop_mode` flag.
  Loop,
  ForkNoticePlugin.Plugin,
  HomeMemoryPlugin.Plugin,
  PlanPlugin.Plugin,
  CommandPlugin.Plugin,
  // Upstream's GoalPlugin, unless loop mode is on (see Goal above).
  Goal,
  Delivery,
  SkillPlugin.Plugin,
  VcsHgPlugin.Plugin,
  ModelsDevPlugin,
  ...ProviderPlugins,
  ...WebSearchPlugins,
  PatchTool.Plugin,
  ...OptimizePlugin.Plugins,
  VerbosityPlugin.Plugin,
  IdentityPlugin.Plugin,
  EditTool.Plugin,
  GlobTool.Plugin,
  GrepTool.Plugin,
  ImageGenerateTool.Plugin,
  VideoGenerateTool.Plugin,
  ClassifyTool.Plugin,
  OpenCodeTools.Plugin,
  McpEventTools.Plugin,
  McpResourceTools.Plugin,
  QuestionTool.Plugin,
  HandoffTool.Plugin,
  ReadTool.Plugin,
  ArtifactTools.Plugin,
  AutomationTools.Plugin,
  CancelTool.Plugin,
  CdTool.Plugin,
  MachineTools.Plugin,
  CrossSessionTools.Plugin,
  SessionInterruptTool.Plugin,
  SessionSearchTools.Plugin,
  ShellTool.Plugin,
  SkillTool.Plugin,
  SubagentTool.Plugin,
  // Fork-only: threads of one chat list and message each other.
  ThreadsPlugin.Plugin,
  CodeModeAgentsPlugin.Plugin,
  TodoTool.Plugin,
  // Fork-only: the task checklist clients show. After TodoTool, whose tool it replaces.
  ChecklistPlugin.Plugin,
  WebSearchTool.Plugin,
  WriteTool.Plugin,
  Research,
  // Fork-only: model tiers for the orchestrator and subagents, after Research so they cover its agents.
  OrchestratorPlugin.Tiers,
  // Fork-only: the outside advisor, for providers the Anthropic advisor tool does not reach.
  ConsultPlugin.Plugin,
  WarmingPlugin.Plugin,
  // After built-in skill plugins and before external plugins, so plugin `skill.transform` callbacks see disk and MCP
  // skills while `ConfigPolicyPlugin` in `post` still enforces `skill.use` rules last.
  ConfigSkillPlugin.CompatibilityPlugin,
  ConfigSkillPlugin.Plugin,
  McpSkillPlugin.Plugin,
] as const satisfies readonly InternalPlugin[]

const post = [
  ConfigInstructionPlugin.Plugin,
  ConfigReferencePlugin.Plugin,
  ConfigAgentPlugin.Plugin,
  ConfigCommandPlugin.Plugin,
  ConfigObservers.compaction,
  ConfigFormatterPlugin.Plugin,
  ConfigObservers.image,
  ConfigObservers.locationWatcher,
  ConfigObservers.shell,
  ConfigSessionSearchPlugin.Plugin,
  ConfigObservers.snapshot,
  ConfigObservers.toolOutput,
  ConfigIdentityPlugin.Plugin,
  ConfigProviderPlugin.Plugin,
  // After config's plugin, so the providers it discovers for already carry their configured settings and headers.
  GatewayDiscoveryPlugin,
  // Run the dynamic npm SDK loader after SDK, instance, and external plugins register their `sdk` hooks.
  DynamicProviderPlugin,
  ConfigObservers.websearch,
  // Fork-only: the settings the desktop app edits. After config, so a project's own defaults win over the global ones.
  WorkbenchPlugin.Plugin,
  // Fork-only: plans and schedules moves of the data folder, for the desktop app.
  RelocationPlugin.Plugin,
  // Fork-only: publishes projects to private GitHub repositories and keeps them up to date.
  PublishingPlugin.Plugin,
  // Fork-only: syncs paper folders with Overleaf projects.
  OverleafPlugin.Plugin,
  ConfigPolicyPlugin.Plugin,
  ResearchCapture,
] as const satisfies readonly InternalPlugin[]

// Repository config must not switch off policy enforcement or the Console connection that delivers
// organization statements, so plugin remove operations skip these IDs.
export const guarded: ReadonlySet<string> = new Set([OpencodePlugin.id, ConfigPolicyPlugin.Plugin.id])

export const list = Effect.fn("PluginInternal.list")(function* () {
  // Capture only services; activation supplies the child Scope and batching context.
  const context = Context.pick(...nodes.map((node) => node.service))(yield* Effect.context<Requirements>())
  const resolve = (plugins: readonly InternalPlugin[]) =>
    plugins.map(
      (plugin) =>
        ({
          id: plugin.id,
          effect: (host) => plugin.effect(host).pipe(Effect.provide(context)),
          revision: "internal",
          source: { type: "builtin" },
        }) satisfies Generation,
    )
  return {
    pre: resolve(pre),
    post: resolve(post),
  }
})
