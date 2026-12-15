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

import {
  DACL_SECURITY_INFORMATION,
  decodeServiceStatusProcess,
  DELETE,
  encodeDword,
  encodeFailureActions,
  encodePointer,
  encodeScActions,
  encodeServiceStatus,
  encodeServiceTable,
  READ_CONTROL,
  SC_ACTION_RESTART,
  SC_MANAGER_CONNECT,
  SC_MANAGER_CREATE_SERVICE,
  SC_STATUS_PROCESS_INFO,
  ScmError,
  SDDL_REVISION_1,
  SERVICE_AUTO_START,
  SERVICE_CHANGE_CONFIG,
  SERVICE_ERROR_NORMAL,
  SERVICE_QUERY_STATUS,
  SERVICE_SECURITY_SDDL,
  SERVICE_START,
  SERVICE_STATUS_PROCESS_BYTES,
  SERVICE_STOP,
  SERVICE_USER_DEFINED_CONTROL,
  SERVICE_WIN32_OWN_PROCESS,
  ServiceConfigInfo,
  type ServiceProcessStatus,
  type ServiceStatusRecord,
  toWide,
  WRITE_DAC,
} from "./windows_scm_structs.ts";

const ADVAPI32_SCM_SYMBOLS = {
  OpenSCManagerW: {
    parameters: ["pointer", "pointer", "u32"],
    result: "pointer",
  },
  CreateServiceW: {
    parameters: [
      "pointer",
      "buffer",
      "buffer",
      "u32",
      "u32",
      "u32",
      "u32",
      "buffer",
      "pointer",
      "pointer",
      "pointer",
      "pointer",
      "pointer",
    ],
    result: "pointer",
  },
  OpenServiceW: { parameters: ["pointer", "buffer", "u32"], result: "pointer" },
  DeleteService: { parameters: ["pointer"], result: "i32" },
  StartServiceW: { parameters: ["pointer", "u32", "pointer"], result: "i32" },
  ControlService: { parameters: ["pointer", "u32", "buffer"], result: "i32" },
  QueryServiceStatusEx: {
    parameters: ["pointer", "u32", "buffer", "u32", "buffer"],
    result: "i32",
  },
  ChangeServiceConfig2W: {
    parameters: ["pointer", "u32", "buffer"],
    result: "i32",
  },
  CloseServiceHandle: { parameters: ["pointer"], result: "i32" },
  ConvertStringSecurityDescriptorToSecurityDescriptorW: {
    parameters: ["buffer", "u32", "buffer", "pointer"],
    result: "i32",
  },
  SetServiceObjectSecurity: {
    parameters: ["pointer", "u32", "pointer"],
    result: "i32",
  },
  StartServiceCtrlDispatcherW: {
    parameters: ["buffer"],
    result: "i32",
    // blocks until the service stops, so it runs on a pool thread, not the isolate's
    nonblocking: true,
  },
  RegisterServiceCtrlHandlerExW: {
    parameters: ["buffer", "function", "pointer"],
    result: "pointer",
  },
  SetServiceStatus: { parameters: ["pointer", "buffer"], result: "i32" },
} as const;

const KERNEL32_SCM_SYMBOLS = {
  GetLastError: { parameters: [], result: "u32" },
  LocalFree: { parameters: ["pointer"], result: "pointer" },
} as const;

type Advapi32Scm = Deno.DynamicLibrary<typeof ADVAPI32_SCM_SYMBOLS>["symbols"];
type Kernel32Scm = Deno.DynamicLibrary<typeof KERNEL32_SCM_SYMBOLS>["symbols"];

let libraries: { advapi32: Advapi32Scm; kernel32: Kernel32Scm } | undefined;

function load(): { advapi32: Advapi32Scm; kernel32: Kernel32Scm } {
  libraries ??= {
    advapi32: Deno.dlopen("advapi32.dll", ADVAPI32_SCM_SYMBOLS).symbols,
    kernel32: Deno.dlopen("kernel32.dll", KERNEL32_SCM_SYMBOLS).symbols,
  };
  return libraries;
}

function pointerValue(pointer: Deno.PointerValue): bigint {
  return BigInt(Deno.UnsafePointer.value(pointer));
}

export interface ServiceDefinition {
  readonly name: string;
  readonly displayName: string;
  readonly description: string;
  readonly imagePath: string;
  readonly restartDelayMs: number;
  readonly restartAttempts: number;
  readonly failureResetSeconds: number;
  readonly preshutdownTimeoutMs: number;
}

