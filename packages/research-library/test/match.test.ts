import { describe, expect, test } from "bun:test"
import { Match } from "../src/match.js"
import type { Metadata } from "../src/metadata.js"

const DOI = "10.1093/sf/soaa001"

const CLAIMED: Metadata.Fields = {
  title: "Union decline and wage inequality",
  author: [
    { family: "Western", given: "Bruce" },
    { family: "Rosenfeld", given: "Jake" },
  ],
  issued: { "date-parts": [[2011, 6]] },
  "container-title": "American Sociological Review",
}

const results = (compared: Match.Compared) =>
  Object.fromEntries(compared.fields.map((item) => [item.field, `${item.result}/${item.against}`]))

describe("a DOI's citation against a copy's own fields", () => {
  test("the same work matches field by field", () => {
    const compared = Match.compare(DOI, CLAIMED, { fields: CLAIMED })
    expect(compared.verdict).toBe("match")
    expect(results(compared)).toEqual({
      title: "match/field",
      author: "match/field",
      year: "match/field",
      "container-title": "match/field",
    })
  })

  test("a real DOI for another work by the same author is a mismatch, naming the title", () => {
    const compared = Match.compare(DOI, CLAIMED, {
      fields: {
        ...CLAIMED,
        title: "Unions and the welfare state in rich democracies",
        "container-title": "Social Forces",
      },
    })
    expect(compared.verdict).toBe("mismatch")
    expect(compared.fields.filter((item) => item.result === "mismatch").map((item) => item.field)).toEqual([
      "title",
      "container-title",
    ])
  })

  test("names written differently still match", () => {
    const variants: [Metadata.Person, Metadata.Person][] = [
      [
        { family: "García Márquez", given: "Gabriel" },
        { family: "Garcia-Marquez", given: "G." },
      ],
      [
        { family: "van der Berg", given: "Ludwig" },
        { family: "Berg", given: "L. van der" },
      ],
      [
        { family: "Lévi-Strauss", given: "Claude" },
        { family: "Levi Strauss", given: "C" },
      ],
      [
        { family: "Wang", given: "Li" },
        { family: "Li", given: "Wang" },
      ],
      [
        { family: "Müller", given: "Jörg" },
        { family: "MULLER", given: "J." },
      ],
      [
        { family: "Østergaard", given: "Søren" },
        { family: "Ostergaard", given: "S." },
      ],
    ]
    for (const [a, b] of variants) {
      const compared = Match.compare(DOI, { ...CLAIMED, author: [a] }, { fields: { ...CLAIMED, author: [b] } })
      expect(`${a.family}: ${compared.verdict}`).toBe(`${a.family}: match`)
    }
  })

  test("a shared given name is not a shared person", () => {
    const compared = Match.compare(
      DOI,
      { ...CLAIMED, author: [{ family: "James", given: "Martin" }] },
      { fields: { ...CLAIMED, author: [{ family: "Martin", given: "Paul" }] } },
    )
    expect(results(compared).author).toBe("mismatch/field")
  })

  test("titles match through markup, case, a dropped subtitle and a journal's abbreviation", () => {
    const compared = Match.compare(
      DOI,
      {
        title: "<i>Union</i> Decline and Wage Inequality: Evidence from Forty Years of Panel Data",
        "container-title": "Journal of the American Chemical Society",
      },
      { fields: { title: "Union decline and wage inequality", "container-title": "J. Am. Chem. Soc." } },
    )
    expect(compared.verdict).toBe("match")
  })

  test("a generic main title alone does not decide", () => {
    const compared = Match.compare(
      DOI,
      { title: "Editorial: The next decade of labor research" },
      { fields: { title: "Editorial: Why journals retract" } },
    )
    expect(compared.verdict).toBe("mismatch")
  })

  test("a page's <title> with the journal's name in it still matches, a citation tag is held to more", () => {
    const claimed = { title: "Union decline and wage inequality" }
    const page = { title: "Union decline and wage inequality | Social Forces | Oxford Academic" }
    expect(Match.compare(DOI, claimed, { fields: page, citationTitle: false }).verdict).toBe("match")
    expect(Match.compare(DOI, claimed, { fields: page, citationTitle: true }).verdict).toBe("mismatch")
  })

  test("a year one off still matches, the venue alone differing is not a mismatch", () => {
    const compared = Match.compare(DOI, CLAIMED, {
      fields: { ...CLAIMED, issued: { "date-parts": [[2012]] }, "container-title": "SocArXiv" },
    })
    expect(results(compared).year).toBe("match/field")
    expect(compared.verdict).toBe("differs")
  })

  test("a copy tagged with another DOI is a mismatch", () => {
    const compared = Match.compare(DOI, CLAIMED, { fields: { ...CLAIMED, DOI: "10.1177/0003122411414817" } })
    expect(compared.verdict).toBe("mismatch")
    expect(results(compared).DOI).toBe("mismatch/field")
  })
})

