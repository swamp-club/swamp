// Swamp, an Automation Framework
// Copyright (C) 2026 Elder Swamp Club, Inc.
//
// This file is part of Swamp.
//
// Swamp is free software: you can redistribute it and/or modify
// it under the terms of the GNU Affero General Public License version 3
// as published by the Free Software Foundation, with the Swamp
// Extension and Definition Exception (found in the "COPYING-EXCEPTION"
// file).
//
// Swamp is distributed in the hope that it will be useful,
// but WITHOUT ANY WARRANTY; without even the implied warranty of
// MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
// GNU Affero General Public License for more details.
//
// You should have received a copy of the GNU Affero General Public License
// along with Swamp.  If not, see <https://www.gnu.org/licenses/>.

import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { type Span, SpanKind, trace } from "@opentelemetry/api";
import {
  activeSpanAttributeSetter,
  bindGeneratorToSpan,
  getTracer,
  markActiveSpanError,
  runDetached,
  setActiveSpanAttributes,
  SpanStatusCode,
  withActiveSpan,
  withGeneratorSpan,
  withRootSpan,
  withServerSpan,
  withSpan,
  withSpanSince,
  withSyncSpan,
} from "./tracer.ts";
import { SecretRedactor } from "../../domain/secrets/secret_redactor.ts";
import { runFileSink } from "../logging/run_file_sink.ts";
import {
  findSpan,
  isChildOf,
  withCapturedSpans,
  withRecordedSpans,
} from "./span_test_helpers.ts";

Deno.test("getTracer: returns a tracer instance", () => {
  const tracer = getTracer();
  assertEquals(typeof tracer.startSpan, "function");
  assertEquals(typeof tracer.startActiveSpan, "function");
});

Deno.test("withSpan: returns the result of the wrapped function", async () => {
  const result = await withSpan(
    "test.span",
    { "test.key": "value" },
    () => Promise.resolve(42),
  );
  assertEquals(result, 42);
});

Deno.test("withSpan: propagates errors from the wrapped function", async () => {
  await assertRejects(
    () =>
      withSpan(
        "test.error.span",
        {},
        () => Promise.reject(new Error("test error")),
      ),
    Error,
    "test error",
  );
});

Deno.test("withSpanSince: starts the span at the given time and is the active parent", async () => {
  await withCapturedSpans(async (spans) => {
    const startTime = Date.UTC(2026, 0, 2, 3, 4, 5);
    const result = await withSpanSince(
      "test.since",
      { "test.key": "value" },
      startTime,
      () => withSpan("test.since.child", {}, () => Promise.resolve(7)),
    );
    assertEquals(result, 7);
    const since = findSpan(spans, "test.since");
    assertEquals(since.startTime, [startTime / 1000, 0]);
    assertEquals(since.attributes["test.key"], "value");
    assertEquals(since.status.code, SpanStatusCode.OK);
    assert(isChildOf(findSpan(spans, "test.since.child"), since));
  });
});

Deno.test("withSpan: handles non-Error throws", async () => {
  await assertRejects(
    () =>
      withSpan("test.string.throw", {}, () => Promise.reject("string error")),
  );
});

Deno.test("withSyncSpan: returns the result and ends an OK span", async () => {
  await withCapturedSpans((spans) => {
    const result = withSyncSpan("test.sync", { "test.key": "v" }, () => 7);
    assertEquals(result, 7);
    const span = findSpan(spans, "test.sync");
    assertEquals(span.status.code, SpanStatusCode.OK);
    assertEquals(span.attributes["test.key"], "v");
    return Promise.resolve();
  });
});

Deno.test("withSyncSpan: rethrows and ends an ERROR span with the exception", async () => {
  await withCapturedSpans((spans) => {
    assertThrows(
      () =>
        withSyncSpan("test.sync.error", {}, () => {
          throw new Error("sync boom");
        }),
      Error,
      "sync boom",
    );
    const span = findSpan(spans, "test.sync.error");
    assertEquals(span.status.code, SpanStatusCode.ERROR);
    assertEquals(span.status.message, "sync boom");
    assertEquals(span.events.map((e) => e.name), ["exception"]);
    return Promise.resolve();
  });
});

