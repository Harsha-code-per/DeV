export * as Desktop from "."

// Seeing and using the programs open on this computer: which windows there are, the text on one with where
// each piece is, and the mouse and keyboard. Text is read from a picture of the window on this computer, so it
// works for any program and with models that can't see images.
// ponytail: Linux with Hyprland or Sway. X11, GNOME, KDE, macOS and Windows each need their own windows(),
// focus() and gesture(); everything above those is shared.
import { spawn } from "child_process"
import { existsSync, readFileSync } from "fs"
import fs from "fs/promises"
import path from "path"
import { setTimeout as sleep } from "node:timers/promises"
import { Global } from "@dev-ai/core/global"
import { Hash } from "@dev-ai/core/util/hash"
import { which } from "@dev-ai/core/util/which"
import { Process } from "@/util/process"
import { Pointer } from "./pointer"

export type Window = {
  id: string
  app: string
  title: string
  area: Pointer.Area
  focused: boolean
  /** On a screen now, not on a workspace that isn't shown. */
  visible: boolean
  /** DeV runs in it: the terminal, editor or app that shows DeV's own questions. */
  own: boolean
  floating: boolean
}

export type Line = { n: number; text: string; area: Pointer.Area }

/** What a window showed when it was read. Areas are in the desktop's own coordinates. */
export type Reading = { window: Window; lines: Line[] }

// Tesseract's small English data (Apache-2.0), pinned by checksum. Distributions often leave it out.
const LANGUAGE = {
  url: "https://github.com/tesseract-ocr/tessdata_fast/raw/4.1.0/eng.traineddata",
  sha256: "7d4322bd2a7749724879683fc3912cb542f19906c83bcc1a52132556427170b2",
}
const PROGRAMS = { grim: "takes the picture", tesseract: "reads its text", wtype: "types" }
// Interface text is small; at twice its size far more of it is read correctly.
const SCALE = 2
const MIN_CONFIDENCE = 40
const OPEN_WAIT_MS = 10_000
// wtype plugs in a new keyboard each time; programs miss a key pressed before they have noticed it.
const KEYBOARD_MS = "100"

const kind = () =>
  process.env.HYPRLAND_INSTANCE_SIGNATURE ? "hyprland" : process.env.SWAYSOCK ? "sway" : undefined

/** A desktop DeV knows how to use, even if a program it needs is still to be installed. */
export function supported() {
  return kind() !== undefined
}

/** Why DeV can't use this desktop, or nothing when it can. */
export function problem() {
  if (!supported()) return "DeV can use Hyprland and Sway desktops on Linux so far, and this isn't one of them."
  const missing = Object.entries(PROGRAMS).filter(([name]) => !which(name))
  if (missing.length === 0) return undefined
  return `Install ${missing.map(([name, use]) => `${name} (${use})`).join(", ")} with your package manager, then try again.`
}

export async function windows(): Promise<Window[]> {
  if (kind() === "hyprland") {
    const [clients, monitors, active] = await Promise.all([
      hyprctl<any[]>("clients"),
      hyprctl<any[]>("monitors"),
      hyprctl<any>("activewindow"),
    ])
    const shown = new Set(monitors.flatMap((item) => [item.activeWorkspace?.id, item.specialWorkspace?.id]))
    return clients
      .filter((item) => item.mapped && !item.hidden)
      .toSorted((a, b) => a.focusHistoryID - b.focusHistoryID)
      .map((item) => ({
        id: item.address,
        app: item.class,
        title: item.title,
        area: { x: item.at[0], y: item.at[1], width: item.size[0], height: item.size[1] },
        focused: item.address === active?.address,
        visible: shown.has(item.workspace?.id),
        own: ancestors().has(item.pid),
        floating: item.floating,
      }))
  }
  const list: Window[] = []
  const walk = (node: any) => {
    if (node.pid && (node.app_id || node.window_properties))
      list.push({
        id: String(node.id),
        app: node.app_id ?? node.window_properties?.class ?? "",
        title: node.name ?? "",
        area: { ...node.rect },
        focused: node.focused,
        visible: node.visible,
        own: ancestors().has(node.pid),
        floating: node.type === "floating_con",
      })
    ;[...(node.nodes ?? []), ...(node.floating_nodes ?? [])].forEach(walk)
  }
  walk(JSON.parse((await run(["swaymsg", "-t", "get_tree", "-r"])).toString()))
  return list.toSorted((a, b) => Number(b.focused) - Number(a.focused))
}

