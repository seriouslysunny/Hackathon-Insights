export { startDaemon } from "./daemon";
export type {
  DaemonHandle,
  DaemonSnapshot,
  InvestigationSnapshot,
} from "./daemon";
export { subscribe, publish } from "./events";
export type { Workflow, WorkflowConfig } from "./types";

import type { DaemonHandle } from "./daemon";

let handle: DaemonHandle | null = null;

export function setDaemon(h: DaemonHandle): void {
  handle = h;
}
export function getDaemon(): DaemonHandle | null {
  return handle;
}
