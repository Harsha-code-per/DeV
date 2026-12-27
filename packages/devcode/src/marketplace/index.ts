// Plugin marketplaces. A marketplace is a git repo (or folder, or URL) with a marketplace.json listing
// plugins; a plugin is a folder of skills, commands, agents, hooks and MCP servers. The layout is the
// common open plugin format, so plugins published for other agents install unchanged.
//
// Storage, all under DeV's data folder:
//   plugins/known_marketplaces.json   marketplaces added on this machine
//   plugins/marketplaces/<name>/      their clones
//   plugins/installed_plugins.json    installed plugins: where, which version and commit
//   plugins/cache/<market>/<plugin>/<version>/   the installed files (${CLAUDE_PLUGIN_ROOT})
//   plugins/data/<id>/                state a plugin keeps across updates (${CLAUDE_PLUGIN_DATA})
// Whether a plugin is on is config: "enabled_plugins" in the user, project or local (dev.local.json) file.

import path from "path"
import fs from "fs/promises"
import { applyEdits, modify, parse } from "jsonc-parser"
import { Global } from "@dev-ai/core/global"
import { Brand } from "@dev-ai/core/brand"
import { Process } from "@/util/process"
import { ConfigCommand } from "@/config/command"
import { ConfigAgent } from "@/config/agent"
import DevDefaults from "@/config/dev-defaults.json"
import { ConfigPlugin } from "@/config/plugin"
import type { ConfigPluginV1 } from "@dev-ai/core/v1/config/plugin"
import { Flag } from "@dev-ai/core/flag/flag"
import { parsePluginSpecifier } from "@/plugin/shared"
import { PluginValues } from "./values"
import { InstallationVersion } from "@dev-ai/core/installation/version"

export type Scope = "user" | "project" | "local"

export type PluginSource =
  | string
  | { source: "github"; repo: string; ref?: string; sha?: string }
  | { source: "url"; url: string; ref?: string; sha?: string }
  | { source: "git-subdir"; url: string; path: string; ref?: string; sha?: string }
  | { source: string; [key: string]: unknown }

export type Entry = {
  name: string
  marketplace: string
  description?: string
  version?: string
  category?: string
  tags?: string[]
  keywords?: string[]
  homepage?: string
  repository?: string
  license?: string
  author?: { name?: string }
  source: PluginSource
  /** Free-form; DeV's index puts stars, kind ("plugin", "skill", "mcp"), verified and needed env vars here. */
  metadata?: Record<string, any>
}

export type Marketplace = {
  name: string
  source: string
  root: string
  description?: string
  owner?: { name?: string }
  plugins: Entry[]
}

export type Installed = { installPath: string; version: string; sha?: string; installedAt: string }

/** An installed and enabled plugin, as the loaders need it. */
export type Plugin = { id: string; name: string; marketplace: string; root: string; data: string }

const MANIFEST_DIRS = [".dev-plugin", ".claude-plugin"]
const NAME = /^[a-zA-Z0-9][\w.-]*$/

const REFRESH_MS = 12 * 60 * 60_000
const REFRESH_WAIT_MS = 10_000
// Folders inside a plugin; only links that lead round in a circle go deeper.
const MAX_DEPTH = 24
// What a marketplace's entry may say about a plugin, for plugins whose own folder doesn't say it.
const ENTRY_FIELDS = ["version", "strict", "skills", "commands", "agents", "hooks", "mcpServers", "lspServers"]
// Language servers DeV can fetch and run itself, by the program a plugin would start.
const BUILTIN_LSP: Record<string, string> = {
  "typescript-language-server": "typescript",
  "pyright-langserver": "pyright",
  gopls: "gopls",
  "rust-analyzer": "rust",
  clangd: "clangd",
  jdtls: "jdtls",
  "kotlin-lsp": "kotlin-ls",
  "lua-language-server": "lua-ls",
  "ruby-lsp": "ruby-lsp",
  "csharp-ls": "csharp",
  intelephense: "php intelephense",
  "sourcekit-lsp": "sourcekit-lsp",
}

const root = () => path.join(Global.Path.data, "plugins")
const knownFile = () => path.join(root(), "known_marketplaces.json")
const installedFile = () => path.join(root(), "installed_plugins.json")

// ---------- marketplaces ----------

/** Adds a marketplace from owner/repo[#ref], a git URL, a URL to marketplace.json, or a folder. */
export async function addMarketplace(input: string, cwd = process.cwd()) {
  const source = normalize(input, cwd)
  const staging = path.join(root(), "marketplaces", `.adding-${process.pid}-${Date.now()}`)
  await fs.rm(staging, { recursive: true, force: true })
  try {
    const location = await fetchMarketplace(source, staging)
    const manifest = await readMarketplaceFile(location)
    const name = String(manifest.name ?? "")
    if (!NAME.test(name) || name.includes("..")) throw new Error(`"${name}" is not a valid marketplace name`)
    const known = await readJson<Record<string, { source: string; installLocation: string; lastUpdated: string }>>(
      knownFile(),
      {},
    )
    if (known[name] && known[name].source !== source)
      throw new Error(`A marketplace named "${name}" is already added from ${known[name].source}`)
    const installLocation = location === staging ? path.join(root(), "marketplaces", name) : location
    if (location === staging) {
      await fs.rm(installLocation, { recursive: true, force: true })
      await fs.rename(staging, installLocation)
    }
    known[name] = { source, installLocation, lastUpdated: new Date().toISOString() }
    await writeJson(knownFile(), known)
    return (await marketplace(name))!
  } finally {
    await fs.rm(staging, { recursive: true, force: true })
  }
}

