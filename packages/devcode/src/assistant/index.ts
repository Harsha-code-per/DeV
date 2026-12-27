export * as Assistant from "."

// The assistant's own window: a small page this process serves to one browser window, without tabs or an address
// bar. The person talks or types there, sees each step, and answers its questions. It needs nothing installed
// beyond DeV and a browser, and holds no memory when it is closed.
import { randomBytes } from "crypto"
import { existsSync, rmSync } from "fs"
import path from "path"
import { Global } from "@dev-ai/core/global"
import { openUrl } from "@dev-ai/core/open"
import { which } from "@dev-ai/core/util/which"
import { createDevcodeClient, type GlobalEvent, type ToolPart } from "@dev-ai/sdk/v2"
import { Speech } from "@dev-ai/tui/speech"
import { Voice } from "@dev-ai/tui/voice"
import { Desktop } from "@/desktop"
import { Guard } from "@/desktop/guard"
import { ServerAuth } from "@/server/auth"
import { PAGE } from "./page"

const SIZE = { width: 400, height: 520 }
const OPEN_MS = 45_000
// Long enough for a reload, which leaves for a moment and comes back.
const GONE_MS = 3_000

/** What the page is told. Everything but the passing states is kept, for a page that is loaded again. */
export type Update =
  | { type: "you" | "error"; text: string }
  | { type: "say"; id: string; text: string }
  | { type: "step"; id: string; text: string; state: "running" | "done" | "failed" }
  | { type: "ask"; id: string; text: string }
  | { type: "answered"; id: string }
  | { type: "working"; on: boolean; note?: string }
  | { type: "voice"; state: "off" | "starting" | "listening" | "writing" | "missing" | "installing"; text?: string; level?: number }
  | { type: "speech"; state: "off" | "installing" | "on"; text?: string }

const PASSING = new Set(["working", "voice", "speech"])

// What another `devcode assistant` may tell the open window. It can't carry a task or an answer: anything running
// as the person, the assistant's own commands included, can reach it.
const SIGNALS = ["show", "listen", "done", "stop"] as const
export type Signal = (typeof SIGNALS)[number]

const socket = () => path.join(process.env.XDG_RUNTIME_DIR || Global.Path.state, "dev-assistant.sock")

/** Tells the open window something. False when there is none. */
export async function signal(name: Signal) {
  if (!existsSync(socket())) return false
  return fetch(`http://assistant/${name}`, { unix: socket(), method: "POST", signal: AbortSignal.timeout(2_000) }).then(
    (response) => response.ok,
    () => false,
  )
}

