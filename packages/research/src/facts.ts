import type { Canonical, Graph, Ref, ResearchRecord, Tier } from "@opencode/research-record"
import { Fragment } from "@opencode/research-record"
import { Compute } from "@opencode/research-library"
import { Replay, type Store } from "@opencode/research-store"

// The facts a claim's tier rests on that the record cannot state about itself. Apart from evidence.ts so the integrity
// check, which evidence.ts runs, derives tiers the same way the answer shows them.

/**
 * The facts a tier needs that the record cannot state about itself, from the store and the session's own cuts. A
 * computation counts only when its script runs again here to the recorded result.
 */
export function facts(store: Store.Reader, graph: Graph.Graph): Tier.Facts {
  return {
    verified: (fragment) => verifies(store, graph.get(fragment, "fragment")),
    shown: (evidence, fragment) => {
      const link = graph.get(evidence)
      return cutIn(graph, link.context === "none" ? "none" : link.context.session, fragment, graph.entry(evidence).seq)
    },
    replayed: (run) => Replay.receipt(store, run, { script: Compute.replay }).status === "match",
  }
}

/** True when the session cut this fragment itself with `evidence.quote`, at or before `asOfSeq`. */
export function cutIn(graph: Graph.Graph, session: string, fragment: Ref.Exact, asOfSeq = graph.lastSeq) {
  return graph
    .writers(fragment)
    .some(
      (entry) =>
        entry.seq <= asOfSeq &&
        entry.revision.kind === "receipt" &&
        entry.revision.context !== "none" &&
        entry.revision.context.session === session &&
        entry.revision.body.step.kind === "tool" &&
        entry.revision.body.step.tool === "evidence.quote",
    )
}

/** True when the quote equals its stored bytes. A missing or damaged text is a quote that does not verify. */
export function verifies(store: Store.Reader, fragment: ResearchRecord.Revision<"fragment">) {
  try {
    Fragment.verify({
      representationDigest: fragment.body.representationDigest as Canonical.Digest,
      selector: fragment.body.selector,
      bytes: store.readBlob(fragment.body.representationDigest as Canonical.Digest),
    })
    return true
  } catch {
    return false
  }
}
