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

/**
 * Runs independent reads at once. The first to fail aborts the others through
 * the signal each is given; every read has settled before that failure is
 * rethrown, so none outlives the call.
 */
export async function settleConcurrently<T>(
  reads: readonly ((signal: AbortSignal) => Promise<T>)[],
  outer?: AbortSignal,
): Promise<T[]> {
  const group = new AbortController();
  const signal = outer === undefined
    ? group.signal
    : AbortSignal.any([outer, group.signal]);
  const first: { failure?: { readonly error: unknown } } = {};
  const settled = await Promise.allSettled(reads.map(async (read) => {
    try {
      return await read(signal);
    } catch (error) {
      if (first.failure === undefined) {
        first.failure = { error };
        group.abort(error);
      }
      throw error;
    }
  }));
  if (first.failure !== undefined) throw first.failure.error;
  return settled.map((result) => (result as PromiseFulfilledResult<T>).value);
}
