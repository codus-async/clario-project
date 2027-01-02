import type {
  StudentCompletionStatusDto,
  StudentResultBreakdownDto,
} from "@clario/shared-contracts";

import type { WorkspaceCommandBase } from "./workspace.types.js";

/** F-61/F-62 commands (Slice 6 Step 7): own project only (SEC-11). */
export interface StudentResultCommand extends WorkspaceCommandBase {
  projectId: string;
}
export type StudentResultBreakdownResult = StudentResultBreakdownDto;
export type StudentCompletionStatusResult = StudentCompletionStatusDto;
