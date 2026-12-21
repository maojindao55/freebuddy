import type { IpcMainInvokeEvent } from "electron";
import { electronModule } from "./shared/electronModule.js";
import { runAsCaller } from "./cli/callerContext.js";
import { getOwnerUser } from "./cli/users.js";

type InvokeHandler = (event: IpcMainInvokeEvent, ...args: any[]) => any;

const handlers = new Map<string, InvokeHandler>();

let desktopOwnerId: string | null = null;

function resolveDesktopCaller(): string | null {
  if (desktopOwnerId) return desktopOwnerId;
  const owner = getOwnerUser()?.id ?? null;
  if (owner) desktopOwnerId = owner;
  return owner;
}

export function registerHandler(channel: string, handler: InvokeHandler): void {
  handlers.set(channel, handler);
  const wrapped: InvokeHandler = (event, ...args) => {
    const owner = resolveDesktopCaller();
    if (owner) return runAsCaller(owner, () => handler(event, ...args), true);
    return handler(event, ...args);
  };
  const ipcMain = electronModule()?.ipcMain;
  if (!ipcMain) throw new Error("Electron ipcMain is unavailable");
  ipcMain.handle(channel, wrapped);
}

export function listInvokeChannels(): string[] {
  return Array.from(handlers.keys());
}
