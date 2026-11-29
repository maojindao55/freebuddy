import { Settings2 } from "lucide-react";
import { useTranslation } from "react-i18next";

import { useMcpServerStore } from "@/store/mcpServerStore";

import { McpServerChecklist } from "./McpServerChecklist";

export interface McpServerPickerProps {
  selectedIds: string[];
  onSelectionChange: (ids: string[]) => void;
  disabled?: boolean;
  cwd?: string;
  onOpenSettings?: () => void;
}

export function McpServerPicker({
  selectedIds,
  onSelectionChange,
  disabled = false,
  cwd,
  onOpenSettings
}: McpServerPickerProps) {
  const { t } = useTranslation();
  const servers = useMcpServerStore((s) => s.servers);
  const loaded = useMcpServerStore((s) => s.loaded);
  const error = useMcpServerStore((s) => s.error);
  const enabledServers = servers.filter((server) => server.enabled);
  const selected = new Set(selectedIds);
  const selectedCount = enabledServers.filter((server) => selected.has(server.id)).length;
  const disabledSelectedCount = servers.filter((server) => !server.enabled && selected.has(server.id)).length;

  const handleToggle = (serverId: string, checked: boolean) => {
    if (checked) selected.add(serverId);
    else selected.delete(serverId);
    onSelectionChange([...selected]);

    if (!checked || !cwd?.trim()) return;
    const server = enabledServers.find((entry) => entry.id === serverId);
    const { checkingIds, selfCheck } = useMcpServerStore.getState();
    if (!server || checkingIds.includes(serverId)) return;
    if (server.lastCheckedAt && Date.parse(server.lastCheckedAt) > Date.now() - 5 * 60 * 1000) return;
    void selfCheck(serverId, cwd);
  };

  return (
    <div className="composer-add-skills-panel" role="group" aria-label={t("mcp.menuLabel")}>
      <div className="composer-add-skills-heading">
        <strong>{t("mcp.menuLabel")}</strong>
        <span>{selectedCount}/{enabledServers.length}</span>
      </div>
      <div className="mcp-picker-list">
        {error && <p className="mcp-picker-empty">{error}</p>}
        {!error && !enabledServers.length && !disabledSelectedCount && (
          <p className="mcp-picker-empty">
            {t(!loaded ? "common.loading" : servers.length ? "mcp.allServersDisabled" : "mcp.noServersConfigured")}
          </p>
        )}
        <McpServerChecklist
          servers={servers}
          selectedIds={selectedIds}
          onToggle={handleToggle}
          disabled={disabled}
        />
        {disabledSelectedCount > 0 && (
          <p className="mcp-picker-hint mcp-picker-warning">
            {t("mcp.disabledServersSkipped", { count: disabledSelectedCount })}
          </p>
        )}
      </div>
      {onOpenSettings && (
        <div className="mcp-picker-footer">
          <button type="button" className="mcp-picker-manage" onClick={onOpenSettings} disabled={disabled}>
            <Settings2 size={12} aria-hidden="true" />
            {t("mcp.manageServers")}
          </button>
        </div>
      )}
    </div>
  );
}