/** the Service Control Manager calls the service daemon makes; faked in tests */
export interface ServiceControlManager {
  /** undefined when no such service is registered */
  query(name: string): ServiceProcessStatus | undefined;
  /** registers, configures and secures the service, without starting it */
  create(definition: ServiceDefinition): void;
  start(name: string): void;
  control(name: string, control: number): void;
  remove(name: string): void;
}

export class Win32ServiceControlManager implements ServiceControlManager {
  private withManager<T>(
    access: number,
    use: (manager: Deno.PointerObject) => T,
  ): T {
    const { advapi32 } = load();
    const manager = advapi32.OpenSCManagerW(null, null, access);
    if (manager === null) throw this.error("OpenSCManagerW");
    try {
      return use(manager);
    } finally {
      advapi32.CloseServiceHandle(manager);
    }
  }

  private withService<T>(
    name: string,
    access: number,
    use: (service: Deno.PointerObject) => T,
  ): T {
    return this.withManager(SC_MANAGER_CONNECT, (manager) => {
      const { advapi32 } = load();
      const service = advapi32.OpenServiceW(manager, toWide(name), access);
      if (service === null) throw this.error("OpenServiceW");
      try {
        return use(service);
      } finally {
        advapi32.CloseServiceHandle(service);
      }
    });
  }

  private error(operation: string): ScmError {
    return new ScmError(operation, load().kernel32.GetLastError());
  }

  query(name: string): ServiceProcessStatus | undefined {
    try {
      return this.withService(name, SERVICE_QUERY_STATUS, (service) => {
        const bytes = new Uint8Array(SERVICE_STATUS_PROCESS_BYTES);
        const needed = new Uint32Array(1);
        if (
          load().advapi32.QueryServiceStatusEx(
            service,
            SC_STATUS_PROCESS_INFO,
            bytes,
            bytes.byteLength,
            needed,
          ) === 0
        ) {
          throw this.error("QueryServiceStatusEx");
        }
        return decodeServiceStatusProcess(bytes);
      });
    } catch (error) {
      if (error instanceof ScmError && error.failure === "does_not_exist") {
        return undefined;
      }
      throw error;
    }
  }

  create(definition: ServiceDefinition): void {
    this.withManager(
      SC_MANAGER_CONNECT | SC_MANAGER_CREATE_SERVICE,
      (manager) => {
        const { advapi32 } = load();
        const service = advapi32.CreateServiceW(
          manager,
          toWide(definition.name),
          toWide(definition.displayName),
          SERVICE_CHANGE_CONFIG | SERVICE_QUERY_STATUS | SERVICE_START |
            WRITE_DAC |
            READ_CONTROL,
          SERVICE_WIN32_OWN_PROCESS,
          SERVICE_AUTO_START,
          SERVICE_ERROR_NORMAL,
          toWide(definition.imagePath),
          null,
          null,
          null,
          // a null account is LocalSystem
          null,
          null,
        );
        if (service === null) throw this.error("CreateServiceW");
        try {
          this.configure(service, definition);
        } finally {
          advapi32.CloseServiceHandle(service);
        }
      },
    );
  }

  private configure(
    service: Deno.PointerObject,
    definition: ServiceDefinition,
  ): void {
    const { advapi32 } = load();
    const change = (level: number, info: BufferSource, what: string) => {
      if (advapi32.ChangeServiceConfig2W(service, level, info) === 0) {
        throw this.error(`ChangeServiceConfig2W(${what})`);
      }
    };
    const description = toWide(definition.description);
    change(
      ServiceConfigInfo.description,
      encodePointer(pointerValue(Deno.UnsafePointer.of(description))),
      "description",
    );
    const actions = encodeScActions(
      Array.from({ length: definition.restartAttempts }, () => ({
        type: SC_ACTION_RESTART,
        delayMs: definition.restartDelayMs,
      })),
    );
    change(
      ServiceConfigInfo.failureActions,
      encodeFailureActions(
        definition.failureResetSeconds,
        definition.restartAttempts,
        pointerValue(Deno.UnsafePointer.of(actions)),
      ),
      "failure actions",
    );
    // a non-zero exit reported in SERVICE_STOPPED counts as a failure too, not only a crash
    change(
      ServiceConfigInfo.failureActionsFlag,
      encodeDword(1),
      "failure flag",
    );
    change(ServiceConfigInfo.delayedAutoStart, encodeDword(1), "delayed start");
    change(
      ServiceConfigInfo.preshutdownInfo,
      encodeDword(definition.preshutdownTimeoutMs),
      "preshutdown",
    );
    this.secure(service);
  }

