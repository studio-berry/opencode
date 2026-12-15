interface ImportMetaEnv {
  readonly OPENCODE_CHANNEL: string
  readonly OPENCODE_VERSION?: string
  readonly OPENCODE_DESKTOP_BRAND: import("../../brand").RuntimeBrand
}

interface ImportMeta {
  readonly env: ImportMetaEnv
}
