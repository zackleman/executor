import { Effect, Schema } from "effect";
import { SqlClient } from "effect/sql";

// external: PGlite runs PostgreSQL as one process, without the background workers that normally do
// this: no autovacuum, so replaced rows are never freed, and no checkpointer, so `max_wal_size` and
// `checkpoint_timeout` do nothing and an unclean stop replays every change since the last start.

// external: a search sorts and joins every tool it may show; the 4 MB default spills that to files each time.
// The log grows in files of 16 MB. Filling a new one with zeros writes 2,048 blocks during whichever
// statement needs it, and the block filesystem already reads a missing block as zeros.
export const databaseStartParams = ["-c", "work_mem=32MB", "-c", "wal_init_zero=off"];

const compactAboveBytes = 64 * 1024 * 1024;

const Table = Schema.Tuple([Schema.Struct({ bytes: Schema.Number, counted: Schema.Boolean })]);

// external: VACUUM FULL blocks PGlite's only thread, so this runs before the host serves, and once:
// PostgreSQL has no row count (-1) for a table never vacuumed. Plain VACUUM never shrinks a table;
// run hourly, it keeps a compacted one from growing back.
export const compactToolSearch = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [{ bytes, counted }] = yield* sql`select pg_table_size(oid)::float8 as bytes,
      reltuples >= 0 as counted
    from pg_class where oid = 'executor_tool_search'::regclass`.pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Table)),
  );
  if (counted || bytes < compactAboveBytes) return;
  yield* sql`vacuum full executor_tool_search`;
  yield* sql`checkpoint`;
}).pipe(Effect.withSpan("product.database.compact_tool_search"));

export const vacuumToolSearch = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`vacuum executor_tool_search`;
  yield* sql`vacuum executor_tool_search_definitions`;
  yield* sql`vacuum executor_tool_search_listings`;
}).pipe(Effect.withSpan("product.database.vacuum_tool_search"));

// external: a checkpoint writes every changed page in one statement and stops all requests until it
// ends. At 32 MB of WAL that took over 5 seconds in production.
const checkpointAboveBytes = 4 * 1024 * 1024;

const Unsaved = Schema.Tuple([Schema.Struct({ bytes: Schema.Number })]);

// external: PostgreSQL replays all WAL since the last checkpoint after an unclean stop, and reading
// rows for the first time writes WAL too, so the limit is on size and not on time.
export const checkpointDatabase = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [{ bytes }] = yield* sql`select
      pg_wal_lsn_diff(pg_current_wal_insert_lsn(), redo_lsn)::float8 as bytes
    from pg_control_checkpoint()`.pipe(Effect.flatMap(Schema.decodeUnknownEffect(Unsaved)));
  if (bytes < checkpointAboveBytes) return;
  yield* sql`checkpoint`.pipe(
    Effect.withSpan("product.database.checkpoint", { attributes: { "database.wal.bytes": bytes } }),
  );
});
