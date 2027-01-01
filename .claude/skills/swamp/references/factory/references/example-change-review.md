# Example: change review, complete

A working factory, built and run end to end on the published kit: requests are
checked by a command and an AI lens, small clean ones pass by rules, and the
rest wait for a person, who approves or rejects. A failed check stops the item
in `needs_attention` until it is fixed and resumed. Replace `change` with your
factory's prefix and `/srv/change-review` with your repository's path.

## Contents

- Files
- The process
- Stage methods
- What comes next
- Opening a request
- The checking stage
- The deciding stage
- A person's answer
- Resuming after a fix
- A runner without a paid model
- The watcher
- Serve, sign-in and grants
- Running it
- Checking the process

## Files

```text
extensions/models/change_process.ts   the lifecycle on @swamp/factory/item
extensions/models/change_stages.ts    the stage methods
extensions/models/change_next.ts      what comes next, for running without serve
extensions/models/fake_runner.ts      optional: a lens runner with no model
workflows/                            one file per workflow below
requests/<item>.yaml                  the thing under review
watch.ts                              the watcher
```

Create each workflow with `swamp workflow create <name>` and replace its body
with the one below, keeping the `id` swamp gave it.

## The process

Each answer of the one question `review` has a gate; a person's `approved` or
`rejected` replaces the rules' `needed` through `override`. It reads no approval
note, since the rules decide first and a person only replaces their answer.
Where a person must always say yes, use the approval ledger instead
([approvals.md](approvals.md)).

```ts
const states = [
  "new",
  "checking",
  "deciding",
  "approving",
  "needs_attention",
  "done",
  "rejected",
];
export const workingStates = ["checking", "deciding"];
const housekeeping = Object.fromEntries(
  ["note", "link", "set_field", "advance"].map((m) => [m, { from: states }]),
);
const F = 'self.data["note-findings-request"]',
  E = 'self.data["note-evidence-request"]',
  D = 'self.data["note-decision-request"]';
const there = (
  n: string,
) => [
  `${n} != null`,
  `${n}.attributes.current`,
  `"summary" in ${n}.attributes`,
];
const clean = [
  ...there(F),
  `${F}.attributes.summary.blocking == 0`,
  `${F}.attributes.summary.missingVerifiers == 0`,
  `${F}.attributes.summary.errored == 0`,
  ...there(E),
  `size(${E}.attributes.summary.missing) == 0`,
];
const decided = (
  q: string,
  a: string,
) => [
  ...clean,
  ...there(D),
  `"${q}" in ${D}.attributes.summary.outcomes`,
  `${D}.attributes.summary.outcomes["${q}"] == "${a}"`,
];
const gate = (parts: string[], message: string) => ({
  when: "${{ " + parts.join(" && ") + " }}",
  message,
});
const stage = (state: string) => ({
  on: { transition: { to: state } },
  signal: {
    workflow: `change-${state}`,
    key: "stage",
    scope: "${{ self.name }}",
    payload: { item: "${{ self.name }}" },
  },
});
export const extension = {
  type: "@swamp/factory/item",
  select: { name: "change-*" },
  lifecycle: {
    states,
    final: ["done", "rejected"],
    transitions: {
      ...housekeeping,
      open: { from: ["new"], to: "checking" },
      change_checked: {
        from: ["checking"],
        to: "deciding",
        requires: gate(clean, "The request needs clean checks."),
      },
      change_pass: {
        from: ["deciding"],
        to: "done",
        requires: gate(
          decided("review", "not_needed"),
          "The rules have not said that no review is needed.",
        ),
      },
      change_ask: {
        from: ["deciding"],
        to: "approving",
        requires: gate(
          decided("review", "needed"),
          "The rules have not asked for a review.",
        ),
      },
      change_approve: {
        from: ["approving"],
        to: "done",
        requires: gate(
          decided("review", "approved"),
          "Nobody has approved it.",
        ),
      },
      change_reject: {
        from: ["approving"],
        to: "rejected",
        requires: gate(
          decided("review", "rejected"),
          "Nobody has rejected it.",
        ),
      },
      change_stalled: {
        from: workingStates,
        to: "needs_attention",
        requires: {
          when: "${{ " + [
            '(!("state" in args) || args.state == lifecycle.state)',
            '(!("since" in args) || args.since == lifecycle.since)',
          ].join(" && ") + " }}",
        },
      },
      change_resume: { from: ["needs_attention", "approving"], to: "checking" },
    },
    timers: workingStates.map((state) => ({
      in: state,
      after: "2h",
      run: "change_stalled",
    })),
    triggers: workingStates.map(stage),
  },
};
```

## Stage methods

One method per transition, named `<prefix>_<transition>`. The lifecycle's gate
does the checking; the method only refuses an item with no process.

```ts
import { z } from "npm:zod@4.6.7";
interface StageContext {
  definition: { name: string };
  lifecycle?: { state: string };
}
const stage = (description: string) => ({
  description,
  arguments: z.object({
    state: z.string().optional(),
    since: z.string().optional(),
  }),
  execute: (_args: unknown, context: StageContext) => {
    if (!context.lifecycle) {
      throw new Error(`No process applies to "${context.definition.name}"`);
    }
    return Promise.resolve({ dataHandles: [] });
  },
});
export const extension = {
  type: "@swamp/factory/item",
  methods: [{
    change_checked: stage("The checks are clean"),
    change_pass: stage("No review is needed"),
    change_ask: stage("A person must review it"),
    change_approve: stage("A person approved it"),
    change_reject: stage("A person rejected it"),
    change_stalled: stage("A stage failed or went quiet"),
    change_resume: stage("A person looked at it"),
  }],
};
```

