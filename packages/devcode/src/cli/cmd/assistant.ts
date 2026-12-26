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
      .option("model", { type: "string", alias: ["m"], describe: "model to use in the format of provider/model" }),
  handler: async (args) => {
    const problem = Desktop.problem()
    if (problem) UI.println(`${problem} Until then DeV can still use your files, commands and the web.`)
    const task = args.task?.join(" ").trim()
    await TuiThreadCommand.handler({
      ...args,
      project: Global.Path.home,
      agent: "assistant",
      prompt: task || undefined,
    } as unknown as ArgumentsCamelCase<never>)
  },
})
