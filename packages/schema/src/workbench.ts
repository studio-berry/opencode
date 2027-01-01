export * as Workbench from "./workbench.js"

import { Schema } from "effect"
import { Rpc } from "./rpc.js"
import { NonNegativeInt, optional } from "./schema.js"

/**
 * The workbench plugin's RPC: the settings a person edits in the desktop app that the server keeps and applies.
 * `global` settings hold for every project; `project` settings hold for the project the call's location is in, and are
 * kept in the server's own data folder, never in the project's files.
 */

export const Scope = Schema.Literals(["global", "project"])
export type Scope = typeof Scope.Type

const Scoped = Schema.Struct({ scope: Scope })
const Empty = Schema.Struct({})
/** The person's input was refused. The message says why, in words to show them. */
const invalid = { invalid: Schema.toStandardSchemaV1(Empty) }
/** The file changed since the caller read it; `version` in the caller's input no longer matches. */
const conflict = { conflict: Schema.toStandardSchemaV1(Empty) }
const missing = { not_found: Schema.toStandardSchemaV1(Empty) }

// ── Personal instructions ──────────────────────────────────────────────────────────────────────────────────────────

export const Instructions = Schema.Struct({
  scope: Scope,
  /** The file the text is kept in. */
  path: Schema.String,
  text: Schema.String,
  /** Names the text as read. Send it back with a save, so a change made elsewhere is never overwritten unseen. */
  version: Schema.String,
  bytes: NonNegativeInt,
  /** An estimate, at four characters a token. Every chat pays it. */
  tokens: NonNegativeInt,
  /** The largest text agents read. A save above it is refused. */
  limit: NonNegativeInt,
  /** Another instruction file agents use only while this one is empty. Saving text here switches it off. */
  replaces: optional(Schema.String),
}).annotate({ identifier: "Workbench.Instructions" })
export interface Instructions extends Schema.Schema.Type<typeof Instructions> {}

// ── Skills ─────────────────────────────────────────────────────────────────────────────────────────────────────────

export const Skill = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  description: optional(Schema.String),
  /** The skill's file, for a skill on this machine. */
  path: optional(Schema.String),
  /** `personal` skills can be edited and removed here; the others come with the app, a project or a connected server. */
  source: Schema.Literals(["personal", "project", "builtin", "shared"]),
}).annotate({ identifier: "Workbench.Skill" })
export interface Skill extends Schema.Schema.Type<typeof Skill> {}

export const SkillText = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  description: Schema.String,
  /** The skill's body, without its header. */
  body: Schema.String,
  version: Schema.String,
}).annotate({ identifier: "Workbench.SkillText" })
export interface SkillText extends Schema.Schema.Type<typeof SkillText> {}

/** A personal skill that was removed. It can be put back until it is removed for good. */
export const RemovedSkill = Schema.Struct({
  /** Names the removal; `restoreSkill` takes it. */
  key: Schema.String,
  id: Schema.String,
  removed: NonNegativeInt,
}).annotate({ identifier: "Workbench.RemovedSkill" })

// ── Environment variables ──────────────────────────────────────────────────────────────────────────────────────────

export const Variable = Schema.Struct({
  name: Schema.String,
  secret: Schema.Boolean,
  /** Left out for a secret: a saved secret is never sent back. */
  value: optional(Schema.String),
  /** True when the value looks like a key or password but is not marked secret. */
  exposed: Schema.Boolean,
  /** For a global variable, true when the project sets the same name. */
  overridden: Schema.Boolean,
}).annotate({ identifier: "Workbench.Variable" })
export interface Variable extends Schema.Schema.Type<typeof Variable> {}

// ── Literature databases ───────────────────────────────────────────────────────────────────────────────────────────

export const Database = Schema.Literals(["openalex", "crossref", "semanticscholar", "europepmc", "clinicaltrials"])
export type Database = typeof Database.Type

export const Databases = Schema.Struct({
  global: Schema.Array(Database),
  /** The project's own choice. Left out while it follows the global one. */
  project: optional(Schema.Array(Database)),
  /** What a search in this project may use now. */
  active: Schema.Array(Database),
  /** The one database this server was started with, which overrides both choices. */
  pinned: optional(Database),
}).annotate({ identifier: "Workbench.Databases" })
export interface Databases extends Schema.Schema.Type<typeof Databases> {}

// ── Paper templates ────────────────────────────────────────────────────────────────────────────────────────────────

export const Template = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  /** The template's folder. Agents are told of it. */
  path: Schema.String,
  /** The file to compile, relative to the folder. */
  main: Schema.String,
  /** Every file that could be the main one: a `.tex` file with a document class. */
  mains: Schema.Array(Schema.String),
  files: NonNegativeInt,
  bytes: NonNegativeInt,
  added: NonNegativeInt,
}).annotate({ identifier: "Workbench.Template" })
export interface Template extends Schema.Schema.Type<typeof Template> {}