## What comes next

`@swamp/factory/drive` runs the factory without serve, and asks this method what
to start; `@swamp/factory/heal` asks it which states work. It reads the triggers
and timers above, so there is no second list to keep. For your own factory
change only the import and the method's name, which must end in `_next`.

```ts
import { z } from "npm:zod@4.6.7";
import { extension as process } from "./change_process.ts";

interface Declared {
  final?: string[];
  timers?: { in: string; after: string; run: string; maxLate?: string }[];
  triggers?: {
    on: { transition?: { to: string; type?: string } };
    run?: string;
    signal?: { workflow: string };
  }[];
}
interface NextContext {
  definition: { name: string };
  lifecycle?: { state: string };
  readModelData(behavior: string): Promise<
    {
      name: string;
      version: number;
      attributes: { transitionedAt?: string };
    }[]
  >;
  writeResource(spec: string, name: string, data: unknown): Promise<unknown>;
}

const UNITS: Record<string, number> = {
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};
const ms = (time: string) => {
  const [, count, unit] = time.match(/^(\d+)([mhd])$/) ?? [];
  if (!unit) throw new Error(`A timer's "${time}" is not like 30m, 2h or 1d`);
  return Number(count) * UNITS[unit];
};

export const extension = {
  type: "@swamp/factory/item",
  methods: [{
    change_next: {
      description: "What comes next: a stage's workflow, a method, or nothing",
      kind: "read" as const,
      arguments: z.object({ after: z.string().default("") }),
      execute: async ({ after }: { after: string }, context: NextContext) => {
        const { name } = context.definition;
        if (!context.lifecycle) {
          throw new Error(`No process applies to "${name}"`);
        }
        const { state } = context.lifecycle;
        const { final, timers, triggers }: Declared = process.lifecycle;
        const entered = (await context.readModelData(name))
          .find((record) => record.name === "_lifecycle");
        const entry = String(entered?.version ?? 0);
        const since = entered?.attributes.transitionedAt;
        const waited = since ? Date.now() - Date.parse(since) : 0;
        // A timer that is overdue goes before the stage it watches.
        const due = timers?.find((timer) =>
          timer.in === state && waited >= ms(timer.after) &&
          (!timer.maxLate || waited <= ms(timer.after) + ms(timer.maxLate))
        );
        const trigger = triggers?.find(({ on }) =>
          on.transition?.to === state && !on.transition.type
        );
        const method = due?.run ?? trigger?.run ?? "";
        const workflow = method ? "" : trigger?.signal?.workflow ?? "";
        const action = final?.includes(state)
          ? "ended"
          : !method && !workflow
          ? "wait"
          : entry === after
          ? "stopped"
          : method
          ? "method"
          : "workflow";
        // The states that something moves an item on from, for
        // `@swamp/factory/heal`.
        const working = process.lifecycle.states.flatMap((state) => {
          const stage = triggers?.some(({ on }) =>
            on.transition?.to === state && !on.transition.type
          ) ?? false;
          const own = (timers ?? []).filter((timer) =>
            timer.in === state
          );
          const times = own.map(({ after, maxLate }) => ({
            after,
            ...(maxLate ? { maxLate } : {}),
          }));
          return !final?.includes(state) && (stage || own.length > 0)
            ? [{ state, stage, timers: times }]
            : [];
        });
        const answer = {
          state,
          entry,
          since: since ?? "",
          action,
          method,
          workflow,
          working,
        };
        return {
          dataHandles: [
            await context.writeResource("view", "view-next", answer),
          ],
        };
      },
    },
  }],
};
```

## Opening a request

The item's `digest` field is `sha256:` and the SHA-256 of
`requests/<item>.yaml`: it names the version under review. A bare hash fails
every check. The `measure` step reads the digest and the line count from one
copy of the file, so the rules judge the version that is checked and the sender
gives neither. `wc -l` counts newlines, so a file without a final newline counts
one line short. `open` starts the checking stage at once.

```yaml
name: change-request
version: 1
inputs:
  type: object
  properties:
    item: { type: string }
    title: { type: string }
  required: [item, title]
jobs:
  - name: open
    steps:
      - name: measure
        task: {
          "type": "behavior",
          "behaviorType": "command/shell",
          "behaviorName": "${{ inputs.item }}-measure",
          "methodName": "execute",
          "inputs": {
            "run": "t=$(mktemp) && cp requests/${{ inputs.item }}.yaml $t && printf 'sha256:%s %s' $(shasum -a 256 $t | cut -c1-64) $(wc -l < $t | tr -d ' '); s=$?; rm -f $t; exit $s",
            "workingDir": "/srv/change-review",
          },
        }
      - name: open
        dependsOn: [{ step: measure, condition: { type: succeeded } }]
        task: {
          "type": "behavior",
          "behaviorType": "@swamp/factory/item",
          "behaviorName": "${{ inputs.item }}",
          "methodName": "open",
          "inputs": {
            "title": "${{ inputs.title }}",
            "fields": {
              "lines": "${{ int(steps.measure.outputs.stdout.substring(72, size(steps.measure.outputs.stdout))) }}",
              "digest": "${{ steps.measure.outputs.stdout.substring(0, 71) }}",
            },
          },
        }
```

```sh
swamp workflow run change-request --input item=change-1 \
  --input title="Raise billing retries"
