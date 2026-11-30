import { Option, Schema } from "effect"

// Asks the provider whether an API key works before DeV saves it, so a mistyped key fails at /connect instead of
// on the first message. Each check is a read-only request that costs no tokens.

// Base URLs for providers whose models.dev entry leaves `api` to the SDK's default.
const BASE: Record<string, string> = {
  openai: "https://api.openai.com/v1",
  groq: "https://api.groq.com/openai/v1",
  cerebras: "https://api.cerebras.ai/v1",
  mistral: "https://api.mistral.ai/v1",
  xai: "https://api.x.ai/v1",
  togetherai: "https://api.together.xyz/v1",
}

// Providers whose model list answers without a key, or that don't speak the OpenAI shape.
const SPECIAL: Record<string, (key: string) => [string, Record<string, string>]> = {
  anthropic: (key) => ["https://api.anthropic.com/v1/models", { "x-api-key": key, "anthropic-version": "2023-06-01" }],
  google: (key) => [`https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(key)}`, {}],
  openrouter: (key) => ["https://openrouter.ai/api/v1/key", { authorization: `Bearer ${key}` }],
  nvidia: (key) => ["https://api.nvcf.nvidia.com/v2/nvcf/functions", { authorization: `Bearer ${key}` }],
  huggingface: (key) => ["https://huggingface.co/api/whoami-v2", { authorization: `Bearer ${key}` }],
}

const decodeJson = Schema.decodeUnknownOption(Schema.UnknownFromJsonString)

export type Result = { status: "ok" | "rejected" | "unknown"; message?: string }

export async function check(input: { providerID: string; key: string; api?: string }): Promise<Result> {
  const target = request(input)
  if (!target) return { status: "unknown" }
  const response = await fetch(target[0], { headers: target[1], signal: AbortSignal.timeout(10_000) }).catch(
    () => undefined,
  )
  if (!response) return { status: "unknown", message: "The provider didn't answer, so the key wasn't checked." }
  if (response.ok) return { status: "ok" }
  // These are GET requests with no input of their own, so a 400 means the key itself was refused (Google, xAI).
  if ([400, 401, 403].includes(response.status))
    return { status: "rejected", message: reason(await response.text().catch(() => "")) }
  return { status: "unknown", message: `The provider answered ${response.status}, so the key wasn't checked.` }
}

function request(input: { providerID: string; key: string; api?: string }) {
  const special = SPECIAL[input.providerID]
  if (special) return special(input.key)
  const base = input.api ?? BASE[input.providerID]
  if (!base) return
  return [`${base.replace(/\/+$/, "")}/models`, { authorization: `Bearer ${input.key}` }] as const
}

function reason(body: string) {
  const parsed = Option.getOrUndefined(decodeJson(body)) as
    | { error?: string | { message?: string }; message?: string; detail?: string }
    | undefined
  const error = parsed?.error
  const message = (typeof error === "object" ? error?.message : error) ?? parsed?.message ?? parsed?.detail
  return typeof message === "string" && message ? message.slice(0, 200) : undefined
}

export * as ProviderKey from "./key-check"
