#!/usr/bin/env bun
// Writes src/provider/strengths.json: how good each model is at coding, for DeV Auto to pick by.
// Run it before a release: bun script/strengths.ts
//
// models.dev lists published benchmark scores, but every model took different ones. This puts them on one
// scale by fitting logit(score) = strength of the model + ease of the benchmark, so a model that took only
// easy tests doesn't look strong for it.
import path from "path"

type Model = { benchmarks?: { name: string; score: number; version?: string }[] }

const CODING =
  /^(deepswe|terminal-?bench|swe-?bench|aider polyglot|nl2repo|scicode|livecodebench|swe-atlas|programbench|artificial analysis coding)/i
// Pulls a model with a single score towards the average, since one result says little.
const PRIOR = 0.5
const ROUNDS = 200

const response = await fetch(`${process.env.DEV_MODELS_URL || "https://models.dev"}/models.json`)
if (!response.ok) throw new Error(`models.dev answered ${response.status}`)
const models: Record<string, Model> = await response.json()

const results = Object.entries(models).flatMap(([id, model]) => {
  // The same test is often listed at several effort levels; the best one counts.
  const best = new Map<string, number>()
  for (const item of model.benchmarks ?? []) {
    if (!CODING.test(item.name) || item.score <= 0 || item.score >= 100) continue
    const test = `${item.name.toLowerCase().replaceAll("-", "")} ${item.version ?? ""}`
    best.set(test, Math.max(best.get(test) ?? 0, item.score))
  }
  return [...best].map(([test, score]) => ({ id, test, value: Math.log(score / (100 - score)) }))
})
const byTest = Map.groupBy(results, (item) => item.test)
const byModel = Map.groupBy(results, (item) => item.id)
const ease = new Map<string, number>()
const strength = new Map<string, number>()
const sum = (values: number[]) => values.reduce((total, value) => total + value, 0)
for (let round = 0; round < ROUNDS; round++) {
  byTest.forEach((items, test) =>
    ease.set(test, sum(items.map((item) => item.value - (strength.get(item.id) ?? 0))) / items.length),
  )
  byModel.forEach((items, id) =>
    strength.set(id, sum(items.map((item) => item.value - ease.get(item.test)!)) / (items.length + PRIOR)),
  )
}
if (strength.size < 100) throw new Error(`Only ${strength.size} models have coding scores; keeping the old file`)

const sorted = [...strength].toSorted((a, b) => a[0].localeCompare(b[0]))
await Bun.write(
  path.join(import.meta.dir, "../src/provider/strengths.json"),
  JSON.stringify(Object.fromEntries(sorted.map(([id, value]) => [id, Number(value.toFixed(2))])), null, 2) + "\n",
)
console.log(`Wrote the strength of ${strength.size} models`)
