import { describe, expect, test } from "bun:test"
import { ChecklistModel } from "@opencode/core/plugin/checklist/model"

const step = (content: string, status: ChecklistModel.Proposal["status"] = "pending") => ({ content, status })
const statuses = (steps: ReadonlyArray<{ status: string }>) => steps.map((item) => item.status)

describe("ChecklistModel.reconcile", () => {
  test("starts the first step when none is in progress", () => {
    const next = ChecklistModel.reconcile([], [step("Read"), step("Fix")], 0, 5)
    expect(next.steps).toEqual([{ content: "Read", status: "in_progress", started: 5 }, step("Fix")])
  })

  test("holds completed steps that no finished call backs", () => {
    const current = ChecklistModel.reconcile([], [step("Read"), step("Fix"), step("Test")], 0, 1).steps
    const all = [step("Read", "completed"), step("Fix", "completed"), step("Test", "completed")]

    const none = ChecklistModel.reconcile(current, all, 0, 2)
    expect(none.held).toEqual(["Read", "Fix", "Test"])
    expect(none.closed).toBe(false)
    expect(none.steps).toEqual(current)

    const one = ChecklistModel.reconcile(current, all, 1, 2)
    expect(one.held).toEqual(["Fix", "Test"])
    expect(one.closed).toBe(true)
    expect(one.steps).toEqual([
      { content: "Read", status: "completed", started: 1, ended: 2 },
      { content: "Fix", status: "in_progress", started: 2 },
      step("Test"),
    ])
  })

  test("keeps finished steps and their times without new work", () => {
    const current = [{ content: "Read", status: "completed" as const, started: 1, ended: 2 }]
    const next = ChecklistModel.reconcile(current, [step(" read ", "completed"), step("Fix")], 0, 9)
    expect(next.held).toEqual([])
    expect(next.steps[0]).toEqual(current[0])
  })

  test("matches repeated wording one to one", () => {
    const current = [
      { content: "Run tests", status: "completed" as const, ended: 1 },
      { content: "Run tests", status: "in_progress" as const, started: 1 },
    ]
    const next = ChecklistModel.reconcile(
      current,
      [step("Run tests", "completed"), step("Run tests", "completed")],
      0,
      9,
    )
    expect(next.held).toEqual(["Run tests"])
    expect(statuses(next.steps)).toEqual(["completed", "in_progress"])
  })
})

describe("ChecklistModel.parseDraft", () => {
  test("reads JSON out of a fenced reply", () => {
    const reply =
      '```json\n{"title":"Fix it","steps":[{"content":"A","done":true},{"content":"B"},{"content":"C"}]}\n```'
    expect(ChecklistModel.parseDraft(reply)).toEqual({
      title: "Fix it",
      steps: [step("A", "completed"), step("B"), step("C")],
    })
  })

  test("ignores prose and short tasks", () => {
    expect(ChecklistModel.parseDraft("I will start now.")).toBeUndefined()
    expect(ChecklistModel.parseDraft('{"steps":[]}')).toBeUndefined()
    expect(ChecklistModel.parseDraft('{"steps":[{"content":"Only one"}]}')).toBeUndefined()
  })
})

describe("ChecklistModel.parseReview", () => {
  const steps = [step("A", "completed"), step("B", "in_progress"), step("C"), step("D")]

  test("closes steps and moves the current one", () => {
    expect(statuses(ChecklistModel.parseReview('{"done":[2],"current":4}', steps)!.steps)).toEqual([
      "completed",
      "completed",
      "pending",
      "in_progress",
    ])
  })

  test("ignores numbers that name no open step", () => {
    expect(statuses(ChecklistModel.parseReview('{"done":[1,9],"current":12}', steps)!.steps)).toEqual(statuses(steps))
    expect(statuses(ChecklistModel.parseReview('{"done":[],"current":null}', steps)!.steps)).toEqual(statuses(steps))
  })
})

describe("ChecklistModel.activity", () => {
  test("prefers the call's own description, then what it works on", () => {
    expect(ChecklistModel.activity("shell", { command: "bun test", description: "Run the tests" }, 1)).toEqual({
      tool: "shell",
      detail: "Run the tests",
      described: true,
      started: 1,
    })
    expect(ChecklistModel.activity("read", { path: "C:\\repo\\src\\a.ts" }, 1).detail).toBe("a.ts")
    expect(ChecklistModel.activity("webfetch", undefined, 1)).toEqual({
      tool: "webfetch",
      described: false,
      started: 1,
    })
  })
})