// ── Project defaults ───────────────────────────────────────────────────────────────────────────────────────────────

/** The model one type of agent runs on. */
export const AgentModel = Schema.Struct({
  /** `providerID/modelID`. */
  model: Schema.String,
  /** The model's effort level, by its id. Left out, the agent that hands out a task sets it. */
  effort: optional(Schema.String),
})
export interface AgentModel extends Schema.Schema.Type<typeof AgentModel> {}

const Choice = Schema.Struct({
  /** The model chats start with, as `providerID/modelID`. Agents without their own run on their chat's model. */
  model: optional(Schema.String),
  /** The model's effort level, by its id. Only with `model`. */
  effort: optional(Schema.String),
  agent: optional(Schema.String),
  /** By agent id. The agent that leads the chats takes `model` instead. */
  agents: optional(Schema.Record(Schema.String, AgentModel)),
})

export const Defaults = Schema.Struct({
  projectID: Schema.String,
  /** What the project sets. A field left out is inherited. */
  own: Choice,
  /** What each field would be without the project's setting. No model means the app picks one when a chat starts. */
  inherited: Choice,
  /** True when the project's model is not available now, so chats use the inherited one. */
  unavailable: Schema.Boolean,
  /** The agents that can have a model of their own here, in the order to show them. */
  agents: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      /** What the configuration gives the agent. Left out, it runs on its chat's model. */
      inherited: optional(AgentModel),
      /** True when the project's model for it is not available now, so it takes the inherited one. */
      unavailable: Schema.Boolean,
    }),
  ),
}).annotate({ identifier: "Workbench.Defaults" })
export interface Defaults extends Schema.Schema.Type<typeof Defaults> {}

export const Removal = Schema.Struct({
  projectID: Schema.String,
  /** The project's folder. Removing the project never touches it. */
  directory: Schema.String,
  chats: NonNegativeInt,
  /** Chats still working. They are stopped first. */
  running: NonNegativeInt,
  /** False for the shared project that chats outside any folder belong to. */
  removable: Schema.Boolean,
}).annotate({ identifier: "Workbench.Removal" })
export interface Removal extends Schema.Schema.Type<typeof Removal> {}

// ── Sub-agents ─────────────────────────────────────────────────────────────────────────────────────────────────────

/** How deep agents may start other agents. 0 turns sub-agents off. */
export const Nesting = Schema.Literals([0, 1, 2, 3])

export const NestingState = Schema.Struct({
  /** The depth in force, which a config file may set beyond the choices here. */
  depth: NonNegativeInt,
  default: NonNegativeInt,
  /** The project config file that sets the depth, which wins over the choice here. */
  overriddenBy: optional(Schema.String),
}).annotate({ identifier: "Workbench.NestingState" })

// ── This computer ──────────────────────────────────────────────────────────────────────────────────────────────────

export const Folder = Schema.Struct({
  id: Schema.Literals(["data", "config", "cache", "state"]),
  path: Schema.String,
  bytes: NonNegativeInt,
  /** False when the folder was too large to add up in time, so `bytes` is a lower bound. */
  complete: Schema.Boolean,
}).annotate({ identifier: "Workbench.Folder" })

export const Storage = Schema.Struct({
  folders: Schema.Array(Folder),
  /** Free and total space on the disk that holds the data folder. */
  free: NonNegativeInt,
  total: NonNegativeInt,
}).annotate({ identifier: "Workbench.Storage" })
export interface Storage extends Schema.Schema.Type<typeof Storage> {}

export const Graphics = Schema.Struct({
  name: Schema.String,
  /** Its own memory. Left out when it shares the computer's memory or the size is unknown. */
  bytes: optional(NonNegativeInt),
  /** True when it uses the computer's memory. */
  shared: Schema.Boolean,
})

export const Computer = Schema.Struct({
  system: Schema.String,
  processor: Schema.String,
  cores: NonNegativeInt,
  memory: NonNegativeInt,
  free: NonNegativeInt,
  graphics: Schema.Array(Graphics),
  /** Memory a local model can use at full speed: the largest graphics memory, or a share of shared memory. */
  usable: NonNegativeInt,
  /** For common local model sizes at four bits a weight, whether each fits in `usable`. Estimates. */
  fits: Schema.Array(
    Schema.Struct({
      /** Billions of weights. */
      size: Schema.Number,
      needs: NonNegativeInt,
      /** `graphics` runs fast, `memory` runs slowly on the processor, `none` does not fit. */
      where: Schema.Literals(["graphics", "memory", "none"]),
    }),
  ),
}).annotate({ identifier: "Workbench.Computer" })
export interface Computer extends Schema.Schema.Type<typeof Computer> {}