export async function marketplaces(): Promise<Marketplace[]> {
  const known = await readJson<Record<string, { source: string }>>(knownFile(), {})
  const list = await Promise.all(Object.keys(known).map((name) => marketplace(name).catch(() => undefined)))
  return list.filter((item): item is Marketplace => item !== undefined)
}

export async function marketplace(name: string): Promise<Marketplace | undefined> {
  const known = await readJson<Record<string, { source: string; installLocation: string }>>(knownFile(), {})
  const item = known[name]
  if (!item) return undefined
  const manifest = await readMarketplaceFile(item.installLocation)
  const plugins = (Array.isArray(manifest.plugins) ? manifest.plugins : [])
    .filter((entry: any) => entry && typeof entry.name === "string" && NAME.test(entry.name) && entry.source)
    .map((entry: any) => ({ ...entry, marketplace: name }) as Entry)
  return {
    name,
    source: item.source,
    root: item.installLocation,
    description: manifest.description ?? manifest.metadata?.description,
    owner: manifest.owner,
    plugins,
  }
}

// One refresh per marketplace at a time: the command line refreshes an old list in the background while the
// person's own `update` asks for the same, and two clones into one folder failed with "shallow.lock: File exists".
const refreshing = new Map<string, ReturnType<typeof refresh>>()

/** Fetches the latest version of a marketplace's list. */
export function updateMarketplace(name: string) {
  const running = refreshing.get(name)
  if (running) return running
  const next = refresh(name).finally(() => refreshing.delete(name))
  refreshing.set(name, next)
  return next
}

async function refresh(name: string) {
  const known = await readJson<Record<string, { source: string; installLocation: string; lastUpdated: string }>>(
    knownFile(),
    {},
  )
  const item = known[name]
  if (!item) throw new Error(`No marketplace named "${name}"`)
  if (item.installLocation.startsWith(path.join(root(), "marketplaces"))) {
    // A refresh cut off by DeV closing leaves its folder behind; clear those, but not one another DeV window is
    // still filling.
    const parent = path.dirname(item.installLocation)
    const leftover = `${path.basename(item.installLocation)}.updating-`
    for (const entry of await fs.readdir(parent).catch(() => [] as string[])) {
      const folder = path.join(parent, entry)
      const age = Date.now() - ((await fs.stat(folder).catch(() => undefined))?.mtimeMs ?? Date.now())
      if (entry.startsWith(leftover) && age > 10 * 60_000) await fs.rm(folder, { recursive: true, force: true })
    }
    const staging = `${item.installLocation}.updating-${process.pid}-${Date.now()}`
    await fetchMarketplace(item.source, staging)
    await fs.rm(item.installLocation, { recursive: true, force: true })
    await fs.rename(staging, item.installLocation)
  }
  known[name] = { ...item, lastUpdated: new Date().toISOString() }
  await writeJson(knownFile(), known)
  return (await marketplace(name))!
}

/** Removes a marketplace and the plugins installed from it. */
export async function removeMarketplace(name: string) {
  const known = await readJson<Record<string, { installLocation: string }>>(knownFile(), {})
  const item = known[name]
  if (!item) throw new Error(`No marketplace named "${name}"`)
  const installed = await readInstalled()
  for (const id of Object.keys(installed).filter((id) => id.endsWith(`@${name}`))) {
    await fs.rm(installed[id]!.installPath, { recursive: true, force: true })
    delete installed[id]
  }
  await writeJson(installedFile(), { version: 1, plugins: installed })
  if (item.installLocation.startsWith(path.join(root(), "marketplaces")))
    await fs.rm(item.installLocation, { recursive: true, force: true })
  delete known[name]
  await writeJson(knownFile(), known)
}

/**
 * Adds the marketplaces config names (DeV's own index by default, or a team's in .dev/dev.json) that this machine
 * hasn't fetched yet, and (with `refresh`) refreshes any older than half a day, as DeV's own is rebuilt twice a day.
 * It waits for that only a few seconds; a slow one finishes in the background.
 */
export async function ensure(configured: Record<string, { source: string }> | undefined, cwd: string, refresh = true) {
  const known = await readJson<Record<string, { source: string; lastUpdated: string }>>(knownFile(), {})
  for (const item of Object.values(configured ?? {})) {
    // An empty source turns a declared marketplace off, e.g. "marketplaces": { "dev": { "source": "" } }.
    if (!item?.source?.trim()) continue
    const source = normalize(item.source, cwd)
    const existing = Object.entries(known).find(([, value]) => value.source === source)
    if (!existing) {
      await addMarketplace(source, cwd).catch(() => undefined)
      continue
    }
    if (refresh && Date.now() - Date.parse(existing[1].lastUpdated) > REFRESH_MS)
      await Promise.race([updateMarketplace(existing[0]).catch(() => undefined), Bun.sleep(REFRESH_WAIT_MS)])
  }
}