Deno.test("withSyncSpan: work inside runs with the span active", async () => {
  await withCapturedSpans((spans) => {
    withSyncSpan("test.sync.parent", {}, () => {
      withSyncSpan("test.sync.child", {}, () => undefined);
    });
    assert(
      isChildOf(
        findSpan(spans, "test.sync.child"),
        findSpan(spans, "test.sync.parent"),
      ),
    );
    return Promise.resolve();
  });
});

async function collectEvents<T extends { kind: string }>(
  gen: AsyncIterable<T>,
): Promise<T[]> {
  const events: T[] = [];
  for await (const event of gen) {
    events.push(event);
  }
  return events;
}

Deno.test("withGeneratorSpan: yields all events from the inner generator", async () => {
  async function* inner() {
    yield { kind: "starting" as const };
    yield { kind: "completed" as const };
  }
  const events = await collectEvents(
    withGeneratorSpan("test.gen.span", {}, inner()),
  );
  assertEquals(events.length, 2);
  assertEquals(events[0].kind, "starting");
  assertEquals(events[1].kind, "completed");
});

Deno.test("withGeneratorSpan: re-throws errors from the inner generator", async () => {
  async function* failing() {
    yield { kind: "starting" as const };
    throw new Error("cascade failed");
  }
  await assertRejects(
    () => collectEvents(withGeneratorSpan("test.gen.error", {}, failing())),
    Error,
    "cascade failed",
  );
});

Deno.test("withGeneratorSpan: propagates error kind events without throwing", async () => {
  async function* withError() {
    yield { kind: "error" as const, message: "something broke" };
  }
  const events = await collectEvents(
    withGeneratorSpan("test.gen.errorkind", {}, withError()),
  );
  assertEquals(events.length, 1);
  assertEquals(events[0].kind, "error");
});

// libswamp generators wrapped by withGeneratorSpan release sinks, locks and
// child spans in finally blocks, which only run if an early exit reaches them.

Deno.test("withGeneratorSpan: a consumer break runs the inner finally once, inside the span context", async () => {
  await withRecordedSpans(async (recorder) => {
    let finallyRuns = 0;
    async function* inner() {
      try {
        yield { kind: "first" as const };
        yield { kind: "second" as const };
      } finally {
        finallyRuns++;
        getTracer().startSpan("in-finally").end();
      }
    }

    for await (const _ of withGeneratorSpan("wrapper", {}, inner())) {
      break;
    }

    assertEquals(finallyRuns, 1);
    const wrapper = findSpan(recorder.ended, "wrapper");
    assert(isChildOf(findSpan(recorder.ended, "in-finally"), wrapper));
    assertEquals(recorder.ended.map((s) => s.name), ["in-finally", "wrapper"]);
    assertEquals(wrapper.status.code, SpanStatusCode.UNSET);
  });
});

Deno.test("withGeneratorSpan: an explicit return() runs the inner finally once", async () => {
  let finallyRuns = 0;
  async function* inner() {
    try {
      yield { kind: "first" as const };
      yield { kind: "second" as const };
    } finally {
      finallyRuns++;
    }
  }

  const gen = withGeneratorSpan("wrapper", {}, inner());
  assertEquals((await gen.next()).value, { kind: "first" });
  assertEquals(await gen.return(undefined), { value: undefined, done: true });

  assertEquals(finallyRuns, 1);
});

Deno.test("withGeneratorSpan: does not forward return() once the inner generator completed", async () => {
  let returnCalls = 0;
  let finallyRuns = 0;
  async function* body() {
    try {
      yield { kind: "only" as const };
    } finally {
      finallyRuns++;
    }
  }
  const inner = body();
  const originalReturn = inner.return.bind(inner);
  inner.return = (value) => {
    returnCalls++;
    return originalReturn(value);
  };

  const gen = withGeneratorSpan("wrapper", {}, inner);
  assertEquals((await gen.next()).done, false);
  assertEquals((await gen.next()).done, true);
  await gen.return(undefined);

  assertEquals(finallyRuns, 1);
  assertEquals(returnCalls, 0);
});

