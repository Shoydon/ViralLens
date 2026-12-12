# CLAUDE.md — AI development guide

This file is the operating guide for AI coding agents working on ViralLens. It describes the actual codebase, not an aspirational architecture. Read it before changing code, and prefer these instructions over generic conventions.

## 1. What this project is

ViralLens is a local-first “chat with your documents” application:

- Next.js + Tailwind frontend (`apps/web`)
- Express + TypeScript API (`apps/api`)
- Shared types and Zod schemas (`packages/shared`)
- SQLite (`better-sqlite3`) with FTS5 and optional `sqlite-vec`
- Local ONNX embeddings by default
- Ollama or Gemini for answer generation
- A cryptographic integrity/provenance layer and a signed audit log

The product promises grounded answers with page-level citations, per-user privacy, real version replacement and deletion, and tamper-evident provenance. Do not weaken those promises for convenience.

## 2. Architecture and directory conventions

```text
apps/api/src/
  app.ts                 Express app, middleware, route mounting, health
  server.ts              Startup: storage dir, audit key, LLM health, listen
  config.ts              Environment parsing and defaults
  auth/                  Argon2 hashing, signed cookie sessions, requireUser
  routes/                HTTP/SSE surface only; keep business logic out
  documents/             Document repository, versioning, ingestion commit/delete
  chat/                  Conversations repository, prompt, streaming answer
  ingest/                Extraction, chunking, embeddings, overview, queue
  retrieval/             Vector + FTS5 candidates, Reciprocal Rank Fusion
  crypto/                Pure hashing, Merkle, integrity, keys, audit, proofs
  db/                    Connection, schema, stepped migrations
  lib/                   LLM providers, vectors, errors, ids, async handler
apps/web/src/
  app/                   Next.js App Router entry and global styles
  components/            Auth, workspace, chat, library, source drawer, integrity
  lib/                   API client and pure integrity vocabulary
packages/shared/src/     Shared serialisable types and Zod schemas
```

Rules:

- Put shared request/response types and validation schemas in `packages/shared`, not duplicated in both apps.
- Keep route handlers thin: validate, call domain/repository functions, shape the response. Put reusable logic in the domain folder.
- The web app talks to `/api/*`; Next rewrites those requests to the API. Do not add direct cross-origin browser calls.
- Do not create nested project folders or a second app tree. Work inside the existing workspace.
- Preserve the existing module boundaries. In particular, `crypto/hash.ts`, `crypto/merkle.ts`, and `crypto/citation-proof.ts` are pure and must not start importing the database, filesystem, or Express.

## 3. Important commands

Run from the repository root:

```bash
npm install
npm run dev           # build shared, then API + web concurrently
npm run dev:api       # API only (tsx watch)
npm run dev:web       # Next.js only
npm run build         # shared + API tsc + Next.js production build
npm run start         # run both production builds
npm test              # shared build, then API and web Vitest suites
npm run typecheck     # shared build, then API and web TypeScript checks
npm run build:shared  # build packages/shared
```

Workspace-specific:

```bash
npm run test --workspace @virallens/api
npm run test --workspace @virallens/web
npm run typecheck --workspace @virallens/api
npm run typecheck --workspace @virallens/web
```

Before claiming a change is complete, run the checks that cover the area you touched. For broad changes run `npm test`, `npm run typecheck`, and `npm run build`. Report the actual result; never claim a check passed unless you ran it.

## 4. Coding conventions

