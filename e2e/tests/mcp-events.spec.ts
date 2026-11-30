import { expect, layer } from "@effect/vitest";
import { Clock, Effect, Schema } from "effect";
import { randomUUID } from "node:crypto";
import { scenarios } from "../test-plan.ts";
import { Api } from "../support/api.ts";
import { Actors } from "../support/actors.ts";
import { HostedLive, withHostedCase } from "../support/case.ts";
import {
  Discovered,
  EventList,
  appEvent,
  Granted,
  Occurrence,
  eventFixtures,
  secrets,
} from "../support/events.ts";

layer(HostedLive, { excludeTestServices: true })("MCP events", (it) => {
  it.effect(
    scenarios.mcpEvents.title,
    (context) =>
      withHostedCase(
        context,
        Effect.gen(function* () {
          const api = yield* Api,
            actors = yield* Actors;
          const {
            prefix,
            suffix,
            receiver,
            emitter,
            callbackUrl,
            callReceiver,
            deliveries,
            awaitDeliveries,
            events,
            emit,
            rpcAs,
            ok,
            refused,
            createKey,
            name,
          } = yield* eventFixtures;
          const key = yield* createKey(`Events ${suffix}`);
          const rpc = (method: string, params: Readonly<Record<string, unknown>> = {}) =>
            rpcAs(key.key, method, params);
          const subscribe = (
            options: { arguments?: unknown; url?: string; secret?: string; name?: string } = {},
          ) =>
            rpc("events/subscribe", {
              name: options.name ?? name,
              arguments: options.arguments ?? { repo: "acme/widgets" },
              delivery: {
                mode: "webhook",
                url: options.url ?? callbackUrl,
                secret: options.secret ?? secrets[0],
              },
              ttlMs: 60 * 60_000,
            });

          const discovered = yield* ok(Discovered, yield* rpc("server/discover"));
          expect(discovered.capabilities.events).toEqual({});
          expect(discovered.capabilities.extensions["io.modelcontextprotocol/events"]).toEqual({});
          expect(
            discovered.capabilities.extensions["io.modelcontextprotocol/skills"],
          ).toBeDefined();
          const listed = yield* ok(EventList, yield* rpc("events/list"));
          expect(listed.events.map((event) => event.name)).toEqual([appEvent]);
          expect(listed.events[0]).toMatchObject({
            delivery: ["webhook"],
            inputSchema: {
              type: "object",
              properties: { app: { type: "string" }, event: { type: "string" } },
            },
            payloadSchema: { type: "object", required: ["app", "event", "data"] },
          });
          expect(listed.events[0]?.inputSchema.required).toBeUndefined();
          expect(JSON.stringify(listed)).not.toContain(emitter.slug);
          expect(JSON.stringify(listed)).not.toContain(receiver.slug);

          expect(yield* refused(yield* subscribe({ secret: "not-a-secret" }))).toMatchObject({
            code: -32602,
            data: { field: "secret" },
          });
          expect(
            yield* refused(yield* subscribe({ name: `${emitter.slug}.issue.closed` })),
          ).toMatchObject({
            code: -32023,
            data: { kind: "event" },
          });
          expect(yield* refused(yield* subscribe({ arguments: { owner: "acme" } }))).toMatchObject({
            code: -32602,
            data: { field: "arguments" },
          });
          expect(yield* refused(yield* subscribe({ arguments: { repo: "" } }))).toMatchObject({
            code: -32602,
            data: { field: "arguments" },
          });
          expect(yield* refused(yield* subscribe({ arguments: { repo: 7 } }))).toMatchObject({
            code: -32602,
            data: { field: "arguments" },
          });
          expect(
            yield* refused(yield* subscribe({ url: `${callbackUrl}?variant=refuse` })),
          ).toMatchObject({ code: -32027, data: { reason: "challenge_failed" } });

          const startedAt = yield* Clock.currentTimeMillis;
          const granted = yield* ok(Granted, yield* subscribe());
          expect(granted.id).toMatch(/^evs_[0-9a-f]{32}$/);
          const expiresIn = Date.parse(granted.refreshBefore) - startedAt;
          expect(expiresIn).toBeGreaterThan(55 * 60_000);
          expect(expiresIn).toBeLessThanOrEqual(61 * 60_000);
          const verifications = (yield* deliveries).filter(
            (delivery) => delivery.kind === "verification" && delivery.variant === "",
          );
          expect(verifications, JSON.stringify(yield* deliveries)).toHaveLength(1);
          expect(verifications[0]).toMatchObject({ subscription: granted.id, signedBy: "0" });
          expect(verifications[0]!.webhookId).toMatch(/^msg_verification_/);
          const again = yield* ok(
            Granted,
            yield* subscribe({ arguments: { repo: "acme/widgets" } }),
          );
          expect(again.id).toBe(granted.id);
          const concurrent = yield* Effect.all(
            [
              subscribe({ arguments: { repo: "acme/concurrent" } }),
              subscribe({ arguments: { repo: "acme/concurrent" } }),
            ],
            { concurrency: 2 },
          );
          const [left, right] = yield* Effect.forEach(concurrent, (value) => ok(Granted, value));
          expect(left!.id).toBe(right!.id);
          const everything = yield* ok(Granted, yield* subscribe({ arguments: {} }));
          expect(everything.id).not.toBe(granted.id);
          const afterSecond = yield* deliveries;
          expect(
            afterSecond.filter(
              (delivery) => delivery.kind === "verification" && delivery.variant === "",
            ),
            JSON.stringify(afterSecond),
          ).toHaveLength(1);

          const rotating = yield* Effect.all(
            [
              subscribe({ arguments: { repo: "acme/rotating" }, secret: secrets[0] }),
              subscribe({ arguments: { repo: "acme/rotating" }, secret: secrets[1] }),
            ],
            { concurrency: 2 },
          );
          const [rotatedOne, rotatedTwo] = yield* Effect.forEach(rotating, (value) =>
            ok(Granted, value),
          );
          expect(rotatedOne!.id).toBe(rotatedTwo!.id);
          const rotatingEvent = yield* emit("acme/rotating", 99);
          const rotatingDelivered = yield* awaitDeliveries((all) =>
            events(all).some((delivery) => delivery.eventId === rotatingEvent),
          );
          const signedRotating = events(rotatingDelivered).find(
            (delivery) =>
              delivery.eventId === rotatingEvent && delivery.subscription === rotatedOne!.id,
          );
          expect(signedRotating?.signedBy).not.toBe("");
          const tracked = (all: Parameters<typeof events>[0]) =>
            events(all).filter((delivery) => delivery.eventId !== rotatingEvent);
          const first = yield* emit("acme/widgets", 1);
          const other = yield* emit("acme/gadgets", 2);
          const delivered = yield* awaitDeliveries((all) => tracked(all).length >= 3);
          expect(tracked(delivered)).toHaveLength(3);
          for (const delivery of tracked(delivered)) {
            expect(delivery.signedBy).toBe("0");
            const occurrence = yield* Schema.decodeUnknownEffect(Occurrence)(delivery.body);
            expect(occurrence.name).toBe(name);
            expect(delivery.webhookId).not.toBe(occurrence.eventId);
            expect(Math.abs(Number(delivery.timestamp) * 1000 - Date.now())).toBeLessThan(120_000);
            expect(Number.isNaN(Date.parse(occurrence.timestamp))).toBe(false);
          }
          const to = (subscription: string) =>
            tracked(delivered)
              .filter((delivery) => delivery.subscription === subscription)
              .map((delivery) => delivery.eventId);
          expect(to(granted.id)).toEqual([first]);
          expect(to(everything.id).sort()).toEqual([first, other].sort());
          expect(new Set(tracked(delivered).map(({ webhookId }) => webhookId)).size).toBe(3);
          const firstDelivery = tracked(delivered).find((delivery) => delivery.eventId === first);
          expect(firstDelivery, "Issue 1's delivery").toBeDefined();
          const firstBody = yield* Schema.decodeUnknownEffect(Occurrence)(firstDelivery!.body);
          expect(firstBody.data).toEqual({ title: "Issue 1", number: 1 });

          yield* emit("acme/widgets", 1, first);
          const failed = yield* api.request(
            actors.owner,
            "POST",
            `${prefix}/apps/${emitter.id}/tools/call`,
            { tool: "broken", kind: "mutation", input: { id: randomUUID() } },
          );
          expect(failed.status).not.toBe(200);
          const rolledBack = yield* api.request(
            actors.owner,
            "POST",
            `${prefix}/apps/${emitter.id}/tools/call`,
            { tool: "rolledBack", kind: "mutation", input: { id: randomUUID() } },
          );
          expect(rolledBack.status, JSON.stringify(rolledBack.body)).toBe(200);
          expect(JSON.stringify(rolledBack.body)).toContain('"count":0');
          const marker = yield* emit("acme/marker", 3);
          const marked = yield* awaitDeliveries((all) =>
            tracked(all).some((delivery) => delivery.eventId === marker),
          );
          expect(tracked(marked)).toHaveLength(4);

          expect(
            (yield* callReceiver("respond", "mutation", { statuses: { list: "500" } })).status,
          ).toBe(200);
          const retried = yield* emit("acme/widgets", 4);
          const attempts = yield* awaitDeliveries((all) => {
            const tries = events(all).filter((delivery) => delivery.eventId === retried);
            return tries.filter((delivery) => delivery.status === 200).length === 2;
          }, 150);
          const tries = events(attempts).filter((delivery) => delivery.eventId === retried);
          const failedTry = tries.find((delivery) => delivery.status === 500);
          expect(failedTry, JSON.stringify(tries)).toBeDefined();
          expect(tries).toHaveLength(3);
          const retry = tries.find(
            (delivery) =>
              delivery.status === 200 && delivery.subscription === failedTry!.subscription,
          );
          expect(retry?.webhookId).toBe(failedTry?.webhookId);
          expect(Number(retry!.timestamp)).toBeGreaterThan(Number(failedTry!.timestamp));

          expect(
            (yield* callReceiver("respond", "mutation", { statuses: { list: "410,410" } })).status,
          ).toBe(200);
          const gone = yield* emit("acme/widgets", 5);
          yield* awaitDeliveries(
            (all) => events(all).filter((delivery) => delivery.eventId === gone).length >= 2,
          );
          const afterGone = yield* emit("acme/widgets", 6);
          const settled = yield* awaitDeliveries(
            (all) => events(all).filter((delivery) => delivery.eventId === afterGone).length >= 2,
          );
          expect(events(settled).filter((delivery) => delivery.eventId === gone)).toHaveLength(2);

          const rotated = yield* ok(Granted, yield* subscribe({ secret: secrets[1] }));
          expect(rotated.id).toBe(granted.id);
          const signedTwice = yield* emit("acme/widgets", 7);
          const rotatedDeliveries = yield* awaitDeliveries(
            (all) => events(all).filter((delivery) => delivery.eventId === signedTwice).length >= 2,
          );
          const byGranted = events(rotatedDeliveries).find(
            (delivery) => delivery.eventId === signedTwice && delivery.subscription === granted.id,
          );
          expect(byGranted?.signedBy).toBe("0,1");

          const unsubscribeParams = {
            name,
            arguments: { repo: "acme/widgets" },
            delivery: { url: callbackUrl },
          };
          for (const mcpName of [null, "wrong.event"]) {
            const rejected = yield* rpcAs(key.key, "events/unsubscribe", unsubscribeParams, {
              mcpName,
              status: 400,
            });
            expect(yield* refused(rejected)).toMatchObject({ code: -32020 });
          }
          const unsubscribed = Schema.Struct({ resultType: Schema.Literal("complete") });
          yield* ok(unsubscribed, yield* rpc("events/unsubscribe", unsubscribeParams));
          for (const repo of ["acme/widgets", "acme/never-subscribed"]) {
            expect(
              yield* refused(
                yield* rpc("events/unsubscribe", {
                  ...unsubscribeParams,
                  arguments: { repo },
                }),
              ),
            ).toMatchObject({ code: -32023, data: { kind: "subscription" } });
          }
          const draftUnsubscribe = () =>
            rpcAs(
              key.key,
              "events/unsubscribe",
              {
                name,
                arguments: { repo: "acme/rotating" },
                delivery: { mode: "webhook", url: callbackUrl },
              },
              { draft: true, mcpName: null },
            );
          yield* ok(unsubscribed, yield* draftUnsubscribe());
          yield* ok(unsubscribed, yield* draftUnsubscribe());
          const afterUnsubscribe = yield* emit("acme/widgets", 8);
          const final = yield* awaitDeliveries((all) =>
            events(all).some(
              (delivery) =>
                delivery.eventId === afterUnsubscribe && delivery.subscription === everything.id,
            ),
          );
          expect(
            events(final).filter(
              (delivery) =>
                delivery.eventId === afterUnsubscribe && delivery.subscription === granted.id,
            ),
          ).toHaveLength(0);

          const otherKey = yield* createKey(`Events marker ${suffix}`);
          const markerSubscription = yield* ok(
            Granted,
            yield* rpcAs(otherKey.key, "events/subscribe", {
              name,
              arguments: {},
              delivery: {
                mode: "webhook",
                url: `${callbackUrl}?variant=marker`,
                secret: secrets[0],
              },
            }),
          );
          const revoked = yield* api.request(actors.owner, "POST", "/api/auth/api-key/delete", {
            keyId: key.id,
          });
          expect(revoked.status).toBe(200);
          const afterRevocation = yield* emit("acme/widgets", 9);
          const revokedDeliveries = yield* awaitDeliveries((all) =>
            events(all).some(
              (delivery) =>
                delivery.eventId === afterRevocation &&
                delivery.subscription === markerSubscription.id,
            ),
          );
          expect(
            events(revokedDeliveries).filter(
              (delivery) =>
                delivery.eventId === afterRevocation &&
                delivery.subscription !== markerSubscription.id,
            ),
          ).toHaveLength(0);
        }),
      ),
    { timeout: 240_000 },
  );
});
