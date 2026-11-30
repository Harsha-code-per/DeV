/** @jsxImportSource @opentui/solid */
import { describe, expect, test } from "bun:test"
import { testRender } from "@opentui/solid"
import { onMount } from "solid-js"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { ArgsProvider } from "../../../../src/context/args"
import { KVProvider, useKV } from "../../../../src/context/kv"
import { PermissionProvider, usePermission } from "../../../../src/context/permission"
import { tmpdir } from "../../../fixture/fixture"
import { TestTuiContexts } from "../../../fixture/tui-environment"

/** `saved` is what an earlier run stored in kv.json. */
async function mount(auto?: boolean, goal?: boolean, saved: Record<string, unknown> = {}) {
  const root = await tmpdir()
  const state = path.join(root.path, "state")
  await mkdir(state, { recursive: true })
  await Bun.write(path.join(state, "kv.json"), JSON.stringify(saved))
  let permission!: ReturnType<typeof usePermission>
  let kv!: ReturnType<typeof useKV>
  let done!: () => void
  const ready = new Promise<void>((resolve) => {
    done = resolve
  })
  function Probe() {
    const ctx = usePermission()
    const store = useKV()
    onMount(() => {
      permission = ctx
      kv = store
      done()
    })
    return <box />
  }
  const app = await testRender(() => (
    <TestTuiContexts directory={root.path} paths={{ home: root.path, state, worktree: root.path }}>
      <KVProvider>
        <ArgsProvider auto={auto} goal={goal}>
          <PermissionProvider>
            <Probe />
          </PermissionProvider>
        </ArgsProvider>
      </KVProvider>
    </TestTuiContexts>
  ))
  await ready
  // The saved mode arrives once kv.json has been read.
  for (let i = 0; i < 100 && !kv.ready; i++) await Bun.sleep(5)
  return { app, permission, kv }
}

const ask = (permission: string, command?: string) => ({
  sessionID: "ses_1",
  permission,
  patterns: command ? [command] : [],
  always: command ? [command.split(" ")[0] + " *"] : [],
  metadata: command ? { command } : {},
})

describe("permission modes", () => {
  test("a new install starts in auto, and manual asks for everything", async () => {
    const { app, permission } = await mount()
    expect(permission.mode).toBe("auto")
    permission.set("normal")
    expect(permission.decide(ask("edit"))).toBeUndefined()
    expect(permission.decide(ask("bash", "ls"))).toBeUndefined()
    app.renderer.destroy()
  })

  test("the mode you chose is kept for the next start, and a launch flag still wins", async () => {
    const first = await mount()
    first.permission.set("edits")
    expect(first.kv.get("permission_mode")).toBe("edits")
    first.app.renderer.destroy()
    const next = await mount(undefined, undefined, { permission_mode: "normal" })
    expect(next.permission.mode).toBe("normal")
    next.app.renderer.destroy()
    const flagged = await mount(true, undefined, { permission_mode: "normal" })
    expect(flagged.permission.mode).toBe("auto")
    flagged.app.renderer.destroy()
  })

  test("plan's own mode isn't kept, so the next start isn't stuck in it", async () => {
    const { app, permission, kv } = await mount(undefined, undefined, { permission_mode: "normal" })
    permission.set("auto", false)
    expect(permission.mode).toBe("auto")
    expect(kv.get("permission_mode")).toBe("normal")
    app.renderer.destroy()
  })

  test("accept edits approves file edits only", async () => {
    const { app, permission } = await mount()
    permission.set("edits")
    expect(permission.decide(ask("edit"))).toEqual({ reply: "once" })
    expect(permission.decide(ask("bash", "ls"))).toBeUndefined()
    expect(permission.decide(ask("webfetch"))).toBeUndefined()
    expect(permission.decide(ask("external_directory"))).toBeUndefined()
    app.renderer.destroy()
  })

  test("auto never asks: safe requests go ahead, risky ones are refused with the reason", async () => {
    const { app, permission } = await mount(true)
    expect(permission.mode).toBe("auto")
    expect(permission.decide(ask("bash", "bun test"))).toEqual({ reply: "once" })
    // Leaving the sandbox is not risky in itself: reading the person's repos with their gh login goes ahead.
    expect(
      permission.decide({ ...ask("bash", "gh repo list --limit 500"), metadata: { command: "gh repo list", sandbox: "escape" } }),
    ).toEqual({ reply: "once" })
    expect(permission.decide(ask("external_directory"))).toEqual({ reply: "once" })
    const risky = permission.decide(ask("bash", "git push --force"))
    expect(risky?.reply).toBe("reject")
    expect(risky && "message" in risky ? risky.message : "").toContain("rewrites shared git history")
    app.renderer.destroy()
  })

  test("auto asks the person when DeV repeats a refused request, since it really needs it", async () => {
    const { app, permission } = await mount(true)
    const list = ask("bash", "git push --force origin main")
    expect(permission.decide(list)?.reply).toBe("reject")
    expect(permission.decide(list)).toBeUndefined()
    expect(permission.decide(list)).toBeUndefined()
    // Another session has refused nothing yet.
    expect(permission.decide({ ...list, sessionID: "ses_2" })?.reply).toBe("reject")
    app.renderer.destroy()
  })

  test("auto asks the person after 3 different refusals in a row instead of looping", async () => {
    const { app, permission } = await mount(true)
    const replies = ["a", "b", "c"].map((branch) => permission.decide(ask("bash", `git push --force origin ${branch}`))?.reply)
    expect(replies).toEqual(["reject", "reject", "reject"])
    expect(permission.decide(ask("bash", "git push --force origin d"))).toBeUndefined()
    expect(permission.decide(ask("bash", "git push --force origin e"))?.reply).toBe("reject")
    app.renderer.destroy()
  })

  test("auto asks after 20 refusals in a session even with approvals between them", async () => {
    const { app, permission } = await mount(true)
    const replies = Array.from({ length: 20 }, (_, i) => {
      const reply = permission.decide(ask("bash", `git push --force origin b${i}`))?.reply
      if (i % 2 === 1) permission.decide(ask("bash", "ls"))
      return reply
    })
    expect(replies.every((reply) => reply === "reject")).toBe(true)
    expect(permission.decide(ask("bash", "git push --force origin last"))).toBeUndefined()
    app.renderer.destroy()
  })

  test("goal mode approves like auto and starts from the launch flag", async () => {
    const { app, permission } = await mount(false, true)
    expect(permission.mode).toBe("goal")
    expect(permission.decide(ask("edit"))).toEqual({ reply: "once" })
    expect(permission.decide(ask("bash", "sudo rm -rf /"))?.reply).toBe("reject")
    app.renderer.destroy()
  })

  test("auto keeps a list of what it refused for /permissions, newest first and without repeats", async () => {
    const { app, permission } = await mount(true)
    permission.decide(ask("bash", "git push --force"))
    permission.decide(ask("bash", "npm publish"))
    permission.decide(ask("bash", "git push --force"))
    permission.decide(ask("bash", "ls"))
    expect(permission.refused.map((item) => item.patterns[0])).toEqual(["npm publish", "git push --force"])
    expect(permission.refused[1]?.always).toEqual(["git *"])
    permission.forget(permission.refused[1]!)
    expect(permission.refused.map((item) => item.patterns[0])).toEqual(["npm publish"])
    app.renderer.destroy()
  })
})
