import { z } from "npm:zod@4.3.6";
export const model = {
  type: "@spike/probe", version: "1", globalArguments: z.object({}),
  resources: { r: { schema: z.object({ secretLen: z.number(), prev: z.unknown() }) } },
  methods: {
    roundtrip: {
      arguments: z.object({}),
      execute: async (_a: unknown, ctx: any) => {
        const secret = await ctx.vault.get("main", "TYPESAFE_API_KEY");
        const prev = await ctx.readResource("noul-latest");
        ctx.logger.info("got secret of length {n}", { n: secret.length });
        return { dataHandles: [await ctx.writeResource("r", "probe", { secretLen: secret.length, prev })] };
      },
    },
  },
};
