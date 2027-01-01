import { Model } from "@opencode/schema/model"
import { inheritedSettings } from "./model/inherit.js"
import { Provider } from "./provider.js"
import { ProviderPackages, type PackageKind } from "./provider-packages.js"
import type { DeepMutable } from "./schema.js"
import { Context, Effect, Layer, Schema, Stream } from "effect"
import { and, desc, isNotNull, isNull } from "drizzle-orm"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { Bus } from "./bus.js"
import { State } from "./state.js"
import { Location } from "./location.js"
import { Database } from "./database/database.js"
import { SessionTable } from "./session/sql.js"
import { freeze } from "immer"
import { AISDKNative } from "./aisdk-native.js"

export const ID = Model.ID
export type ID = typeof ID.Type

export const VariantID = Model.VariantID
export type VariantID = typeof VariantID.Type

// Grouping of models, eg claude opus, claude sonnet
export const Family = Model.Family
export type Family = Model.Family

export const ReasoningField = Model.ReasoningField
export type ReasoningField = Model.ReasoningField

export const Compatibility = Model.Compatibility
export type Compatibility = Model.Compatibility

export const Capabilities = Model.Capabilities
export type Capabilities = Model.Capabilities

/** Merges partial config capabilities onto a base model's capabilities, defaulting unset fields. */
export const mergeCapabilities = (config: Partial<Capabilities>, base: Capabilities | undefined) => {
  const fallback = base ?? Capabilities.default()
  return {
    tools: config.tools ?? fallback.tools,
    freeform: (config.freeform ?? base?.freeform)?.slice(),
    input: [...(config.input ?? fallback.input)],
    output: [...(config.output ?? fallback.output)],
    temperature: config.temperature ?? base?.temperature,
  }
}

export const Cost = Model.Cost

export const Type = Model.Type
export type Type = Model.Type

export const RealtimeAuth = Model.RealtimeAuth
export type RealtimeAuth = Model.RealtimeAuth

export const Realtime = Model.Realtime
export type Realtime = Model.Realtime

export const Ref = Model.Ref
export type Ref = typeof Ref.Type

export const Promotion = Model.Promotion
export type Promotion = Model.Promotion
export const Info = Model.Info
export type Info = Model.Info

/** Effective provider and model settings used only while constructing a runtime model. */
export type RuntimeInfo = Omit<Info, "settings"> & { readonly settings?: Provider.Settings }

export type MutableInfo = DeepMutable<Info>

export { Event } from "@opencode/schema/model"

export interface Editor {
  /** Includes disabled candidates so later transforms can re-enable them. */
  readonly list: (providerID?: Provider.ID) => readonly MutableInfo[]
  readonly get: (providerID: Provider.ID, modelID: ID) => MutableInfo | undefined
  readonly update: (providerID: Provider.ID, modelID: ID, update: (model: MutableInfo) => void) => void
  readonly remove: (providerID: Provider.ID, modelID: ID) => void
  readonly default: {
    readonly get: () => { providerID: Provider.ID; modelID: ID } | undefined
    readonly set: (providerID: Provider.ID, modelID: ID) => void
  }
  /** Coherent, read-only provider inputs, including definitions from inactive providers. */
  readonly provider: {
    readonly list: () => readonly Provider.Definition[]
    readonly get: (providerID: Provider.ID) => Provider.Definition | undefined
  }
}

