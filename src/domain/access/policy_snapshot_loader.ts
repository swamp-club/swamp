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

import { getLogger } from "@logtape/logtape";
import {
  type DiagnosticPhaseHandle,
  observeDiagnosticPhase,
  outsideDiagnosticArea,
  startDiagnosticPhase,
} from "../diagnostics/diagnostic_phase.ts";
import { Environment } from "cel-js";
import { getTracer } from "../../infrastructure/tracing/mod.ts";
import { registerArithmeticOverloads } from "../../infrastructure/cel/cel_evaluator.ts";
import {
  type ConditionTypeLiteralReader,
  findGrantSpellingIssues,
} from "./grant_spelling.ts";
import { findGrantMethodIssues } from "./grant_methods.ts";
import type {
  UnifiedDataRepository,
  UnreadableModelRecord,
} from "../data/repositories.ts";
import type { EventBus } from "../events/event_bus.ts";
import type {
  DefinitionCreated,
  DefinitionUpdated,
  ModelCreated,
  ModelUpdated,
} from "../events/types.ts";
import {
  type Grant,
  GRANT_MODEL_TYPE,
  GrantSchema,
} from "../models/access/grant_model.ts";
import {
  type Group,
  GROUP_MODEL_TYPE,
  GroupSchema,
} from "../models/access/group_model.ts";
import { ModelType } from "../models/model_type.ts";
import type { Data } from "../data/data.ts";
import type { PrincipalContext } from "./principal_context.ts";
import type { ConditionEvaluator } from "./policy_snapshot.ts";
import { PolicySnapshot } from "./policy_snapshot.ts";
import { narrowedPolicy, PolicyRelease } from "./policy_release.ts";
import type { ResourceKind } from "./resource_selector.ts";
import {
  CONDITION_FIELDS,
  conditionFieldAbsentValue,
  conditionFieldsUnavailableForActions,
  type ConditionFindingsReader,
  MissingConditionFieldError,
  referencedConditionFields,
  unguardedTagMessage,
} from "./condition_fields.ts";
import {
  failedAccessData,
  type FailedRecord,
  problemOf,
  recordKey,
  remedyFor,
  type UnreadableAccessRecord,
  UnreadableAccessRecordsError,
  unreadableRecord,
} from "./unreadable_access_records.ts";
import {
  GrantBasedAccessDecisionService,
  type GrantBasedAccessDecisionServiceOptions,
} from "./grant_based_access_decision_service.ts";

const logger = getLogger(["swamp", "domain", "access", "policy-snapshot"]);

const GRANT_MODEL_TYPE_STR = GRANT_MODEL_TYPE.normalized;
const GROUP_MODEL_TYPE_STR = GROUP_MODEL_TYPE.normalized;

function buildCelEnvironment(kind: ResourceKind): Environment {
  const env = new Environment({ unlistedVariablesAreDyn: false });
  registerArithmeticOverloads(env);
  for (const field of CONDITION_FIELDS[kind]) {
    env.registerVariable(field.name, field.type);
  }
  env.registerVariable("principal", "map");
  return env;
}

/**
 * a request field the request lacks is evaluated as its zero value, and a
 * missing resource field throws so a deny needing it fails closed; the check is
 * structural on the parsed condition, never on error text
 */
export function createConditionEvaluator(): ConditionEvaluator {
  const environments = new Map<ResourceKind, Environment>();
  const references = new Map<string, string[]>();
  const kinds: ResourceKind[] = [
    "workflow",
    "model",
    "data",
    "access",
    "vault",
    "workspace",
    "workspace-log",
  ];
  for (const kind of kinds) {
    environments.set(kind, buildCelEnvironment(kind));
  }

  return (
    condition: string,
    resourceKind: ResourceKind,
    resourceFields: Record<string, unknown>,
    principalContext: PrincipalContext,
  ): boolean => {
    const env = environments.get(resourceKind);
    if (!env) return false;
    const key = `${resourceKind}:${condition}`;
    let referenced = references.get(key);
    if (!referenced) {
      const parsed = env.parse(condition) as unknown as { ast: unknown };
      referenced = referencedConditionFields(parsed.ast, resourceKind);
      references.set(key, referenced);
    }
    const context: Record<string, unknown> = { ...resourceFields };
    const missing: string[] = [];
    for (const field of CONDITION_FIELDS[resourceKind]) {
      if (!referenced.includes(field.name) || field.name in context) continue;
      if (field.role === "request") {
        context[field.name] = conditionFieldAbsentValue(field);
      } else {
        missing.push(field.name);
      }
    }
    if (missing.length > 0) throw new MissingConditionFieldError(missing);
    context.principal = principalContext;
    const result = env.evaluate(condition, context);
    return result === true;
  };
}

