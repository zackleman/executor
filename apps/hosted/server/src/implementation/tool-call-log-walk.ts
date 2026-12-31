import { ToolCallId } from "@executor-js/sdk/tool-call-log";
import { Clock, Effect, Schema } from "effect";
import type { SqlClient, Statement } from "effect/sql";
import {
  type CallAfter,
  callMatching,
  type CallMatch,
  type CallScope,
} from "./tool-call-log-matching.ts";

export interface CallSearchInput {
  readonly scope: CallScope;
  readonly now: string;
  readonly match: CallMatch;
}

export interface WalkSteps {
  readonly first: number;
  readonly fewest: number;
  readonly most: number;
  readonly millis: number;
}
const walkSteps: WalkSteps = { first: 100, fewest: 50, most: 2000, millis: 40 };
const pause = "5 millis";

const Walked = Schema.Struct({ id: ToolCallId, at: Schema.String, found: Schema.Boolean });
type Walked = typeof Walked.Type;
export type FoundCall = Pick<Walked, "id" | "at">;

const callsInSmallestIndex = (sql: Statement.Constructor, { scope, match }: CallSearchInput) => {
  const organization = sql`c.organization_id = ${scope.organization}`;
  if ("reference" in match) return { few: true, calls: sql`c.id = ${match.reference}` };
  const { run, session, connection, agent, app, tool, member } = match.filters;
  if (run !== undefined) return { few: true, calls: sql`${organization} and c.run_id = ${run}` };
  const user = scope.onlyUser ?? member;
  const calls =
    session !== undefined
      ? sql`${organization} and c.session_id = ${session}`
      : connection !== undefined
        ? sql`${organization} and c.connection_id = ${connection}`
        : agent !== undefined
          ? sql`${organization} and c.source_id = ${agent}`
          : app !== undefined && tool !== undefined
            ? sql`${organization} and c.app_id = ${app} and c.tool = ${tool}`
            : user !== undefined
              ? sql`c.user_id = ${user} and (${organization}) is true`
              : organization;
  return {
    few: false,
    calls: sql`${calls} and c.started_at >= ${match.filters.since}::timestamptz`,
  };
};

const exactTime = (sql: Statement.Constructor) =>
  sql`to_char(c.started_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

const decoded = Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(Walked)));

const step = (
  sql: SqlClient.SqlClient,
  input: CallSearchInput,
  calls: Statement.Fragment,
  after: CallAfter | undefined,
  size: number,
) =>
  sql.withTransaction(
    // external: without statistics Postgres would sort every call again for each step.
    sql`select set_config(name, 'off', true)
      from unnest(array['enable_sort', 'enable_bitmapscan', 'enable_seqscan']) name`.pipe(
      Effect.andThen(sql`select c.id, ${exactTime(sql)} as at,
          (${callMatching(sql, input)}) is true as found
        from (select * from hosted_tool_calls c where ${calls}
          ${
            after === undefined
              ? sql``
              : sql`and c.started_at <= ${after.startedAt}::timestamptz
                  and (c.started_at, c.id) < (${after.startedAt}::timestamptz, ${after.id})`
          }
          order by c.started_at desc, c.id desc limit ${size}) c
        order by c.started_at desc, c.id desc`),
      decoded,
    ),
  );

// external: PGlite answers nothing else during a statement or transaction, and cannot stop one that
// takes long. So calls are checked a few at a time, each in its own transaction, with a pause for
// other requests. A step that took long makes the next one smaller.
export const findCalls = (
  sql: SqlClient.SqlClient,
  input: CallSearchInput,
  options: { readonly after?: CallAfter | undefined; readonly wanted: number },
  steps: WalkSteps = walkSteps,
) =>
  Effect.gen(function* () {
    const { few, calls } = callsInSmallestIndex(sql, input);
    if (few)
      return yield* sql`select c.id, ${exactTime(sql)} as at, true as found
        from (select * from hosted_tool_calls c where ${calls} offset 0) c
        where ${callMatching(sql, { ...input, after: options.after })}
        order by c.started_at desc, c.id desc limit ${options.wanted}`.pipe(decoded);
    const found: Array<FoundCall> = [];
    let after = options.after;
    let size = steps.first;
    while (true) {
      const started = yield* Clock.currentTimeMillis;
      const walked: ReadonlyArray<Walked> = yield* step(sql, input, calls, after, size);
      const took = Math.max(1, (yield* Clock.currentTimeMillis) - started);
      for (const call of walked) if (call.found) found.push(call);
      const last = walked.at(-1);
      if (found.length >= options.wanted) return found.slice(0, options.wanted);
      if (last === undefined || walked.length < size) return found;
      after = { startedAt: last.at, id: last.id };
      size = Math.min(
        steps.most,
        Math.max(steps.fewest, Math.min(size * 2, Math.floor((size * steps.millis) / took))),
      );
      yield* Effect.sleep(pause);
    }
  });
