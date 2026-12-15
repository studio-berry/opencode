import { expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { Configuration } from "electron-builder"
import { loadBrand, OPENCODE, pinBrandPath, runtimeBrand } from "./brand"
import { getConfig } from "./electron-builder.config"

const fixture = path.join(import.meta.dirname, "script/fixtures/brand/brand.json")

function withEnv<T>(env: Record<string, string | undefined>, run: () => T): T {
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]))

  for (const [key, value] of Object.entries(env))
    if (value === undefined) delete process.env[key]
    else process.env[key] = value

  try {
    return run()
  } finally {
    for (const [key, value] of Object.entries(previous))
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
  }
}

const config = (channel: string, brand?: string): Configuration =>
  withEnv(
    {
      OPENCODE_CHANNEL: channel,
      OPENCODE_DESKTOP_BRAND: brand,
      OPENCODE_TARGET: undefined,
      OPENCODE_VERSION: undefined,
    },
    getConfig,
  )

test("without OPENCODE_DESKTOP_BRAND the app keeps OpenCode's identity", () => {
  expect(withEnv({ OPENCODE_DESKTOP_BRAND: undefined }, () => loadBrand())).toBe(OPENCODE)
  expect(OPENCODE.icons).toBe(path.join(import.meta.dirname, "icons"))
  expect(runtimeBrand(OPENCODE)).toEqual({ name: OPENCODE.name, appId: OPENCODE.appId, scheme: "opencode" })
  const prod = config("prod")
  expect(prod.productName).toBe("OpenCode")
  // OpenCode keeps package.json's own author, homepage and description.
  expect(prod.extraMetadata).toEqual({ desktopName: "ai.opencode.desktop.desktop" })
  expect(prod.artifactName).toBe("opencode-desktop-${os}-${arch}.${ext}")
  expect(prod.protocols).toEqual({ name: "OpenCode", schemes: ["opencode"] })
  expect(config("dev").protocols).toEqual({ name: "OpenCode", schemes: ["opencode"] })
  expect(config("beta").rpm?.packageName).toBe("opencode-beta")
})

test("a brand file sets the identity and resolves its icons next to it", () => {
  const brand = loadBrand(fixture)
  expect(brand.icons).toBe(path.join(path.dirname(fixture), "icons"))
  expect(brand.cli).toBe("local")

  for (const channel of ["dev", "beta", "prod"] as const) {
    const built = config(channel, fixture)
    expect(built.appId).toBe(brand.appId[channel])
    expect(built.productName).toBe(brand.name[channel])
    expect(built.extraMetadata).toEqual({
      desktopName: `${brand.appId[channel]}.desktop`,
      // The channel's package name, which names the deb package and the updater's cache folder.
      name: brand.packageName[channel],
      author: { name: "Example <Org>" },
      description: "An example & test brand",
      homepage: "https://example.org",
    })
    expect(built.linux?.desktop?.entry?.StartupWMClass).toBe(brand.appId[channel])
    expect(built.rpm?.packageName).toBe(brand.packageName[channel])
    expect(built.artifactName).toBe("example-desktop-${os}-${arch}.${ext}")
    expect(built.protocols).toMatchObject({ schemes: ["example"] })
    // No update feed: no publish config, so no app-update.yml and the updater stays off.
    expect(built.publish).toBeNull()

    // OpenCode's legacy Linux launcher is not shipped under another brand.
    for (const fpm of [built.deb?.fpm, built.rpm?.fpm])
      expect(fpm?.some((entry) => entry.includes("opencode-desktop.desktop"))).toBe(false)
  }
})

test("a brand may name its own update feed", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "brand-"))

  try {
    const file = path.join(dir, "brand.json")
    const brand = { ...(await Bun.file(fixture).json()), updates: { prod: "https://example.org/update/" } }
    await writeFile(file, JSON.stringify(brand))
    expect(config("prod", file).publish).toEqual({
      provider: "generic",
      url: "https://example.org/update/",
      channel: "latest",
    })
    expect(config("beta", file).publish).toBeNull()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test.each([
  ["scheme", { scheme: "opencode" }, /OpenCode's scheme, app ids or package names/],
  ["scheme", { scheme: "Not A Scheme://" }, /not a valid brand file/],
  ["app id", { appId: { dev: "x.dev", beta: "x.beta", prod: "ai.opencode.desktop" } }, /OpenCode's scheme, app ids/],
  // Another channel's id is still OpenCode's: a dev build would share OpenCode's prod settings.
  ["app id", { appId: { dev: "ai.opencode.desktop", beta: "x.beta", prod: "x" } }, /OpenCode's scheme, app ids/],
  ["package name", { packageName: { dev: "x-dev", beta: "x-beta", prod: "opencode" } }, /package names/],
  ["name", { name: { dev: "A", beta: "", prod: "C" } }, /not a valid brand file/],
  ["cli", { cli: "maybe" }, /not a valid brand file/],
])("rejects a brand with a bad %s", async (_, patch, error) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "brand-"))

  try {
    const file = path.join(dir, "brand.json")
    await writeFile(file, JSON.stringify({ ...(await Bun.file(fixture).json()), ...patch }))
    expect(() => loadBrand(file)).toThrow(error)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("a relative brand path is pinned to where the build was started, before any chdir", () => {
  const relative = path.relative(process.cwd(), fixture)
  withEnv({ OPENCODE_DESKTOP_BRAND: relative }, () => {
    pinBrandPath()
    expect(process.env.OPENCODE_DESKTOP_BRAND).toBe(fixture)
  })
  withEnv({ OPENCODE_DESKTOP_BRAND: undefined }, () => {
    pinBrandPath()
    expect(process.env.OPENCODE_DESKTOP_BRAND).toBeUndefined()
  })
})
