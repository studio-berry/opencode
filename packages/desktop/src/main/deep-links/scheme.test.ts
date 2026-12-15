import { expect, test } from "bun:test"
import { linkArguments, toAppLink } from "./scheme"

test("a brand's links are taken from the command line and handed on in the app's scheme", () => {
  const argv = ["/opt/example/example", "--flag", "example://open-project?directory=%2Frepo", "opencode://new-session"]
  expect(linkArguments(argv, "example")).toEqual(["example://open-project?directory=%2Frepo"])
  expect(linkArguments(argv, "opencode")).toEqual(["opencode://new-session"])
  expect(toAppLink("example://open-project?directory=%2Frepo", "example")).toBe(
    "opencode://open-project?directory=%2Frepo",
  )
  // OpenCode's own links, and URLs in any other scheme, pass as they are.
  expect(toAppLink("opencode://new-session", "opencode")).toBe("opencode://new-session")
  expect(toAppLink("https://example.org/", "example")).toBe("https://example.org/")
})
