import { describe, expect, test } from "bun:test"
import { isDuplicateEntry, MAX_HISTORY_ENTRIES, parsePromptHistory, savedEntry, type PromptInfo } from "../../src/prompt/history"

const entry = (input: string, parts: PromptInfo["parts"] = []): PromptInfo => ({ input, parts })

describe("prompt history", () => {
  test("recovers valid JSONL entries around corruption", () => {
    expect(parsePromptHistory(`${JSON.stringify(entry("one"))}\nnot-json\n${JSON.stringify(entry("two"))}\n`)).toEqual([
      entry("one"),
      entry("two"),
    ])
  })

  test("retains only the newest entries", () => {
    const input = Array.from({ length: MAX_HISTORY_ENTRIES + 5 }, (_, index) =>
      JSON.stringify(entry(String(index))),
    ).join("\n")
    const result = parsePromptHistory(input)
    expect(result).toHaveLength(MAX_HISTORY_ENTRIES)
    expect(result[0]?.input).toBe("5")
  })

  test("dedupes only identical consecutive entries", () => {
    expect(isDuplicateEntry(undefined, entry("hello"))).toBe(false)
    expect(isDuplicateEntry(entry("hello"), entry("hello"))).toBe(true)
    expect(isDuplicateEntry(entry("foo"), entry("bar"))).toBe(false)
    expect(isDuplicateEntry({ ...entry("ls"), mode: "normal" }, { ...entry("ls"), mode: "shell" })).toBe(false)
  })

  test("does not dedupe entries with different parts", () => {
    const a = entry("describe this", [
      { type: "file", mime: "image/png", filename: "a.png", url: "data:image/png;base64,AAA" },
    ])
    const b = entry("describe this", [
      { type: "file", mime: "image/png", filename: "b.png", url: "data:image/png;base64,BBB" },
    ])
    expect(isDuplicateEntry(a, b)).toBe(false)
  })

  describe("savedEntry", () => {
    const big = `data:image/png;base64,${"A".repeat(100_000)}`
    const file = (url: string, location: string, start: number, value: string) => ({
      type: "file" as const,
      mime: "image/png",
      filename: "a",
      url,
      source: { type: "file" as const, path: location, text: { start, end: start + value.length, value } },
    })

    test("links a large attachment opened from disk to its file", () => {
      const saved = savedEntry(entry("[PDF 1] explain", [file(big, "/home/me/unit 1.pdf", 0, "[PDF 1]")]))
      expect(saved.input).toBe("[PDF 1] explain")
      expect(saved.parts).toEqual([file("file:///home/me/unit%201.pdf", "/home/me/unit 1.pdf", 0, "[PDF 1]")])
    })

    test("leaves out a large pasted one, and what follows still points at its own text", () => {
      const small = "data:image/png;base64,AAA"
      const saved = savedEntry(
        entry("see [Image 1] and [Image 2] now", [
          file(big, "clipboard", 4, "[Image 1]"),
          file(small, "clipboard", 18, "[Image 2]"),
        ]),
      )
      expect(saved.input).toBe("see and [Image 2] now")
      expect(saved.parts).toHaveLength(1)
      const text = (saved.parts[0] as ReturnType<typeof file>).source.text
      expect(saved.input.slice(text.start, text.end)).toBe("[Image 2]")
    })
  })
})
