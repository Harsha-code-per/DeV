export * as Guard from "./guard"

// What DeV may do on the desktop without asking. The rules are fixed and look at the real button and window, so
// neither the model nor text on the screen can talk them round.
import type { Desktop } from "."

// Password managers and system password prompts: never read, clicked or typed into.
const PRIVATE = /bitwarden|1password|keepass|proton[ .-]?pass|enpass|lastpass|dashlane|seahorse|polkit|pinentry|gcr-prompter|kwallet/i
// Typing into a terminal would run commands without the shell tool's checks, and a click there could answer another
// DeV's question.
// ponytail: a terminal inside an editor can't be told apart by its window, unless this DeV runs in it.
const TERMINAL =
  /^(foot|footclient|kitty|alacritty|ghostty|xterm|urxvt|konsole|tilix|terminator|ptyxis|warp|rio|st)$|terminal|wezterm|ghostty/i
// DeV's own app, where the person agrees to things.
const DEV = /^(DeV( Dev| Beta)?|io\.github\.harsha-code-per\.dev.*)$/
/** The name of the assistant's own window, which is how it is told apart from other pages in the same browser. */
export const WINDOW = "DeV Assistant"
// Places where Enter sends what was typed.
const TALK =
  /whatsapp|telegram|slack|discord|signal|teams|messenger|messages|gmail|outlook|thunderbird|\bmail\b|instagram|linkedin|twitter|\/ x\b|facebook|reddit|zulip|element|mastodon|bluesky|chat\b/i
const LASTING =
  /\b(send|submit|post|publish|share|reply|tweet|pay|buy|purchase|order|checkout|check out|subscribe|unsubscribe|donate|transfer|withdraw|book|reserve|delete|remove|erase|discard|trash|empty|uninstall|install|format|factory reset|reset|revoke|deactivate|close account|sign out|log ?out|confirm|accept|agree|authorize|authorise|allow|grant|merge|deploy|shut ?down|restart|reboot|power off|place bid|invite|apply now|call)\b/i
const LASTING_KEYS = /^(shift\+delete|ctrl\+(enter|return|q|d)|alt\+f4|super\+.*|ctrl\+alt\+.*)$/i

export type Action =
  | { kind: "click"; /** The text read at that point, and the model's own words for it. */ texts: string[] }
  | { kind: "type"; text: string; enter: boolean }
  | { kind: "key"; key: string }

/** Why this window is off limits altogether, or nothing. */
export function refusal(window: Pick<Desktop.Window, "app" | "title"> & { own?: boolean }, action?: Action) {
  if (PRIVATE.test(window.app) || PRIVATE.test(window.title.split(/ [-–—] /).at(-1) ?? ""))
    return "It holds passwords, so DeV never reads or uses it. Ask the person to do this part."
  if (action && asks(window))
    return "DeV's own questions are shown there, and only the person answers those."
  if (action && TERMINAL.test(window.app))
    return "It is a terminal. Run commands with the shell tool instead, which checks them first."
  return undefined
}

/** Whether DeV puts its questions to the person in this window. */
export function asks(window: Pick<Desktop.Window, "app" | "title"> & { own?: boolean }) {
  return window.own === true || DEV.test(window.app) || window.title.startsWith(WINDOW)
}

/** DeV's own window over this point, which would take a click meant for the one below. */
export function covering(windows: Desktop.Window[], point: { x: number; y: number }) {
  return windows.find(
    ({ area, ...window }) =>
      window.floating &&
      window.visible &&
      asks(window) &&
      point.x >= area.x &&
      point.y >= area.y &&
      point.x <= area.x + area.width &&
      point.y <= area.y + area.height,
  )
}

/** What makes an action one the person must agree to first, or nothing. */
export function risk(window: Pick<Desktop.Window, "app" | "title">, action: Action) {
  if (action.kind === "click") {
    const lasting = action.texts.find((text) => text.length < 80 && LASTING.test(text))
    return lasting ? `presses "${lasting}" in ${name(window)}` : undefined
  }
  if (action.kind === "key" && LASTING_KEYS.test(action.key.replace(/\s/g, ""))) return `presses ${action.key} in ${name(window)}`
  const enters = action.kind === "key" ? /(^|\+)\s*(enter|return)$/i.test(action.key) : action.enter || action.text.includes("\n")
  if (enters && (TALK.test(window.app) || TALK.test(window.title))) return `sends what is typed in ${name(window)}`
  return undefined
}

export function name(window: Pick<Desktop.Window, "app" | "title">) {
  return window.title ? `"${window.title.slice(0, 60)}"` : window.app
}