```

## The checking stage

Started by the lifecycle's signal on entering `checking`. The trigger has no
`inputs`: swamp fills the scope input (`item`) from the signal. `claim` takes
the stage's turn, and every step's guard asks `keep` whether this run still has
it, so two runs at once, or one repeated after a crash, do the work once. The
`version` step makes the subject from the item's `digest` with `advance`;
`verify` checks that subject. The checkers' `expectedFiles` compare the file
with that digest, so a file changed after `measure` fails the check instead of
passing on an old line count. A run that fails reports itself in its `failed`
step, and `end` gives the claim back. The lens has no `workingDir`: it needs no
files, only the request's text.

```yaml
name: change-checking
version: 1
inputs:
  type: object
  properties:
    item: { type: string }
  required: [item]
trigger:
  signal:
    key: stage
    scope: item
jobs:
  - name: stage
    steps:
      - name: claim
        labels: {}
        guard: ${{ false }}
        task: {
          "type": "behavior",
          "behaviorType": "@swamp/factory/lease",
          "behaviorName": "lease-${{ inputs.item }}-stage-checking",
          "methodName": "claim",
          "inputs": {
            "item": "${{ inputs.item }}",
            "state": "checking",
            "minutes": 60,
          },
        }
      - name: stuck
        dependsOn: [{ step: claim, condition: { type: succeeded } }]
        guard: ${{ !steps.claim.outputs.exhausted }}
        task: {
          "type": "behavior",
          "behavior": "${{ inputs.item }}",
          "methodName": "change_stalled",
          "inputs": { "state": "checking" },
        }
      - name: open-findings
        dependsOn: [{ step: claim, condition: { type: succeeded } }]
        guard: >-
          ${{ !model.method('lease-' + inputs.item + '-stage-checking', 'keep', {'turn': steps.claim.outputs.turn}).mayWork }}
        task: {
          "type": "behavior",
          "behaviorType": "@swamp/factory/findings",
          "behaviorName": "${{ inputs.item }}-findings",
          "methodName": "open",
          "inputs": {
            "settings": {
              "requiredVerifiers": {
                "request": [
                  {
                    "name": "words",
                    "type": "@swamp/factory/checker-command",
                    "checker": "words",
                  },
                  {
                    "name": "risk",
                    "type": "@swamp/factory/checker-lens",
                    "checker": "risk",
                  },
                ],
              },
            },
          },
        }
      - name: open-evidence
        dependsOn: [{ step: claim, condition: { type: succeeded } }]
        guard: >-
          ${{ !model.method('lease-' + inputs.item + '-stage-checking', 'keep', {'turn': steps.claim.outputs.turn}).mayWork }}
        task: {
          "type": "behavior",
          "behaviorType": "@swamp/factory/evidence",
          "behaviorName": "${{ inputs.item }}-evidence",
          "methodName": "open",
          "inputs": {
            "settings": {
              "requiredEvidence": {
                "request": [
                  {
                    "kind": "check_run",
                    "name": "words",
                    "type": "@swamp/factory/checker-command",
                    "checker": "words",
                  },
                ],
              },
            },
          },
        }
      - name: open-decision
        dependsOn: [{ step: claim, condition: { type: succeeded } }]
        guard: >-
          ${{ !model.method('lease-' + inputs.item + '-stage-checking', 'keep', {'turn': steps.claim.outputs.turn}).mayWork }}
        task: {
          "type": "behavior",
          "behaviorType": "@swamp/factory/decision",
          "behaviorName": "${{ inputs.item }}-decision",
          "methodName": "open",
          "inputs": {
            "settings": {
              "questions": {
                "request": {
                  "review": {
                    "outcomes": [
                      "not_needed",
                      "needed",
                      "approved",
                      "rejected",
                    ],
                    "deciders": [
                      {
                        "type": "@swamp/factory/decider-rules",
                        "name": "rules",
                      },
                    ],
                  },
                },
              },
              "overrideWhen": "outcome in [\"approved\", \"rejected\"] && actor.initiatedBy in [\"user:ann\"] && (current == \"needed\" || current == outcome)",
            },
          },
        }
      - name: open-words
        dependsOn: [{ step: claim, condition: { type: succeeded } }]
        guard: >-
          ${{ !model.method('lease-' + inputs.item + '-stage-checking', 'keep', {'turn': steps.claim.outputs.turn}).mayWork }}
        task: {
          "type": "behavior",
          "behaviorType": "@swamp/factory/checker-command",
          "behaviorName": "${{ inputs.item }}-words",
          "methodName": "open",
          "globalArgs": {
            "verifier": "words",
            "command": [
              "sh",
              "-c",
              "if grep -Hn FORBIDDEN requests/${{ inputs.item }}.yaml; then exit 1; fi",
            ],
            "workingDir": "/srv/change-review",
            "expectedFiles": {
              "request": "requests/${{ inputs.item }}.yaml",
            },
          },
        }
      - name: open-risk
        dependsOn: [{ step: claim, condition: { type: succeeded } }]
        guard: >-
          ${{ !model.method('lease-' + inputs.item + '-stage-checking', 'keep', {'turn': steps.claim.outputs.turn}).mayWork }}
        task: {
          "type": "behavior",
          "behaviorType": "@swamp/factory/checker-lens",
          "behaviorName": "${{ inputs.item }}-risk",
          "methodName": "open",
          "globalArgs": {
            "verifier": "risk",
            "runner": { "type": "@local/fake-runner", "settings": {} },
            "model": "none",
            "prompt": "Would this change be hard to undo?",
            "expectedFiles": {
              "request": "requests/${{ inputs.item }}.yaml",
            },
          },
        }
      - name: item
        dependsOn: [
          { step: open-findings, condition: { type: succeeded } },
          { step: open-evidence, condition: { type: succeeded } },
          { step: open-decision, condition: { type: succeeded } },
          { step: open-words, condition: { type: succeeded } },
          { step: open-risk, condition: { type: succeeded } },
        ]
        guard: >-
          ${{ !model.method('lease-' + inputs.item + '-stage-checking', 'keep', {'turn': steps.claim.outputs.turn}).mayWork }}
        task: {
          "type": "behavior",
          "behavior": "${{ inputs.item }}",
          "methodName": "show",
          "inputs": {},
        }
      - name: version
        dependsOn: [{ step: item, condition: { type: succeeded } }]
        guard: >-
          ${{ !model.method('lease-' + inputs.item + '-stage-checking', 'keep', {'turn': steps.claim.outputs.turn}).mayWork }}
        task: {
          "type": "behavior",
          "behavior": "${{ inputs.item }}",
          "methodName": "advance",
          "inputs": {
            "kind": "request",
            "digest": "${{ steps.item.outputs.fields.digest }}",
          },
        }
      - name: verify
        dependsOn: [{ step: version, condition: { type: succeeded } }]
        guard: >-
          ${{ !model.method('lease-' + inputs.item + '-stage-checking', 'keep', {'turn': steps.claim.outputs.turn}).mayWork }}
        task: {
          "type": "workflow",
          "workflowIdOrName": "@swamp/factory/verify",
          "inputs": {
            "item": "${{ inputs.item }}",
            "kind": "request",
            "checkers": [
              "${{ inputs.item }}-words",
              "${{ inputs.item }}-risk",
            ],
            "since": "${{ steps.claim.outputs.entered }}",
            "lease": "lease-${{ inputs.item }}-stage-checking",
            "turn": "${{ steps.claim.outputs.turn }}",
          },
        }
      - name: checked
        dependsOn: [{ step: verify, condition: { type: succeeded } }]
        guard: >-
          ${{ !model.method('lease-' + inputs.item + '-stage-checking', 'keep', {'turn': steps.claim.outputs.turn}).mayWork || steps.verify.outputs.result.result != 'pass' }}
        task: {
          "type": "behavior",
          "behavior": "${{ inputs.item }}",
          "methodName": "change_checked",
          "inputs": {},
        }
      - name: not-clean
        dependsOn: [{ step: verify, condition: { type: succeeded } }]
        guard: >-
          ${{ !model.method('lease-' + inputs.item + '-stage-checking', 'keep', {'turn': steps.claim.outputs.turn}).mayWork || steps.verify.outputs.result.result == 'pass' }}
        task: {
          "type": "behavior",
          "behavior": "${{ inputs.item }}",
          "methodName": "change_stalled",
          "inputs": { "state": "checking" },
        }
      - name: failed
        dependsOn: [
          { step: stuck, condition: { type: always } },
          { step: checked, condition: { type: always } },
          { step: not-clean, condition: { type: always } },
        ]
        guard: >-
          ${{ model.method('lease-' + inputs.item + '-stage-checking', 'keep', {'turn': steps[?'claim'].outputs.turn.orValue(0)}).lost || data.lifecycleState(inputs.item) != 'checking' }}
        task: {
          "type": "behavior",
          "behavior": "${{ inputs.item }}",
          "methodName": "change_stalled",
          "inputs": { "state": "checking" },
        }
      - name: end
        labels: {}
        dependsOn: [{ step: failed, condition: { type: always } }]
        guard: >-
          ${{ !model.method('lease-' + inputs.item + '-stage-checking', 'keep', {'turn': steps[?'claim'].outputs.turn.orValue(0)}).mine }}
        task: {
          "type": "behavior",
          "behavior": "lease-${{ inputs.item }}-stage-checking",
          "methodName": "release",
          "inputs": {
            "subject": "${{ steps.claim.outputs.subject }}",
            "turn": "${{ steps.claim.outputs.turn }}",
          },
        }