/** ensure() for the command line, which has no loaded config: DeV's defaults plus the three scope files. */
export async function ensureFromFiles(project: string, refresh = false) {
  const layers = await Promise.all((["user", "project", "local"] as const).map((scope) => readConfig(scope, project)))
  const configured = Object.assign(
    {},
    DevDefaults.marketplaces as Record<string, { source: string }>,
    ...layers.map((layer) => (layer as { marketplaces?: Record<string, { source: string }> }).marketplaces ?? {}),
  )
  // Only commands that show or install from the list refresh it; the others should answer at once.
  await ensure(configured, project, refresh)
}

/** Every plugin in every added marketplace. */
export async function entries() {
  return (await marketplaces()).flatMap((item) => item.plugins)
}

/** Plugins whose name, description or tags hold every word, verified first, then by stars. */
export async function search(query: string) {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  const rank = (entry: Awaited<ReturnType<typeof entries>>[number]) =>
    Number(entry.metadata?.verified === true) * 1e12 + (typeof entry.metadata?.stars === "number" ? entry.metadata.stars : 0)
  return (await entries())
    .filter((entry) => {
      const text = [entry.name, entry.description, entry.category, ...(entry.tags ?? []), ...(entry.keywords ?? [])]
        .join(" ")
        .toLowerCase()
      return words.every((word) => text.includes(word))
    })
    .toSorted((a, b) => rank(b) - rank(a))
}

// ---------- plugins ----------

/** Installs plugin@marketplace (or a plugin name found in exactly one marketplace) and turns it on in a scope. */
export async function install(id: string, scope: Scope, project: string) {
  const entry = await find(id)
  const full = `${entry.name}@${entry.marketplace}`
  const market = (await marketplace(entry.marketplace))!
  const fetched = await fetchPlugin(entry, market)
  try {
    const manifest = mergeEntry(entry, await readPluginManifest(fetched.dir))
    // It names a folder, so "..", which would be the folder of every other plugin, can't be one.
    const version = String(manifest?.version ?? entry.version ?? fetched.sha?.slice(0, 12) ?? "unknown")
      .replace(/[^\w.+-]/g, "-")
      .replace(/^\.+/, "")
      .replace(/^$/, "unknown")
    const installPath = path.join(root(), "cache", entry.marketplace, entry.name, version)
    await fs.rm(installPath, { recursive: true, force: true })
    await fs.mkdir(path.dirname(installPath), { recursive: true })
    // Links are copied as the files they point at: the folder they point into is deleted afterwards. One that
    // leads nowhere, out of the plugin's own repo, or round in a circle is left out.
    const home = await fs.realpath(fetched.root)
    await fs.cp(fetched.dir, installPath, {
      recursive: true,
      dereference: true,
      filter: async (from) => {
        if (path.basename(from) === ".git") return false
        if (path.relative(fetched.dir, from).split(path.sep).length > MAX_DEPTH) return false
        const real = await fs.realpath(from).catch(() => undefined)
        const folder = await fs.realpath(path.dirname(from)).catch(() => "")
        if (real === undefined || folder === real || folder.startsWith(real + path.sep)) return false
        return real === home || real.startsWith(home + path.sep)
      },
    })
    if (manifest) await writeJson(path.join(installPath, MANIFEST_DIRS[0]!, "plugin.json"), manifest)
    const found = await contents(installPath)
    if (!Object.values(found).some((part) => (Array.isArray(part) ? part.length > 0 : part > 0))) {
      await fs.rm(installPath, { recursive: true, force: true })
      throw new Error(`${entry.name} has nothing DeV can use: no skills, commands, agents, hooks or servers`)
    }
    const installed = await readInstalled()
    const previous = installed[full]
    installed[full] = { installPath, version, sha: fetched.sha, installedAt: new Date().toISOString() }
    await writeJson(installedFile(), { version: 1, plugins: installed })
    if (previous && previous.installPath !== installPath)
      await fs.rm(previous.installPath, { recursive: true, force: true })
    await setEnabled(full, scope, project, true)
    return { id: full, version, installPath, contents: found, needs: await needs(full) }
  } finally {
    await fetched.cleanup()
  }
}

/** What an installed plugin asks for, such as an API key, and whether it has been given. */
export async function needs(id: string) {
  const item = (await readInstalled())[await resolveId(id)]
  if (!item) throw new Error(`${id} is not installed`)
  const manifest = (await readPluginManifest(item.installPath)) ?? {}
  const servers = [...(await serverFiles(item.installPath, manifest)), ...(await lspFiles(item.installPath, manifest))]
  return PluginValues.needs(
    { servers, options: manifest.userConfig, listed: manifest.needs },
    await PluginValues.read(await resolveId(id)),
  )
}