Deno.test("withGeneratorSpan: does not forward return() after the inner generator threw", async () => {
  let returnCalls = 0;
  async function* body() {
    yield { kind: "first" as const };
    throw new Error("inner failed");
  }
  const inner = body();
  const originalReturn = inner.return.bind(inner);
  inner.return = (value) => {
    returnCalls++;
    return originalReturn(value);
  };

  await assertRejects(
    () => collectEvents(withGeneratorSpan("wrapper", {}, inner)),
    Error,
    "inner failed",
  );
  assertEquals(returnCalls, 0);
});

Deno.test("withGeneratorSpan: an error from the inner finally surfaces to the consumer and is recorded", async () => {
  await withRecordedSpans(async (recorder) => {
    async function* inner() {
      try {
        yield { kind: "first" as const };
      } finally {
        // deno-lint-ignore no-unsafe-finally
        throw new Error("cleanup failed");
      }
    }

    await assertRejects(
      async () => {
        for await (const _ of withGeneratorSpan("wrapper", {}, inner())) {
          break;
        }
      },
      Error,
      "cleanup failed",
    );

    const wrapper = findSpan(recorder.ended, "wrapper");
    assertEquals(wrapper.status.code, SpanStatusCode.ERROR);
    assertEquals(wrapper.status.message, "cleanup failed");
  });
});

Deno.test("withGeneratorSpan: forwards an early break with no tracer registered", async () => {
  // Tracing is off for most runs, so the no-op span and context must still
  // unwind every layer.
  const unwound: string[] = [];
  async function* innermost() {
    try {
      yield { kind: "first" as const };
      yield { kind: "second" as const };
    } finally {
      unwound.push("inner");
    }
  }
  async function* middle() {
    try {
      yield* withGeneratorSpan("middle", {}, innermost());
    } finally {
      unwound.push("middle");
    }
  }

  for await (const _ of withGeneratorSpan("outer", {}, middle())) {
    break;
  }

  assertEquals(unwound, ["inner", "middle"]);
});

Deno.test("setActiveSpanAttributes: sets attributes on the span of a withGeneratorSpan body", async () => {
  await withCapturedSpans(async (spans) => {
    async function* inner() {
      yield { kind: "resolving" };
      setActiveSpanAttributes({ "model.name": "late" });
      yield { kind: "done" };
    }
    for await (
      const _ of withGeneratorSpan("test.late", { "early": 1 }, inner())
    ) {
      // drain
    }
    const span = findSpan(spans, "test.late");
    assertEquals(span.attributes["early"], 1);
    assertEquals(span.attributes["model.name"], "late");
  });
});

Deno.test("setActiveSpanAttributes: does nothing when no span is active", () => {
  setActiveSpanAttributes({ "model.name": "none" });
});

Deno.test("activeSpanAttributeSetter: sets attributes on the span active when it was taken", async () => {
  await withCapturedSpans(async (spans) => {
    async function* inner() {
      const setOuter = activeSpanAttributeSetter();
      await withSpan("test.child", {}, () => {
        setOuter({ "model.name": "late" });
        return Promise.resolve();
      });
      yield { kind: "done" };
    }
    for await (const _ of withGeneratorSpan("test.outer", {}, inner())) {
      // drain
    }
    assertEquals(
      findSpan(spans, "test.outer").attributes["model.name"],
      "late",
    );
    assertEquals(
      findSpan(spans, "test.child").attributes["model.name"],
      undefined,
    );
  });
});

Deno.test("activeSpanAttributeSetter: does nothing when no span was active", () => {
  activeSpanAttributeSetter()({ "model.name": "none" });
});

Deno.test("withServerSpan: starts a SERVER span with the given attributes", async () => {
  await withCapturedSpans(async (spans) => {
    const result = await withServerSpan(
      "GET /ready",
      { "http.request.method": "GET" },
      () => Promise.resolve("ok"),
    );
    assertEquals(result, "ok");
    const span = findSpan(spans, "GET /ready");
    assertEquals(span.kind, SpanKind.SERVER);
    assertEquals(span.attributes["http.request.method"], "GET");
  });
});