```

## The deciding stage

The rules answer `not_needed` for a small, clean request and `needed` for the
rest. The stage reads the answer from its own step's outputs.

```yaml
name: change-deciding
version: 1
inputs:
  type: object
  properties:
    item: { type: string }
  required: [item]
trigger:
  signal:
    key: stage
    scope: item
jobs:
  - name: stage
    steps:
      - name: claim
        labels: {}
        guard: ${{ false }}
        task: {
          "type": "behavior",
          "behaviorType": "@swamp/factory/lease",
          "behaviorName": "lease-${{ inputs.item }}-stage-deciding",
          "methodName": "claim",
          "inputs": {
            "item": "${{ inputs.item }}",
            "state": "deciding",
            "minutes": 60,
          },
        }
      - name: stuck
        dependsOn: [{ step: claim, condition: { type: succeeded } }]
        guard: ${{ !steps.claim.outputs.exhausted }}
        task: {
          "type": "behavior",
          "behavior": "${{ inputs.item }}",
          "methodName": "change_stalled",
          "inputs": { "state": "deciding" },
        }
      - name: open-decision
        dependsOn: [{ step: claim, condition: { type: succeeded } }]
        guard: >-
          ${{ !model.method('lease-' + inputs.item + '-stage-deciding', 'keep', {'turn': steps.claim.outputs.turn}).mayWork }}
        task: {
          "type": "behavior",
          "behaviorType": "@swamp/factory/decision",
          "behaviorName": "${{ inputs.item }}-decision",
          "methodName": "open",
          "inputs": {
            "settings": {
              "questions": {
                "request": {
                  "review": {
                    "outcomes": [
                      "not_needed",
                      "needed",
                      "approved",
                      "rejected",
                    ],
                    "deciders": [
                      {
                        "type": "@swamp/factory/decider-rules",
                        "name": "rules",
                      },
                    ],
                  },
                },
              },
              "overrideWhen": "outcome in [\"approved\", \"rejected\"] && actor.initiatedBy in [\"user:ann\"] && (current == \"needed\" || current == outcome)",
            },
          },
        }
      - name: open-rules
        dependsOn: [{ step: claim, condition: { type: succeeded } }]
        guard: >-
          ${{ !model.method('lease-' + inputs.item + '-stage-deciding', 'keep', {'turn': steps.claim.outputs.turn}).mayWork }}
        task: {
          "type": "behavior",
          "behaviorType": "@swamp/factory/decider-rules",
          "behaviorName": "${{ inputs.item }}-rules",
          "methodName": "open",
          "globalArgs": {
            "questions": {
              "review": [
                {
                  "name": "small",
                  "outcome": "not_needed",
                  "when": {
                    "lines": {
                      "check": "item.fields.lines <= 10",
                      "value": "item.fields.lines",
                    },
                    "clean": {
                      "check": "notes.findings.blocking == 0 && notes.findings.missingVerifiers == 0 && notes.findings.errored == 0",
                      "value": "notes.findings.blocking",
                    },
                  },
                },
                { "name": "everything_else", "outcome": "needed" },
              ],
            },
          },
        }
      - name: now
        dependsOn: [
          { step: open-decision, condition: { type: succeeded } },
          { step: open-rules, condition: { type: succeeded } },
        ]
        guard: >-
          ${{ !model.method('lease-' + inputs.item + '-stage-deciding', 'keep', {'turn': steps.claim.outputs.turn}).mayWork }}
        task: {
          "type": "behavior",
          "behavior": "${{ inputs.item }}",
          "methodName": "summary",
          "inputs": {},
        }
      - name: ask
        dependsOn: [{ step: now, condition: { type: succeeded } }]
        guard: >-
          ${{ !model.method('lease-' + inputs.item + '-stage-deciding', 'keep', {'turn': steps.claim.outputs.turn}).mayWork }}
        task: {
          "type": "behavior",
          "behavior": "${{ inputs.item }}-rules",
          "methodName": "decide",
          "inputs": {
            "question": "review",
            "subject": "${{ steps.now.outputs.subjects.request }}",
          },
        }
      - name: read
        dependsOn: [{ step: ask, condition: { type: succeeded } }]
        guard: >-
          ${{ !model.method('lease-' + inputs.item + '-stage-deciding', 'keep', {'turn': steps.claim.outputs.turn}).mayWork }}
        task: {
          "type": "behavior",
          "behavior": "${{ inputs.item }}-decision",
          "methodName": "outcome",
          "inputs": {
            "question": "review",
            "subject": "${{ steps.now.outputs.subjects.request }}",
          },
        }
      - name: pass
        dependsOn: [{ step: read, condition: { type: succeeded } }]
        guard: >-
          ${{ !model.method('lease-' + inputs.item + '-stage-deciding', 'keep', {'turn': steps.claim.outputs.turn}).mayWork || steps.read.outputs.outcome != 'not_needed' }}
        task: {
          "type": "behavior",
          "behavior": "${{ inputs.item }}",
          "methodName": "change_pass",
          "inputs": {},
        }
      - name: review
        dependsOn: [{ step: read, condition: { type: succeeded } }]
        guard: >-
          ${{ !model.method('lease-' + inputs.item + '-stage-deciding', 'keep', {'turn': steps.claim.outputs.turn}).mayWork || steps.read.outputs.outcome != 'needed' }}
        task: {
          "type": "behavior",
          "behavior": "${{ inputs.item }}",
          "methodName": "change_ask",
          "inputs": {},
        }
      - name: failed
        dependsOn: [
          { step: stuck, condition: { type: always } },
          { step: pass, condition: { type: always } },
          { step: review, condition: { type: always } },
        ]
        guard: >-
          ${{ model.method('lease-' + inputs.item + '-stage-deciding', 'keep', {'turn': steps[?'claim'].outputs.turn.orValue(0)}).lost || data.lifecycleState(inputs.item) != 'deciding' }}
        task: {
          "type": "behavior",
          "behavior": "${{ inputs.item }}",
          "methodName": "change_stalled",
          "inputs": { "state": "deciding" },
        }
      - name: end
        labels: {}
        dependsOn: [{ step: failed, condition: { type: always } }]
        guard: >-
          ${{ !model.method('lease-' + inputs.item + '-stage-deciding', 'keep', {'turn': steps[?'claim'].outputs.turn.orValue(0)}).mine }}
        task: {
          "type": "behavior",
          "behavior": "lease-${{ inputs.item }}-stage-deciding",
          "methodName": "release",
          "inputs": {
            "subject": "${{ steps.claim.outputs.subject }}",
            "turn": "${{ steps.claim.outputs.turn }}",
          },
        }