/** Saves what a plugin asked for. Its servers and hooks get it the next time plugins load. */
export async function configure(id: string, values: Record<string, string>) {
  const full = await resolveId(id)
  const known = new Set((await needs(full)).map((item) => item.name))
  const unknown = Object.keys(values).filter((name) => !known.has(name))
  if (unknown.length > 0)
    throw new Error(`${full} doesn't ask for ${unknown.join(", ")}. It asks for: ${[...known].join(", ") || "nothing"}`)
  await PluginValues.save(full, values)
  return full
}

/** Turns a plugin off in a scope; removes its files when no scope uses it any more. */
export async function uninstall(id: string, scope: Scope, project: string) {
  const full = await resolveId(id)
  await editConfig(scope, project, ["enabled_plugins", full], undefined)
  const users = await Promise.all(
    (["user", "project", "local"] as const).map(
      async (item) => (await readConfig(item, project)).enabled_plugins?.[full],
    ),
  )
  if (users.every((value) => value === undefined)) {
    const installed = await readInstalled()
    if (installed[full]) await fs.rm(installed[full]!.installPath, { recursive: true, force: true })
    delete installed[full]
    await writeJson(installedFile(), { version: 1, plugins: installed })
    await PluginValues.forget(full)
  }
  return full
}

export async function setEnabled(id: string, scope: Scope, project: string, enabled: boolean) {
  const code = (await codePlugins(project)).some((item) => item.id === id)
  const full = code ? id : await resolveId(id)
  await editConfig(scope, project, ["enabled_plugins", full], enabled)
  return full
}

/** Reinstalls a plugin from its marketplace's current list, when its version or commit changed. */
export async function update(id: string, project: string) {
  const full = await resolveId(id)
  const before = (await readInstalled())[full]
  // The scope stays as it was: install() rewrites the same enabled flag.
  const scope = (await scopeOf(full, project)) ?? "user"
  const after = await install(full, scope, project)
  return { id: full, from: before?.version, to: after.version }
}

export const ASSISTANT = "assistant"

/**
 * Code plugins (npm or git packages listed under `plugin`, DeV's built-ins included). Config layers only add to that
 * list, so each is switched off by its short name in enabled_plugins, and is on unless a scope says false.
 * The assistant is part of DeV and not a package, but it is switched on and off in the same place.
 */
export async function codePlugins(project: string) {
  const order = ["user", "project", "local"] as const
  const layers = await Promise.all(order.map((scope) => readConfig(scope, project)))
  const specs = [...(Flag.DEV_DISABLE_BUNDLED_DEFAULTS ? [] : DevDefaults.plugin), ...layers.flatMap((layer) => layer.plugin ?? [])]
  const named = new Map(specs.map((spec) => [ConfigPlugin.pluginNames(spec).at(-1)!, spec]))
  const items = [...named].map(([id, spec]) => ({
    id,
    version: parsePluginSpecifier(ConfigPlugin.pluginSpecifier(spec)).version,
  }))
  return [...items, { id: ASSISTANT, version: InstallationVersion }].map(({ id, version }) => ({
    id,
    version,
    enabled: layers.reduce<boolean | undefined>((value, layer) => layer.enabled_plugins?.[id] ?? value, undefined) !== false,
    scope: order.findLast((_, index) => layers[index]?.enabled_plugins?.[id] !== undefined),
    kind: "code",
    installPath: "",
    installedAt: "",
  }))
}

/** Installed plugins with where they're on, for listings. */
export async function installed(project: string) {
  const list = await readInstalled()
  const order = ["user", "project", "local"] as const
  const layers = await Promise.all(order.map(async (scope) => (await readConfig(scope, project)).enabled_plugins))
  return Object.entries(list).map(([id, item]) => ({
    id,
    ...item,
    enabled: effective(id, layers),
    // The most specific scope that mentions it.
    scope: order.findLast((_, index) => layers[index]?.[id] !== undefined),
  }))
}

/**
 * Plugins to load, from the merged config's enabled_plugins. A plugin turned on in a project file but not yet
 * installed on this machine is listed by `missing` so /plugins can offer to install it.
 */
export async function enabled(cfg: { enabled_plugins?: Record<string, boolean> }): Promise<Plugin[]> {
  const list = await readInstalled()
  return Object.entries(cfg.enabled_plugins ?? {}).flatMap(([id, on]) => {
    const item = list[id]
    if (!on || !item) return []
    const [name, market] = id.split("@") as [string, string]
    return [{ id, name, marketplace: market, root: item.installPath, data: dataDir(id) }]
  })
}

export async function missing(cfg: { enabled_plugins?: Record<string, boolean> }) {
  const list = await readInstalled()
  return Object.entries(cfg.enabled_plugins ?? {}).flatMap(([id, on]) => (on && !list[id] ? [id] : []))
}

export function dataDir(id: string) {
  return path.join(root(), "data", id.replace(/[^a-zA-Z0-9_-]/g, "-"))
}

// ---------- what a plugin brings ----------

