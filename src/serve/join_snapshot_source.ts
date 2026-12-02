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

import type { TranscriptAnswerer } from "../domain/datastore_v3/access_transcript.ts";
import type { JoinSnapshotPart } from "../infrastructure/datastore_v3/join_snapshot.ts";
import type { JoinArtifactManifest } from "../infrastructure/datastore_v3/join_template_build.ts";
import type { HttpCaller } from "./http_caller_auth.ts";

export interface JoinSnapshotRequest {
  /** who asks, so a miss can build a template as them */
  readonly caller: HttpCaller;
  /** answers the read filter's questions as it would for this caller now */
  readonly answerer: TranscriptAnswerer;
  readonly features: readonly string[];
  readonly compactionPoint: number;
  /** the caller's read-access fingerprint; changes whenever its grants do */
  readonly accessKey?: string;
}

/** the templates serve keeps; only an artifact built for answers the caller gives */
export interface JoinSnapshotSource {
  /** the newest such artifact; a miss asks for a build and answers undefined */
  manifestFor(
    request: JoinSnapshotRequest,
  ): Promise<JoinArtifactManifest | undefined>;
  /**
   * a part of exactly the named artifact, kept until released; undefined when
   * it is gone or the caller no longer answers as it was built
   */
  holdPart(
    request: JoinSnapshotRequest,
    artifact: string,
    part: JoinSnapshotPart,
  ): Promise<HeldJoinPart | undefined>;
}

export interface HeldJoinPart {
  readonly path: string;
  /** once the part is sent or abandoned; its files may go after */
  readonly release: () => void;
}
