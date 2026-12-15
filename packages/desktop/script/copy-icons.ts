import { $ } from "bun"
import path from "node:path"
import { loadBrand } from "../brand"
import { resolveChannel } from "./utils"

const arg = process.argv[2]

const channel = arg === "dev" || arg === "beta" || arg === "prod" ? arg : resolveChannel()

// OpenCode's icons live in ./icons; a brand (OPENCODE_DESKTOP_BRAND) brings its own dev/beta/prod sets.
const src = path.join(loadBrand().icons, channel)

const dest = "resources/icons"

await $`rm -rf ${dest}`

await $`cp -R ${src} ${dest}`

console.log(`Copied ${channel} icons from ${src} to ${dest}`)