Deno.test("withServerSpan: leaves status unset on success", async () => {
  await withCapturedSpans(async (spans) => {
    await withServerSpan("GET /ready", {}, () => Promise.resolve());
    assertEquals(
      findSpan(spans, "GET /ready").status.code,
      SpanStatusCode.UNSET,
    );
  });
});

Deno.test("withServerSpan: is a root span even inside an active parent span", async () => {
  await withCapturedSpans(async (spans) => {
    await withSpan("swamp.cli", {}, async () => {
      await withServerSpan("GET /ready", {}, () => Promise.resolve());
    });
    const cli = findSpan(spans, "swamp.cli");
    const server = findSpan(spans, "GET /ready");
    assertEquals(server.parentSpanId, undefined);
    assert(server.spanContext().traceId !== cli.spanContext().traceId);
  });
});

Deno.test("withServerSpan: is the active parent for spans started inside it", async () => {
  await withCapturedSpans(async (spans) => {
    await withServerSpan("POST /auth/device/token", {}, async () => {
      await Promise.resolve();
      await withSpan("child", {}, () => Promise.resolve());
    });
    assert(
      isChildOf(
        findSpan(spans, "child"),
        findSpan(spans, "POST /auth/device/token"),
      ),
    );
  });
});

Deno.test("withServerSpan: records a thrown error as ERROR and rethrows", async () => {
  await withCapturedSpans(async (spans) => {
    await assertRejects(
      () =>
        withServerSpan(
          "GET /ready",
          {},
          () => Promise.reject(new Error("boom")),
        ),
      Error,
      "boom",
    );
    const span = findSpan(spans, "GET /ready");
    assertEquals(span.status.code, SpanStatusCode.ERROR);
    assertEquals(span.status.message, "boom");
    assertEquals(span.events[0].name, "exception");
  });
});

Deno.test("withRootSpan: is a root span even inside an active parent span", async () => {
  await withCapturedSpans(async (spans) => {
    await withSpan("swamp.cli", {}, async () => {
      await withRootSpan(
        "swamp.serve.poll",
        { "swamp.serve.poller": "x" },
        () => Promise.resolve(),
      );
    });
    const cli = findSpan(spans, "swamp.cli");
    const poll = findSpan(spans, "swamp.serve.poll");
    assertEquals(poll.parentSpanId, undefined);
    assert(poll.spanContext().traceId !== cli.spanContext().traceId);
    assertEquals(poll.kind, SpanKind.INTERNAL);
    assertEquals(poll.attributes["swamp.serve.poller"], "x");
    assertEquals(poll.status.code, SpanStatusCode.OK);
  });
});

Deno.test("withRootSpan: is the active parent for spans started inside it, across awaits", async () => {
  await withCapturedSpans(async (spans) => {
    await withRootSpan("swamp.serve.poll", {}, async () => {
      await Promise.resolve();
      await withSpan("child", {}, () => Promise.resolve());
    });
    assert(
      isChildOf(findSpan(spans, "child"), findSpan(spans, "swamp.serve.poll")),
    );
  });
});

Deno.test("withRootSpan: records a thrown error as ERROR and rethrows", async () => {
  await withCapturedSpans(async (spans) => {
    await assertRejects(
      () =>
        withRootSpan(
          "swamp.serve.poll",
          {},
          () => Promise.reject(new Error("boom")),
        ),
      Error,
      "boom",
    );
    const span = findSpan(spans, "swamp.serve.poll");
    assertEquals(span.status.code, SpanStatusCode.ERROR);
    assertEquals(span.events[0].name, "exception");
  });
});

Deno.test("runDetached: spans started inside begin their own trace", async () => {
  await withCapturedSpans(async (spans) => {
    await withSpan("swamp.cli", {}, async () => {
      await runDetached(() =>
        withSpan("detached", {}, () => Promise.resolve())
      );
    });
    const cli = findSpan(spans, "swamp.cli");
    const detached = findSpan(spans, "detached");
    assertEquals(detached.parentSpanId, undefined);
    assert(detached.spanContext().traceId !== cli.spanContext().traceId);
  });
});

