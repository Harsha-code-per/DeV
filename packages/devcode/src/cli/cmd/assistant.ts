import type { ArgumentsCamelCase } from "yargs"
import { Global } from "@dev-ai/core/global"
import { cmd } from "./cmd"
import { TuiThreadCommand } from "./tui"
import { Desktop } from "@/desktop"
import { UI } from "../ui"

export const AssistantCommand = cmd({
  command: "assistant [task..]",
  describe: "tell DeV what to do on this computer: it opens and uses your programs, browser and files",
  builder: (yargs) =>
    yargs
      .positional("task", { describe: "what to do; leave it out to type or speak it", type: "string", array: true })
      .option("model", { type: "string", alias: ["m"], describe: "model to use in the format of provider/model" })
      .option("window", { type: "boolean", alias: ["w"], describe: "in a small window of its own, not this terminal" })
      .option("listen", { type: "boolean", describe: "start listening, opening the window if needed; good for a key" })
      .option("done", { type: "boolean", describe: "stop listening and do what was said" })
      .option("stop", { type: "boolean", describe: "stop what the window is doing" })
      .conflicts("done", ["listen", "stop"])
      .conflicts("stop", "listen"),
  handler: async (args) => {
    const task = args.task?.join(" ").trim() || undefined
    const { Assistant } = await import("@/assistant")
    if (args.done || args.stop) {
      if (!(await Assistant.signal(args.done ? "done" : "stop"))) UI.println("The assistant's window isn't open.")
      return
    }
    const { Marketplace } = await import("@/marketplace")
    // The assistant works from the home folder, so that is where its switch is read.
    const builtin = (await Marketplace.codePlugins(Global.Path.home)).find((item) => item.id === Marketplace.ASSISTANT)
    if (!builtin?.enabled) {
      UI.println("The assistant is turned off. Turn it on in /plugins, or with `devcode plugins enable assistant`.")
      process.exitCode = 1
      return
    }
    const problem = Desktop.problem()
    if (problem) UI.println(`${problem} Until then DeV can still use your files, commands and the web.`)
    if (args.window || args.listen) {
      if (await Assistant.signal(args.listen ? "listen" : "show")) {
        if (task) UI.println("The assistant's window is already open. Give it the task there.")
        return
      }
      await Assistant.window({ task, model: args.model, listen: args.listen })
      return
    }
    await TuiThreadCommand.handler({
      ...args,
      project: Global.Path.home,
      agent: "assistant",
      prompt: task,
    } as unknown as ArgumentsCamelCase<never>)
  },
})
