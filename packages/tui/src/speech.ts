// Reads short replies aloud on this computer, with the same engine that writes down speech (see voice.ts).
import fs from "fs/promises"
import os from "os"
import path from "path"
import { which } from "@dev-ai/core/util/which"
import { Voice } from "./voice"

// Supertonic 3, int8 (OpenRAIL-M, https://huggingface.co/Supertone/supertonic-3). It reads letters, where the other
// small voices look words up in a dictionary and silently leave out names, prices and times that aren't in it.
const MODEL = {
  name: "sherpa-onnx-supertonic-3-tts-int8-2026-05-11",
  sha256: "82fa96f91c4ef8abaae3a14a3f4153facf88bed821d1f7331cec2700f432c427",
  voice: 6,
}
// A reply read aloud should be over in half a minute; the rest is on the screen.
const MAX_CHARS = 450

const modelDir = path.join(Voice.root, MODEL.name)

export async function installed() {
  return (await Promise.all([path.join(modelDir, ".ready"), Voice.speaker].map((file) => Bun.file(file).exists()))).every(Boolean)
}

/** Downloads the voice (~130 MB) once, and the engine (~25 MB) unless dictation brought it already. */
export async function install(progress: (text: string) => void) {
  await Voice.installEngine(progress, Voice.speaker)
  if (await installed()) return
  await Voice.installArchive({
    url: `https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/${MODEL.name}.tar.bz2`,
    sha256: MODEL.sha256,
    label: "voice",
    progress,
    keep: (extracted, target) => fs.cp(path.join(extracted, MODEL.name), target, { recursive: true }),
    target: modelDir,
  })
}

/** Says texts one after another. Each sentence is made while the one before it plays, so the first starts soonest. */
export function speaker() {
  const running = new Set<Bun.Subprocess>()
  let turn = 0
  let queue = Promise.resolve()
  const run = async (command: string[], env?: Record<string, string>) => {
    const proc = Bun.spawn(command, { stdin: "ignore", stdout: "ignore", stderr: "ignore", env: { ...process.env, ...env } })
    running.add(proc)
    const code = await proc.exited
    running.delete(proc)
    return code === 0
  }
  return {
    say(text: string) {
      const mine = turn
      queue = queue
        .then(async () => {
          if (mine !== turn) return
          const dir = await fs.mkdtemp(path.join(os.tmpdir(), "dev-speech-"))
          const make = async (part: string, index: number) => {
            const file = path.join(dir, `${index}.wav`)
            return (await run(command(part, file))) ? file : undefined
          }
          try {
            const parts = sentences(text)
            let next = parts[0] ? make(parts[0], 0) : undefined
            for (let index = 0; next; index++) {
              const file = await next
              if (mine !== turn) return
              next = parts[index + 1] ? make(parts[index + 1]!, index + 1) : undefined
              if (file) await play(run, file)
              if (mine === turn) continue
              await next
              return
            }
          } finally {
            await fs.rm(dir, { recursive: true, force: true })
          }
        })
        .catch(() => {})
      return queue
    },
    stop() {
      turn++
      running.forEach((proc) => proc.kill())
    },
  }
}

function command(text: string, file: string) {
  const at = (name: string) => path.join(modelDir, name)
  return [
    Voice.speaker,
    `--supertonic-duration-predictor=${at("duration_predictor.int8.onnx")}`,
    `--supertonic-text-encoder=${at("text_encoder.int8.onnx")}`,
    `--supertonic-vector-estimator=${at("vector_estimator.int8.onnx")}`,
    `--supertonic-vocoder=${at("vocoder.int8.onnx")}`,
    `--supertonic-tts-json=${at("tts.json")}`,
    `--supertonic-unicode-indexer=${at("unicode_indexer.bin")}`,
    `--supertonic-voice-style=${at("voice.bin")}`,
    `--sid=${MODEL.voice}`,
    "--lang=en",
    "--num-threads=4",
    `--output-filename=${file}`,
    text,
  ]
}

function play(run: (command: string[], env?: Record<string, string>) => Promise<boolean>, file: string) {
  if (process.platform === "darwin") return run(["afplay", file])
  if (process.platform === "win32")
    return run(["powershell", "-NoProfile", "-Command", "(New-Object Media.SoundPlayer $env:DEV_SPEECH).PlaySync()"], { DEV_SPEECH: file })
  const player = ["pw-play", "paplay", "aplay"].find((name) => which(name))
  return player ? run([player, file]) : Promise.resolve(false)
}