/** This process and those it was started by, which include the program whose window DeV is in. */
function ancestors() {
  const found = new Set<number>()
  for (let pid = process.pid; pid > 1 && !found.has(pid); ) {
    found.add(pid)
    try {
      // "pid (name) state parent …", where the name can hold spaces and brackets.
      pid = Number(readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").at(-1)!.split(" ")[1])
    } catch {
      break
    }
  }
  return found
}

/** All screens together. */
async function bounds(): Promise<Pointer.Area> {
  const areas: Pointer.Area[] =
    kind() === "hyprland"
      ? (await hyprctl<any[]>("monitors")).map((item) => {
          const turned = item.transform % 2 === 1
          const [width, height] = [item.width / item.scale, item.height / item.scale]
          return { x: item.x, y: item.y, width: turned ? height : width, height: turned ? width : height }
        })
      : JSON.parse((await run(["swaymsg", "-t", "get_outputs", "-r"])).toString())
          .filter((item: any) => item.active)
          .map((item: any) => item.rect)
  const [x, y] = [Math.min(...areas.map((item) => item.x)), Math.min(...areas.map((item) => item.y))]
  return {
    x,
    y,
    width: Math.round(Math.max(...areas.map((item) => item.x + item.width)) - x),
    height: Math.round(Math.max(...areas.map((item) => item.y + item.height)) - y),
  }
}

/** Brings a window to the front and returns it as it is then. */
export async function focus(window: Window): Promise<Window> {
  if (kind() === "hyprland") {
    // Lua is how newer versions take commands; older ones know only the second form.
    const out = await run(["hyprctl", "dispatch", `hl.dsp.focus({window='address:${window.id}'})`])
    if (out.toString().trim() !== "ok") await run(["hyprctl", "dispatch", "focuswindow", `address:${window.id}`])
  }
  if (kind() === "sway") await run(["swaymsg", `[con_id=${window.id}] focus`])
  const now = await until(async () => {
    const found = (await windows()).find((item) => item.id === window.id)
    return found?.focused && found.visible ? found : undefined
  }, 1_500)
  if (!now) throw new Error(`Couldn't bring "${window.title}" to the front. It may have been closed.`)
  // Let it finish moving or drawing.
  await sleep(150)
  return now
}

/** Puts a window in the bottom right corner, above the others and on every workspace. */
export async function dock(window: Window, size: { width: number; height: number }) {
  const screen = await bounds()
  const gap = 24
  const [x, y] = [screen.x + screen.width - size.width - gap, screen.y + screen.height - size.height - gap]
  if (kind() === "sway")
    await run([
      "swaymsg",
      `[con_id=${window.id}] floating enable, sticky enable, resize set ${size.width} ${size.height}, move absolute position ${x} ${y}`,
    ])
  if (kind() !== "hyprland") return
  const at = `window = 'address:${window.id}'`
  for (const dispatch of [
    `hl.dsp.window.float({ action = 'on', ${at} })`,
    `hl.dsp.window.resize({ x = ${size.width}, y = ${size.height}, relative = false, ${at} })`,
    `hl.dsp.window.move({ x = ${x}, y = ${y}, relative = false, ${at} })`,
    `hl.dsp.window.pin({ action = 'on', ${at} })`,
  ])
    await run(["hyprctl", "dispatch", dispatch])
}

export type App = { id: string; name: string; exec: string }

/** Programs installed with an entry in the desktop's menu. */
export async function apps(): Promise<App[]> {
  const roots = [
    process.env.XDG_DATA_HOME || path.join(Global.Path.home, ".local", "share"),
    ...(process.env.XDG_DATA_DIRS || "/usr/local/share:/usr/share").split(":"),
    "/var/lib/flatpak/exports/share",
  ]
  const found = await Promise.all(
    roots.map(async (root) => {
      const dir = path.join(root, "applications")
      const files = await fs.readdir(dir).catch(() => [])
      return Promise.all(
        files
          .filter((file) => file.endsWith(".desktop"))
          .map(async (file) => parseApp(file.slice(0, -".desktop".length), await fs.readFile(path.join(dir, file), "utf8").catch(() => ""))),
      )
    }),
  )
  // The person's own entry for a program replaces the system's.
  const byID = new Map<string, App>()
  for (const app of found.flat()) if (app && !byID.has(app.id)) byID.set(app.id, app)
  return [...byID.values()].toSorted((a, b) => a.name.localeCompare(b.name))
}

export function parseApp(id: string, text: string): App | undefined {
  const section = text.split(/^\[/m).find((part) => part.startsWith("Desktop Entry]")) ?? ""
  const value = (key: string) => section.match(new RegExp(`^${key}\\s*=\\s*(.*)$`, "m"))?.[1]?.trim()
  const [name, exec] = [value("Name"), value("Exec")]
  if (!name || !exec || value("NoDisplay") === "true" || value("Hidden") === "true" || value("Terminal") === "true")
    return undefined
  return { id, name, exec }
}

/** The program and arguments in a menu entry, without its placeholders for files. */
export function command(exec: string) {
  return [...exec.matchAll(/"((?:[^"\\]|\\.)*)"|(\S+)/g)]
    .map((match) => (match[1] !== undefined ? match[1].replace(/\\(.)/g, "$1") : match[2]!))
    .filter((part) => !/^%[a-zA-Z]$/.test(part))
}

/** Starts a program from the menu, or a web address in the person's browser, and waits for its window. */
export async function open(what: { app: App } | { url: string }) {
  const before = new Map((await windows()).map((item) => [item.id, item.title]))
  const [program, ...args] = "url" in what ? ["xdg-open", what.url] : command(what.app.exec)
  const child = spawn(program!, args, { detached: true, stdio: "ignore", cwd: Global.Path.home })
  const failed = new Promise<never>((_, reject) => child.once("error", reject))
  child.unref()
  // A browser that is already open shows a new address in a window it has.
  return Promise.race([
    failed,
    until(async () => (await windows()).find((item) => before.get(item.id) !== item.title && (item.focused || !before.has(item.id))), OPEN_WAIT_MS),
  ])
}

/** The text in a window, and where it is. The window has to be on screen. */
export async function read(window: Window): Promise<Reading> {
  const [picture, language] = await Promise.all([capture(window.area), languageArgs()])
  const out = await run(
    // Method 2 judges each spot by its surroundings. The usual one judges the whole picture at once, and lost every
    // button on a light page.
    ["tesseract", "-", "-", ...language, "--psm", "11", "-c", "thresholding_method=2", "-c", "tessedit_create_tsv=1"],
    // One thread is faster than several here (0.66 s against 0.81 s for a full screen).
    { input: darkOnLight(picture), env: { ...process.env, OMP_THREAD_LIMIT: "1" } },
  )
  return { window, lines: parseLines(out.toString(), window.area) }
}

/** A picture of part of the screen, as PNG when it is for a model to look at. */
export async function capture(area: Pointer.Area, type: "ppm" | "png" = "ppm") {
  const scale = type === "ppm" ? SCALE : 1
  return run(["grim", "-t", type, "-s", String(scale), "-g", `${area.x},${area.y} ${area.width}x${area.height}`, "-"])
}

const TILE = 160

/**
 * Turns dark areas of a picture (PPM) light, in place. Reading needs dark letters on a light ground, and one window
 * often has both a dark sidebar and a light page. With this and the method above, a page of fields, buttons and
 * text went from 65 to 145 words right of 148.
 */
export function darkOnLight(picture: Buffer) {
  const head = picture.toString("latin1", 0, 40).match(/^P6\s+(\d+)\s+(\d+)\s+255\s/)
  if (!head) return picture
  const [width, height, start] = [Number(head[1]), Number(head[2]), head[0].length]
  for (let top = 0; top < height; top += TILE)
    for (let left = 0; left < width; left += TILE) {
      const [right, bottom] = [Math.min(width, left + TILE), Math.min(height, top + TILE)]
      const at = (x: number, y: number) => start + (y * width + x) * 3
      let dark = 0
      for (let y = top; y < bottom; y++)
        for (let i = at(left, y); i < at(right, y); i += 3)
          if (picture[i]! + picture[i + 1]! + picture[i + 2]! < 384) dark++
      if (dark * 2 < (right - left) * (bottom - top)) continue
      for (let y = top; y < bottom; y++) for (let i = at(left, y); i < at(right, y); i++) picture[i] = 255 - picture[i]!
    }
  return picture
}

// The border of a button or field, read as a letter. What is on either side of it belongs to different things.
const EDGE = /^[|[\]{}¦‖]/

/** Tesseract's table of words as phrases: words on one line that sit close together. */
export function parseLines(table: string, area: Pointer.Area): Line[] {
  type Word = { line: string; text: string; left: number; top: number; right: number; bottom: number }
  const words = table.split("\n").flatMap((row): Word[] => {
    const cells = row.split("\t")
    const text = cells[11]?.trim()
    if (cells[0] !== "5" || !text || Number(cells[10]) < MIN_CONFIDENCE) return []
    const [left, top, width, height] = cells.slice(6, 10).map((cell) => Number(cell) / SCALE) as [number, number, number, number]
    return [{ line: cells.slice(1, 5).join("."), text, left, top, right: left + width, bottom: top + height }]
  })
  const phrases = words.reduce<Word[]>((list, word) => {
    const last = list.at(-1)
    const near = last && !/[|[\]{}¦‖]$/.test(last.text) && !EDGE.test(word.text) && last.line === word.line && word.left - last.right < Math.max(8, (last.bottom - last.top) * 0.9)
    if (!near) return [...list, word]
    list[list.length - 1] = {
      ...last,
      text: `${last.text} ${word.text}`,
      right: Math.max(last.right, word.right),
      top: Math.min(last.top, word.top),
      bottom: Math.max(last.bottom, word.bottom),
    }
    return list
  }, [])
  return phrases
    // Borders and icons come out as stray marks.
    .filter((item) => /[\p{L}\p{N}]/u.test(item.text) && (item.text.length > 1 || /[\p{N}xX]/u.test(item.text)))
    .toSorted((a, b) => (Math.abs(a.top - b.top) > 6 ? a.top - b.top : a.left - b.left))
    .map((item, index) => ({
      n: index + 1,
      text: item.text.replace(/^[|[\]{}¦‖]+\s*|\s*[|[\]{}¦‖]+$/g, ""),
      area: {
        x: Math.round(area.x + item.left),
        y: Math.round(area.y + item.top),
        width: Math.round(item.right - item.left),
        height: Math.round(item.bottom - item.top),
      },
    }))
}

export async function click(point: { x: number; y: number }, options: { button?: Pointer.Button; clicks?: number } = {}) {
  await Pointer.gesture({ ...point, desktop: await bounds(), button: options.button, clicks: options.clicks ?? 1 })
}

export async function scroll(window: Window, notches: number) {
  await Pointer.gesture({ ...center(window.area), desktop: await bounds(), scroll: notches })
}

export async function type(text: string) {
  // The failure must not repeat the text, which may be private, in an error or a log.
  const result = await Process.run(["wtype", "-s", KEYBOARD_MS, "--", text], { nothrow: true, abort: AbortSignal.timeout(60_000) })
  if (result.code !== 0) throw new Error(`Typing failed: ${result.stderr.toString().trim() || `code ${result.code}`}`)
}

const MODIFIERS: Record<string, string> = { ctrl: "ctrl", control: "ctrl", shift: "shift", alt: "alt", super: "logo", meta: "logo", cmd: "logo" }
const KEYS: Record<string, string> = {
  enter: "Return",
  return: "Return",
  esc: "Escape",
  escape: "Escape",
  tab: "Tab",
  space: "space",
  backspace: "BackSpace",
  delete: "Delete",
  up: "Up",
  down: "Down",
  left: "Left",
  right: "Right",
  home: "Home",
  end: "End",
  pageup: "Prior",
  pagedown: "Next",
}

/** "ctrl+shift+t" as the keys to hold and the one to press. */
export function parseKey(combination: string) {
  const parts = combination.split("+").map((part) => part.trim())
  const name = parts.pop() ?? ""
  const held = parts.flatMap((part) => MODIFIERS[part.toLowerCase()] ?? [])
  const key = KEYS[name.toLowerCase()] ?? (/^(f([1-9]|1[0-2])|.)$/iu.test(name) ? (name.length > 1 ? name.toUpperCase() : name) : undefined)
  if (!key || held.length < parts.length) throw new Error(`"${combination}" isn't a key. Write it like enter, ctrl+t or alt+left.`)
  return { held, key }
}

export async function press(combination: string) {
  const { held, key } = parseKey(combination)
  await run(["wtype", "-s", KEYBOARD_MS, ...held.flatMap((item) => ["-M", item]), "-k", key, ...held.toReversed().flatMap((item) => ["-m", item])])
}

/**
 * The person and DeV share one mouse, so DeV waits while the person is moving it, and gives up when they are
 * clearly busy. Only Hyprland says where the pointer is.
 */
export async function wait(signal?: AbortSignal, limit = 20_000) {
  if (kind() !== "hyprland") return true
  const position = async () => (await run(["hyprctl", "cursorpos"])).toString().trim()
  const end = Date.now() + limit
  const state = { at: await position(), still: 0 }
  // Two quick looks are enough when nothing moves; after a movement it waits for a second and a half of rest.
  let needed = 1
  while (state.still < needed) {
    if (signal?.aborted) return false
    if (Date.now() > end) return false
    await sleep(120)
    const next = await position()
    if (next !== state.at) needed = 12
    state.still = next === state.at ? state.still + 1 : 0
    state.at = next
  }
  return true
}

export function center(area: Pointer.Area) {
  return { x: Math.round(area.x + area.width / 2), y: Math.round(area.y + area.height / 2) }
}

async function languageArgs() {
  const listed = (await run(["tesseract", "--list-langs"])).toString().split("\n")
  if (listed.includes("eng")) return ["-l", "eng"]
  const dir = path.join(Global.Path.cache, "desktop")
  const file = path.join(dir, "eng.traineddata")
  if (!existsSync(file)) {
    const response = await fetch(LANGUAGE.url, { signal: AbortSignal.timeout(60_000) })
    if (!response.ok) throw new Error(`Couldn't download the English reading data (${response.status})`)
    const data = Buffer.from(await response.arrayBuffer())
    if (Hash.sha256(data) !== LANGUAGE.sha256)
      throw new Error("The English reading data didn't match its checksum, so it wasn't used")
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(`${file}.${process.pid}`, data)
    await fs.rename(`${file}.${process.pid}`, file)
  }
  return ["--tessdata-dir", dir, "-l", "eng"]
}

async function until<T>(look: () => Promise<T | undefined>, limit: number) {
  const end = Date.now() + limit
  while (Date.now() < end) {
    const found = await look()
    if (found) return found
    await sleep(100)
  }
  return undefined
}

async function hyprctl<T>(what: string): Promise<T> {
  return JSON.parse((await run(["hyprctl", "-j", what])).toString() || "{}")
}

async function run(command: string[], options: { input?: Buffer; env?: NodeJS.ProcessEnv } = {}) {
  return (await Process.run(command, { ...options, abort: AbortSignal.timeout(30_000) })).stdout
}
