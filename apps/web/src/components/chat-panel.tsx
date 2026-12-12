'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { splitGroundedAnswer, type ChatMessage, type Citation, type DocumentSummary } from '@virallens/shared';
import { api, ApiError, askStream, type LlmHealth } from '@/lib/api';
import { isSuperseded } from '@/lib/integrity';
import { AnswerIntegrity, IntegrityMark } from '@/components/integrity';

interface Props {
  conversationId: string | null;
  /** Which model answers, for the disclosure beside the composer. */
  llm: LlmHealth | null;
  /** Active, ready documents only — what retrieval can actually reach. */
  documents: DocumentSummary[];
  scope: string[];
  onConversationStarted: (id: string) => void;
  onAnswered: () => void;
  onOpenCitation: (citation: Citation) => void;
}

interface Draft {
  content: string;
  /** Every excerpt retrieved, so markers resolve while the answer streams. */
  sources: Citation[];
}

export function ChatPanel({
  conversationId,
  llm,
  documents,
  scope,
  onConversationStarted,
  onAnswered,
  onOpenCitation,
}: Props) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [question, setQuestion] = useState('');
  const [draft, setDraft] = useState<Draft | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const abortRef = useRef<AbortController | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (!conversationId) {
      setMessages([]);
      return;
    }
    let cancelled = false;
    api
      .getConversation(conversationId)
      .then(({ messages: loaded }) => {
        if (!cancelled) setMessages(loaded);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [conversationId]);

  // Stop an in-flight answer if the panel goes away mid-stream.
  useEffect(() => () => abortRef.current?.abort(), []);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages, draft]);

  const ask = useCallback(
    async (text: string) => {
      const trimmed = text.trim();
      if (trimmed.length === 0 || loading) return;

      setError(null);
      setQuestion('');
      setLoading(true);
      setDraft({ content: '', sources: [] });
      setMessages((current) => [
        ...current,
        {
          id: `pending-${Date.now()}`,
          conversationId: conversationId ?? '',
          role: 'user',
          content: trimmed,
          citations: [],
          unsupported: false,
          createdAt: new Date().toISOString(),
        },
      ]);

      const controller = new AbortController();
      abortRef.current = controller;

      try {
        for await (const event of askStream(
          {
            question: trimmed,
            ...(conversationId ? { conversationId } : {}),
            ...(scope.length > 0 ? { documentIds: scope } : {}),
          },
          controller.signal,
        )) {
          switch (event.type) {
            case 'conversation':
              if (!conversationId) onConversationStarted(event.conversationId);
              break;
            case 'sources':
              setDraft((current) => ({ content: current?.content ?? '', sources: event.citations }));
              break;
            case 'token':
              setDraft((current) => ({
                content: (current?.content ?? '') + event.text,
                sources: current?.sources ?? [],
              }));
              break;
            case 'done':
              setMessages((current) => [...current, event.message]);
              setDraft(null);
              onAnswered();
              break;
            case 'error':
              setError(event.message);
              setDraft(null);
              break;
          }
        }
      } catch (cause) {
        if (!controller.signal.aborted) {
          setError(cause instanceof ApiError ? cause.message : 'Could not reach the server');
        }
        // Also clear on abort: the indicator must not outlive a cancelled request.
        setDraft(null);
      } finally {
        setLoading(false);
        abortRef.current = null;
      }
    },
    [conversationId, loading, onAnswered, onConversationStarted, scope],
  );

  const hasDocuments = documents.length > 0;
  const scopeLabel =
    scope.length === 0
      ? `all ${documents.length} document${documents.length === 1 ? '' : 's'}`
      : `${scope.length} of ${documents.length} documents`;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="min-h-0 flex-1 overflow-y-auto scroll-slim px-4 py-6 sm:px-8">
        <div className="mx-auto max-w-3xl">
          {messages.length === 0 && !draft ? (
            <EmptyState documents={documents} onPick={(text) => void ask(text)} />
          ) : (
            <ul className="space-y-6">
              {messages.map((message) => (
                <li key={message.id}>
                  {message.role === 'user' ? (
                    <UserTurn content={message.content} />
                  ) : (
                    <AssistantTurn message={message} onOpenCitation={onOpenCitation} />
                  )}
                </li>
              ))}

              {draft ? (
                <li>
                  <StreamingTurn draft={draft} onOpenCitation={onOpenCitation} />
                </li>
              ) : null}
            </ul>
          )}

          {error ? (
            <p role="alert" className="mt-6 rounded-lg bg-danger/10 px-3 py-2 text-sm text-danger">
              {error}
            </p>
          ) : null}

          <div ref={bottomRef} />
        </div>
      </div>

      <div className="shrink-0 border-t border-line bg-surface px-4 py-3 sm:px-8">
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void ask(question);
          }}
          className="mx-auto max-w-3xl"
        >
          <div className="flex items-end gap-2 rounded-xl border border-line bg-canvas p-2 transition focus-within:border-accent">
            <textarea
              ref={inputRef}
              rows={1}
              value={question}
              disabled={!hasDocuments}
              onChange={(event) => setQuestion(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault();
                  void ask(question);
                }
              }}
              placeholder={
                hasDocuments
                  ? 'Ask a question about your documents…'
                  : 'Upload a document to start asking questions'
              }
              className="max-h-40 min-h-9 flex-1 resize-none bg-transparent px-2 py-1.5 text-sm outline-none placeholder:text-muted disabled:cursor-not-allowed"
            />
            <button
              type="submit"
              disabled={loading || !hasDocuments || question.trim().length === 0}
              className="grid size-9 shrink-0 place-items-center rounded-lg bg-accent text-white transition hover:opacity-90 disabled:opacity-40"
              aria-label="Send question"
            >
              {loading ? (
                <span className="size-3.5 animate-pulse-soft rounded-full bg-white" />
              ) : (
                <svg
                  viewBox="0 0 24 24"
                  className="size-4"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                >
                  <path d="M12 19V5m0 0-6 6m6-6 6 6" strokeLinecap="round" strokeLinejoin="round" />
                </svg>
              )}
            </button>
          </div>

          <p className="mt-2 text-[11px] text-muted">
            {hasDocuments
              ? `Searching ${scopeLabel}. Answers cite the page they came from; unsupported questions are declined.`
              : 'No readable documents yet.'}
          </p>
          {hasDocuments ? <ComposerDisclosure llm={llm} /> : null}
        </form>
      </div>
    </div>
  );
}

