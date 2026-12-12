import { config } from '../config.js';

/**
 * The narrow seam between this app and whatever writes the answers.
 *
 * Only three operations are needed, so only three are exposed. Everything
 * above this interface — the grounding prompt, the excerpt block, citation
 * parsing, the SSE contract — is provider-agnostic and must stay that way.
 *
 * Mirrors the `EmbeddingProvider` seam in `ingest/embeddings.ts`.
 */

export type LlmProviderName = 'ollama' | 'gemini' | 'none';

export interface LlmMessage {
  role: 'user' | 'assistant';
  content: string;
}

export interface LlmRequest {
  system: string;
  messages: LlmMessage[];
  maxOutputTokens: number;
}

export interface LlmStreamRequest extends LlmRequest {
  onToken: (text: string) => void;
  signal?: AbortSignal;
}

export interface LlmProvider {
  readonly name: LlmProviderName;
  readonly model: string;
  /**
   * True when excerpts leave this machine. Drives the disclosure shown to the
   * user — a provider must declare this honestly, not be guessed at.
   */
  readonly isExternal: boolean;
  isConfigured(): boolean;
  complete(request: LlmRequest): Promise<string>;
  stream(request: LlmStreamRequest): Promise<string>;
}

export class LlmError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LlmError';
  }
}

/** Stands in when no provider is configured. Answers are simply unavailable. */
class DisabledProvider implements LlmProvider {
  readonly name = 'none' as const;
  readonly model = 'none';
  readonly isExternal = false;

  isConfigured(): boolean {
    return false;
  }

  // Async so the failure arrives as a rejection: every caller awaits these,
  // and a synchronous throw would escape their try/catch.
  async complete(): Promise<string> {
    throw this.error();
  }

  async stream(): Promise<string> {
    throw this.error();
  }

  private error(): LlmError {
    return new LlmError(
      'No language model is configured, so answers are unavailable. Set LLM_PROVIDER and its settings in .env.',
    );
  }
}

/**
 * Builds the named provider, and only the named provider.
 *
 * There is deliberately no fallback. If the configured provider is missing or
 * failing, that surfaces as an error — it never quietly routes document
 * excerpts to a different, possibly external, service than the one the
 * operator chose.
 */
export async function createProvider(name: LlmProviderName): Promise<LlmProvider> {
  switch (name) {
    case 'ollama': {
      const { OllamaProvider } = await import('./ollama.js');
      return new OllamaProvider();
    }
    case 'gemini': {
      // Loaded only when explicitly named, so the SDK is never pulled in — nor
      // an external service ever reachable — for a local-only deployment.
      const { GeminiProvider } = await import('./gemini.js');
      return new GeminiProvider();
    }
    case 'none':
      return new DisabledProvider();
    default:
      // An unrecognised value is a configuration error, never a reason to pick
      // something for the operator.
      throw new LlmError(
        `Unknown LLM_PROVIDER "${String(name)}". Valid values are: ollama, gemini, none.`,
      );
  }
}

let provider: LlmProvider | null = null;

export async function getLlm(): Promise<LlmProvider> {
  if (!provider) provider = await createProvider(config.llmProvider);
  return provider;
}

/** Test seam, matching `setEmbeddingProvider`. */
export function setLlmProvider(next: LlmProvider | null): void {
  provider = next;
}

export async function isLlmConfigured(): Promise<boolean> {
  try {
    return (await getLlm()).isConfigured();
  } catch {
    // A misconfigured provider is reported as unavailable rather than crashing
    // the health check; the error surfaces when an answer is actually asked for.
    return false;
  }
}

export interface LlmDescription {
  provider: LlmProviderName;
  model: string;
  /** Whether excerpts leave this machine. */
  external: boolean;
  configured: boolean;
}

/** What the health endpoint and the UI disclosure are built from. */
export async function describeLlm(): Promise<LlmDescription> {
  try {
    const current = await getLlm();
    return {
      provider: current.name,
      model: current.model,
      external: current.isExternal,
      configured: current.isConfigured(),
    };
  } catch {
    return { provider: 'none', model: 'none', external: false, configured: false };
  }
}
