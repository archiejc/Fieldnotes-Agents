import React, { useEffect, useRef, useState } from 'react';
import { ArrowUp, Bot, Sparkles, X } from 'lucide-react';
import type { AgentActionChip, AgentMessage, StageId } from '../domain/data';

interface AgentRailProps {
  stage: StageId;
  messages: AgentMessage[];
  open: boolean;
  prefillContext?: string | null;
  prefillPrompt?: string | null;
  prefillNonce?: number;
  onClearPrefill?: () => void;
  onClose: () => void;
  onSendMessage: (text: string) => void;
  onTriggerAction: (action: AgentActionChip) => void;
}

const STAGE_PROMPTS: Record<StageId, string[]> = {
  sources: [
    'Which slices isolate the repair tension?',
    'Help me frame an ontology from these cues',
  ],
  ontology: [
    'Propose the best lens for my focused slices',
    'Compare what Maintenance Chain vs. Safety & Perception reveals',
  ],
  studio: [
    'Explain why Relay Cabinet R-04 is a high-stakes lead',
    'What evidence is still missing from our KG?',
  ],
};

export function AgentRail({
  stage,
  messages,
  open,
  prefillContext,
  prefillPrompt,
  prefillNonce,
  onClearPrefill,
  onClose,
  onSendMessage,
  onTriggerAction,
}: AgentRailProps) {
  const [draft, setDraft] = useState('');
  const scrollRef = useRef<HTMLDivElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (open && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [messages.length, open]);

  useEffect(() => {
    if (open && prefillPrompt) {
      setDraft(prefillPrompt);
      const timer = window.setTimeout(() => {
        const el = textareaRef.current;
        if (el) {
          el.focus();
          el.setSelectionRange(el.value.length, el.value.length);
        }
      }, 30);
      return () => window.clearTimeout(timer);
    }
  }, [open, prefillPrompt, prefillNonce]);

  if (!open) return null;

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!draft.trim()) return;
    onSendMessage(draft);
    setDraft('');
    onClearPrefill?.();
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) {
      e.preventDefault();
      if (draft.trim()) {
        onSendMessage(draft);
        setDraft('');
        onClearPrefill?.();
      }
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end md:items-stretch md:justify-end">
      <div
        aria-hidden="true"
        onClick={onClose}
        className="fixed inset-0 bg-black/35 backdrop-blur-[4px]"
      />

      <aside
        role="dialog"
        aria-modal="true"
        aria-label="Co-Investigator Agent"
        className="relative z-10 w-full h-[82dvh] md:h-full md:w-[396px] bg-[var(--surface-solid)] rounded-t-3xl md:rounded-none border-t md:border-t-0 md:border-l border-[var(--border)] shadow-2xl flex flex-col overflow-hidden pb-[env(safe-area-inset-bottom)]"
      >
        <div className="px-5 py-4 border-b border-[var(--border)] flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2.5 min-w-0">
            <Bot className="w-4 h-4 text-[var(--accent)] shrink-0" aria-hidden="true" />
            <div className="min-w-0">
              <h2 className="text-[14px] font-semibold text-[var(--ink)] truncate">
                Co-Investigator Agent
              </h2>
              <p className="text-[11px] text-[var(--ink-muted)] truncate">
                Slicing · Ontology · Grounded KG · [Esc] Close
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close Co-Investigator panel"
            title="Close (Esc)"
            className="min-h-[36px] min-w-[36px] rounded-full inline-flex items-center justify-center text-[var(--ink-muted)] hover:text-[var(--ink)] hover:bg-[var(--subtle)] cursor-pointer"
          >
            <X className="w-4 h-4" aria-hidden="true" />
          </button>
        </div>

        {/* Conversation History */}
        <div ref={scrollRef} className="flex-1 overflow-y-auto p-4 space-y-3.5">
          {messages.map((msg) => (
            <div
              key={msg.id}
              className={`rounded-2xl p-3.5 space-y-2 text-[13px] leading-relaxed ${
                msg.role === 'user'
                  ? 'bg-[var(--accent)] text-white ml-6'
                  : 'bg-[var(--subtle)] text-[var(--ink)] border border-[var(--border)]'
              }`}
            >
              <div className="flex items-center justify-between text-[10.5px] opacity-70 font-mono">
                <span>{msg.role === 'user' ? 'Investigator' : 'Co-Investigator'}</span>
                <span>{msg.timestamp}</span>
              </div>
              <p>{msg.text}</p>
              {msg.actions && msg.actions.length > 0 && (
                <div className="flex flex-wrap gap-1.5 pt-1">
                  {msg.actions.map((act) => (
                    <button
                      key={act.id}
                      type="button"
                      onClick={() => onTriggerAction(act)}
                      className="min-h-[30px] px-3 rounded-full bg-[var(--surface-solid)] border border-[var(--border)] text-[11.5px] font-medium text-[var(--accent)] hover:border-[var(--accent)] transition-colors cursor-pointer inline-flex items-center gap-1"
                    >
                      <Sparkles className="w-3 h-3 shrink-0" aria-hidden="true" />
                      <span>{act.label}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          ))}
        </div>

        {/* Stage-Aware Quick Prompts & Composer */}
        <div className="p-4 border-t border-[var(--border)] space-y-2.5 shrink-0 bg-[var(--surface-solid)]">
          {prefillContext && (
            <div className="flex items-center justify-between gap-2 px-3 py-1.5 rounded-xl bg-[var(--accent)]/10 border border-[var(--accent)]/25 text-[11.5px] text-[var(--accent)]">
              <span className="truncate font-medium inline-flex items-center gap-1.5">
                <Sparkles className="w-3 h-3 shrink-0" aria-hidden="true" />
                <span className="truncate">{prefillContext}</span>
              </span>
              {onClearPrefill && (
                <button
                  type="button"
                  onClick={() => {
                    onClearPrefill();
                    setDraft('');
                  }}
                  aria-label="Clear context"
                  className="text-[var(--accent)] hover:opacity-75 shrink-0 cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" aria-hidden="true" />
                </button>
              )}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-1.5">
            {STAGE_PROMPTS[stage].map((prompt) => (
              <button
                key={prompt}
                type="button"
                onClick={() => onSendMessage(prompt)}
                className="min-h-[28px] px-3 py-1 rounded-full bg-[var(--subtle)] hover:opacity-85 text-[11.5px] leading-tight text-left text-[var(--ink-muted)] hover:text-[var(--ink)] cursor-pointer"
              >
                {prompt}
              </button>
            ))}
          </div>

          <form onSubmit={handleSubmit} className="space-y-1.5">
            <label htmlFor="agent-chat-input" className="sr-only">
              Talk with Co-Investigator Agent
            </label>
            <div className="flex items-end gap-2 rounded-2xl border border-[var(--border)] bg-[var(--bg)] p-2 pl-3.5 focus-within:border-[var(--accent)]">
              <textarea
                ref={textareaRef}
                id="agent-chat-input"
                rows={3}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={handleKeyDown}
                placeholder="Ask to scope slices, explore a new ontology lens, or spot gaps..."
                className="flex-1 min-w-0 bg-transparent border-0 resize-none text-[13px] leading-snug text-[var(--ink)] placeholder:text-[var(--ink-muted)] focus:outline-none py-0.5"
              />
              <button
                type="submit"
                aria-label="Send message to Co-Investigator"
                title="Send (Ctrl/⌘ + Enter)"
                className="h-9 w-9 rounded-full bg-[var(--accent)] hover:opacity-90 text-white inline-flex items-center justify-center shrink-0 cursor-pointer"
              >
                <ArrowUp className="w-4 h-4" aria-hidden="true" />
              </button>
            </div>
            <p className="hidden md:flex items-center justify-between font-mono text-[10.5px] text-[var(--ink-muted)] px-0.5">
              <span>[⌘+Enter] Send</span>
              <span>[Esc] Close</span>
            </p>
          </form>
        </div>
      </aside>
    </div>
  );
}
