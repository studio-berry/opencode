import { describe, expect, test } from "bun:test"
import type { BunPlugin } from "bun"
import { Effect } from "effect"
import { join } from "path"
import type { Context as PluginContext } from "@opencode/plugin/effect/plugin"
import pkg from "../../package.json"
import * as Research from "../../src/plugin/research.workerd"

// On workerd `#research` resolves to research.workerd.ts. Core's research plugins (internal.ts) check only the
// `research` flag before importing it, so with every flag on they load this module. It used to throw at import, and
// the research plugins reported "failed" on workerd; now each export is a no-op.

// Bare imports stay external, so the bundle shows which package each runtime's `#research` reached.
const externalizeBare: BunPlugin = {
  name: "externalize-bare",
  setup(build) {
    build.onResolve({ filter: /^[^.#/]/ }, (args) => ({ path: args.path, external: true }))
  },
}

const bundleInternal = async (conditions: Array<string>) => {
  const result = await Bun.build({
    entrypoints: [join(import.meta.dir, "../../src/plugin/internal.ts")],
    target: "browser",
    conditions,
    plugins: [externalizeBare],
    throw: false,
  })
  expect(result.logs).toEqual([])
  expect(result.success).toBe(true)
  return result.outputs[0].text()
}

// The stub plugins never read their context.
const ctx = {} as PluginContext

describe("research.workerd", () => {
  test("#research resolves to the stub on workerd only", () => {
    expect(pkg.imports["#research"]).toEqual({
      workerd: "./src/plugin/research.workerd.ts",
      default: "./src/plugin/research.ts",
    })
  })

  test("internal.ts bundled for workerd loads the stub, not the harness", async () => {
    const workerd = await bundleInternal(["workerd"])
    expect(workerd).not.toContain('"@opencode/research"')
    expect(workerd).toContain("opencode.research.unattended")
    const bun = await bundleInternal(["bun"])
    expect(bun).toContain('"@opencode/research"')
  })

  test("the research plugin loads and does nothing", async () => {
    expect(Research.default.id).toBe("opencode.research")
    await Effect.runPromise(Effect.scoped(Research.default.effect(ctx)))
  })

  test("capture and the unattended guard load and do nothing", async () => {
    expect(Research.Capture.id).toBe("opencode.research.capture")
    expect(Research.Unattended.plugin.id).toBe("opencode.research.unattended")
    await Effect.runPromise(Effect.scoped(Research.Capture.effect(ctx)))
    await Effect.runPromise(Effect.scoped(Research.Unattended.plugin.effect(ctx)))
  })

  test("sealing the team leaves the agents untouched", () => {
    const touched: string[] = []
    const editor = new Proxy({}, { get: (_, key) => (touched.push(String(key)), () => {}) })
    Research.Team.seal(editor as unknown as Parameters<typeof Research.Team.seal>[0])
    expect(touched).toEqual([])
  })
})
