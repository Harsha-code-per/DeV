import { expect, test } from "bun:test"
import { Assistant } from "../src/assistant"
import { PAGE } from "../src/assistant/page"

test("the assistant's window says steps and questions in plain words", () => {
  const running = (input: Record<string, unknown>) => ({ status: "running" as const, input, time: { start: 0 } })
  expect(Assistant.step({ tool: "desktop", state: running({ action: "open", name: "Spotify" }) })).toBe("open Spotify")
  // What is typed can be private.
  expect(Assistant.step({ tool: "desktop", state: running({ action: "type", text: "secret" }) })).toBe("type")
  expect(Assistant.question({ permission: "desktop", patterns: [], metadata: { risk: 'presses "Send" in "Mail"' } })).toBe('This presses "Send" in "Mail".')
  expect(Assistant.question({ permission: "bash", patterns: ["rm *"], metadata: { command: "rm a" } })).toBe("This runs a command: rm a")
  expect(Assistant.question({ permission: "external_directory", patterns: ["/tmp/*"] })).toBe("This uses files in /tmp/*")
})

test("the assistant's page runs, and never puts text on it as HTML", () => {
  const script = PAGE.match(/<script>([\s\S]*)<\/script>/)![1]!
  expect(() => new Bun.Transpiler({ loader: "js" }).transformSync(script)).not.toThrow()
  expect(script).not.toMatch(/innerHTML|insertAdjacentHTML|outerHTML|document\.write/)
})
