import React, { useEffect, useState } from 'react';
import { Check, Copy, KeyRound, Loader2, LogOut, Plus, Trash2, X } from 'lucide-react';
import type { UserMcpTokenDTO } from '../domain/apiTypes';
import type { AppLocale } from '../domain/i18n';
import {
  createUserMcpToken,
  listUserMcpTokens,
  revokeUserMcpToken,
} from '../api/client';
import { useCloudAuth } from '../auth/CloudAuthContext';

export interface CloudAccountModalProps {
  open: boolean;
  locale: AppLocale;
  onClose: () => void;
}

function buildPersonalAgentPrompt(
  mcpEndpointUrl: string,
  skillUrl: string,
  rawToken: string,
): string {
  const origin = mcpEndpointUrl.replace(/\/api\/mcp\/?$/, '');
  return [
    '请帮我配置我的个人 FieldNotes 远程 MCP 服务并加载工作流 Skill：',
    '',
    `- Web 界面：${origin}`,
    `- 远程 MCP 地址（Streamable HTTP / JSON-RPC 2.0）：${mcpEndpointUrl}`,
    `- 认证请求头：Authorization: Bearer ${rawToken}`,
    `- 工作流 Skill 地址：${skillUrl}`,
    '',
    '配置示例（通用 JSON / Claude Code / Cursor）：',
    '```json',
    JSON.stringify(
      {
        mcpServers: {
          fieldnotes: {
            type: 'http',
            url: mcpEndpointUrl,
            headers: {
              Authorization: `Bearer ${rawToken}`,
            },
          },
        },
      },
      null,
      2,
    ),
    '```',
    '',
    '配置完成后请调用 fieldnotes_list_projects 自检确认连接成功（此令牌仅能访问我个人的私密项目与团队共享项目）。',
  ].join('\n');
}

