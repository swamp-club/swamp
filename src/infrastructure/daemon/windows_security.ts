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

import { markErrorPaths } from "../../domain/errors.ts";
import { toWide } from "./windows_scm_structs.ts";

const ADVAPI32_SECURITY_SYMBOLS = {
  GetNamedSecurityInfoW: {
    parameters: [
      "buffer",
      "u32",
      "u32",
      "pointer",
      "pointer",
      "pointer",
      "pointer",
      "buffer",
    ],
    result: "u32",
  },
  GetSecurityInfo: {
    parameters: [
      "pointer",
      "u32",
      "u32",
      "pointer",
      "pointer",
      "pointer",
      "pointer",
      "buffer",
    ],
    result: "u32",
  },
  ConvertStringSecurityDescriptorToSecurityDescriptorW: {
    parameters: ["buffer", "u32", "buffer", "pointer"],
    result: "i32",
  },
  ConvertSecurityDescriptorToStringSecurityDescriptorW: {
    parameters: ["pointer", "u32", "u32", "buffer", "pointer"],
    result: "i32",
  },
  OpenProcessToken: {
    parameters: ["pointer", "u32", "buffer"],
    result: "i32",
  },
  GetTokenInformation: {
    parameters: ["pointer", "u32", "buffer", "u32", "buffer"],
    result: "i32",
  },
} as const;

const KERNEL32_SECURITY_SYMBOLS = {
  GetFileAttributesW: { parameters: ["buffer"], result: "u32" },
  CreateFileW: {
    parameters: ["buffer", "u32", "u32", "pointer", "u32", "u32", "pointer"],
    result: "pointer",
  },
  CreateDirectoryW: { parameters: ["buffer", "buffer"], result: "i32" },
  GetCurrentProcess: { parameters: [], result: "pointer" },
  CloseHandle: { parameters: ["pointer"], result: "i32" },
  LocalFree: { parameters: ["pointer"], result: "pointer" },
  GetLastError: { parameters: [], result: "u32" },
} as const;

const SE_FILE_OBJECT = 1;
const OWNER_SECURITY_INFORMATION = 0x1;
const DACL_SECURITY_INFORMATION = 0x4;
const SDDL_REVISION_1 = 1;
const TOKEN_QUERY = 0x8;
const TOKEN_ELEVATION = 20;
const INVALID_FILE_ATTRIBUTES = 0xffffffff;
const FILE_ATTRIBUTE_REPARSE_POINT = 0x400;
const READ_CONTROL = 0x20000;
const FILE_SHARE_ALL = 0x7;
const OPEN_EXISTING = 3;
const FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000;
const FILE_FLAG_BACKUP_SEMANTICS = 0x02000000;
const INVALID_HANDLE_VALUE = 0xffffffffffffffffn;
const SECURITY_ATTRIBUTES_SIZE = 24;

type Advapi32Security = Deno.DynamicLibrary<typeof ADVAPI32_SECURITY_SYMBOLS>[
  "symbols"
];
type Kernel32Security = Deno.DynamicLibrary<typeof KERNEL32_SECURITY_SYMBOLS>[
  "symbols"
];

let libraries:
  | { advapi32: Advapi32Security; kernel32: Kernel32Security }
  | undefined;

function load(): { advapi32: Advapi32Security; kernel32: Kernel32Security } {
  libraries ??= {
    advapi32: Deno.dlopen("advapi32.dll", ADVAPI32_SECURITY_SYMBOLS).symbols,
    kernel32: Deno.dlopen("kernel32.dll", KERNEL32_SECURITY_SYMBOLS).symbols,
  };
  return libraries;
}

/** reads a NUL-terminated UTF-16 string Windows allocated */
export function readWide(pointer: Deno.PointerObject): string {
  const view = new Deno.UnsafePointerView(pointer);
  let text = "";
  for (let offset = 0;; offset += 2) {
    const unit = view.getUint16(offset);
    if (unit === 0) return text;
    text += String.fromCharCode(unit);
  }
}

/** the owner and DACL of a file or folder as SDDL, in SIDs rather than localized names; a link is read through to its target */
export function readOwnerAndDaclSddl(path: string): string {
  const { advapi32 } = load();
  const descriptor = new BigUint64Array(1);
  const status = advapi32.GetNamedSecurityInfoW(
    toWide(path),
    SE_FILE_OBJECT,
    OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
    null,
    null,
    null,
    null,
    descriptor,
  );
  return descriptorToSddl(path, status, descriptor);
}

