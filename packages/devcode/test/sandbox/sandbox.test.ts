import { afterAll, describe, expect, test } from "bun:test"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { Global } from "@dev-ai/core/global"
import { Sandbox } from "../../src/sandbox"
import { tmpdir } from "../fixture/fixture"

// The real OS sandbox (bubblewrap). Tests disable it globally, so it is turned back on here.
// Only where the sandbox can really run commands: DeV's own start-up check decides, as it does for users. Where
// it can't (missing tools, or a kernel that refuses nested user namespaces, as on GitHub's Ubuntu runners), DeV
// runs commands unsandboxed and there is nothing to test.
const available = await (async () => {
  if (process.platform !== "darwin" && process.platform !== "linux") return false
  if (process.platform === "linux" && !["bwrap", "rg", "socat"].every((tool) => Bun.which(tool))) return false
  process.env["DEV_DISABLE_SANDBOX"] = "false"
  const probe = await fs.mkdtemp(path.join(os.tmpdir(), "dev-sandbox-probe-"))
  const wrapped = await Sandbox.wrap("true", [probe], "/bin/bash", { enabled: true }).finally(() => {
    process.env["DEV_DISABLE_SANDBOX"] = "true"
  })
  await Sandbox.cleanup()
  await fs.rm(probe, { recursive: true, force: true })
  return wrapped !== undefined
})()
const outside = path.join(os.homedir(), `.dev-sandbox-test-${process.pid}`)

afterAll(() => fs.rm(outside, { force: true }))

async function sh(command: string, root: string, env?: Record<string, string>) {
  process.env["DEV_DISABLE_SANDBOX"] = "false"
  const wrapped = await Sandbox.wrap(command, [root], "/bin/bash", { enabled: true }).finally(() => {
    process.env["DEV_DISABLE_SANDBOX"] = "true"
  })
  expect(wrapped).toBeDefined()
  // Async spawn: the sandbox's network proxy runs in this process.
  const proc = Bun.spawn(["/bin/bash", "-c", wrapped!], {
    cwd: root,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...env },
  })
  const result = {
    code: await proc.exited,
    out: await new Response(proc.stdout).text(),
    err: await new Response(proc.stderr).text(),
  }
  await Sandbox.cleanup()
  return result
}

describe.skipIf(!available)("shell sandbox", () => {
  test("writes inside the project, not outside it or to .env", async () => {
    await using dir = await tmpdir()
    const inside = await sh("echo ok > inside.txt && cat inside.txt", dir.path)
    expect(inside.out.trim(), `exit ${inside.code}: ${inside.err}`).toBe("ok")
    expect((await sh(`echo bad > ${outside}`, dir.path)).code).not.toBe(0)
    expect(await Bun.file(outside).exists()).toBe(false)
    expect((await sh("echo secret > .env", dir.path)).code).not.toBe(0)
  })

  test("a stop signal still ends the process once the sandbox has started", async () => {
    await using dir = await tmpdir()
    const script = path.join(dir.path, "hold.ts")
    await Bun.write(
      script,
      `import { Sandbox } from ${JSON.stringify(path.resolve(import.meta.dir, "../../src/sandbox"))}
await Sandbox.wrap("true", [${JSON.stringify(dir.path)}], "/bin/bash", { enabled: true })
console.log("ready")
setInterval(() => {}, 1000)
`,
    )
    const proc = Bun.spawn(["bun", "run", script], {
      cwd: path.resolve(import.meta.dir, "../.."),
      env: { ...process.env, DEV_DISABLE_SANDBOX: "false" },
      stdout: "pipe",
      stderr: "inherit",
    })
    const reader = proc.stdout.getReader()
    await reader.read()
    const stopped = Date.now()
    proc.kill("SIGTERM")
    expect(await proc.exited).toBe(143)
    expect(Date.now() - stopped).toBeLessThan(3000)
  }, 20_000)

  test("leaves no placeholder files in the project", async () => {
    await using dir = await tmpdir()
    await sh("true", dir.path)
    expect(await fs.readdir(dir.path, { recursive: true })).toEqual(
      (await fs.readdir(dir.path, { recursive: true })).filter((file) => !file.startsWith(".bash") && file !== ".env"),
    )
  })

  test("git add -A works, and adds real files but no placeholders", async () => {
    await using dir = await tmpdir({ git: true })
    await Bun.write(path.join(dir.path, "real.txt"), "real")
    const result = await sh("git add -A && git diff --cached --name-only", dir.path, await Sandbox.env())
    expect(result.code).toBe(0)
    expect(result.out.trim()).toBe("real.txt")
  })

  test("cannot read DeV's key store", async () => {
    await using dir = await tmpdir()
    await Bun.write(path.join(Global.Path.data, "auth.json"), '{"key":"secret"}')
    const result = await sh(`cat ${path.join(Global.Path.data, "auth.json")}`, dir.path)
    expect(result.code).not.toBe(0)
    expect(result.out).not.toContain("secret")
  })
})

test("dev.json sandbox settings add hosts and paths and unhide chosen credentials", () => {
  const settings = {
    network: { allow: ["npm.mycompany.com"] },
    filesystem: { allowWrite: ["~/shared"], allowRead: ["~/.npmrc"] },
  }
  const defaults = Sandbox.config(["/work/app"])
  const custom = Sandbox.config(["/work/app"], settings)
  expect(defaults.filesystem.denyRead).toContain(path.join(os.homedir(), ".npmrc"))
  expect(custom.filesystem.denyRead).not.toContain(path.join(os.homedir(), ".npmrc"))
  expect(custom.filesystem.denyRead).toContain(path.join(os.homedir(), ".ssh"))
  expect(custom.network.allowedDomains).toContain("npm.mycompany.com")
  expect(custom.network.allowedDomains).toContain("registry.npmjs.org")
  expect(custom.filesystem.allowWrite).toContain(path.join(os.homedir(), "shared"))
})

test("the sandbox is off unless dev.json turns it on", async () => {
  process.env["DEV_DISABLE_SANDBOX"] = "false"
  try {
    expect(await Sandbox.wrap("true", ["/work/app"], "/bin/bash")).toBeUndefined()
    expect(await Sandbox.wrap("true", ["/work/app"], "/bin/bash", { enabled: false })).toBeUndefined()
    expect(Sandbox.on()).toBe(false)
    expect(Sandbox.on({ enabled: true })).toBe(Sandbox.supported())
  } finally {
    process.env["DEV_DISABLE_SANDBOX"] = "true"
  }
})
