import { afterAll, describe, expect, test } from "bun:test"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { Marketplace } from "../../src/marketplace"
import { ConfigPlugin } from "../../src/config/plugin"

const dir = await fs.mkdtemp(path.join(os.tmpdir(), "dev-marketplace-"))
afterAll(() => fs.rm(dir, { recursive: true, force: true }))

const write = (file: string, text: string) =>
  fs.mkdir(path.dirname(file), { recursive: true }).then(() => Bun.write(file, text))
const git = (cwd: string, ...args: string[]) =>
  Bun.spawn(["git", "-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd, stdout: "ignore", stderr: "ignore" })
    .exited

// A marketplace in the common format: one plugin in the marketplace's own repo, one in a separate git repo.
async function fixture() {
  const market = path.join(dir, "market")
  const plugin = path.join(market, "plugins", "tools")
  await write(
    path.join(market, ".claude-plugin", "marketplace.json"),
    JSON.stringify({
      name: "acme",
      owner: { name: "Acme" },
      plugins: [
        { name: "tools", source: "./plugins/tools", description: "Team tools", tags: ["review"] },
        {
          name: "remote",
          source: { source: "url", url: `file://${path.join(dir, "remote")}` },
          description: "From git",
        },
        { name: "escape", source: "../../etc", description: "Points outside" },
      ],
    }),
  )
  await write(path.join(plugin, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "tools", version: "1.2.0" }))
  await write(
    path.join(plugin, "skills", "lint", "SKILL.md"),
    "---\nname: lint\ndescription: Lint it.\n---\nRun ${CLAUDE_PLUGIN_ROOT}/lint.sh\n",
  )
  await write(
    path.join(plugin, "commands", "hello.md"),
    "---\ndescription: Say hello\n---\nHello from ${CLAUDE_PLUGIN_ROOT}\n",
  )
  await write(path.join(plugin, "agents", "reviewer.md"), "---\ndescription: Reviews code\nmodel: opus\n---\nYou review code.\n")
  await write(
    path.join(plugin, "hooks", "hooks.json"),
    JSON.stringify({
      hooks: {
        PostToolUse: [
          {
            matcher: "edit",
            hooks: [
              { type: "command", command: "${CLAUDE_PLUGIN_ROOT}/fmt.sh" },
              { type: "unknown", prompt: "x" },
            ],
          },
        ],
      },
    }),
  )
  await write(
    path.join(plugin, ".mcp.json"),
    JSON.stringify({
      mcpServers: {
        db: { command: "${CLAUDE_PLUGIN_ROOT}/db", args: ["--port", "1"], env: { A: "b" } },
        web: { type: "http", url: "https://x.example/mcp" },
      },
    }),
  )
  await git(market, "init", "-q")
  await git(market, "add", ".")
  await git(market, "commit", "-qm", "init")

  const remote = path.join(dir, "remote")
  await write(path.join(remote, "skills", "ship", "SKILL.md"), "---\nname: ship\ndescription: Ship it.\n---\nShip.\n")
  await git(remote, "init", "-q")
  await git(remote, "add", ".")
  await git(remote, "commit", "-qm", "init")
  return market
}

describe("plugin marketplaces", () => {
  test("add a marketplace, install a plugin per scope, and load what it brings", async () => {
    const market = await fixture()
    const project = path.join(dir, "project")
    await fs.mkdir(project, { recursive: true })

    const added = await Marketplace.addMarketplace(market)
    expect(added.name).toBe("acme")
    expect(added.plugins.map((item) => item.name)).toEqual(["tools", "remote", "escape"])

    const result = await Marketplace.install("tools", "project", project)
    expect(result.id).toBe("tools@acme")
    expect(result.version).toBe("1.2.0")
    expect(result.contents).toMatchObject({ skills: 1, commands: 1, agents: 1, hooks: 1, mcp: ["db", "web"] })
    const projectConfig = await Bun.file(path.join(project, ".dev", "dev.json")).json()
    expect(projectConfig.enabled_plugins).toEqual({ "tools@acme": true })

    const [plugin] = await Marketplace.enabled(projectConfig)
    const parts = await Marketplace.components(plugin!)
    expect(parts.commands["tools:hello"].template).toBe(`Hello from ${plugin!.root}`)
    expect(parts.agents["tools:reviewer"].prompt).toBe("You review code.")
    // A model alias without a provider means the session's own model.
    expect(parts.agents["tools:reviewer"].model).toBeUndefined()
    // Only hook kinds DeV runs are kept.
    expect(parts.hooks.PostToolUse).toEqual([
      {
        matcher: "edit",
        hooks: [
          {
            type: "command",
            command: `${plugin!.root}/fmt.sh`,
            env: { CLAUDE_PLUGIN_ROOT: plugin!.root, CLAUDE_PLUGIN_DATA: plugin!.data },
          },
        ],
      },
    ])
    expect(parts.mcp["tools:db"]).toEqual({
      type: "local",
      command: [`${plugin!.root}/db`, "--port", "1"],
      environment: { A: "b" },
    })
    expect(parts.mcp["tools:web"]).toEqual({ type: "remote", url: "https://x.example/mcp" })

    // The local scope (dev.local.json) overrides the project for this checkout only.
    await Marketplace.setEnabled("tools@acme", "local", project, false)
    expect((await Marketplace.installed(project)).find((item) => item.id === "tools@acme")).toMatchObject({
      enabled: false,
      scope: "local",
    })

    // Removed from every scope that used it: its files go too.
    await Marketplace.uninstall("tools@acme", "local", project)
    await Marketplace.uninstall("tools@acme", "project", project)
    expect(await Bun.file(path.join(result.installPath, "commands", "hello.md")).exists()).toBe(false)
  })

  test("skills in a folder the plugin's manifest names are found", async () => {
    const root = path.join(dir, "named-skills")
    await write(path.join(root, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "p", skills: "./.claude/skills/" }))
    await write(path.join(root, ".claude", "skills", "brand", "SKILL.md"), "---\nname: brand\ndescription: d\n---\n")
    await write(path.join(root, ".claude", "skills", "slides", "SKILL.md"), "---\nname: slides\ndescription: d\n---\n")
    expect((await Marketplace.contents(root)).skills).toBe(2)
  })

  test("a plugin from its own git repo is pinned to that commit", async () => {
    const project = path.join(dir, "project2")
    await fs.mkdir(project, { recursive: true })
    const result = await Marketplace.install("remote@acme", "local", project)
    expect(result.version).toMatch(/^[0-9a-f]{12}$/)
    expect(result.contents.skills).toBe(1)
  })

  test("a plugin path can't point outside its marketplace", async () => {
    await expect(Marketplace.install("escape@acme", "user", dir)).rejects.toThrow("points outside")
  })

  test("a marketplace named in config is fetched on first use; an empty source turns it off", async () => {
    const team = path.join(dir, "team-market")
    await write(
      path.join(team, ".dev-plugin", "marketplace.json"),
      JSON.stringify({ name: "team", owner: { name: "T" }, plugins: [{ name: "one-skill", source: "./one" }] }),
    )
    await write(path.join(team, "one", "SKILL.md"), "---\nname: one-skill\ndescription: A single skill.\n---\nDo one thing.\n")
    await Marketplace.ensure({ off: { source: "" } }, dir)
    expect((await Marketplace.marketplaces()).map((item) => item.name)).not.toContain("team")
    await Marketplace.ensure({ team: { source: team } }, dir)
    expect((await Marketplace.marketplaces()).map((item) => item.name)).toContain("team")
    // A repo that is one skill (SKILL.md at its root) installs as a skill.
    // Project scope in its own folder: user scope is shared, and later skill tests would find this skill.
    const result = await Marketplace.install("one-skill@team", "project", path.join(dir, "single"))
    expect(result.contents.skills).toBe(1)
  })

  test("a code plugin, built-in ones included, is switched off by its short name", async () => {
    const project = path.join(dir, "code")
    await write(path.join(project, ".dev", "dev.json"), JSON.stringify({ plugin: ["@acme/lint-helper@1.2.0"] }))
    expect(await Marketplace.codePlugins(project)).toContainEqual(
      expect.objectContaining({ id: "lint-helper", version: "1.2.0", enabled: true, kind: "code" }),
    )
    await Marketplace.setEnabled("lint-helper", "project", project, false)
    const item = (await Marketplace.codePlugins(project)).find((entry) => entry.id === "lint-helper")
    expect(item).toMatchObject({ enabled: false, scope: "project" })
    // DeV's own assistant is switched in the same place.
    expect(await Marketplace.codePlugins(project)).toContainEqual(expect.objectContaining({ id: "assistant", enabled: true }))
    await Marketplace.setEnabled("assistant", "project", project, false)
    expect(await Marketplace.codePlugins(project)).toContainEqual(expect.objectContaining({ id: "assistant", enabled: false }))
    // The loader skips a plugin switched off by its short name or its package name.
    expect(ConfigPlugin.pluginOff("@acme/lint-helper@1.2.0", { "lint-helper": false })).toBe(true)
    expect(ConfigPlugin.pluginOff("superpowers@git+https://github.com/obra/superpowers.git#v7.0.1", { superpowers: false })).toBe(true)
    expect(ConfigPlugin.pluginOff("@acme/lint-helper@1.2.0", { "lint-helper": true })).toBe(false)
  })

  // A marketplace can describe plugins that share one folder, or say nothing in their own.
  async function described() {
    const market = path.join(dir, "described")
    const skill = (name: string) =>
      write(path.join(market, "skills", name, "SKILL.md"), `---\nname: ${name}\ndescription: d\n---\n`)
    await Promise.all(["docx", "pdf", "art"].map(skill))
    await write(path.join(market, "servers", "readme.md"), "x")
    await write(path.join(market, "bare", "readme.md"), "x")
    await write(
      path.join(market, ".claude-plugin", "marketplace.json"),
      JSON.stringify({
        name: "described",
        owner: { name: "D" },
        plugins: [
          { name: "documents", source: "./", strict: false, skills: ["./skills/docx", "./skills/pdf"] },
          { name: "bare", source: "./bare" },
          { name: "up", source: "./up", version: ".." },
          { name: "sneaky", source: { source: "url", url: `file://${market}`, ref: "--upload-pack=touch /tmp/x" } },
          { name: "nested", source: { source: "url", url: `file://${path.join(dir, "nested")}` } },
          {
            name: "servers",
            source: "./servers",
            metadata: { needs: ["LISTED_KEY"] },
            mcpServers: {
              api: { type: "http", url: "https://x.example/${REGION:-eu}", headers: { Authorization: "Bearer ${ACME_TEST_TOKEN}" } },
              tool: { command: "tool", args: ["--key", "${ACME_TEST_TOKEN}"] },
            },
            lspServers: {
              go: { command: "gopls", extensionToLanguage: { ".go": "go" } },
              own: { command: "acme-ls", args: ["--stdio"], extensionToLanguage: { ".acme": "acme" } },
            },
          },
        ],
      }),
    )
    await write(path.join(market, "up", "SKILL.md"), "---\nname: up\ndescription: d\n---\n")
    await fs.symlink("..", path.join(market, "up", "loop"))
    await fs.symlink(os.homedir(), path.join(market, "up", "out"))
    const nested = path.join(dir, "nested")
    await write(path.join(nested, "packages", "it", ".claude-plugin", "plugin.json"), JSON.stringify({ name: "nested" }))
    await write(path.join(nested, "packages", "it", "commands", "go.md"), "---\ndescription: d\n---\nGo\n")
    await git(nested, "init", "-q")
    await git(nested, "add", ".")
    await git(nested, "commit", "-qm", "init")
    await Marketplace.addMarketplace(market)
  }

  test("a plugin defined by its marketplace entry gets exactly what the entry names", async () => {
    await described()
    const project = path.join(dir, "described-project")
    expect((await Marketplace.install("documents@described", "project", project)).contents.skills).toBe(2)
    // Its folder is inside the repo rather than at the top.
    expect((await Marketplace.install("nested@described", "project", project)).contents.commands).toBe(1)
    // A version of ".." would be the folder that holds every other plugin; links in circles or outside are left out.
    const up = await Marketplace.install("up@described", "project", project)
    expect(up.version).toBe("unknown")
    expect((await fs.readdir(up.installPath)).toSorted()).toEqual([".dev-plugin", "SKILL.md"])
    expect((await fs.readdir(path.join(up.installPath, "..", ".."))).toSorted()).toEqual(["documents", "nested", "up"])
    await expect(Marketplace.install("bare@described", "project", project)).rejects.toThrow("nothing DeV can use")
    await expect(Marketplace.install("sneaky@described", "project", project)).rejects.toThrow("invalid version")
  })

  test("a plugin's keys are asked for, kept private, and filled into its servers", async () => {
    const project = path.join(dir, "servers-project")
    const result = await Marketplace.install("servers@described", "project", project)
    expect(result.needs.map((need) => [need.name, need.secret, need.set])).toEqual([
      ["ACME_TEST_TOKEN", true, false],
      ["LISTED_KEY", true, false],
    ])
    const [plugin] = await Marketplace.enabled({ enabled_plugins: { [result.id]: true } })
    const before = await Marketplace.components(plugin!)
    // No key yet: the header is left out so signing in can still work, and a command that needs it isn't started.
    expect(before.mcp).toEqual({ "servers:api": { type: "remote", url: "https://x.example/eu" } })

    await expect(Marketplace.configure(result.id, { OTHER: "x" })).rejects.toThrow("doesn't ask for OTHER")
    await Marketplace.configure(result.id, { ACME_TEST_TOKEN: "s3cret", LISTED_KEY: "k" })
    const after = await Marketplace.components(plugin!)
    expect(after.mcp["servers:api"].headers).toEqual({ Authorization: "Bearer s3cret" })
    expect(after.mcp["servers:tool"]).toEqual({
      type: "local",
      command: ["tool", "--key", "s3cret"],
      environment: { LISTED_KEY: "k" },
    })
    const file = path.join(path.dirname(path.dirname(plugin!.data)), "values.json")
    expect((await fs.stat(file)).mode & 0o777).toBe(0o600)

    // A server DeV can fetch itself is switched on by name; another runs as the plugin says.
    expect(after.builtinLsp).toEqual(["gopls"])
    expect(after.lsp).toEqual({ "servers:own": { command: ["acme-ls", "--stdio"], extensions: [".acme"] } })

    await Marketplace.uninstall(result.id, "project", project)
    expect(await Bun.file(file).text()).not.toContain("s3cret")
  })
})
