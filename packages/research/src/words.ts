export * as Words from "./words.js"

import { Tree, Workspace } from "@opencode/research-library"

/**
 * Finds the sentences that hold words a model copied from a source, so it never has to count sentences to quote one. The
 * program still cuts the quote from the stored bytes: the words only say where. They must fit one place within the
 * address, or the caller is told the places they fit.
 */

/** Two addresses' worth of places is enough to choose from; a common word can fit hundreds. */
const PLACES = 5

export interface Place {
  /** The paragraph the words are in, as `Tree.onward` reads it. */
  readonly paragraph: readonly Tree.Node[]
  readonly from: number
  readonly length: number
}

export function locate(
  located: Workspace.Located,
  position: ReturnType<typeof Workspace.parseAddress>,
  words: string,
): Place {
  const all = Tree.nodesOf(located.tree, "sentence")
  const within = places(
    located.tree,
    all.filter(
      (node) =>
        (position.section === undefined || node.section === position.section) &&
        (position.paragraph === undefined || node.paragraph === position.paragraph),
    ),
    words,
  )
  // The addressed sentence decides between several places only when the words are in it.
  const named = within.filter(
    (place) => position.sentence !== undefined && place.paragraph[place.from]!.sentence === position.sentence,
  )
  if (named.length === 1) return named[0]!
  if (within.length === 1) return within[0]!
  const address = (place: Place) => Workspace.addressOf(located.entry, place.paragraph[place.from]!)
  const list = (found: readonly Place[]) =>
    `${found.slice(0, PLACES).map(address).join(", ")}${found.length > PLACES ? ` and ${found.length - PLACES} more` : ""}`
  if (within.length > 1)
    throw new Error(
      `those words fit ${within.length} places: ${list(within)}. Give one of these addresses, or more words`,
    )
  const elsewhere = position.section === undefined ? [] : places(located.tree, all, words)
  throw new Error(
    elsewhere.length > 0
      ? `those words are not there; the same work has them at ${list(elsewhere)}. Quote that address if it is the passage you mean`
      : `those words are not in that passage. Copy a few words in a row exactly as the source prints them, or give the sentence's address`,
  )
}

function places(tree: Tree.Structure, sentences: readonly Tree.Node[], words: string): Place[] {
  const starts = sentences.filter(
    (node, index) =>
      index === 0 ||
      sentences[index - 1]!.section !== node.section ||
      sentences[index - 1]!.paragraph !== node.paragraph,
  )
  const paragraphs = starts.map((node) => Tree.onward(tree, node.section, node.paragraph))
  const search = (fold: (text: string) => string, whole: boolean) => {
    const wanted = fold(words)
    if (wanted === "") return []
    const found = paragraphs.flatMap((paragraph) => matches(paragraph, fold, wanted, whole))
    // A sentence cut by a heading belongs to two readings of the text: each place counts once.
    return [
      ...new Map(
        found.map((place) => [
          `${place.paragraph[place.from]!.start}-${place.paragraph[place.from + place.length - 1]!.end}`,
          place,
        ]),
      ).values(),
    ]
  }
  const exact = search(plain, true)
  if (exact.length > 0 || squeeze(words).length < LONG) return exact
  return search(squeeze, false)
}

/** Every run of sentences that holds the wanted text, shortest reading first: one sentence when one holds it. */
function matches(
  paragraph: readonly Tree.Node[],
  fold: (text: string) => string,
  wanted: string,
  whole: boolean,
): Place[] {
  const separator = whole ? " " : ""
  const folded = paragraph.map((node) => fold(node.text))
  const ends = folded.reduce<number[]>(
    (sums, text) => [...sums, (sums.at(-1) ?? -separator.length) + separator.length + text.length],
    [],
  )
  const text = folded.join(separator)
  const found: Place[] = []
  for (let at = text.indexOf(wanted); at !== -1; at = text.indexOf(wanted, at + 1)) {
    const end = at + wanted.length
    // "2.5" is not in "32.5", nor "union" in "unionized".
    if (whole && (joined(text[at - 1], wanted[0]) || joined(wanted.at(-1), text[end], text[end + 1]))) continue
    const from = ends.findIndex((item) => item > at)
    const last = ends.findIndex((item) => item >= end)
    if (found.at(-1)?.from !== from) found.push({ paragraph, from, length: last - from + 1 })
  }
  return found
}

/** Whether two characters side by side are one word or one number, so a match may not end between them. */
function joined(left: string | undefined, right: string | undefined, next?: string) {
  if (left === undefined || right === undefined) return false
  if (/[\p{L}\p{N}]/u.test(left) && /[\p{L}\p{N}]/u.test(right)) return true
  if (/[.,]/.test(left) && /\p{N}/u.test(right)) return true
  return /\p{N}/u.test(left) && /[.,]/.test(right) && next !== undefined && /\p{N}/u.test(next)
}

/** Case, line breaks, and the typographic forms of quotes and dashes make no difference. */
const plain = (text: string) =>
  text
    .normalize("NFKC")
    .replace(/[‘’‛′]/g, "'")
    .replace(/[“”‟″]/g, '"')
    .replace(/[‐‑‒–—―−]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()

/** Letters and digits this long, with nothing between them, are no accident. */
const LONG = 24

/** For a PDF's text with spaces inside words: letters and digits alone. */
const squeeze = (text: string) => plain(text).replace(/[^\p{L}\p{N}]/gu, "")
