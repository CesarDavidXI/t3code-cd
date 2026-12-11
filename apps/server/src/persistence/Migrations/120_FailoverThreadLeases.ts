import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS failover_thread_leases (
      thread_id TEXT PRIMARY KEY,
      profile TEXT NOT NULL CHECK (profile IN ('personal', 'work')),
      source_environment_id TEXT NOT NULL,
      standby_environment_id TEXT NOT NULL,
      owner_environment_id TEXT NOT NULL,
      source_project_id TEXT NOT NULL,
      target_project_id TEXT NOT NULL,
      generation INTEGER NOT NULL CHECK (generation > 0),
      status TEXT NOT NULL CHECK (
        status IN ('active', 'fencing', 'promoted', 'handing_back', 'unenrolled')
      ),
      lease_expires_at TEXT NOT NULL,
      fenced_at TEXT,
      last_snapshot_hash TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS failover_thread_leases_owner_expiry
    ON failover_thread_leases(profile, owner_environment_id, lease_expires_at)
  `;
});
