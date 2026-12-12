import express, { type NextFunction, type Request, type Response } from 'express';
import cookieParser from 'cookie-parser';
import { MAX_UPLOAD_BYTES } from '@virallens/shared';
import { config } from './config.js';
import { getDb, vectorExtensionLoaded } from './db/index.js';
import { asyncHandler } from './lib/async-handler.js';
import { HttpError } from './lib/errors.js';
import { describeLlm } from './lib/llm.js';
import { auditRouter } from './routes/audit.routes.js';
import { authRouter } from './routes/auth.routes.js';
import { chatRouter } from './routes/chat.routes.js';
import { documentsRouter } from './routes/documents.routes.js';
import { verifyRouter } from './routes/verify.routes.js';

export function createApp() {
  getDb();
  const app = express();

  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  // All API responses are user-scoped or live state. Never let a shared
  // cache — including Vercel's external-rewrite cache — store them.
  app.use('/api', (_req, res, next) => {
    res.setHeader('Cache-Control', 'private, no-store');
    next();
  });

  // Browser talks to the API from the Next.js origin only, with cookies.
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin === config.webOrigin) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
      res.setHeader('Access-Control-Allow-Methods', 'GET,POST,DELETE,OPTIONS');
      res.setHeader('Vary', 'Origin');
    }
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  app.use(cookieParser());
  app.use(express.json({ limit: '1mb' }));

  app.get(
    '/api/health',
    asyncHandler(async (_req, res) => {
      const llm = await describeLlm();
      res.json({
        ok: true,
        vectorExtension: vectorExtensionLoaded ? 'sqlite-vec' : 'js-fallback',
        embeddingProvider: config.embeddingProvider,
        answersEnabled: llm.configured,
        llm,
      });
    }),
  );

  app.use('/api/auth', authRouter);
  app.use('/api/documents', documentsRouter);
  app.use('/api/chat', chatRouter);
  // Provenance surface: the signed audit chain and fresh citation verification.
  // Both routers are owner-scoped behind requireUser.
  app.use('/api/audit', auditRouter);
  app.use('/api/verify', verifyRouter);

  app.use((_req, res) => {
    res.status(404).json({ error: 'Not found' });
  });

  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof HttpError) {
      res.status(error.status).json({ error: error.message, details: error.details });
      return;
    }
    if (typeof error === 'object' && error && (error as { code?: string }).code === 'LIMIT_FILE_SIZE') {
      res
        .status(413)
        .json({ error: `Files must be ${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)} MB or smaller` });
      return;
    }
    console.error('[api] unhandled error', error);
    res.status(500).json({ error: 'Something went wrong' });
  });

  return app;
}
