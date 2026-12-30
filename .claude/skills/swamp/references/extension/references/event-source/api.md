# Event Source Extensions

Watch an external system (a queue, a topic, a feed) and emit each of its events
to swamp.

`swamp serve` runs the sources `serve.yaml` names and sends each event as a
workflow signal: see [Event Sources](../../../serve/guide.md#event-sources). If
the external system can call an HTTP endpoint, prefer a webhook.

## Contents

- [Export](#export)
- [Contract](#contract)
- [Example: polled queue](#example-polled-queue)
- [Testing](#testing)
- [Publishing](#publishing)

## Export

```typescript
// extensions/eventSources/my_source.ts
import { z } from "npm:zod@4";

export const eventSource = {
  type: "@myorg/my-source", // lowercase @collective/name
  name: "My Source",
  description: "Emits the events of My Service",
  configSchema: z.object({ url: z.string() }), // optional
  create: (config) => ({/* source; may be async */}),
};
```

Bundles land in `.swamp/event-source-bundles/`.

## Contract

```typescript
interface EventSource {
  run(context: {
    emit(event: SourceEvent): Promise<void>;
    signal: AbortSignal;
  }): Promise<void>;
}
interface SourceEvent {
  id: string;
  body: unknown; // plain JSON
  attributes?: Record<string, string>;
}
```

- **Acknowledge upstream only after `emit` resolves.** That is when swamp is
  responsible for the event. Acknowledging earlier loses the event if swamp
  stops.
- **Never acknowledge when `emit` rejects.** Let the external system deliver the
  event again. Do not acknowledge in a `finally`.
- **Give the same event the same `id` every time**, for example its topic,
  partition and offset. Delivery is at least once and swamp recognises a repeat
  by its `id` alone, so never use a random value or the time.
- **One event at a time.** Await each `emit`; a second one while the first is
  pending rejects.
- **Return soon after `signal` aborts.** Pass it to `fetch` and to every wait. A
  pending `emit` rejects then. Open connections in `run`, never in `create`, and
  close them in a `finally`.
- If `run` returns or throws earlier, the host starts it again, so let a lost
  connection throw instead of retrying forever.
- **Mark an error that only an operator can fix** with `stopSource: true`, such
  as a queue of a kind the source cannot read:
  `throw Object.assign(new Error("orders is a stream"), { stopSource: true })`.
  The source stays stopped, with that reason in health, until
  `swamp serve reload` or a restart of serve. Throw it from `run` or `create`,
  and do not wrap it: a mark on an error's `cause` does not count. Never mark a
  lost connection, a timeout or a broker that is down. An older serve or worker
  ignores the mark and retries; set `minSwampVersion` if that would lose events.
- **Never block the event loop.** Unless `serve.yaml` places it on a remote
  worker, a source shares serve's process, so a long synchronous computation or
  a synchronous client slows every request serve answers.
- **Expect to run on a remote worker.** There a source has a process of its own
  with the worker's environment, files and network, and is killed 10 s after
  `signal` aborts. Take settings from `config`, not from files or variables, and
  never write to stdout except through `console`.
- Mark secret config fields `.meta({ sensitive: true })`. Do not log config.
- **Put no event content in an error's message**, and keep it to one short line.
  Serve logs the first line of an error that ends `run` and shows it in health
  and, for a marked one, in its `--json` output.

## Example: polled queue

```typescript
// extensions/eventSources/queue.ts
import { z } from "npm:zod@4";

const configSchema = z.object({
  url: z.string(),
  token: z.string().meta({ sensitive: true }).optional(),
});

interface RunContext {
  emit(event: { id: string; body: unknown }): Promise<void>;
  signal: AbortSignal;
}

/** Emits each message of an HTTP queue, and acknowledges it once swamp has it. */
export const eventSource = {
  type: "@myorg/queue",
  name: "HTTP queue",
  description: "Emits the messages of an HTTP queue",
  configSchema,
  create: (config: Record<string, unknown>) => {
    const { url, token } = config as z.infer<typeof configSchema>;
    const call = async (path: string, method: string, signal: AbortSignal) => {
      const res = await fetch(`${url}${path}`, {
        method,
        headers: token ? { authorization: `Bearer ${token}` } : {},
        signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
      });
      if (res.ok) return res;
      await res.body?.cancel();
      throw new Error(`queue answered ${res.status}`);
    };
    return {
      run: async ({ emit, signal }: RunContext) => {
        while (!signal.aborted) {
          // the queue holds this request until it has a message, or answers 204
          const res = await call("/next", "GET", signal);
          if (res.status === 204) continue;
          const message = await res.json();
          await emit({ id: `queue:${message.key}`, body: message.body });
          const ack = await call(`/ack/${message.key}`, "POST", signal);
          await ack.body?.cancel();
        }
      },
    };
  },
};
```

## Testing

`assertEventSourceExportConformance` runs the source against an upstream you
supply and checks acknowledgement, ids, one `emit` at a time, stopping and the
event shape. `createFakeEventUpstream()` is an in-memory queue that can deliver
a message again; put it behind the protocol your source speaks:

```typescript
import {
  assertEventSourceExportConformance,
  createFakeEventUpstream,
} from "@swamp-club/swamp-testing";
import { eventSource } from "./queue.ts";

Deno.test("event source export conforms", async () => {
  const upstream = createFakeEventUpstream();
  const server = Deno.serve({ port: 0, onListen: () => {} }, async (req) => {
    const { pathname } = new URL(req.url);
    if (pathname === "/next") {
      return await upstream.receive(req.signal).then(
        (message) => Response.json(message),
        () => new Response(null, { status: 204 }),
      );
    }
    upstream.acknowledge({
      key: Number(pathname.split("/").pop()),
      body: null,
    });
    return new Response(null, { status: 204 });
  });
  try {
    await assertEventSourceExportConformance(eventSource, {
      config: { url: `http://127.0.0.1:${server.addr.port}` },
      invalidConfigs: [{}],
      upstream,
    });
  } finally {
    await server.shutdown();
  }
});
```

For a real broker, implement `publish`, `acknowledged` and `redeliver` on it
instead. Raise `settleMs` (100 ms) when acknowledging takes longer than that: an
early acknowledgement that arrives later goes unnoticed.

## Publishing

```yaml
eventSources: [queue.ts]
minSwampVersion: "20261228.000000.0" # required; use your `swamp version`
```

Without `minSwampVersion`, push refuses: an older swamp would install the
extension and never offer the source.
