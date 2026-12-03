// WASM component adapter: maps the WIT `describe`/`execute` exports onto the
// unchanged swamp `model` object, and the swamp context onto host imports.
import { z } from "zod";
import { log, writeResource } from "swamp:extension/host@0.1.0";
import { GlobalArgsSchema, model } from "./typesafe_ai.ts";

type Level = "debug" | "info" | "warning" | "error";
function fmt(msg: string, props?: Record<string, unknown>): string {
  return msg.replace(/\{(\w+)\}/g, (_, k) => JSON.stringify(props?.[k]));
}
const mk = (l: Level) => (m: string, p?: Record<string, unknown>) => log(l, fmt(m, p));
const logger = { debug: mk("debug"), info: mk("info"), warning: mk("warning") };

export function describe(): string {
  const methods: Record<string, unknown> = {};
  for (const [name, m] of Object.entries(model.methods)) {
    methods[name] = {
      description: m.description,
      kind: m.kind,
      arguments: z.toJSONSchema(m.arguments as z.ZodType, { io: "input" }),
    };
  }
  return JSON.stringify({
    type: model.type,
    version: model.version,
    globalArguments: z.toJSONSchema(GlobalArgsSchema, { io: "input" }),
    resources: Object.keys(model.resources),
    methods,
  });
}

export async function execute(method: string, argsJson: string): Promise<string> {
  const m = (model.methods as Record<string, { arguments: z.ZodType; execute: (a: unknown, c: unknown) => Promise<unknown> }>)[method];
  if (!m) throw `unknown method ${method}`;
  try {
    const input = JSON.parse(argsJson);
    const globalArgs = GlobalArgsSchema.parse(input.globalArgs ?? {});
    const args = m.arguments.parse(input.args ?? {});
    const context = {
      globalArgs,
      logger,
      writeResource: (spec: string, name: string, data: Record<string, unknown>) =>
        Promise.resolve({ name: writeResource(spec, name, JSON.stringify(data)) }),
    };
    const result = await m.execute(args, context);
    return JSON.stringify(result);
  } catch (err) {
    // jco/componentize-js maps a thrown value to result::err
    throw err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  }
}
