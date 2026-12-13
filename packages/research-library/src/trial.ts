export * as Trial from "./trial.js"

import { Option, Schema } from "effect"
import type { Extract } from "./extract.js"
import { Fetch } from "./fetch.js"
import type { Metadata } from "./metadata.js"
import { Search } from "./search.js"

/**
 * A ClinicalTrials.gov registration as a source. A registration is not a paper: it is a dataset (CSL type
 * `dataset`) whose copy is the registry's own record, its JSON exactly as served, and whose text is that record's
 * fields laid out as sections (summary, design, interventions, outcomes, eligibility), so a quote cites the registry's
 * words by address like any other text. Trials matter because a search of journals alone misses unpublished and
 * ongoing trials and leans a review toward published, positive results.
 *
 * The registry revises a record in place. A record fetched again with other bytes is another copy, and its
 * `version` field (the last update the registry posted) says which state of the record was read.
 *
 * The field paths follow the API v2 documentation and have not been checked against a live answer from the
 * environment this was written in.
 */

export const STUDY = "https://clinicaltrials.gov/api/v2/studies/"
export const EXTRACTOR = { id: "clinicaltrials-record", version: "1" } as const
export const TYPE = "dataset"
export const SCHEME = "nct"
export const MEDIA_TYPE = "application/json"

const Text = Schema.optional(Schema.NullOr(Schema.String))
const Texts = Schema.optional(Schema.NullOr(Schema.Array(Schema.String)))
const DateStruct = Schema.optional(Schema.NullOr(Schema.Struct({ date: Text, type: Text })))
const Outcome = Schema.Struct({ measure: Text, description: Text, timeFrame: Text })
const Outcomes = Schema.optional(Schema.NullOr(Schema.Array(Outcome)))

const Study = Schema.Struct({
  protocolSection: Schema.Struct({
    identificationModule: Schema.Struct({ nctId: Schema.String, briefTitle: Text, officialTitle: Text, acronym: Text }),
    statusModule: Schema.optional(
      Schema.NullOr(
        Schema.Struct({
          overallStatus: Text,
          startDateStruct: DateStruct,
          completionDateStruct: DateStruct,
          studyFirstSubmitDate: Text,
          lastUpdatePostDateStruct: DateStruct,
        }),
      ),
    ),
    sponsorCollaboratorsModule: Schema.optional(
      Schema.NullOr(Schema.Struct({ leadSponsor: Schema.optional(Schema.NullOr(Schema.Struct({ name: Text }))) })),
    ),
    descriptionModule: Schema.optional(Schema.NullOr(Schema.Struct({ briefSummary: Text, detailedDescription: Text }))),
    conditionsModule: Schema.optional(Schema.NullOr(Schema.Struct({ conditions: Texts }))),
    designModule: Schema.optional(
      Schema.NullOr(
        Schema.Struct({
          studyType: Text,
          phases: Texts,
          enrollmentInfo: Schema.optional(
            Schema.NullOr(Schema.Struct({ count: Schema.optional(Schema.NullOr(Schema.Number)), type: Text })),
          ),
        }),
      ),
    ),
    armsInterventionsModule: Schema.optional(
      Schema.NullOr(
        Schema.Struct({
          interventions: Schema.optional(
            Schema.NullOr(Schema.Array(Schema.Struct({ type: Text, name: Text, description: Text }))),
          ),
        }),
      ),
    ),
    outcomesModule: Schema.optional(
      Schema.NullOr(Schema.Struct({ primaryOutcomes: Outcomes, secondaryOutcomes: Outcomes })),
    ),
    eligibilityModule: Schema.optional(
      Schema.NullOr(
        Schema.Struct({
          eligibilityCriteria: Text,
          sex: Text,
          minimumAge: Text,
          maximumAge: Text,
          healthyVolunteers: Schema.optional(Schema.NullOr(Schema.Boolean)),
        }),
      ),
    ),
  }),
})

const decodeStudy = Schema.decodeUnknownOption(Schema.fromJsonString(Study))

