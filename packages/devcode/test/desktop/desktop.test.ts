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
      // So does a field's border, read as part of the word in it.
      row(2, 4, 760, 60, 95, "Subject"),
      row(2, 5, 826, 60, 95, "{Lunch"),
      row(3, 1, 700, 50, 12, "noise"),
    ].join("\n")
    expect(Desktop.parseLines(table, { x: 100, y: 50, width: 800, height: 600 })).toEqual([
      { n: 1, text: "Save draft", area: { x: 110, y: 70, width: 65, height: 10 } },
      { n: 2, text: "Discard", area: { x: 300, y: 70, width: 40, height: 10 } },
      { n: 3, text: "Send", area: { x: 400, y: 70, width: 20, height: 10 } },
      { n: 4, text: "Reply", area: { x: 426, y: 70, width: 20, height: 10 } },
      { n: 5, text: "Subject", area: { x: 480, y: 70, width: 30, height: 10 } },
      { n: 6, text: "Lunch", area: { x: 513, y: 70, width: 30, height: 10 } },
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

  test("password managers, terminals and DeV itself are off limits", () => {
    expect(Guard.refusal({ app: "Bitwarden", title: "Vault" })).toContain("passwords")
    expect(Guard.refusal({ app: "google-chrome", title: "My vault - Bitwarden" })).toContain("passwords")
    expect(Guard.refusal({ app: "foot", title: "~" }, { kind: "type", text: "ls", enter: true })).toContain("shell tool")
    expect(Guard.refusal({ app: "foot", title: "~" }, click("Allow once"))).toContain("shell tool")
    expect(Guard.refusal({ app: "foot", title: "~" })).toBeUndefined()
    // It must not be able to agree to its own questions, in its app or in an editor it was started from.
    expect(Guard.refusal({ app: "DeV", title: "DeV" }, click("Yes"))).toContain("only the person")
    expect(Guard.refusal({ app: "code", title: "main.ts", own: true }, { kind: "key", key: "enter" })).toContain("only the person")
    expect(Guard.refusal({ app: "code", title: "main.ts", own: false }, click("Run"))).toBeUndefined()
    expect(Guard.refusal(editor, { kind: "type", text: "x", enter: true })).toBeUndefined()
  })

  test("a click never lands on DeV's own window lying over another", () => {
    const window = { id: "1", app: "chrome-127.0.0.1__-Default", title: "DeV Assistant", focused: false, visible: true, own: false }
    const area = { x: 100, y: 100, width: 50, height: 50 }
    expect(Guard.refusal(window, click("Allow"))).toContain("only the person")
    expect(Guard.covering([{ ...window, area, floating: true }], { x: 120, y: 120 })).toBeDefined()
    expect(Guard.covering([{ ...window, area, floating: true }], { x: 90, y: 120 })).toBeUndefined()
    expect(Guard.covering([{ ...window, area, floating: false }], { x: 120, y: 120 })).toBeUndefined()
    expect(Guard.covering([{ ...window, title: "Inbox", area, floating: true }], { x: 120, y: 120 })).toBeUndefined()
  })

  test("dark areas are turned light for reading, and light ones stay", () => {
    // 200 wide: the first 160 make one area, the rest another.
    const row = Buffer.concat([Buffer.alloc(160 * 3, 20), Buffer.alloc(40 * 3, 250)])
    const out = Desktop.darkOnLight(Buffer.concat([Buffer.from("P6\n200 2\n255\n"), row, row]))
    const pixels = out.subarray(out.length - row.length)
    expect([pixels[0], pixels[159 * 3], pixels[160 * 3], pixels.at(-1)]).toEqual([235, 235, 250, 250])
    expect(Desktop.darkOnLight(Buffer.from("not a picture")).toString()).toBe("not a picture")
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
