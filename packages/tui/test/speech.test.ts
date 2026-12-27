import { expect, test } from "bun:test"
import { Speech } from "../src/speech"

test("times, prices, sizes, files and links are said in words", () => {
  const said = {
    "It's 7:45 p.m., and it starts at 9:05.": "It's seven forty five p.m., and it starts at nine oh five.",
    "The flight is ₹5,499 on 3rd January.": "The flight is five thousand four hundred ninety nine rupees on third January.",
    "I moved 23 photos to ~/Pictures/Goa, that's 1.4 GB.": "I moved twenty three photos to Pictures, Goa, that's one point four gigabytes.",
    "Fixed `package.json` in **two** places": "Fixed package dot json in two places",
    "See [the docs](https://example.com/a/b) or https://www.example.com/x?y=1": "See the docs or example dot com",
    "Call 9876543210, code 042": "Call nine eight seven six five four three two one zero, code zero four two",
    "- First, 100% done": "First, one hundred percent done",
  }
  expect(Object.keys(said).map(Speech.speakable)).toEqual(Object.values(said))
})

test("a reply can't pass options to the engine, and a long one stops at a sentence", () => {
  expect(Speech.sentences("--output-filename=/etc/x hello")[0]).not.toStartWith("-")
  const long = Speech.sentences("This is one sentence of a long reply. ".repeat(40))
  expect(long.join(" ").length).toBeLessThanOrEqual(450)
  expect(long.at(-1)).toEndWith("reply.")
  expect(Speech.sentences("```\ncode\n```")).toEqual([])
})
