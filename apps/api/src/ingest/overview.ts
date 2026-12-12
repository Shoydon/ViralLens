import { config } from '../config.js';
import { getLlm, isLlmConfigured } from '../lib/llm.js';
import type { Chunk } from './chunker.js';

export interface Overview {
  overview: string | null;
  suggestedQuestions: string[];
}

const PROMPT = `You are cataloguing a document a user just uploaded. They may not have written it and may not know what is inside.

Return JSON only, no prose, in exactly this shape:
{"overview": "<2-3 sentences: what this document is and what it covers>", "questions": ["<question>", "<question>", "<question>"]}

The questions must be answerable from this document and worth asking. Do not invent facts.`;

const firstJsonObject = (text: string): unknown => {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) throw new Error('No JSON object in response');
  return JSON.parse(text.slice(start, end + 1));
};

/**
 * Answers "half my documents were written by other people, I don't always know
 * what's in them" — a one-paragraph description plus three starter questions,
 * generated once at ingest from the document's opening.
 */
export async function generateOverview(filename: string, chunks: Chunk[]): Promise<Overview> {
  const excerpt = chunks
    .slice(0, 4)
    .map((chunk) => chunk.content)
    .join('\n\n')
    .slice(0, 12_000);

  if (excerpt.trim().length === 0 || !(await isLlmConfigured())) {
    return { overview: null, suggestedQuestions: [] };
  }

  try {
    const llm = await getLlm();
    const text = await llm.complete({
      system: PROMPT,
      maxOutputTokens: 600,
      messages: [
        { role: 'user', content: `File name: ${filename}\n\nOpening of document:\n${excerpt}` },
      ],
    });

    const parsed = firstJsonObject(text) as { overview?: string; questions?: unknown };
    const questions = Array.isArray(parsed.questions)
      ? parsed.questions.filter((q): q is string => typeof q === 'string').slice(0, 3)
      : [];

    return {
      overview: typeof parsed.overview === 'string' ? parsed.overview.trim() : null,
      suggestedQuestions: questions,
    };
  } catch {
    // An overview is a nice-to-have; never fail an upload over it.
    return { overview: null, suggestedQuestions: [] };
  }
}
