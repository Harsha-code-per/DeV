import { expect, test } from "bun:test"
import { MessageV2 } from "../../src/session/message-v2"

const MiB = 1024 * 1024
const image = (mib: number) => ({ type: "file" as const, mediaType: "image/png", url: `data:image/png;base64,${"A".repeat(mib * MiB)}` })
const user = (...parts: object[]) => ({ id: "m", role: "user" as const, parts }) as never

test("past 25 MiB of images the oldest become a note, down to 15 MiB, and other parts stay", () => {
  const messages = [user({ type: "text", text: "look" }, image(10)), user(image(10)), user(image(10))]
  const bounded = MessageV2.boundImages(messages) as { parts: { type: string; text?: string }[] }[]
  expect(bounded[0]!.parts[0]).toEqual({ type: "text", text: "look" })
  expect(bounded[0]!.parts[1]).toEqual({ type: "text", text: MessageV2.IMAGE_REMOVED })
  // 30 MiB passes 25, so the oldest go until 15 MiB or less is left: the newest image stays.
  expect(bounded[1]!.parts[0]).toEqual({ type: "text", text: MessageV2.IMAGE_REMOVED })
  expect(bounded[2]!.parts[0]!.type).toBe("file")
})

test("under the limit, and for linked images, nothing changes", () => {
  const small = [user(image(5)), user(image(5))]
  expect(MessageV2.boundImages(small)).toBe(small)
  const linked = [user({ type: "file", mediaType: "image/png", url: "https://example.com/a.png" })]
  expect(MessageV2.boundImages(linked)).toBe(linked)
})