Deno.test("runDetached: a timer armed inside fires with no active span", async () => {
  await withCapturedSpans(async () => {
    let seen: Span | undefined | null = null;
    await withSpan("swamp.cli", {}, async () => {
      await new Promise<void>((resolve) => {
        runDetached(() =>
          setTimeout(() => {
            seen = trace.getActiveSpan();
            resolve();
          }, 0)
        );
      });
    });
    assertEquals(seen, undefined);
  });
});

Deno.test("runDetached: returns the result and propagates rejections", async () => {
  assertEquals(runDetached(() => 42), 42);
  await assertRejects(
    () => runDetached(() => Promise.reject(new Error("boom"))),
    Error,
    "boom",
  );
});

Deno.test("withActiveSpan: spans started inside are children of the span, across awaits", async () => {
  await withCapturedSpans(async (spans) => {
    const parent = getTracer().startSpan("parent");
    await withActiveSpan(parent, async () => {
      getTracer().startSpan("before-await").end();
      await Promise.resolve();
      await withSpan("after-await", {}, () => Promise.resolve());
    });
    getTracer().startSpan("outside").end();
    parent.end();

    const parentSpan = findSpan(spans, "parent");
    assert(isChildOf(findSpan(spans, "before-await"), parentSpan));
    assert(isChildOf(findSpan(spans, "after-await"), parentSpan));
    assertEquals(findSpan(spans, "outside").parentSpanId, undefined);
  });
});

Deno.test("withActiveSpan: does not end the span or set its status", async () => {
  await withCapturedSpans(async (spans) => {
    const parent = getTracer().startSpan("parent");
    await withActiveSpan(parent, () => Promise.resolve());
    assertEquals(spans.length, 0);
    parent.end();
    assertEquals(findSpan(spans, "parent").status.code, SpanStatusCode.UNSET);
  });
});

Deno.test("withActiveSpan: returns the result and propagates rejections", async () => {
  await withCapturedSpans(async () => {
    const parent = getTracer().startSpan("parent");
    assertEquals(await withActiveSpan(parent, () => Promise.resolve(42)), 42);
    await assertRejects(
      () => withActiveSpan(parent, () => Promise.reject(new Error("boom"))),
      Error,
      "boom",
    );
    parent.end();
  });
});

Deno.test("withActiveSpan: composes CLI phases into one trace under the root", async () => {
  // Mirrors runCli: swamp.cli covers bootstrap, the command, and teardown.
  await withCapturedSpans(async (spans) => {
    await withSpan("swamp.cli", {}, async () => {
      const bootstrap = getTracer().startSpan("swamp.cli.bootstrap");
      await withActiveSpan(
        bootstrap,
        () =>
          withSpan(
            "swamp.cli.configure_extension_loaders",
            {},
            () => Promise.resolve(),
          ),
      );
      bootstrap.end();
      await withSpan("command", {}, () => Promise.resolve());
      await withSpan("swamp.cli.teardown", {}, async () => {
        await withSpan("swamp.datastore.sync", {}, () => Promise.resolve());
      });
    });

    const cli = findSpan(spans, "swamp.cli");
    const bootstrap = findSpan(spans, "swamp.cli.bootstrap");
    const teardown = findSpan(spans, "swamp.cli.teardown");
    assertEquals(cli.parentSpanId, undefined);
    assert(isChildOf(bootstrap, cli));
    assert(
      isChildOf(
        findSpan(spans, "swamp.cli.configure_extension_loaders"),
        bootstrap,
      ),
    );
    assert(isChildOf(findSpan(spans, "command"), cli));
    assert(isChildOf(teardown, cli));
    assert(isChildOf(findSpan(spans, "swamp.datastore.sync"), teardown));
    assertEquals(
      new Set(spans.map((s) => s.spanContext().traceId)).size,
      1,
    );
  });
});

