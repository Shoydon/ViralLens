import { getDb, vectorExtensionLoaded } from '../db/index.js';
import { getEmbeddingProvider } from '../ingest/embeddings.js';
import { cosineSimilarity, decodeVector, encodeVector } from '../lib/vectors.js';

export interface RetrievedChunk {
  chunkId: string;
  documentId: string;
  documentFilename: string;
  documentVersion: number;
  familyName: string;
  pageStart: number;
  pageEnd: number;
  heading: string | null;
  content: string;
  vectorRank: number | null;
  keywordRank: number | null;
  score: number;
}

interface CandidateRow {
  chunk_id: string;
  document_id: string;
  filename: string;
  version: number;
  family_name: string;
  page_start: number;
  page_end: number;
  heading: string | null;
  content: string;
  embedding?: Buffer | null;
  distance?: number;
  rank?: number;
}

/**
 * Retrieval always filters on `user_id` AND `is_active`, in SQL, before any
 * scoring. That single predicate is what enforces both privacy (never another
 * user's chunk) and versioning (never a superseded version's chunk).
 */
const SCOPE = /* sql */ `
  c.user_id = @userId
  AND d.is_active = 1
  AND d.status = 'ready'
`;

const documentFilter = (documentIds: string[] | undefined): string =>
  documentIds && documentIds.length > 0
    ? ` AND d.id IN (${documentIds.map((_, i) => `@doc${i}`).join(', ')})`
    : '';

const documentParams = (documentIds: string[] | undefined): Record<string, string> =>
  Object.fromEntries((documentIds ?? []).map((id, i) => [`doc${i}`, id]));

function vectorCandidates(
  userId: string,
  queryVector: number[],
  limit: number,
  documentIds?: string[],
): CandidateRow[] {
  const db = getDb();
  const base = /* sql */ `
    SELECT c.id AS chunk_id, c.document_id, d.filename, d.version, f.name AS family_name,
           c.page_start, c.page_end, c.heading, c.content`;
  const from = /* sql */ `
      FROM chunks c
      JOIN documents d ON d.id = c.document_id
      JOIN document_families f ON f.id = d.family_id
     WHERE ${SCOPE} AND c.embedding IS NOT NULL${documentFilter(documentIds)}`;

  if (vectorExtensionLoaded) {
    const rows = db
      .prepare(
        `${base}, vec_distance_cosine(c.embedding, @query) AS distance
         ${from}
         ORDER BY distance ASC
         LIMIT @limit`,
      )
      .all({
        userId,
        query: encodeVector(queryVector),
        limit,
        ...documentParams(documentIds),
      }) as CandidateRow[];
    return rows;
  }

  // Fallback: score in JS. Fine at local-library scale.
  const rows = db
    .prepare(`${base}, c.embedding ${from}`)
    .all({ userId, ...documentParams(documentIds) }) as CandidateRow[];
  const target = Float32Array.from(queryVector);
  return rows
    .map((row) => ({
      ...row,
      distance: row.embedding ? 1 - cosineSimilarity(decodeVector(row.embedding), target) : 2,
    }))
    .sort((a, b) => (a.distance ?? 2) - (b.distance ?? 2))
    .slice(0, limit);
}

/** FTS5 needs its own escaping; quote every term and OR them together. */
export function toFtsQuery(question: string): string {
  const terms = question
    .toLowerCase()
    .replace(/[^a-z0-9\s.\-/]/g, ' ')
    .split(/\s+/)
    .filter((term) => term.length > 2 && !STOP_WORDS.has(term))
    .slice(0, 24);
  if (terms.length === 0) return '';
  return terms.map((term) => `"${term.replace(/"/g, '')}"`).join(' OR ');
}

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'are', 'but', 'not', 'you', 'all', 'can', 'her', 'was', 'one', 'our',
  'out', 'day', 'get', 'has', 'him', 'his', 'how', 'its', 'new', 'now', 'old', 'see', 'two',
  'who', 'did', 'does', 'what', 'when', 'where', 'which', 'with', 'this', 'that', 'from',
  'have', 'about', 'into', 'there', 'their', 'would', 'should', 'could', 'been', 'were',
]);

function keywordCandidates(
  userId: string,
  question: string,
  limit: number,
  documentIds?: string[],
): CandidateRow[] {
  const match = toFtsQuery(question);
  if (!match) return [];
  try {
    return getDb()
      .prepare(
        /* sql */ `
        SELECT c.id AS chunk_id, c.document_id, d.filename, d.version, f.name AS family_name,
               c.page_start, c.page_end, c.heading, c.content, bm25(chunks_fts) AS rank
          FROM chunks_fts
          JOIN chunks c ON c.rowid = chunks_fts.rowid
          JOIN documents d ON d.id = c.document_id
          JOIN document_families f ON f.id = d.family_id
         WHERE chunks_fts MATCH @match AND ${SCOPE}${documentFilter(documentIds)}
         ORDER BY rank ASC
         LIMIT @limit`,
      )
      .all({ userId, match, limit, ...documentParams(documentIds) }) as CandidateRow[];
  } catch {
    return [];
  }
}

const RRF_K = 60;

/**
 * Reciprocal rank fusion. Combining ranks rather than raw scores means we do
 * not have to calibrate cosine distance against BM25, which are not on
 * comparable scales.
 */
export function fuse(
  vector: CandidateRow[],
  keyword: CandidateRow[],
): RetrievedChunk[] {
  const byId = new Map<string, RetrievedChunk>();

  const upsert = (row: CandidateRow, rank: number, kind: 'vector' | 'keyword'): void => {
    const existing = byId.get(row.chunk_id);
    const contribution = 1 / (RRF_K + rank);
    if (existing) {
      existing.score += contribution;
      if (kind === 'vector') existing.vectorRank = rank;
      else existing.keywordRank = rank;
      return;
    }
    byId.set(row.chunk_id, {
      chunkId: row.chunk_id,
      documentId: row.document_id,
      documentFilename: row.filename,
      documentVersion: row.version,
      familyName: row.family_name,
      pageStart: row.page_start,
      pageEnd: row.page_end,
      heading: row.heading,
      content: row.content,
      vectorRank: kind === 'vector' ? rank : null,
      keywordRank: kind === 'keyword' ? rank : null,
      score: contribution,
    });
  };

  vector.forEach((row, index) => upsert(row, index + 1, 'vector'));
  keyword.forEach((row, index) => upsert(row, index + 1, 'keyword'));

  return [...byId.values()].sort((a, b) => b.score - a.score);
}

export interface SearchOptions {
  documentIds?: string[];
  candidateLimit?: number;
  limit?: number;
}

export async function searchChunks(
  userId: string,
  question: string,
  options: SearchOptions = {},
): Promise<RetrievedChunk[]> {
  const candidateLimit = options.candidateLimit ?? 24;
  const limit = options.limit ?? 8;

  const queryVector = await getEmbeddingProvider().embedQuery(question);
  const vector = vectorCandidates(userId, queryVector, candidateLimit, options.documentIds);
  const keyword = keywordCandidates(userId, question, candidateLimit, options.documentIds);

  return fuse(vector, keyword).slice(0, limit);
}