export interface Read {
  readonly id: string
  readonly fields: Metadata.Fields
  readonly blocks: readonly Extract.Block[]
}

/** The registration's citation fields and text, read from the registry's JSON; undefined when it is not a study. */
export function read(bytes: Uint8Array): Read | undefined {
  const decoded = decodeStudy(new TextDecoder().decode(bytes))
  if (Option.isNone(decoded)) return undefined
  const section = decoded.value.protocolSection
  const id = Search.trialId(section.identificationModule.nctId)
  if (id === undefined) return undefined
  const ident = section.identificationModule
  const status = section.statusModule
  const title = clean(ident.officialTitle) ?? clean(ident.briefTitle) ?? id
  const sponsor = clean(section.sponsorCollaboratorsModule?.leadSponsor?.name)
  const submitted = dateParts(status?.studyFirstSubmitDate)
  const updated = clean(status?.lastUpdatePostDateStruct?.date)
  const fields: Metadata.Fields = {
    title,
    ...(clean(ident.briefTitle) === undefined || clean(ident.briefTitle) === title
      ? {}
      : { "title-short": clean(ident.briefTitle)! }),
    // The lead sponsor is the registration's responsible party, cited as its author; an organization has no given name.
    ...(sponsor === undefined ? {} : { author: [{ family: sponsor }] }),
    publisher: "ClinicalTrials.gov",
    number: id,
    genre: "Clinical trial registration",
    URL: `https://clinicaltrials.gov/study/${id}`,
    ...(submitted === undefined ? {} : { issued: submitted }),
    ...(updated === undefined ? {} : { version: updated }),
    ...(clean(status?.overallStatus) === undefined ? {} : { status: clean(status?.overallStatus)! }),
  }
  return { id, fields, blocks: blocksOf(title, section) }
}

/** The registry's record for `id`, and what it reads as. Fails when the registry does not answer with that study. */
export async function fetchStudy(
  id: string,
  options: { readonly allow: Fetch.Options["allow"]; readonly fetch?: typeof fetch; readonly clinicalTrials?: string },
) {
  const url = new URL(`${options.clinicalTrials ?? STUDY}${encodeURIComponent(id)}`)
  url.searchParams.set("format", "json")
  const fetched = await Search.inLane("clinicaltrials", Search.CLINICAL_TRIALS_GAP_MS, () =>
    Fetch.get(url, {
      allow: options.allow,
      fetch: options.fetch,
      maxBytes: 5 * 1024 * 1024,
      retries: Fetch.API_RETRIES,
    }),
  ).catch((error: unknown) => {
    if (error instanceof Fetch.FetchError && error.status === 404)
      throw new Error(`ClinicalTrials.gov has no study ${id}`)
    throw error
  })
  const record = read(fetched.bytes)
  if (record === undefined || record.id !== id)
    throw new Error(`ClinicalTrials.gov did not answer with the registration of ${id}`)
  return { bytes: fetched.bytes, url: url.href, record }
}

type Section = Schema.Schema.Type<typeof Study>["protocolSection"]