```

## A person's answer

A person runs this through serve; `overrideWhen` admits only `user:ann`, so it
must be signed in. The `now` and `override` steps never skip, since a person's
answer is not safe to repeat by guessing.

The answer names the version the person read: `subject` is the item's
`subjects.request` from `summary`, read when they read the request. Never fill
it from the item's current version inside the workflow: if the file was changed
and resent after they read it, their answer would approve a version they never
saw. `same` refuses an answer for an older version, or once the item has left
`approving`, and the override is recorded on the version named, so a stale
answer never moves the item. An answer approves the version in the record, not
the file as it is now: whatever acts on an approved request uses the digest in
the approved subject (the override's `subject`), not the item's `digest` field,
and refuses a file whose hash differs.

The first answer stands. Two answers sent at once can both pass `same`, since
neither has moved the item yet, so `overrideWhen` also looks at `current`: once
`needed` is replaced, only the same answer is allowed. Without that, both are
recorded and the last one can disagree with the item's state.

- The refused person reads `overrideWhen does not allow it`: look at the item's
  state before looking for a missing right.
- Two equal answers at once are both recorded; the item ends right and the
  second run fails.
- A run that stopped after its override is finished by sending the same answer
  again. To change the answer, change the file and resend it.
- A ledger already open keeps its old rule until `repin`, and refuses the new
  one as `already_open`.

```yaml
name: change-answer
version: 1
inputs:
  type: object
  properties:
    item: { type: string }
    subject: { type: string }
    answer: { type: string, enum: [approved, rejected] }
    reason: { type: string }
  required: [item, subject, answer, reason]