export const Definition = Rpc.define({
  id: "opencode.workbench",
  methods: {
    instructions: {
      input: Schema.toStandardSchemaV1(Scoped),
      output: Schema.toStandardSchemaV1(Instructions),
    },
    saveInstructions: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ scope: Scope, text: Schema.String, version: Schema.String })),
      output: Schema.toStandardSchemaV1(Instructions),
      errors: { ...invalid, ...conflict },
    },
    skills: {
      input: Schema.toStandardSchemaV1(Empty),
      output: Schema.toStandardSchemaV1(
        Schema.Struct({ skills: Schema.Array(Skill), removed: Schema.Array(RemovedSkill), directory: Schema.String }),
      ),
    },
    skill: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ id: Schema.String })),
      output: Schema.toStandardSchemaV1(SkillText),
      errors: missing,
    },
    /** Adds a personal skill, or with `version` changes the one that has this id. */
    saveSkill: {
      input: Schema.toStandardSchemaV1(
        Schema.Struct({
          id: Schema.String,
          name: Schema.String,
          description: Schema.String,
          body: Schema.String,
          version: optional(Schema.String),
        }),
      ),
      output: Schema.toStandardSchemaV1(SkillText),
      errors: { ...invalid, ...conflict, ...missing },
    },
    removeSkill: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ id: Schema.String })),
      output: Schema.toStandardSchemaV1(RemovedSkill),
      errors: missing,
    },
    restoreSkill: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ key: Schema.String })),
      output: Schema.toStandardSchemaV1(Schema.Struct({ id: Schema.String })),
      errors: { ...invalid, ...missing },
    },
    variables: {
      input: Schema.toStandardSchemaV1(Empty),
      output: Schema.toStandardSchemaV1(
        Schema.Struct({ global: Schema.Array(Variable), project: Schema.Array(Variable) }),
      ),
    },
    /** Sets one variable. Without `value`, an existing one keeps its value and only `secret` can be turned on. */
    saveVariable: {
      input: Schema.toStandardSchemaV1(
        Schema.Struct({ scope: Scope, name: Schema.String, value: optional(Schema.String), secret: Schema.Boolean }),
      ),
      output: Schema.toStandardSchemaV1(Variable),
      errors: invalid,
    },
    removeVariable: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ scope: Scope, name: Schema.String })),
      output: Schema.toStandardSchemaV1(Empty),
      errors: missing,
    },
    databases: { input: Schema.toStandardSchemaV1(Empty), output: Schema.toStandardSchemaV1(Databases) },
    /** Sets which databases searches may use. Without `enabled`, the scope goes back to what it inherits. */
    saveDatabases: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ scope: Scope, enabled: optional(Schema.Array(Database)) })),
      output: Schema.toStandardSchemaV1(Databases),
      errors: invalid,
    },
    templates: {
      input: Schema.toStandardSchemaV1(Empty),
      output: Schema.toStandardSchemaV1(Schema.Struct({ templates: Schema.Array(Template) })),
    },
    /** Copies a `.tex` or `.zip` file on this machine into the templates. */
    addTemplate: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ path: Schema.String, name: optional(Schema.String) })),
      output: Schema.toStandardSchemaV1(Template),
      errors: invalid,
    },
    updateTemplate: {
      input: Schema.toStandardSchemaV1(
        Schema.Struct({ id: Schema.String, name: optional(Schema.String), main: optional(Schema.String) }),
      ),
      output: Schema.toStandardSchemaV1(Template),
      errors: { ...invalid, ...missing },
    },
    removeTemplate: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ id: Schema.String })),
      output: Schema.toStandardSchemaV1(Empty),
      errors: missing,
    },
    defaults: { input: Schema.toStandardSchemaV1(Empty), output: Schema.toStandardSchemaV1(Defaults) },
    /** Replaces the project's defaults. A field left out is inherited. */
    saveDefaults: {
      input: Schema.toStandardSchemaV1(Choice),
      output: Schema.toStandardSchemaV1(Defaults),
      errors: invalid,
    },
    /** What removing the project would do. Changes nothing. */
    removal: { input: Schema.toStandardSchemaV1(Empty), output: Schema.toStandardSchemaV1(Removal) },
    /** Deletes the project's chats and its settings here, and takes it off the project list. Its folder stays. */
    removeProject: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ projectID: Schema.String })),
      output: Schema.toStandardSchemaV1(Schema.Struct({ chats: NonNegativeInt })),
      errors: invalid,
    },
    nesting: { input: Schema.toStandardSchemaV1(Empty), output: Schema.toStandardSchemaV1(NestingState) },
    saveNesting: {
      input: Schema.toStandardSchemaV1(Schema.Struct({ depth: Nesting })),
      output: Schema.toStandardSchemaV1(NestingState),
      errors: invalid,
    },
    storage: { input: Schema.toStandardSchemaV1(Empty), output: Schema.toStandardSchemaV1(Storage) },
    computer: { input: Schema.toStandardSchemaV1(Empty), output: Schema.toStandardSchemaV1(Computer) },
  },
  events: {},
})
