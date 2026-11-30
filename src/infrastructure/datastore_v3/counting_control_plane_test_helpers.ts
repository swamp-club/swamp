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

import type {
  ControlPlaneReadOptions,
  WritableDatastoreControlPlaneStore,
} from "../../domain/datastore/control_plane_store.ts";

export type ControlPlaneOp = "get" | "put" | "putIfAbsent" | "delete" | "list";

export interface ControlPlaneRequest {
  readonly op: ControlPlaneOp;
  readonly key: string;
}

export interface CountingControlPlane {
  readonly store: WritableDatastoreControlPlaneStore;
  readonly requests: ControlPlaneRequest[];
  /** the most requests that were ever in flight at once */
  readonly maxInFlight: () => number;
  /** requests since `from`, as "op key" lines */
  since(from: number): string[];
}

/**
 * records every request a store answers, in the order they were made, into
 * `requests` when given, so several stores can share one log
 */
export function countingControlPlane(
  inner: WritableDatastoreControlPlaneStore,
  requests: ControlPlaneRequest[] = [],
): CountingControlPlane {
  let inFlight = 0;
  let most = 0;
  const track = async <T>(
    op: ControlPlaneOp,
    key: string,
    work: () => Promise<T>,
  ): Promise<T> => {
    requests.push({ op, key });
    inFlight++;
    most = Math.max(most, inFlight);
    try {
      return await work();
    } finally {
      inFlight--;
    }
  };
  const store: WritableDatastoreControlPlaneStore = {
    get: (key: string, options?: ControlPlaneReadOptions) =>
      track("get", key, () => inner.get(key, options)),
    put: (key, data) => track("put", key, () => inner.put(key, data)),
    putIfAbsent: (key, data) =>
      track("putIfAbsent", key, () => inner.putIfAbsent(key, data)),
    delete: (key) => track("delete", key, () => inner.delete(key)),
    list: (prefix) => track("list", prefix, () => inner.list(prefix)),
  };
  return {
    store,
    requests,
    maxInFlight: () => most,
    since: (from) =>
      requests.slice(from).map((request) => `${request.op} ${request.key}`),
  };
}
