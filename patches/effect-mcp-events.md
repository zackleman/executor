# MCP events in the Effect MCP server

`effect@4.2.1.patch` also adds the MCP Events extension's webhook methods to
the `2026-07-28` adapter, in source and distributed JavaScript:

- `McpSchema` gains the public event schemas (`EventDefinition`,
  `ListEventsParams`/`Result`, `SubscribeEventParams`/`Result`,
  `UnsubscribeEventParams`) and the [SEP-3415] event error codes. The existing
  MCP session admission error still uses `-32013`.
- `McpServer.registerEvents(handler)` and the `McpServer.events(handler)` layer
  register one handler for `events/list`, `events/subscribe` and
  `events/unsubscribe`. The layer needs `McpServer`, as `McpServer.toolkit` does
  since 4.1; a transport's `registrations` option or a layer above it provides it. Each runs with the request's `McpRequestContext`, like
  tool handlers, so it can authorize the principal. A handler fails with an MCP
  error whose code and data reach the client unchanged.
- With a handler registered, `server/discover` advertises
  `capabilities.extensions["io.modelcontextprotocol/events"]` and retains
  `capabilities.events` for existing clients. Both values are `{}`.
  The `2026-07-28` RPC group accepts the three methods. Unsubscribe accepts
  `delivery.url` and an optional legacy `delivery.mode: "webhook"`. Without a
  handler the methods return `MethodNotFound` (`404`).
- The HTTP adapter validates `Mcp-Name` on subscribe and unsubscribe when the
  client declares the extension or sends the header. Draft requests may omit it.
- Earlier protocol revisions are unchanged; the extension is defined only for
  stateless `2026-07-28` requests.

Only webhook delivery is modelled, which is what ChatGPT implements
(<https://developers.openai.com/plugins/build/mcp-events>). Poll and push
delivery, `notifications/events/*` and `gap`/`terminated` envelopes are not.
The delivery itself is the application's: Executor signs and sends it.

The declarations of the internal modules are left as released; only
`McpSchema.d.ts` and `McpServer.d.ts` describe the additions. Effect 4.2.1 serves no
events. The change is the `McpServer: serve the draft MCP events extension` commit of
the local Effect branch the patch is built from. Remove this part when an Effect
release serves events.

[SEP-3415]: https://modelcontextprotocol.io/seps/3415-events-extension