/**
 * One line, right where the question is sent. The sidebar note carries the
 * full explanation; this is the reminder at the moment it matters, so it stays
 * to a single sentence rather than repeating that text.
 */
function ComposerDisclosure({ llm }: { llm: LlmHealth | null }) {
  if (!llm) return null;

  if (llm.external) {
    return (
      <p className="mt-1 flex items-center gap-1.5 text-[11px] text-warn">
        <svg
          viewBox="0 0 24 24"
          className="size-3 shrink-0"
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
        <span>
          Matching excerpts are sent to {llm.provider === 'gemini' ? 'Google Gemini' : llm.provider}{' '}
          ({llm.model}) to write the answer.
        </span>
      </p>
    );
  }

  if (!llm.configured) return null;

  return (
    <p className="mt-1 text-[11px] text-muted">
      Answered on this machine by {llm.model}; nothing is sent anywhere.
    </p>
  );
}

function EmptyState({
  documents,
  onPick,
}: {
  documents: DocumentSummary[];
  onPick: (question: string) => void;
}) {
  const suggestions = documents
    .flatMap((document) =>
      document.suggestedQuestions.map((text) => ({ text, from: document.filename })),
    )
    .slice(0, 5);

  return (
    <div className="pt-6 sm:pt-12">
      <h1 className="text-2xl font-semibold tracking-tight">
        {documents.length === 0 ? 'Add a document to begin' : 'What do you need to know?'}
      </h1>
      <p className="mt-2 max-w-prose text-sm leading-relaxed text-muted">
        {documents.length === 0
          ? 'Upload a PDF, .txt or .md file from the library on the left. Once it has been read and indexed, you can ask questions about it.'
          : 'Ask in plain language. Every claim in an answer is marked with the excerpt it came from — click a marker to read the source.'}
      </p>

      {suggestions.length > 0 ? (
        <>
          <h2 className="mt-8 text-xs font-semibold uppercase tracking-wider text-muted">
            Suggested from your documents
          </h2>
          <ul className="mt-3 space-y-2">
            {suggestions.map((suggestion) => (
              <li key={`${suggestion.from}:${suggestion.text}`}>
                <button
                  type="button"
                  onClick={() => onPick(suggestion.text)}
                  className="w-full rounded-xl border border-line bg-surface px-3.5 py-2.5 text-left text-sm transition hover:border-accent hover:bg-accent-soft"
                >
                  {suggestion.text}
                  <span className="mt-0.5 block truncate text-[11px] text-muted">
                    {suggestion.from}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </div>
  );
}

const UserTurn = ({ content }: { content: string }) => (
  <div className="flex justify-end">
    <p className="max-w-[85%] whitespace-pre-wrap rounded-2xl rounded-br-md bg-accent px-3.5 py-2.5 text-sm leading-relaxed text-white">
      {content}
    </p>
  </div>
);

function AssistantTurn({
  message,
  onOpenCitation,
}: {
  message: ChatMessage;
  onOpenCitation: (citation: Citation) => void;
}) {
  return (
    <div
      className={`rounded-2xl rounded-bl-md border px-4 py-3 ${
        message.unsupported ? 'border-warn/40 bg-warn/5' : 'border-line bg-surface'
      }`}
    >
      {message.unsupported ? (
        <p className="mb-2 flex items-center gap-1.5 text-[11px] font-medium uppercase tracking-wider text-warn">
          <svg viewBox="0 0 24 24" className="size-3.5" fill="none" stroke="currentColor" strokeWidth="2.5">
            <path d="M12 9v4m0 4h.01M10.3 3.9 2.4 18a2 2 0 0 0 1.7 3h15.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0Z" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
          No grounded answer
        </p>
      ) : null}

      {message.unsupported ? (
        <AnswerText
          content={message.content}
          citations={message.citations}
          onOpenCitation={onOpenCitation}
        />
      ) : (
        <AnswerBody
          content={message.content}
          citations={message.citations}
          onOpenCitation={onOpenCitation}
        />
      )}

      {message.citations.length > 0 ? (
        <CitationList citations={message.citations} onOpenCitation={onOpenCitation} />
      ) : null}
    </div>
  );
}

/**
 * A normal answer stays a single block. When the model marks part of the
 * answer as unsupported, the supported text keeps its citations and the
 * missing part gets its own neutral section instead of the whole reply being
 * presented as ungrounded.
 */
function AnswerBody({
  content,
  citations,
  onOpenCitation,
}: {
  content: string;
  citations: Citation[];
  onOpenCitation: (citation: Citation) => void;
}) {
  const parts = splitGroundedAnswer(content);

  if (parts.unsupported === null || parts.supported.length === 0) {
    return <AnswerText content={content} citations={citations} onOpenCitation={onOpenCitation} />;
  }

  return (
    <div className="space-y-3">
      <section>
        <p className="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted">
          From your documents
        </p>
        <AnswerText
          content={parts.supported}
          citations={citations}
          onOpenCitation={onOpenCitation}
        />
      </section>
      <section className="rounded-xl border border-warn/30 bg-warn/5 px-3 py-2.5">
        <p className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-warn">
          Not found in your documents
        </p>
        <p className="whitespace-pre-wrap text-sm leading-relaxed text-muted">
          {parts.unsupported}
        </p>
      </section>
    </div>
  );
}

function TypingIndicator({ label }: { label: string }) {
  return (
    <div
      role="status"
      aria-live="polite"
      aria-label={`Assistant is responding: ${label}`}
      className="flex items-center gap-2 text-sm text-muted"
    >
      <span className="flex items-center gap-1" aria-hidden="true">
        <span
          className="animate-typing-dot size-1.5 rounded-full bg-muted"
          style={{ animationDelay: '0ms' }}
        />
        <span
          className="animate-typing-dot size-1.5 rounded-full bg-muted"
          style={{ animationDelay: '150ms' }}
        />
        <span
          className="animate-typing-dot size-1.5 rounded-full bg-muted"
          style={{ animationDelay: '300ms' }}
        />
      </span>
      <span aria-hidden="true">{label}</span>
    </div>
  );
}

function StreamingTurn({
  draft,
  onOpenCitation,
}: {
  draft: Draft;
  onOpenCitation: (citation: Citation) => void;
}) {
  return (
    <div className="rounded-2xl rounded-bl-md border border-line bg-surface px-4 py-3">
      {draft.content.length === 0 ? (
        <TypingIndicator
          label={
            draft.sources.length === 0
              ? 'Thinking…'
              : `Reading ${draft.sources.length} excerpt${draft.sources.length === 1 ? '' : 's'}…`
          }
        />
      ) : (
        <AnswerBody
          content={draft.content}
          citations={draft.sources}
          onOpenCitation={onOpenCitation}
        />
      )}
    </div>
  );
}

/**
 * Renders the answer with its `[n]` markers turned into buttons. The marker is
 * the whole point of the product, so it stays visible and clickable rather than
 * being stripped out or moved to a footnote.
 */
function AnswerText({
  content,
  citations,
  onOpenCitation,
}: {
  content: string;
  citations: Citation[];
  onOpenCitation: (citation: Citation) => void;
}) {
  const parts = content.split(/(\[\d{1,2}\])/g);

  return (
    <div className="whitespace-pre-wrap text-sm leading-relaxed">
      {parts.map((part, index) => {
        const match = /^\[(\d{1,2})\]$/.exec(part);
        if (!match) return <span key={index}>{part}</span>;

        const marker = Number(match[1]);
        const citation = citations.find((candidate) => candidate.marker === marker);
        if (!citation) {
          // The marker arrived before its source event, or points nowhere.
          return (
            <sup key={index} className="mx-0.5 text-[11px] text-muted">
              [{marker}]
            </sup>
          );
        }

        return (
          <button
            key={index}
            type="button"
            onClick={() => onOpenCitation(citation)}
            title={`${citation.documentFilename} · page ${citation.pageStart}`}
            className="mx-0.5 inline-flex min-w-5 items-center justify-center rounded bg-accent-soft px-1 align-super text-[11px] font-medium text-accent transition hover:opacity-80"
          >
            {marker}
          </button>
        );
      })}
    </div>
  );
}

function CitationList({
  citations,
  onOpenCitation,
}: {
  citations: Citation[];
  onOpenCitation: (citation: Citation) => void;
}) {
  return (
    <div className="mt-3 border-t border-line pt-2.5">
      <AnswerIntegrity citations={citations} />
      <p className="mt-1.5 text-[11px] font-semibold uppercase tracking-wider text-muted">
        Sources
      </p>
      <ul className="mt-1.5 flex flex-wrap gap-1.5">
        {citations.map((citation) => (
          <li key={citation.chunkId}>
            <button
              type="button"
              onClick={() => onOpenCitation(citation)}
              className="flex max-w-full items-center gap-1.5 rounded-lg border border-line px-2 py-1 text-[11px] transition hover:border-accent hover:bg-accent-soft"
            >
              <span className="grid size-4 shrink-0 place-items-center rounded bg-accent-soft font-medium text-accent">
                {citation.marker}
              </span>
              <span className="truncate">{citation.documentFilename}</span>
              <span className="shrink-0 text-muted">
                v{citation.documentVersion} · p{citation.pageStart}
                {citation.pageEnd !== citation.pageStart ? `–${citation.pageEnd}` : ''}
                {isSuperseded(citation.attestation) ? ' · older version' : ''}
              </span>
              <IntegrityMark attestation={citation.attestation} />
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
