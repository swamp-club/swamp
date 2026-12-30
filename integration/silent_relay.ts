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

interface Relayed {
  readonly near: Deno.Conn;
  readonly far: Deno.Conn;
  silent: boolean;
}

export interface SilentRelay extends AsyncDisposable {
  readonly port: number;
  readonly accepted: () => number;
  /** every connection open now stays open and carries nothing more */
  goSilent(): void;
}

/** a path between a client and serve that can die without closing a socket */
export function startSilentRelay(targetPort: number): SilentRelay {
  const listener = Deno.listen({ hostname: "127.0.0.1", port: 0 });
  const open: Relayed[] = [];
  const work: Promise<void>[] = [];
  let accepted = 0;

  const shut = ({ near, far }: Relayed) => {
    for (const conn of [near, far]) {
      try {
        conn.close();
      } catch {
        // already closed by its peer
      }
    }
  };
  const pump = async (relayed: Relayed, from: Deno.Conn, to: Deno.Conn) => {
    const chunk = new Uint8Array(64 * 1024);
    try {
      for (;;) {
        const read = await from.read(chunk);
        if (read === null) break;
        if (relayed.silent) continue;
        for (let sent = 0; sent < read;) {
          sent += await to.write(chunk.subarray(sent, read));
        }
      }
    } catch {
      // a reset or closed connection ends the pump
    }
    if (!relayed.silent) shut(relayed);
  };
  const accept = async () => {
    for await (const near of listener) {
      const far = await Deno.connect({
        hostname: "127.0.0.1",
        port: targetPort,
      });
      const relayed = { near, far, silent: false };
      accepted++;
      open.push(relayed);
      work.push(pump(relayed, near, far), pump(relayed, far, near));
    }
  };
  const accepting = accept();

  return {
    port: listener.addr.port,
    accepted: () => accepted,
    goSilent() {
      for (const relayed of open) relayed.silent = true;
    },
    async [Symbol.asyncDispose]() {
      listener.close();
      await accepting;
      for (const relayed of open) shut(relayed);
      await Promise.all(work);
    },
  };
}
