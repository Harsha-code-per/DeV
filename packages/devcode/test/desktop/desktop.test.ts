import { describe, expect, test } from "bun:test"
import { requestRisk } from "@dev-ai/core/command-risk"
import { Desktop } from "../../src/desktop"
import { Guard } from "../../src/desktop/guard"

const browser = { app: "firefox", title: "Inbox - Gmail - Mozilla Firefox" }
const editor = { app: "org.gnome.TextEditor", title: "notes.txt" }
const click = (...texts: string[]) => ({ kind: "click", texts }) as const

describe("desktop", () => {
  test("words close together on a line are one item, placed where they are on the screen", () => {
    const row = (block: number, word: number, left: number, width: number, confidence: number, text: string) =>
      ["5", "1", block, "1", "1", word, left, "40", width, "20", confidence, text].join("\t")
    const table = [
      "level\tpage_num\tblock_num",
      row(1, 1, 20, 60, 96, "Save"),
      row(1, 2, 90, 60, 90, "draft"),
      row(1, 3, 400, 80, 95, "|Discard"),
      // The borders between two buttons keep them apart.
      row(2, 1, 600, 40, 95, "Send"),
      row(2, 2, 644, 4, 95, "||"),
      row(2, 3, 652, 40, 95, "Reply"),
      row(3, 1, 700, 50, 12, "noise"),
    ].join("\n")
    expect(Desktop.parseLines(table, { x: 100, y: 50, width: 800, height: 600 })).toEqual([
      { n: 1, text: "Save draft", area: { x: 110, y: 70, width: 65, height: 10 } },
      { n: 2, text: "Discard", area: { x: 300, y: 70, width: 40, height: 10 } },
      { n: 3, text: "Send", area: { x: 400, y: 70, width: 20, height: 10 } },
      { n: 4, text: "Reply", area: { x: 426, y: 70, width: 20, height: 10 } },
    ])
  })

  test("actions that last ask first, whatever the model calls them", () => {
    expect(Guard.risk(browser, click("Send"))).toContain('presses "Send"')
    expect(Guard.risk(browser, click("Compose", "the button that sends: Send"))).toBeDefined()
    expect(Guard.risk(browser, click("Place order"))).toBeDefined()
    expect(Guard.risk(browser, click("Save draft"))).toBeUndefined()
    expect(Guard.risk(browser, click("Sender details"))).toBeUndefined()
    // Enter sends in a chat or mail window, and only adds a line in an editor.
    expect(Guard.risk(browser, { kind: "type", text: "hi", enter: true })).toBeDefined()
    expect(Guard.risk(browser, { kind: "type", text: "one\ntwo", enter: false })).toBeDefined()
    expect(Guard.risk(browser, { kind: "key", key: "enter" })).toBeDefined()
    expect(Guard.risk(editor, { kind: "key", key: "Enter" })).toBeUndefined()
    expect(Guard.risk(editor, { kind: "key", key: "ctrl + Return" })).toBeDefined()
    // Auto mode hears about it through the same check as shell commands.
    expect(requestRisk({ permission: "desktop", patterns: ["click Send"], metadata: { risk: 'presses "Send"' } })).toBe('presses "Send"')
    expect(requestRisk({ permission: "desktop", patterns: ["click Save"], metadata: {} })).toBeUndefined()
  })

  test("password managers are off limits, and terminals take no typing", () => {
    expect(Guard.refusal({ app: "Bitwarden", title: "Vault" })).toContain("passwords")
    expect(Guard.refusal({ app: "google-chrome", title: "My vault - Bitwarden" })).toContain("passwords")
    expect(Guard.refusal({ app: "foot", title: "~" }, { kind: "type", text: "ls", enter: true })).toContain("shell tool")
    expect(Guard.refusal({ app: "foot", title: "~" })).toBeUndefined()
    expect(Guard.refusal(editor, { kind: "type", text: "x", enter: true })).toBeUndefined()
  })

  test("keys and menu entries are read as people write them", () => {
    expect(Desktop.parseKey("Ctrl+Shift+T")).toEqual({ held: ["ctrl", "shift"], key: "T" })
    expect(Desktop.parseKey("enter")).toEqual({ held: [], key: "Return" })
    expect(() => Desktop.parseKey("ctrl+banana")).toThrow("isn't a key")
    expect(() => Desktop.parseKey("hyper+a")).toThrow("isn't a key")
    expect(Desktop.command('"/opt/My App/app" --new %U --name="x"')).toEqual(["/opt/My App/app", "--new", "--name=\"x\""])
    const entry = "[Desktop Entry]\nName=Files\nName[de]=Dateien\nExec=nautilus --new-window %U\n[Desktop Action new]\nName=New\nExec=other"
    expect(Desktop.parseApp("nautilus", entry)).toEqual({ id: "nautilus", name: "Files", exec: "nautilus --new-window %U" })
    expect(Desktop.parseApp("off", entry.replace("Exec=nautilus", "NoDisplay=true\nExec=nautilus"))).toBeUndefined()
  })
})
