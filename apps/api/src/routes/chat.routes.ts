import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { askSchema, type ChatStreamEvent } from '@virallens/shared';
import { requireUser, userIdOf } from '../auth/middleware.js';
import {
  addMessage,
  createConversation,
  deleteConversation,
  getConversation,
  listConversations,
  listMessages,
} from '../chat/conversations.repository.js';
import {
  buildCitations,
  isUnsupportedAnswer,
  splitGroundedAnswer,
  standaloneQuestion,
  streamAnswer,
  toCitation,
  UNSUPPORTED_PREFIX,
  type AttestationLookup,
} from '../chat/answer.js';
import { attestChunks } from '../crypto/provenance.js';
import { appendAuditEntry, AUDIT_EVENTS } from '../crypto/audit.js';
import { queryCommitment } from '../crypto/hash.js';
import { transact } from '../db/index.js';
import { isLlmConfigured } from '../lib/llm.js';
import { asyncHandler } from '../lib/async-handler.js';
import { badRequest, notFound } from '../lib/errors.js';
import { startSseHeartbeat } from '../lib/sse-heartbeat.js';
import { searchChunks } from '../retrieval/search.js';

export const chatRouter = Router();
chatRouter.use(requireUser);

const askLimiter = rateLimit({ windowMs: 60_000, limit: 20, standardHeaders: true, legacyHeaders: false });

chatRouter.get('/conversations', (req, res) => {
  res.json({ conversations: listConversations(userIdOf(req)) });
});

chatRouter.get('/conversations/:id', (req, res) => {
  const userId = userIdOf(req);
  const conversation = getConversation(userId, req.params.id as string);
  if (!conversation) throw notFound('Conversation not found');
  res.json({ conversation, messages: listMessages(userId, conversation.id) });
});

chatRouter.delete('/conversations/:id', (req, res) => {
  const userId = userIdOf(req);
  const conversationId = req.params.id as string;

  const deleted = transact(() => {
    const messageCount = listMessages(userId, conversationId).length;
    if (!deleteConversation(userId, conversationId)) return false;
    appendAuditEntry({
      userId,
      eventType: AUDIT_EVENTS.ConversationDeleted,
      subjectId: conversationId,
      payload: { messageCount },
    });
    return true;
  });

  if (!deleted) throw notFound('Conversation not found');
  res.status(204).end();
});

chatRouter.post(
  '/ask',
  askLimiter,
  asyncHandler(async (req, res) => {
    const userId = userIdOf(req);
    const parsed = askSchema.safeParse(req.body);
    if (!parsed.success) throw badRequest(parsed.error.issues[0]?.message ?? 'Invalid question');
    if (!(await isLlmConfigured())) {
      throw badRequest(
        'No language model is configured on the server, so answers are unavailable. Set LLM_PROVIDER in .env.',
      );
    }

    const { question, documentIds } = parsed.data;

    let conversation = parsed.data.conversationId
      ? getConversation(userId, parsed.data.conversationId)
      : null;
    if (parsed.data.conversationId && !conversation) throw notFound('Conversation not found');
    const isNew = !conversation;
    if (!conversation) conversation = createConversation(userId, question);

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'private, no-store, no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    const send = (event: ChatStreamEvent): void => {
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    };

    send({ type: 'conversation', conversationId: conversation.id, title: conversation.title });

    const history = listMessages(userId, conversation.id).map((message) => ({
      role: message.role,
      content: message.content,
    }));

    addMessage({ userId, conversationId: conversation.id, role: 'user', content: question });

    const stopHeartbeat = startSseHeartbeat(res);
    try {
      const searchQuery = isNew ? question : await standaloneQuestion(question, history);
      const chunks = await searchChunks(userId, searchQuery, { documentIds, limit: 8 });

      if (chunks.length === 0) {
        const content = `${UNSUPPORTED_PREFIX}. Nothing in your uploaded documents matched this question. Try rephrasing it, or upload the document that covers it.`;
        const message = transact(() => {
          const stored = addMessage({
            userId,
            conversationId: conversation.id,
            role: 'assistant',
            content,
            unsupported: true,
          });
          recordQuestion(userId, conversation.id, question, documentIds, []);
          return stored;
        });
        send({ type: 'token', text: content });
        send({ type: 'done', message });
        res.end();
        return;
      }

      // Attest every retrieved excerpt, before a single token is generated.
      // The model cannot create, alter or validate any of this; it can only
      // choose which of these already-proved excerpts to cite.
      const attestations: AttestationLookup = new Map(
        [...attestChunks(userId, chunks.map((chunk) => chunk.chunkId))].map(([chunkId, result]) => [
          chunkId,
          { attestation: result.attestation, binding: result.binding ?? undefined },
        ]),
      );

      send({
        type: 'sources',
        citations: chunks.map((chunk, index) => toCitation(chunk, index + 1, attestations)),
      });

      const answer = await streamAnswer({
        question,
        chunks,
        history,
        onToken: (text) => send({ type: 'token', text }),
      });

      // Unsupported text is not evidence. Build citations from the supported
      // segment only, so a marker in the refusal paragraph cannot create a
      // citation for a claim the documents do not back.
      const { supported } = splitGroundedAnswer(answer);
      const citations = buildCitations(supported, chunks, attestations);
      const message = transact(() => {
        const stored = addMessage({
          userId,
          conversationId: conversation.id,
          role: 'assistant',
          content: answer,
          citations,
          unsupported: isUnsupportedAnswer(answer, citations),
        });
        recordQuestion(
          userId,
          conversation.id,
          question,
          documentIds,
          citations.map((citation) => citation.chunkId),
        );
        return stored;
      });
      send({ type: 'done', message });
      res.end();
    } catch (error) {
      send({
        type: 'error',
        message: error instanceof Error ? error.message : 'Something went wrong generating an answer',
      });
      res.end();
    } finally {
      stopHeartbeat();
    }
  }),
);

/**
 * Logs that a question was answered, without logging the question, the answer,
 * or any excerpt. The chain records a commitment to the question text and which
 * chunks were cited — enough to show later what an answer rested on, with
 * nothing that can be mined for what someone wanted to know.
 */
function recordQuestion(
  userId: string,
  conversationId: string,
  question: string,
  documentIds: string[] | undefined,
  citedChunkIds: string[],
): void {
  appendAuditEntry({
    userId,
    eventType: AUDIT_EVENTS.QuestionAsked,
    subjectId: conversationId,
    payload: {
      queryCommitment: queryCommitment(question),
      scopedDocumentCount: documentIds?.length ?? 0,
      citedChunkIds,
    },
  });
}
