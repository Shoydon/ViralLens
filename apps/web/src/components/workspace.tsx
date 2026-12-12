'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Citation, Conversation, DocumentSummary, PublicUser } from '@virallens/shared';
import { api, ApiError, type LlmHealth } from '@/lib/api';
import { ChatPanel } from '@/components/chat-panel';
import { DocumentLibrary } from '@/components/document-library';
import { SourceDrawer } from '@/components/source-drawer';

const PENDING_STATUSES = new Set(['queued', 'extracting', 'embedding']);

export function Workspace({
  user,
  onSignOut,
}: {
  user: PublicUser;
  onSignOut: () => void;
}) {
  const [documents, setDocuments] = useState<DocumentSummary[]>([]);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [activeConversationId, setActiveConversationId] = useState<string | null>(null);
  const [chatKey, setChatKey] = useState(0);
  const [scope, setScope] = useState<string[]>([]);
  const [openCitation, setOpenCitation] = useState<Citation | null>(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [llm, setLlm] = useState<LlmHealth | null>(null);

  /**
   * A 401 means the session ended, not that the account is empty. Swallowing
   * it would leave a signed-out user looking at an empty library as though
   * their documents were gone, so it returns to the sign-in screen instead.
   * Every other failure stays swallowed: a transient error must not throw the
   * reader out of a workspace whose data is still valid.
   */
  const handleRefreshError = useCallback(
    (cause: unknown) => {
      if (cause instanceof ApiError && cause.status === 401) onSignOut();
    },
    [onSignOut],
  );

  const refreshDocuments = useCallback(async () => {
    const { documents: next } = await api.listDocuments();
    setDocuments(next);
    return next;
  }, []);

  const refreshConversations = useCallback(async () => {
    const { conversations: next } = await api.listConversations();
    setConversations(next);
  }, []);

  useEffect(() => {
    void refreshDocuments().catch(handleRefreshError);
    void refreshConversations().catch(handleRefreshError);
    // Which model answers decides what the privacy note can honestly claim.
    api
      .health()
      .then(({ llm: health }) => setLlm(health))
      .catch(() => setLlm(null));
  }, [refreshDocuments, refreshConversations, handleRefreshError]);

  // Ingestion happens in the background, so poll while anything is still working.
  const pending = documents.some((document) => PENDING_STATUSES.has(document.status));
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  useEffect(() => {
    if (!pending) {
      if (pollRef.current) clearInterval(pollRef.current);
      pollRef.current = null;
      return;
    }
    pollRef.current = setInterval(() => {
      void refreshDocuments().catch(handleRefreshError);
    }, 1800);
    return () => {
      if (pollRef.current) clearInterval(pollRef.current);
      pollRef.current = null;
    };
  }, [pending, refreshDocuments, handleRefreshError]);

  const activeDocuments = useMemo(
    () => documents.filter((document) => document.isActive && document.status === 'ready'),
    [documents],
  );

  // Drop scoped ids that no longer exist, so a deleted document cannot linger.
  useEffect(() => {
    setScope((current) => current.filter((id) => activeDocuments.some((doc) => doc.id === id)));
  }, [activeDocuments]);

  const handleDelete = useCallback(
    async (document: DocumentSummary) => {
      await api.deleteDocument(document.id);
      await refreshDocuments();
      setOpenCitation((citation) => (citation?.documentId === document.id ? null : citation));
    },
    [refreshDocuments],
  );

  return (
    <div className="flex h-dvh flex-col overflow-hidden">
      <header className="flex h-14 shrink-0 items-center justify-between gap-3 border-b border-line bg-surface px-4">
        <div className="flex items-center gap-2.5">
          <button
            type="button"
            onClick={() => setSidebarOpen((open) => !open)}
            aria-label="Toggle document library"
            className="grid size-8 place-items-center rounded-md border border-line lg:hidden"
          >
            <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M4 6h16M4 12h16M4 18h16" strokeLinecap="round" />
            </svg>
          </button>
          <span className="grid size-7 place-items-center rounded-md bg-accent text-white">
            <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M4 4h10l6 6v10H4z" strokeLinejoin="round" />
              <path d="M14 4v6h6" strokeLinejoin="round" />
            </svg>
          </span>
          <span className="text-sm font-semibold tracking-tight">ViralLens</span>
        </div>

        <div className="flex items-center gap-3">
          <span className="hidden text-xs text-muted sm:inline">{user.email}</span>
          <button
            type="button"
            onClick={onSignOut}
            className="rounded-md border border-line px-2.5 py-1.5 text-xs font-medium transition hover:bg-canvas"
          >
            Sign out
          </button>
        </div>
      </header>

      <div className="grid min-h-0 flex-1 lg:grid-cols-[320px_1fr]">
        <aside
          className={`${sidebarOpen ? 'block' : 'hidden'} min-h-0 overflow-hidden border-b border-line bg-surface lg:block lg:border-b-0 lg:border-r`}
        >
          <DocumentLibrary
            llm={llm}
            documents={documents}
            scope={scope}
            onScopeChange={setScope}
            onUploaded={refreshDocuments}
            onDelete={handleDelete}
            conversations={conversations}
            activeConversationId={activeConversationId}
            onSelectConversation={(id) => {
              setActiveConversationId(id);
              setChatKey((key) => key + 1);
              setSidebarOpen(false);
            }}
            onDeleteConversation={async (id) => {
              await api.deleteConversation(id);
              if (activeConversationId === id) {
                setActiveConversationId(null);
                setChatKey((key) => key + 1);
              }
              await refreshConversations();
            }}
          />
        </aside>

        <main className="min-h-0 overflow-hidden">
          <ChatPanel
            key={chatKey}
            conversationId={activeConversationId}
            llm={llm}
            documents={activeDocuments}
            scope={scope}
            onConversationStarted={(id) => {
              setActiveConversationId(id);
              void refreshConversations();
            }}
            onAnswered={refreshConversations}
            onOpenCitation={setOpenCitation}
          />
        </main>
      </div>

      <SourceDrawer citation={openCitation} onClose={() => setOpenCitation(null)} />
    </div>
  );
}
