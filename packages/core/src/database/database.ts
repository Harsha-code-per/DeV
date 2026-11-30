export * as Database from "./database"

import { EffectDrizzleSqlite } from "@dev-ai/effect-drizzle-sqlite"
import { layer as sqliteLayer } from "#sqlite"
import { Context, Effect, Layer } from "effect"
import { Global } from "../global"
import { Flag } from "../flag/flag"
import { isAbsolute, join } from "path"
import fs from "fs"
import { DatabaseMigration } from "./migration"
import { InstallationChannel } from "../installation/version"
import { makeGlobalNode } from "../effect/app-node"

const makeDatabase = EffectDrizzleSqlite.makeWithDefaults()
type DatabaseShape = Effect.Success<typeof makeDatabase>

export interface Interface {
  db: DatabaseShape
}

export class Service extends Context.Service<Service, Interface>()("@dev-ai/v2/storage/Database") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const db = yield* makeDatabase

    yield* db.run("PRAGMA journal_mode = WAL")
    yield* db.run("PRAGMA synchronous = NORMAL")
    yield* db.run("PRAGMA busy_timeout = 5000")
    yield* db.run("PRAGMA cache_size = -64000")
    yield* db.run("PRAGMA foreign_keys = ON")
    yield* db.run("PRAGMA wal_checkpoint(PASSIVE)")
    yield* DatabaseMigration.apply(db)
    // Once a day, in the background so startup never waits for it.
    const marker = join(Global.Path.state, "db-pruned")
    const last = fs.existsSync(marker) ? fs.statSync(marker).mtimeMs : 0
    if (Date.now() - last > 86_400_000)
      yield* prune(db).pipe(
        Effect.tap(() => Effect.sync(() => (fs.mkdirSync(Global.Path.state, { recursive: true }), fs.writeFileSync(marker, "")))),
        Effect.ignore,
        Effect.forkDetach,
      )

    return { db }
  }).pipe(Effect.orDie),
)

/**
 * Every change to a message or a part is logged with a full copy of it, so a long answer streamed in many
 * steps was stored many times over (on one machine the log was 211 MB beside 96 MB of messages). Only the
 * newest copy of each is kept: replaying the log still ends in the same state.
 */
export function prune(db: DatabaseShape) {
  const superseded = (type: string, id: string) =>
    `delete from event where rowid in (select r from (select rowid r, row_number() over (partition by aggregate_id, json_extract(data, '${id}') order by seq desc) n from event where type = '${type}') where n > 1)`
  return db
    .run(superseded("message.part.updated.1", "$.part.id"))
    .pipe(Effect.andThen(db.run(superseded("message.updated.1", "$.info.id"))))
}

/** prune(), then give the freed space back to the disk. */
export function compact(db: DatabaseShape) {
  return prune(db).pipe(Effect.andThen(db.run("VACUUM")))
}

export function layerFromPath(filename: string) {
  return layer.pipe(Layer.provide(sqliteLayer({ filename })))
}

export function path() {
  if (Flag.DEV_DB) {
    if (Flag.DEV_DB === ":memory:" || isAbsolute(Flag.DEV_DB)) return Flag.DEV_DB
    return join(Global.Path.data, Flag.DEV_DB)
  }
  if (
    ["latest", "beta", "prod"].includes(InstallationChannel) ||
    process.env.DEV_DISABLE_CHANNEL_DB === "1" ||
    process.env.DEV_DISABLE_CHANNEL_DB === "true"
  )
    return join(Global.Path.data, "dev.db")
  const channel = InstallationChannel.replace(/[^a-zA-Z0-9._-]/g, "-")
  return join(Global.Path.data, `dev-${channel}.db`)
}

// Resolved when the layer is built, not at import, so a changed Flag.DEV_DB (embedded hosts, tests) takes effect.
export const node = makeGlobalNode({
  service: Service,
  layer: Layer.unwrap(Effect.sync(() => layerFromPath(path()))),
  deps: [],
})
