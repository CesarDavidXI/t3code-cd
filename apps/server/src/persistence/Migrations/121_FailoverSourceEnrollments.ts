import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS failover_source_enrollments (
      thread_id TEXT PRIMARY KEY,
      profile TEXT NOT NULL CHECK (profile IN ('personal', 'work')),
      standby_environment_id TEXT NOT NULL,
      source_project_id TEXT NOT NULL,
      target_project_id TEXT NOT NULL,
      last_known_generation INTEGER NOT NULL CHECK (last_known_generation > 0),
      enrolled_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
});
