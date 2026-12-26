import { describe, expect, test } from "bun:test"
import { APICallError, type LanguageModelV3 } from "@ai-sdk/provider"
import { AutoProvider } from "@/provider/auto"
import type { Provider } from "@/provider/provider"

const model = (providerID: string, id: string, cost = 1) =>
  ({
    id,
    providerID,
    capabilities: { toolcall: true },
    cost: { input: cost, output: cost },
    limit: { context: 100_000 },
    release_date: "2026-01-01",
  }) as unknown as Provider.Model

const fake = (result: () => Promise<unknown>) =>
  ({ doGenerate: result, doStream: result }) as unknown as LanguageModelV3

const rateLimited = new APICallError({
  message: "Too Many Requests",
  url: "https://example.com",
  requestBodyValues: {},
  statusCode: 429,
})

const tooLargePerMinute = new APICallError({
  message:
    "Request too large for model `a` on tokens per minute (TPM): Limit 8000, Requested 18980, please reduce your message size",
  url: "https://example.com",
  requestBodyValues: {},
  statusCode: 413,
})

const fullRequest = (): any => ({
  prompt: [
    {
      role: "system",
      content:
        "You are DeV.\n<available_skills>many skills</available_skills>\n<mcp_instructions>servers</mcp_instructions>\n<example>long</example>\nBe direct.\n# Ponytail\nmore rules",
    },
    {
      role: "user",
      content: [
        { type: "text", text: "<EXTREMELY_IMPORTANT>bootstrap</EXTREMELY_IMPORTANT>" },
        { type: "text", text: "hi" },
      ],
    },
  ],
  tools: [
    { type: "function", name: "bash", description: "Run a command.\n\nPages of detail.", inputSchema: {} },
    { type: "function", name: "execute", description: "Code mode.", inputSchema: {} },
  ],
})