- TypeScript everywhere. The API is ESM: relative imports use the `.js` suffix (for example `./hash.js`) even though the source is `.ts`. Follow that.
- The API imports shared code from `@virallens/shared`. The web app also aliases `@/*` to `apps/web/src/*`.
- API tsconfig is strict. Do not introduce `any` to silence errors. Narrow `unknown` explicitly.
- Use Zod schemas in `packages/shared` for request bodies and query parameters. Return `HttpError` helpers (`badRequest`, `unauthorized`, `notFound`, `conflict`) from routes.
- Wrap async route handlers with `asyncHandler` so rejections reach the error middleware.
- Repositories take `userId` as an explicit argument and filter by it in SQL. Never add a query that trusts a document/chunk/conversation id without also checking ownership.
- Wrap multi-step writes in `transact`/`db.transaction`. Audit appends must commit or roll back with the change they describe.
- Migrations are append-only. Never edit a migration that may have run. Add a new `MIGRATIONS` entry with a new version and one transaction. The baseline `SCHEMA_SQL` stays frozen.
- Use the existing design tokens (`text-muted`, `bg-surface`, `border-line`, `text-accent`, `text-warn`, `text-danger`, `text-ok`, `bg-accent-soft`) rather than hardcoded colours. Dark mode is driven by `prefers-color-scheme` in `globals.css`.
- Respect `prefers-reduced-motion` for new animations.
- The codebase uses explanatory comments around non-obvious security, cryptographic, and UX decisions. Preserve that style; do not add narration for self-evident code, and do not strip existing rationale.
- Do not add runtime dependencies without explicit approval. If a dependency is unavoidable, justify it and check the existing stack first.

## 5. Testing expectations

- Tests use Vitest, colocated as `*.test.ts` next to the code.
- API tests must not require network access, a real LLM, or a downloaded embedding model. Use the provided seams:
  - `setEmbeddingProvider()` with a deterministic stub;
  - mocked `fetch` for Ollama;
  - `vi.mock('@google/genai')` for Gemini;
  - temporary databases/directories and `waitForIdle()` for ingestion.
- Web tests currently cover pure library logic in a Node environment. There is no React Testing Library/jsdom setup; do not assume component-render tests exist.
- When changing security-sensitive logic, add tests for the failure case, not only the happy path. Examples already covered: tampered payloads, replayed proofs, cross-user access, deleted evidence, version reuse, malformed signatures, and truncated proof paths.
- Never weaken or delete an existing test to make a change pass. If behaviour intentionally changes, update the test and explain why.
- Run the relevant suite before reporting success.

## 6. Security requirements

- Never print, log, commit, or otherwise expose `.env` contents, API keys, session secrets, private keys, passwords, or document excerpts. Read configuration through `config.ts`.
- Do not log request bodies, questions, answers, or excerpts. The audit log deliberately records digests and counts, not content.
- Keep uploaded files in per-user directories with restrictive permissions (0700 directories, 0600 files). Do not serve arbitrary filesystem paths.
- Keep the accepted upload types and size limit enforced on the server; do not rely on the client.
- Keep the API key server-side. `GET /api/health` may expose provider/model/external/configured but never credentials.
- Preserve CORS restrictions to `WEB_ORIGIN` and the same-origin Next proxy.
- Do not add a chart/HTML injection surface for model output. Answers render as text with citation markers as buttons; do not introduce `dangerouslySetInnerHTML` for model content.
- Use constant-time comparison for hashes/signatures where the existing code does (`timingSafeEqual`).
- Do not bypass the audit log for document, ingest, delete, question, or conversation events.
- Do not add an LLM or embedding provider fallback. A misconfiguration must fail loudly, not silently send excerpts somewhere else.

## 7. Document privacy requirements

- Local by default: files, extracted text, chunks, and embeddings stay in local SQLite/storage. Setting `EMBEDDING_PROVIDER=voyage` or `LLM_PROVIDER=gemini` sends data off-machine; the UI must disclose that honestly.
- Derive UI disclosure from `GET /api/health` (`llm.external`, `llm.provider`, `llm.model`). Do not hardcode “local” or “private” claims.
- When an external LLM is selected, the composer and sidebar must state that matching excerpts are sent to that provider.
- Never put document text, questions, filenames, or excerpts into audit payloads. Use `queryCommitment` and `filenameCommitment`.
- Deletion must remove the file, chunks, embeddings, and FTS entries. Audit payloads for the deleted subject are redacted while hashes remain.
- Verification endpoints are owner-scoped. Another user’s chunk must be indistinguishable from a deleted one.

## 8. Cryptographic integrity limitations

This is the easiest area to overstate. Do not do so.

