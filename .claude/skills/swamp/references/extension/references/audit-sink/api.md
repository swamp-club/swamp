# Audit Sink Extensions

Deliver `swamp serve` audit events to a destination the built-in `webhook` and
`syslog` sinks do not cover (Sumo Logic, Kafka, Elasticsearch, …). If a plain
HTTPS POST or syslog is enough, configure the built-in sink instead.

## Contents

- [Export](#export)
- [Writer contract](#writer-contract)
- [Example: HTTP collector](#example-http-collector)
- [Configure the sink](#configure-the-sink)
- [Testing](#testing)
- [Publishing](#publishing)

## Export

```typescript
// extensions/auditSinks/my_sink.ts
import { z } from "npm:zod@4";

export const auditSink = {
  type: "@myorg/my-sink", // lowercase @collective/name, also the serve.yaml type
  name: "My Sink",
  description: "Sends audit events to My Service",
  configSchema: z.object({ url: z.string() }), // optional
  createSink: (config, { signal }) => ({/* writer; may be async */}),
};
```

Bundles land in `.swamp/audit-sink-bundles/`.

## Writer contract

```typescript
interface AuditSinkWriter {
  write(events: readonly AuditEvent[]): Promise<void> | void;
  flush?(): Promise<void> | void;
  close?(): Promise<void> | void;
}
```

- **Reject when delivery fails.** serve sends the same batch again after a
  growing delay (1s up to 60s). A swallowed error loses the events.
- **Expect duplicates.** A retried batch repeats events; `event.id` is unique,
  so send it as the destination's idempotency or document key.
- One `write` runs at a time and has 30s. `createSink`, `flush` and `close` have
  5s each.
- If `write` only buffers, send the buffer in `flush` and reject when that
  fails. serve does not send buffered events again, so prefer sending in
  `write`.
- Set the `content-type` the destination documents. `fetch` labels a string body
  `text/plain`, which some collectors refuse; to send no content type, pass
  bytes (`new TextEncoder().encode(body)`).
- Pass `signal` to `fetch`: it aborts when serve is done with the sink. Release
  sockets and timers in `close`.
- Events are already filtered and are copies; changing them affects nothing.
- `principalUsername`, `principalEmail` and `sourceIp` are plain text. Drop them
  in `write` if the destination must not hold them.
- Mark secret config fields `.meta({ sensitive: true })`: serve removes their
  values, and every resolved `@vault=`, `@env=` and `@file=` value, from error
  messages. Do not log config.

## Example: HTTP collector

```typescript
// extensions/auditSinks/collector.ts
import { z } from "npm:zod@4";

const configSchema = z.object({
  url: z.string().meta({ sensitive: true }),
  token: z.string().meta({ sensitive: true }).optional(),
});

export const auditSink = {
  type: "@myorg/collector",
  name: "HTTP collector",
  description: "Posts audit events as newline-delimited JSON",
  configSchema,
  createSink: (
    config: Record<string, unknown>,
    { signal }: { signal: AbortSignal },
  ) => {
    const { url, token } = config as z.infer<typeof configSchema>;
    return {
      write: async (events: readonly unknown[]) => {
        const res = await fetch(url, {
          method: "POST",
          headers: {
            "content-type": "application/x-ndjson",
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
          body: events.map((e) => JSON.stringify(e)).join("\n"),
          signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
        });
        await res.body?.cancel();
        if (!res.ok) throw new Error(`collector answered ${res.status}`);
      },
    };
  },
};
```

## Configure the sink

```yaml
# .swamp/serve.yaml
version: 2
audit:
  stores: # required: without a store, audit is off and no sink runs
    - target: repo
  sinks:
    - type: "@myorg/collector"
      config: # validated against configSchema
        url: "@vault=siem:collector-url" # @env= and @file= also work
      filter: # default is tier: management
        tier: all # management | data | all
        outcomes: [denied, failure] # optional
```

- Apply a `serve.yaml` change or an upgraded pulled extension with
  `swamp serve reload`. Restart serve after editing a local sink's source: a
  reload keeps its old code.
- At startup a sink that cannot be built is skipped with a warning, unless
  `fail-open: false`, which stops serve. A reload with one keeps the old sinks.
- A pulled type needs its collective trusted:
  `swamp extension trust add
  <collective>`, then `swamp serve reload`. Local
  types are always trusted.

## Testing

```typescript
import { assertAuditSinkExportConformance } from "@swamp-club/swamp-testing";
import { assertEquals } from "@std/assert";
import { auditSink } from "./collector.ts";

Deno.test("audit sink export conforms", async () => {
  let body = "";
  let status = 200;
  const server = Deno.serve({ port: 0, onListen: () => {} }, async (req) => {
    body = await req.text();
    return new Response(null, { status });
  });
  try {
    await assertAuditSinkExportConformance(auditSink, {
      config: { url: `http://127.0.0.1:${server.addr.port}` },
      invalidConfigs: [{}],
      assertDelivered: (events) =>
        assertEquals(body.split("\n").map((l) => JSON.parse(l)), [...events]),
      breakDestination: () => {
        status = 503;
      },
    });
  } finally {
    await server.shutdown();
  }
});
```

`createTestAuditEvent(overrides)` builds a single event for your own tests.

## Publishing

```yaml
auditSinks: [collector.ts]
minSwampVersion: "20261224.000000.0" # required; use your `swamp version`
```

Without `minSwampVersion`, push refuses: an older swamp would install the
extension and never offer the sink.
