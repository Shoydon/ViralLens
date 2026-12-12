# ViralLens

ViralLens is a local-first **“chat with your documents”** application. A user signs up, uploads their own PDF, Markdown, or plain-text files, and asks questions in plain language. Answers are generated from retrieved excerpts only, every factual claim carries a citation marker, and each citation can be traced back to the page it came from.

The project also implements a cryptographic integrity and provenance layer: document fingerprints, Merkle inclusion proofs for cited chunks, and an Ed25519-signed, hash-chained audit log. It deliberately does **not** publish document hashes on a blockchain; the reasoning is covered under [Technical decision to defend](#technical-decision-to-defend-cryptographic-provenance-without-a-blockchain).

> This is a take-home implementation, not a production-hardened service. [Known limitations](#known-limitations) and [features intentionally omitted or incomplete](#features-intentionally-omitted-or-incomplete) are documented explicitly rather than implied away.

## Contents

- [Key features](#key-features)
- [Technology stack](#technology-stack)
- [Architecture](#architecture)
- [Local setup](#local-setup)
- [Configuration](#configuration)
- [Running the application](#running-the-application)
- [Verification commands](#verification-commands)
- [Authentication and upload workflow](#authentication-and-upload-workflow)
- [RAG pipeline and citations](#rag-pipeline-and-citations)
- [Versioning and deletion](#versioning-and-deletion)
- [Cryptographic integrity and provenance](#cryptographic-integrity-and-provenance)
- [Audit logging and citation verification](#audit-logging-and-citation-verification)
- [LLM provider configuration](#llm-provider-configuration)
- [Privacy implications](#privacy-implications)
- [Security considerations](#security-considerations)
- [Design decisions and tradeoffs](#design-decisions-and-tradeoffs)
- [AI setup](#ai-setup)
- [AI-assisted development: a mistake that was caught](#ai-assisted-development-a-mistake-that-was-caught)
- [Technical decision to defend](#technical-decision-to-defend-cryptographic-provenance-without-a-blockchain)
- [Features intentionally omitted or incomplete](#features-intentionally-omitted-or-incomplete)
- [Known limitations](#known-limitations)
- [Repository layout](#repository-layout)

## Key features

- **Accounts and isolation** — email/password signup and login, Argon2id password hashing, signed HttpOnly session cookies, and per-user SQL scoping for every document, chunk, conversation, audit entry, and verification request.
- **Document upload** — drag-and-drop or file picker, PDF/TXT/MD up to 40 MB, background ingestion with visible status, and extraction warnings for scanned pages.
- **Hybrid RAG** — local ONNX embeddings plus SQLite FTS5 keyword search, fused with Reciprocal Rank Fusion. Retrieval only ever sees the current user’s active, `ready` documents.
- **Grounded answers** — a strict prompt permits only the supplied excerpts and requires `[n]` markers on factual claims. If nothing is retrieved, the assistant refuses instead of guessing.
- **Citations and source inspection** — citation chips open a source drawer with the exact excerpt, page range, document version, a link to the original file, and integrity details.
- **Document versioning** — uploading a file with the same base name creates a new version. The new version only becomes active after a successful ingest; the previous version keeps answering until then.
- **Real deletion** — rows, chunks, embeddings, the FTS index entry, and the stored file are removed. If the active version is deleted, the newest remaining ready version is promoted.
- **Cryptographic provenance** — SHA-256 file fingerprints re-checked before ingestion, a Merkle tree over chunk leaves, stored roots/commitments, and replayable inclusion proofs for citations.
- **Tamper-evident audit log** — a per-user hash chain signed with Ed25519. Payloads can be redacted on deletion without breaking chain verification.
- **Provider abstraction** — Ollama (local, default) or Google Gemini (external, optional). There is no silent fallback between providers, and the UI discloses which one is in use.
- **Streaming UI** — server-sent events for tokens, citations, completion, and errors, with an immediate “Thinking…” indicator and cancellation on unmount.
- **Tests** — Vitest suites cover hashing, Merkle proofs, integrity, audit tampering, citation proofs, ingestion, retrieval, document isolation, LLM transports, and the web integrity vocabulary.

## Technology stack

| Layer | Choice |
| --- | --- |
| Language | TypeScript throughout |
| Frontend | Next.js 15 (App Router), React 19, Tailwind CSS 4 |
| Backend | Node.js, Express 4 |
| Database | SQLite via `better-sqlite3`, WAL mode, FTS5, optional `sqlite-vec` |
| Embeddings | `@huggingface/transformers` running `Xenova/bge-small-en-v1.5` locally; optional Voyage provider |
| PDF text | `pdfjs-dist` with layout-aware line/table reconstruction |
| Crypto | Node `crypto` (SHA-256, Ed25519) |
| LLM | Ollama (local) or Google Gemini via `@google/genai` |
| Validation | Zod schemas in `packages/shared` |
| Tests | Vitest |
| Workspace | npm workspaces with a shared package |

## Architecture

```mermaid
flowchart LR
  Browser["Next.js web app<br/>apps/web"]
  API["Express API<br/>apps/api"]
  DB[("SQLite<br/>data/app.db<br/>FTS5 + optional sqlite-vec")]
  FS[("Local storage<br/>storage/&lt;userId&gt;/")]
  ONNX["Local ONNX embeddings<br/>bge-small-en-v1.5"]
  Ollama["Ollama<br/>(local LLM)"]
  Gemini["Google Gemini<br/>(external LLM)"]

  Browser -->|"/api/* proxied by Next rewrites"| API
  API --> DB
  API --> FS
  API --> ONNX
  API -. "LLM_PROVIDER=ollama" .-> Ollama
  API -. "LLM_PROVIDER=gemini" .-> Gemini
```

The browser only talks to the Next.js origin. `apps/web/next.config.ts` rewrites `/api/:path*` to the Express server (`API_ORIGIN`, default `http://localhost:4000`), so session cookies are first-party and the common path needs no browser CORS. The API also allows CORS from `WEB_ORIGIN` (default `http://localhost:3000`).

Key boundaries:

- `packages/shared` — serialisable types and Zod schemas shared by both apps.
- `apps/api/src/routes` — HTTP/SSE surface.
- `apps/api/src/documents`, `chat`, `ingest`, `retrieval` — domain logic and repositories.
- `apps/api/src/crypto` — pure hashing, Merkle, integrity, key, audit, and provenance modules.
- `apps/api/src/lib` — provider seams for LLMs, embeddings, vectors, and errors.
- `apps/web/src/components` — chat, document library, source drawer, integrity UI, auth.

### Request and data flow

```mermaid
sequenceDiagram
  participant U as User
  participant W as Next.js UI
  participant A as Express API
  participant Q as In-process ingest queue
  participant D as SQLite
  participant S as Local storage
  participant L as LLM provider

  U->>W: Select file
  W->>A: POST /api/documents (multipart)
  A->>A: Validate extension, size, SHA-256
  A->>D: Create family + inactive version, audit upload
  A->>S: Write file (0600, per-user directory)
  A->>Q: Enqueue ingestion
  A-->>W: 202 Accepted
  Q->>S: Re-read bytes, verify SHA-256
  Q->>Q: Extract, chunk, hash leaves, embed, summarise
  Q->>D: Atomic commit: chunks + integrity + activation + audit
  W->>A: Poll GET /api/documents
  A-->>W: Status: ready
```

```mermaid
sequenceDiagram
  participant U as User
  participant W as Chat panel
  participant A as Express API
  participant R as Hybrid retrieval
  participant C as Provenance
  participant L as LLM provider
  participant D as SQLite

  U->>W: Ask a question
  W->>A: POST /api/chat/ask (JSON, SSE response)
  A->>L: Rewrite follow-up if needed
  A->>R: Embed query + FTS5 search (user-scoped, active docs only)
  R-->>A: Top chunks
  alt No chunks
    A-->>W: token (refusal) + done
  else Chunks found
    A->>C: Attest every retrieved chunk
    A-->>W: sources event with citations + attestations
    A->>L: Stream grounded answer
    L-->>A: Tokens
    A-->>W: token events
    A->>D: Store answer, citations, audit question commitment
    A-->>W: done event
  end
```

## Local setup

### Prerequisites

- **Node.js 20.11 or newer** (`package.json` engines).
- **npm** — the repository contains an npm workspace layout and a committed `package-lock.json`.
- A C/C++ toolchain may be needed for native modules (`better-sqlite3`, `@node-rs/argon2`, `sqlite-vec`) on some platforms. Prebuilt binaries are used where available.
- **Optional:** [Ollama](https://ollama.com) for local answer generation. Without an LLM provider, uploads and retrieval still work but answers are unavailable.
- **Optional:** a Google Gemini API key if you choose the external provider.

The first ingestion downloads the local embedding model into the configured model cache (default `.cache/models`). This requires network access once; after that, embeddings run locally.

### Install

```bash
npm install
cp .env.example apps/api/.env
```

Edit `apps/api/.env` with your settings. Do **not** commit `.env`; it is gitignored.

### Install and start Ollama (recommended default)

```bash
ollama serve
ollama pull llama3.1:8b
```

With `LLM_PROVIDER=ollama`, retrieved excerpts stay on the machine. A smaller model such as `llama3.2:3b` is faster but follows citation instructions less reliably.

### Configure Gemini (optional)

In `apps/api/.env`:

```dotenv
LLM_PROVIDER=gemini
GEMINI_API_KEY=your-key-here
GEMINI_MODEL=gemini-3.5-flash-lite
```

The API key is read only by the server, never sent to the browser, and never logged. Model availability and pricing change; verify the model in Google AI Studio and confirm the applicable pricing and data-use terms. Successful requests alone do not prove free-tier eligibility.

## Configuration

`.env.example` is the source of truth for the supported variables.

| Variable | Default | Purpose |
| --- | --- | --- |
| `LLM_PROVIDER` | `ollama` | `ollama`, `gemini`, or `none`. No fallback is performed. |
| `OLLAMA_BASE_URL` | `http://127.0.0.1:11434` | Ollama HTTP endpoint. |
| `OLLAMA_MODEL` | `llama3.1:8b` | Model used for answers and overviews. |
| `GEMINI_API_KEY` | empty | Required when `LLM_PROVIDER=gemini`. |
| `GEMINI_MODEL` | `gemini-3.5-flash-lite` | Gemini model identifier. |
| `SESSION_SECRET` | random in development; required in production | HMAC key for session cookies. Use a long random value. |
| `EMBEDDING_PROVIDER` | `local` | `local` (default) or `voyage`. |
| `LOCAL_EMBEDDING_MODEL` | `Xenova/bge-small-en-v1.5` | Local embedding model. |
| `VOYAGE_API_KEY` / `VOYAGE_MODEL` | empty / `voyage-3.5-lite` | Optional external embeddings. |
| `AUDIT_PRIVATE_KEY` | empty | Optional injected PKCS#8 PEM for the Ed25519 audit key. |
| `PORT` | `4000` | API port. |
| `DATABASE_PATH` | `data/app.db` | SQLite database path (absolute default under the repo root). |
| `STORAGE_DIR` | `storage` | Uploaded file directory (absolute default under the repo root). |
| `MODEL_CACHE_DIR` | `.cache/models` | Embedding model cache. |
| `AUDIT_KEY_DIR` | `keys/audit` | Ed25519 key directory. |
| `WEB_ORIGIN` | `http://localhost:3000` | Allowed browser origin for API CORS. |
| `API_ORIGIN` | `http://localhost:4000` | Next.js proxy target, read by `apps/web/next.config.ts`. Belongs to the **web** process environment, not `apps/api/.env`. |
| `NODE_ENV` | `development` | Enables production cookie security and requires `SESSION_SECRET` when `production`. |

Path notes:

- The API loads `apps/api/.env` because npm workspace scripts run with that working directory.
- Default data paths are absolute and anchored at the repository root.
- If you override a path with a relative value, it resolves against the API process working directory (`apps/api`), not the repository root. Prefer leaving the defaults or using absolute paths.
- The audit signing key is generated on first start under `keys/audit` with owner-only permissions (0600 for the key, 0700 for the directory). If permissions cannot be enforced (for example, on Windows), the server reports a warning rather than loosening them.

## Running the application

Development, starting the API and web app together:

```bash
npm run dev
```

Open `http://localhost:3000`. This command builds `packages/shared` first, then runs the API (`tsx watch`) and Next.js dev server concurrently.

Run each side separately:

```bash
npm run build:shared
npm run dev:api   # http://localhost:4000
npm run dev:web   # http://localhost:3000
```

Production build and start:

```bash
npm run build
npm start
```

`npm start` serves the built API and Next.js app on ports 4000 and 3000. For any non-local deployment, set `SESSION_SECRET`, review `WEB_ORIGIN`/`API_ORIGIN`, and terminate TLS in front of the apps so session cookies are sent over HTTPS (`secure` is enabled when `NODE_ENV=production`).

## Verification commands

```bash
npm test           # shared build, then API and web Vitest suites
npm run typecheck  # shared build, then API and web TypeScript checks
npm run build      # shared, API, and Next.js production build
```

The API tests use deterministic stub embedding providers where appropriate and mock the Gemini SDK, so they do not require network access or an API key. As of the latest verification run: **445 tests pass** (392 API across 23 files, 53 web across 2 files), typecheck passes, and the production build succeeds. Re-run the commands rather than relying on these numbers.

Individual workspaces:

```bash
npm run test --workspace @virallens/api
npm run test --workspace @virallens/web
npm run typecheck --workspace @virallens/api
npm run typecheck --workspace @virallens/web
```

## Authentication and upload workflow

**Authentication**

- `POST /api/auth/signup` and `POST /api/auth/login` validate credentials with Zod, hash passwords with Argon2id, and set a signed session cookie.
- The session is stateless: `<userId>.<expiry>.<HMAC-SHA256>`, HttpOnly, `SameSite=Lax`, and `Secure` in production.
- `POST /api/auth/logout` clears the cookie. `GET /api/auth/me` returns the current user.
- Auth endpoints are rate-limited to 40 attempts per 15 minutes per window.
- `requireUser` resolves the session and attaches `req.userId`; every repository query then takes `userId` explicitly. There is no ambient current-user state in the database layer.

**Upload and ingestion**

1. `POST /api/documents` accepts one multipart file (`file`) and an optional `familyId` query parameter.
2. The extension must be `.pdf`, `.txt`, or `.md`; the size limit is 40 MB.
3. The server computes SHA-256 over the uploaded bytes and rejects an exact duplicate already uploaded by that user.
4. A document family is found by base filename or created. The new document row starts as `queued` and **inactive**.
5. The file is written to a per-user storage directory with mode 0600, and an audit entry is appended in the same transaction as the document row.
6. Ingestion is queued in-process. The pipeline re-reads the file, re-computes SHA-256, compares it to the upload digest, extracts text, chunks, computes integrity metadata, generates embeddings, and optionally generates an overview and suggested questions.
7. A single transaction writes chunks, embeddings, integrity metadata, marks the document `ready`, activates it, and deactivates the previous version. The audit entry for ingestion is part of the same commit.
8. The UI polls `GET /api/documents` while any document is `queued`, `extracting`, or `embedding`.

Supported statuses: `queued`, `extracting`, `embedding`, `ready`, `failed`. A failed ingest records the reason, discards partial rows and integrity metadata, and leaves the previously active version serving answers.

Other document routes:

- `GET /api/documents` — list the user’s documents.
- `GET /api/documents/:id` — one document summary.
- `GET /api/documents/:id/file` — stream the original file for citation page access.
- `DELETE /api/documents/:id` — hard delete, described below.

## RAG pipeline and citations

### Extraction and chunking

- PDFs are parsed with `pdfjs-dist`. Text fragments are regrouped by baseline into lines; wide horizontal gaps become table cells rendered as `a | b | c`, so table structure survives into the model context.
- Larger short lines are treated as headings. Pages with too little extractable text are marked as likely scanned and reported in the UI.
- TXT and Markdown are treated as a single page, with Markdown headings and pipe tables recognised.
- Chunks follow structure rather than a fixed stride: they break at headings and paragraph boundaries, never split a table row, target roughly 3,200 characters (max 4,200), and carry a small overlap. Each chunk records its page range and section heading.
- The extractor and chunker each expose a version tag derived from their configuration. These tags are part of the document commitment, so changing extraction or chunking behaviour changes future commitments.

### Retrieval

`apps/api/src/retrieval/search.ts` combines two candidate lists:

- **Vector search** — cosine similarity over locally generated embeddings. `sqlite-vec` is used when the extension loads; otherwise vectors are scored in JavaScript.
- **Keyword search** — SQLite FTS5 with a Porter tokenizer, with stop words removed and terms OR-ed. This preserves exact references such as clause numbers that embeddings often miss.

Candidates are fused with Reciprocal Rank Fusion (`k = 60`), which avoids calibrating cosine distance against BM25 scores. The top 8 chunks are passed to the model.

Every retrieval query filters on `c.user_id = @userId`, `d.is_active = 1`, and `d.status = 'ready'` **in SQL, before scoring**. That predicate enforces both privacy and versioning.

### Prompting and citations

`apps/api/src/chat/answer.ts` builds a numbered excerpt block containing document filename, version, page range, and heading. The system prompt requires the model to:

- use only the excerpts,
- place `[n]` immediately after each factual claim,
- refuse with “I can't answer that from your documents.” when the excerpts do not support an answer,
- surface conflicts rather than silently choosing a side,
- quote figures, dates, names, and clause numbers exactly.

Citations are built server-side from the markers the model actually used. Markers outside the supplied excerpt range are ignored. A citation records the chunk id, document id and filename, version, page range, and a truncated verbatim quote, plus its integrity attestation and binding when available. The model cannot invent a citation that points at a chunk that was not retrieved.

For follow-up questions, one cheap pre-search model call rewrites the question into a standalone form. If that call fails or returns something unusable, the original question is used.

An overview and up to three suggested questions are generated at ingest from the document’s opening. This is best-effort and never fails an upload.

Chat endpoints:

- `POST /api/chat/ask` — body `{ question, conversationId?, documentIds? }`. Responds with `text/event-stream` events: `conversation`, `sources`, `token`, `done`, and `error`. Rate-limited to 20 requests per minute.
- `GET /api/chat/conversations` — list the user’s conversations.
- `GET /api/chat/conversations/:id` — one conversation and its messages.
- `DELETE /api/chat/conversations/:id` — delete a conversation; messages cascade and an audit entry is written.

## Versioning and deletion

**Versioning**

- `document_families` groups versions of the same logical document. A family is keyed by the filename without its extension; uploading `policy.pdf` again creates version 2 of the `policy` family. The API also accepts an explicit `familyId` query parameter, though the current UI relies on automatic family matching.
- A new version is inserted **inactive**. It becomes active only inside the successful ingest transaction.
- While a replacement is queued, extracting, embedding, or failed, the previous active version continues to answer questions.
- Retrieval reads only the active version, so answers never come from a superseded copy.
- The UI lists earlier versions under the current one. They are retained and can be removed explicitly; they are not used for retrieval.
- An exact duplicate (same user + same SHA-256) is rejected rather than creating a redundant version.

**Deletion**

`DELETE /api/documents/:id` performs a hard delete:

- deletes the document row, which cascades to chunks, embeddings, and messages’ citation metadata is unaffected because citations are stored as JSON on messages;
- deletes the chunks explicitly, which fires the FTS delete trigger;
- deletes the file from local storage;
- if the deleted document was active, promotes the newest remaining `ready` version in the family;
- deletes the family if no documents remain;
- appends a deletion audit entry, then redacts earlier audit payloads for that document while preserving entry hashes and payload digests so the chain still verifies.

Document deletion does not delete conversations or earlier answers. Citations in those answers become `evidence_deleted` when re-checked through the provenance layer, which accurately means the evidence is gone rather than tampered with.

Conversations can also be deleted through `DELETE /api/chat/conversations/:id`; messages cascade, and an audit entry is written.

## Cryptographic integrity and provenance

The integrity layer is implemented under `apps/api/src/crypto`. Its hashing primitives are pure and dependency-light; the database and filesystem concerns live in `documents.repository.ts`, `provenance.ts`, and `audit.ts`.

### Hashing scheme

- **Domain separation** — every hash is tagged with a one-byte domain (leaf, node, document commitment, audit entry, payload, query, key id, processing version, root, filename). A value hashed in one role cannot be presented as another.
- **Length-prefixed fields** — fields are encoded as `tag ‖ len(p1) ‖ p1 ‖ len(p2) ‖ p2 …`, so different field lists cannot produce the same byte string.
- **Canonical JSON** — structured values are serialised with sorted keys, NFC-normalised strings, no insignificant whitespace, and rejection of ambiguous values (`undefined`, non-finite numbers, dates, class instances, and so on).
- **File fingerprint** — SHA-256 of the uploaded bytes, recorded at upload.
- **Re-hash before ingestion** — the pipeline re-reads the stored bytes and compares their SHA-256 to the upload digest. A mismatch fails the ingest.
- **Text digest** — SHA-256 of the extracted text before chunking.
- **Chunk leaf** — each leaf commits to the chunk’s ordinal, page start/end, heading, and content. A proof therefore covers “this text, from this page”, not just the text.
- **Merkle tree** — leaves are paired bottom-up. Unpaired nodes are **promoted**, not duplicated, avoiding the common `[a,b,c]` versus `[a,b,c,c]` collision. The published root is the top node finalised with the leaf count, so trees of different sizes cannot share a root and a single-leaf root differs from the leaf itself.
- **Document commitment** — binds file SHA-256, text SHA-256, Merkle root, leaf count, extractor version, and chunker version. This is the link from original bytes to the chunks retrieval serves.
- **Stored metadata** — `documents.merkle_root`, `leaf_count`, `commitment`, `text_sha256`, `extractor_version`, and `chunker_version`; `chunks.content_hash` and `leaf_index`.

The commitment is computed **before** the single ingestion commit, and written in the same transaction as the chunks and version activation. A failed attempt clears chunks and integrity columns, so a document can never be active without the metadata that describes it.

### Citation attestations and proofs

`attestChunks()` re-reads current database state, rebuilds each document’s tree from the stored leaf digests, and verifies a proof for each requested chunk. `proofForChunk()` does the same for one chunk and returns a serialisable proof path.

Verification checks, in order:

1. the claimed binding matches the committed chunk id, document id, version, leaf index, and leaf count;
2. the claimed root matches the stored root;
3. the proof path matches the chunk’s position and leaf count;
4. the chunk’s current fields still hash to its stored digest (this catches direct database edits);
5. the proof reaches the stored root.

Attestation states:

| State | Meaning |
| --- | --- |
| `verified` | The excerpt matches the processed document and its proof reaches the stored root. |
| `mismatch` | The excerpt, metadata, or proof no longer agrees. Treat the citation as unreliable. |
| `evidence_deleted` | The chunk/document is gone. This is deletion, not tampering. |
| `unattested` | The document predates integrity metadata. Not verified, and not evidence either way. |

The UI also has a `not_recorded` state for old citations that carry no stored attestation.

### What this proves and what it does not

A valid proof establishes that **the cited excerpt belongs to the processed document**, at the recorded version and page range. It does **not** establish that:

- the original uploaded file was authentic or truthful;
- the AI-generated answer is correct;
- the document was not tampered with before upload;
- the log is complete (see audit truncation below);
- a privileged database operator could not rewrite the database and recompute commitments;
- the signing-key holder could not rewrite audit history.

There is no external blockchain anchoring. The design intentionally avoids publishing document fingerprints on-chain because of privacy and correlation concerns.

## Audit logging and citation verification

### Audit log

`apps/api/src/crypto/audit.ts` implements one append-only hash chain per user.

Each entry contains:

- a per-user sequence number starting at 1;
- `event_type`, optional `subject_id`, and a canonical JSON payload;
- `payload_hash` — a domain-separated digest of the payload;
- `prev_hash` — the previous entry’s hash, or a 64-zero genesis hash;
- `entry_hash` — a domain-separated hash covering sequence, user, event type, subject, payload hash, predecessor, key id, and timestamp;
- `key_id` and an Ed25519 signature over the entry hash;
- `created_at` and optional `redacted_at`.

Event types include document upload, ingestion, ingest failure, replacement, deletion, question asked, and conversation deleted.

Payload hygiene:

- filenames are stored as domain-separated digests, not plaintext;
- questions are stored as commitments, not plaintext;
- payloads contain counts, ids, versions, roots, and commitments, not document text or answers;
- deletion redacts earlier payloads for that subject while preserving `payload_hash` and `entry_hash`, so the chain still verifies;
- the deletion entry itself is spared from redaction so the deletion remains recorded.

Ed25519 private keys live outside SQLite, under `keys/audit` by default or injected via `AUDIT_PRIVATE_KEY`. Only the public half is stored in `audit_keys`. Verification requires the database copy and the on-disk public key to exist and agree; if either is missing or they differ, verification fails closed with `unknown_key` or `key_mismatch`.

Audit routes:

- `GET /api/audit` — list the caller’s entries, optionally filtered by `subjectId` and limited by `limit` (max 500).
- `GET /api/audit/verify` — recompute every hash and signature, classify each entry, return the current head as a checkpoint, and state explicitly whether truncation is detectable (it is not).

This is a `verified`/`broken`/`empty` result over the caller’s own chain. It detects edits, reordering, sequence gaps, forged signatures, and key disagreement. It cannot detect entries removed from the end, because the remaining chain is still internally consistent and correctly signed. Detecting a dropped tail requires recording the head sequence and hash somewhere outside this machine.

### Citation verification

- `POST /api/verify/citation` with `{ "chunkId": "…" }` re-checks one citation against current state and returns the attestation, binding, and proof path.
- Adding `"includeLeaf": true` returns the exact fields that were hashed (ordinal, page range, heading, content). This is off by default so excerpt text is not returned unless the user explicitly opts in.
- The endpoint takes only a chunk id. The server derives the proof, root, and binding; a caller cannot supply a proof. Requests are owner-scoped, so another user’s chunk is indistinguishable from a deleted one.
- Stored attestations on old messages are **historical evidence** and are shown in the past tense with a timestamp. “Verify now” performs a fresh check and the UI distinguishes fresh from stored results.

## LLM provider configuration

The provider seam is `apps/api/src/lib/llm.ts`. It exposes only `complete()` and `stream()`, plus identity/configuration metadata. The grounding prompt, excerpt block, citation parsing, and SSE contract are provider-agnostic.

### Ollama (default)

```dotenv
LLM_PROVIDER=ollama
OLLAMA_BASE_URL=http://127.0.0.1:11434
OLLAMA_MODEL=llama3.1:8b
```

Ollama keeps retrieved excerpts on the machine. It needs no credentials; if the daemon or model is missing, the first request fails with an actionable error rather than silently switching providers. Streaming uses Ollama’s newline-delimited JSON chat API, buffering partial lines across network chunks.

### Google Gemini (optional)

```dotenv
LLM_PROVIDER=gemini
GEMINI_API_KEY=your-key-here
GEMINI_MODEL=gemini-3.5-flash-lite
```

Gemini is loaded lazily only when explicitly selected, so the SDK is not imported for local-only deployments. The system prompt is sent as `systemInstruction`; assistant turns are mapped to Gemini’s `model` role; leading assistant turns and empty messages are dropped because Gemini rejects them.

Errors are classified by HTTP status first, with message matching only as a fallback:

- 503 / overload → “temporarily overloaded” with the local alternative;
- 429 / quota → rate-limit message;
- 401/403 → rejected API key;
- 404 → unknown model;
- anything else → a plain failure, never a success.

There are no automatic retries. Model availability, pricing, and free-tier eligibility must be verified in Google AI Studio; successful requests do not prove the account is on a free tier.

### No fallback

`createProvider()` builds exactly the named provider. A missing or failing provider surfaces as an error. This is deliberate: silently routing document excerpts to a different, possibly external service would break the operator’s privacy choice.

## Privacy implications

| Data | Where it goes |
| --- | --- |
| Uploaded files | Local storage only. |
| Extracted text and chunks | Local SQLite. |
| Embeddings | Generated locally by default. Setting `EMBEDDING_PROVIDER=voyage` and a Voyage key sends document text to Voyage’s API. |
| Retrieved excerpts for answers | Ollama: stay on the machine. Gemini: sent to Google. |
| Original file downloads | Served by the local API to the authenticated owner. |
| Audit payloads | Local SQLite; contain digests and ids, not document text or questions. |

The UI derives its disclosure from `GET /api/health`, which reports the provider, model, and whether it is external. The sidebar and composer state plainly when excerpts leave the machine. On Gemini’s free tier, submitted content may be used to improve Google’s products; that is a real change to the privacy promise and must be evaluated by the operator.

Local embeddings are the default specifically so that document text does not leave the machine even when the answer provider is external. Only the retrieved excerpts are sent for answer generation.

## Security considerations

Implemented controls:

- Argon2id password hashing with tuned memory/time costs.
- Uniform login failure message, so account existence is not revealed.
- Signed, HttpOnly, `SameSite=Lax` session cookies; `Secure` in production.
- Auth rate limiting (40 attempts / 15 min) and ask rate limiting (20 / min).
- Explicit `userId` argument in every repository query; ownership is enforced in SQL, not in the UI.
- Upload allowlist by extension, 40 MB size cap, one file per request.
- Per-user storage directories (0700) and files (0600).
- API key stays server-side; health responses expose only provider/model/external/configured.
- CORS restricted to `WEB_ORIGIN`; the browser normally uses the Next proxy.
- Audit public keys must agree between SQLite and disk.
- No provider fallback that could leak excerpts to an unintended service.

Not implemented or not sufficient for a high-assurance deployment:

- No CSRF token; protection relies on `SameSite=Lax`, JSON content type, and the same-origin proxy.
- Stateless sessions cannot be revoked server-side; logout clears the cookie.
- No email verification, password reset, MFA, or account lockout beyond rate limiting.
- No malware or content scanning of uploads.
- No upload rate limiting.
- Prompt injection is mitigated only by the system prompt and the fact that the model can only cite supplied chunks; there is no instruction sanitizer or output policy engine.
- Audit key rotation is not automated; a missing active key causes a hard failure rather than minting a replacement.
- In-process ingestion jobs do not survive a restart. There is no durable queue to resume them, so startup recovery marks any interrupted attempt `failed` with "Ingestion was interrupted by a server restart. Retry the upload." before the API accepts traffic; the user retries explicitly. Re-running interrupted uploads automatically was rejected because a file that crashes the pipeline would then crash it on every boot.
- A single-node deployment: SQLite, local storage, and the queue assume one API process.
- No external anchoring or checkpoint storage, so audit tail truncation and full database rewrites by a privileged operator are not detectable.
- No OCR for scanned PDFs; they are detected and reported rather than silently indexed.

## Design decisions and tradeoffs

- **SQLite + FTS5 + `sqlite-vec` instead of a vector database.** Keeps the whole product runnable with one command, preserves local privacy, and avoids an external service. Tradeoff: single-node, not suitable for high write concurrency or horizontal scaling. The retrieval and queue interfaces are the seams for replacing these later.
- **Hybrid retrieval with RRF.** Embeddings handle paraphrase; FTS5 handles exact references like clause numbers. Fusing ranks avoids calibrating incomparable scores. Tradeoff: no cross-encoder reranker, so the top-8 may occasionally miss a relevant chunk.
- **Structure-aware chunking.** Page ranges and headings are preserved so citations are meaningful and tables survive. Tradeoff: chunk sizes vary and extraction quality depends on the PDF layout.
- **Atomic ingestion.** All failures happen before the single write; the previous version keeps serving until the new one is fully committed. Tradeoff: a large document holds the single ingest slot for longer.
- **Provider abstraction with no fallback.** Makes the privacy choice explicit and auditable. Tradeoff: a misconfigured provider yields errors instead of availability.
- **Stateless signed sessions.** No session table or server-side revocation. Tradeoff: logout is client-side and a stolen cookie remains valid until expiry.
- **Integrity metadata is nullable.** Documents processed before the integrity layer remain readable and are reported as `unattested`, never inferred as verified. Tradeoff: legacy rows need re-ingest to become provable.
- **No blockchain.** Keeps document fingerprints off public infrastructure, avoids correlation and confirmation leaks, and avoids cost/latency for a guarantee the product does not need. Tradeoff: no external timestamping or public immutability; the system is tamper-evident relative to its own records, not absolutely immutable.
- **Comments explain decisions.** The codebase uses explanatory comments around non-obvious security and cryptographic choices. Preserve that style rather than adding narration.

## AI setup

This project was built with AI assistance, and the instructions given to the
assistant are part of the repository rather than something reconstructed after
the fact.

**[`CLAUDE.md`](CLAUDE.md) is the operating guide**, loaded at the start of
every session. It is deliberately a description of this codebase rather than a
set of generic best practices: the actual directory layout and module
boundaries, the real npm scripts, the ESM `.js`-suffix import convention, the
rule that repositories take `userId` explicitly and filter in SQL, append-only
migrations, the testing seams that keep suites offline (`setEmbeddingProvider`,
mocked `fetch`, `vi.mock('@google/genai')`), and the constraints that matter
most here — never log document text or secrets, never add a provider fallback,
never overstate what a cryptographic proof establishes, and never commit or
push without explicit approval.

**The workflow was inspect-then-implement, one workstream per pull request.**
Each change began with a read-only inspection pass that reported what already
existed, which files needed to change, any contract mismatches between the API
and its consumers, and a minimal implementation sequence. Implementation only
started after that report was reviewed. The commit history reflects this: six
pull requests, each restoring one slice (project foundation, API foundation,
document management and ingestion, RAG and chat, provenance and audit
endpoints, frontend). The verification commands above are run against the
result of each slice.

Two habits did most of the work:

- **Inspection before implementation.** Both defects described in the next
  section were found during an inspection pass, by reading new code against
  the behaviour of the component underneath it, not by running tests.
- **Verification claims must carry evidence.** "Tests pass" is only
  meaningful alongside the command and its output, which is why the counts in
  [Verification commands](#verification-commands) name the suite sizes and
  invite you to re-run them. Where a fix was behavioural, the accompanying
  test was checked by reverting the fix and confirming the test fails.

The prompts used for the documentation phase are kept verbatim in
[`docs/ai-prompts.md`](docs/ai-prompts.md), including its instruction to verify
claims against the repository before documenting them and not to invent
details. That instruction did real work: an earlier draft of the next section
described a Gemini model misconfiguration as the AI mistake, and checking it
against the commit history showed the repository had never been in that state
— `apps/api/src/config.ts` has defaulted to `gemini-3.5-flash-lite` in every
commit containing it. The narrative was removed rather than kept because it
read well.

## AI-assisted development: a mistake that was caught

Two defects from AI-assisted sessions are worth recording. Both passed
type-checking, passed the suites that existed at the time, and read plausibly
on review. Both were found by inspection.

**An API limit that could be bypassed.** The audit listing route clamped its
page size with `Math.min(Number(req.query.limit ?? 200) || 200, 500)`. That
reads as a clamp, but it bounds only the upper end: a negative value passes
straight through, and SQLite treats a negative `LIMIT` as *no limit*. A
request for `GET /api/audit?limit=-1` would therefore have returned the
caller's entire chain, walking past the 500-entry maximum this README
documents. Nothing in the expression looks wrong on its own; the defect lives
in the seam between JavaScript's `Math.min` and SQLite's `LIMIT` semantics, so
finding it meant reading the route against SQLite's documented behaviour
rather than against the code's apparent intent. It is now `auditLimitOf()` in
`apps/api/src/routes/audit.routes.ts`, with a regression test that pins `-1`,
`0`, `NaN`, and `Infinity` to the default and `100000` to the maximum.

**A UI claim that overstated what the reader could see.** The source drawer
described the excerpt it displays as "the text passed to the model, exactly as
it was extracted". The server truncates each citation quote to 420 characters
(`QUOTE_LENGTH` in `apps/api/src/chat/answer.ts`) while chunks target roughly
3,200 characters, so the panel was showing an opening fragment and calling it
the whole thing — in the one part of the product whose entire purpose is
letting a reader check an answer against its source. It was caught by reading
the drawer's copy against the citation builder that produces the quote. The
wording now says it is the opening of the excerpt and points at the existing
opt-in that returns the full text.

**What the history does and does not show.** This repository was committed in
curated slices, one workstream per pull request, with each fix folded into the
commit that introduced the code around it. Neither correction therefore appears
as a before/after diff, and a search of the history will not find the broken
forms. What is verifiable from the current tree is the fix and the test that
holds it in place: revert the body of `auditLimitOf()` to the old expression
and the `bounds every input into [1, 500]` case in
`apps/api/src/routes/audit.routes.test.ts` fails on the negative inputs.

The general lesson is the one that applies to any AI-assisted work: a tool's
summary is a claim about the code, not evidence about it, and "the tests pass"
establishes only that the assertions someone already thought to write still
hold. Neither defect above was reachable by running the suite — the first had
no test at all, and the second was prose. Both required reading the new code
against the thing underneath it.

## Technical decision to defend: cryptographic provenance without a blockchain

The strongest decision to defend is the **local cryptographic provenance layer**, combining SHA-256 fingerprints, Merkle inclusion proofs for cited chunks, and an Ed25519-signed hash-chained audit log — while deliberately avoiding a public blockchain.

**Why this design.** The product’s promise is that an answer can be checked against the document it came from. A citation should not be a string the model can invent. The implementation separates three questions:

1. *Was this excerpt part of the processed document?* — answered by a Merkle inclusion proof from the chunk leaf to the stored document root, with the leaf binding ordinal, page range, heading, and text.
2. *Is this chunk still the one that was processed?* — answered by recomputing its leaf digest and comparing it to the stored digest.
3. *What happened to this document, and when?* — answered by a per-user, Ed25519-signed hash chain whose payloads use digests rather than raw document text.

The document commitment binds the original file fingerprint, extracted-text digest, Merkle root, leaf count, and extractor/chunker versions. That closes the loop from uploaded bytes to retrieval chunks without exposing the document itself.

**Why not on-chain.** Publishing document hashes on a public chain would create a permanent, correlatable record. Hashes of known files can be confirmed by anyone who has the candidate file; upload timing and document families can leak metadata; and the assignment’s users explicitly do not want their documents or anything taken from them shared. A public chain would also add cost, latency, and operational complexity for a guarantee the product does not actually need. The honest goal is **tamper-evidence relative to the service’s own records**, not global immutability.

**Tradeoffs, stated plainly.**

- A privileged database operator can rewrite rows and recompute commitments. The design raises the cost of undetected edits but does not prevent a fully privileged rewrite.
- The audit signing-key holder can rewrite history. The private key is kept outside SQLite with restrictive permissions, but it is still a single trust point.
- The hash chain cannot detect tail truncation without an externally retained checkpoint. The verification endpoint reports the current head and says so explicitly.
- There is no external timestamping, so the time of an event is only as trustworthy as the host clock and the operator.
- A proof covers provenance, not truth: it does not prove the original file was authentic, that the document’s contents are accurate, or that the model’s answer is correct.
- Merkle roots are per document version, so re-ingesting or changing extraction/chunking configuration produces a different root and commitment. That is intentional — the commitment describes the pipeline that actually ran.

This is defensible because it is narrowly scoped, privacy-preserving, and honest about its guarantees. It solves the citation-provenance problem with standard primitives (`node:crypto`, pure functions, replayable proofs) and avoids turning a local document product into a blockchain product for appearance.

## Features intentionally omitted or incomplete

- **OCR** for image-only PDFs. Scanned pages are detected, flagged in the UI, and excluded from answers; they are not silently indexed.
- **Durable job queue.** Ingestion is serial and in-process; jobs do not survive a restart.
- **External audit anchoring** or a retained checkpoint for truncation detection.
- **Audit log UI.** The API and verification exist, but there is no frontend timeline viewer.
- **Email verification, password reset, MFA, and account administration.**
- **CSRF tokens and server-side session revocation.**
- **Virus/malware scanning and upload rate limiting.**
- **A cross-encoder reranker** or more advanced retrieval evaluation.
- **Multi-node deployment**: SQLite, local files, and the in-process queue are single-node choices.
- **A deployed URL, container configuration, and demo video** — these are submission/packaging tasks, not application features.

## Known limitations

- A proof establishes that an excerpt belongs to the processed document, not that the original upload was authentic or that the answer is correct.
- There is no external blockchain anchoring; the system is not globally immutable.
- A privileged database operator may be able to rewrite the database and recompute commitments.
- A hash chain alone cannot detect tail truncation without an independently retained checkpoint.
- The signing-key holder may be able to rewrite history.
- Legacy documents may have no integrity metadata and are reported as `unattested`.
- Attestations become stale after deletion or replacement; stored attestations are historical, and the UI distinguishes them from a fresh verification.
- Prompt injection from untrusted documents is mitigated only by prompt rules and server-side citation construction; there is no dedicated content sanitizer.
- The in-process queue cannot resume work after a crash. Startup recovery converts an interrupted ingestion into a `failed` document with a retry message rather than leaving it stuck mid-flight, but the upload must be retried by hand.
- Scanned PDFs are not searchable.
- Session security relies on `SameSite=Lax` and the same-origin proxy in the absence of a CSRF token.

## Repository layout

```text
apps/
  api/
    src/
      auth/            users, passwords, sessions, middleware
      chat/            conversations repository, prompt, streaming answer
      crypto/          hashing, Merkle, integrity, keys, audit, proofs
      db/              SQLite connection, schema, migrations
      documents/       document repository, versioning, deletion
      ingest/          PDF/text extraction, chunking, embeddings, queue, overview
      lib/             LLM providers, vectors, errors, ids
      retrieval/       hybrid search and fusion
      routes/          auth, documents, chat, audit, verify
    vitest.config.ts
  web/
    src/
      app/             Next.js App Router entry and global styles
      components/      auth, workspace, chat, library, source drawer, integrity
      lib/             API client and integrity vocabulary
packages/
  shared/              shared types and Zod schemas
```

---

The API starts on port 4000 and the web app on port 3000 by default. Database, storage, model cache, and audit keys are created lazily under the repository root unless overridden.
