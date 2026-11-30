import { afterAll, expect, test } from "bun:test"
import { ProviderKey } from "../../src/provider/key-check"

const server = Bun.serve({
  port: 0,
  fetch: (request) =>
    request.headers.get("authorization") === "Bearer good"
      ? Response.json({ data: [] })
      : Response.json({ error: { message: "Invalid API Key" } }, { status: 401 }),
})
afterAll(() => server.stop(true))
const api = `http://127.0.0.1:${server.port}/v1/`

test("a key the provider accepts is ok, a refused one says why, and no known endpoint is unknown", async () => {
  expect(await ProviderKey.check({ providerID: "custom", key: "good", api })).toEqual({ status: "ok" })
  expect(await ProviderKey.check({ providerID: "custom", key: "bad", api })).toEqual({
    status: "rejected",
    message: "Invalid API Key",
  })
  expect((await ProviderKey.check({ providerID: "custom", key: "good" })).status).toBe("unknown")
})
