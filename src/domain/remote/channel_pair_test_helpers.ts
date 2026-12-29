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

import { RpcChannel, type RpcChannelOptions } from "./rpc_channel.ts";

/** two channels joined in memory, as a control socket joins serve and a worker */
export function channelPair(options: RpcChannelOptions = {}): {
  serve: RpcChannel;
  worker: RpcChannel;
} {
  const serve: RpcChannel = new RpcChannel({
    send: (data) => queueMicrotask(() => worker.handleRaw(data)),
  }, options);
  const worker: RpcChannel = new RpcChannel({
    send: (data) => queueMicrotask(() => serve.handleRaw(data)),
  }, options);
  return { serve, worker };
}