/** Opens the window and stays until it is closed. */
export async function window(input: { task?: string; model?: string; listen?: boolean }) {
  const { Server } = await import("@/server/server")
  const sdk = createDevcodeClient({
    baseUrl: "http://devcode.internal",
    directory: Global.Path.home,
    fetch: (async (request: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(new Request(request, init).headers)
      const auth = ServerAuth.header()
      if (auth) headers.set("Authorization", auth)
      return Server.Default().app.fetch(new Request(new Request(request, init), { headers }))
    }) as typeof fetch,
  })
  const created = await sdk.session.create({
    agent: "assistant",
    // The page has one box to answer in, so it asks in plain words.
    permission: [{ permission: "question", action: "deny", pattern: "*" }],
  })
  if (!created.data) throw new Error("DeV couldn't start a session for the assistant")
  const sessionID = created.data.id
  const [providerID, ...modelID] = input.model?.split("/") ?? []

  const kept: Update[] = []
  const latest = new Map<string, Update>()
  const pages = new Set<(update: Update) => void>()
  const tell = (update: Update) => {
    if (PASSING.has(update.type)) latest.set(update.type, update)
    else kept.push(update)
    pages.forEach((page) => page(update))
    if (update.type === "say") speech.say(update.text)
    if (update.type === "ask") speech.say(`${update.text} Should I?`)
  }
  const speech = await aloud(tell)

  const submit = async (text: string) => {
    if (!text.trim()) return
    speech.quiet()
    tell({ type: "you", text: text.trim() })
    tell({ type: "working", on: true })
    const result = await sdk.session.promptAsync({
      sessionID,
      agent: "assistant",
      ...(providerID && modelID.length ? { model: { providerID, modelID: modelID.join("/") } } : {}),
      parts: [{ type: "text", text: text.trim() }],
    })
    if (!result.error) return
    tell({ type: "error", text: "DeV couldn't take that. Try again." })
    tell({ type: "working", on: false })
  }
  const voice = dictation(tell, submit)
  // It would hear itself.
  const listen = () => {
    speech.quiet()
    return voice.start()
  }
  const stop = async () => {
    speech.quiet()
    voice.cancel()
    const working = latest.get("working")
    if (working?.type === "working" && working.on) tell({ type: "error", text: "Stopped." })
    await sdk.session.abort({ sessionID })
  }

  const events = await sdk.global.event()
  void follow(events.stream, sessionID, tell)

  // The address holds a code that works once. Programs can see each other's command lines, the assistant's shell
  // included, and by the time one could read it the page has traded it for the real key.
  const code = { value: randomBytes(24).toString("base64url") as string | undefined }
  const key = randomBytes(32).toString("base64url")
  const closed = Promise.withResolvers<void>()
  const leaving = { timer: setTimeout(() => closed.resolve(), OPEN_MS) }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    fetch: async (request) => {
      const url = new URL(request.url)
      if (request.method === "GET" && url.pathname === "/")
        return new Response(PAGE.replaceAll("{{name}}", Guard.WINDOW), {
          headers: {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "no-store",
            "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
          },
        })
      if (request.method !== "POST") return new Response(undefined, { status: 404 })
      if (url.pathname === "/key") {
        if (!code.value || (await request.text()) !== code.value) return new Response(undefined, { status: 403 })
        code.value = undefined
        return new Response(key)
      }
      if (request.headers.get("x-key") !== key) return new Response(undefined, { status: 403 })
      if (url.pathname === "/updates") {
        clearTimeout(leaving.timer)
        return stream((page) => {
          ;[...kept, ...latest.values()].forEach(page)
          pages.add(page)
          return () => {
            pages.delete(page)
            clearTimeout(leaving.timer)
            if (pages.size === 0) leaving.timer = setTimeout(() => closed.resolve(), GONE_MS)
          }
        })
      }
      const body = await request.json().catch(() => ({}))
      if (url.pathname === "/task") await submit(String(body.text ?? ""))
      if (url.pathname === "/listen") await listen()
      if (url.pathname === "/done") await voice.finish()
      if (url.pathname === "/install") await voice.install()
      if (url.pathname === "/speech") await speech.turn(body.on === true)
      if (url.pathname === "/stop") await stop()
      if (url.pathname === "/answer")
        await sdk.permission.reply({
          requestID: String(body.id),
          reply: body.allow === true ? "once" : "reject",
          ...(body.allow === true ? {} : { message: "The person said no. Don't try it another way; ask what they want instead." }),
        })
      return new Response("ok")
    },
  })
  // A crash leaves the old socket behind, and nothing answers on it.
  rmSync(socket(), { force: true })
  const signals = Bun.serve({
    unix: socket(),
    fetch: async (request) => {
      const name = new URL(request.url).pathname.slice(1)
      if (request.method !== "POST" || !SIGNALS.some((item) => item === name)) return new Response(undefined, { status: 404 })
      if (name === "listen") await listen()
      if (name === "done") void voice.finish()
      if (name === "stop") await stop()
      if (name === "show") await place()
      return new Response("ok")
    },
  })

  try {
    // One left open by a DeV that ended has the same name.
    const old = await windows()
    await show(`http://127.0.0.1:${server.port}/#${code.value}`)
    void place(old)
    if (input.task) void submit(input.task)
    if (input.listen) void listen()
    await closed.promise
  } finally {
    await stop().catch(() => {})
    await Promise.all([server.stop(true), signals.stop(true)])
    rmSync(socket(), { force: true })
  }
}

