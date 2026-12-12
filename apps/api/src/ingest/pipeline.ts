import fs from 'node:fs/promises';
import path from 'node:path';
import {
  commitIngestedDocument,
  failIngestAttempt,
  getDocument,
  getDocumentFile,
  setDocumentStatus,
} from '../documents/documents.repository.js';
import { computeDocumentIntegrity } from '../crypto/document-integrity.js';
import { sha256 } from '../crypto/hash.js';
import { chunkDocument, chunkerVersionFor, embeddingTextFor } from './chunker.js';
import { getEmbeddingProvider } from './embeddings.js';
import { generateOverview } from './overview.js';
import {
  extractPdf,
  extractPlainText,
  PDF_EXTRACTOR_VERSION,
  PLAIN_TEXT_EXTRACTOR_VERSION,
  type ExtractedPdf,
} from './pdf.js';

/**
 * Turns an uploaded file into searchable, committed chunks.
 *
 * The order matters. Everything that can fail — reading, extracting,
 * chunking, hashing, embedding, summarising — happens before anything is
 * written. The single write at the end commits the chunks, the integrity
 * metadata and the version switch together, so there is no window in which a
 * document is active without a commitment, or carries chunks from a half-
 * finished attempt.
 */
export async function ingestDocument(userId: string, documentId: string): Promise<void> {
  try {
    const document = getDocument(userId, documentId);
    if (!document) return;

    setDocumentStatus(userId, documentId, 'extracting');

    const file = getDocumentFile(userId, documentId);
    if (!file) throw new Error('Document file is missing from storage');

    const buffer = await fs.readFile(file.storagePath);

    // The stored digest was taken at upload. If the bytes on disk no longer
    // hash to it, the file changed underneath us and nothing downstream should
    // be trusted — least of all a commitment claiming to describe it.
    const fileSha256 = sha256(buffer);
    if (fileSha256 !== file.sha256) {
      throw new Error(
        'The stored file no longer matches the digest recorded at upload. It was modified or corrupted on disk.',
      );
    }

    const isPdf =
      path.extname(document.filename).toLowerCase() === '.pdf' ||
      file.mimeType === 'application/pdf';

    const extracted: ExtractedPdf = isPdf
      ? await extractPdf(new Uint8Array(buffer))
      : extractPlainText(buffer.toString('utf8'));

    const chunks = chunkDocument(extracted);
    if (chunks.length === 0) {
      // Nothing to commit to. Fail loudly and leave no partial rows behind.
      failIngestAttempt(
        userId,
        documentId,
        extracted.hasScannedPages
          ? 'No selectable text found. This looks like a scanned document; it needs OCR before it can be searched.'
          : 'No readable text found in this file.',
      );
      return;
    }

    const integrity = computeDocumentIntegrity({
      fileSha256,
      extractedText: extractedTextOf(extracted),
      chunks,
      extractorVersion: isPdf ? PDF_EXTRACTOR_VERSION : PLAIN_TEXT_EXTRACTOR_VERSION,
      chunkerVersion: chunkerVersionFor(),
    });

    setDocumentStatus(userId, documentId, 'embedding');
    const embeddings = await getEmbeddingProvider().embedDocuments(chunks.map(embeddingTextFor));

    const { overview, suggestedQuestions } = await generateOverview(document.filename, chunks);

    commitIngestedDocument(userId, documentId, {
      chunks,
      embeddings,
      integrity,
      pageCount: extracted.pageCount,
      hasScannedPages: extracted.hasScannedPages,
      overview,
      suggestedQuestions,
    });
  } catch (error) {
    // One transaction rolls the attempt back, records the failure and logs it,
    // so a retry starts clean and the previously active version keeps
    // answering. If even that fails, fall back to recording the status alone
    // rather than leaving the document stuck mid-processing.
    const reason = error instanceof Error ? error.message : 'Processing failed';
    try {
      failIngestAttempt(userId, documentId, reason);
    } catch {
      setDocumentStatus(userId, documentId, 'failed', reason);
    }
  }
}

/** What `text_sha256` commits to: the extraction, before chunking. */
export const extractedTextOf = (extracted: ExtractedPdf): string =>
  extracted.pages.map((page) => page.text).join('\n\n');
