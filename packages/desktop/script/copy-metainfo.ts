import { loadBrand } from "../brand"
import { resolveChannel } from "./utils"

const arg = process.argv[2]

const channel = arg === "dev" || arg === "beta" || arg === "prod" ? arg : resolveChannel()

const brand = loadBrand()

const info = brand.metainfo

const appId = brand.appId[channel]

const productName = brand.name[channel]

const summary = `${info.summary}${channel !== "prod" ? ` (${channel})` : ""}`

const escape = (value: string) =>
  value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")

const url = (type: string, value?: string) => (value ? `\n  <url type="${type}">${escape(value)}</url>` : "")

const screenshots = info.screenshot
  ? `

  <screenshots>
    <screenshot type="default">
      <image>${escape(info.screenshot)}</image>
    </screenshot>
  </screenshots>`
  : ""

const xml = `<?xml version="1.0" encoding="UTF-8"?>
<component type="desktop-application">
  <id>${appId}</id>

  <metadata_license>CC0-1.0</metadata_license>
  <project_license>${escape(info.license)}</project_license>

  <name>${escape(productName)}</name>
  <summary>${escape(summary)}</summary>

  <developer id="${escape(info.developer.id)}">
    <name>${escape(info.developer.name)}</name>
  </developer>

  <description>
    <p>
      ${escape(info.description)}
    </p>
  </description>

  <launchable type="desktop-id">${appId}.desktop</launchable>

  <content_rating type="oars-1.1" />
${url("bugtracker", info.bugtracker)}${url("homepage", info.homepage)}${url("vcs-browser", info.vcs)}${screenshots}
</component>
`

await Bun.write(`resources/${appId}.metainfo.xml`, xml)

console.log(`Generated metainfo for ${channel} at resources/${appId}.metainfo.xml`)
