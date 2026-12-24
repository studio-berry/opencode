export * as Repeats from "./repeats.js"

import type { SessionRequestMessage } from "@opencode/plugin/effect/session"

/**
 * What each session's model can still see, so a search does not print a paragraph twice in one conversation.
 *
 * It is taken from the messages of the model call being made, not from a memory of what was once sent: after a
 * summary or a pruned result, a paragraph that is no longer there is printed in full again. Results printed since,
 * by other calls of the same step, are added as they are printed: a local model often sends several searches at once,
 * and most repeats were between those. The next model call replaces both with what it really holds.
 */

/**
 * Core cuts a tool result at 50 KiB or 2,000 lines, and what is cut never reaches the model. A result near that is not
 * counted as printed; if a config sets lower limits, the next model call puts it right.
 */
const MAX_BYTES = 45_000
const MAX_LINES = 1_900

export function make(sessions = 64) {
  const seen = new Map<string, readonly string[]>()
  return {
    note(sessionID: string, messages: readonly SessionRequestMessage[]) {
      seen.delete(sessionID)
      const texts = messages.flatMap(results)
      if (texts.length === 0) return
      seen.set(sessionID, texts)
      if (seen.size > sessions) seen.delete(seen.keys().next().value!)
    },
    /** A result on its way to the model, printed after the messages above were sent. */
    add(sessionID: string, text: string) {
      if (Buffer.byteLength(text) > MAX_BYTES || text.split("\n").length > MAX_LINES) return
      seen.set(sessionID, [...(seen.get(sessionID) ?? []), text])
      if (seen.size > sessions) seen.delete(seen.keys().next().value!)
    },
    /** True only when the whole passage, as it would be printed now, is in a tool result the model has or is about to get. */
    holds: (sessionID: string, printed: string) => seen.get(sessionID)?.some((text) => text.includes(printed)) ?? false,
  }
}

const MARK = "<passage "

function results(message: SessionRequestMessage): string[] {
  return message.content.flatMap((part) => {
    if (part.type !== "tool-result") return []
    const texts =
      part.result.type === "text"
        ? [String(part.result.value)]
        : part.result.type === "content"
          ? part.result.value.flatMap((item) => (item.type === "text" ? [item.text] : []))
          : []
    return texts.filter((text) => text.includes(MARK))
  })
}
