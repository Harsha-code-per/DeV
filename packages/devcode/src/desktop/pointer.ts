export * as Pointer from "./pointer"

// A mouse for Wayland desktops, through the compositor's own virtual pointer (zwlr_virtual_pointer_v1), which
// Hyprland, Sway and other wlroots desktops offer. It needs no extra program, no daemon and no root, unlike
// tools that create a device in the kernel. The protocol is small enough to speak directly.
import net from "net"
import path from "path"
import { setTimeout as sleep } from "node:timers/promises"

export type Button = "left" | "right" | "middle"
export type Area = { x: number; y: number; width: number; height: number }

const BUTTONS: Record<Button, number> = { left: 0x110, right: 0x111, middle: 0x112 }
const MANAGER = "zwlr_virtual_pointer_manager_v1"
const DISPLAY = 1
const REGISTRY = 2
const FIRST_SYNC = 3
const MANAGER_ID = 4
const POINTER = 5
const LAST_SYNC = 6
const TIMEOUT_MS = 3_000

/** One gesture: move to a point (in the desktop's own coordinates, `desktop` being all screens together), then act. */
export async function gesture(input: {
  x: number
  y: number
  desktop: Area
  button?: Button
  clicks?: number
  /** Notches to turn the wheel, down being positive. */
  scroll?: number
}) {
  const wayland = await connect()
  try {
    const name = await wayland.find(MANAGER)
    if (name === undefined) throw new Error("This desktop doesn't let programs move the mouse")
    wayland.send(REGISTRY, 0, uint(name), string(MANAGER), uint(1), uint(MANAGER_ID))
    wayland.send(MANAGER_ID, 0, uint(0), uint(POINTER))
    const frame = () => wayland.send(POINTER, 4)
    const position = [input.x - input.desktop.x, input.y - input.desktop.y].map((value) => uint(Math.max(0, Math.round(value))))
    wayland.send(POINTER, 1, uint(now()), ...position, uint(input.desktop.width), uint(input.desktop.height))
    frame()
    // Programs react to the pointer arriving (a hover, a menu) before they take a click.
    await sleep(60)
    for (let click = 0; click < (input.clicks ?? 0); click++) {
      for (const state of [1, 0]) {
        wayland.send(POINTER, 2, uint(now()), uint(BUTTONS[input.button ?? "left"]), uint(state))
        frame()
        await sleep(30)
      }
    }
    if (input.scroll) {
      const step = Math.sign(input.scroll)
      for (let notch = 0; notch < Math.abs(input.scroll); notch++) {
        wayland.send(POINTER, 5, uint(0))
        wayland.send(POINTER, 7, uint(now()), uint(0), uint(step * 15 * 256), uint(step))
        frame()
        await sleep(20)
      }
    }
    await wayland.sync(LAST_SYNC)
  } finally {
    wayland.close()
  }
}

async function connect() {
  const display = process.env.WAYLAND_DISPLAY || "wayland-0"
  const file = path.isAbsolute(display) ? display : path.join(process.env.XDG_RUNTIME_DIR || "", display)
  const socket = net.createConnection(file)
  const globals = new Map<string, number>()
  const waiting = new Map<number, () => void>()
  const state: { data: Buffer; failed?: Error; fail: (error: Error) => void } = { data: Buffer.alloc(0), fail: () => {} }
  const failure = new Promise<never>((_, reject) => {
    state.fail = (error) => {
      state.failed ??= error
      reject(error)
    }
  })
  failure.catch(() => {})
  socket.on("error", (error) => state.fail(error))
  socket.on("close", () => state.fail(new Error("The desktop closed the connection")))
  socket.on("data", (chunk) => {
    state.data = Buffer.concat([state.data, chunk])
    while (state.data.length >= 8) {
      const head = state.data.readUInt32LE(4)
      const size = head >>> 16
      if (size < 8 || state.data.length < size) return
      const body = state.data.subarray(8, size)
      const object = state.data.readUInt32LE(0)
      const event = head & 0xffff
      state.data = state.data.subarray(size)
      if (object === DISPLAY && event === 0) state.fail(new Error(`The desktop refused: ${text(body, 8)}`))
      if (object === REGISTRY && event === 0) globals.set(text(body, 4), body.readUInt32LE(0))
      waiting.get(object)?.()
    }
  })
  const send = (object: number, request: number, ...args: Buffer[]) => {
    const body = Buffer.concat(args)
    socket.write(Buffer.concat([uint(object), uint(((body.length + 8) << 16) | request), body]))
  }
  // Answered once the desktop has handled everything sent before it.
  const sync = async (id: number) => {
    const answered = new Promise<void>((resolve) => waiting.set(id, resolve))
    send(DISPLAY, 0, uint(id))
    await Promise.race([
      answered,
      failure,
      sleep(TIMEOUT_MS).then(() => {
        throw new Error("The desktop didn't answer")
      }),
    ])
  }
  return {
    send,
    sync,
    close: () => socket.destroy(),
    find: async (name: string) => {
      send(DISPLAY, 1, uint(REGISTRY))
      await sync(FIRST_SYNC)
      return globals.get(name)
    },
  }
}

const now = () => Math.trunc(performance.now())

function uint(value: number) {
  const out = Buffer.alloc(4)
  out.writeInt32LE(value | 0)
  return out
}

/** Length with its closing zero, the bytes, then padding to four. */
function string(value: string) {
  const bytes = Buffer.from(value + "\0")
  return Buffer.concat([uint(bytes.length), bytes, Buffer.alloc((4 - (bytes.length % 4)) % 4)])
}

function text(body: Buffer, at: number) {
  return body.toString("utf8", at + 4, at + 4 + body.readUInt32LE(at) - 1)
}