export const CloudAccountModal: React.FC<CloudAccountModalProps> = ({
  open,
  locale,
  onClose,
}) => {
  const isEn = locale === 'en';
  const { user, signOut } = useCloudAuth();
  const [loading, setLoading] = useState(false);
  const [creating, setCreating] = useState(false);
  const [tokens, setTokens] = useState<UserMcpTokenDTO[]>([]);
  const [mcpEndpointUrl, setMcpEndpointUrl] = useState('');
  const [skillUrl, setSkillUrl] = useState('');
  const [labelInput, setLabelInput] = useState('');
  const [newlyCreatedToken, setNewlyCreatedToken] = useState<string | null>(null);
  const [copiedMode, setCopiedMode] = useState<'token' | 'prompt' | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    listUserMcpTokens()
      .then((res) => {
        if (cancelled) return;
        setTokens(res.tokens);
        setMcpEndpointUrl(res.mcpEndpointUrl);
        setSkillUrl(res.skillUrl);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : 'Failed to load MCP tokens.');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  if (!open || !user) return null;

  const handleCreate = async () => {
    setCreating(true);
    setError(null);
    try {
      const created = await createUserMcpToken(labelInput.trim() || undefined);
      setTokens((prev) => [created.tokenRecord, ...prev]);
      setMcpEndpointUrl(created.mcpEndpointUrl);
      setSkillUrl(created.skillUrl);
      setNewlyCreatedToken(created.token);
      setLabelInput('');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create token.');
    } finally {
      setCreating(false);
    }
  };

  const handleRevoke = async (id: string) => {
    setError(null);
    try {
      await revokeUserMcpToken(id);
      setTokens((prev) => prev.filter((t) => t.id !== id));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to revoke token.');
    }
  };

  const copyText = async (text: string, mode: 'token' | 'prompt') => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedMode(mode);
      setTimeout(() => setCopiedMode(null), 2000);
    } catch {
      // Clipboard fallback ignored
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={isEn ? 'Account & Personal Agent MCP Keys' : '账号与个人 Agent MCP Key'}
        className="w-full max-w-[560px] rounded-[8px] bg-[var(--surface)] border border-[var(--border)] shadow-[var(--shadow-card)] overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-[var(--border)]">
          <div className="flex items-center gap-2 min-w-0">
            <KeyRound className="w-4 h-4 text-[var(--accent-text)] shrink-0" aria-hidden="true" />
            <h2 className="text-[14.5px] font-semibold text-[var(--ink)] truncate">
              {isEn ? 'Account & Personal Agent MCP Keys' : '账号与个人 Agent MCP Key'}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={isEn ? 'Close' : '关闭'}
            className="w-7 h-7 rounded-[6px] inline-flex items-center justify-center text-[var(--ink-secondary)] hover:bg-[var(--subtle)] hover:text-[var(--ink)] cursor-pointer"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        <div className="p-5 space-y-5 max-h-[80vh] overflow-y-auto">
          <div className="flex items-center justify-between gap-3 pb-4 border-b border-[var(--border)]">
            <div className="min-w-0">
              <div className="text-[13.5px] font-medium text-[var(--ink)] truncate">
                {user.displayName || user.email || user.uid}
              </div>
              {user.email && (
                <div className="text-[12px] text-[var(--ink-secondary)] truncate">
                  {user.email}
                </div>
              )}
            </div>
            <button
              type="button"
              onClick={() => {
                onClose();
                void signOut();
              }}
              className="h-8 px-3 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle)] text-[12.5px] font-medium text-[var(--ink-secondary)] hover:text-[var(--ink)] inline-flex items-center gap-1.5 cursor-pointer shrink-0"
            >
              <LogOut className="w-3.5 h-3.5" aria-hidden="true" />
              <span>{isEn ? 'Sign Out' : '退出登录'}</span>
            </button>
          </div>

          <div className="space-y-2.5">
            <div className="text-[13px] font-medium text-[var(--ink)]">
              {isEn ? 'Personal MCP Key (Private + Team Scoped)' : '个人专属 Agent MCP Key（按本人权限隔离）'}
            </div>
            <p className="text-[12.5px] leading-[1.6] text-[var(--ink-secondary)]">
              {isEn
                ? 'Agents using your personal key can only access your own private projects and team-shared projects.'
                : '你的 AI Agent 使用此 Key 接入后，仅能访问你自己的私密项目与团队共享项目，完全隔离他人私密数据。'}
            </p>

            <div className="flex items-center gap-2 pt-1">
              <input
                type="text"
                value={labelInput}
                onChange={(e) => setLabelInput(e.target.value)}
                placeholder={isEn ? 'Label (e.g. Claude Code / Codex)' : '备注名（例如 Claude Code / Codex）'}
                className="flex-1 h-9 px-3 rounded-[6px] border border-[var(--border)] bg-[var(--bg)] text-[13px] text-[var(--ink)] placeholder:text-[var(--ink-faint)] focus:outline-none focus:border-[var(--accent)]"
              />
              <button
                type="button"
                disabled={creating}
                onClick={() => void handleCreate()}
                className="h-9 px-3.5 rounded-[6px] bg-[var(--accent)] hover:opacity-95 text-white text-[13px] font-medium inline-flex items-center gap-1.5 cursor-pointer shrink-0 disabled:opacity-60"
              >
                {creating ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <Plus className="w-3.5 h-3.5" aria-hidden="true" />
                )}
                <span>{isEn ? 'Generate Key' : '生成新 Key'}</span>
              </button>
            </div>
          </div>

          {error && (
            <div
              role="alert"
              className="rounded-[6px] border border-[var(--border)] bg-[var(--subtle)] px-3 py-2 text-[12.5px] text-[var(--ink)]"
            >
              {error}
            </div>
          )}

          {newlyCreatedToken && (
            <div className="rounded-[8px] border border-[var(--accent)] bg-[var(--subtle)] p-3.5 space-y-2.5">
              <div className="text-[12.5px] font-medium text-[var(--ink)]">
                {isEn
                  ? 'New personal MCP key (shown once — copy now):'
                  : '新生成的个人 MCP Key（仅显示这一次，请立即复制）：'}
              </div>
              <div className="px-2.5 py-2 rounded-[6px] bg-[var(--surface)] border border-[var(--border)] tabular-nums text-[12px] text-[var(--ink)] break-all select-all">
                {newlyCreatedToken}
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => void copyText(newlyCreatedToken, 'token')}
                  className="h-8 px-3 rounded-[6px] border border-[var(--border)] bg-[var(--surface)] hover:bg-[var(--subtle-hover)] text-[12px] font-medium text-[var(--ink)] inline-flex items-center gap-1.5 cursor-pointer"
                >
                  {copiedMode === 'token' ? (
                    <Check className="w-3.5 h-3.5 text-[#16A34A]" aria-hidden="true" />
                  ) : (
                    <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                  )}
                  <span>{copiedMode === 'token' ? (isEn ? 'Copied' : '已复制') : (isEn ? 'Copy Key' : '复制 Key')}</span>
                </button>
                <button
                  type="button"
                  onClick={() =>
                    void copyText(
                      buildPersonalAgentPrompt(mcpEndpointUrl, skillUrl, newlyCreatedToken),
                      'prompt',
                    )
                  }
                  className="h-8 px-3 rounded-[6px] bg-[var(--accent)] hover:opacity-95 text-white text-[12px] font-medium inline-flex items-center gap-1.5 cursor-pointer"
                >
                  {copiedMode === 'prompt' ? (
                    <Check className="w-3.5 h-3.5" aria-hidden="true" />
                  ) : (
                    <Copy className="w-3.5 h-3.5" aria-hidden="true" />
                  )}
                  <span>
                    {copiedMode === 'prompt'
                      ? isEn
                        ? 'Copied Agent Prompt'
                        : '已复制给 Agent 的配置指令'
                      : isEn
                        ? 'Copy Ready-to-Send Agent Prompt'
                        : '一键复制发给 Agent 的配置文档'}
                  </span>
                </button>
              </div>
            </div>
          )}

          <div className="space-y-2">
            <div className="text-[12px] font-medium text-[var(--ink-secondary)]">
              {isEn ? 'Active Keys' : '当前有效 Key'}
            </div>
            {loading ? (
              <div className="py-4 flex items-center justify-center gap-2 text-[12.5px] text-[var(--ink-secondary)]">
                <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />
                <span>{isEn ? 'Loading…' : '加载中…'}</span>
              </div>
            ) : tokens.length === 0 ? (
              <div className="py-3 text-[12.5px] text-[var(--ink-secondary)]">
                {isEn
                  ? 'No personal MCP keys yet. Click "Generate Key" above to connect your agent.'
                  : '还没有生成个人 MCP Key，点击上方「生成新 Key」即可配置你的 Agent。'}
              </div>
            ) : (
              <div className="divide-y divide-[var(--border)] border border-[var(--border)] rounded-[6px]">
                {tokens.map((tok) => (
                  <div
                    key={tok.id}
                    className="flex items-center justify-between gap-3 px-3 py-2.5 text-[12.5px]"
                  >
                    <div className="min-w-0">
                      <div className="font-medium text-[var(--ink)] truncate">{tok.label}</div>
                      <div className="text-[11.5px] text-[var(--ink-secondary)] tabular-nums">
                        <span>{tok.tokenPrefix}</span>
                        <span className="mx-1.5">·</span>
                        <span>
                          {tok.lastUsedAt
                            ? isEn
                              ? `Last used ${new Date(tok.lastUsedAt).toLocaleDateString()}`
                              : `最近使用 ${new Date(tok.lastUsedAt).toLocaleDateString()}`
                            : isEn
                              ? 'Never used'
                              : '尚未使用'}
                        </span>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleRevoke(tok.id)}
                      title={isEn ? 'Revoke key' : '吊销此 Key'}
                      aria-label={isEn ? `Revoke ${tok.label}` : `吊销 ${tok.label}`}
                      className="h-7 px-2 rounded-[4px] text-[var(--ink-secondary)] hover:text-[#DC2626] hover:bg-[var(--subtle)] inline-flex items-center gap-1 cursor-pointer shrink-0"
                    >
                      <Trash2 className="w-3.5 h-3.5" aria-hidden="true" />
                      <span className="text-[12px]">{isEn ? 'Revoke' : '吊销'}</span>
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
