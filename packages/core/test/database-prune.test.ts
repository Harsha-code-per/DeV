import { expect, test } from "bun:test"
import { SqliteClient } from "@effect/sql-sqlite-bun"
import { EffectDrizzleSqlite } from "@dev-ai/effect-drizzle-sqlite"
import { Effect } from "effect"
import { sql } from "drizzle-orm"
import { Database } from "@dev-ai/core/database/database"

test("pruning keeps the newest copy of each part and message, in each session, and nothing else changes", async () => {
  const rows = await Effect.runPromise(
    Effect.gen(function* () {
      const db = yield* EffectDrizzleSqlite.makeWithDefaults()
      yield* db.run("create table event (id text primary key, aggregate_id text not null, seq integer not null, type text not null, data text not null)")
      const add = (id: string, session: string, seq: number, type: string, data: object) =>
        db.run(sql`insert into event values (${id}, ${session}, ${seq}, ${type}, ${JSON.stringify(data)})`)
      // Two sessions whose sequence numbers overlap, so a wrong comparison across sessions would show.
      yield* add("a1", "s1", 1, "message.part.updated.1", { part: { id: "p1", text: "H" } })
      yield* add("a2", "s1", 2, "message.part.updated.1", { part: { id: "p1", text: "Hello" } })
      yield* add("a3", "s1", 3, "message.updated.1", { info: { id: "m1", done: false } })
      yield* add("a4", "s1", 4, "message.updated.1", { info: { id: "m1", done: true } })
      yield* add("a5", "s1", 5, "session.updated.1", { info: { id: "s1" } })
      yield* add("b1", "s2", 1, "message.part.updated.1", { part: { id: "p1", text: "other session" } })
      yield* add("b2", "s2", 2, "message.part.updated.1", { part: { id: "p2", text: "Hi" } })
      yield* Database.prune(db)
      return yield* db.all<{ id: string }>(sql`select id from event order by id`)
    }).pipe(Effect.provide(SqliteClient.layer({ filename: ":memory:", disableWAL: true })), Effect.scoped),
  )
  expect(rows.map((row) => row.id)).toEqual(["a2", "a4", "a5", "b1", "b2"])
})
