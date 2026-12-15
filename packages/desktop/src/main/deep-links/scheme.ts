// A brand registers its own URL scheme (packages/desktop/brand.ts), but the app's link language, which the renderer
// parses, stays `opencode:`. The main process takes the brand's links and hands them on in that language, so a branded
// app opens `example://open-project?...` exactly as OpenCode opens `opencode://open-project?...`.

/** The scheme the renderer's deep-link router reads. */
export const APP_SCHEME = "opencode"

/** The arguments that are links in `scheme`: Windows and Linux pass a link on the command line. */
export function linkArguments(argv: readonly string[], scheme: string) {
  return argv.filter((arg) => arg.toLowerCase().startsWith(`${scheme}://`))
}

/** `url` in the renderer's scheme, when it is a link in the brand's `scheme`; any other URL is returned as it is. */
export function toAppLink(url: string, scheme: string) {
  if (scheme === APP_SCHEME || !url.toLowerCase().startsWith(`${scheme}:`)) return url
  return `${APP_SCHEME}:${url.slice(scheme.length + 1)}`
}
