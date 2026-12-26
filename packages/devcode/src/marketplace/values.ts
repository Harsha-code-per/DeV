export * as PluginValues from "./values"

// What a plugin needs from the person before it works, such as an API key: which values it asks for, the ones
// already given, and filling them into its servers. They are kept outside the config, which people share and
// commit, in a file only the user can read.
import path from "path"
import fs from "fs/promises"
import { Global } from "@dev-ai/core/global"

export type Need = {
  name: string
  title?: string
  description?: string
  /** A key or password, to be hidden while it is typed. */
  secret: boolean
  /** Already given, here or as an environment variable. */
  set: boolean
}

const file = () => path.join(Global.Path.data, "plugins", "values.json")
const OPTION = "user_config."
// Filled in by DeV, or always there: never asked for.
const BUILT_IN = /^((CLAUDE|DEV)_\w+|HOME|PATH|USER|PWD|SHELL|TMPDIR|user_config)$/
const SECRET = /key|token|secret|password|passwd|credential|_pat$/i
const PLACEHOLDER = /\$\{(user_config\.[\w-]+|[A-Za-z_]\w*)(:-([^}]*))?\}/g

export async function read(id: string): Promise<Record<string, string>> {
  return (await all())[id] ?? {}
}

/** Saves values for a plugin; an empty one is forgotten. */
export async function save(id: string, values: Record<string, string>) {
  const saved = await all()
  const next = Object.fromEntries(Object.entries({ ...saved[id], ...values }).filter(([, value]) => value !== ""))
  await write({ ...saved, [id]: next })
}

export async function forget(id: string) {
  const { [id]: gone, ...rest } = await all()
  if (gone) await write(rest)
}

/** `text` with its ${NAME}, ${NAME:-default} and ${user_config.name} filled in, or undefined when one is missing. */
export function fill(text: string, values: Record<string, string>) {
  const missing = { any: false }
  const out = text.replace(PLACEHOLDER, (_whole, name: string, _default, fallback: string | undefined) => {
    const value = values[name] ?? (name.startsWith(OPTION) ? undefined : process.env[name]) ?? fallback
    if (value === undefined) missing.any = true
    return value ?? ""
  })
  return missing.any ? undefined : out
}

/** Everything a plugin asks for: placeholders in its servers, its declared options, and what its listing names. */
export function needs(input: { servers: unknown; options: unknown; listed: unknown }, values: Record<string, string>) {
  const found = new Map<string, Need>()
  const add = (name: string, more: Partial<Need> = {}) => {
    if (BUILT_IN.test(name)) return
    const set = values[name] !== undefined || (!name.startsWith(OPTION) && process.env[name] !== undefined)
    found.set(name, { ...found.get(name), name, secret: SECRET.test(name), set, ...more })
  }
  for (const match of JSON.stringify(input.servers ?? {}).matchAll(PLACEHOLDER)) if (match[2] === undefined) add(match[1]!)
  if (Array.isArray(input.listed)) input.listed.filter((name) => typeof name === "string").forEach((name) => add(name))
  if (input.options && typeof input.options === "object")
    for (const [key, option] of Object.entries(input.options as Record<string, any>)) {
      const name = OPTION + key
      // An optional setting with a default works without asking.
      if (option?.default !== undefined || (option?.required !== true && !found.has(name))) {
        found.delete(name)
        continue
      }
      add(name, {
        title: typeof option.title === "string" ? option.title : key,
        description: typeof option.description === "string" ? option.description : undefined,
        ...(option.sensitive === true ? { secret: true } : {}),
      })
    }
  return [...found.values()]
}

/** A plugin's option defaults, under the names fill() looks up. */
export function defaults(options: unknown): Record<string, string> {
  if (!options || typeof options !== "object") return {}
  return Object.fromEntries(
    Object.entries(options as Record<string, any>).flatMap(([key, option]) =>
      option?.default === undefined ? [] : [[OPTION + key, String(option.default)]],
    ),
  )
}

/** The values as environment variables, for the plugin's own servers and hook scripts. */
export function environment(values: Record<string, string>) {
  return Object.fromEntries(
    Object.entries(values).map(([name, value]) =>
      name.startsWith(OPTION)
        ? [`CLAUDE_PLUGIN_OPTION_${name.slice(OPTION.length).replace(/\W/g, "_").toUpperCase()}`, value]
        : [name, value],
    ),
  )
}

async function all(): Promise<Record<string, Record<string, string>>> {
  return fs
    .readFile(file(), "utf8")
    .then((text) => JSON.parse(text))
    .catch(() => ({}))
}

async function write(values: Record<string, Record<string, string>>) {
  await fs.mkdir(path.dirname(file()), { recursive: true })
  const staging = `${file()}.${process.pid}.tmp`
  await fs.writeFile(staging, JSON.stringify(values, null, 2) + "\n", { mode: 0o600 })
  await fs.rename(staging, file())
}
