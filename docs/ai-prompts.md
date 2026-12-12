We are starting the documentation phase for the ViralLens "Chat With Your Documents" take-home assignment.

The application is now running, Gemini responses work after restarting the API server, citations render, and the "Thinking..." indicator is working.

## Objective

Create the documentation required to submit and explain this project professionally.

Before writing:
1. Inspect the actual repository and implementation.
2. Inspect package scripts, configuration, database migrations, API routes, frontend components, and tests.
3. Review the assignment requirements available in the project or local files, if present.
4. Identify which features are implemented, partially implemented, or not implemented.
5. Do not assume features exist merely because they are described in this handover.

Then prepare the following files.

### 1. README.md

Write a polished, technically accurate README containing:

- Project name and overview.
- Key features.
- Technology stack.
- Architecture overview and request/data flow.
- Local setup prerequisites.
- Installation instructions.
- Environment variable configuration, using `.env.example` as the source of truth.
- How to run the frontend and backend.
- How to run tests, typechecks, and builds.
- Authentication and document upload workflow.
- RAG pipeline and citation generation.
- Document versioning and deletion behavior.
- Cryptographic integrity and provenance architecture.
- Audit logging and citation verification.
- LLM provider configuration (Ollama and Gemini).
- Privacy implications of local versus external LLM providers.
- Security considerations and known limitations.
- Design decisions and tradeoffs.
- Features intentionally omitted or incomplete.

Include Mermaid diagrams where they materially help explain the architecture.

Do not include secrets, real API keys, personal data, or local machine-specific paths.

### 2. AI development instructions

Create `CLAUDE.md` as the project's AI development guide (it can also be used by other coding agents).

Include:
- Project architecture and directory conventions.
- Important commands.
- Coding conventions.
- Testing expectations.
- Security requirements.
- Document privacy requirements.
- Cryptographic integrity limitations.
- LLM provider rules.
- Instructions to avoid unrelated refactors.
- A rule to never commit or push without explicit user approval.

Base instructions on the actual codebase.

### 3. AI mistake caught and corrected

Create a concise section in the README or a separate appropriately named documentation file describing a real example of an AI-assisted development mistake and how it was caught.

A possible example from this project:
- The Gemini integration initially had a model configuration that did not work.
- Live API testing exposed a 404 for the configured default and repeated 503 overload responses for another model.
- Testing identified `gemini-3.5-flash-lite` as a working model.
- The default, local environment configuration, and example configuration were aligned.
- Tests, typechecks, and production build were rerun.

Verify this sequence against the actual project history/context available before documenting it. Do not invent details or claim that automated tests alone detected the live API issue.

Explain why independent validation matters when using AI coding tools.

### 4. Technical decision to defend

Include a short section identifying a strong technical decision I can defend in an interview.

Consider the cryptographic provenance layer:
- SHA-256 fingerprints.
- Merkle inclusion proofs for cited chunks.
- Ed25519-signed, hash-chained audit events.
- Why document hashes are not published on-chain.
- What the system proves and what it does not prove.

Explain the tradeoffs honestly. Do not claim blockchain-level immutability or document authenticity.

## Writing quality

- Professional, concise, and technically detailed.
- Written for an engineering reviewer.
- No marketing exaggeration.
- Explain why important design decisions were made.
- Clearly distinguish implemented features from limitations and future work.
- Use real filenames, commands, routes, and configuration names from the repository.
- Do not invent deployment URLs, credentials, test results, or features.

## Constraints

- Documentation files only.
- Do not modify application source code, tests, configuration, or dependencies.
- Do not install packages.
- Do not create a demo video yet.
- Do not create commits, amend, or push.
- Keep the existing `.env` and API key untouched.

After drafting:
1. List every documentation file created or modified.
2. Summarize the contents.
3. Identify any assignment requirements that remain unaddressed.
4. Flag information that needs my confirmation.
5. Check the README commands against actual package scripts.
6. Verify all documented endpoints and filenames exist.

Do not commit anything.