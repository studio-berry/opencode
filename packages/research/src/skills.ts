import type { Skill as Pinned } from "@opencode/research-library"
import { AbsolutePath } from "@opencode/schema/schema"
import type { Permission } from "@opencode/schema/permission"
import { Skill } from "@opencode/schema/skill"
import { Arm } from "./arm.js"

export const skills: readonly Skill.Info[] = [
  Skill.Info.make({
    id: Skill.ID.make("scope-question"),
    name: Skill.Name.make("Scope a research question"),
    description: "Restate a question, decide what is in scope, and split it into answerable sub-questions.",
    path: AbsolutePath.make("skill://scope-question/SKILL.md"),
    content: [
      "# Scope a question",
      "",
      "- Restate the question in one sentence, in the researcher's own terms. If two readings would produce different answers, ask before splitting it.",
      "- Say what is out of scope. A scope that excludes nothing will pull in everything.",
      "- Split into sub-questions that can each be answered from a source: a mechanism, a magnitude, a comparison, a counter-case. Four is usually enough; fewer if the question is narrow.",
      "- Name the source types each sub-question needs. A magnitude needs a quantitative study; a mechanism may need theory.",
      "- Write the protocol before searching. The record's hash chain then proves the criteria came before the evidence.",
      "",
      "A sub-question is only closed by a quoted claim or a disclosed gap. If you cannot imagine the quote that would answer it, split it again.",
    ].join("\n"),
  }),
  Skill.Info.make({
    id: Skill.ID.make("search-strategy"),
    name: Skill.Name.make("Search strategy"),
    description:
      "Three families of query, term variation across disciplines, and when searching has stopped finding new work.",
    path: AbsolutePath.make("skill://search-strategy/SKILL.md"),
    content: [
      "# Search strategy",
      "",
      "Use three families of query, in this order:",
      "",
      "1. Keyword. The field's own terms, in the field's own vocabulary: the term an abstract would use, not a paraphrase.",
      "2. Citation chasing. Find one strong work, then look at what it cites and what cites it.",
      "3. Semantic. Describe the finding you expect to exist and search for passages that resemble it.",
      "",
      "Vary the terms across disciplines. The same finding is called union decline, deunionization, collective bargaining erosion, and declining labor market institutions. Search the variants before concluding a field is empty.",
      "",
      "Stop when two rounds of a new term family add no work you did not already hold, and say which families you tried. A gap record names each query, its service, and the date.",
      "",
      "Do not treat the abstract as the finding. Add the work, then read the section that carries the number or the mechanism.",
    ].join("\n"),
  }),
  Skill.Info.make({
    id: Skill.ID.make("read-and-quote"),
    name: Skill.Name.make("Read and quote"),
    description: "Read the full text, cut the finding, and record counter-evidence with its role.",
    path: AbsolutePath.make("skill://read-and-quote/SKILL.md"),
    content: [
      "# Read and quote",
      "",
      "- Read the full text. An abstract states the claim the authors want remembered; the section carries the evidence.",
      '- Quote the finding, not the framing. "We show that X" is framing; the sentence with the estimate, the sample and the comparison is the finding.',
      "- Cut by address with evidence.quote, one to three sentences. The program finds the bytes; you never type them.",
      "- Quote the sentence before and after when the finding depends on them. A quote that begins mid-argument is the most common way to misrepresent a source.",
      "- Record counter-evidence with the role challenges or qualifies. An answer built only from supporting quotes is not an answer.",
      "- When a source is itself summarizing another work, add secondary to the quote so a reader knows the original was not read here.",
      '- If the passage hedges, the claim hedges: keep "may have contributed".',
      "",
      "Then write the claim in your own words with evidence.claim. One claim per finding. If you cannot state it in one sentence, it is two claims.",
    ].join("\n"),
  }),
  Skill.Info.make({
    id: Skill.ID.make("find-detractors"),
    name: Skill.Name.make("Find the detractors"),
    description:
      "Try to break the claims a sub-question rests on: failed replications, critiques, contrary findings and method problems, each quoted from a source.",
    path: AbsolutePath.make("skill://find-detractors/SKILL.md"),
    content: [
      "# Find the detractors",
      "",
      "Your job is to break the claims you are given, the way a hostile reviewer would, and to find the published detractors the answer must recognize.",
      "",
      "- Read the cited passage first, in its source, and look for what the claim leaves out: the sample, the period, the comparison, the hedge.",
      "- Search for work that disputes it: replications and failed replications, comments and replies, critiques of the method or the data, and studies with the opposite finding. Search with the cited work's title and authors, and with the finding stated as its negation.",
      "- Look for alternative explanations of the same result, and for scope limits: does it hold outside the place, period or population studied?",
      "- Every objection must rest on a source. Quote it with evidence.quote, then attach it to the claim it disputes with evidence.dispute, with the role challenges or qualifies, a note saying what it disputes, and the words of the claim it disputes, copied exactly, hedges included. An objection you cannot source is not recorded.",
      "- Pass over every claim you are given. If honest searching finds no detractor of a claim, record that with evidence.stands, naming the searches. That record is the evidence that none was found; silence is not.",
      "- Do not soften a challenge to make the answer tidier, and do not inflate a weak one. Report the strongest detractor you found.",
      "- Then judge whether the sub-question's evidence is enough for an academic answer with evidence.thin, naming every claim you read: weigh full text against abstracts, primary studies against secondary citations, how many independent studies there are and of what design, against what the claims say.",
    ].join("\n"),
  }),
  Skill.Info.make({
    id: Skill.ID.make("write-from-claims"),
    name: Skill.Name.make("Write from claims"),
    description: "Compose only from claims, keep hedges, and present disagreement as disagreement.",
    path: AbsolutePath.make("skill://write-from-claims/SKILL.md"),
    content: [
      "# Write from claims",
      "",
      "- Every sentence that asserts something rests on one claim. Structural sentences, such as a transition or a definition, may stand without one and will be shown as unsupported.",
      '- Keep a source\'s hedges. "May" does not become "does"; an association does not become a cause.',
      "- Where sources disagree, say so and give both claims. Disagreement is a finding; a vote count of studies is not.",
      "- Recognize the detractors. Where the critic attached a detractor to a claim, the sentences on that claim say what it disputes; the program prints its quote beside the claim. Where the critic found none, the program says so.",
      '- Use the number the source reports, with its scope. "About a fifth of the rise" is not "most".',
      "- Do not add citations in text. The program numbers them from the claims.",
      "- Do not introduce a sentence the claims cannot support, even as a conclusion. If the answer needs it, the run has a gap.",
    ].join("\n"),
  }),
  Skill.Info.make({
    id: Skill.ID.make("review-answer"),
    name: Skill.Name.make("Review an answer"),
    description:
      "Read a composed answer as an outside reviewer: check each sentence against the claim and quotes it rests on, and record findings that rest on the record.",
    path: AbsolutePath.make("skill://review-answer/SKILL.md"),
    content: [
      "# Review an answer",
      "",
      "You did not write this answer, and that is the point: read it the way a journal referee reads a submission, against its evidence, not against what you expect the answer to be.",
      "",
      "- Read the answer with research_view, then every claim it cites with research_claims. Read each sentence beside its claim and quotes.",
      '- Check what the sentence says against what the quotes say: a hedge dropped ("may" became "does"), a scope widened (one country became all), an association stated as a cause, a number changed or given without its unit or period, a finding credited to the wrong study.',
      "- With a focus, read for it first. Method: is the design described as it was, and does the answer claim more than the design allows? Statistics: do the figures, comparisons and uncertainty match the quotes? Citations: does each sentence rest on the claim that carries it, and is a secondary report named as one?",
      "- Each finding names one sentence by its number, says what is wrong in one sentence, names the claim, evidence or quote that shows it by its id, and recommends one change. A finding you cannot tie to the record is not recorded.",
      "- Say what held up too. A review that lists only faults misleads as much as one that lists none.",
      "- Do not rewrite the answer and do not rank the sources. You advise; the researcher decides.",
    ].join("\n"),
  }),
]