export interface Interface extends State.Transformable<Editor> {
  readonly get: (providerID: Provider.ID, modelID: ID) => Effect.Effect<Info | undefined>
  readonly all: () => Effect.Effect<readonly Info[]>
  /** Enabled models of the given types, chat when none are given. Only chat models are offered for sessions. */
  readonly available: (types?: readonly Model.Type[]) => Effect.Effect<readonly Info[]>
  readonly default: () => Effect.Effect<Info | undefined>
  readonly small: (providerID: Provider.ID) => Effect.Effect<Info | undefined>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Model") {}

export class ResolveRefError extends Schema.TaggedError<ResolveRefError>()("Model.ResolveRefError", {
  reason: Schema.String,
}) {
  override get message() {
    return this.reason
  }
}

/**
 * A model a caller named as "providerID/modelID" or "providerID/modelID#variant", checked to be an available chat model.
 * Fork-only: `from` is the model of the agent that names it. One on a local model can't name a cloud model, because only
 * a person's selection moves work off this machine.
 */
export const resolveRef = Effect.fn("Model.resolveRef")(function* (models: Interface, input: string, from?: Ref) {
  const ref = yield* Effect.try({
    try: () => Ref.parse(input),
    catch: () =>
      new ResolveRefError({
        reason: `Invalid model "${input}". Use "providerID/modelID" or "providerID/modelID#variant".`,
      }),
  })
  const model = (yield* models.available()).find((model) => model.providerID === ref.providerID && model.id === ref.id)
  if (model === undefined) {
    const other = (yield* models.available(["image", "video", "decision"])).find(
      (model) => model.providerID === ref.providerID && model.id === ref.id,
    )
    return yield* new ResolveRefError({
      reason: other
        ? `Model "${ref.providerID}/${ref.id}" is ${other.type === "image" ? "an image" : other.type === "video" ? "a video" : "a decision"} model; subagents need a chat model. Use the models tool to find one.`
        : `Model "${ref.providerID}/${ref.id}" is not available. Use the models tool to see what is available.`,
    })
  }
  if (ref.variant !== undefined && !model.variants.some((variant) => variant.id === ref.variant))
    return yield* new ResolveRefError({
      reason:
        model.variants.length === 0
          ? `Model "${ref.providerID}/${ref.id}" has no variants. Omit the variant.`
          : `Variant "${ref.variant}" is not available for "${ref.providerID}/${ref.id}". Available: ${model.variants.map((variant) => variant.id).join(", ")}.`,
    })
  if (from !== undefined && !isLocal(model) && (yield* runsLocally(models, from)))
    return yield* new ResolveRefError({ reason: staysLocal(ref) })
  return ref
})

type Data = {
  models: Map<Provider.ID, ReadonlyMap<ID, Info>>
  defaultModel?: { providerID: Provider.ID; modelID: ID }
}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const providers = yield* Provider.Service
    const bus = yield* Bus.Service
    const location = yield* Location.Service
    const { db } = yield* Database.Service
    const disableFree = ["1", "true"].includes(process.env.OPENCODE_DISABLE_FREE_MODELS?.toLowerCase() ?? "")
    let input: Provider.Snapshot | undefined
    const state: State.Interface<Data, Editor> = State.create<Data, Editor>({
      name: "model",
      initial: () => ({
        models: new Map((input?.available ?? []).map((record) => [record.provider.id, record.models])),
      }),
      editor: (data) => {
        // Definitions are shared across Locations; a provider's map and a model are copied before their first edit.
        const owned = new WeakSet<ReadonlyMap<ID, Info>>()
        const drafts = new WeakSet<Info>()
        const writable = (providerID: Provider.ID) => {
          const current = data.models.get(providerID)
          if (!current) return undefined
          if (owned.has(current)) return current as Map<ID, Info>
          const copy = new Map(current)
          owned.add(copy)
          data.models.set(providerID, copy)
          return copy
        }
        const draft = (providerID: Provider.ID, modelID: ID) => {
          const models = writable(providerID)
          if (!models) return undefined
          const current = models.get(modelID)
          if (!current) return undefined
          if (drafts.has(current)) return current as MutableInfo
          const copy = structuredClone(current) as MutableInfo
          drafts.add(copy)
          models.set(modelID, copy)
          return copy
        }
        return {
          list: (providerID) => {
            const ids = providerID === undefined ? Array.from(data.models.keys()) : [providerID]
            return ids.flatMap((id) =>
              Array.from(data.models.get(id)?.keys() ?? []).flatMap((modelID) => draft(id, modelID) ?? []),
            )
          },
          get: draft,
          update: (providerID, modelID, update) => {
            // Model edits cannot create/enable a provider or bypass its availability decision.
            const models = writable(providerID)
            if (!models) return
            const model = draft(providerID, modelID) ?? (Info.default(providerID, modelID) as MutableInfo)
            update(model)
            model.id = modelID
            model.providerID = providerID
            const provider = input?.records.get(providerID)?.provider
            AISDKNative.rewrite(model, {
              builtins: Provider.builtinPackages,
              specifier: model.package ?? provider?.package,
              providerID,
              canonical: model.canonical ?? provider?.canonical,
              modelID: model.modelID ?? modelID,
            })
            drafts.add(model)
            models.set(modelID, model)
          },
          remove: (providerID, modelID) => {
            writable(providerID)?.delete(modelID)
          },
          default: {
            get: () => data.defaultModel,
            set: (providerID, modelID) => {
              data.defaultModel = { providerID, modelID }
            },
          },
          provider: {
            list: () => Array.from(input?.records.values() ?? []),
            get: (providerID) => input?.records.get(providerID),
          },
        }
      },
      // read() also refreshes dependencies changed inside a State.batch before notification.
      notify: () => notify,
    })
    yield* Effect.addFinalizer(() => State.shutdown(state.reload()))
    let cached:
      | {
          data: Data
          all: readonly Info[]
          available: readonly Info[]
          other: ReadonlyMap<Model.Type, readonly Info[]>
          byProvider: ReadonlyMap<Provider.ID, ReadonlyMap<ID, Info>>
        }
      | undefined
    // An unedited model keeps its shared definition object across rebuilds, so its merged output is reusable.
    const merged = new WeakMap<
      Info,
      { provider: Provider.Info | undefined; package: string | undefined; baseURL: string | undefined; model: Info }
    >()
    const read = Effect.fn("Model.snapshot")(function* () {
      while (true) {
        const current = yield* providers.snapshot()
        if (input !== current) {
          input = current
          state.invalidate()
        }
        const data = state.get()
        if (cached?.data === data) return cached
        // A failed model transform can remove its plugin's provider/integration registrations.
        // Re-materialize from the surviving inputs, not from the failed candidate's seed.
        if (current !== (yield* providers.snapshot())) continue
        const byProvider = new Map(
          Array.from(data.models, ([providerID, models]) => {
            const provider = current.records.get(providerID)?.provider
            let byType: Map<Model.Type, { readonly package?: string; readonly baseURL?: string }> | undefined
            const typeDefault = (type: Model.Type) => {
              byType ??= new Map()
              const hit = byType.get(type)
              if (hit) return hit
              const resolved = resolveTypeDefault(providerID, provider, models.values(), type)
              byType.set(type, resolved)
              return resolved
            }
            return [
              providerID,
              new Map(
                Array.from(models, ([id, model]) => {
                  const defaults = model.package === undefined ? typeDefault(model.type ?? "chat") : undefined
                  const effectivePackage = model.package ?? defaults?.package
                  const reusable = merged.get(model)
                  if (
                    reusable &&
                    reusable.provider === provider &&
                    reusable.package === effectivePackage &&
                    reusable.baseURL === defaults?.baseURL
                  )
                    return [id, reusable.model]
                  const modelSettings =
                    defaults?.baseURL !== undefined && model.settings?.baseURL === undefined
                      ? { ...model.settings, baseURL: defaults.baseURL }
                      : model.settings
                  const value = {
                    ...model,
                    ...(provider?.canonical === undefined ? {} : { canonical: provider.canonical }),
                    package: effectivePackage,
                    compatibility:
                      provider?.compatibility === undefined
                        ? model.compatibility
                        : { ...provider.compatibility, ...model.compatibility },
                    settings: Provider.mergeOverlay(
                      Provider.modelSettings(inheritedSettings(provider, effectivePackage)),
                      Provider.modelSettings(modelSettings),
                    ),
                    headers: Provider.mergeHeaders(provider?.headers, model.headers),
                    body: Provider.mergeOverlay(provider?.body, model.body),
                  } satisfies Info
                  merged.set(model, { provider, package: effectivePackage, baseURL: defaults?.baseURL, model: value })
                  return [id, value]
                }),
              ),
            ]
          }),
        )
        if (disableFree)
          for (const providerID of [Provider.ID.opencode, Provider.ID.make("opencode-go")])
            byProvider.get(providerID)?.forEach((model, id, models) => {
              if (isFree(model)) models.delete(id)
            })
        // A model's speeds ("gpt-5.5-fast") are offered only while the model is: whatever disabled or removed the
        // model, such as a workspace's settings, did not name its speeds.
        byProvider.forEach((models) =>
          models.forEach((model, id) => {
            const base = model.experimental?.speed?.base
            if (base && model.enabled && !models.get(base)?.enabled) models.set(id, { ...model, enabled: false })
          }),
        )
        // Non-chat models (image, decision…) only show up when listed by type, so nothing that
        // picks or resolves a session model can reach them.
        const other = new Map<Model.Type, Info[]>()
        byProvider.forEach((models) =>
          models.forEach((model, id) => {
            if ((model.type ?? "chat") === "chat") return
            models.delete(id)
            if (model.enabled) other.set(model.type!, [...(other.get(model.type!) ?? []), model])
          }),
        )
        const all = Array.from(byProvider.values())
          .flatMap((models) => Array.from(models.values()))
          .sort((left, right) => right.time.released - left.time.released)
        other.forEach((models) => models.sort((left, right) => right.time.released - left.time.released))
        cached = freeze(
          { data, all, available: preferGo(preferFree(all.filter((model) => model.enabled))), other, byProvider },
          true,
        )
        return cached
      }
    })
    const prepare = providers.snapshot().pipe(
      Effect.tap((current) =>
        Effect.sync(() => {
          if (input === current) return
          input = current
          state.invalidate()
        }),
      ),
    )
    const reload = () => prepare.pipe(Effect.andThen(state.reload()))
    let published: typeof cached
    const notify: Effect.Effect<void> = Effect.gen(function* () {
      const value = yield* read()
      if (value === published) return
      published = value
      yield* bus.publish(
        Model.Event.Updated,
        {},
        {
          location: { directory: location.directory, workspaceID: location.workspaceID },
        },
      )
    })
    yield* bus.subscribe(Provider.Event.Updated).pipe(
      Stream.runForEach(() => notify),
      Effect.forkScoped({ startImmediately: true }),
    )
    return Service.of({
      transform: (update) => prepare.pipe(Effect.andThen(state.transform(update))),
      reload,
      get: Effect.fn("Model.get")((providerID, modelID) =>
        read().pipe(Effect.map((value) => value.byProvider.get(providerID)?.get(modelID))),
      ),
      all: Effect.fn("Model.all")(() => read().pipe(Effect.map((value) => value.all))),
      available: Effect.fn("Model.available")((types?: readonly Model.Type[]) =>
        read().pipe(
          Effect.map((value) =>
            types === undefined || types.length === 0
              ? value.available
              : [...new Set(types)].flatMap((type) =>
                  type === "chat" ? value.available : (value.other.get(type) ?? []),
                ),
          ),
        ),
      ),
      default: Effect.fn("Model.default")(function* () {
        const value = yield* read()
        const enabled = (selected: { providerID: string; modelID: string } | undefined) => {
          const model =
            selected && value.byProvider.get(Provider.ID.make(selected.providerID))?.get(ID.make(selected.modelID))
          return model?.enabled ? model : undefined
        }
        // Fork-only. Selecting a cloud model is the consent to use it, so nothing below picks one nobody selected: the
        // default is the configured model, else the one used last, else a local one. A selected local model that is
        // gone, such as when its app is closed, gives way to another local model and never to a cloud one.
        const local = () => value.available.find((model) => supportsText(model) && isLocal(model))
        const configured = enabled(value.data.defaultModel)
        if (configured) return configured
        if (
          value.data.defaultModel &&
          isLocal({ providerID: value.data.defaultModel.providerID, id: value.data.defaultModel.modelID })
        )
          return local()
        // Without a configured default, follow the last unarchived top-level Session, across all projects.
        const recent = yield* db
          .select({ model: SessionTable.model })
          .from(SessionTable)
          .where(and(isNull(SessionTable.parent_id), isNull(SessionTable.time_archived), isNotNull(SessionTable.model)))
          .orderBy(desc(SessionTable.time_updated))
          .limit(1)
          .get()
          .pipe(Effect.orDie)
        return (
          enabled(recent?.model ? { providerID: recent.model.providerID, modelID: recent.model.id } : undefined) ??
          local()
        )
      }),
      small: Effect.fn("Model.small")(function* (providerID) {
        const value = yield* read()
        const models = value.available.filter(
          (model) =>
            model.providerID === providerID &&
            model.status === "active" &&
            model.capabilities.input.some((item) => item.startsWith("text")) &&
            model.capabilities.output.some((item) => item.startsWith("text")),
        )
        return ["gpt-luna", "gemini-flash-lite", "gemini-flash", "claude-haiku"].flatMap(
          (family) => models.find((model) => model.family === family) ?? [],
        )[0]
      }),
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Provider.node, Bus.node, Location.node, Database.node],
})

