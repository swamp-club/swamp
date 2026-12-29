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

import { assertEquals } from "@std/assert";
import { modelRegistry } from "../src/domain/models/model.ts";
import { ModelType } from "../src/domain/models/model_type.ts";
import { extensionMemberDoctorDeps } from "../src/libswamp/extensions/doctor.ts";

Deno.test("doctor extensions: the CLI's member deps report an attached lifecycle the registry refused", () => {
  const type = ModelType.create(
    `@test/doctor-refusal-${crypto.randomUUID().slice(0, 8)}`,
  );
  modelRegistry.recordLifecycleAttachment(type, {
    sourcePath: "/repo/extensions/models/attach.ts",
    owner: "@test/attach",
    refusal: 'Extension "@test/attach" attaches an invalid lifecycle',
  });
  try {
    const deps = extensionMemberDoctorDeps({ findByKind: () => [] });
    const refusals = deps.getLifecycleRefusals!().filter((r) =>
      r.type === type.normalized
    );
    assertEquals(refusals, [{
      type: type.normalized,
      reason: 'Extension "@test/attach" attaches an invalid lifecycle',
      attachers: ["/repo/extensions/models/attach.ts"],
    }]);
  } finally {
    modelRegistry.removeLifecycleAttachments(type);
  }
});
