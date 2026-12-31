import { expect } from "@effect/vitest";
import { property, tests } from "@executor-js/lab";
import { Context, Effect, Layer, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { pgliteLayer } from "../../../../packages/fumadb-effect/src/implementation/pglite.ts";
import { callMatching, type CallMatch } from "../src/implementation/tool-call-log-matching.ts";
import { migrateToolCallLog } from "../src/implementation/tool-call-log-migration.ts";
import { type FoundCalls, findCalls, totalOf } from "../src/implementation/tool-call-log-walk.ts";
import declarations from "./tool-call-log-walk.verifies.ts";

const Two = Schema.Literals(["one", "two"]);
const Call = Schema.Struct({
  organization: Schema.Literals(["here", "here", "here", "elsewhere"]),
  user: Schema.NullOr(Schema.Literals(["ada", "ben"])),
  agent: Schema.NullOr(Two),
  connection: Schema.NullOr(Two),
  session: Schema.NullOr(Two),
  run: Schema.NullOr(Two),
  app: Two,
  tool: Schema.NullOr(Two),
  status: Schema.Literals(["succeeded", "failed", "awaiting-approval"]),
  account: Schema.NullOr(Schema.Literals(["ada", "ben"])),
  minute: Schema.Int.check(Schema.isBetween({ minimum: -3, maximum: 6 })),
});
const Filters = Schema.Struct({
  member: Schema.optional(Schema.Literals(["ada", "ben"])),
  app: Schema.optional(Two),
  tool: Schema.optional(Two),
  status: Schema.optional(Schema.Literals(["succeeded", "expired", "awaiting-approval"])),
  source: Schema.optional(Schema.Literals(["agent", "dashboard"])),
  agent: Schema.optional(Two),
  connection: Schema.optional(Two),
  session: Schema.optional(Two),
  run: Schema.optional(Two),
});
const Asked = Schema.Struct({
  own: Schema.NullOr(Schema.Literals(["ada"])),
  filters: Schema.Union([Schema.Struct({}), Filters]),
  search: Schema.NullOr(Schema.Literals(["%tw%", "%ada's%", "%missing%"])),
  reference: Schema.Literals([false, false, false, false, true]),
  after: Schema.NullOr(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 29 }))),
  wanted: Schema.Literals([1, 5, 100]),
  size: Schema.Literals([1, 3, 100]),
  enough: Schema.NullOr(Schema.Literals([1, 5])),
});

const start = Date.UTC(2026, 11, 1);
const at = (minute: number) => new Date(start + minute * 60_000).toISOString();
const idOf = (index: number) => `call_${String((index * 7) % 30).padStart(14, "0")}`;
const Ids = Schema.Array(Schema.Struct({ id: Schema.String }));

const database = Effect.gen(function* () {
  const sql = Context.get(yield* Layer.build(pgliteLayer()), SqlClient.SqlClient);
  yield* sql`create table organization (id text primary key)`;
  yield* sql`create table "user" (id text primary key)`;
  yield* migrateToolCallLog.pipe(Effect.provideService(SqlClient.SqlClient, sql));
  yield* sql`insert into organization values ('here'), ('elsewhere')`;
  yield* sql`insert into "user" values ('ada'), ('ben')`;
  return sql;
}).pipe(TestClock.withLive);

type Search = typeof Asked.Type;
const searched = (
  checked: (
    search: Search,
    found: FoundCalls,
    matching: ReadonlyArray<string>,
    reached: (label: string) => void,
    calls: number,
  ) => void,
  mustReach: ReadonlyArray<string>,
) =>
  property(
    {
      calls: Schema.Array(Call).check(Schema.isBetweenLength(20, 30)),
      asked: Schema.Array(Asked).check(Schema.isBetweenLength(6, 8)),
    },
    ({ calls, asked }, { setup: sql, reached }) =>
      Effect.gen(function* () {
        yield* sql`truncate hosted_tool_calls cascade`;
        for (const [index, call] of calls.entries()) {
          const waiting = call.status === "awaiting-approval";
          yield* sql`insert into hosted_tool_calls (id, organization_id, user_id, source, source_id,
              connection_id, session_id, run_id, app_id, app_name, tool, status, approval_id,
              approval_expires_at, started_at)
            values (${idOf(index)}, ${call.organization}, ${call.user},
              ${call.agent === null ? "dashboard" : "agent"}, ${call.agent}, ${call.connection},
              ${call.session}, ${call.run}, ${call.app}, ${`App ${call.app}`}, ${call.tool},
              ${call.status}, ${waiting ? "approval" : null},
              ${waiting ? at(call.minute) : null}::timestamptz, ${at(call.minute)}::timestamptz)`;
          if (call.account !== null)
            yield* sql`insert into hosted_tool_call_accounts
              values (${idOf(index)}, 'account', ${`${call.account}'s`}, false, ${call.account})`;
        }
        for (const one of asked) {
          const { own, filters, search, reference, after, wanted, size, enough } = one;
          const match: CallMatch = reference
            ? { reference: idOf(after ?? 0) }
            : {
                filters: { since: at(0), ...filters },
                search:
                  search === null
                    ? undefined
                    : {
                        ilikePattern: search,
                        viewer: "ada",
                        nameableAppsJson: own === null ? null : JSON.stringify(["one"]),
                      },
              };
          const input = {
            scope: { organization: "here", onlyUser: own, keptSince: at(-2) },
            now: at(3),
            match,
          };
          const from = after === null ? undefined : calls[after];
          const cursor =
            after === null || from === undefined
              ? undefined
              : { startedAt: at(from.minute), id: idOf(after) };
          const matching = yield* sql`select c.id from hosted_tool_calls c
            where ${callMatching(sql, { ...input, after: cursor })}
            order by c.started_at desc, c.id desc`.pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(Ids)),
          );
          const steps = { first: size, fewest: 1, most: size, millis: 1000 };
          const found = yield* findCalls(
            sql,
            input,
            { after: cursor, wanted, enough: enough ?? wanted },
            { ...steps, patience: enough === null ? Infinity : 0 },
          );
          const all = matching.map(({ id }) => id);
          checked(one, found, all, reached, calls.length);
        }
      }).pipe(TestClock.withLive),
    { setup: database, runs: 40, mustReach },
  );

tests(declarations, {
  "finds-what-one-query-finds": searched(
    ({ reference, wanted, size, enough }, found, matching, reached, calls) => {
      const ids = found.calls.map(({ id }) => id);
      const expected = matching.slice(0, wanted);
      expect(ids).toEqual(expected.slice(0, ids.length));
      if (enough === null || !found.more) expect(ids.length).toBe(expected.length);
      else expect(ids.length).toBeGreaterThanOrEqual(Math.min(enough, wanted));
      if (ids.length === wanted) expect(found.more).toBe(true);
      else if (enough === null || size > calls) expect(found.more).toBe(false);
      if (!reference && size < ids.length)
        reached(ids.length < expected.length ? "stopped early" : "found all in steps");
    },
    ["found all in steps", "stopped early"],
  ),
  "never-counts-too-many": searched(
    (_, found, matching, reached) => {
      const { total, totalCapped } = totalOf(found);
      if (totalCapped) expect(matching.length).toBeGreaterThan(total);
      else expect(total).toBe(matching.length);
      reached(totalCapped ? "more than" : "exact");
    },
    ["more than", "exact"],
  ),
});
