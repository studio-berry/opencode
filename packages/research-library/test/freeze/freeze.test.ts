import { describe, expect, setDefaultTimeout, test } from "bun:test"
import { Canonical } from "@opencode/research-record"
import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { Pdf } from "../../src/pdf.js"
import { Rating } from "../../src/rating.js"
import { Skill } from "../../src/skill.js"
import { PAPER, TYPE3 } from "../fixture/pdf.js"
import { build } from "./make-rubric-cards.js"
import { judgment, project, readCases, type Ratings } from "./rubric.js"

setDefaultTimeout(60_000)

/**
 * The frozen instruments (FREEZE.md): the authority rubric and the PDF extractor. Results measured with them, such as
 * C8's and C3's, stay comparable only while what they compute stays the same, so a change to it fails here until it is
 * made a new version, or shown to change nothing and re-pinned in frozen.json.
 */

interface RubricVersion {
  readonly digest: Canonical.Digest
  readonly pin: Canonical.Digest
  readonly sources: Record<string, string>
  readonly cases: readonly [cards: string, ratings: string]
}

interface ExtractorVersion {
  readonly pdfjs: string
  readonly sources: Record<string, string>
  readonly fixtures: Record<string, Canonical.Digest>
}

const root = path.join(import.meta.dir, "../..")
const frozen = JSON.parse(fs.readFileSync(path.join(root, "frozen.json"), "utf8")) as {
  "authority-rubric": { current: number; versions: Record<string, RubricVersion> }
  "research-pdf": { current: string; versions: Record<string, ExtractorVersion> }
}

/**
 * Every rubric version this build can rate under, by number. A frozen version stays here after the next one ships, and
 * keeps rating its frozen cards as it did, so that rating receipts made under it still replay (FREEZE.md).
 */
const RUBRICS: Record<string, Rating.Rubric> = Object.fromEntries(
  Rating.RUBRICS.map((rubric) => [String(rubric.version), rubric]),
)

/** A source file's digest, with line endings made LF first, so a Windows checkout pins the same as CI. */
function sourceDigest(file: string) {
  const text = fs.readFileSync(path.join(root, file), "utf8").replace(/\r\n/g, "\n")
  return `sha256:${createHash("sha256").update(text).digest("hex")}`
}

function sourcesOf(sources: Record<string, string>) {
  return Object.fromEntries(Object.keys(sources).map((file) => [file, sourceDigest(file)]))
}

function ratingsAt(file: string) {
  return JSON.parse(fs.readFileSync(path.join(root, file), "utf8")) as Ratings
}

const SOURCE_CHANGED = (instrument: string) =>
  `${instrument}: a pinned source file changed. If what it computes changed, that is a new version (FREEZE.md, ` +
  '"Bumping a version"). If not (a comment, a rename, a refactor), re-pin the digest in frozen.json and say in the ' +
  "pull request why nothing it computes changed."

