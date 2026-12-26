import fs from "fs/promises"
import path from "path"
import { setTimeout as sleep } from "node:timers/promises"
import { Effect, Schema } from "effect"
import { Global } from "@dev-ai/core/global"
import { Desktop } from "@/desktop"
import { Guard } from "@/desktop/guard"
import { Untrusted } from "@/util/untrusted"
import * as Tool from "./tool"
import DESCRIPTION from "./desktop.txt"

const MAX_LINES = 220
const SETTLE_MS = 500
// An item further than this from where it was read is another one with the same words.
const MOVED_PX = 60

export const Parameters = Schema.Struct({
  action: Schema.Literals(["windows", "open", "read", "click", "type", "key", "scroll"]).annotate({ description: "What to do" }),
  window: Schema.optional(Schema.String).annotate({
    description: "The window to use, by its id or part of its name (default: the one used last, else the one in front)",
  }),
  name: Schema.optional(Schema.String).annotate({ description: 'open: a program ("Files", "Spotify") or an http(s) address' }),
  target: Schema.optional(Schema.Int).annotate({ description: "click, type: the number of an item from the newest reading" }),
  x: Schema.optional(Schema.Number).annotate({ description: "click, type: pixels from the window's left edge, when there is no item to name" }),
  y: Schema.optional(Schema.Number).annotate({ description: "click, type: pixels from the window's top edge" }),
  what: Schema.optional(Schema.String).annotate({ description: 'click by x and y: what is there, e.g. "the paper plane that sends"' }),
  button: Schema.optional(Schema.Literals(["left", "right", "middle"])).annotate({ description: "click: default left" }),
  double: Schema.optional(Schema.Boolean).annotate({ description: "click: click twice" }),
  text: Schema.optional(Schema.String).annotate({ description: "type: the text" }),
  clear: Schema.optional(Schema.Boolean).annotate({ description: "type: replace what the field holds" }),
  enter: Schema.optional(Schema.Boolean).annotate({ description: "type: press Enter afterwards" }),
  key: Schema.optional(Schema.String).annotate({ description: "key: such as enter, esc, ctrl+l, alt+left" }),
  by: Schema.optional(Schema.Int).annotate({ description: "scroll: notches, down positive and up negative (default 5)" }),
  image: Schema.optional(Schema.Boolean).annotate({
    description: "read: also attach a picture. Only when the layout matters and you can see images",
  }),
})
type Params = Schema.Schema.Type<typeof Parameters>

// What each session read last, which its numbers refer to.
const readings = new Map<string, Desktop.Reading>()

export const DesktopTool = Tool.define(
  "desktop",
  Effect.succeed({
    description: DESCRIPTION,
    parameters: Parameters,
    execute: (params: Params, ctx: Tool.Context) =>
      Effect.gen(function* () {
        const problem = Desktop.problem()
        if (problem) throw new Error(problem)

        /** Asks the person when the action sends, buys, deletes or the like; otherwise the usual permission rules apply. */
        const allow = (pattern: string, risk: string | undefined) =>
          ctx.ask({
            permission: "desktop",
            patterns: [pattern],
            // A lasting action is agreed to each time: "always" for one Send button would cover every other.
            always: risk ? [] : ["*"],
            metadata: { action: params.action, ...(risk ? { risk } : {}) },
            sandbox: risk ? "risky" : undefined,
          })

        if (params.action === "windows") {
          yield* allow("windows", undefined)
          const list = yield* Effect.promise(() => Desktop.windows())
          return {
            title: `${list.length} windows`,
            output: Untrusted.wrap("open windows", list.map(describe).join("\n") || "No windows are open."),
            metadata: {},
          }
        }

        if (params.action === "open") {
          const what = yield* Effect.promise(() => findApp(params.name))
          yield* allow(`open ${"url" in what ? what.url : what.app.name}`, undefined)
          const window = yield* Effect.promise(() => Desktop.open(what))
          yield* Effect.promise(() => log(ctx.sessionID, "open", params.name ?? ""))
          if (!window)
            return { title: `Opened ${params.name}`, output: "It started, but no new window appeared yet. Look with \"windows\".", metadata: {} }
          return yield* show(ctx, window, `Opened ${params.name}`)
        }

        const last = readings.get(ctx.sessionID)
        const found = yield* Effect.promise(() => pick(params.window, last?.window))
        const action = toAction(params, last)
        const refused = Guard.refusal(found, action)
        if (refused) throw new Error(`DeV won't use ${Guard.name(found)}. ${refused}`)

        if (params.action === "read") {
          yield* allow(`read ${found.app}`, undefined)
          return yield* show(ctx, found, `Read ${Guard.name(found)}`, params.image)
        }

        const point = pointOf(params, last, found)
        const label = params.action === "click" ? `click ${action?.kind === "click" ? (action.texts[0] ?? "") : ""}`.trim() : params.action
        yield* allow(`${label} in ${found.app}`, action && Guard.risk(found, action))

        // The person may have used the computer while being asked or while the model was thinking.
        if (!(yield* Effect.promise(() => Desktop.wait(ctx.abort))))
          throw new Error("The person is using the mouse, so nothing was done. Ask them whether to go on.")
        const window = yield* Effect.promise(() => Desktop.focus(found))
        // A window that moved since it was read takes its items with it.
        const at = point && { x: point.x + window.area.x - found.area.x, y: point.y + window.area.y - found.area.y }
        const place = at && params.target !== undefined ? yield* Effect.promise(() => locate(last!, params.target!, window)) : at
        if (place && Guard.covering(yield* Effect.promise(() => Desktop.windows()), place))
          throw new Error("DeV's own window is over that spot. Scroll so that it moves, or ask the person to do this step.")
        if (ctx.abort.aborted) throw new Error("Stopped")
        yield* Effect.promise(() => perform(params, window, place))
        yield* Effect.promise(() => log(ctx.sessionID, params.action, `${label} in ${window.title}`))
        yield* Effect.sleep(SETTLE_MS)
        // A click can close the window or open another; what is in front then is what matters.
        const list = yield* Effect.promise(() => Desktop.windows())
        const now = list.find((item) => item.focused) ?? list.find((item) => item.id === window.id)
        const pressed = action?.kind === "click" && action.texts[0] ? ` "${action.texts[0].slice(0, 40)}"` : ""
        const verb = { click: `Clicked${pressed}`, type: "Typed", key: `Pressed ${params.key}`, scroll: "Scrolled" }[params.action]
        const done = `${verb} in ${Guard.name(window)}`
        if (!now || Guard.refusal(now)) return { title: done, output: `${done}. The window closed or can't be read.`, metadata: {} }
        return yield* show(ctx, now, done)
      }),
  }),
)