const referenceEnvironments = new Map<ResourceKind, Environment>();

/**
 * a condition that does not parse counts as referencing the field, so a caller
 * that skips deciding on it never decides on a condition it cannot read
 */
export function conditionReferencesField(
  condition: string,
  kind: ResourceKind,
  field: string,
): boolean {
  let env = referenceEnvironments.get(kind);
  if (!env) {
    env = buildCelEnvironment(kind);
    referenceEnvironments.set(kind, env);
  }
  try {
    const parsed = env.parse(condition) as unknown as { ast: unknown };
    return referencedConditionFields(parsed.ast, kind).includes(field);
  } catch {
    return true;
  }
}

/**
 * a deny referencing a variable no handler supplies yet now refuses every
 * request of its kind, so the loader names these grants
 */
function grantsReferencingUnsupplied(grants: readonly Grant[]): Grant[] {
  return grants.filter((grant) => {
    if (!grant.condition) return false;
    const kind = grant.resource.kind;
    const unsupplied = CONDITION_FIELDS[kind]
      .filter((f) => !f.supplied)
      .map((f) => f.name);
    if (unsupplied.length === 0) return false;
    try {
      const parsed = buildCelEnvironment(kind).parse(
        grant.condition,
      ) as unknown as {
        ast: unknown;
      };
      return referencedConditionFields(parsed.ast, kind).some((name) =>
        unsupplied.includes(name)
      );
    } catch {
      return false;
    }
  });
}

/** names no decision on the grant's actions can supply, so a deny refuses and an allow never matches */
function grantsNamingUnavailableFields(grants: readonly Grant[]): Grant[] {
  return grants.filter((grant) => {
    if (!grant.condition) return false;
    try {
      const parsed = buildCelEnvironment(grant.resource.kind).parse(
        grant.condition,
      ) as unknown as { ast: unknown };
      return conditionFieldsUnavailableForActions(
        parsed.ast,
        grant.resource.kind,
        grant.actions,
      ).length > 0;
    } catch {
      return false;
    }
  });
}

export type PolicyReloadMode = "manual" | "auto";

/**
 * keeps the version an earlier build read if it was an active deny (fail
 * closed), else nothing; dropping an allow is fail safe, but a deny never read
 * cannot be kept
 */
export function retainedUnreadableGrant(
  lastKnown: Grant | undefined,
): Grant | null {
  if (lastKnown?.effect === "deny" && lastKnown.state === "active") {
    return lastKnown;
  }
  return null;
}

/**
 * last-known members of unreadable groups still meet deny grants on them, but
 * allow grants to such a group are suspended, so a removed member gets no allow
 * through it
 */
export function withoutAllowsToGroups(
  grants: readonly Grant[],
  suspendedGroups: ReadonlySet<string>,
): Grant[] {
  return grants.filter((grant) =>
    !(grant.effect === "allow" && grant.subject.kind === "group" &&
      suspendedGroups.has(grant.subject.name))
  );
}

type RecordRead =
  | { attrs: Record<string, unknown> }
  | { error: unknown; cause: UnreadableAccessRecord["cause"] }
  | null;

/**
 * a record failing only on NotFound that no earlier build read is mid-write and
 * skipped; once read, a record that goes missing keeps what it carried
 */
function missingAndNeverRead(
  failed: FailedRecord,
  lastKnown: ReadonlyMap<string, unknown>,
): boolean {
  return failed.error instanceof Deno.errors.NotFound &&
    !lastKnown.has(recordKey(failed.modelType, failed.modelId));
}

function reportedAs(record: UnreadableAccessRecord): string {
  return `${record.outcome}|${record.cause}|${record.errorName}`;
}

function snapshotSignature(
  grants: readonly Grant[],
  groups: readonly Group[],
): string {
  return JSON.stringify([
    grants.map((grant) => JSON.stringify(grant)).sort(),
    groups.map((group) => JSON.stringify(group)).sort(),
  ]);
}

export const POLICY_BUILD_SPAN = "swamp.access.policy.build";

/** how a policy build changed what is enforced: a full load, a narrow or an applied release */
export type PolicyBuildKind = "load" | "narrow" | "apply";

interface BuildTimings {
  readMs: number;
  compileMs: number;
}

