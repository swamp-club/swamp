# Combining Data From Several Behaviors

CEL reads data well and joins it badly. Swamp's CEL has no `sort`, `flatten`,
`distinct`, group-by or user functions, and a `map` cannot build a lookup table,
so every join becomes a nested `filter`/`exists` scan. A `data.*` call inside a
lambda runs again for every item, and one missing record fails the whole step
with `index out of bounds`, naming neither the item nor the key.

## When to Use a Method Instead

Stop writing the expression and write a method when a `${{ }}` would:

- call `data.*` inside a `map`, `filter`, `exists` or `all` lambda;
- look a record up with `filter(...)[0]`, or build a `data.query` predicate by
  concatenating an item's value;
- read two or more behaviors, or two specs, to produce one value;
- repeat a sub-expression, or need grouping, deduplication or sorting.

A one-off question ("which instances…?") needs no method: query with
`swamp data query --json` and combine with `jq`. Write the method when the
combined result is used again: a workflow step, a `forEach`, a schedule.

## The Pattern

A behavior that reads its inputs, combines them in TypeScript and writes one
typed resource. It calls no external API, so it needs no registry search.

`readModelData(behavior, spec)` takes the resource **spec** name, which is not
always the data name `data.latest()` takes: a method may write data `current`
under spec `snapshot`. Check both before writing the method:
`swamp data query 'modelName == "<behavior>"' --select '{"name": name, "spec": specName}'`.
A wrong spec returns an empty list, not an error.

```typescript
// extensions/behaviors/exposure_alerts.ts
import { z } from "npm:zod@4";

// the shapes the input behaviors write
type Instance = {
  instanceId: string;
  exposed: boolean;
  vpcId: string;
  tags?: { Team?: string };
};
type Vpc = { vpcId: string; team: string };
type Team = { name: string; slack: string };
// only the context fields this method uses (see the extension typing guide)
type Context = {
  readModelData: (
    behavior: string,
    spec?: string,
  ) => Promise<{ attributes: unknown }[]>;
  writeResource: (
    spec: string,
    name: string,
    data: Record<string, unknown>,
  ) => Promise<unknown>;
};

const Alerts = z.object({
  teams: z.array(
    z.object({ channel: z.string(), instanceIds: z.array(z.string()) }),
  ),
  warnings: z.array(z.string()),
});

export const behavior = {
  type: "@user/exposure-alerts",
  version: "2026.12.02.1",
  globalArguments: z.object({}),
  resources: {
    alerts: {
      description: "Exposed instances grouped by owning team",
      schema: Alerts,
      lifetime: "infinite",
      garbageCollection: 10,
    },
  },
  methods: {
    compute: {
      description: "Group exposed instances by the team that owns them",
      arguments: z.object({}),
      execute: async (_args: Record<string, never>, context: Context) => {
        // latest record of each instance of a spec; attributes is the stored JSON
        const read = async <T>(behavior: string, spec: string): Promise<T[]> =>
          (await context.readModelData(behavior, spec)).map((r) =>
            r.attributes as T
          );
        const [instances, vpcs, teams] = await Promise.all([
          read<Instance>("inventory", "instance"),
          read<Vpc>("inventory", "vpc"),
          read<Team>("directory", "team"),
        ]);
        const vpcOwner = new Map(vpcs.map((v) => [v.vpcId, v.team]));
        const groups = new Map(
          teams.map((
            t,
          ) => [t.name, { channel: t.slack, instanceIds: [] as string[] }]),
        );
        const warnings: string[] = [];
        for (const i of instances.filter((i) => i.exposed)) {
          // the instance's own tag wins; otherwise the team that owns its VPC
          const team = i.tags?.Team ?? vpcOwner.get(i.vpcId);
          const group = team ? groups.get(team) : undefined;
          if (!group) {
            warnings.push(`${i.instanceId}: no team for ${team ?? i.vpcId}`);
            continue;
          }
          group.instanceIds.push(i.instanceId);
        }
        const out = [...groups.values()].filter((g) =>
          g.instanceIds.length > 0
        );
        return {
          dataHandles: [
            await context.writeResource("alerts", "alerts", {
              teams: out,
              warnings,
            }),
          ],
        };
      },
    },
  },
};
```

Then `swamp behavior create @user/exposure-alerts exposure`, and a workflow
whose expressions only read the result. The `forEach` sits in a later job,
because `forEach.in` resolves when its job starts:

```yaml
jobs:
  - name: compute
    steps:
      - name: compute
        task: { type: behavior, behavior: exposure, methodName: compute }
  - name: notify
    dependsOn: [{ job: compute, condition: { type: succeeded } }]
    steps:
      - name: page-${{ self._index }}
        forEach:
          item: team
          in: ${{ data.latest("exposure", "alerts").attributes.teams }}
        task:
          type: behavior
          behavior: pager
          methodName: send
          inputs:
            channel: ${{ self.team.channel }}
            # quoted: an unquoted value containing ": " is not valid YAML
            text: '${{ "Exposed: " + self.team.instanceIds.join(", ") }}'
```

## Notes

- `readModelData(behavior, spec)` returns the latest record of each instance;
  `queryData(predicate)` takes a `swamp data query` predicate. Both work on
  remote workers (`queryData` without `select`); neither is available in checks.
  See
  [the method API](../../extension/references/model/api.md#cross-behavior-access).
- The result is as fresh as the method's last run: put the method's step after
  the steps that refresh its inputs.
- Report a record that cannot be matched in `warnings` rather than throwing, so
  one bad record does not stop every other team's alert.
- A `map` over the method's own output (formatting a list) is fine; the rule is
  about combining raw inputs.