describe("AutoProvider", () => {
  test("falls through to the next candidate on 429 and cools the failed one", async () => {
    const groq = model("groq", "a")
    const mistral = model("mistral", "b")
    const calls: string[] = []
    const lm = AutoProvider.language([
      { model: groq, language: fake(async () => (calls.push("groq"), Promise.reject(rateLimited))) },
      { model: mistral, language: fake(async () => (calls.push("mistral"), { content: [] })) },
    ])
    expect(await lm.doGenerate({ prompt: [] } as never)).toEqual({ content: [] } as never)
    expect(calls).toEqual(["groq", "mistral"])

    // groq is cooling down, so the next request ranks mistral first
    const providers = {
      groq: { id: "groq", models: { a: groq } },
      mistral: { id: "mistral", models: { b: mistral } },
    } as unknown as Record<string, Provider.Info>
    expect(AutoProvider.candidates(providers).map((m) => String(m.providerID))).toEqual(["mistral", "groq"])
  })

  test("only models confirmed free are candidates, not ones with a missing price", () => {
    const providers = {
      anyapi: { id: "anyapi", models: { unpriced: model("anyapi", "unpriced", 0) } },
      openrouter: {
        id: "openrouter",
        models: { paid: model("openrouter", "paid", 5), free: model("openrouter", "free-model:free", 0) },
      },
    } as unknown as Record<string, Provider.Info>
    expect(AutoProvider.candidates(providers).map((m) => String(m.id))).toEqual(["free-model:free"])
  })

  test("moves on when a candidate never starts responding", async () => {
    const hanging = {
      doStream: (options: { abortSignal?: AbortSignal }) =>
        new Promise((_, reject) => options.abortSignal?.addEventListener("abort", () => reject(new Error("aborted")))),
    } as unknown as LanguageModelV3
    const ok = fake(async () => ({ stream: new ReadableStream({ start: (c) => c.close() }) }))
    const lm = AutoProvider.language(
      [
        { model: model("groq", "hang"), language: hanging },
        { model: model("mistral", "ok"), language: ok },
      ],
      { firstResponseMs: 50 },
    )
    const started = Date.now()
    const result = await lm.doStream({ prompt: [] } as never)
    expect(result.stream).toBeDefined()
    expect(Date.now() - started).toBeLessThan(2000)
  })

  test("each model is asked for as much output as it allows, never less than the request", async () => {
    const asked = async (output: number | undefined, requested: number | undefined) => {
      const seen: (number | undefined)[] = []
      const lm = AutoProvider.language([
        {
          model: { ...model("mistral", `out-${output}`), limit: { context: 100_000, output } } as Provider.Model,
          language: {
            doGenerate: async (options: { maxOutputTokens?: number }) => (seen.push(options.maxOutputTokens), {}),
          } as unknown as LanguageModelV3,
        },
      ])
      await lm.doGenerate({ prompt: [], maxOutputTokens: requested } as never)
      return seen[0]
    }
    expect(await asked(40_960, 8_192)).toBe(32_000)
    expect(await asked(4_096, 8_192)).toBe(8_192)
    expect(await asked(undefined, 8_192)).toBe(8_192)
    expect(await asked(40_960, undefined)).toBeUndefined()
  })

  test("a model cut off at its allowance gets twice as much next time, unless the provider refuses", async () => {
    const seen: (number | undefined)[] = []
    const reply = { fail: false }
    const cut = { ...model("nvidia", "thinks-long"), limit: { context: 100_000, output: 8_192 } } as Provider.Model
    const lm = AutoProvider.language([
      {
        model: cut,
        language: {
          doStream: async (options: { maxOutputTokens?: number }) => {
            seen.push(options.maxOutputTokens)
            if (reply.fail)
              throw new APICallError({ message: "max_tokens", url: "https://example.com", requestBodyValues: {}, statusCode: 400 })
            return {
              stream: new ReadableStream({
                start(controller) {
                  controller.enqueue({ type: "reasoning-delta", id: "r", delta: "still thinking" })
                  controller.enqueue({ type: "finish", finishReason: { unified: "length", raw: "length" }, usage: {} })
                  controller.close()
                },
              }),
            }
          },
        } as unknown as LanguageModelV3,
      },
    ])
    const ask = async () => {
      const result = await Promise.resolve(lm.doStream({ prompt: [], maxOutputTokens: 8_192 } as never)).catch(
        () => undefined,
      )
      await result?.stream.pipeTo(new WritableStream())
    }
    await ask()
    await ask()
    await ask()
    // Doubles up to a quarter of the context window.
    expect(seen).toEqual([8_192, 16_384, 25_000])
    reply.fail = true
    await ask()
    reply.fail = false
    await ask()
    expect(seen.slice(3)).toEqual([25_000, 8_192])
  })

  test("surfaces a context overflow over later unrelated failures", async () => {
    const tooLarge = new APICallError({
      message: "request entity too large",
      url: "https://example.com",
      requestBodyValues: {},
      statusCode: 413,
    })
    const lm = AutoProvider.language([
      { model: model("test", "small"), language: fake(() => Promise.reject(tooLarge)) },
      { model: model("groq", "y"), language: fake(() => Promise.reject(rateLimited)) },
    ])
    await expect(lm.doGenerate({ prompt: [] } as never)).rejects.toBe(tooLarge as never)
  })

  test("gives a clear error with the last failure when every candidate fails", async () => {
    const lm = AutoProvider.language([{ model: model("groq", "x"), language: fake(() => Promise.reject(rateLimited)) }])
    await expect(lm.doGenerate({ prompt: [] } as never)).rejects.toThrow("No free model answered")
  })

  test("ranks free models by how often they have answered", () => {
    const flaky = model("groq", "flaky")
    const steady = model("mistral", "steady")
    const fresh = model("nvidia", "fresh")
    for (let i = 0; i < 4; i++) AutoProvider.record(flaky, false)
    for (let i = 0; i < 4; i++) AutoProvider.record(steady, true)
    expect(AutoProvider.score(fresh)).toBe(0.5)
    const providers = {
      groq: { id: "groq", models: { flaky } },
      mistral: { id: "mistral", models: { steady } },
      nvidia: { id: "nvidia", models: { fresh } },
    } as unknown as Record<string, Provider.Info>
    // Reliable first, untried in the middle (so new models still get a chance), unreliable last.
    expect(AutoProvider.candidates(providers).map((m) => String(m.id))).toEqual(["steady", "fresh", "flaky"])
  })
})