function buildSpanAttributes(
  timings: BuildTimings,
  grantCount: number,
  groupCount: number,
): Record<string, number> {
  return {
    "swamp.access.policy.read_ms": Math.round(timings.readMs),
    "swamp.access.policy.compile_ms": Math.round(timings.compileMs),
    "swamp.access.policy.grant_count": grantCount,
    "swamp.access.policy.group_count": groupCount,
  };
}

/**
 * holds event-driven rebuilds while a caller writes grants, so the one build
 * it runs afterwards is the first to offer a release of them
 */
export interface PolicyRebuildHold {
  /** ends the hold and builds once; a failed build leaves the held rebuild to run */
  load(): Promise<PolicySnapshot>;
  /** ends the hold if still held; a rebuild held meanwhile runs as usual */
  cancel(): void;
}

export class PolicySnapshotLoader {
  readonly #dataRepo: UnifiedDataRepository;
  readonly #unsubscribers: (() => void)[] = [];
  readonly #conditionEvaluator: ConditionEvaluator;
  #snapshot: PolicySnapshot = PolicySnapshot.empty();
  #pendingRebuild: Promise<void> = Promise.resolve();
  /**
   * builds run one at a time, each reading what the one before committed, so an
   * older build never overwrites a newer one's snapshot or state
   */
  #builds: Promise<void> = Promise.resolve();
  #buildsAhead = 0;
  #rebuildTimer: ReturnType<typeof setTimeout> | null = null;
  #rebuildHolds = 0;
  #rebuildHeld = false;
  #cachedDecisionService: GrantBasedAccessDecisionService | null = null;
  #decisionOptions: GrantBasedAccessDecisionServiceOptions;
  /** this process's own settings; a release overrides them only until its next build */
  #ownDecisionOptions: GrantBasedAccessDecisionServiceOptions;
  readonly #eventBus: EventBus;
  #disposed = false;
  /**
   * the grants and groups the last successful build parsed, so a record that
   * later cannot be read keeps a deny or members it had
   */
  #lastKnownGrants = new Map<string, Grant>();
  #lastKnownGroups = new Map<string, Group>();
  #unreadable: readonly UnreadableAccessRecord[] = [];
  /**
   * unreadable records already logged at error, with their error and outcome,
   * so a reload finding the same logs at debug instead
   */
  #reportedUnreadable = new Map<string, string>();
  #built = false;
  #loadedSignature = "";
  #enforcedGrants: readonly Grant[] = [];
  #enforcedGroups: readonly Group[] = [];
  #onBuilt: ((release: PolicyRelease) => void) | undefined;
  #appliedRelease: PolicyRelease | undefined;
  /**
   * each active grant already checked for spellings, with the effect, selector
   * and condition it was checked as, so a reload neither repeats findings nor
   * reparses conditions
   */
  readonly #checkedSpellings = new Map<string, string>();
  readonly #readTypeLiterals: ConditionTypeLiteralReader | undefined;
  readonly #readConditionFindings: ConditionFindingsReader | undefined;

  constructor(
    dataRepo: UnifiedDataRepository,
    eventBus: EventBus,
    mode: PolicyReloadMode = "auto",
    decisionOptions: GrantBasedAccessDecisionServiceOptions = {},
    readTypeLiterals?: ConditionTypeLiteralReader,
    readConditionFindings?: ConditionFindingsReader,
  ) {
    this.#dataRepo = dataRepo;
    this.#readTypeLiterals = readTypeLiterals;
    this.#readConditionFindings = readConditionFindings;
    this.#decisionOptions = decisionOptions;
    this.#ownDecisionOptions = decisionOptions;
    this.#conditionEvaluator = createConditionEvaluator();

    this.#eventBus = eventBus;
    if (mode === "auto") this.#subscribe();
  }