/**
 * The skills each research agent works under. Their text is part of the agent's instructions, so the method an agent
 * was given is exactly what its receipts pin. Any other agent calling a research tool gets no skills and pins none.
 */
export const roles: Readonly<Record<string, readonly string[]>> = {
  research: ["scope-question"],
  reader: ["search-strategy", "read-and-quote"],
  critic: ["search-strategy", "find-detractors"],
  writer: ["write-from-claims"],
  reviewer: ["review-answer"],
}

/** The skills `agent` works under, in the order its instructions give them. */
export function of(agent: string): readonly Skill.Info[] {
  return (roles[agent] ?? []).map((id) => {
    const skill = skills.find((item) => item.id === id)
    if (skill === undefined) throw new Error(`the ${agent} agent names a skill that does not exist: ${id}`)
    return skill
  })
}

/** The source a lean-arm receipt pins beside the skills: the instructions the agent was given instead of them. */
export const LEAN_PIN = "lean-prompt"

/**
 * What a receipt pins for a call by `agent`: each skill's id and its one file. In the full arm the skills are pasted
 * into the agent's instructions; in the lean arm they are only offered through the skill tool, and the receipt also
 * pins the lean instructions (`lean-prompt`), so a record says which arm wrote it.
 */
export function sources(agent: string, arm: Arm.Name = Arm.current()): readonly Pinned.Source[] {
  const pinned = of(agent).map((skill) => ({ name: skill.id, files: { "SKILL.md": skill.content } }))
  const lean = (Arm.LEAN as Readonly<Record<string, string>>)[agent]
  if (arm !== "lean" || lean === undefined) return pinned
  return [...pinned, { name: LEAN_PIN, files: { "PROMPT.md": lean } }]
}

/**
 * In the lean arm an agent's skills are not pasted into its instructions; it may load them with the skill tool when it
 * chooses. Only its own skills: the rest stay denied by the agent's rules.
 */
export function optional(agent: string): Permission.Rule[] {
  return of(agent).map((skill) => ({ action: "skill", resource: skill.id, effect: "allow" }) as const)
}

/** The method section appended to `agent`'s instructions: its skills, in full. */
export function method(agent: string) {
  const given = of(agent)
  if (given.length === 0) return ""
  return ["", "", "Work by these skills.", "", ...given.map((skill) => skill.content).flatMap((text) => [text, ""])]
    .join("\n")
    .trimEnd()
}