describe("the authority rubric is frozen", () => {
  const rubrics = frozen["authority-rubric"]

  test("new ratings use the current frozen version", () => {
    expect(Object.keys(rubrics.versions)).toContain(String(rubrics.current))
    expect(Rating.CURRENT.version).toBe(rubrics.current)
  })

  test("the current rubric's code is the frozen code", () => {
    // Only the current version's files: a later version's code lives in the same files, so an older version's pin goes
    // stale by design, and its frozen cases hold it instead.
    const pinned = rubrics.versions[String(rubrics.current)]!.sources
    expect(sourcesOf(pinned), SOURCE_CHANGED(`authority rubric v${rubrics.current}`)).toEqual(pinned)
  })

  Object.entries(rubrics.versions).forEach(([version, pinned]) =>
    describe(`v${version}`, () => {
      const rubric = RUBRICS[version]
      const ratings = ratingsAt(pinned.cases[1])
      const cases = readCases(fs.readFileSync(path.join(root, pinned.cases[0]), "utf8"), ratings)

      test("ships, with its frozen parameters and prose", () => {
        expect(rubric, `rubric v${version} is frozen but this build cannot rate under it`).toBeDefined()
        if (rubric === undefined) return
        expect(rubric.version).toBe(Number(version))
        // The digest names the parameters; receipts record it, and replay reruns only a rubric whose digest matches.
        expect(Rating.digest(rubric)).toBe(pinned.digest)
        expect(ratings.rubric).toEqual({ id: rubric.id, version: Number(version), digest: pinned.digest })
        // The pin covers the prose too (SKILL.md and rubric.json), as a rating receipt pins it.
        expect(Skill.prepare(Rating.source(rubric)).pin.digest).toBe(pinned.pin)
      })

      test("rates every frozen card as it did when frozen", () => {
        expect(cases.length).toBe(Object.keys(ratings.ratings).length)
        // Every grade, and every way a claim may lean on a source, is exercised.
        expect(new Set(cases.map((item) => item.rated.grade))).toEqual(new Set(["A", "B", "C", "D", "unknown"]))
        expect(new Set(cases.map((item) => item.rated.use))).toEqual(
          new Set(["evidence", "context", "object-of-study"]),
        )
        cases.forEach((item) => {
          const rated = Rating.rate(item.card, rubric, item.venues)
          expect(project(rated), item.name).toEqual(item.rated)
          // What readers, the critic and the writer see.
          expect(Rating.line(rated), item.name).toBe(item.line)
        })
      })
    }),
  )

  Object.keys(rubrics.versions).forEach((version) =>
    test(`the same answers, read into cards again by library.add, still get the frozen v${version} ratings`, async () => {
      // A change in how a card is read from stored answers would change a replayed rating receipt under the same rubric.
      const ratings = ratingsAt(rubrics.versions[version]!.cases[1])
      const built = await build(Number(version))
      expect(built.map((item) => item.name)).toEqual(Object.keys(ratings.ratings))
      // A fresh store gives the source and its stored answers new ids, so those are left out of the comparison.
      built.forEach((item) => {
        expect(judgment(item.rated), item.name).toEqual(judgment(ratings.ratings[item.name]!))
        expect(item.line, item.name).toBe(ratings.lines[item.name]!)
      })
    }),
  )
})

describe("the PDF extractor is frozen", () => {
  const extractors = frozen["research-pdf"]
  const pinned = extractors.versions[extractors.current]

  test("the extractor this build ships is the current frozen version, on the frozen pdf.js", () => {
    expect(Pdf.VERSION).toBe(extractors.current)
    expect(pinned, `extractor ${Pdf.VERSION} has no frozen entry`).toBeDefined()
    expect(Pdf.PDFJS).toBe(pinned!.pdfjs)
    // An exact version, never a range: another pdf.js can lay the same bytes out as different text.
    const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"))
    expect(manifest.dependencies["pdfjs-dist"]).toBe(pinned!.pdfjs)
    const installed = JSON.parse(fs.readFileSync(require.resolve("pdfjs-dist/package.json"), "utf8"))
    expect(installed.version).toBe(pinned!.pdfjs)
  })

  test("the extractor's code is the frozen code", () => {
    expect(sourcesOf(pinned!.sources), SOURCE_CHANGED(`PDF extractor ${extractors.current}`)).toEqual(pinned!.sources)
  })

  test("the fixture papers read to the frozen blocks", async () => {
    const fixtures: Record<string, Uint8Array> = { PAPER, TYPE3 }
    expect(Object.keys(fixtures).toSorted()).toEqual(Object.keys(pinned!.fixtures).toSorted())
    const digests = await Promise.all(
      Object.entries(fixtures).map(async ([name, bytes]) => [
        name,
        Canonical.digest(await Pdf.blocks(bytes), "sha256"),
      ]),
    )
    expect(Object.fromEntries(digests)).toEqual(pinned!.fixtures)
  })
})