const show = Effect.fnUntraced(function* (ctx: Tool.Context, window: Desktop.Window, title: string, image = false) {
  const reading = yield* Effect.promise(async () => {
    const read = await Desktop.read(window.focused && window.visible ? window : await Desktop.focus(window))
    // DeV's own window can lie over this one; its words are not this window's.
    const list = (await Desktop.windows()).filter((item) => item.id !== window.id)
    return { ...read, lines: read.lines.filter((line) => !Guard.covering(list, Desktop.center(line.area))) }
  })
  readings.set(ctx.sessionID, reading)
  const { area } = reading.window
  const lines = reading.lines
    .slice(0, MAX_LINES)
    .map((line) => `${line.n} ${line.text} (${line.area.x - area.x},${line.area.y - area.y} ${line.area.width}x${line.area.height})`)
  const more = reading.lines.length > MAX_LINES ? `\n…and ${reading.lines.length - MAX_LINES} more; scroll or read again later.` : ""
  const picture = image ? yield* Effect.promise(() => Desktop.capture(area, "png")) : undefined
  return {
    title,
    output: Untrusted.wrap(
      `window ${reading.window.title}`,
      `${describe(reading.window)}\nItems (x,y widthxheight from its top left):\n${lines.join("\n") || "No text found."}${more}`,
    ),
    metadata: {},
    ...(picture
      ? { attachments: [{ type: "file" as const, mime: "image/png", url: `data:image/png;base64,${picture.toString("base64")}` }] }
      : {}),
  }
})

function describe(window: Desktop.Window) {
  const state = window.focused ? "in front" : window.visible ? "on screen" : "on another workspace"
  return `[${window.id}] ${window.app}: ${window.title} (${window.area.width}x${window.area.height}, ${state})`
}