  private secure(service: Deno.PointerObject): void {
    const { advapi32, kernel32 } = load();
    const descriptor = new BigUint64Array(1);
    if (
      advapi32.ConvertStringSecurityDescriptorToSecurityDescriptorW(
        toWide(SERVICE_SECURITY_SDDL),
        SDDL_REVISION_1,
        descriptor,
        null,
      ) === 0
    ) {
      throw this.error("ConvertStringSecurityDescriptorToSecurityDescriptorW");
    }
    const pointer = Deno.UnsafePointer.create(descriptor[0]);
    try {
      if (
        advapi32.SetServiceObjectSecurity(
          service,
          DACL_SECURITY_INFORMATION,
          pointer,
        ) === 0
      ) {
        throw this.error("SetServiceObjectSecurity");
      }
    } finally {
      kernel32.LocalFree(pointer);
    }
  }

  start(name: string): void {
    this.withService(name, SERVICE_START, (service) => {
      if (load().advapi32.StartServiceW(service, 0, null) === 0) {
        throw this.error("StartServiceW");
      }
    });
  }

  control(name: string, control: number): void {
    const access = control >= 128 ? SERVICE_USER_DEFINED_CONTROL : SERVICE_STOP;
    this.withService(name, access, (service) => {
      const status = new Uint32Array(7);
      if (load().advapi32.ControlService(service, control, status) === 0) {
        throw this.error("ControlService");
      }
    });
  }

  remove(name: string): void {
    this.withService(name, DELETE, (service) => {
      if (load().advapi32.DeleteService(service) === 0) {
        throw this.error("DeleteService");
      }
    });
  }
}

/** reports this process's service status to the SCM */
export type ServiceStatusSink = (status: ServiceStatusRecord) => void;

export interface ServiceDispatch {
  /** settles once ServiceMain has registered the control handler; rejects when the SCM did not start this process */
  readonly started: Promise<ServiceStatusSink>;
  /** settles when the dispatcher returns, after SERVICE_STOPPED was reported */
  readonly finished: Promise<void>;
  /** releases the callbacks once the dispatcher has returned */
  close(): void;
}

/**
 * Connects this process to the SCM as the named service. ServiceMain and the
 * control handler run on SCM threads; threadSafe callbacks queue them onto the
 * isolate, so onControl must return at once and the event loop must stay free.
 */
export function dispatchService(
  name: string,
  onControl: (control: number) => void,
): ServiceDispatch {
  const { advapi32, kernel32 } = load();
  const nameWide = toWide(name);
  let resolveStarted!: (sink: ServiceStatusSink) => void;
  let rejectStarted!: (error: Error) => void;
  const started = new Promise<ServiceStatusSink>((resolve, reject) => {
    resolveStarted = resolve;
    rejectStarted = reject;
  });

  const handler = Deno.UnsafeCallback.threadSafe(
    {
      parameters: ["u32", "u32", "pointer", "pointer"],
      result: "u32",
    } as const,
    (control) => {
      try {
        onControl(control);
      } catch { /* a throw here would cross into the SCM's thread */ }
      return 0;
    },
  );
  const serviceMain = Deno.UnsafeCallback.threadSafe(
    { parameters: ["u32", "pointer"], result: "void" } as const,
    () => {
      const handle = advapi32.RegisterServiceCtrlHandlerExW(
        nameWide,
        handler.pointer,
        null,
      );
      if (handle === null) {
        rejectStarted(
          new ScmError(
            "RegisterServiceCtrlHandlerExW",
            kernel32.GetLastError(),
          ),
        );
        return;
      }
      resolveStarted((status) => {
        advapi32.SetServiceStatus(handle, encodeServiceStatus(status));
      });
    },
  );
  const table = encodeServiceTable(
    pointerValue(Deno.UnsafePointer.of(nameWide)),
    pointerValue(serviceMain.pointer),
  );
  const finished = advapi32.StartServiceCtrlDispatcherW(table).then((ok) => {
    // keep the table and name alive until the dispatcher is done with them
    void table;
    void nameWide;
    if (ok === 0) {
      // the last error belongs to the pool thread; 1063, a process the SCM
      // did not start, is the one failure a process with one table can hit
      const error = new ScmError("StartServiceCtrlDispatcherW", 1063);
      rejectStarted(error);
      throw error;
    }
  });
  return {
    started,
    finished,
    close() {
      handler.close();
      serviceMain.close();
    },
  };
}