jobs:
  - name: answer
    steps:
      - name: now
        guard: ${{ false }}
        task: {
          "type": "behavior",
          "behavior": "${{ inputs.item }}",
          "methodName": "summary",
          "inputs": {},
        }
      - name: same
        dependsOn: [{ step: now, condition: { type: succeeded } }]
        task: {
          "type": "assert",
          "expr": "data.lifecycleState(inputs.item) == 'approving' && steps.now.outputs.subjects.request == inputs.subject",
          "message": "This answer is for a version that is no longer waiting: read the request again",
          "severity": "high",
        }
      - name: override
        dependsOn: [{ step: same, condition: { type: succeeded } }]
        guard: ${{ false }}
        task: {
          "type": "behavior",
          "behavior": "${{ inputs.item }}-decision",
          "methodName": "override",
          "inputs": {
            "question": "review",
            "outcome": "${{ inputs.answer }}",
            "reason": "${{ inputs.reason }}",
            "subject": "${{ inputs.subject }}",
          },
        }
      - name: approve
        dependsOn: [{ step: override, condition: { type: succeeded } }]
        guard: ${{ inputs.answer != 'approved' }}
        task: {
          "type": "behavior",
          "behavior": "${{ inputs.item }}",
          "methodName": "change_approve",
          "inputs": {},
        }
      - name: reject
        dependsOn: [{ step: override, condition: { type: succeeded } }]
        guard: ${{ inputs.answer != 'rejected' }}
        task: {
          "type": "behavior",
          "behavior": "${{ inputs.item }}",
          "methodName": "change_reject",
          "inputs": {},
        }
```

## Resuming after a fix

After `needs_attention`, or while it waits for Ann, the person fixes the request
and sends it again; the item goes back to `checking` and is checked again, and
an answer for the old version is refused. `measure` reads the digest and the
line count from the file again, as when opening, so the rules judge the new
version's size. `waiting` refuses a resend from any other state before any field
changes, so a finished item can't be resent. `resume` runs only once both fields
are set: a resend that fails part way leaves the item waiting, and running it
again is safe.

```yaml
name: change-again
version: 1
inputs:
  type: object
  properties:
    item: { type: string }
  required: [item]
jobs:
  - name: again
    steps:
      - name: waiting
        task: {
          "type": "assert",
          "expr": "data.lifecycleState(inputs.item) in ['approving', 'needs_attention']",
          "message": "Only a request that waits for an answer or a fix can be sent again",
          "severity": "high",
        }
      - name: measure
        dependsOn: [{ step: waiting, condition: { type: succeeded } }]
        task: {
          "type": "behavior",
          "behaviorType": "command/shell",
          "behaviorName": "${{ inputs.item }}-measure",
          "methodName": "execute",
          "inputs": {
            "run": "t=$(mktemp) && cp requests/${{ inputs.item }}.yaml $t && printf 'sha256:%s %s' $(shasum -a 256 $t | cut -c1-64) $(wc -l < $t | tr -d ' '); s=$?; rm -f $t; exit $s",
            "workingDir": "/srv/change-review",
          },
        }
      - name: digest
        dependsOn: [{ step: measure, condition: { type: succeeded } }]
        task: {
          "type": "behavior",
          "behavior": "${{ inputs.item }}",
          "methodName": "set_field",
          "inputs": {
            "name": "digest",
            "value": "${{ steps.measure.outputs.stdout.substring(0, 71) }}",
          },
        }
      - name: lines
        dependsOn: [{ step: digest, condition: { type: succeeded } }]
        task: {
          "type": "behavior",
          "behavior": "${{ inputs.item }}",
          "methodName": "set_field",
          "inputs": {
            "name": "lines",
            "value": "${{ int(steps.measure.outputs.stdout.substring(72, size(steps.measure.outputs.stdout))) }}",
          },
        }
      - name: resume
        dependsOn: [
          { step: digest, condition: { type: succeeded } },
          { step: lines, condition: { type: succeeded } },
        ]
        task: {
          "type": "behavior",
          "behavior": "${{ inputs.item }}",
          "methodName": "change_resume",
          "inputs": {},
        }