- A valid proof shows that an excerpt belongs to the **processed document**, at the recorded version and page range. It does not prove the original upload was authentic, that the document is truthful, or that the answer is correct.
- There is no blockchain anchoring and no external timestamp. Do not describe the system as “immutable” or “blockchain-backed”.
- A privileged database operator may be able to rewrite rows and recompute commitments.
- The Ed25519 signing-key holder may be able to rewrite audit history.
- The hash chain cannot detect tail truncation without an externally retained checkpoint. `verifyAuditChain()` reports this explicitly; keep that honesty.
- Legacy documents without integrity metadata are `unattested`, never “verified”.
- Stored citation attestations are historical. The UI must distinguish a stored attestation from a fresh verification, and deletion should surface as `evidence_deleted`, not tampering.
- Do not change domain tags in `crypto/hash.ts`, the leaf field set, Merkle promotion semantics, or root leaf-count binding without a migration/compatibility plan. These are pinned by tests.
- Keep `crypto/merkle.ts` promotion-based (never duplicate the last node) and keep the leaf count bound into the root.
- Keep accept/verify APIs returning outcomes rather than throwing on malformed input.

## 9. LLM provider rules

- Use the `LlmProvider` seam in `apps/api/src/lib/llm.ts`. Keep the grounding prompt, excerpt block, citation parsing, and SSE contract provider-agnostic.
- `LLM_PROVIDER` accepts `ollama`, `gemini`, or `none`. Build only the named provider.
- There is no fallback. Do not add “try Ollama, then Gemini” logic.
- Ollama: keep the local/privacy default, parse newline-delimited JSON safely across chunk boundaries, and produce actionable missing-daemon/model errors. No API key.
- Gemini: lazy-import the SDK only when selected, send the system prompt as `systemInstruction`, map assistant turns to `model`, drop leading assistant turns and empty messages, and never expose the key.
- Classify errors by HTTP status first, then message fallback. Keep 503/overload, 429/quota, 401/403/key, and 404/model distinct. Do not add automatic retries unless explicitly requested.
- Overview/suggested-question generation is best-effort; never fail an upload because of it.
- Do not claim Gemini is free. Pricing and data-use terms must be verified by the operator in Google AI Studio.
- When changing model defaults, update `config.ts`, `.env.example`, and the runtime `.env` together only when explicitly approved. Never print the key.

## 10. Change discipline

- Inspect first. Read the relevant files, migrations, tests, and package scripts before editing.
- Make the smallest change that solves the agreed problem. Do not refactor unrelated code, reformat files, rename symbols, or “clean up” while implementing a focused task.
- Do not change working functionality or public contracts unnecessarily. Backend API routes and SSE event shapes are stable; the web client depends on them.
- Do not add generated artifacts, reports, screenshots, or documentation files unless requested.
- If the requested change requires a broader architectural change, stop and explain before proceeding.
- Preserve existing user-facing wording about privacy, integrity, and limitations. It is deliberately cautious.

## 11. Git rules

- **Never commit, amend, push, tag, or create a PR without explicit user approval.**
- Do not create commits as checkpoints.
- Do not run destructive git commands or rewrite history.
- Before any approved commit, inspect `git status` and `git diff`, stage only intended files, and ensure no secrets or `.env` files are included.
- `apps/api/.env`, `data/`, `storage/`, `keys/`, `.cache/`, and local handover notes must not be committed.

## 12. Documentation and environment

- `.env.example` is the source of truth for supported environment variables. If you add or change a variable, update it there and keep `config.ts` in sync.
- Runtime environment is `apps/api/.env`; it is gitignored. Do not modify it unless the user explicitly asks, and never display its contents.
- Keep `README.md` accurate when behaviour, commands, endpoints, or limitations change.
- Do not include the local handover notes in the submission.
- Use relative repository paths in documentation, not local machine paths.

## 13. Verification checklist before reporting completion

1. Did you change only the approved scope?
2. Did you preserve SQL ownership filtering and audit atomicity?
3. Did you avoid exposing secrets, document text, or model output in logs?
4. Did you keep the integrity guarantees honestly worded?
5. Did you add or update tests where logic changed?
6. Did you run the relevant tests, typecheck, and build and report the real results?
7. Did you avoid commits, pushes, and unrelated file changes?
