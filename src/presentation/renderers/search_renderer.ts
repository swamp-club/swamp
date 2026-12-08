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

import type { StreamEvent } from "../../libswamp/stream.ts";
import type { Renderer } from "../renderer.ts";

export interface SearchRenderer<E extends StreamEvent, T> extends Renderer<E> {
  selectedItem(): T | undefined;
}

export interface SearchRendererOptions {
  /**
   * false prints a plain list: remote (`--server`) searches never start the
   * picker, nor does a search whose stdout is not a terminal
   */
  interactive?: boolean;
  /** the reply came over `--server`, so warnings never advise a local-only flag */
  remote?: boolean;
}