```

## A runner without a paid model

`checker-lens` calls a runner's `run` method with `prompt`, `readOnly`,
`persistSession`, `workingDir`, `outputSchema`, `model`, `sandbox` (always
`required`) and `reads` (`workingDir`, unless the lens is set to
`reads: machine`), and reads the `runResult` record it writes: `output` is JSON
text with `verdict` (`pass`, `fail` or `error`), `reason` and `findings`,
`exitCode` is 0, and `sandboxed` is `true`; a runner that doesn't take `sandbox`
or answer `sandboxed: true` is refused, and so is one that is sent `reads` and
doesn't take it or answer with the same value. This stand-in always passes; use
`@swamp/agent-runner` for a real review.

```ts
// A stand-in for @swamp/agent-runner: no model. It keeps what it was asked, to see what a lens sends.
import { z } from "npm:zod@4.6.7";
export const model = {
  type: "@local/fake-runner",
  version: "2026.12.24.1",
  globalArguments: z.object({}),
  resources: {
    runResult: {
      description: "The answer",
      schema: z.record(z.string(), z.unknown()),
      lifetime: "infinite" as const,
      garbageCollection: 10,
    },
  },
  methods: {
    run: {
      description: "Answer a review",
      arguments: z.object({
        prompt: z.string(),
        readOnly: z.boolean(),
        persistSession: z.boolean(),
        workingDir: z.string(),
        outputSchema: z.record(z.string(), z.unknown()),
        model: z.string(),
        sandbox: z.string(),
        reads: z.string().optional(),
      }),
      execute: async (
        args: Record<string, unknown>,
        context: {
          writeResource: (s: string, n: string, d: unknown) => Promise<unknown>;
        },
      ) => (await new Promise((r) => setTimeout(r, 8000)), {
        dataHandles: [
          await context.writeResource(
            "runResult",
            `run-${crypto.randomUUID()}`,
            {
              output: JSON.stringify({
                verdict: "pass",
                reason: null,
                findings: [],
              }),
              exitCode: 0,
              sandboxed: true,
              reads: args.reads,
              asked: args,
            },
          ),
        ],
      }),
    },
  },
};
```

## The watcher

For serve; without one, `heal` does this (process-and-stages.md). A scheduled
workflow runs it every minute here (every 5 in production). It resends a lost
start once, tells a person about everything else, and stops when it can't read
runs. It signs in as its own user, which needs `signal` on the stage workflows.
Its `WATCH_AFTER` is seconds; keep it over 20 minutes in production, since serve
resends lost signals for 15. If other repositories share the datastore, add
`&& ns == "<your namespace>"` to both queries.

```yaml
id: 5f2c0a51-3a4d-4c1e-9a55-0c4d1f7b9e01
name: change-watch
version: 1
trigger:
  schedule: "* * * * *"
jobs:
  - name: watch
    steps:
      - name: watch
        task:
          type: behavior
          behaviorType: command/shell
          behaviorName: change-watcher
          methodName: execute
          inputs:
            run: WATCH_AFTER=75 WATCH_SERVE=ws://127.0.0.1:19291 SWAMP_SERVER_TOKEN=$(cat .tokens/watcher) deno run -A watch.ts
            workingDir: /srv/change-review
```

```ts
// The watcher, by the guide's rules. It resends a lost start once, tells a person about the rest, and stops when it cannot read the runs.
const AFTER = Number(Deno.env.get("WATCH_AFTER") ?? 1200),
  WORKING = ["checking", "deciding"],
  SERVE = Deno.env.get("WATCH_SERVE")!;
async function swamp(...args: string[]) {
  const o = await new Deno.Command("swamp", {
      args: [...args, "--json"],
      stdin: "null",
    }).output(),
    text = new TextDecoder().decode(o.stdout);
  if (!o.success) {
    throw new Error(
      `swamp ${args[0]} ${args[1]}: ${
        (text + new TextDecoder().decode(o.stderr)).slice(-300)
      }`,
    );
  }
  return JSON.parse(text.slice(text.indexOf("{")));
}
const tell = (item: string, why: string) =>
  Deno.writeTextFile(
    "alerts.log",
    `${new Date().toISOString()} ${item}: ${why}\n`,
    { append: true },
  );
const sent = JSON.parse(
  await Deno.readTextFile("watch.json").catch(() => "{}"),
);
let runs, items, moves;
try {
  items = (await swamp(
    "data",
    "query",
    'modelType == "@swamp/factory/item" && name == "_lifecycle"',
  )).results;
  moves = (await swamp(
    "data",
    "query",
    'modelType == "@swamp/factory/item" && name == "_lifecycle_intent"',
  )).results;
  runs = (await swamp("workflow", "history", "search", "change-")).results;
  if (![runs, items, moves].every(Array.isArray)) {
    throw new Error("no list of runs, items or moves");
  }
} catch (error) {
  await tell("all", `the watcher cannot read: ${(error as Error).message}`);
  Deno.exit(1);
}
// An unsettled intent whose run left no record is a move still running, or lost once it is old. A lost first move has no _lifecycle record at all.
const recorded = new Map(
    items.map((
      i: { modelId: string; content: { runId?: string } },
    ) => [i.modelId, i.content.runId]),
  ),
  pending = new Set<string>();