  /**
   * auto rebuilds on access-model events; manual waits for a reload. A
   * rebuild already scheduled still runs, since it follows a real change
   */
  setMode(mode: PolicyReloadMode): void {
    if (this.#disposed) return;
    const subscribed = this.#unsubscribers.length > 0;
    if (mode === "auto" && !subscribed) {
      this.#subscribe();
      // what changed while manual is read now, not at the next event
      this.#scheduleRebuild();
    } else if (mode === "manual" && subscribed) {
      this.#unsubscribe();
    }
  }

  /** the next decision uses these; a decision in flight keeps the old ones */
  setDecisionOptions(
    options: Pick<
      GrantBasedAccessDecisionServiceOptions,
      "runImpliesApprove" | "runImpliesSignal" | "writeImpliesTag"
    >,
  ): void {
    this.#ownDecisionOptions = { ...this.#ownDecisionOptions, ...options };
    this.#decisionOptions = { ...this.#decisionOptions, ...options };
    this.#cachedDecisionService = null;
    if (this.#built) this.#offerRelease();
  }

  /**
   * told the enforced policy after every build (inside the build queue) and
   * decision-setting change; it must not wait on anything a build waits for
   */
  onBuilt(listener: (release: PolicyRelease) => void): void {
    this.#onBuilt = listener;
  }

  /** what this process enforces now, for a follower to enforce in its place */
  release(): PolicyRelease {
    return PolicyRelease.of({
      grants: this.#enforcedGrants,
      groups: this.#enforcedGroups,
      knownGrants: this.#lastKnownGrants,
      knownGroups: this.#lastKnownGroups,
      decisions: {
        runImpliesApprove: this.#decisionOptions.runImpliesApprove ?? true,
        runImpliesSignal: this.#decisionOptions.runImpliesSignal ?? true,
        writeImpliesTag: this.#decisionOptions.writeImpliesTag ?? true,
      },
    });
  }

  /**
   * enforces a leader's release in place of a build; its last-known records
   * seed this process, so a later build keeps their retained denies
   */
  applyRelease(release: PolicyRelease): Promise<void> {
    const apply = () => {
      this.#decisionOptions = {
        ...this.#decisionOptions,
        ...release.decisions,
      };
      this.#snapshot = new PolicySnapshot(
        release.grants,
        release.groups,
        this.#conditionEvaluator,
      );
      this.#enforcedGrants = release.grants;
      this.#enforcedGroups = release.groups;
      this.#lastKnownGrants = new Map(release.knownGrants);
      this.#lastKnownGroups = new Map(release.knownGroups);
      this.#unreadable = [];
      this.#loadedSignature = snapshotSignature(release.grants, release.groups);
      this.#built = true;
      this.#cachedDecisionService = null;
      this.#appliedRelease = release;
    };
    const result = this.#queued("apply", () => {
      apply();
      return Promise.resolve({
        timings: { readMs: 0, compileMs: 0 },
        grantCount: release.grants.length,
        groupCount: release.groups.length,
      });
    }).then(() => {});
    this.#builds = result.catch(() => {});
    return result;
  }

  /**
   * a follower's grant commit before the leader releases it: a revoke or new
   * deny applies now, a widening waits, so a stuck publisher never keeps a
   * revoked grant live here
   */
  narrowRelease(): Promise<void> {
    const release = this.#appliedRelease;
    if (release === undefined) return this.load().then(() => {});
    const narrow = () =>
      observeDiagnosticPhase("snapshot_build", {}, async (phase) => {
        const built = await this.#buildSnapshotWithCounts(phase);
        const compileStarted = performance.now();
        const policy = narrowedPolicy(release, {
          grants: this.#enforcedGrants,
          groups: this.#enforcedGroups,
        });
        this.#decisionOptions = {
          ...this.#ownDecisionOptions,
          ...release.decisions,
        };
        this.#snapshot = new PolicySnapshot(
          policy.grants,
          policy.groups,
          this.#conditionEvaluator,
        );
        this.#enforcedGrants = policy.grants;
        this.#enforcedGroups = policy.groups;
        this.#cachedDecisionService = null;
        return {
          timings: {
            readMs: built.timings.readMs,
            compileMs: built.timings.compileMs + performance.now() -
              compileStarted,
          },
          grantCount: policy.grants.length,
          groupCount: policy.groups.length,
        };
      });
    const result = this.#queued("narrow", narrow).then(() => {});
    this.#builds = result.catch(() => {});
    return result;
  }

  /**
   * a build queued behind the ones before it, timed by a span its own work
   * does not nest under, so the access poll's phases stay children of its cycle
   */
  #queued<
    T extends {
      timings: BuildTimings;
      grantCount: number;
      groupCount: number;
    },
  >(kind: PolicyBuildKind, run: () => Promise<T>): Promise<T> {
    const queuedAt = performance.now();
    return this.#builds.then(async () => {
      const span = getTracer().startSpan(POLICY_BUILD_SPAN, {
        attributes: {
          "swamp.access.policy.kind": kind,
          "swamp.access.policy.queue_wait_ms": Math.round(
            performance.now() - queuedAt,
          ),
        },
      });
      try {
        const result = await run();
        span.setAttributes(
          buildSpanAttributes(
            result.timings,
            result.grantCount,
            result.groupCount,
          ),
        );
        return result;
      } catch (error) {
        // no status message: a build's error can name the records it read
        span.setAttributes({ "swamp.access.policy.failed": true });
        throw error;
      } finally {
        span.end();
      }
    });
  }

  holdRebuilds(): PolicyRebuildHold {
    this.#rebuildHolds++;
    let held = true;
    const end = (): boolean => {
      if (!held) return false;
      held = false;
      this.#rebuildHolds--;
      if (this.#rebuildHolds > 0 || !this.#rebuildHeld) return false;
      this.#rebuildHeld = false;
      return true;
    };
    return {
      load: async () => {
        const pending = end();
        try {
          return await this.load();
        } catch (error) {
          if (pending && !this.#disposed) this.#scheduleRebuild();
          throw error;
        }
      },
      cancel: () => {
        if (end() && !this.#disposed) this.#scheduleRebuild();
      },
    };
  }

  #offerRelease(): void {
    const listener = this.#onBuilt;
    if (listener === undefined) return;
    try {
      listener(this.release());
    } catch (error) {
      logger.warn`Publishing the policy to followers failed: ${error}`;
    }
  }

  #subscribe(): void {
    const onEvent = (event: { modelType: string }) => {
      if (!this.#isAccessModel(event.modelType)) return;
      if (this.#rebuildHolds > 0) {
        this.#rebuildHeld = true;
        return;
      }
      this.#scheduleRebuild();
    };
    this.#unsubscribers.push(
      this.#eventBus.subscribe<ModelCreated>("ModelCreated", onEvent),
      this.#eventBus.subscribe<ModelUpdated>("ModelUpdated", onEvent),
      this.#eventBus.subscribe<DefinitionCreated>(
        "DefinitionCreated",
        onEvent,
      ),
      this.#eventBus.subscribe<DefinitionUpdated>(
        "DefinitionUpdated",
        onEvent,
      ),
    );
  }

  #unsubscribe(): void {
    for (const unsub of this.#unsubscribers) {
      unsub();
    }
    this.#unsubscribers.length = 0;
  }

  get snapshot(): PolicySnapshot {
    return this.#snapshot;
  }

  /**
   * empty when the snapshot is whole; otherwise a caller that can reload
   * retries until it is
   */
  get unreadable(): readonly UnreadableAccessRecord[] {
    return this.#unreadable;
  }

  get decisionService(): GrantBasedAccessDecisionService {
    if (
      !this.#cachedDecisionService ||
      this.#cachedDecisionService.snapshot !== this.#snapshot
    ) {
      this.#cachedDecisionService = new GrantBasedAccessDecisionService(
        this.#snapshot,
        this.#decisionOptions,
      );
    }
    return this.#cachedDecisionService;
  }

  async load(): Promise<PolicySnapshot> {
    return (await this.#build()).snapshot;
  }

  loadWithCounts(): Promise<{
    snapshot: PolicySnapshot;
    grantCount: number;
    groupCount: number;
  }> {
    return this.#build();
  }

  #build(): Promise<{
    snapshot: PolicySnapshot;
    grantCount: number;
    groupCount: number;
  }> {
    // Exported in the access_poll diagnostic area: the wait behind builds
    // queued earlier, then the build. Elsewhere both are silent.
    const queued = startDiagnosticPhase("snapshot_queue_wait", {
      "swamp.diagnostic.builds_ahead": this.#buildsAhead,
    });
    this.#buildsAhead++;
    const build = async () => {
      queued.end();
      return await observeDiagnosticPhase(
        "snapshot_build",
        {},
        async (phase) => {
          const result = await this.#buildSnapshotWithCounts(phase);
          this.#decisionOptions = this.#ownDecisionOptions;
          this.#appliedRelease = undefined;
          this.#snapshot = result.snapshot;
          this.#cachedDecisionService = null;
          this.#offerRelease();
          return result;
        },
      );
    };
    const result = this.#queued("load", build);
    const settled = () => {
      this.#buildsAhead--;
    };
    this.#builds = result.then(settled, settled);
    return result;
  }

  async dispose(): Promise<void> {
    this.#disposed = true;
    if (this.#rebuildTimer) {
      clearTimeout(this.#rebuildTimer);
      this.#rebuildTimer = null;
    }
    this.#unsubscribe();
    await this.#pendingRebuild;
    await this.#builds;
  }

  #isAccessModel(modelType: string): boolean {
    return modelType === GRANT_MODEL_TYPE_STR ||
      modelType === GROUP_MODEL_TYPE_STR;
  }

  /**
   * an unreadable record never fails the build: an earlier active deny or group
   * members stay in force; the first build has nothing to fall back on and
   * throws; last-known state commits only on success
   */
  async #buildSnapshotWithCounts(phase: DiagnosticPhaseHandle): Promise<{
    snapshot: PolicySnapshot;
    grantCount: number;
    groupCount: number;
    timings: BuildTimings;
  }> {
    const { tally } = phase;
    const readStarted = performance.now();
    const skippedGrants: UnreadableModelRecord[] = [];
    const skippedGroups: UnreadableModelRecord[] = [];
    // One measurement: the two listings run concurrently.
    const [grantDataItems, groupDataItems] = await tally.measure(
      "list",
      () =>
        Promise.all([
          this.#findAllIncludingOrphaned(GRANT_MODEL_TYPE, skippedGrants),
          this.#findAllIncludingOrphaned(GROUP_MODEL_TYPE, skippedGroups),
        ]),
    );
    const failedGrants = failedAccessData(skippedGrants, "grant-main")
      .filter((failed) => !missingAndNeverRead(failed, this.#lastKnownGrants));
    const failedGroups = failedAccessData(skippedGroups, "group-main")
      .filter((failed) => !missingAndNeverRead(failed, this.#lastKnownGroups));
    // Listed records whose listing entry could not be read are listed but
    // never read, so records_listed - records_read counts them.
    tally.add("records_listed", failedGrants.length + failedGroups.length);

    const lastKnownGrants = new Map<string, Grant>();
    const lastKnownGroups = new Map<string, Group>();
    const unreadable: UnreadableAccessRecord[] = [];

    let grants: Grant[] = [];
    for (const { data, modelType, modelId } of grantDataItems) {
      if (data.name !== "grant-main") continue;
      tally.add("records_listed");
      const record = recordKey(modelType, modelId);
      tally.add("records_read");
      const read = await tally.measure("read", () =>
        this.#readRecord(
          modelType,
          modelId,
          data.name,
          this.#lastKnownGrants.has(record),
        ));
      if (!read) continue;
      if ("error" in read) {
        failedGrants.push({ modelType, modelId, ...read });
        continue;
      }
      const parsed = tally.measureSync(
        "parse",
        () => GrantSchema.safeParse(read.attrs),
      );
      if (!parsed.success) {
        failedGrants.push({
          modelType,
          modelId,
          error: parsed.error,
          cause: "unrecognised",
        });
        continue;
      }
      lastKnownGrants.set(record, parsed.data);
      if (parsed.data.state === "active") grants.push(parsed.data);
    }
    for (const failed of failedGrants) {
      const record = recordKey(failed.modelType, failed.modelId);
      const last = this.#lastKnownGrants.get(record);
      if (last) lastKnownGrants.set(record, last);
      const kept = retainedUnreadableGrant(last);
      if (kept) grants.push(kept);
      unreadable.push(
        unreadableRecord(
          "grant",
          failed,
          kept ? "kept-last-known-deny" : "left-out",
        ),
      );
    }

    const groups: Group[] = [];
    const suspendedGroups = new Set<string>();
    for (const { data, modelType, modelId } of groupDataItems) {
      if (data.name !== "group-main") continue;
      tally.add("records_listed");
      const record = recordKey(modelType, modelId);
      tally.add("records_read");
      const read = await tally.measure("read", () =>
        this.#readRecord(
          modelType,
          modelId,
          data.name,
          this.#lastKnownGroups.has(record),
        ));
      if (!read) continue;
      if ("error" in read) {
        failedGroups.push({ modelType, modelId, ...read });
        continue;
      }
      const parsed = tally.measureSync(
        "parse",
        () => GroupSchema.safeParse(read.attrs),
      );
      if (!parsed.success) {
        failedGroups.push({
          modelType,
          modelId,
          error: parsed.error,
          cause: "unrecognised",
        });
        continue;
      }
      lastKnownGroups.set(record, parsed.data);
      groups.push(parsed.data);
    }
    for (const failed of failedGroups) {
      const record = recordKey(failed.modelType, failed.modelId);
      const last = this.#lastKnownGroups.get(record);
      if (last) {
        lastKnownGroups.set(record, last);
        groups.push(last);
        suspendedGroups.add(last.name);
      }
      unreadable.push(
        unreadableRecord(
          "group",
          failed,
          last ? "kept-last-known-members" : "left-out",
        ),
      );
    }
    const readMs = performance.now() - readStarted;
    const compileStarted = performance.now();
    grants = withoutAllowsToGroups(grants, suspendedGroups);
    tally.add("unreadable", unreadable.length);
    if (!this.#built && unreadable.length > 0) {
      throw new UnreadableAccessRecordsError(unreadable);
    }

    // a build finding the same unreadable records as the last is a retry,
    // logged at debug, but only if it loads the same grants and groups: a
    // peer's change in the same cycle is logged and warned as usual
    const loaded = snapshotSignature(grants, groups);
    tally.add("grants_active", grants.length);
    tally.add("groups", groups.length);
    phase.attributes({
      "swamp.diagnostic.snapshot_unchanged": loaded === this.#loadedSignature,
    });
    const retry = unreadable.length > 0 &&
      loaded === this.#loadedSignature &&
      unreadable.length === this.#reportedUnreadable.size &&
      unreadable.every((u) =>
        this.#reportedUnreadable.get(u.record) === reportedAs(u)
      );
    if (retry) {
      logger
        .debug`Loaded policy snapshot: ${grants.length} active grant(s), ${groups.length} group(s)`;
    } else {
      logger
        .info`Loaded policy snapshot: ${grants.length} active grant(s), ${groups.length} group(s)`;
    }
    for (const grant of retry ? [] : grantsReferencingUnsupplied(grants)) {
      logger
        .warn`Grant ${grant.id} has a condition on collective or owner, which serve does not supply yet: as a deny it refuses every ${grant.resource.kind} request of its subject, and as an allow it never matches (${grant.condition})`;
    }
    for (const grant of retry ? [] : grantsNamingUnavailableFields(grants)) {
      logger
        .warn`Grant ${grant.id} has a condition naming a field its actions cannot supply: as a deny it refuses, and as an allow it never matches (${grant.condition})`;
    }
    this.#reportSpellings(grants);
    const snapshot = new PolicySnapshot(
      grants,
      groups,
      this.#conditionEvaluator,
    );
    this.#reportUnreadable(unreadable, lastKnownGrants, lastKnownGroups);
    this.#lastKnownGrants = lastKnownGrants;
    this.#lastKnownGroups = lastKnownGroups;
    this.#enforcedGrants = grants;
    this.#enforcedGroups = groups;
    this.#unreadable = unreadable;
    this.#loadedSignature = loaded;
    this.#built = true;
    return {
      snapshot,
      grantCount: grants.length,
      groupCount: groups.length,
      timings: { readMs, compileMs: performance.now() - compileStarted },
    };
  }

  /**
   * logs an unreadable record at error the first time it is found with a given
   * error and outcome, debug while it stays that way, info once it is readable
   */
  #reportUnreadable(
    unreadable: readonly UnreadableAccessRecord[],
    lastKnownGrants: ReadonlyMap<string, Grant>,
    lastKnownGroups: ReadonlyMap<string, Group>,
  ): void {
    const reported = new Map<string, string>();
    for (const entry of unreadable) {
      const { record, error, outcome } = entry;
      reported.set(record, reportedAs(entry));
      if (this.#reportedUnreadable.get(record) === reported.get(record)) {
        logger
          .debug`Access record ${record} still cannot be read (${error}): ${outcome}`;
        continue;
      }
      if (entry.kind === "grant") {
        const last = lastKnownGrants.get(record);
        if (outcome === "kept-last-known-deny") {
          logger
            .error`Grant record ${record} cannot be read (${error}): its last-known deny ${last?.id} stays in force until it can be read again`;
        } else if (last) {
          logger
            .error`Grant record ${record} cannot be read (${error}): its ${last.effect} grant ${last.id} (${last.state}) is left out until it can be read again`;
        } else {
          logger
            .error`Grant record ${record} cannot be read (${error}) and was never read by this process: it is not enforced, so if it is a deny, what it denies is allowed until it can be read`;
        }
      } else {
        const last = lastKnownGroups.get(record);
        if (last) {
          logger
            .error`Group record ${record} cannot be read (${error}): group ${last.name} keeps its last-known members for deny grants, and allow grants to the group are suspended, until it can be read again. Allow conditions that test membership of the group still see those members`;
        } else {
          logger
            .error`Group record ${record} cannot be read (${error}) and was never read by this process: deny grants on its group do not apply until it can be read`;
        }
      }
      if (entry.cause !== "unreadable") {
        logger
          .error`Access record ${record} ${
          problemOf(entry)
        } and will not load again by itself: ${remedyFor(entry)}`;
      }
    }
    for (const record of this.#reportedUnreadable.keys()) {
      if (!reported.has(record)) {
        logger.info`Access record ${record} is no longer unreadable`;
      }
    }
    this.#reportedUnreadable = reported;
  }

  /**
   * the grant keeps working as it did: a deny matches its type in any spelling,
   * an allow or a condition literal only as written; reported once per grant
   * and spelling
   */
  #reportSpellings(grants: readonly Grant[]): void {
    // Forget grants no longer active, so the map stays bounded by the
    // policy, and a grant that comes back is reported again.
    const active = new Set(grants.map((grant) => grant.id));
    for (const id of this.#checkedSpellings.keys()) {
      if (!active.has(id)) this.#checkedSpellings.delete(id);
    }
    for (const grant of grants) {
      const checkedAs = JSON.stringify([
        grant.effect,
        grant.resource,
        grant.condition ?? null,
        grant.methods ?? null,
      ]);
      if (this.#checkedSpellings.get(grant.id) === checkedAs) continue;
      this.#checkedSpellings.set(grant.id, checkedAs);
      for (
        const finding of [
          ...findGrantSpellingIssues(grant, this.#readTypeLiterals),
          ...findGrantMethodIssues(grant),
        ]
      ) {
        logger
          .warn`Grant ${grant.id} (${grant.effect}, source ${grant.source}): ${finding.message}`;
      }
      for (const message of this.#conditionMessages(grant)) {
        if (grant.source.startsWith("file:")) {
          logger
            .warn`Grant ${grant.id} (${grant.effect}, source ${grant.source}): ${message}. Fix it in its grant file`;
        } else {
          logger
            .warn`Grant ${grant.id} (${grant.effect}, source ${grant.source}): ${message}. Revoke it and write it again`;
        }
      }
    }
  }

  #conditionMessages(grant: Grant): string[] {
    if (!grant.condition || !this.#readConditionFindings) return [];
    const { typeIssue, unguardedTags } = this.#readConditionFindings(
      grant.condition,
      grant.resource.kind,
    );
    return [
      ...(typeIssue ? [typeIssue] : []),
      ...(grant.effect === "deny" && unguardedTags.length > 0
        ? [unguardedTagMessage(unguardedTags)]
        : []),
    ];
  }

  /**
   * a failed read is unreadable whatever its error class, since a remote read
   * can fail any way and a retry may succeed; missing content on a known record
   * is a failed read so it cannot drop a deny it carried
   */
  async #readRecord(
    modelType: ModelType,
    modelId: string,
    dataName: string,
    known: boolean,
  ): Promise<RecordRead> {
    let content: Uint8Array | null;
    try {
      content = await this.#dataRepo.getContent(modelType, modelId, dataName);
    } catch (error) {
      return { error, cause: "unreadable" };
    }
    if (!content) {
      return known
        ? {
          error: new Deno.errors.NotFound("its content is missing"),
          cause: "unreadable",
        }
        : null;
    }
    try {
      const text = new TextDecoder().decode(content);
      return { attrs: JSON.parse(text) as Record<string, unknown> };
    } catch (error) {
      return { error, cause: "corrupt" };
    }
  }

  async #findAllIncludingOrphaned(
    type: ModelType,
    unreadable: UnreadableModelRecord[],
  ): Promise<Array<{ data: Data; modelType: ModelType; modelId: string }>> {
    const canonical = await this.#dataRepo.findAllForType(type, {
      unreadable,
    });
    const orphanedType = ModelType.create(`@${type.normalized}`);
    let orphaned: Array<{ data: Data; modelType: ModelType; modelId: string }>;
    try {
      orphaned = await this.#dataRepo.findAllForType(orphanedType, {
        unreadable,
      });
    } catch (error) {
      // As for the canonical type, a type directory that cannot be listed
      // fails the build, keeping the previous snapshot and its denies.
      if (!(error instanceof Deno.errors.NotFound)) throw error;
      orphaned = [];
    }
    return [...canonical, ...orphaned];
  }

  #scheduleRebuild(): void {
    if (this.#rebuildTimer) clearTimeout(this.#rebuildTimer);
    // An event-driven rebuild is never part of the work that published the
    // event, so it carries no diagnostic area.
    this.#rebuildTimer = outsideDiagnosticArea(() =>
      setTimeout(() => {
        this.#rebuildTimer = null;
        this.#pendingRebuild = this.#pendingRebuild.then(() => this.#rebuild());
      }, 500)
    );
  }

  async #rebuild(): Promise<void> {
    try {
      await this.#build();
    } catch (error) {
      logger.error`Failed to rebuild policy snapshot: ${error}`;
    }
  }
}