/** Turns what happens in the session into what the page shows. */
async function follow(stream: AsyncIterable<GlobalEvent>, sessionID: string, tell: (update: Update) => void) {
  const sessions = new Set([sessionID])
  for await (const { payload: event } of stream) {
    // Helpers it starts ask through the same window.
    if (event.type === "session.created" && sessions.has(event.properties.info.parentID ?? "")) sessions.add(event.properties.info.id)
    if (event.type === "permission.asked" && sessions.has(event.properties.sessionID))
      tell({ type: "ask", id: event.properties.id, text: question(event.properties) })
    if (event.type === "permission.replied" && sessions.has(event.properties.sessionID))
      tell({ type: "answered", id: event.properties.requestID })
    if (event.type === "message.part.updated" && event.properties.part.sessionID === sessionID) {
      const part = event.properties.part
      if (part.type === "tool" && part.state.status !== "pending")
        tell({
          type: "step",
          id: part.id,
          text: step(part),
          state: part.state.status === "completed" ? "done" : part.state.status === "error" ? "failed" : "running",
        })
      if (part.type === "text" && part.time?.end && part.text.trim()) tell({ type: "say", id: part.id, text: part.text.trim() })
    }
    if (event.type === "session.error" && event.properties.sessionID === sessionID && event.properties.error) {
      const error = event.properties.error
      if (error.name !== "MessageAbortedError")
        tell({ type: "error", text: "data" in error && error.data && "message" in error.data ? String(error.data.message) : error.name })
    }
    if (event.type === "session.status" && event.properties.sessionID === sessionID) {
      const status = event.properties.status
      tell({ type: "working", on: status.type !== "idle", ...(status.type === "retry" ? { note: status.message } : {}) })
    }
  }
}

/** The step as the person would say it. Typed text is left out: it can be private, and they see it appear. */
export function step(part: Pick<ToolPart, "tool" | "state">) {
  if ("title" in part.state && part.state.title) return part.state.title
  const input = part.state.input as Record<string, unknown>
  const about = [input.description, input.name, input.what, input.url, input.query, input.pattern, input.filePath].find(
    (value) => typeof value === "string" && value,
  )
  return [part.tool === "desktop" ? String(input.action ?? "") : part.tool, about].filter(Boolean).join(" ")
}

export function question(request: { permission: string; patterns: readonly string[]; metadata?: Record<string, unknown> }) {
  const risk = request.metadata?.risk
  if (typeof risk === "string") return `This ${risk}.`
  const command = request.metadata?.command
  if (typeof command === "string") return `This runs a command: ${command}`
  const does = { external_directory: "uses files in", edit: "changes", webfetch: "reads the page", websearch: "searches the web for" }
  return `This ${does[request.permission as keyof typeof does] ?? `uses ${request.permission}:`} ${request.patterns.join(", ")}`
}

/** Speech from the microphone, written as it is spoken and sent when it ends. */
function dictation(tell: (update: Update) => void, submit: (text: string) => Promise<void>) {
  let recording: Voice.Recording | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  let engine: Voice.Engine = "local"
  let starting = false
  // Ended before the microphone was on, which takes a moment.
  let ended = false
  const clear = () => {
    clearInterval(timer)
    const current = recording
    recording = undefined
    return current
  }
  const failed = (error: unknown) => {
    tell({ type: "voice", state: "off" })
    tell({ type: "error", text: error instanceof Error ? error.message : String(error) })
  }
  const start = async () => {
    if (recording || starting) return
    starting = true
    ended = false
    try {
      if (!(await Voice.localInstalled())) {
        if (!(await Voice.cloudProvider())) return tell({ type: "voice", state: "missing" })
        engine = "cloud"
      } else engine = "local"
      if (ended) return
      const current = Voice.record()
      recording = current
      tell({ type: "voice", state: "starting" })
      let heard = ""
      let reading = false
      timer = setInterval(async () => {
        if (!current.ready()) return
        tell({ type: "voice", state: "listening", text: heard, level: current.level() })
        if (engine !== "local" || reading) return
        reading = true
        heard = (await Voice.partial(current.samples()).catch(() => undefined)) ?? heard
        reading = false
      }, 120)
    } catch (error) {
      clear()
      failed(error)
    } finally {
      starting = false
    }
  }
  return {
    start,
    async finish() {
      ended = true
      const current = clear()
      if (!current) return
      tell({ type: "voice", state: "writing" })
      try {
        const text = await Voice.transcribe(await current.stop(), engine, [])
        tell({ type: "voice", state: "off" })
        await submit(text)
      } catch (error) {
        failed(error)
      }
    },
    cancel() {
      ended = true
      const current = clear()
      if (!current) return
      current.cancel()
      tell({ type: "voice", state: "off" })
    },
    async install() {
      try {
        await Voice.installLocal((text) => tell({ type: "voice", state: "installing", text }))
        await Voice.prepare()
        tell({ type: "voice", state: "off" })
      } catch (error) {
        failed(error)
      }
    },
  }
}