for (const { modelName: item, modelId, content: m } of moves) {
  if (m.settled || recorded.get(modelId) === m.runId) continue;
  pending.add(modelId);
  const key = `${item} lost ${m.runId}`;
  if (sent[key] || Date.now() - Date.parse(m.startedAt) < AFTER * 1000) {
    continue;
  }
  await tell(
    item,
    `${m.method} (${m.from} to ${m.to}) never finished: check that no run is still working on ${item} and what the move did, then set its real state with swamp behavior lifecycle set ${item} <state>`,
  );
  sent[key] = "told";
}
for (const { modelName: item, modelId, content: c } of items) {
  if (pending.has(modelId)) continue;
  if (
    !WORKING.includes(c.state) ||
    Date.now() - Date.parse(c.transitionedAt) < AFTER * 1000
  ) continue;
  const mine = runs.filter((
    r: { workflowName: string; startedAt: string; inputs?: { item?: string } },
  ) =>
    r.workflowName === `change-${c.state}` && r.inputs?.item === item &&
    r.startedAt >= c.transitionedAt
  );
  if (
    mine.some((r: { status: string }) =>
      ["running", "pending", "suspended"].includes(r.status)
    )
  ) continue;
  const key = `${item} ${c.state} ${c.transitionedAt}`;
  if (mine.some((r: { status: string }) => r.status === "failed")) {
    if (!sent[key]) await tell(item, `${c.state} failed and left it there`);
    sent[key] = "told";
    continue;
  }
  if (sent[key] === "sent") {
    await tell(item, `still in ${c.state} after a second start`);
    sent[key] = "told";
    continue;
  }
  if (sent[key]) continue;
  try {
    await swamp(
      "workflow",
      "signal",
      "--workflow",
      `change-${c.state}`,
      "--key",
      "stage",
      "--scope",
      item,
      "--payload",
      JSON.stringify({ item }),
      "--server",
      SERVE,
      "--idempotency-key",
      `watch-${item}-${c.state}-${Date.parse(c.transitionedAt)}`,
    );
    sent[key] = "sent";
    console.log(`${item}: started ${c.state} again`);
  } catch (error) {
    // Say it once, and try the signal again on the next run.
    if (!sent[`${key} unsent`]) {
      await tell(
        item,
        `the start could not be sent: ${(error as Error).message}`,
      );
    }
    sent[`${key} unsent`] = "told";
  }
}
await Deno.writeTextFile("watch.json", JSON.stringify(sent));
```

## Serve, sign-in and grants

`overrideWhen` reads `actor.initiatedBy`, which is a signed-in user only through
serve with tokens; locally you are your OS user and are refused. To make tokens
and grants, see [../../serve/guide.md](../../serve/guide.md).

```sh
swamp serve --port 19291 --auth-mode token --admins user:ops
```

- `service:lifecycle-trigger` needs `signal` on `workflow:change-*`, or no stage
  starts.
- The watcher's user needs `signal` on `workflow:change-*`.
- People who answer need `run` on `workflow:change-answer` and
  `workflow:change-again`, and `read` on `data:change-*` to see the version.
- With `auth.steps-require-explicit-grant` on, whoever runs `change-request` or
  `change-again` also needs `run` on `behavior:change-*-measure`.

## Running it

- By hand, without serve: open a request, then let `drive` run its stages:
  `swamp workflow run @swamp/factory/drive --input item=change-1 --input next=change_next`.
  Watch the moves with `swamp behavior lifecycle history change-1`. Without
  serve, nobody is `user:ann`: name your own login in `overrideWhen` to answer.
- Stuck items, without serve: open a request, start `drive`, kill it with
  `kill -9` during the check, and let `heal` finish it:
  `swamp workflow run @swamp/factory/heal --input prefix=change- --input next=change_next --input quiet=0`.
- Two runs at once: start `drive` twice together on a new request. Both succeed,
  and `change-1-risk-runner` holds one answer.
- Answering: read the request and its version first, then answer for that
  version.
  `swamp data query 'modelName == "change-1" && name == "subject-request"' --json`
  shows it under `content.subject`:
  `swamp workflow run change-answer --input item=change-1 --input subject=<that version> --input answer=approved --input reason="..."`.
  Change the file, resend it with
  `swamp workflow run change-again --input item=change-1`, then answer with the
  old version: it is refused.
- Two answers at once: with a request in `approving`, start `change-answer`
  twice together for the same `subject`, once `approved` and once `rejected`.
  One run must fail, and the decision ledger must hold one override, the one
  that agrees with the item's state.
- A request that grows must wait for a person: open a 3-line request that
  contains `FORBIDDEN` and `drive` it (it stops in `needs_attention`); replace
  the file with a clean 900-line one, run `change-again` and `drive` it again.
  The item must go to `approving`, not `done`.
- Under serve: open the request through serve and the stages start themselves.
  Then kill serve during a check, restart it, and see the run go on.

## Checking the process

`assertProcessConformance` (`process@1`) is not in a published extension yet.
Copy `factory/_shared/testing/process_conformance.ts` and
`factory/_shared/lib/{lifecycle,context,errors}.ts` from
https://github.com/swamp-club/swamp-extensions, keeping the folders, and add
`@std/assert`:

```ts
import { assertProcessConformance } from "./_shared/testing/process_conformance.ts";
import {
  extension,
  workingStates,
} from "./extensions/models/change_process.ts";

Deno.test("process@1", () =>
  assertProcessConformance(
    { lifecycle: extension.lifecycle, workingStates },
    "change",
  ));
```
