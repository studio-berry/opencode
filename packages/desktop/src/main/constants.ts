import { app } from "electron"
import { localAppUserModelID, type Channel } from "./identity"

const raw = import.meta.env.OPENCODE_CHANNEL

export const CHANNEL: Channel = raw === "local" || raw === "dev" || raw === "beta" || raw === "prod" ? raw : "dev"

export const VERSION = app.isPackaged ? app.getVersion() : (process.env.OPENCODE_VERSION ?? app.getVersion())

// The brand (packages/desktop/brand.ts) is embedded at build time by electron.vite.config.ts.
const brand = import.meta.env.OPENCODE_DESKTOP_BRAND

const channel = CHANNEL === "local" ? "dev" : CHANNEL

// Local renderer/server mode keeps the dev application identity.
export const APP_NAME = app.isPackaged ? brand.name[channel] : brand.name.dev

export const APP_ID = app.isPackaged ? brand.appId[channel] : brand.appId.dev

// Unpackaged runs keep the dev profile (APP_ID) but a separate Windows AppUserModelID, for the reason identity.ts gives.
export const APP_USER_MODEL_ID = app.isPackaged ? APP_ID : localAppUserModelID(brand.appId.dev)

/** The product's own name, without a channel suffix: window titles. */
export const PRODUCT_NAME = brand.name.prod

/** The URL scheme the app registers, without "://". */
export const URL_SCHEME = brand.scheme
