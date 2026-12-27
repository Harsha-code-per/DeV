// The assistant window's page. It holds no secrets: it trades the one-time code in its address for a key, which
// stays in this tab. Text from the session is only ever set as text, never as HTML.
export const PAGE = String.raw`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<title>{{name}}</title>
<style>
:root { color-scheme: light dark; --ground: #fbfaf7; --raised: #f5f3ee; --line: #d5d0c5; --text: #1e1c18; --quiet: #6b665b; --mark: #f2a516; --on-mark: #1e1c18; --bad: #b3261e; }
@media (prefers-color-scheme: dark) { :root { --ground: #0c0b09; --raised: #1e1c18; --line: #3d3932; --text: #efece6; --quiet: #a39d91; --bad: #f0616d; } }
* { box-sizing: border-box; }
html, body { margin: 0; height: 100%; }
body { display: flex; flex-direction: column; background: var(--ground); color: var(--text); font: 15px/1.5 system-ui, sans-serif; }
main { flex: 1; overflow-y: auto; padding: 16px 16px 8px; display: flex; flex-direction: column; gap: 10px; }
main > p { margin: 0; overflow-wrap: anywhere; white-space: pre-wrap; }
.start { margin: auto 0; color: var(--quiet); }
.start strong { display: block; color: var(--text); font-size: 20px; font-weight: 600; margin-bottom: 4px; }
.you { align-self: flex-end; max-width: 85%; background: var(--raised); border-radius: 12px; padding: 7px 12px; }
.step { color: var(--quiet); font-size: 13px; padding-left: 18px; position: relative; }
.step::before { content: ""; position: absolute; left: 3px; top: .55em; width: 7px; height: 7px; border-radius: 50%; background: var(--line); }
.step.running::before { background: var(--mark); }
.step.failed::before { background: var(--bad); }
.error { color: var(--bad); }
.ask { border: 1px solid var(--mark); border-radius: 12px; padding: 12px; margin: 0 16px 8px; max-height: 45%; overflow-y: auto; }
.ask p { margin: 0 0 10px; overflow-wrap: anywhere; }
.ask div { display: flex; gap: 8px; }
button { font: inherit; color: inherit; background: var(--raised); border: 1px solid var(--line); border-radius: 8px; padding: 6px 14px; cursor: pointer; }
button.main { background: var(--mark); border-color: var(--mark); color: var(--on-mark); font-weight: 600; }
:disabled { opacity: .5; cursor: default; }
:focus-visible { outline: 2px solid var(--mark); outline-offset: 2px; }
#note { min-height: 20px; padding: 0 16px; color: var(--quiet); font-size: 13px; overflow-wrap: anywhere; }
form { display: flex; gap: 8px; padding: 8px 16px 16px; }
input { flex: 1; min-width: 0; font: inherit; color: inherit; background: var(--raised); border: 1px solid var(--line); border-radius: 8px; padding: 8px 12px; }
#talk, #aloud { width: 42px; padding: 0; display: grid; place-items: center; flex: none; }
#talk svg, #aloud svg { width: 20px; height: 20px; }
#aloud[aria-pressed="true"] { border-color: var(--mark); }
#aloud[aria-pressed="true"] .off, #aloud[aria-pressed="false"] .on { display: none; }
#talk.on { background: var(--mark); border-color: var(--mark); color: var(--on-mark); box-shadow: 0 0 0 calc(var(--level, 0) * 12px) color-mix(in srgb, var(--mark) 30%, transparent); }
[hidden] { display: none !important; }
</style>
</head>
<body>
<main id="log" role="log" aria-live="polite"><p class="start" id="start"><strong>What should I do?</strong>Hold Space and say it, or type it below. Esc twice stops me.</p></main>
<section class="ask" id="ask" role="alertdialog" aria-labelledby="ask-text" hidden>
  <p id="ask-text"></p>
  <div><button class="main" id="allow" type="button">Allow once</button><button id="deny" type="button">Don't allow</button></div>
</section>
<div id="note" role="status"></div>
<form id="form">
  <input id="text" autocomplete="off" placeholder="Tell DeV what to do" aria-label="Tell DeV what to do">
  <button id="talk" type="button" aria-label="Talk" aria-pressed="false"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/></svg></button>
  <button id="aloud" type="button" aria-label="Read replies aloud" title="Read replies aloud (downloads a 130 MB voice the first time)" aria-pressed="false"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 9v6h4l5 4V5L8 9z"/><path class="on" d="M16.5 9a4 4 0 0 1 0 6M19 6.5a8 8 0 0 1 0 11"/><path class="off" d="m17 10 4 4m0-4-4 4"/></svg></button>
  <button id="stop" type="button" hidden>Stop</button>
</form>
<script>
const at = (id) => document.getElementById(id)
const [log, note, text, talk, aloud, stop, ask] = ["log", "note", "text", "talk", "aloud", "stop", "ask"].map(at)
const rows = new Map()
const asks = new Map()
let key = sessionStorage.getItem("key")
let voice = "off"
let escaped = 0

const post = (path, body) =>
  fetch(path, { method: "POST", headers: { "x-key": key }, body: JSON.stringify(body ?? {}) }).catch(() => ended())
const ended = () => {
  asks.clear()
  showAsk()
  document.querySelectorAll("button, input").forEach((item) => { item.disabled = true })
  stop.hidden = true
  note.textContent = "DeV has stopped. You can close this window."
}

function row(id, kind, value) {
  at("start")?.remove()
  const near = log.scrollHeight - log.scrollTop - log.clientHeight < 60
  const line = rows.get(id) ?? log.appendChild(document.createElement("p"))
  if (id) rows.set(id, line)
  line.className = kind
  line.textContent = value
  if (near) log.scrollTop = log.scrollHeight
}

function showAsk() {
  const [next] = asks.values()
  ask.hidden = !next
  if (!next) return
  at("ask-text").textContent = next.text
  note.textContent = "Waiting for you"
  // The question takes room from the steps above it.
  log.scrollTop = log.scrollHeight
}
function answer(allow) {
  const [next] = asks.values()
  if (!next) return
  asks.delete(next.id)
  showAsk()
  post("/answer", { id: next.id, allow })
}

const show = {
  you: (update) => row(undefined, "you", update.text),
  say: (update) => row(update.id, "say", update.text),
  error: (update) => row(undefined, "error", update.text),
  step: (update) => row(update.id, "step " + update.state, update.text),
  ask: (update) => { asks.set(update.id, update); showAsk() },
  answered: (update) => { asks.delete(update.id); showAsk(); if (!asks.size) note.textContent = "Working…" },
  working: (update) => {
    stop.hidden = !update.on
    if (!update.on) { asks.clear(); showAsk() }
    if (voice === "off" && !asks.size) note.textContent = update.on ? update.note || "Working…" : ""
  },
  speech: (update) => {
    aloud.setAttribute("aria-pressed", String(update.state === "on"))
    aloud.disabled = update.state === "installing"
    if (update.state === "installing") note.textContent = update.text
    if (update.state !== "installing" && ["off", "missing"].includes(voice) && stop.hidden) note.textContent = ""
  },
  voice: (update) => {
    voice = update.state
    const on = voice === "starting" || voice === "listening"
    talk.classList.toggle("on", on)
    talk.setAttribute("aria-pressed", String(on))
    talk.style.setProperty("--level", update.level ?? 0)
    note.textContent = {
      off: "", starting: "Getting the microphone ready…", listening: update.text || "Listening…",
      writing: "Writing that down…", missing: "", installing: update.text || "Setting up voice…",
    }[voice]
    if (voice !== "missing") return
    const button = Object.assign(document.createElement("button"), { type: "button", textContent: "Set up voice (125 MB, once)" })
    button.onclick = () => post("/install")
    note.replaceChildren(button)
  },
}

at("form").onsubmit = (event) => {
  event.preventDefault()
  if (!text.value.trim()) return
  post("/task", { text: text.value })
  text.value = ""
}
at("allow").onclick = () => answer(true)
at("deny").onclick = () => answer(false)
stop.onclick = () => post("/stop")
aloud.onclick = () => post("/speech", { on: aloud.getAttribute("aria-pressed") !== "true" })
talk.onclick = () => post(talk.classList.contains("on") ? "/done" : "/listen")

// Space talks while it is held, unless it is being typed or it presses a button.
let held = false
const free = (event) => event.code === "Space" && !(event.target instanceof HTMLButtonElement) && !text.value
addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    if (event.timeStamp - escaped < 800) post("/stop")
    escaped = event.timeStamp
    return
  }
  if (!free(event)) return
  event.preventDefault()
  if (event.repeat || held) return
  held = true
  post("/listen")
})
addEventListener("keyup", (event) => {
  if (event.code !== "Space" || !held) return
  held = false
  post("/done")
})
// The key's release goes to another window once this one loses the keyboard.
addEventListener("blur", () => { if (held) { held = false; post("/done") } })

async function run() {
  const code = location.hash.slice(1)
  history.replaceState(undefined, "", "/")
  if (code) {
    const answer = await fetch("/key", { method: "POST", body: code })
    if (answer.ok) sessionStorage.setItem("key", (key = await answer.text()))
  }
  const updates = await fetch("/updates", { method: "POST", headers: { "x-key": key ?? "" } })
  if (!updates.ok) return ended()
  text.focus()
  const reader = updates.body.pipeThrough(new TextDecoderStream()).getReader()
  let rest = ""
  for (let next = await reader.read(); !next.done; next = await reader.read()) {
    const lines = (rest + next.value).split("\n")
    rest = lines.pop()
    for (const line of lines) if (line) { const update = JSON.parse(line); show[update.type]?.(update) }
  }
  ended()
}
run().catch(ended)
</script>
</body>
</html>`