/** A plugin's commands, agents, hooks and MCP servers, named plugin:name, with its folder variables filled in. */
export async function components(plugin: Plugin) {
  const manifest = (await readPluginManifest(plugin.root)) ?? {}
  const given = await PluginValues.read(plugin.id)
  const values = { ...PluginValues.defaults(manifest.userConfig), ...given }
  const fill = (text: string) =>
    text
      .replace(/\$\{(?:CLAUDE|DEV)_PLUGIN_ROOT\}/g, plugin.root)
      .replace(/\$\{(?:CLAUDE|DEV)_PLUGIN_DATA\}/g, plugin.data)
      .replace(/\$\{user_config\.[\w-]+\}/g, (whole) => PluginValues.fill(whole, values) ?? whole)
  // Servers start in the project's folder, so that is what its variable stands for there.
  const complete = (text: string) => PluginValues.fill(fill(text).replace(/\$\{(?:CLAUDE|DEV)_PROJECT_DIR\}/g, "."), values)
  const environment = { CLAUDE_PLUGIN_ROOT: plugin.root, CLAUDE_PLUGIN_DATA: plugin.data, ...PluginValues.environment(values) }
  const prefix = (record: Record<string, any>) =>
    Object.fromEntries(Object.entries(record).map(([key, value]) => [`${plugin.name}:${key}`, value]))

  const commands = prefix(
    Object.fromEntries(
      Object.entries(await ConfigCommand.load(plugin.root, { skipInvalid: true }).catch(() => ({}))).map(([key, value]) => [
        key,
        { ...value, template: fill(value.template), model: value.model?.includes("/") ? value.model : undefined },
      ]),
    ),
  )
  const agents = prefix(
    Object.fromEntries(
      Object.entries(await ConfigAgent.load(plugin.root, { skipInvalid: true }).catch(() => ({}))).map(([key, value]) => [
        key,
        // Plugins often name a model by a short alias ("opus", "inherit"); without a provider/ it runs on the
        // session's own model instead of failing.
        {
          ...value,
          ...(value.prompt ? { prompt: fill(value.prompt) } : {}),
          model: value.model?.includes("/") ? value.model : undefined,
        },
      ]),
    ),
  )

  const hookFiles = [
    await readJson<any>(path.join(plugin.root, "hooks", "hooks.json"), undefined),
    ...(await Promise.all(
      listOf(manifest.hooks).map((item) =>
        typeof item === "string" ? readJson<any>(inside(plugin.root, item), undefined) : { hooks: item },
      ),
    )),
  ].filter(Boolean)
  const hooks: Record<string, any[]> = {}
  for (const file of hookFiles)
    for (const [event, matchers] of Object.entries((file.hooks ?? {}) as Record<string, any[]>)) {
      if (!Array.isArray(matchers)) continue
      const usable = matchers.flatMap((matcher) => {
        // Kinds DeV doesn't know are skipped. Scripts read the plugin's folder and settings from the environment.
        const list = (matcher?.hooks ?? [])
          .filter((hook: any) => ["command", "http", "prompt", "agent"].includes(hook?.type))
          .map((hook: any) => (hook.type === "command" ? { ...hook, command: fill(hook.command), env: environment } : hook))
        return list.length > 0 ? [{ ...(matcher.matcher ? { matcher: matcher.matcher } : {}), hooks: list }] : []
      })
      if (usable.length > 0) hooks[event] = [...(hooks[event] ?? []), ...usable]
    }

  const mcp: Record<string, any> = {}
  for (const file of await serverFiles(plugin.root, manifest))
    for (const [key, server] of Object.entries(file)) {
      const converted = mcpServer(server, complete)
      if (!converted) continue
      // What its listing says the server reads from the environment, without naming it in its settings.
      const extra = Object.fromEntries(
        listOf(manifest.needs).flatMap((name) => (typeof name === "string" && given[name] ? [[name, given[name]]] : [])),
      )
      mcp[`${plugin.name}:${key}`] =
        converted.type === "local" && Object.keys(extra).length > 0
          ? { ...converted, environment: { ...extra, ...converted.environment } }
          : converted
    }

  // A language server DeV already knows is switched on, since DeV can also fetch it; others run as given.
  const lsp: Record<string, any> = {}
  const builtinLsp: string[] = []
  for (const file of await lspFiles(plugin.root, manifest))
    for (const [key, server] of Object.entries(file)) {
      if (typeof server?.command !== "string") continue
      const known = BUILTIN_LSP[path.basename(server.command)]
      if (known) {
        builtinLsp.push(known)
        continue
      }
      const command = [server.command, ...listOf(server.args)].map((part) => complete(String(part)))
      if (command.includes(undefined)) continue
      lsp[`${plugin.name}:${key}`] = {
        command,
        extensions: Object.keys(server.extensionToLanguage ?? {}),
        ...(server.env ? { env: filledOnly(server.env, complete) } : {}),
        ...(server.initializationOptions ? { initialization: server.initializationOptions } : {}),
      }
    }

  return { commands, agents, hooks, mcp, lsp, builtinLsp }
}

/**
 * Where a plugin's skills are, as globs from its folder: SKILL.md, skills/, and every folder its
 * manifest names under "skills" (a skill's own folder or a folder of skills).
 */
