import { getAdapter } from "./cliAdapters";
import { resolveAgentDisplayName } from "../../electron/shared/agentPresentation";

export function displayAgentName(
  agentName: string | undefined,
  adapter?: string
) {
  return resolveAgentDisplayName(agentName, adapter ? getAdapter(adapter)?.label : undefined);
}