/** Replies read aloud. Off until the person turns it on, and then on in every window until they turn it off. */
async function aloud(tell: (update: Update) => void) {
  const file = Bun.file(path.join(Global.Path.state, "assistant.json"))
  const saved = await file.json().catch(() => ({}))
  const voice = Speech.speaker()
  let on = saved.speech === true && (await Speech.installed())
  let installing = false
  tell({ type: "speech", state: on ? "on" : "off" })
  return {
    say(text: string) {
      if (on) void voice.say(text)
    },
    quiet: () => voice.stop(),
    async turn(wanted: boolean) {
      if (installing) return
      try {
        if (wanted && !(await Speech.installed())) {
          installing = true
          await Speech.install((text) => tell({ type: "speech", state: "installing", text }))
        }
        on = wanted
        await Bun.write(file, JSON.stringify({ ...saved, speech: on }))
        if (on) void voice.say("I'll read my replies aloud.")
        if (!on) voice.stop()
      } catch (error) {
        tell({ type: "error", text: error instanceof Error ? error.message : String(error) })
      } finally {
        installing = false
        tell({ type: "speech", state: on ? "on" : "off" })
      }
    },
  }
}

function stream(start: (page: (update: Update) => void) => () => void) {
  const encoder = new TextEncoder()
  let leave = () => {}
  let beat: ReturnType<typeof setInterval> | undefined
  const end = () => {
    clearInterval(beat)
    leave()
    leave = () => {}
  }
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        const send = (line: string) => {
          try {
            controller.enqueue(encoder.encode(line + "\n"))
          } catch {
            end()
          }
        }
        leave = start((update) => send(JSON.stringify(update)))
        // A page that vanished is noticed when something is sent to it.
        beat = setInterval(() => send(""), 2_000)
      },
      cancel: end,
    }),
    { headers: { "content-type": "application/x-ndjson", "cache-control": "no-store" } },
  )
}

/** Opens the page as a window of its own where the browser can do that, else as a tab. */
async function show(url: string) {
  const programs = process.env["PROGRAMFILES(X86)"] ?? "C:\\Program Files (x86)"
  const browser =
    process.platform === "darwin"
      ? ["Google Chrome", "Microsoft Edge", "Chromium", "Brave Browser"]
          .map((name) => `/Applications/${name}.app/Contents/MacOS/${name}`)
          .find((file) => existsSync(file))
      : process.platform === "win32"
        ? [path.join(programs, "Microsoft", "Edge", "Application", "msedge.exe")].find((file) => existsSync(file))
        : ["google-chrome-stable", "google-chrome", "chromium", "chromium-browser", "microsoft-edge-stable", "brave", "brave-browser", "vivaldi"]
            .map((name) => which(name))
            .find(Boolean)
  if (!browser) return void (await openUrl(url))
  Bun.spawn([browser, `--app=${url}`, `--window-size=${SIZE.width},${SIZE.height}`], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    cwd: Global.Path.home,
  }).unref()
}

async function windows() {
  if (!Desktop.supported()) return []
  return (await Desktop.windows().catch(() => [])).filter((item) => item.title.startsWith(Guard.WINDOW))
}

/** Moves the window to its corner, on desktops DeV can arrange. */
async function place(except: Desktop.Window[] = []) {
  if (!Desktop.supported()) return
  for (const end = Date.now() + OPEN_MS; Date.now() < end; await Bun.sleep(200)) {
    const found = (await windows()).find((item) => !except.some((old) => old.id === item.id))
    if (!found) continue
    // A browser still starting can go back to its own size after it was given one.
    for (let settled = 0, tries = 0; settled < 3 && tries < 10; tries++) {
      const now = (await windows()).find((item) => item.id === found.id)
      if (!now) return
      const right = now.floating && Math.abs(now.area.width - SIZE.width) < 8 && Math.abs(now.area.height - SIZE.height) < 8
      settled = right ? settled + 1 : 0
      if (!right) await Desktop.dock(now, SIZE).catch(() => {})
      await Bun.sleep(300)
    }
    return
  }
}