/** the owner and DACL of a junction or symlink itself, which decide who can retarget it */
export function readLinkOwnerAndDaclSddl(path: string): string {
  const { advapi32, kernel32 } = load();
  const handle = kernel32.CreateFileW(
    toWide(path),
    READ_CONTROL,
    FILE_SHARE_ALL,
    null,
    OPEN_EXISTING,
    FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS,
    null,
  );
  if (
    handle === null ||
    BigInt(Deno.UnsafePointer.value(handle)) === INVALID_HANDLE_VALUE
  ) {
    throw markErrorPaths(
      new Error(
        `Opening the link ${path} failed with Windows error ${kernel32.GetLastError()}`,
      ),
      [path],
    );
  }
  try {
    const descriptor = new BigUint64Array(1);
    const status = advapi32.GetSecurityInfo(
      handle,
      SE_FILE_OBJECT,
      OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
      null,
      null,
      null,
      null,
      descriptor,
    );
    return descriptorToSddl(path, status, descriptor);
  } finally {
    kernel32.CloseHandle(handle);
  }
}

function descriptorToSddl(
  path: string,
  status: number,
  descriptor: BigUint64Array,
): string {
  const { advapi32, kernel32 } = load();
  if (status !== 0) {
    throw markErrorPaths(
      new Error(
        `Reading the permissions of ${path} failed with Windows error ${status}`,
      ),
      [path],
    );
  }
  const descriptorPointer = Deno.UnsafePointer.create(descriptor[0]);
  try {
    const text = new BigUint64Array(1);
    if (
      advapi32.ConvertSecurityDescriptorToStringSecurityDescriptorW(
        descriptorPointer,
        SDDL_REVISION_1,
        OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
        text,
        null,
      ) === 0
    ) {
      throw markErrorPaths(
        new Error(
          `Converting the permissions of ${path} failed with Windows error ${kernel32.GetLastError()}`,
        ),
        [path],
      );
    }
    const textPointer = Deno.UnsafePointer.create(text[0]);
    if (textPointer === null) {
      throw markErrorPaths(new Error(`No permissions for ${path}`), [path]);
    }
    try {
      return readWide(textPointer);
    } finally {
      kernel32.LocalFree(textPointer);
    }
  } finally {
    kernel32.LocalFree(descriptorPointer);
  }
}

/** creates a folder that has the given DACL from the start, so no one can add to it before it is locked */
export function createDirectoryWithSddl(path: string, sddl: string): void {
  const { advapi32, kernel32 } = load();
  const descriptor = new BigUint64Array(1);
  if (
    advapi32.ConvertStringSecurityDescriptorToSecurityDescriptorW(
      toWide(sddl),
      SDDL_REVISION_1,
      descriptor,
      null,
    ) === 0
  ) {
    throw new Error(
      `Building the security descriptor ${sddl} failed with Windows error ${kernel32.GetLastError()}`,
    );
  }
  const descriptorPointer = Deno.UnsafePointer.create(descriptor[0]);
  try {
    const attributes = new DataView(new ArrayBuffer(SECURITY_ATTRIBUTES_SIZE));
    attributes.setUint32(0, SECURITY_ATTRIBUTES_SIZE, true);
    attributes.setBigUint64(8, descriptor[0], true);
    attributes.setInt32(16, 0, true);
    if (
      kernel32.CreateDirectoryW(
        toWide(path),
        new Uint8Array(attributes.buffer),
      ) === 0
    ) {
      throw markErrorPaths(
        new Error(
          `Creating ${path} failed with Windows error ${kernel32.GetLastError()}`,
        ),
        [path],
      );
    }
  } finally {
    kernel32.LocalFree(descriptorPointer);
  }
}

/** a junction, symlink or other reparse point, which an elevated write or delete must not pass through */
export function isReparsePoint(path: string): boolean {
  const attributes = load().kernel32.GetFileAttributesW(toWide(path));
  if (attributes === INVALID_FILE_ATTRIBUTES) {
    throw markErrorPaths(
      new Error(`Reading the attributes of ${path} failed`),
      [path],
    );
  }
  return (attributes & FILE_ATTRIBUTE_REPARSE_POINT) !== 0;
}

/** an elevated token, not merely an account in Administrators: UAC filters that one */
export function isElevated(): boolean {
  const { advapi32, kernel32 } = load();
  const token = new BigUint64Array(1);
  if (
    advapi32.OpenProcessToken(
      kernel32.GetCurrentProcess(),
      TOKEN_QUERY,
      token,
    ) ===
      0
  ) {
    return false;
  }
  const tokenPointer = Deno.UnsafePointer.create(token[0]);
  try {
    const elevation = new Uint32Array(1);
    const returned = new Uint32Array(1);
    if (
      advapi32.GetTokenInformation(
        tokenPointer,
        TOKEN_ELEVATION,
        elevation,
        4,
        returned,
      ) === 0
    ) {
      return false;
    }
    return elevation[0] !== 0;
  } finally {
    kernel32.CloseHandle(tokenPointer);
  }
}
