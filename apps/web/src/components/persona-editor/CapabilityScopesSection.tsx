import type { McpServer, Skill, ToolMetadata } from '@l2y/shared';
import { ToolPermissionGroups } from '../settings/ToolPermissionGroups.js';

export interface PluginAgentScopeOption {
  id: string;
  slug: string;
  name: string;
  enabled: boolean;
}

export function CapabilityScopesSection({
  allToolNames,
  enabledToolsDraft,
  toolDefinitions,
  onChangeEnabledTools,
  availableSkills,
  allSkillsAllowed,
  onChangeAllSkillsAllowed,
  enabledSkillsDraft,
  onToggleSkill,
  availableMcpServers,
  allMcpAllowed,
  onChangeAllMcpAllowed,
  enabledMcpDraft,
  onToggleMcp,
  availablePluginAgents,
  allAgentsAllowed,
  onChangeAllAgentsAllowed,
  enabledAgentsDraft,
  onToggleAgent,
}: {
  allToolNames: string[];
  enabledToolsDraft: string[];
  toolDefinitions: ToolMetadata[];
  onChangeEnabledTools: (next: string[]) => void;
  availableSkills: Skill[];
  allSkillsAllowed: boolean;
  onChangeAllSkillsAllowed: (next: boolean) => void;
  enabledSkillsDraft: string[];
  onToggleSkill: (slug: string) => void;
  availableMcpServers: McpServer[];
  allMcpAllowed: boolean;
  onChangeAllMcpAllowed: (next: boolean) => void;
  enabledMcpDraft: string[];
  onToggleMcp: (id: string) => void;
  availablePluginAgents: PluginAgentScopeOption[];
  allAgentsAllowed: boolean;
  onChangeAllAgentsAllowed: (next: boolean) => void;
  enabledAgentsDraft: string[];
  onToggleAgent: (id: string) => void;
}) {
  const hasPluginAgents = availablePluginAgents.length > 0;
  return (
    <>
      <div className="border-t border-border pt-3">
        <ToolPermissionGroups
          title="能力与本地工具"
          allToolNames={allToolNames}
          enabledTools={enabledToolsDraft}
          toolDefinitions={toolDefinitions}
          onChange={onChangeEnabledTools}
        />
      </div>

      {(availableSkills.length > 0 || availableMcpServers.length > 0 || hasPluginAgents) && (
        <details className="settings-card">
          <summary className="flex items-center justify-between text-[13px] font-semibold text-ink-primary">
            <span>扩展能力范围（Skills / MCP{hasPluginAgents ? ' / 插件 Agent' : ''}）</span>
            <span className="text-[11.5px] font-normal text-ink-muted">
              默认继承全部已启用项
            </span>
          </summary>

          <div
            className={`mt-2 grid grid-cols-1 gap-3 ${hasPluginAgents ? 'sm:grid-cols-3' : 'sm:grid-cols-2'}`}
          >
            <div className="rounded-lg border border-border p-2.5">
              <label className="check">
                <input
                  type="checkbox"
                  checked={allSkillsAllowed}
                  onChange={(e) => onChangeAllSkillsAllowed(e.target.checked)}
                />
                <span className="text-[12px] font-medium text-ink-primary">
                  全部技能 ({availableSkills.filter((s) => s.enabled).length})
                </span>
              </label>
              {!allSkillsAllowed && (
                <div className="mt-2 grid max-h-32 gap-1 overflow-y-auto">
                  {availableSkills.map((s) => (
                    <label key={s.id} className="check text-[11.5px]">
                      <input
                        type="checkbox"
                        checked={enabledSkillsDraft.includes(s.slug)}
                        onChange={() => onToggleSkill(s.slug)}
                      />
                      <span className="truncate">/{s.slug}</span>
                    </label>
                  ))}
                </div>
              )}
            </div>

            <div className="rounded-lg border border-border p-2.5">
              <label className="check">
                <input
                  type="checkbox"
                  checked={allMcpAllowed}
                  onChange={(e) => onChangeAllMcpAllowed(e.target.checked)}
                />
                <span className="text-[12px] font-medium text-ink-primary">
                  全部 MCP ({availableMcpServers.filter((m) => m.enabled).length})
                </span>
              </label>
              {!allMcpAllowed && (
                <div className="mt-2 grid max-h-32 gap-1 overflow-y-auto">
                  {availableMcpServers.map((m) => (
                    <label key={m.id} className="check text-[11.5px]">
                      <input
                        type="checkbox"
                        checked={enabledMcpDraft.includes(m.id)}
                        onChange={() => onToggleMcp(m.id)}
                      />
                      <span className="truncate">{m.slug}</span>
                    </label>
                  ))}
                </div>
              )}
            </div>

            {hasPluginAgents && (
              <div className="rounded-lg border border-border p-2.5">
                <label className="check">
                  <input
                    type="checkbox"
                    checked={allAgentsAllowed}
                    onChange={(e) => onChangeAllAgentsAllowed(e.target.checked)}
                  />
                  <span className="text-[12px] font-medium text-ink-primary">
                    全部插件 Agent ({availablePluginAgents.filter((a) => a.enabled).length})
                  </span>
                </label>
                {!allAgentsAllowed && (
                  <div className="mt-2 grid max-h-32 gap-1 overflow-y-auto">
                    {availablePluginAgents.map((a) => (
                      <label key={a.id} className="check text-[11.5px]">
                        <input
                          type="checkbox"
                          checked={enabledAgentsDraft.includes(a.id)}
                          onChange={() => onToggleAgent(a.id)}
                        />
                        <span className="truncate">@{a.slug}</span>
                      </label>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        </details>
      )}
    </>
  );
}