// Signed out, only free OpenCode models are enabled. Keep these free models ahead of each new free launch instead of
// letting release order pick what a client lists first.
const PREFERRED_FREE = ["big-pickle", "deepseek-v4.1-flash-free", "muse-spark-1.3-contributor-free"]

function preferFree(models: Info[]) {
  const freeOnly = models.every((model) => model.providerID === Provider.ID.opencode && isFree(model))
  if (!freeOnly) return models
  const picks = PREFERRED_FREE.flatMap((id) => models.find((model) => model.id === id) ?? [])
  return [...picks, ...models.filter((model) => !picks.includes(model))]
}

// Fork-only. With OpenCode Go connected, these lead the list, so the first one Go still offers is what the key setup
// selects ahead of time. Nothing runs on it until the user selects it. The ids are Go's: `hy4-flash` is Hy4.1 flash.
const PREFERRED_GO = ["muse-ember-1.1", "deepseek-v4.1-flash", "hy4-flash", "mimo-v2.6-flash"]

function preferGo(models: Info[]) {
  const go = models.filter((model) => model.providerID === "opencode-go" && model.status !== "deprecated")
  const picks = PREFERRED_GO.flatMap((id) => go.find((model) => model.id === id) ?? [])
  if (picks.length === 0) return models
  return [...picks, ...models.filter((model) => !picks.includes(model))]
}