describe("a DOI's citation against a copy's opening text", () => {
  const text = [
    "Western and Rosenfeld, Unions and inequality",
    "Union decline and wage in- equality",
    "1 Introduction",
    "Union decline explains about a fifth of the rise in wage inequality since 1973.",
  ].join("\n")

  test("the title as a phrase, a surname and the year match", () => {
    const compared = Match.compare(DOI, CLAIMED, { fields: {}, text })
    expect(compared.verdict).toBe("match")
    expect(results(compared)).toMatchObject({ title: "match/text", author: "match/text" })
  })

  test("another work's title is a mismatch", () => {
    const compared = Match.compare(
      DOI,
      { ...CLAIMED, title: "Collective bargaining and the welfare state" },
      {
        fields: {},
        text,
      },
    )
    expect(compared.verdict).toBe("mismatch")
  })

  test("the title's words scattered over the page leave the copy unchecked, not matched", () => {
    const scattered = "Inequality rose. Wage growth stalled. Union density fell, and the decline was steep."
    expect(Match.compare(DOI, CLAIMED, { fields: {}, text: scattered }).verdict).toBe("unchecked")
  })

  test("a short title found as a phrase is confirmed only with the authors and the year (#150)", () => {
    const short: Metadata.Fields = {
      title: "What is a Dispositive?",
      author: [{ family: "Raffnsøe", given: "Sverre" }],
      issued: { "date-parts": [[2008]] },
    }
    const opening = "Foucault Studies, No. 5, pp. 44-66, January 2008 Sverre Raffnsøe What is a Dispositive? ABSTRACT"
    expect(Match.compare("10.22439/fs.v0i5.1403", short, { fields: {}, text: opening }).verdict).toBe("match")
    // Without the author, or with the title only in pieces, a short title proves nothing.
    const noAuthor = Match.compare("10.22439/fs.v0i5.1403", short, {
      fields: {},
      text: "Foucault Studies, 2008. What is a Dispositive? ABSTRACT",
    })
    expect(noAuthor.verdict).toBe("unchecked")
    expect(noAuthor.fields.find((item) => item.field === "title")?.short).toBe("found")
    const scattered = Match.compare("10.22439/fs.v0i5.1403", short, {
      fields: {},
      text: "Sverre Raffnsøe 2008. What is it? A dispositive, then.",
    })
    expect(scattered.verdict).toBe("unchecked")
    expect(scattered.fields.find((item) => item.field === "title")?.short).toBe("missing")
    // Inside another word is not the phrase: "Art" is not in "Party", even with the author and year beside it.
    const inside = Match.compare(
      "10.22439/fs.v0i5.1403",
      { ...short, title: "Art", author: [{ family: "Smith", given: "Jo" }], issued: { "date-parts": [[2020]] } },
      { fields: {}, text: "Party organization Smith 2020" },
    )
    expect(inside.verdict).toBe("unchecked")
    expect(inside.fields.find((item) => item.field === "title")?.short).toBe("missing")
  })

  test("a surname missing from the text proves nothing", () => {
    const compared = Match.compare(
      DOI,
      { ...CLAIMED, author: [{ family: "Collaboration", given: "ATLAS" }] },
      {
        fields: {},
        text,
      },
    )
    expect(results(compared).author).toBe("unchecked/text")
    expect(compared.verdict).toBe("match")
  })

  test("the DOI printed in the copy confirms it even without a title", () => {
    const compared = Match.compare(
      DOI,
      { title: "Something else entirely here" },
      {
        fields: {},
        text: `Social Forces 89(4) https://doi.org/${DOI.toUpperCase()}`,
      },
    )
    expect(results(compared).DOI).toBe("match/text")
  })
})
