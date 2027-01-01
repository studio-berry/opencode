import path from "node:path"
import type { Card } from "../../src/card.js"
import type { Rating } from "../../src/rating.js"

/**
 * The frozen cases of an authority rubric version: the cards library.add made (one JSON object per line, as inputs are
 * not read line by line in review), and the ratings that version gave them when it was frozen (indented, so a change
 * reads as a diff).
 */
export function casesOf(version: number) {
  return {
    cards: path.join(import.meta.dir, `authority-rubric-v${version}.cards.jsonl`),
    ratings: path.join(import.meta.dir, `authority-rubric-v${version}.ratings.json`),
  }
}

export interface Case {
  readonly name: string
  readonly venues?: Rating.VenueList
  readonly card: Card.Card
  readonly rated: Rating.Rated
  /** The rating in one line, as readers, the critic and the writer see it. */
  readonly line: string
}

/** One line of the cards file. */
export type Input = Omit<Case, "rated" | "line">

export interface Ratings {
  readonly rubric: { readonly id: string; readonly version: number; readonly digest: string }
  readonly ratings: Readonly<Record<string, Rating.Rated>>
  readonly lines: Readonly<Record<string, string>>
}

export function readCases(cards: string, ratings: Ratings): Case[] {
  return cards
    .split("\n")
    .filter((line) => line.length > 0)
    .map((text) => {
      const input = JSON.parse(text) as Input
      const rated = ratings.ratings[input.name]
      const line = ratings.lines[input.name]
      if (rated === undefined || line === undefined) throw new Error(`no frozen rating for the case "${input.name}"`)
      return { ...input, rated, line }
    })
}

/** A rating as JSON holds it, so a fresh rating compares equal to a committed one field for field. */
export function project(rated: Rating.Rated): Rating.Rated {
  return JSON.parse(JSON.stringify(rated)) as Rating.Rated
}

/**
 * A rating without the record's ids (the source's id and the stored answers it read), which a fresh store assigns
 * anew: what the rubric judged, for comparing ratings made in different stores.
 */
export function judgment(rated: Rating.Rated) {
  const { source: _, basis: __, ...rest } = project(rated)
  return rest
}
