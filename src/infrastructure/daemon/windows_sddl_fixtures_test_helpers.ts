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

// Owner and DACL as a stock Windows 11 install reports them, group dropped.

export const USER_SID = "S-1-5-21-1246508801-2966950843-3208676251-1001";

const TI = "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464";
const APP_CAPABILITY =
  "S-1-15-3-65536-1888954469-739942743-1668119174-2468466756-4239452838-1296943325-355587736-700089176";

export const DRIVE_ROOT_SDDL = `O:${TI}D:PAI` +
  "(A;;LC;;;AU)(A;OICIIO;SDGXGWGR;;;AU)(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)" +
  `(A;OICI;0x1200a9;;;BU)(A;;0x1000a1;;;${APP_CAPABILITY})`;

export const PROGRAM_FILES_SDDL = `O:${TI}D:PAI` +
  "(A;OICIIO;GA;;;CO)(A;OICIIO;GA;;;SY)(A;;0x1301bf;;;SY)" +
  "(A;OICIIO;GA;;;BA)(A;;0x1301bf;;;BA)" +
  "(A;OICIIO;GXGR;;;BU)(A;;0x1200a9;;;BU)" +
  `(A;CIIO;GA;;;${TI})(A;;FA;;;${TI})` +
  "(A;;0x1200a9;;;AC)(A;OICIIO;GXGR;;;AC)" +
  "(A;;0x1200a9;;;S-1-15-2-2)(A;OICIIO;GXGR;;;S-1-15-2-2)";

export const SWAMP_FOLDER_SDDL = "O:BAD:AI" +
  `(A;ID;FA;;;${TI})(A;CIIOID;GA;;;${TI})` +
  "(A;ID;FA;;;SY)(A;OICIIOID;GA;;;SY)" +
  "(A;ID;FA;;;BA)(A;OICIIOID;GA;;;BA)" +
  "(A;ID;0x1200a9;;;BU)(A;OICIIOID;GXGR;;;BU)(A;OICIIOID;GA;;;CO)" +
  "(A;ID;0x1200a9;;;AC)(A;OICIIOID;GXGR;;;AC)" +
  "(A;ID;0x1200a9;;;S-1-15-2-2)(A;OICIIOID;GXGR;;;S-1-15-2-2)";

export const SWAMP_EXE_SDDL = "O:BAD:AI" +
  "(A;ID;FA;;;SY)(A;ID;FA;;;BA)(A;ID;0x1200a9;;;BU)(A;ID;0x1200a9;;;AC)" +
  "(A;ID;0x1200a9;;;S-1-15-2-2)";

/** a folder a standard user made directly under C:\, which inherits modify rights for every signed-in user */
export const USER_FOLDER_UNDER_ROOT_SDDL = `O:${USER_SID}D:AI` +
  "(A;OICIID;FA;;;BA)(A;OICIID;FA;;;SY)(A;OICIID;0x1200a9;;;BU)" +
  "(A;ID;0x1301bf;;;AU)(A;OICIIOID;SDGXGWGR;;;AU)";
