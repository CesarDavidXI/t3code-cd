import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

type MigrationRow = { readonly id: number; readonly name: string };

const FORK_FAILOVER_MIGRATION_NAMES: ReadonlySet<string> = new Set([
  "FailoverThreadLeases",
  "FailoverSourceEnrollments",
]);

function legacyForkFailoverTrailingRows(
  history: ReadonlyArray<MigrationRow>,
  canonicalIds: ReadonlyMap<string, number>,
): ReadonlyArray<MigrationRow> {
  // Pre-rebase C3 Code builds appended these idempotent failover tables at lower migration ids.
  const trailing: Array<MigrationRow> = [];
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const row = history[index]!;
    if (!FORK_FAILOVER_MIGRATION_NAMES.has(row.name)) break;
    const canonicalId = canonicalIds.get(row.name);
    if (canonicalId === undefined || row.id >= canonicalId) break;
    trailing.push(row);
  }
  return trailing;
}

export function reconciledForkFailoverHistory(
  history: ReadonlyArray<MigrationRow>,
  canonicalIds: ReadonlyMap<string, number>,
): ReadonlyArray<MigrationRow> {
  const trailing = legacyForkFailoverTrailingRows(history, canonicalIds);
  return trailing.length === 0 ? history : history.slice(0, history.length - trailing.length);
}

export const reconcileForkFailoverMigrations = Effect.fn("reconcileForkFailoverMigrations")(
  function* (canonicalIds: ReadonlyMap<string, number>) {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const tables = yield* sql`
          SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
        `;
        if (tables.length === 0) return;
        const recorded = yield* sql<MigrationRow>`
          SELECT migration_id AS id, name FROM effect_sql_migrations ORDER BY migration_id
        `;
        const trailing = legacyForkFailoverTrailingRows(recorded, canonicalIds);
        for (const row of trailing) {
          yield* sql`
            DELETE FROM effect_sql_migrations
            WHERE migration_id = ${row.id} AND name = ${row.name}
          `;
        }
      }),
    );
  },
);