export async function skillPatterns(root: string) {
  const manifest = (await readPluginManifest(root)) ?? {}
  const named = listOf(manifest.skills)
    .filter((item): item is string => typeof item === "string")
    .flatMap((item) => {
      const dir = path.relative(root, inside(root, item))
      return dir ? [`${dir}/SKILL.md`, `${dir}/*/SKILL.md`] : []
    })
  // Several plugins can share one folder, each naming its own skills there: those are then all it has.
  if (manifest.strict === false && named.length > 0) return named
  return ["SKILL.md", "skills/*/SKILL.md", ...named]
}

/** What a plugin folder contains, shown before it's turned on. */
export async function contents(dir: string) {
  const plugin: Plugin = { id: "x@x", name: "x", marketplace: "x", root: dir, data: "" }
  const parts = await components(plugin)
  return {
    skills: new Set(
      (
        await Promise.all(
          (await skillPatterns(dir)).map((pattern) => Array.fromAsync(new Bun.Glob(pattern).scan({ cwd: dir, dot: true }))),
        )
      ).flat(),
    ).size,
    commands: Object.keys(parts.commands).length,
    agents: Object.keys(parts.agents).length,
    hooks: Object.values(parts.hooks).reduce((sum, list) => sum + list.length, 0),
    // From its settings, so a server still waiting for its key is named too.
    mcp: (await serverFiles(dir, (await readPluginManifest(dir)) ?? {})).flatMap(Object.keys),
    lsp: [...parts.builtinLsp, ...Object.keys(parts.lsp).map((key) => key.slice(2))],
  }
}

// ---------- helpers ----------

function normalize(input: string, cwd: string) {
  const text = input.trim()
  if (/^(\.{1,2}\/|\/|~\/)/.test(text)) return path.resolve(cwd, text.replace(/^~(?=\/)/, Global.Path.home))
  return text
}

async function fetchMarketplace(source: string, staging: string) {
  if (path.isAbsolute(source)) {
    const stat = await fs.stat(source).catch(() => undefined)
    if (!stat) throw new Error(`${source} does not exist`)
    // A folder is used in place; a marketplace.json file stands for its folder.
    return stat.isDirectory() ? source : path.dirname(path.dirname(source))
  }
  if (/^https?:\/\/.+\.json(\?.*)?$/.test(source)) {
    const response = await fetch(source)
    if (!response.ok) throw new Error(`${source} answered ${response.status}`)
    await fs.mkdir(path.join(staging, ".dev-plugin"), { recursive: true })
    await Bun.write(path.join(staging, ".dev-plugin", "marketplace.json"), await response.text())
    return staging
  }
  const [url, ref] = gitUrl(source)
  await clone(url, ref, staging)
  return staging
}

/** owner/repo[#ref] or a git URL[#ref] → clone URL and ref. */
function gitUrl(source: string): [string, string | undefined] {
  const [base, ref] = source.split("#") as [string, string | undefined]
  if (/^[\w.-]+\/[\w.-]+$/.test(base)) return [`https://github.com/${base}.git`, ref]
  if (/^(https?:\/\/|git@|ssh:\/\/|file:\/\/)/.test(base)) return [base, ref]
  throw new Error(`"${source}" is not owner/repo, a git URL, a URL to marketplace.json, or a folder`)
}

async function clone(url: string, ref: string | undefined, dest: string, sha?: string) {
  await fs.mkdir(path.dirname(dest), { recursive: true })
  // Never prompt for a password: a private repo needs credentials git already has (SSH key or helper).
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" }
  if (sha) {
    await Process.run(["git", "init", "-q", dest], { env })
    await Process.run(["git", "-C", dest, "fetch", "-q", "--depth", "1", url, sha], { env })
    await Process.run(["git", "-C", dest, "-c", "advice.detachedHead=false", "checkout", "-q", "FETCH_HEAD"], { env })
    return
  }
  await Process.run(["git", "clone", "-q", "--depth", "1", ...(ref ? ["--branch", ref] : []), url, dest], { env })
}

/** Where a plugin is in its repo when its listing names only the repo: usually the top, otherwise the folder with its manifest. */
async function pluginFolder(repo: string, name: string) {
  if (await readPluginManifest(repo)) return repo
  const manifests = await Array.fromAsync(
    new Bun.Glob("**/.{claude,dev}-plugin/plugin.json").scan({ cwd: repo, absolute: true, dot: true }),
  )
  const named = await Promise.all(
    manifests.map(async (file) => ((await readJson<any>(file, undefined))?.name === name ? [path.dirname(path.dirname(file))] : [])),
  )
  return named.flat().toSorted((a, b) => a.length - b.length)[0] ?? repo
}

/** Clones a repo but downloads only one folder's files, as some hold hundreds of plugins or a whole product. */
async function cloneFolder(url: string, ref: string | undefined, dest: string, folder: string) {
  if (!folder) return clone(url, undefined, dest, ref)
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" }
  const git = (...args: string[]) => Process.run(["git", "-C", dest, ...args], { env })
  await fs.mkdir(dest, { recursive: true })
  await git("init", "-q")
  await git("remote", "add", "origin", url)
  await git("sparse-checkout", "set", "--", folder)
  await git("fetch", "-q", "--depth", "1", "--filter=blob:none", "origin", ref ?? "HEAD")
  await git("-c", "advice.detachedHead=false", "checkout", "-q", "FETCH_HEAD")
  // A link to shared files elsewhere in the repo needs those too.
  const links = await Array.fromAsync(new Bun.Glob("**/*").scan({ cwd: path.join(dest, folder), dot: true, onlyFiles: false, absolute: true }))
  const dangling = await Promise.all(links.map((file) => fs.stat(file).then(() => false, () => true)))
  if (dangling.some(Boolean)) await git("sparse-checkout", "disable")
}