Deno.test("bindGeneratorToSpan: spans started in the generator are children of the bound span", async () => {
  await withRecordedSpans(async (recorder) => {
    const bound = getTracer().startSpan("bound");
    async function* inner() {
      getTracer().startSpan("before-yield").end();
      yield 1;
      getTracer().startSpan("after-yield").end();
      await Promise.resolve();
      getTracer().startSpan("after-await").end();
      yield 2;
    }

    const activeInConsumer: (Span | undefined)[] = [];
    const values: number[] = [];
    for await (const value of bindGeneratorToSpan(bound, inner())) {
      values.push(value);
      activeInConsumer.push(trace.getActiveSpan());
    }

    assertEquals(values, [1, 2]);
    for (const name of ["before-yield", "after-yield", "after-await"]) {
      assertEquals(
        findSpan(recorder.ended, name).parentSpanId,
        bound.spanContext().spanId,
      );
    }
    // The bound span is active only inside the generator, never in the
    // consumer or after iteration.
    assertEquals(activeInConsumer, [undefined, undefined]);
    assertEquals(trace.getActiveSpan(), undefined);
    assertEquals(recorder.ended.some((s) => s.name === "bound"), false);
    bound.end();
  });
});

Deno.test("bindGeneratorToSpan: passes the inner return value through", async () => {
  async function* inner(): AsyncGenerator<number, string> {
    yield 1;
    return "result";
  }
  async function* outer(): AsyncGenerator<number, string> {
    return yield* bindGeneratorToSpan(getTracer().startSpan("bound"), inner());
  }
  const gen = outer();
  assertEquals(await gen.next(), { value: 1, done: false });
  assertEquals(await gen.next(), { value: "result", done: true });
});

Deno.test("bindGeneratorToSpan: propagates an error thrown by the inner generator", async () => {
  let returnCalls = 0;
  async function* failing() {
    yield 1;
    throw new Error("inner failed");
  }
  const inner = failing();
  const originalReturn = inner.return.bind(inner);
  inner.return = (value) => {
    returnCalls++;
    return originalReturn(value);
  };

  await assertRejects(
    async () => {
      for await (
        const _ of bindGeneratorToSpan(getTracer().startSpan("bound"), inner)
      ) {
        // drain
      }
    },
    Error,
    "inner failed",
  );
  assertEquals(returnCalls, 0);
});

// The workflow execution service relies on these: its run, job and step
// generators release the run log sink, remote affinity and their spans in
// finally blocks, which only run if an early exit reaches them.

Deno.test("bindGeneratorToSpan: a consumer break runs the inner finally once, inside the span context", async () => {
  await withRecordedSpans(async (recorder) => {
    const bound = getTracer().startSpan("bound");
    let finallyRuns = 0;
    async function* inner() {
      try {
        yield 1;
        yield 2;
      } finally {
        finallyRuns++;
        getTracer().startSpan("in-finally").end();
      }
    }

    for await (const _ of bindGeneratorToSpan(bound, inner())) {
      break;
    }

    assertEquals(finallyRuns, 1);
    assertEquals(
      findSpan(recorder.ended, "in-finally").parentSpanId,
      bound.spanContext().spanId,
    );
    bound.end();
  });
});

Deno.test("bindGeneratorToSpan: a break unwinds nested layers innermost first", async () => {
  await withRecordedSpans(async (recorder) => {
    const unwound: string[] = [];
    const runSpan = getTracer().startSpan("run");

    async function* step() {
      try {
        yield "event";
        yield "never";
      } finally {
        unwound.push("step");
      }
    }
    async function* job() {
      try {
        const stepSpan = getTracer().startSpan("step");
        try {
          yield* bindGeneratorToSpan(stepSpan, step());
        } finally {
          stepSpan.end();
        }
      } finally {
        unwound.push("job");
      }
    }
    async function* run() {
      try {
        const jobSpan = getTracer().startSpan("job");
        try {
          yield* bindGeneratorToSpan(jobSpan, job());
        } finally {
          jobSpan.end();
        }
      } finally {
        unwound.push("run");
      }
    }

    for await (const _ of bindGeneratorToSpan(runSpan, run())) {
      break;
    }
    runSpan.end();

    assertEquals(unwound, ["step", "job", "run"]);
    assertEquals(recorder.started.length, recorder.ended.length);
    assertEquals(
      findSpan(recorder.ended, "job").parentSpanId,
      runSpan.spanContext().spanId,
    );
    assertEquals(
      findSpan(recorder.ended, "step").parentSpanId,
      findSpan(recorder.ended, "job").spanContext().spanId,
    );
  });
});

