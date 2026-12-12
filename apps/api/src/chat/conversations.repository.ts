import type { ChatMessage, Citation, Conversation, MessageRole } from '@virallens/shared';
import { getDb } from '../db/index.js';
import { newId, nowIso } from '../lib/ids.js';

interface ConversationRow {
  id: string;
  user_id: string;
  title: string;
  created_at: string;
  updated_at: string;
}

interface MessageRow {
  id: string;
  conversation_id: string;
  user_id: string;
  role: MessageRole;
  content: string;
  citations: string;
  unsupported: number;
  created_at: string;
}

const toConversation = (row: ConversationRow): Conversation => ({
  id: row.id,
  title: row.title,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const toMessage = (row: MessageRow): ChatMessage => ({
  id: row.id,
  conversationId: row.conversation_id,
  role: row.role,
  content: row.content,
  citations: JSON.parse(row.citations) as Citation[],
  unsupported: row.unsupported === 1,
  createdAt: row.created_at,
});

export function createConversation(userId: string, title: string): Conversation {
  const row: ConversationRow = {
    id: newId(),
    user_id: userId,
    title: title.slice(0, 120),
    created_at: nowIso(),
    updated_at: nowIso(),
  };
  getDb()
    .prepare(
      'INSERT INTO conversations (id, user_id, title, created_at, updated_at) VALUES (@id, @user_id, @title, @created_at, @updated_at)',
    )
    .run(row);
  return toConversation(row);
}

export const listConversations = (userId: string): Conversation[] =>
  (
    getDb()
      .prepare('SELECT * FROM conversations WHERE user_id = ? ORDER BY updated_at DESC')
      .all(userId) as ConversationRow[]
  ).map(toConversation);

export function getConversation(userId: string, id: string): Conversation | null {
  const row = getDb()
    .prepare('SELECT * FROM conversations WHERE user_id = ? AND id = ?')
    .get(userId, id) as ConversationRow | undefined;
  return row ? toConversation(row) : null;
}

export const listMessages = (userId: string, conversationId: string): ChatMessage[] =>
  (
    getDb()
      .prepare(
        'SELECT * FROM messages WHERE user_id = ? AND conversation_id = ? ORDER BY created_at ASC',
      )
      .all(userId, conversationId) as MessageRow[]
  ).map(toMessage);

export interface AddMessageInput {
  userId: string;
  conversationId: string;
  role: MessageRole;
  content: string;
  citations?: Citation[];
  unsupported?: boolean;
}

export function addMessage(input: AddMessageInput): ChatMessage {
  const row: MessageRow = {
    id: newId(),
    conversation_id: input.conversationId,
    user_id: input.userId,
    role: input.role,
    content: input.content,
    citations: JSON.stringify(input.citations ?? []),
    unsupported: input.unsupported ? 1 : 0,
    created_at: nowIso(),
  };
  const db = getDb();
  db.prepare(
    `INSERT INTO messages (id, conversation_id, user_id, role, content, citations, unsupported, created_at)
     VALUES (@id, @conversation_id, @user_id, @role, @content, @citations, @unsupported, @created_at)`,
  ).run(row);
  db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ? AND user_id = ?').run(
    row.created_at,
    input.conversationId,
    input.userId,
  );
  return toMessage(row);
}

export function deleteConversation(userId: string, id: string): boolean {
  const result = getDb()
    .prepare('DELETE FROM conversations WHERE id = ? AND user_id = ?')
    .run(id, userId);
  return result.changes > 0;
}