describe("AutoProvider routing", () => {
  const quota = new APICallError({
    message: "You exceeded your current quota, please check your plan and billing details.",
    url: "https://example.com",
    requestBodyValues: {},
    statusCode: 429,
  })

  test("reports progress for the session, and gives up with a clear error", async () => {
    const messages: (string | undefined)[] = []
    const unwatch = AutoProvider.watch("s1", (message) => messages.push(message))
    const first = { ...model("groq", "budget-a"), name: "Model A" } as Provider.Model
    const second = { ...model("google", "budget-b"), name: "Model B" } as Provider.Model
    const lm = AutoProvider.language([
      { model: first, language: fake(() => Promise.reject(quota)) },
      { model: second, language: fake(() => Promise.reject(quota)) },
    ])
    await expect(lm.doGenerate({ prompt: [], headers: { "X-Session-Id": "s1" } } as never)).rejects.toThrow(
      "No free model answered",
    )
    expect(messages).toContain("Model A is rate limited, trying Model B…")
    unwatch()
  })

  test("a spent quota stays cooled down across runs", () => {
    const spent = model("mistral", "spent")
    const fresh = model("mistral", "fresh")
    const now = Date.now()
    AutoProvider.cool(spent, quota, now)
    const providers = { mistral: { id: "mistral", models: { spent, fresh } } } as unknown as Record<
      string,
      Provider.Info
    >
    expect(AutoProvider.candidates(providers, now + 600_000).map((m) => String(m.id))).toEqual(["fresh", "spent"])
    expect(AutoProvider.candidates(providers, now + 3_700_000).at(-1)?.id).toBeDefined()
  })

  test("a per-minute budget too small for the request retries lean and is remembered", async () => {
    const small = model("groq", `budget-${Date.now()}`)
    const seen: any[] = []
    const lm = AutoProvider.fit(
      fake(async (...args: any[]) => {
        seen.push(args[0])
        if (seen.length === 1) throw tooLargePerMinute
        return { content: [] }
      }),
      small,
    )

    expect(await lm.doGenerate(fullRequest())).toEqual({ content: [] } as never)
    expect(seen).toHaveLength(2)
    const lean = seen[1]
    expect(lean.prompt[0].content).toBe("You are DeV.\n\n\n\nBe direct.\n")
    expect(lean.prompt[1].content).toEqual([{ type: "text", text: "hi" }])
    expect(lean.tools).toEqual([{ type: "function", name: "bash", description: "Run a command.", inputSchema: {} }])

    // The limit is learned, so the next oversized request goes lean straight away.
    await lm.doGenerate({
      ...fullRequest(),
      tools: [{ type: "function", name: "bash", description: "x".repeat(40_000) }],
    } as never)
    expect(seen).toHaveLength(3)
    expect(seen[2].tools[0].description.length).toBeLessThan(400)
  })

  test("a lean request swaps plan mode's long workflow for its short form", async () => {
    const small = model("groq", `plan-${Date.now()}`)
    const seen: any[] = []
    const lm = AutoProvider.fit(
      fake(async (...args: any[]) => {
        seen.push(args[0])
        if (seen.length === 1) throw tooLargePerMinute
        return { content: [] }
      }),
      small,
    )
    await lm.doGenerate({
      prompt: [
        {
          role: "user",
          content: [
            {
              type: "text",
              text: "<system-reminder>\nPlan mode is active.\n## Plan Workflow\npages\n</system-reminder>",
            },
          ],
        },
      ],
    } as never)
    expect(seen[1].prompt[0].content[0].text).toBe(
      "<system-reminder>\nPlan mode is active.\nRead what you need, write the plan to the plan file, then call plan_exit.\n</system-reminder>",
    )
  })

  test("other errors are not treated as a budget problem", async () => {
    const calls: string[] = []
    const lm = AutoProvider.fit(
      fake(async () => {
        calls.push("x")
        throw rateLimited
      }),
      model("groq", "other-errors"),
    )
    await expect(lm.doGenerate(fullRequest())).rejects.toBe(rateLimited)
    expect(calls).toHaveLength(1)
  })

  test("paid models are never rewritten", () => {
    const paid = fake(async () => ({ content: [] }))
    expect(AutoProvider.fit(paid, model("anthropic", "claude"))).toBe(paid)
  })

  test("a request over the budget doesn't cool the model, since smaller ones still pass", async () => {
    const small = model("groq", `no-cool-${Date.now()}`)
    AutoProvider.cool(small, tooLargePerMinute)
    const providers = { groq: { id: "groq", models: { a: small } } } as unknown as Record<string, Provider.Info>
    expect(AutoProvider.candidates(providers)).toEqual([small])
    expect(AutoProvider.score(small)).toBe(0.5)
  })

  test("waits out a short rate limit when every model refused, and says so", async () => {
    const limited = new APICallError({
      message: "Too Many Requests",
      url: "https://example.com",
      requestBodyValues: {},
      statusCode: 429,
      responseHeaders: { "retry-after": "1" },
    })
    const calls: string[] = []
    const reports: (string | undefined)[] = []
    const unwatch = AutoProvider.watch("session", (message) => reports.push(message))
    const lm = AutoProvider.language([
      {
        model: model("groq", "short-limit"),
        language: fake(async () => {
          calls.push("groq")
          if (calls.length === 1) throw limited
          return { content: [] }
        }),
      },
    ])
    expect(await lm.doGenerate({ prompt: [], headers: { "X-Session-Id": "session" } } as never)).toEqual({
      content: [],
    } as never)
    unwatch()
    expect(calls).toEqual(["groq", "groq"])
    expect(reports).toContain("Free models are rate limited, retrying in 1s…")
  })

  test("a model that can't fit even a lean request stops being a candidate", async () => {
    const tiny = model("groq", `tiny-${Date.now()}`)
    const tooSmall = new APICallError({
      message: "Request too large on tokens per minute (TPM): Limit 2000, Requested 3133",
      url: "https://example.com",
      requestBodyValues: {},
      statusCode: 413,
    })
    const lm = AutoProvider.fit(
      fake(async () => {
        throw tooSmall
      }),
      tiny,
    )
    await expect(lm.doGenerate(fullRequest())).rejects.toBe(tooSmall)
    const providers = { groq: { id: "groq", models: { a: tiny } } } as unknown as Record<string, Provider.Info>
    expect(AutoProvider.candidates(providers)).toEqual([])
  })
})