Deno.test("bindGeneratorToSpan: does not forward return() once the inner generator completed", async () => {
  let returnCalls = 0;
  let finallyRuns = 0;
  async function* body() {
    try {
      yield 1;
    } finally {
      finallyRuns++;
    }
  }
  const inner = body();
  const originalReturn = inner.return.bind(inner);
  inner.return = (value) => {
    returnCalls++;
    return originalReturn(value);
  };

  const gen = bindGeneratorToSpan(getTracer().startSpan("bound"), inner);
  assertEquals(await gen.next(), { value: 1, done: false });
  assertEquals((await gen.next()).done, true);
  await gen.return(undefined);

  assertEquals(finallyRuns, 1);
  assertEquals(returnCalls, 0);
});

Deno.test("bindGeneratorToSpan: an error from the inner finally surfaces to the consumer", async () => {
  async function* inner() {
    try {
      yield 1;
    } finally {
      // deno-lint-ignore no-unsafe-finally
      throw new Error("cleanup failed");
    }
  }

  await assertRejects(
    async () => {
      for await (
        const _ of bindGeneratorToSpan(getTracer().startSpan("bound"), inner())
      ) {
        break;
      }
    },
    Error,
    "cleanup failed",
  );
});

Deno.test("bindGeneratorToSpan: forwards an early break with no tracer registered", async () => {
  // Tracing is off for most runs, so the no-op span and context must still
  // unwind every layer.
  const unwound: string[] = [];
  async function* innermost() {
    try {
      yield 1;
      yield 2;
    } finally {
      unwound.push("inner");
    }
  }
  async function* middle() {
    try {
      yield* bindGeneratorToSpan(getTracer().startSpan("middle"), innermost());
    } finally {
      unwound.push("middle");
    }
  }

  for await (
    const _ of bindGeneratorToSpan(getTracer().startSpan("outer"), middle())
  ) {
    break;
  }

  assertEquals(unwound, ["inner", "middle"]);
});

Deno.test("markActiveSpanError: marks the active span ERROR with the message", async () => {
  await withCapturedSpans(async (spans) => {
    await withServerSpan("test.request", {}, () => {
      markActiveSpanError("boom");
      return Promise.resolve();
    });
    const span = findSpan(spans, "test.request");
    assertEquals(span.status.code, SpanStatusCode.ERROR);
    assertEquals(span.status.message, "boom");
  });
});

Deno.test("markActiveSpanError: does nothing without an active span", () => {
  runDetached(() => markActiveSpanError("ignored"));
});

Deno.test("tracer: a recorded error is masked by the redactors of the runs in progress", async () => {
  const secret = `canary-${crypto.randomUUID()}`;
  const redactor = new SecretRedactor();
  redactor.addShownSecret(secret);
  const fail = () => Promise.reject(new Error(`refused for ${secret}`));
  const handle = runFileSink.registerRedactor(redactor);
  try {
    await withCapturedSpans(async (spans) => {
      await assertRejects(() => withSpan("t.span", {}, fail), Error, secret);
      await assertRejects(() => withServerSpan("t.server", {}, fail));
      assertThrows(() =>
        withSyncSpan("t.sync", {}, () => {
          throw new Error(`refused for ${secret}`);
        })
      );
      await withSpan("t.marked", {}, () => {
        markActiveSpanError(`refused for ${secret}`);
        return Promise.resolve();
      });

      for (const name of ["t.span", "t.server", "t.sync"]) {
        const span = findSpan(spans, name);
        assertEquals(span.status.message, "refused for ***");
        const attributes = span.events[0].attributes!;
        assertEquals(attributes["exception.message"], "refused for ***");
        assert(!String(attributes["exception.stacktrace"]).includes(secret));
        assert(String(attributes["exception.stacktrace"]).includes("***"));
      }
      assert(
        !JSON.stringify(findSpan(spans, "t.marked").status).includes(secret),
      );
    });
  } finally {
    runFileSink.unregisterRedactor(handle);
  }
});