// Fork-only. The apps whose models run on the user's own machine.
const LOCAL_APPS = new Set(["lmstudio", "ollama"])

/**
 * Fork-only. Whether the model runs on the user's own machine or network. A provider's address decides when it is known,
 * so a self-hosted server counts and a local app pointed at a hosted one does not. Ollama also lists models it runs in
 * its own cloud, which end in "-cloud" or ":cloud".
 */
export function isLocal(model: Pick<Ref, "providerID" | "id"> & { readonly settings?: Info["settings"] }) {
  if (model.providerID === "ollama" && /[:-]cloud$/.test(model.id)) return false
  const baseURL = model.settings?.baseURL
  if (typeof baseURL === "string" && URL.canParse(baseURL)) return isLocalHost(new URL(baseURL).hostname)
  return LOCAL_APPS.has(model.providerID)
}

function isLocalHost(hostname: string) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "")
  if (host === "::1" || /^f[cd][0-9a-f]{2}:/.test(host) || host.startsWith("fe80:")) return true
  // A name without a dot, or under these suffixes, resolves only on this machine or its network.
  if (!host.includes(":") && !host.includes(".")) return true
  if (/\.(localhost|local|internal|lan)$/.test(host)) return true
  return /^(127|10)\.\d+\.\d+\.\d+$|^0\.0\.0\.0$|^192\.168\.\d+\.\d+$|^172\.(1[6-9]|2\d|3[01])\.\d+\.\d+$/.test(host)
}