async function head(dir: string) {
  const out = await Process.text(["git", "-C", dir, "rev-parse", "HEAD"], { nothrow: true })
  return /^[0-9a-f]{40}$/.test(out.text.trim()) ? out.text.trim() : undefined
}

async function fetchPlugin(entry: Entry, market: Marketplace) {
  const source = entry.source
  const none = async () => {}
  if (typeof source === "string") {
    const dir = inside(market.root, source)
    return { dir, root: market.root, sha: await head(market.root), cleanup: none }
  }
  const staging = path.join(root(), "cache", `.fetching-${process.pid}-${Date.now()}`)
  const cleanup = () => fs.rm(staging, { recursive: true, force: true })
  try {
    const url =
      source.source === "github" && typeof source.repo === "string"
        ? `https://github.com/${source.repo}.git`
        : (source.source === "url" || source.source === "git-subdir") && typeof source.url === "string"
          ? gitUrl(source.url)[0]
          : undefined
    if (url) {
      // Some name the manifest inside the plugin's folder rather than the folder.
      const folder = "path" in source && typeof source.path === "string" ? source.path.replace(/(^|\/)\.(claude|dev)-plugin(\/.*)?$/, "") : ""
      const dir = inside(staging, folder)
      const ref = (source.sha ?? source.ref) as string | undefined
      // A listing is someone else's text: a "ref" like --upload-pack=… would be an option to git, not a branch.
      if (ref !== undefined && !/^[\w][\w./+@-]*$/.test(ref)) throw new Error(`${entry.name} names an invalid version "${ref}"`)
      await cloneFolder(url, ref, staging, path.relative(staging, dir))
      if (!(await fs.stat(dir).catch(() => undefined))?.isDirectory())
        throw new Error(`${entry.name} was moved or removed: ${url} has no folder ${folder}`)
      return { dir: folder ? dir : await pluginFolder(staging, entry.name), root: staging, sha: await head(staging), cleanup }
    }
  } catch (error) {
    await cleanup()
    throw error
  }
  // ponytail: npm, archive and command sources come later; they're rare in public marketplaces.
  throw new Error(`${entry.name} uses a "${source.source}" source, which DeV can't install yet`)
}

async function find(id: string) {
  const [name, market] = id.split("@") as [string, string | undefined]
  const all = await entries()
  const matches = all.filter((entry) => entry.name === name && (!market || entry.marketplace === market))
  if (matches.length === 0)
    throw new Error(
      `No plugin "${id}" in your marketplaces. Add one with \`devcode plugin marketplace add <owner/repo>\`.`,
    )
  if (matches.length > 1)
    throw new Error(
      `"${name}" is in several marketplaces: ${matches.map((item) => `${name}@${item.marketplace}`).join(", ")}`,
    )
  return matches[0]!
}

async function resolveId(id: string) {
  if (id.includes("@")) return id
  const ids = Object.keys(await readInstalled()).filter((item) => item.startsWith(`${id}@`))
  if (ids.length === 1) return ids[0]!
  return `${(await find(id)).name}@${(await find(id)).marketplace}`
}

async function scopeOf(id: string, project: string) {
  for (const scope of ["local", "project", "user"] as const)
    if ((await readConfig(scope, project)).enabled_plugins?.[id] !== undefined) return scope
  return undefined
}

function effective(id: string, layers: (Record<string, boolean> | undefined)[]) {
  // user, project, local: the most specific scope that mentions the plugin wins.
  return layers.reduce<boolean | undefined>((value, layer) => layer?.[id] ?? value, undefined) === true
}

async function readMarketplaceFile(dir: string) {
  for (const candidate of [
    ...MANIFEST_DIRS.map((item) => path.join(dir, item, "marketplace.json")),
    path.join(dir, "marketplace.json"),
  ]) {
    const data = await readJson<any>(candidate, undefined)
    if (data) return data
  }
  throw new Error(`No marketplace.json in ${dir}`)
}

async function readPluginManifest(dir: string) {
  for (const item of MANIFEST_DIRS) {
    const data = await readJson<any>(path.join(dir, item, "plugin.json"), undefined)
    if (data) return data
  }
  return undefined
}

/**
 * A plugin's manifest with what its marketplace entry adds. With "strict": false the entry is the whole
 * definition; otherwise the plugin's own manifest wins.
 */
function mergeEntry(entry: Entry, own: Record<string, any> | undefined) {
  const listing = entry as Entry & Record<string, unknown>
  const added = Object.fromEntries(ENTRY_FIELDS.flatMap((key) => (listing[key] === undefined ? [] : [[key, listing[key]]])))
  const needed = Array.isArray(entry.metadata?.needs) ? { needs: entry.metadata.needs } : {}
  if (Object.keys(added).length === 0 && Object.keys(needed).length === 0) return own
  return { name: entry.name, description: entry.description, ...added, ...own, ...(listing.strict === false ? added : {}), ...needed }
}