describe("AutoProvider attachments", () => {
  const seeing = (providerID: string, id: string) =>
    ({ ...model(providerID, id), name: id, capabilities: { toolcall: true, input: { image: true } } }) as Provider.Model
  const withImage = (): any => ({
    prompt: [
      {
        role: "user",
        content: [
          { type: "text", text: "what is in this picture?" },
          { type: "file", mediaType: "image/png", data: "iVBORw0KGgo=", filename: "shot.png" },
        ],
      },
    ],
    headers: { "X-Session-Id": "img" },
  })

  test("a request with an image goes to a free model that reads images, and says which one answered", async () => {
    const text = model("groq", "text-only")
    const vision = seeing("google", "gemini-vision")
    const got: { id: string; prompt: any }[] = []
    const served: string[] = []
    const unwatch = AutoProvider.watch("img", (_, model) => model && served.push(String(model.id)))
    const lm = AutoProvider.language([
      { model: text, language: fake(async () => (got.push({ id: "text", prompt: undefined }), { content: [] })) },
      {
        model: vision,
        language: {
          doGenerate: async (o: any) => (got.push({ id: "vision", prompt: o.prompt }), { content: [] }),
        } as any,
      },
    ])
    await lm.doGenerate(withImage())
    expect(got.map((call) => call.id)).toEqual(["vision"])
    expect(got[0]!.prompt[0].content[1]).toMatchObject({ type: "file", mediaType: "image/png" })
    expect(served).toEqual(["gemini-vision"])
    unwatch()
  })

  test("with no free model that reads images, the image becomes a note telling the person how to add one", async () => {
    const calls: any[] = []
    const lm = AutoProvider.language([
      {
        model: model("groq", "text-only"),
        language: { doGenerate: async (o: any) => (calls.push(o.prompt), { content: [] }) } as any,
      },
    ])
    await lm.doGenerate(withImage())
    const content = calls[0][0].content
    expect(content.some((part: any) => part.type === "file")).toBe(false)
    expect(content[1].text).toContain('Cannot read "shot.png"')
    expect(content[1].text).toContain("/connect")
  })

  test("the best image readers stay candidates even when text-only models rank higher", () => {
    const text = Array.from({ length: 10 }, (_, i) => model("groq", `t${i}`, 0))
    const vision = seeing("groq", "llama-vision")
    const providers = {
      groq: {
        id: "groq",
        models: { ...Object.fromEntries(text.map((m) => [m.id, m])), v: { ...vision, release_date: "2000-01-01" } },
      },
    } as unknown as Record<string, Provider.Info>
    expect(AutoProvider.candidates(providers).map((m) => String(m.id))).toContain("llama-vision")
  })
})

