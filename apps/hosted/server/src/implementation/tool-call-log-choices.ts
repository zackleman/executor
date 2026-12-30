import { Effect, Schema } from "effect";
import type { SqlClient, Statement } from "effect/sql";
import { ToolCallSource, toolCallFilterChoices } from "../contracts/tool-call-log.ts";

export interface ChoiceScope {
  readonly organization: string;
  readonly since: string;
}

export interface ChoiceSteps {
  readonly choices: number;
  readonly calls: number;
}
const choiceSteps: ChoiceSteps = { choices: 25, calls: 250 };
const pause = "5 millis";

const NullableString = Schema.NullOr(Schema.String);

// external: PGlite answers nothing else during a statement or transaction, and cannot stop one that
// takes long. So every read here is a short statement of its own, with a pause for other requests.
const inSteps = <Row, E, R>(
  size: number,
  read: (last: Row | undefined) => Effect.Effect<ReadonlyArray<Row>, E, R>,
  each: (row: Row) => void,
) =>
  Effect.gen(function* () {
    let last: Row | undefined;
    while (true) {
      const rows: ReadonlyArray<Row> = yield* read(last);
      rows.forEach(each);
      if (rows.length < size) return;
      last = rows.at(-1);
      yield* Effect.sleep(pause);
    }
  });

const walked = <Row extends { readonly id: string; readonly at: number }, E, R>(
  size: number,
  since: string,
  read: (last: Row | undefined) => Effect.Effect<ReadonlyArray<Row>, E, R>,
) =>
  Effect.gen(function* () {
    const from = Date.parse(since) * 1000;
    const latest = new Map<string, Row>();
    yield* inSteps(size, read, (row) => {
      if (row.at >= from && row.at > (latest.get(row.id)?.at ?? -Infinity)) latest.set(row.id, row);
    });
    return [...latest.values()].sort((a, b) => b.at - a.at).slice(0, toolCallFilterChoices);
  });

const micros = (sql: Statement.Constructor) =>
  sql`(extract(epoch from walk.started_at) * 1000000)::float8 as at`;

const Member = Schema.Struct({
  id: Schema.String,
  at: Schema.Number,
  name: NullableString,
  email: NullableString,
  image: NullableString,
});
// external: `is true` keeps Postgres off the organization's index, where it would sort every call:
// without statistics it expects few of them. The user index already holds each user's latest first.
export const memberChoices = (
  sql: SqlClient.SqlClient,
  { organization, since }: ChoiceScope,
  size = choiceSteps.choices,
) =>
  walked(size, since, (last: typeof Member.Type | undefined) =>
    sql`with recursive walk as (
        select ${last?.id ?? ""}::text as user_id, null::text as user_name,
          null::timestamptz as started_at, 0 as step
        union all
        select next.*, walk.step + 1 from walk cross join lateral (
          select user_id, user_name, started_at from hosted_tool_calls
          where user_id > walk.user_id and (organization_id = ${organization}) is true
          order by user_id, started_at desc limit 1) next
        where walk.step < ${size}
      )
      select walk.user_id as id, ${micros(sql)}, walk.user_name as name,
        case when m.id is null then null else u.email end as email,
        case when m.id is null then null else u.image end as image
      from walk left join "user" u on u.id = walk.user_id
      left join member m on m."organizationId" = ${organization} and m."userId" = walk.user_id
      where walk.step > 0 order by walk.step`.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(Member))),
    ),
  );

const Agent = Schema.Struct({
  id: Schema.String,
  at: Schema.Number,
  name: NullableString,
  source: ToolCallSource,
  icon: NullableString,
});
export const agentChoices = (
  sql: SqlClient.SqlClient,
  { organization, since }: ChoiceScope,
  size = choiceSteps.choices,
) =>
  walked(size, since, (last: typeof Agent.Type | undefined) =>
    sql`with recursive walk as (
        select ${last?.id ?? ""}::text as source_id, null::text as source, null::text as source_name,
          null::timestamptz as started_at, 0 as step
        union all
        select next.*, walk.step + 1 from walk cross join lateral (
          select source_id, source, source_name, started_at from hosted_tool_calls
          where organization_id = ${organization} and source_id > walk.source_id
          order by source_id, started_at desc limit 1) next
        where walk.step < ${size}
      )
      select walk.source_id as id, ${micros(sql)}, walk.source_name as name, walk.source,
        (select oc.icon from "mcpGrant" g join "oauthClient" oc on oc."clientId" = g."clientId"
          where walk.source = 'agent' and g.id = walk.source_id) as icon
      from walk where walk.step > 0 order by walk.step`.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(Agent))),
    ),
  );

const Connection = Schema.Struct({ id: Schema.String, at: Schema.Number, name: NullableString });
export const connectionChoices = (
  sql: SqlClient.SqlClient,
  { organization, since }: ChoiceScope,
  size = choiceSteps.choices,
) =>
  walked(size, since, (last: typeof Connection.Type | undefined) =>
    sql`with recursive walk as (
        select ${last?.id ?? ""}::text as connection_id, null::text as connection_name,
          null::timestamptz as started_at, 0 as step
        union all
        select next.*, walk.step + 1 from walk cross join lateral (
          select connection_id, connection_name, started_at from hosted_tool_calls
          where organization_id = ${organization} and connection_id > walk.connection_id
          order by connection_id, started_at desc limit 1) next
        where walk.step < ${size}
      )
      select walk.connection_id as id, ${micros(sql)}, walk.connection_name as name
      from walk where walk.step > 0 order by walk.step`.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(Connection))),
    ),
  );

