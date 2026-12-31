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

import { UserError } from "../errors.ts";
import type { CallerAccess } from "../vaults/run_scope_ports.ts";
import type { MethodContext } from "./model.ts";

type Treatment = "kept" | "filtered" | "withheld" | "removed";

/** covers every field, so a new one can't reach a confined method unclassified */
const TREATMENTS: Readonly<Record<keyof MethodContext, Treatment>> = {
  signal: "kept",
  repoDir: "kept",
  modelType: "kept",
  modelId: "kept",
  globalArgs: "kept",
  definition: "kept",
  methodName: "kept",
  lifecycle: "kept",
  serve: "kept",
  calledBy: "kept",
  // a withheld field is a function, which would read as checked
  initiatorChecked: "removed",
  initiatorLinked: "removed",
  traceHeaders: "kept",
  cloudControlClientFactory: "kept",
  dataRepository: "filtered",
  definitionRepository: "withheld",
  outputRepository: "withheld",
  vaultService: "withheld",
  logger: "kept",
  writeResource: "kept",
  // its own records, which its run is granted for
  readResource: "kept",
  readResourcePaths: "kept",
  iterateResource: "kept",
  deleteResource: "kept",
  readModelData: "filtered",
  queryData: "filtered",
  findResource: "withheld",
  createFileWriter: "kept",
  redactor: "kept",
  dataQueryService: "withheld",
  placement: "kept",
  clearedPlacement: "kept",
  declaredWrites: "kept",
  inFlightDataWrites: "kept",
  onEvent: "kept",
  initiatedBy: "kept",
  tagOverrides: "kept",
  runtimeTags: "kept",
  wokenChain: "kept",
  dataOutputOverrides: "kept",
  skipCheckNames: "kept",
  skipCheckLabels: "kept",
  skipAllChecks: "kept",
  skipReportNames: "kept",
  skipReportLabels: "kept",
  skipAllReports: "kept",
  reportNames: "kept",
  reportLabels: "kept",
  // its own secrets, already in its settings; the executor fills them in
  vaultSecrets: "kept",
  unresolvedMethodArgs: "kept",
  extensionFile: "kept",
  createCelEnvironment: "kept",
  // the scope and confinement of this run hold for the runs it starts
  runModel: "kept",
  asCaller: "withheld",
  approveWorkflowGate: "withheld",
  rejectWorkflowGate: "withheld",
  _invocationTracking: "kept",
  _onVaultValueStored: "kept",
  _currentOutputId: "kept",
  _registerNestedRun: "kept",
  _invocationProvenance: "kept",
};

export class NotAllowedAsCallerError extends UserError {
  constructor(what: string) {
    super(
      `${what} is not allowed here: this method runs with the rights of whoever asked`,
      "not_allowed_as_caller",
    );
    this.name = "NotAllowedAsCallerError";
  }
}

/** present, so a method finds out why rather than reading undefined */
function withheld(name: string, kept: Record<string, unknown> = {}): unknown {
  return new Proxy(() => {}, {
    get(_target, key) {
      if (typeof key === "symbol") return undefined;
      if (Object.hasOwn(kept, key)) return kept[key];
      throw new NotAllowedAsCallerError(`context.${name}.${key}`);
    },
    apply() {
      throw new NotAllowedAsCallerError(`context.${name}`);
    },
  });
}

export function confineContext(
  context: MethodContext,
  access: CallerAccess,
): MethodContext {
  const { readModelData } = context;
  const refused = Object.fromEntries(
    (Object.keys(TREATMENTS) as (keyof MethodContext)[])
      .filter((name) =>
        TREATMENTS[name] === "withheld" && context[name] !== undefined
      )
      .map((name) => [name, withheld(name)]),
  );
  const filtered: Pick<MethodContext, "queryData" | "readModelData"> = {
    queryData: access.query,
    ...(readModelData === undefined ? {} : {
      readModelData: async (modelName, specName) => {
        const found = await readModelData(modelName, specName);
        const allowed = await Promise.all(
          found.map((record) => access.mayRead(record)),
        );
        // the behavior is named, so a refusal tells nothing a query would hide
        if (found.length > 0 && !allowed.includes(true)) {
          throw new NotAllowedAsCallerError(`Reading the data of ${modelName}`);
        }
        return found.filter((_, index) => allowed[index]);
      },
    }),
  };
  const confined = Object.assign({ ...context }, refused, filtered, {
    dataRepository: withheld("dataRepository", {
      namespace: context.dataRepository.namespace,
    }) as MethodContext["dataRepository"],
  });
  for (const [name, treatment] of Object.entries(TREATMENTS)) {
    if (treatment === "removed") Reflect.deleteProperty(confined, name);
  }
  return confined;
}
