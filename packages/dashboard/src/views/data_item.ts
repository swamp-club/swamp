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

// Kept free of DOM imports so tests outside the dashboard can type-check it.

/** A data artifact reference as recorded on a workflow run. */
export interface ArtifactRef {
  dataId: string;
  name: string;
  version: number;
  tags?: Record<string, string>;
}

/** The parts of a `data.get` result this page reads. */
export interface DataItem {
  id: string;
  name: string;
  modelName: string;
  modelType: string;
  version: number;
  contentType: string;
  lifetime?: string;
  garbageCollection?: number | string;
  tags: Record<string, string>;
  createdAt: string;
  size?: number;
  checksum?: string;
  content?: string;
  contentEncoding?: "utf-8" | "base64";
}

export interface VersionInfo {
  version: number;
  createdAt: string;
  isLatest: boolean;
}