/** Fork-only. `isLocal` for a reference, read from the catalog while the model is listed. */
export const runsLocally = (models: Pick<Interface, "get">, ref: Ref) =>
  models.get(ref.providerID, ref.id).pipe(Effect.map((info) => isLocal(info ?? ref)))

/** Fork-only. Why an agent on a local model can't send work to `ref`. */
export function staysLocal(ref: Pick<Ref, "providerID" | "id">) {
  return `This session runs on a local model, so it can't send work to the cloud model "${ref.providerID}/${ref.id}". Omit the model to stay local. To use that model, the user can select it for the session or set it in config.`
}

/** True only when the model has explicit per-token pricing and every tier has zero input cost. */
export function isFree(model: Pick<Info, "cost">) {
  return model.cost.length > 0 && !model.cost.some((cost) => cost.input > 0)
}

export function supportsText(model: Pick<Info, "capabilities">) {
  return (
    (model.capabilities.input.length === 0 || model.capabilities.input.some((item) => item.startsWith("text"))) &&
    (model.capabilities.output.length === 0 || model.capabilities.output.some((item) => item.startsWith("text")))
  )
}

export function supportsAudio(model: Pick<Info, "capabilities">) {
  return model.capabilities.input.some((item) => item.startsWith("audio"))
}

export function supportsImage(model: Pick<Info, "capabilities">) {
  return model.capabilities.input.some((item) => item.startsWith("image"))
}