/** The MCP servers a plugin defines, one record per file or manifest entry. */
async function serverFiles(dir: string, manifest: Record<string, any>): Promise<Record<string, any>[]> {
  return definitions(dir, ".mcp.json", manifest.mcpServers, "mcpServers")
}

async function lspFiles(dir: string, manifest: Record<string, any>): Promise<Record<string, any>[]> {
  return definitions(dir, ".lsp.json", manifest.lspServers, "lspServers")
}

async function definitions(dir: string, standard: string, named: unknown, key: string) {
  const files = await Promise.all([
    readJson<any>(path.join(dir, standard), undefined),
    ...listOf(named).map((item) =>
      typeof item !== "string"
        ? item
        : item.endsWith(".json")
          ? readJson<any>(inside(dir, item), undefined)
          : undefined,
    ),
  ])
  return files.flatMap((file) => {
    const record = file?.[key] ?? file
    return record && typeof record === "object" ? [record as Record<string, any>] : []
  })
}

async function readInstalled() {
  return (await readJson<{ plugins?: Record<string, Installed> }>(installedFile(), {})).plugins ?? {}
}

/** A path inside a folder; plugin and marketplace paths may not climb out. */
function inside(base: string, relative: string) {
  const target = path.resolve(base, relative)
  if (target !== base && !target.startsWith(base + path.sep)) throw new Error(`${relative} points outside ${base}`)
  return target
}

function listOf(value: unknown): unknown[] {
  if (value === undefined) return []
  return Array.isArray(value) ? value : [value]
}

/** A server from .mcp.json in DeV's MCP config shape, or nothing while a value its address or command needs is missing. */
function mcpServer(server: any, fill: (text: string) => string | undefined) {
  if (!server || typeof server !== "object") return undefined
  if (typeof server.url === "string") {
    const url = fill(server.url)
    if (url === undefined) return undefined
    // Without its key a header is left out, so a server that also offers signing in can still ask for that.
    const headers = filledOnly(server.headers, fill)
    return {
      type: "remote" as const,
      url,
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
      ...(server.oauth?.clientId ? { oauth: oauth(server.oauth) } : {}),
    }
  }
  if (typeof server.command !== "string") return undefined
  const command = [server.command, ...listOf(server.args)].map((part) => fill(String(part)))
  if (!command.every((part): part is string => part !== undefined)) return undefined
  const environment = filledOnly(server.env, fill)
  const cwd = typeof server.cwd === "string" ? fill(server.cwd) : undefined
  return {
    type: "local" as const,
    command,
    ...(cwd ? { cwd } : {}),
    ...(Object.keys(environment).length > 0 ? { environment } : {}),
  }
}

function oauth(input: { clientId: string; callbackPort?: number; scopes?: string | string[] }) {
  return {
    clientId: input.clientId,
    ...(input.callbackPort ? { callbackPort: input.callbackPort } : {}),
    ...(input.scopes ? { scope: listOf(input.scopes).join(" ") } : {}),
  }
}

function filledOnly(record: Record<string, unknown> | undefined, fill: (text: string) => string | undefined) {
  return Object.fromEntries(
    Object.entries(record ?? {}).flatMap(([key, value]) => {
      const filled = fill(String(value))
      return filled === undefined ? [] : [[key, filled]]
    }),
  )
}

export async function configFile(scope: Scope, project: string) {
  const dir = scope === "user" ? Global.Path.config : path.join(project, Brand.CONFIG_DIR)
  const names = Brand.CONFIG_NAMES.flatMap((name) =>
    scope === "local" ? [`${name}.local.jsonc`, `${name}.local.json`] : [`${name}.jsonc`, `${name}.json`],
  )
  for (const name of names) {
    const file = path.join(dir, name)
    if (await Bun.file(file).exists()) return file
  }
  return path.join(dir, scope === "local" ? `${Brand.CONFIG_NAME}.local.json` : `${Brand.CONFIG_NAME}.json`)
}

async function readConfig(
  scope: Scope,
  project: string,
): Promise<{ enabled_plugins?: Record<string, boolean>; plugin?: ConfigPluginV1.Spec[] }> {
  const text = await fs.readFile(await configFile(scope, project), "utf8").catch(() => "{}")
  return parse(text) ?? {}
}

async function editConfig(scope: Scope, project: string, at: string[], value: unknown) {
  const file = await configFile(scope, project)
  const text = await fs.readFile(file, "utf8").catch(() => "{}\n")
  const next = applyEdits(text, modify(text, at, value, { formattingOptions: { insertSpaces: true, tabSize: 2 } }))
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, next)
}

async function readJson<T>(file: string, fallback: T): Promise<T> {
  const text = await fs.readFile(file, "utf8").catch(() => undefined)
  if (text === undefined) return fallback
  return (parse(text) as T) ?? fallback
}

async function writeJson(file: string, value: unknown) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  await fs.writeFile(file, JSON.stringify(value, null, 2) + "\n")
}

export * as Marketplace from "."
