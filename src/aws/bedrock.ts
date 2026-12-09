// Bedrock helpers: Titan V2 embeddings for indexing/search. The generation
// model (and the question-answering tool it backed) was removed 2026-10-02
// -- see docs/adr/0009-rag-as-thin-optional-tool.md.
import { BedrockRuntimeClient, InvokeModelCommand } from "@aws-sdk/client-bedrock-runtime";

const DEFAULT_EMBED_MODEL_ID = "amazon.titan-embed-text-v2:0";
const DEFAULT_EMBED_DIMENSIONS = 512;
const EMBED_CONCURRENCY = 4;

function embedModelId(): string {
  return process.env.EMBED_MODEL_ID ?? DEFAULT_EMBED_MODEL_ID;
}

function embedDimensions(): number {
  const raw = process.env.EMBED_DIMENSIONS;
  const parsed = raw ? Number(raw) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_EMBED_DIMENSIONS;
}

interface TitanEmbedResponse {
  embedding: number[];
}

/**
 * Hard cap on the characters sent to Titan Embed Text V2 per input.
 *
 * Titan V2 rejects inputs over 8,192 tokens (or 50,000 characters), and one
 * rejected input fails the whole indexer record. `chunkNote` already keeps
 * chunks at or under 6,000 characters, so this is a last line of defence,
 * not the primary limit. 8,000 characters keeps ordinary prose (about 4
 * characters per token) and even dense text (CJK, identifiers, base64, at
 * roughly one token per character) under the token limit; the tail of an
 * over-long input is simply not embedded, which costs recall on that tail
 * but never fails the request.
 */
export const MAX_EMBED_INPUT_CHARS = 8_000;

function truncateForEmbedding(text: string): string {
  if (text.length <= MAX_EMBED_INPUT_CHARS) return text;
  let end = MAX_EMBED_INPUT_CHARS;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1; // don't split a surrogate pair
  return text.slice(0, end);
}

/** Embed each text with Titan Embed Text V2, one InvokeModel call per text,
 * up to 4 requests in flight at a time. Order of the result matches `texts`.
 * Each input is truncated to `MAX_EMBED_INPUT_CHARS` first. */
export async function embedTexts(texts: string[], client?: BedrockRuntimeClient): Promise<number[][]> {
  const bedrock = client ?? new BedrockRuntimeClient({});
  const results: number[][] = new Array(texts.length);
  let next = 0;

  async function worker(): Promise<void> {
    for (;;) {
      const i = next++;
      if (i >= texts.length) return;

      const body = JSON.stringify({
        inputText: truncateForEmbedding(texts[i]),
        dimensions: embedDimensions(),
        normalize: true,
      });

      const res = await bedrock.send(
        new InvokeModelCommand({
          modelId: embedModelId(),
          contentType: "application/json",
          accept: "application/json",
          body: Buffer.from(body, "utf-8"),
        }),
      );

      const raw = res.body ? Buffer.from(res.body).toString("utf-8") : "{}";
      const parsed = JSON.parse(raw) as TitanEmbedResponse;
      results[i] = parsed.embedding;
    }
  }

  const workerCount = Math.min(EMBED_CONCURRENCY, texts.length);
  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}
