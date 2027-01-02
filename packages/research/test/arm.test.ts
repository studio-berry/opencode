import { describe, expect, test } from "bun:test"
import { Arm } from "../src/arm.js"
import { instructions } from "../src/agents.js"
import { Critic } from "../src/critic.js"
import { Harness } from "../src/harness.js"
import { LEAN_PIN, method, of, optional, sources } from "../src/skills.js"

const roles = ["research", "reader", "critic", "writer", "reviewer"] as const

describe("the lean-prompt arm", () => {
  test("is chosen only by OPENCODE_RESEARCH_PROMPTS=lean", () => {
    const current = { [Harness.VARIABLE]: "current" }
    expect(Arm.current(current)).toBe("full")
    expect(Arm.current({ ...current, [Arm.VARIABLE]: "lean" })).toBe("lean")
    expect(Arm.current({ ...current, [Arm.VARIABLE]: " LEAN " })).toBe("lean")
    expect(Arm.current({ ...current, [Arm.VARIABLE]: "full" })).toBe("full")
    expect(Arm.current({ ...current, [Arm.VARIABLE]: "short" })).toBe("full")
  })

  test("the full arm is the instructions as they were: workflow plus skills", () => {
    for (const role of roles) {
      const text = instructions(role, "full")
      expect(text.endsWith(method(role))).toBe(true)
      expect(text).not.toContain(Arm.RUNTIME)
    }
  })

  test("lean instructions describe the runtime in about 200 words, with no skills pasted in", () => {
    for (const role of roles) {
      const text = instructions(role, "lean")
      expect(text.startsWith(Arm.RUNTIME)).toBe(true)
      expect(text.split(/\s+/).length).toBeLessThanOrEqual(260)
      for (const skill of of(role)) expect(text).not.toContain(skill.body)
      expect(text.length).toBeLessThan(instructions(role, "full").length / 2)
    }
  })

  test("lean agents may load their own skills, and only those", () => {
    expect(optional("critic").map((rule) => rule.resource)).toEqual(["search-strategy", "find-detractors"])
    expect(optional("critic").every((rule) => rule.action === "skill" && rule.effect === "allow")).toBe(true)
    expect(optional("build")).toEqual([])
  })

  test("lean receipts pin the lean prompt beside the skills; full receipts are unchanged", () => {
    expect(sources("reader", "full").map((source) => source.name)).toEqual(["search-strategy", "read-and-quote"])
    const lean = sources("reader", "lean")
    expect(lean.map((source) => source.name)).toEqual(["search-strategy", "read-and-quote", LEAN_PIN])
    expect(lean.at(-1)!.files["PROMPT.md"]).toBe(Arm.LEAN.reader)
    expect(sources("build", "lean")).toEqual([])
  })

  test("the critic's own pin, which marks what the critic wrote, is the same in both arms", () => {
    const pin = (arm: Arm.Name) => sources("critic", arm).find((source) => source.name === Critic.PIN.name)
    expect(pin("lean")).toEqual(pin("full"))
  })
})