async function findApp(name: string | undefined): Promise<{ app: Desktop.App } | { url: string }> {
  if (!name?.trim()) throw new Error("Say what to open in `name`")
  const wanted = name.trim()
  if (/^https?:\/\//i.test(wanted)) return { url: new URL(wanted).href }
  const apps = await Desktop.apps()
  const lower = wanted.toLowerCase()
  const app =
    apps.find((item) => item.name.toLowerCase() === lower || item.id.toLowerCase() === lower) ??
    apps.find((item) => item.name.toLowerCase().startsWith(lower)) ??
    apps.find((item) => `${item.name} ${item.id}`.toLowerCase().includes(lower))
  if (app) return { app }
  throw new Error(`No program called "${wanted}". Installed: ${apps.map((item) => item.name).join(", ")}`)
}

async function pick(wanted: string | undefined, last: Desktop.Window | undefined) {
  const list = await Desktop.windows()
  if (!wanted) {
    const found = list.find((item) => item.id === last?.id) ?? list.find((item) => item.focused) ?? list[0]
    if (found) return found
    throw new Error("No windows are open. Use \"open\" first.")
  }
  const lower = wanted.toLowerCase()
  const found = list.find((item) => item.id === wanted) ?? list.find((item) => `${item.title} ${item.app}`.toLowerCase().includes(lower))
  if (found) return found
  throw new Error(`No window matches "${wanted}". Open: ${list.map((item) => `[${item.id}] ${item.title}`).join("; ")}`)
}

function item(reading: Desktop.Reading | undefined, target: number) {
  const line = reading?.lines.find((entry) => entry.n === target)
  if (line) return line
  throw new Error(reading ? `There is no item ${target}. The newest reading has 1 to ${reading.lines.length}.` : "Read the window first.")
}

function toAction(params: Params, last: Desktop.Reading | undefined): Guard.Action | undefined {
  if (params.action === "click") {
    const read = params.target !== undefined ? [item(last, params.target).text] : textAt(params, last)
    return { kind: "click", texts: [...read, ...(params.what ? [params.what] : [])] }
  }
  if (params.action === "type") {
    if (!params.text && !params.clear) throw new Error("Give the `text` to type")
    return { kind: "type", text: params.text ?? "", enter: params.enter === true }
  }
  if (params.action !== "key") return undefined
  if (!params.key) throw new Error("Give the `key` to press")
  Desktop.parseKey(params.key)
  return { kind: "key", key: params.key }
}

/** What the reading shows where the click would land, so a button is judged by its own label. */
function textAt(params: Params, last: Desktop.Reading | undefined) {
  if (!last || params.x === undefined || params.y === undefined) return []
  const [x, y] = [last.window.area.x + params.x, last.window.area.y + params.y]
  // A button is larger than the words on it.
  const margin = 14
  return last.lines
    .filter(
      ({ area }) =>
        x >= area.x - margin && x <= area.x + area.width + margin && y >= area.y - margin && y <= area.y + area.height + margin,
    )
    .map((line) => line.text)
}

function pointOf(params: Params, last: Desktop.Reading | undefined, window: Desktop.Window) {
  if (params.action !== "click" && params.action !== "type") return undefined
  if (params.target !== undefined) {
    const line = item(last, params.target)
    if (last!.window.id !== window.id) throw new Error(`Item ${params.target} is in another window. Read this one first.`)
    const from = last!.window.area
    const at = Desktop.center(line.area)
    return { x: at.x + window.area.x - from.x, y: at.y + window.area.y - from.y }
  }
  if (params.x !== undefined && params.y !== undefined) {
    if (params.x < 0 || params.y < 0 || params.x > window.area.width || params.y > window.area.height)
      throw new Error(`${params.x},${params.y} is outside the window, which is ${window.area.width}x${window.area.height}.`)
    return { x: window.area.x + params.x, y: window.area.y + params.y }
  }
  if (params.action === "click") throw new Error("Say where to click: `target`, or `x` and `y`")
  return undefined
}

/** Where an item is now. Pages change while a model thinks, and clicking where a button used to be could press another. */
async function locate(last: Desktop.Reading, target: number, window: Desktop.Window) {
  const line = item(last, target)
  const from = Desktop.center(line.area)
  const expected = { x: from.x + window.area.x - last.window.area.x, y: from.y + window.area.y - last.window.area.y }
  const distance = (entry: Desktop.Line) => {
    const at = Desktop.center(entry.area)
    return Math.hypot(at.x - expected.x, at.y - expected.y)
  }
  const now = (await Desktop.read(window)).lines
    .filter((entry) => entry.text === line.text && distance(entry) < MOVED_PX)
    .toSorted((a, b) => distance(a) - distance(b))[0]
  if (now) return Desktop.center(now.area)
  throw new Error(`The window changed: "${line.text}" is no longer there. Read it again.`)
}

async function perform(params: Params, window: Desktop.Window, at: { x: number; y: number } | undefined) {
  if (params.action === "scroll") return Desktop.scroll(window, Math.max(-50, Math.min(50, params.by ?? 5)))
  if (params.action === "key") return Desktop.press(params.key!)
  if (params.action === "click") return Desktop.click(at!, { button: params.button, clicks: params.double ? 2 : 1 })
  if (at) {
    await Desktop.click(at)
    await sleep(150)
  }
  if (params.clear) {
    await Desktop.press("ctrl+a")
    await Desktop.press("backspace")
  }
  if (params.text) await Desktop.type(params.text)
  if (params.enter) await Desktop.press("enter")
}

/** A local record of what was done on the desktop, never of what was typed. */
async function log(session: string, action: string, what: string) {
  const file = path.join(Global.Path.state, "desktop.jsonl")
  await fs.appendFile(file, JSON.stringify({ time: new Date().toISOString(), session, action, what }) + "\n", { mode: 0o600 })
}
