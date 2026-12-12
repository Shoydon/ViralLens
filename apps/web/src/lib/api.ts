'use client';

import type {
  ChatMessage,
  ChatStreamEvent,
  CitationProofResponse,
  Conversation,
  DocumentSummary,
  PublicUser,
} from '@virallens/shared';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/**
 * The server's own message when it sends one, and a specific message for 429.
 *
 * The ask endpoint's rate limiter replies in plain text rather than JSON, so
 * there is no `error` field to show; without this, hitting the limit would
 * read as "could not reach the answer service" — a server fault rather than
 * the caller being asked to slow down.
 */
function messageFor(status: number, serverMessage: string | undefined, fallback: string): string {
  if (serverMessage) return serverMessage;
  if (status === 429) return 'Too many requests in a short time. Wait a moment and try again.';
  return fallback;
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(path, {
    credentials: 'same-origin',
    ...init,
    headers:
      init.body instanceof FormData
        ? init.headers
        : { 'Content-Type': 'application/json', ...init.headers },
  });

  if (response.status === 204) return undefined as T;

  const payload = (await response.json().catch(() => ({}))) as { error?: string };
  if (!response.ok) {
    throw new ApiError(
      response.status,
      messageFor(response.status, payload.error, 'Something went wrong'),
    );
  }
  return payload as T;
}

/**
 * What `/api/health` reports about the model writing the answers. Deliberately
 * carries no credentials — only which provider is in use and whether it is
 * external, which is what the disclosure is built from.
 */
export interface LlmHealth {
  provider: 'ollama' | 'gemini' | 'none';
  model: string;
  /** True when retrieved excerpts leave this machine. */
  external: boolean;
  configured: boolean;
}

export const api = {
  health: () =>
    request<{ ok: boolean; embeddingProvider: string; answersEnabled: boolean; llm: LlmHealth }>(
      '/api/health',
    ),

  me: () => request<{ user: PublicUser }>('/api/auth/me'),
  signup: (email: string, password: string) =>
    request<{ user: PublicUser }>('/api/auth/signup', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    }),
  login: (email: string, password: string) =>
    request<{ user: PublicUser }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    }),
  logout: () => request<void>('/api/auth/logout', { method: 'POST' }),

  listDocuments: () => request<{ documents: DocumentSummary[] }>('/api/documents'),
  uploadDocument: (file: File, familyId?: string) => {
    const body = new FormData();
    body.append('file', file);
    const query = familyId ? `?familyId=${encodeURIComponent(familyId)}` : '';
    return request<{ document: DocumentSummary }>(`/api/documents${query}`, {
      method: 'POST',
      body,
    });
  },
  deleteDocument: (id: string) => request<void>(`/api/documents/${id}`, { method: 'DELETE' }),

  /**
   * Re-checks one citation against the database as it stands now.
   *
   * `includeLeaf` is omitted from the body entirely unless the caller opts in,
   * so the excerpt text is never requested by accident.
   */
  verifyCitation: (chunkId: string, includeLeaf = false) =>
    request<CitationProofResponse>('/api/verify/citation', {
      method: 'POST',
      body: JSON.stringify(includeLeaf ? { chunkId, includeLeaf: true } : { chunkId }),
    }),

  listConversations: () => request<{ conversations: Conversation[] }>('/api/chat/conversations'),
  getConversation: (id: string) =>
    request<{ conversation: Conversation; messages: ChatMessage[] }>(
      `/api/chat/conversations/${id}`,
    ),
  deleteConversation: (id: string) =>
    request<void>(`/api/chat/conversations/${id}`, { method: 'DELETE' }),
};

export interface AskInput {
  question: string;
  conversationId?: string;
  documentIds?: string[];
}

/**
 * The answer arrives as server-sent events over a POST body, so EventSource
 * (GET only) is not an option — we read the response stream directly.
 */
export async function* askStream(
  input: AskInput,
  signal?: AbortSignal,
): AsyncGenerator<ChatStreamEvent> {
  const response = await fetch('/api/chat/ask', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
    signal,
  });

  if (!response.ok || !response.body) {
    const payload = (await response.json().catch(() => ({}))) as { error?: string };
    throw new ApiError(
      response.status,
      messageFor(response.status, payload.error, 'Could not reach the answer service'),
    );
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let boundary = buffer.indexOf('\n\n');
    while (boundary !== -1) {
      const frame = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      const line = frame.split('\n').find((part) => part.startsWith('data: '));
      if (line) {
        try {
          yield JSON.parse(line.slice(6)) as ChatStreamEvent;
        } catch {
          // Ignore malformed frames rather than killing the stream.
        }
      }
      boundary = buffer.indexOf('\n\n');
    }
  }
}
