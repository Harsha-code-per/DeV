import path from "path"
import { pathToFileURL } from "url"
import { onMount } from "solid-js"
import { createStore, produce, unwrap } from "solid-js/store"
import type { AgentPart, FilePart, TextPart } from "@dev-ai/sdk/v2"
import { createSimpleContext } from "../context/helper"
import { useTuiPaths } from "../context/runtime"
import { appendText, readText, writeText } from "../util/persistence"

export type PromptInfo = {
  input: string
  mode?: "normal" | "shell"
  parts: (
    | Omit<FilePart, "id" | "messageID" | "sessionID">
    | Omit<AgentPart, "id" | "messageID" | "sessionID">
    | (Omit<TextPart, "id" | "messageID" | "sessionID"> & {
        source?: {
          text: {
            start: number
            end: number
            value: string
          }
        }
      })
  )[]
}

export const MAX_HISTORY_ENTRIES = 200

export function parsePromptHistory(text: string) {
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line) as PromptInfo
      } catch {
        return undefined
      }
    })
    .filter((line): line is PromptInfo => line !== undefined)
    .slice(-MAX_HISTORY_ENTRIES)
}

// Bigger than this, an attachment isn't copied into the history file: a few PDFs once made it 35 MB, read
// and rewritten at every start.
const MAX_INLINE = 64 * 1024

/**
 * The entry as it is saved. A large attachment opened from disk is kept as a link to its file; a pasted one
 * has no file, so it is left out together with its "[Image 1]" in the text.
 */
export function savedEntry(entry: PromptInfo): PromptInfo {
  const large = (part: PromptInfo["parts"][number]) =>
    part.type === "file" && part.url.startsWith("data:") && part.url.length > MAX_INLINE
  const location = (part: PromptInfo["parts"][number]) =>
    part.type === "file" && part.source?.type === "file" && path.isAbsolute(part.source.path)
      ? part.source.path
      : undefined
  const dropped = entry.parts.filter((part) => large(part) && !location(part))
  // From the end, so each removal leaves the earlier positions as they were.
  const cuts = dropped
    .flatMap((part) => {
      const text = part.type === "file" ? part.source?.text : undefined
      if (!text || entry.input.slice(text.start, text.end) !== text.value) return []
      return [{ start: text.start, end: text.end + (entry.input[text.end] === " " ? 1 : 0) }]
    })
    .toSorted((a, b) => b.start - a.start)
  const shift = (position: number) =>
    position - cuts.filter((cut) => cut.end <= position).reduce((sum, cut) => sum + cut.end - cut.start, 0)
  const moved = <T extends { start: number; end: number }>(text: T) => ({
    ...text,
    start: shift(text.start),
    end: shift(text.end),
  })
  return {
    ...entry,
    input: cuts.reduce((text, cut) => text.slice(0, cut.start) + text.slice(cut.end), entry.input),
    parts: entry.parts
      .filter((part) => !dropped.includes(part))
      .map((part) => {
        const file = location(part)
        const linked = part.type === "file" && file && large(part) ? { ...part, url: pathToFileURL(file).href } : part
        if (linked.type === "agent") return linked.source ? { ...linked, source: moved(linked.source) } : linked
        if (!linked.source?.text) return linked
        return { ...linked, source: { ...linked.source, text: moved(linked.source.text) } } as typeof linked
      }),
  }
}

export function isDuplicateEntry(previous: PromptInfo | undefined, next: PromptInfo): boolean {
  if (!previous) return false
  return JSON.stringify(previous) === JSON.stringify(next)
}

export const { use: usePromptHistory, provider: PromptHistoryProvider } = createSimpleContext({
  name: "PromptHistory",
  init: () => {
    const paths = useTuiPaths()
    const historyPath = path.join(paths.state, "prompt-history.jsonl")
    onMount(async () => {
      const lines = parsePromptHistory(await readText(historyPath).catch(() => "")).map(savedEntry)
      setStore("history", lines)

      // Rewrite valid retained entries to self-heal corruption and enforce the limit.
      if (lines.length > 0)
        writeText(historyPath, lines.map((line) => JSON.stringify(line)).join("\n") + "\n").catch(() => {})
    })

    const [store, setStore] = createStore({
      index: 0,
      history: [] as PromptInfo[],
    })

    return {
      /** Every saved prompt, oldest first. */
      list() {
        return store.history
      },
      move(direction: 1 | -1, input: string) {
        if (!store.history.length) return undefined
        const current = store.history.at(store.index)
        if (!current) return undefined
        if (current.input !== input && input.length) return
        setStore(
          produce((draft) => {
            const next = store.index + direction
            if (Math.abs(next) > store.history.length) return
            if (next > 0) return
            draft.index = next
          }),
        )
        if (store.index === 0) return { input: "", parts: [] }
        return store.history.at(store.index)
      },
      append(item: PromptInfo) {
        const entry = structuredClone(unwrap(item))
        if (isDuplicateEntry(store.history.at(-1), entry)) {
          setStore("index", 0)
          return
        }
        let trimmed = false
        setStore(
          produce((draft) => {
            draft.history.push(entry)
            if (draft.history.length > MAX_HISTORY_ENTRIES) {
              draft.history = draft.history.slice(-MAX_HISTORY_ENTRIES)
              trimmed = true
            }
            draft.index = 0
          }),
        )

        if (trimmed) {
          writeText(historyPath, store.history.map((line) => JSON.stringify(savedEntry(line))).join("\n") + "\n").catch(() => {})
          return
        }
        appendText(historyPath, JSON.stringify(savedEntry(entry)) + "\n").catch(() => {})
      },
    }
  },
})
