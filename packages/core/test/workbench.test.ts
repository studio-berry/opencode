import { describe, expect, test } from "bun:test"
import { Result } from "effect"
import { WorkbenchComputer } from "../src/workbench/computer"
import { WorkbenchTemplates } from "../src/workbench/templates"
import { WorkbenchVariables } from "../src/workbench/variables"
import { WorkbenchZip } from "../src/workbench/zip"

const GB = 1024 ** 3

describe("WorkbenchZip", () => {
  test("accepts only names that stay in the folder, on every system", () => {
    for (const name of ["paper.tex", "figures/a b.pdf", "..hidden/x", "a/.latexmkrc"])
      expect(WorkbenchZip.isSafe(name)).toBe(true)
    for (const name of ["", "/etc/passwd", "../x", "a/../../x", "a//b", "C:/x", "a\\..\\x", "a/.", "nul\0", "a. "])
      expect(WorkbenchZip.isSafe(name)).toBe(false)
  })

  test("refuses what is not an archive", () => {
    expect(Result.isFailure(WorkbenchZip.read(Buffer.from("not a zip")))).toBe(true)
    // An end record that points outside the file.
    const end = Buffer.alloc(22)
    end.writeUInt32LE(0x06054b50, 0)
    end.writeUInt16LE(1, 10)
    end.writeUInt32LE(9999, 16)
    expect(Result.isFailure(WorkbenchZip.read(end))).toBe(true)
  })
})

test("WorkbenchTemplates makes a folder name from any name", () => {
  expect(WorkbenchTemplates.slug("Études & Résumés (2024)")).toBe("etudes-resumes-2024")
  expect(WorkbenchTemplates.slug("論文")).toBe("template")
})

test("WorkbenchVariables applies only names that cannot change which program runs", () => {
  const entry = (value: string) => ({ value, secret: false })
  expect(
    WorkbenchVariables.applied(
      { global: { PATH: entry("/tmp"), A: entry("1") }, projects: { one: { A: entry("2") }, two: { B: entry("3") } } },
      "one",
    ),
  ).toEqual({ A: "2" })
  expect(WorkbenchVariables.looksSecret("NOTE", "sk-abc")).toBe(true)
  expect(WorkbenchVariables.looksSecret("MONKEY", "a long enough value")).toBe(false)
})

describe("WorkbenchComputer", () => {
  test("reads graphics cards, with and without a size", () => {
    expect(WorkbenchComputer.parseNvidia("NVIDIA A, 24576\nNVIDIA B, [N/A]\n")).toEqual([
      { name: "NVIDIA A", bytes: 24 * GB, shared: false },
      { name: "NVIDIA B", shared: false },
    ])
  })

  test("places model sizes by the memory they need", () => {
    const where = (memory: number, bytes?: number) =>
      Object.fromEntries(
        WorkbenchComputer.capacity(
          memory,
          bytes === undefined ? [] : [{ name: "card", bytes, shared: false }],
        ).fits.map((fit) => [fit.size, fit.where]),
      )
    expect(where(64 * GB, 24 * GB)).toMatchObject({ 8: "graphics", 32: "graphics", 70: "memory", 120: "none" })
    expect(where(16 * GB)).toMatchObject({ 8: "memory", 32: "none" })
  })
})
