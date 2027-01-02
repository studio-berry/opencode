export * as ConfigExperimental from "./experimental.js"

import { Record, Schema, Struct } from "effect"
import { Machine } from "../machine.js"
import { NonNegativeInt, optional } from "../schema.js"
import { ConfigFlag } from "./flag.js"
import { ConfigModel } from "./model.js"
import { ConfigPolicy } from "./policy.js"

export class Info extends Schema.Class<Info>("ConfigExperimental.Info")({
  portable_shell_scanner: Schema.Boolean.pipe(optional).annotate({
    description: "Deprecated: the built-in shell permission scanner is now always enabled.",
  }),
  codemode_vm: Schema.Boolean.pipe(optional).annotate({
    description: "Deprecated: ignored because Code Mode always runs on the VM.",
  }),
  session_tools: Schema.Boolean.pipe(optional).annotate({
    description:
      "Deprecated: opencode.session.create and opencode.session.prompt are now always available in local sessions.",
  }),
  all_flags: Schema.Boolean.pipe(optional).annotate({
    description:
      "Enable all flags except opt-in-only flags on any build channel, like OPENCODE_FLAGS=all. Per-flag config settings take precedence over all_flags; false leaves the build defaults in effect.",
  }),
  ...Record.map(Struct.omit(ConfigFlag.registry, ["full_codemode"]), (description, key) =>
    Schema.Boolean.pipe(optional).annotate({
      description:
        ConfigFlag.optInOnly.has(key) || ConfigFlag.localOnly.has(key)
          ? description
          : `${description} Defaults to on in local and dev builds and off in releases.`,
    }),
  ),
  full_codemode: Schema.Union([Schema.Boolean, Schema.Record(Schema.String, Schema.Boolean)])
    .pipe(optional)
    .annotate({ description: ConfigFlag.registry.full_codemode }),
  video_generate: Schema.Union([
    Schema.Boolean,
    Schema.Struct({
      model: ConfigModel.Selection.pipe(optional).annotate({
        description:
          "Default model for the generate_video tool when the agent doesn't choose one, as providerID/modelID. Falls back to automatic selection when it isn't available.",
      }),
      duration: Schema.Int.check(Schema.isGreaterThan(0)).pipe(optional).annotate({
        description:
          "Default video length in seconds when the generate_video tool uses the configured model and the agent doesn't set one. Other models keep their own default.",
      }),
    }),
  ])
    .pipe(optional)
    .annotate({
      description:
        "Settings for the generate_video tool, which is offered while a connected provider has a video model.",
    }),
  part_rows: Schema.Boolean.pipe(optional).annotate({
    description:
      "Write each assistant part as its own session_part row instead of rewriting the whole message on every event. Defaults to true; set false to fall back to whole-message writes.",
  }),
  image_generate: Schema.Union([
    Schema.Boolean,
    Schema.Struct({
      model: ConfigModel.Selection.pipe(optional).annotate({
        description:
          "Default model for the generate_image tool when the agent doesn't choose one, as providerID/modelID. Falls back to automatic selection when it isn't available.",
      }),
    }),
  ])
    .pipe(optional)
    .annotate({
      description:
        "Settings for the generate_image tool, which is offered while a connected provider has an image model.",
    }),
  subagent_depth: NonNegativeInt.pipe(optional).annotate({
    description: "Maximum subagent nesting depth. Defaults to 2.",
  }),
  // Fork-only (studio-berry/opencode): read by core's checklist plugin.
  checklist: Schema.Boolean.pipe(optional).annotate({
    description:
      "Keep a task checklist of each chat's work for clients to show, written by the agent or drafted for it once a task takes several steps. Costs a short extra model call every few steps. Defaults to true; unattended sessions never get one.",
  }),
  // Fork-only (studio-berry/opencode): read by core's orchestrator plugin.
  model_tiers: Schema.Array(Schema.String).pipe(optional).annotate({
    description:
      'Models from the lead down, as "providerID/modelID": the orchestrator and research lead use the first, subagents such as general, critic and writer the second, and narrow subagents such as explore and reader the third (or the second when there is no third). Without it, the lead runs on the model selected for the session, and its subagents inherit that model. An agent\'s own model in config still wins.',
  }),
  // Fork-only (studio-berry/opencode): read by core's orchestrator and consult plugins.
  advisor: Schema.Struct({
    model: Schema.Union([Schema.String, Schema.Literal(false)])
      .pipe(optional)
      .annotate({
        description:
          'The Anthropic advisor, as "providerID/modelID": Anthropic steps consult it through Anthropic\'s advisor tool, and research agents on Anthropic consult it through the harness so its advice reaches the record. Offered only where it ranks above the model doing the work. Defaults to "anthropic/claude-opus-5-5"; false turns it off.',
      }),
    outside: Schema.Union([Schema.String, Schema.Array(Schema.String), Schema.Literal(false)])
      .pipe(optional)
      .annotate({
        description:
          'The outside advisor for providers other than Anthropic, as "providerID/modelID" or a list with one per provider. A step gets it only when its provider has an entry that outranks its model. Off by default.',
      }),
    max_per_run: NonNegativeInt.pipe(optional).annotate({
      description:
        "Consults allowed per run (a root session and its subagents) through the harness-run advisor. Defaults to 8.",
    }),
  })
    .pipe(optional)
    .annotate({
      description:
        "The advisor: how work steps up to a stronger model. Replaces advisor_model and consult_model, which still work as aliases.",
    }),
  // Fork-only (studio-berry/opencode): read by core's orchestrator plugin and the subagent tool.
  small_model: Schema.String.pipe(optional).annotate({
    description:
      'The small model tier, as "providerID/modelID": a cheap model from another family that any agent can be put on with agent_tiers, and that the subagent tool\'s model takes as "small". The choices in use are "opencode-go/mimo-v2.6-flash", "opencode-go/hy4-flash" and "opencode-go/deepseek-v4.1-flash". When set, the research critic and reviewer run on it; while its provider is not connected, and when it is not set, they run on the model of the agent that sent them.',
  }),
  // Fork-only (studio-berry/opencode): read by core's orchestrator plugin.
  agent_tiers: Schema.Record(Schema.String, Schema.Union([Schema.Literals([0, 1, 2]), Schema.Literal("small")]))
    .pipe(optional)
    .annotate({
      description:
        'Which tier each agent runs on, by agent id: 0, 1 or 2 for a model_tiers entry, or "small" for small_model. Overrides the built-in assignment, such as { "critic": 1 } to keep the research critic on the subagent tier. An agent\'s own model in config still wins.',
    }),
  // Fork-only (studio-berry/opencode): read by core's orchestrator plugin.
  advisor_model: Schema.Union([Schema.String, Schema.Literal(false)])
    .pipe(optional)
    .annotate({
      description:
        'The stronger model that agents consult through the Anthropic advisor tool, as "providerID/modelID". It is the only way work steps up to a bigger model. Offered only where it ranks above the model doing the work. Defaults to "anthropic/claude-opus-5-5"; false turns it off. Alias of advisor.model.',
    }),
  // Fork-only (studio-berry/opencode): read by core's consult plugin.
  consult_model: Schema.Union([Schema.String, Schema.Array(Schema.String), Schema.Literal(false)])
    .pipe(optional)
    .annotate({
      description:
        'The outside advisor: the stronger model that agents on providers other than Anthropic consult through the `advisor` tool, as "providerID/modelID", or a list with one per provider. A step gets the tool only when its provider has an entry that outranks its model. Anthropic steps use the Anthropic advisor (advisor_model) instead. Off by default; false turns it off. Alias of advisor.outside.',
    }),
  location_idle_timeout: Schema.Union([Schema.DurationFromString, Schema.Literal(false)])
    .pipe(optional)
    .annotate({
      description:
        'How long a location can go without session activity before its services are unloaded. Running sessions and background jobs keep a location loaded. Set to false to never unload (default: "60 minutes")',
    }),
  device_relays: Schema.Union([Schema.Array(Machine.RelayUrl), Schema.Literal(false)])
    .pipe(optional)
    .annotate({
      description:
        "Custom blood-p2p relay server URLs (`wss://` or `ws://`) for device P2P connections. Omit to use the default relay, set to `false` or `[]` to disable relays (direct UDP only), or provide one or more custom relay URLs.",
    }),
  policies: ConfigPolicy.Info.pipe(Schema.Array, optional).annotate({
    description: "Deprecated: use top-level policies. Ordered policies controlling access to configured resources",
  }),
}) {}