describe("AutoProvider picks the strongest model that answers", () => {
  const stream = (...parts: unknown[]) =>
    fake(async () => ({ stream: new ReadableStream({ start: (c) => (parts.forEach((p) => c.enqueue(p)), c.close()) }) }))
  const calls = () => stream({ type: "tool-call", toolCallId: "1", toolName: "ready", input: "{}" })
  const providersOf = (...models: Provider.Model[]) =>
    models.reduce<any>((all, m) => {
      all[m.providerID] ??= { id: m.providerID, models: {} }
      all[m.providerID].models[m.id] = m
      return all
    }, {}) as Record<string, Provider.Info>
  const ids = (...models: Provider.Model[]) => AutoProvider.candidates(providersOf(...models)).map((m) => String(m.id))

  test("a weaker model that has answered many times does not outrank a stronger one that also answers", () => {
    const weak = model("nvidia", "lock-weak", 0.5)
    const strong = model("groq", "lock-strong", 5)
    for (let i = 0; i < 35; i++) AutoProvider.record(weak, true)
    AutoProvider.record(strong, true)
    expect(ids(weak, strong)).toEqual(["lock-strong", "lock-weak"])
  })

  test("strength comes from what the same model costs elsewhere, since a free listing says 0", () => {
    const small = model("nvidia", "org/small", 0)
    const large = model("nvidia", "org/large", 0)
    const listing = (id: string, output: number, canonical = id) => ({
      id,
      cost: { input: 0, output },
      canonical_model_id: canonical,
    })
    AutoProvider.rate({
      nvidia: { models: { a: listing("org/small", 0), b: listing("org/large", 0) } },
      paid: { models: { a: listing("small", 0.3, "org/small"), b: listing("large", 9, "org/large") } },
    })
    expect(ids(small, large)).toEqual(["org/large", "org/small"])
  })

  test("published coding scores decide, not the price or the size", () => {
    const nemotron = model("nvidia", "score-nemotron", 9)
    const deepseek = model("amd-tokenlab", "score-deepseek", 0)
    const unscored = model("nvidia", "score-unknown", 20)
    AutoProvider.rate({
      nvidia: { models: { a: { id: "score-nemotron", canonical_model_id: "nvidia/nemotron-3.5-super-vl-120b-a12b" } } },
      "amd-tokenlab": { models: { a: { id: "score-deepseek", canonical_model_id: "deepseek/deepseek-v4.1-flash-1017" } } },
    })
    expect(ids(nemotron, unscored, deepseek)).toEqual(["score-deepseek", "score-unknown", "score-nemotron"])
  })

  test("a model that stops answering is dropped after a few failures, however good its record", () => {
    const old = model("nvidia", "drop-old", 5)
    const next = model("groq", "drop-next", 1)
    for (let i = 0; i < 40; i++) AutoProvider.record(old, true)
    AutoProvider.record(next, true)
    expect(ids(old, next)[0]).toBe("drop-old")
    for (let i = 0; i < 4; i++) AutoProvider.record(old, false)
    expect(ids(old, next)[0]).toBe("drop-next")
  })

  test("a check promotes a stronger model that answers and keeps out one that can't call tools", async () => {
    const working = model("nvidia", "check-working", 1)
    const better = model("groq", "check-better", 5)
    const chatty = model("mistral", "check-chatty", 9)
    AutoProvider.record(working, true)
    expect(ids(working, better, chatty)[0]).toBe("check-working")
    const again: string[] = []
    const list = [
      { model: working, language: fake(async () => (again.push("working"), Promise.reject(rateLimited))) },
      { model: better, language: calls() },
      { model: chatty, language: stream({ type: "text-delta", id: "1", delta: "ready" }) },
    ]
    await AutoProvider.check(list).done
    expect(ids(working, better, chatty)).toEqual(["check-better", "check-working", "check-chatty"])
    // The working model has nothing to prove, so it isn't asked.
    expect(again).toEqual([])
  })

  test("with a working model a check never delays the request; with none it waits for the first answer", async () => {
    const working = model("nvidia", "wait-working", 1)
    const hanging = model("groq", "wait-hanging", 5)
    AutoProvider.record(working, true)
    const never = fake(() => new Promise(() => {}))
    const started = Date.now()
    await AutoProvider.check([
      { model: working, language: calls() },
      { model: hanging, language: never },
    ]).ready
    expect(Date.now() - started).toBeLessThan(200)

    const first = model("mistral", "wait-first", 1)
    const stuck = model("cohere", "wait-stuck", 5)
    await AutoProvider.check(
      [
        { model: stuck, language: never },
        { model: first, language: calls() },
      ],
      { graceMs: 20 },
    ).ready
    expect(ids(stuck, first)[0]).toBe("wait-first")
  })

  test("models Google leaves out of its free tier are never used, so a key with billing isn't charged for them", () => {
    const pro = model("google", "gemini-pro", 2)
    const flash = model("google", "gemini-flash", 1.5)
    expect(ids(pro, flash)).toEqual(["gemini-flash"])
  })

  test("one provider can't fill every slot", () => {
    const many = Array.from({ length: 12 }, (_, i) => model("mistral", `slot-${i}`, 5))
    expect(ids(...many, model("nvidia", "slot-other", 1))).toContain("slot-other")
  })

  test("however many weaker models work, a stronger untried one is still offered for a check", () => {
    const weak = ["nvidia", "groq", "mistral", "cohere"].flatMap((p) =>
      Array.from({ length: 3 }, (_, i) => model(p, `${p}-works-${i}`, 1)),
    )
    weak.forEach((m) => AutoProvider.record(m, true))
    const strong = model("huggingface", "untried-strong", 9)
    const order = ids(...weak, strong)
    expect(order).toContain("untried-strong")
    // Offered for a check, but a request still goes to a model that works.
    expect(order.indexOf("untried-strong")).toBeGreaterThan(0)
  })

  test("a second request that starts during the first check waits for it too", async () => {
    const slow = model("groq", "share-slow", 5)
    const list = [
      {
        model: slow,
        language: fake(async () => {
          await Bun.sleep(80)
          return {
            stream: new ReadableStream({
              start: (c) => (c.enqueue({ type: "tool-call", toolCallId: "1", toolName: "ready", input: "{}" }), c.close()),
            }),
          }
        }),
      },
    ]
    void AutoProvider.check(list, { graceMs: 0 })
    await AutoProvider.check(list, { graceMs: 0 }).ready
    expect(AutoProvider.score(slow)).toBeGreaterThan(0.5)
  })

  test("with nothing known to work, enough models are offered that one weaker than the busy ones is found", () => {
    const busy = ["nvidia", "groq", "mistral"].flatMap((p) =>
      Array.from({ length: 3 }, (_, i) => model(p, `${p}-busy-${i}`, 9)),
    )
    expect(ids(...busy, model("cohere", "fresh-modest", 1))).toContain("fresh-modest")
  })
})
