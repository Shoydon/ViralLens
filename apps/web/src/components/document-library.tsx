'use client';

import { useMemo, useRef, useState } from 'react';
import type { Conversation, DocumentSummary } from '@virallens/shared';
import { api, ApiError, type LlmHealth } from '@/lib/api';

interface Props {
  /** Null until the health check lands, or if it failed. */
  llm: LlmHealth | null;
  documents: DocumentSummary[];
  scope: string[];
  onScopeChange: (next: string[]) => void;
  onUploaded: () => Promise<unknown>;
  onDelete: (document: DocumentSummary) => Promise<void>;
  conversations: Conversation[];
  activeConversationId: string | null;
  onSelectConversation: (id: string | null) => void;
  onDeleteConversation: (id: string) => Promise<void>;
}

const formatSize = (bytes: number): string =>
  bytes > 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.ceil(bytes / 1024)} KB`;

export function DocumentLibrary({
  llm,
  documents,
  scope,
  onScopeChange,
  onUploaded,
  onDelete,
  conversations,
  activeConversationId,
  onSelectConversation,
  onDeleteConversation,
}: Props) {
  const inputRef = useRef<HTMLInputElement>(null);
  const replaceInputRef = useRef<HTMLInputElement>(null);
  const replaceTargetRef = useRef<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploading, setUploading] = useState<string[]>([]);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);

  const families = useMemo(() => {
    const grouped = new Map<string, DocumentSummary[]>();
    for (const document of documents) {
      const bucket = grouped.get(document.familyId) ?? [];
      bucket.push(document);
      grouped.set(document.familyId, bucket);
    }
    return [...grouped.values()].map((versions) =>
      [...versions].sort((a, b) => b.version - a.version),
    );
  }, [documents]);

  async function uploadFiles(files: FileList | File[], familyId?: string) {
    setUploadError(null);
    const list = [...files];
    setUploading(list.map((file) => file.name));
    for (const file of list) {
      try {
        await api.uploadDocument(file, familyId);
      } catch (cause) {
        setUploadError(
          cause instanceof ApiError ? cause.message : `Could not upload ${file.name}`,
        );
      }
    }
    setUploading([]);
    await onUploaded();
  }

  const scopedAll = scope.length === 0;

  return (
    <div className="flex h-full flex-col">
      <div className="p-4">
        <div
          onDragOver={(event) => {
            event.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(event) => {
            event.preventDefault();
            setDragging(false);
            if (event.dataTransfer.files.length > 0) void uploadFiles(event.dataTransfer.files);
          }}
          className={`rounded-xl border border-dashed p-4 text-center transition ${
            dragging ? 'border-accent bg-accent-soft' : 'border-line'
          }`}
        >
          <input
            ref={inputRef}
            type="file"
            multiple
            accept=".pdf,.txt,.md"
            className="hidden"
            onChange={(event) => {
              if (event.target.files?.length) void uploadFiles(event.target.files);
              event.target.value = '';
            }}
          />
          <p className="text-sm font-medium">Drop documents here</p>
          <p className="mt-0.5 text-xs text-muted">PDF, .txt or .md · up to 40 MB</p>
          <button
            type="button"
            onClick={() => inputRef.current?.click()}
            className="mt-3 rounded-md bg-accent px-3 py-1.5 text-xs font-medium text-white transition hover:opacity-90"
          >
            Choose files
          </button>
        </div>

        <input
          ref={replaceInputRef}
          type="file"
          accept=".pdf,.txt,.md"
          className="hidden"
          onChange={(event) => {
            const file = event.target.files?.[0];
            const familyId = replaceTargetRef.current;
            replaceTargetRef.current = null;
            event.target.value = '';
            if (file && familyId) void uploadFiles([file], familyId);
          }}
        />

        {uploadError ? (
          <p className="mt-3 rounded-lg bg-danger/10 px-3 py-2 text-xs text-danger">{uploadError}</p>
        ) : null}
        {uploading.length > 0 ? (
          <p className="mt-3 animate-pulse-soft text-xs text-muted">
            Uploading {uploading.join(', ')}…
          </p>
        ) : null}
      </div>

      <div className="flex-1 overflow-y-auto scroll-slim px-4 pb-4">
        <div className="flex items-center justify-between">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-muted">Documents</h2>
          {documents.length > 0 ? (
            <button
              type="button"
              onClick={() => onScopeChange([])}
              disabled={scopedAll}
              className="text-xs text-accent disabled:text-muted"
            >
              {scopedAll ? 'Searching all' : 'Search all'}
            </button>
          ) : null}
        </div>

        {documents.length === 0 ? (
          <p className="mt-3 text-xs leading-relaxed text-muted">
            Nothing uploaded yet. Add a document and it will be readable in a few seconds.
          </p>
        ) : (
          <ul className="mt-3 space-y-2.5">
            {families.map((versions) => {
              const current = versions[0] as DocumentSummary;
              const older = versions.slice(1);
              const selectable = current.isActive && current.status === 'ready';
              const checked = selectable && (scopedAll || scope.includes(current.id));

              return (
                <li
                  key={current.familyId}
                  className="rounded-xl border border-line bg-canvas p-3"
                >
                  <div className="flex items-start gap-2.5">
                    <input
                      type="checkbox"
                      aria-label={`Include ${current.filename} in searches`}
                      disabled={!selectable}
                      checked={checked}
                      onChange={(event) => {
                        const ids = scopedAll
                          ? documents.filter((d) => d.isActive && d.status === 'ready').map((d) => d.id)
                          : scope;
                        onScopeChange(
                          event.target.checked
                            ? [...new Set([...ids, current.id])]
                            : ids.filter((id) => id !== current.id),
                        );
                      }}
                      className="mt-0.5 size-4 shrink-0 accent-[var(--color-accent)]"
                    />

                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium" title={current.filename}>
                        {current.filename}
                      </p>
                      <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted">
                        <StatusChip document={current} />
                        {current.version > 1 ? (
                          <span className="rounded bg-accent-soft px-1.5 py-0.5 font-medium text-accent">
                            v{current.version} · replaces v{current.supersedesVersion}
                          </span>
                        ) : null}
                        <span>{formatSize(current.byteSize)}</span>
                        {current.pageCount ? <span>{current.pageCount} pages</span> : null}
                      </p>

                      {current.overview ? (
                        <p className="mt-2 text-xs leading-relaxed text-muted">{current.overview}</p>
                      ) : null}

                      {current.hasScannedPages ? (
                        <p className="mt-2 rounded bg-warn/10 px-2 py-1 text-[11px] leading-snug text-warn">
                          Some pages have no selectable text and were skipped. Answers will not cover
                          them.
                        </p>
                      ) : null}

                      {current.statusDetail ? (
                        <p className="mt-2 rounded bg-danger/10 px-2 py-1 text-[11px] leading-snug text-danger">
                          {current.statusDetail}
                        </p>
                      ) : null}

                      {older.length > 0 ? (
                        <p className="mt-2 text-[11px] text-muted">
                          {older.length} earlier version{older.length > 1 ? 's' : ''} kept, not used
                          for answers
                        </p>
                      ) : null}
                    </div>

                    <div className="flex shrink-0 items-start gap-1">
                      <button
                        type="button"
                        aria-label={`Replace ${current.filename}`}
                        title="Replace document"
                        onClick={() => {
                          replaceTargetRef.current = current.familyId;
                          replaceInputRef.current?.click();
                        }}
                        className="text-muted transition hover:text-accent"
                      >
                        <svg
                          viewBox="0 0 24 24"
                          className="size-4"
                          fill="none"
                          stroke="currentColor"
                          strokeWidth="2"
                        >
                          <path
                            d="M20 11a8 8 0 0 0-14.9-3M4 4v4h4M4 13a8 8 0 0 0 14.9 3M20 20v-4h-4"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          />
                        </svg>
                      </button>

                      {confirmDelete === current.id ? (
                        <div className="flex flex-col items-end gap-1">
                          <button
                            type="button"
                            onClick={() => {
                              setConfirmDelete(null);
                              void onDelete(current);
                            }}
                            className="text-xs font-medium text-danger"
                          >
                            Delete
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDelete(null)}
                            className="text-xs text-muted"
                          >
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          aria-label={`Delete ${current.filename}`}
                          onClick={() => setConfirmDelete(current.id)}
                          className="text-muted transition hover:text-danger"
                        >
                          <svg
                            viewBox="0 0 24 24"
                            className="size-4"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2"
                          >
                            <path d="M4 7h16M9 7V5h6v2m-8 0 1 13h8l1-13" strokeLinecap="round" />
                          </svg>
                        </button>
                      )}
                    </div>
                  </div>

                  {older.length > 0 ? (
                    <ul className="mt-2 space-y-1 border-t border-line pt-2">
                      {older.map((version) => (
                        <li
                          key={version.id}
                          className="flex items-center justify-between gap-2 text-[11px] text-muted"
                        >
                          <span className="truncate">
                            v{version.version} · {new Date(version.createdAt).toLocaleDateString()}
                          </span>
                          <button
                            type="button"
                            onClick={() => void onDelete(version)}
                            className="shrink-0 transition hover:text-danger"
                          >
                            Remove
                          </button>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}

        <div className="mt-6">
          <div className="flex items-center justify-between">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-muted">Chats</h2>
            <button
              type="button"
              onClick={() => onSelectConversation(null)}
              className="text-xs text-accent"
            >
              New chat
            </button>
          </div>

          {conversations.length === 0 ? (
            <p className="mt-3 text-xs text-muted">No chats yet.</p>
          ) : (
            <ul className="mt-2 space-y-1">
              {conversations.map((conversation) => (
                <li key={conversation.id} className="group flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => onSelectConversation(conversation.id)}
                    className={`flex-1 truncate rounded-md px-2 py-1.5 text-left text-xs transition ${
                      activeConversationId === conversation.id
                        ? 'bg-accent-soft font-medium text-accent'
                        : 'hover:bg-canvas'
                    }`}
                  >
                    {conversation.title}
                  </button>
                  <button
                    type="button"
                    aria-label="Delete chat"
                    onClick={() => void onDeleteConversation(conversation.id)}
                    className="shrink-0 px-1 text-muted opacity-0 transition hover:text-danger group-hover:opacity-100"
                  >
                    ×
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>

      <PrivacyNote llm={llm} />
    </div>
  );
}

/**
 * States plainly where the matched excerpts go. Driven by `llm.external` from
 * the server rather than by assumption: when an external model is configured,
 * saying anything else would be a false privacy claim.
 */
function PrivacyNote({ llm }: { llm: LlmHealth | null }) {
  const base = 'Files, extracted text and search all stay on this machine.';

  if (llm?.external) {
    return (
      <div className="border-t border-line px-4 py-3">
        <p className="flex items-start gap-1.5 text-[11px] font-medium leading-snug text-warn">
          <svg
            viewBox="0 0 24 24"
            className="mt-0.5 size-3.5 shrink-0"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.5"
            aria-hidden="true"
          >
            <path
              d="M12 9v4m0 4h.01M10.3 3.9 2.4 18a2 2 0 0 0 1.7 3h15.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
          Excerpts are sent to an external service.
        </p>
        <p className="mt-1 text-[11px] leading-snug text-muted">
          {base} But to write each answer, the excerpts matching your question are sent to{' '}
          {llm.provider === 'gemini' ? 'Google Gemini' : llm.provider} ({llm.model}), outside your
          control. Switch <code className="font-mono">LLM_PROVIDER</code> to{' '}
          <code className="font-mono">ollama</code> to keep them here.
        </p>
      </div>
    );
  }

  return (
    <p className="border-t border-line px-4 py-3 text-[11px] leading-snug text-muted">
      {base}{' '}
      {llm?.configured === false
        ? 'No model is configured, so answers are unavailable.'
        : `The excerpts your question matches stay here too${
            llm?.model && llm.model !== 'none' ? `, answered by ${llm.model} on this machine` : ''
          }.`}
    </p>
  );
}

function StatusChip({ document }: { document: DocumentSummary }) {
  if (document.status === 'ready') {
    return document.isActive ? (
      <span className="text-ok">Ready</span>
    ) : (
      <span>Superseded</span>
    );
  }
  if (document.status === 'failed') return <span className="text-danger">Failed</span>;

  const label =
    document.status === 'extracting'
      ? 'Reading pages'
      : document.status === 'embedding'
        ? 'Indexing'
        : 'Queued';
  return <span className="animate-pulse-soft text-accent">{label}…</span>;
}
