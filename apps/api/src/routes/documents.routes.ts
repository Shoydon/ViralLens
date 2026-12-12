import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Router } from 'express';
import multer from 'multer';
import { MAX_UPLOAD_BYTES, uploadQuerySchema } from '@virallens/shared';
import { requireUser, userIdOf } from '../auth/middleware.js';
import { config } from '../config.js';
import {
  createDocument,
  deleteDocument,
  findDocumentBySha,
  findFamilyByName,
  getDocument,
  getDocumentFile,
  listDocuments,
} from '../documents/documents.repository.js';
import { enqueueIngest } from '../ingest/queue.js';
import { asyncHandler } from '../lib/async-handler.js';
import { badRequest, conflict, notFound, serviceUnavailable } from '../lib/errors.js';

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 },
});

const ACCEPTED = new Map<string, string>([
  ['.pdf', 'application/pdf'],
  ['.txt', 'text/plain'],
  ['.md', 'text/markdown'],
]);

export const documentsRouter = Router();
documentsRouter.use(requireUser);

documentsRouter.get('/', (req, res) => {
  res.json({ documents: listDocuments(userIdOf(req)) });
});

documentsRouter.post(
  '/',
  upload.single('file'),
  asyncHandler(async (req, res) => {
    const userId = userIdOf(req);
    const file = req.file;
    if (!file) throw badRequest('Attach a file to upload');

    const extension = path.extname(file.originalname).toLowerCase();
    const mimeType = ACCEPTED.get(extension);
    if (!mimeType) throw badRequest('Only PDF, .txt and .md files are supported');

    const parsedQuery = uploadQuerySchema.safeParse(req.query);
    if (!parsedQuery.success) throw badRequest('Invalid upload target');

    const sha256 = crypto.createHash('sha256').update(file.buffer).digest('hex');
    const duplicate = findDocumentBySha(userId, sha256);
    if (duplicate) {
      throw conflict(
        `You already uploaded this exact file as "${duplicate.filename}" (version ${duplicate.version}).`,
      );
    }

    // Same filename means "newer version of the same document" unless told otherwise.
    const familyName = path.basename(file.originalname, extension).trim() || file.originalname;
    const familyId = parsedQuery.data.familyId ?? findFamilyByName(userId, familyName)?.id;

    const userDir = path.join(config.storageDir, userId);
    fs.mkdirSync(userDir, { recursive: true, mode: 0o700 });
    const storagePath = path.join(userDir, `${crypto.randomUUID()}${extension}`);
    fs.writeFileSync(storagePath, file.buffer, { mode: 0o600 });

    let document;
    try {
      document = createDocument({
        userId,
        familyId,
        familyName,
        filename: file.originalname,
        mimeType,
        byteSize: file.size,
        sha256,
        storagePath,
      });
    } catch (error) {
      fs.rmSync(storagePath, { force: true });
      throw error;
    }

    if (!enqueueIngest(userId, document.id)) {
      // Shutdown won the race after the row was created. Remove the row and
      // its file so the 503 does not leave a queued document behind or block
      // a retry through the duplicate-digest check.
      try {
        deleteDocument(userId, document.id);
      } finally {
        fs.rmSync(storagePath, { force: true });
      }
      throw serviceUnavailable('The server is shutting down. Retry the upload.');
    }

    res.status(202).json({ document });
  }),
);

documentsRouter.get('/:id', (req, res) => {
  const document = getDocument(userIdOf(req), req.params.id as string);
  if (!document) throw notFound('Document not found');
  res.json({ document });
});

/** Streams the original file back so citations can open the real page. */
documentsRouter.get('/:id/file', (req, res) => {
  const file = getDocumentFile(userIdOf(req), req.params.id as string);
  if (!file || !fs.existsSync(file.storagePath)) throw notFound('Document not found');
  res.setHeader('Content-Type', file.mimeType);
  res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(file.filename)}"`);
  res.setHeader('Cache-Control', 'private, no-store');
  fs.createReadStream(file.storagePath).pipe(res);
});

documentsRouter.delete('/:id', (req, res) => {
  const deleted = deleteDocument(userIdOf(req), req.params.id as string);
  if (!deleted) throw notFound('Document not found');
  res.status(204).end();
});