/** The sentences to say, as words, up to about half a minute. */
export function sentences(text: string) {
  const parts = [...new Intl.Segmenter("en", { granularity: "sentence" }).segment(speakable(text))]
    .map((item) => item.segment.trim())
    .filter((item) => /[a-z]/i.test(item))
  const fits = parts.filter((_, index) => parts.slice(0, index + 1).join(" ").length <= MAX_CHARS)
  return fits.length > 0 ? fits : parts.slice(0, 1).map((item) => item.slice(0, MAX_CHARS))
}

const CURRENCY: Record<string, string> = { "₹": "rupees", $: "dollars", "€": "euros", "£": "pounds" }
const UNITS: Record<string, string> = {
  "%": "percent", KB: "kilobytes", MB: "megabytes", GB: "gigabytes", TB: "terabytes", km: "kilometres", kg: "kilograms",
  ms: "milliseconds", "°C": "degrees", "°F": "degrees Fahrenheit",
}

/** Text as it is said: no formatting, and numbers, times, prices and file names in words. */
export function speakable(text: string) {
  return (
    text
      .replace(/```[\s\S]*?(```|$)/g, " ")
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/https?:\/\/(?:www\.)?([^/\s)]+)\S*/g, "$1")
      .replace(/^\s*(?:#+|[-*•]|\d+\.)\s+/gm, "")
      .replace(/[`*_"“”<>|]/g, (mark) => (mark === "_" ? " " : ""))
      // A path is read as its parts.
      .replace(/(^|\s)~?\/?((?:[\w.-]+\/)+[\w.-]*)/g, (_, before, value) => before + value.split("/").filter(Boolean).join(", "))
      .replace(/([A-Za-z][\w-]+)\.([a-z][a-z0-9]{1,4})\b/g, "$1 dot $2")
      .replace(/\b(\d{1,2}):(\d{2})\b/g, (_, hour, minute) =>
        [count(Number(hour)), minute === "00" ? "" : minute.startsWith("0") ? `oh ${count(Number(minute))}` : count(Number(minute))].join(" ").trim(),
      )
      .replace(/([₹$€£])\s?([\d,]+(?:\.\d+)?)/g, (_, mark, value) => `${value} ${CURRENCY[mark]}`)
      .replace(/(\d)\s?(%|KB|MB|GB|TB|km|kg|ms|°C|°F)(?![A-Za-z])/g, (_, digit, unit) => `${digit} ${UNITS[unit]}`)
      .replace(/\b(\d{1,2})(st|nd|rd|th)\b/g, (_, value) => ordinal(Number(value)))
      .replace(/\d[\d,]*(?:\.\d+)?/g, (value) => (value.endsWith(",") ? `${number(value.slice(0, -1))},` : number(value)))
      .replace(/\s+/g, " ")
      // The engine would take a leading dash for one of its options.
      .replace(/^[^\p{L}\p{N}]+/u, "")
      .trim()
  )
}

const ONES = "zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen".split(" ")
const TENS = "x x twenty thirty forty fifty sixty seventy eighty ninety".split(" ")
const ORDINALS: Record<string, string> = { one: "first", two: "second", three: "third", five: "fifth", eight: "eighth", nine: "ninth", twelve: "twelfth" }

function number(value: string) {
  const [whole, decimals] = value.replaceAll(",", "").split(".") as [string, string?]
  // Phone numbers and codes are said digit by digit.
  const digits = (text: string) => [...text].map((digit) => ONES[Number(digit)]).join(" ")
  const spoken = (whole.length > 1 && whole.startsWith("0")) || (whole.length > 6 && !value.includes(",")) || whole.length > 12 ? digits(whole) : count(Number(whole))
  return decimals ? `${spoken} point ${digits(decimals)}` : spoken
}

function count(value: number): string {
  if (value < 20) return ONES[value]!
  if (value < 100) return TENS[Math.floor(value / 10)]! + (value % 10 ? ` ${ONES[value % 10]}` : "")
  const [size, name] = ([[1e9, "billion"], [1e6, "million"], [1e3, "thousand"], [100, "hundred"]] as const).find(([size]) => value >= size)!
  return `${count(Math.floor(value / size))} ${name}` + (value % size ? ` ${count(value % size)}` : "")
}

function ordinal(value: number) {
  const words = count(value).split(" ")
  const last = words.pop()!
  return [...words, ORDINALS[last] ?? (last.endsWith("y") ? `${last.slice(0, -1)}ieth` : `${last}th`)].join(" ")
}

export * as Speech from "./speech"