export function compatibility(input: unknown): Compatibility | undefined {
  if (typeof input === "string") return { reasoningField: input }
  if (typeof input !== "object" || input === null || Array.isArray(input) || !("field" in input)) return undefined
  return typeof input.field === "string" ? { reasoningField: input.field } : undefined
}

export function parse(input: string): { providerID: Provider.ID; modelID: ID } {
  const index = input.indexOf("/")
  return {
    providerID: Provider.ID.make(index === -1 ? input : input.slice(0, index)),
    modelID: ID.make(index === -1 ? "" : input.slice(index + 1)),
  }
}

export * as Model from "./model.js"

const OPENAI_COMPATIBLE = "@opencode/ai/providers/openai-compatible"

const OPENAI_COMPATIBLE_BY_TYPE: Partial<Record<Model.Type, string>> = {
  chat: OPENAI_COMPATIBLE,
  decision: "@opencode/ai/providers/openai-compatible/decisions",
  embedding: "@opencode/ai/providers/openai-compatible/embeddings",
  image: "@opencode/ai/providers/openai-compatible/images",
  speech: "@opencode/ai/providers/openai-compatible/speech",
  transcription: "@opencode/ai/providers/openai-compatible/transcriptions",
}

const EXPECTED_KIND: Partial<Record<Model.Type, PackageKind>> = {
  chat: "language",
  decision: "decision",
  embedding: "embedding",
  image: "image",
  speech: "speech",
  transcription: "transcription",
  video: "video",
}

export function resolveTypeDefault(
  providerID: Provider.ID,
  provider: Provider.Info | undefined,
  models: Iterable<Info>,
  type: Model.Type,
): { readonly package?: string; readonly baseURL?: string } {
  if (type === "realtime") return {}
  if (type === "chat") return { package: provider?.package || OPENAI_COMPATIBLE }
  const providerPkg = provider?.package
  if (providerPkg) {
    const spec = ProviderPackages.get(Provider.packageName(providerPkg))
    if ((!spec && !Provider.isAISDK(providerPkg)) || spec?.kind === EXPECTED_KIND[type]) return { package: providerPkg }
  }
  const siblings = Array.from(models).filter(
    (item): item is Info & { readonly package: Provider.Package } =>
      item.enabled && item.type === type && item.package !== undefined && item.package !== "",
  )
  if (siblings.length > 0) {
    const owner = provider?.canonical ?? providerID
    const pkg = ProviderPackages.mostCommon(
      siblings.map((item) => item.package),
      (a, b) => ProviderPackages.comparePackage(owner, a, b),
    )
    const matching = siblings.filter((item) => item.package === pkg)
    const urls = matching.map((item) => item.settings?.baseURL)
    const baseURL =
      urls.length > 0 && urls.every((url): url is string => typeof url === "string")
        ? ProviderPackages.mostCommon(urls)
        : undefined
    return { package: pkg, baseURL }
  }
  if (providerPkg) {
    if (providerPkg === OPENAI_COMPATIBLE && type !== "transcription" && OPENAI_COMPATIBLE_BY_TYPE[type])
      return { package: OPENAI_COMPATIBLE_BY_TYPE[type] }
    return { package: providerPkg }
  }
  return { package: OPENAI_COMPATIBLE_BY_TYPE[type] }
}