// external: Postgres runs the parts of a union all in order and stops at the limit, so an app's unnamed
// calls, and then the next app, are looked up once its named tools run out. Looked up every time, the
// calls deleted there are read again for each tool, since self-host never vacuums this table.
const Tool = Schema.Struct({
  id: Schema.String,
  at: Schema.Number,
  name: Schema.String,
  tool: NullableString,
});
export const appChoices = (
  sql: SqlClient.SqlClient,
  { organization, since }: ChoiceScope,
  size = choiceSteps.choices,
) => {
  const columns = sql`app_id, tool, app_name, started_at`;
  return walked(size, since, (last: typeof Tool.Type | undefined) =>
    sql`with recursive walk as (
        select ${last?.id ?? ""}::text as app_id, ${last?.tool ?? null}::text as tool,
          null::text as app_name, null::timestamptz as started_at, 0 as step
        union all
        select next.*, walk.step + 1 from walk cross join lateral (
          select * from (
            (select ${columns} from hosted_tool_calls
              where organization_id = ${organization} and app_id = walk.app_id and tool > walk.tool
              order by tool, started_at desc limit 1)
            union all
            (select ${columns} from hosted_tool_calls
              where organization_id = ${organization} and app_id = walk.app_id
                and walk.tool is not null and tool is null
              order by tool, started_at desc limit 1)
            union all
            (select ${columns} from hosted_tool_calls
              where organization_id = ${organization} and app_id > walk.app_id
              order by app_id, tool, started_at desc limit 1)
          ) candidates limit 1) next
        where walk.step < ${size}
      )
      select walk.app_id as id, ${micros(sql)}, walk.app_name as name, walk.tool
      from walk where walk.step > 0 order by walk.step`.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(Tool))),
    ),
  );
};

const OwnCall = Schema.Struct({
  id: Schema.String,
  at: Schema.String,
  user_name: NullableString,
  app_id: Schema.String,
  app_name: Schema.String,
  source: ToolCallSource,
  source_id: NullableString,
  source_name: NullableString,
  connection_id: NullableString,
  connection_name: NullableString,
});
type OwnCall = typeof OwnCall.Type;

// external: no index holds one user's calls by app or connection, so each call is read, newest first.
// Without statistics Postgres would sort all of them again for every step.
const ownCalls = (
  sql: SqlClient.SqlClient,
  { organization, since }: ChoiceScope,
  user: string,
  size: number,
  last: OwnCall | undefined,
) =>
  sql
    .withTransaction(
      sql`select set_config(name, 'off', true)
        from unnest(array['enable_sort', 'enable_bitmapscan', 'enable_seqscan']) name`.pipe(
        Effect.andThen(sql`select c.id, c.started_at::text as at, c.user_name, c.app_id, c.app_name,
            c.source, c.source_id, c.source_name, c.connection_id, c.connection_name
          from hosted_tool_calls c
          where c.user_id = ${user} and (c.organization_id = ${organization}) is true
            and c.started_at >= ${since}::timestamptz
            ${
              last === undefined
                ? sql``
                : sql`and c.started_at <= ${last.at}::timestamptz
                    and (c.started_at, c.id) < (${last.at}::timestamptz, ${last.id})`
            }
          order by c.started_at desc, c.id desc limit ${size}`),
      ),
    )
    .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(OwnCall))));

const Person = Schema.Struct({ email: NullableString, image: NullableString });
const Icon = Schema.Struct({ id: Schema.String, icon: NullableString });
export const ownChoices = (
  sql: SqlClient.SqlClient,
  scope: ChoiceScope,
  user: string,
  size = choiceSteps.calls,
) =>
  Effect.gen(function* () {
    const names = new Map<string, string | null>();
    const apps = new Map<string, string>();
    const agents = new Map<string, Pick<OwnCall, "source" | "source_name">>();
    const connections = new Map<string, string | null>();
    const latest = <A>(found: Map<string, A>, id: string | null, value: A) => {
      if (id !== null && !found.has(id) && found.size < toolCallFilterChoices) found.set(id, value);
    };
    yield* inSteps(
      size,
      (last: OwnCall | undefined) => ownCalls(sql, scope, user, size, last),
      (call) => {
        latest(names, user, call.user_name);
        latest(apps, call.app_id, call.app_name);
        latest(agents, call.source_id, call);
        latest(connections, call.connection_id, call.connection_name);
      },
    );
    const grants = [...agents].flatMap(([id, { source }]) => (source === "agent" ? [id] : []));
    const icons =
      grants.length === 0
        ? []
        : yield* sql`select g.id, oc.icon from "mcpGrant" g
            join "oauthClient" oc on oc."clientId" = g."clientId"
            where ${sql.in("g.id", grants)}`.pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(Icon))),
          );
    const icon = new Map(icons.map((grant) => [grant.id, grant.icon]));
    const [person] = yield* sql`select email, image from "user" where id = ${user}`.pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Schema.Array(Person))),
    );
    return {
      members: [...names].map(([id, name]) => ({
        id,
        name,
        email: person?.email ?? null,
        image: person?.image ?? null,
      })),
      apps: [...apps].map(([id, name]) => ({ id, name })),
      agents: [...agents].map(([id, { source, source_name }]) => ({
        id,
        name: source_name,
        source,
        icon: icon.get(id) ?? null,
      })),
      connections: [...connections].map(([id, name]) => ({ id, name })),
    };
  });