function blocksOf(title: string, section: Section): Extract.Block[] {
  const status = section.statusModule
  const design = section.designModule
  const eligibility = section.eligibilityModule
  const sentences = (parts: readonly (string | undefined)[]) =>
    parts.filter((part): part is string => part !== undefined).join(" ")
  const outcome = (item: Schema.Schema.Type<typeof Outcome>) =>
    sentences([
      clean(item.measure) === undefined
        ? undefined
        : `${clean(item.measure)}${clean(item.timeFrame) === undefined ? "" : ` (time frame: ${clean(item.timeFrame)})`}.`,
      clean(item.description),
    ])
  const groups: readonly (readonly [string, readonly string[]])[] = [
    ["Brief summary", paragraphs(section.descriptionModule?.briefSummary)],
    ["Detailed description", paragraphs(section.descriptionModule?.detailedDescription)],
    [
      "Conditions",
      list(section.conditionsModule?.conditions).length === 0
        ? []
        : [`${list(section.conditionsModule?.conditions).join("; ")}.`],
    ],
    [
      "Design",
      [
        sentences([
          clean(design?.studyType) === undefined ? undefined : `Study type: ${clean(design?.studyType)}.`,
          list(design?.phases).length === 0 ? undefined : `Phases: ${list(design?.phases).join(", ")}.`,
          typeof design?.enrollmentInfo?.count === "number"
            ? `Enrollment: ${design.enrollmentInfo.count}${clean(design.enrollmentInfo.type) === undefined ? "" : ` (${clean(design.enrollmentInfo.type)})`}.`
            : undefined,
        ]),
      ].filter((text) => text !== ""),
    ],
    [
      "Interventions",
      (section.armsInterventionsModule?.interventions ?? []).map((item) =>
        sentences([
          `${clean(item.type) === undefined ? "" : `${clean(item.type)}: `}${clean(item.name) ?? "unnamed"}.`,
          clean(item.description),
        ]),
      ),
    ],
    ["Primary outcomes", (section.outcomesModule?.primaryOutcomes ?? []).map(outcome).filter((text) => text !== "")],
    [
      "Secondary outcomes",
      (section.outcomesModule?.secondaryOutcomes ?? []).map(outcome).filter((text) => text !== ""),
    ],
    [
      "Eligibility",
      [
        ...paragraphs(eligibility?.eligibilityCriteria),
        sentences([
          clean(eligibility?.sex) === undefined ? undefined : `Sex: ${clean(eligibility?.sex)}.`,
          clean(eligibility?.minimumAge) === undefined ? undefined : `Minimum age: ${clean(eligibility?.minimumAge)}.`,
          clean(eligibility?.maximumAge) === undefined ? undefined : `Maximum age: ${clean(eligibility?.maximumAge)}.`,
        ]),
      ].filter((text) => text !== ""),
    ],
    [
      "Status",
      [
        sentences([
          clean(status?.overallStatus) === undefined ? undefined : `Overall status: ${clean(status?.overallStatus)}.`,
          clean(status?.startDateStruct?.date) === undefined
            ? undefined
            : `Start: ${clean(status?.startDateStruct?.date)}.`,
          clean(status?.completionDateStruct?.date) === undefined
            ? undefined
            : `Completion: ${clean(status?.completionDateStruct?.date)}.`,
          clean(status?.lastUpdatePostDateStruct?.date) === undefined
            ? undefined
            : `Last update posted: ${clean(status?.lastUpdatePostDateStruct?.date)}.`,
        ]),
      ].filter((text) => text !== ""),
    ],
  ]
  return [
    { kind: "heading", text: title, level: 1 },
    ...groups.flatMap(([heading, texts]): Extract.Block[] =>
      texts.length === 0
        ? []
        : [
            { kind: "heading", text: heading, level: 2 },
            ...texts.map((text) => ({ kind: "paragraph" as const, text })),
          ],
    ),
  ]
}

/** A field's text with its spaces collapsed, or undefined when it has none. */
function clean(value: string | null | undefined) {
  const text = value?.replace(/\s+/g, " ").trim()
  return text === undefined || text === "" ? undefined : text
}

function list(values: readonly string[] | null | undefined) {
  return (values ?? []).flatMap((value) => clean(value) ?? [])
}

/** A long field's paragraphs: the registry separates them with blank lines; each keeps its own line breaks as spaces. */
function paragraphs(value: string | null | undefined) {
  return (value ?? "").split(/\n\s*\n/).flatMap((part) => clean(part) ?? [])
}

/** A registry date (`2015-03-04`, `2015-03`) as CSL date parts. */
function dateParts(value: string | null | undefined) {
  const parts = /^(\d{4})(?:-(\d{2}))?(?:-(\d{2}))?/.exec(value?.trim() ?? "")
  if (parts === null) return undefined
  return { "date-parts": [parts.slice(1).flatMap((part) => (part === undefined ? [] : [Number(part)]))] }
}
