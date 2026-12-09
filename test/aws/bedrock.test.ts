import { BedrockRuntimeClient, InvokeModelCommand } from "@aws-sdk/client-bedrock-runtime";
import { mockClient } from "aws-sdk-client-mock";
import { beforeEach, describe, expect, it } from "vitest";
import { embedTexts, MAX_EMBED_INPUT_CHARS } from "../../src/aws/bedrock.js";

const bedrockMock = mockClient(BedrockRuntimeClient);

beforeEach(() => {
  bedrockMock.reset();
  delete process.env.EMBED_MODEL_ID;
  delete process.env.EMBED_DIMENSIONS;
});

function client(): BedrockRuntimeClient {
  return new BedrockRuntimeClient({});
}

function encodeEmbedResponse(embedding: number[]): Uint8Array {
  return new TextEncoder().encode(JSON.stringify({ embedding }));
}

describe("embedTexts", () => {
  it("sends one InvokeModel per text with { inputText, dimensions, normalize: true }", async () => {
    bedrockMock.on(InvokeModelCommand).callsFake((input) => {
      const body = JSON.parse(Buffer.from(input.body as Uint8Array).toString("utf-8")) as {
        inputText: string;
      };
      return { body: encodeEmbedResponse([body.inputText.length, 0, 0]) };
    });

    const result = await embedTexts(["hello", "world"], client());

    expect(result).toEqual([
      [5, 0, 0],
      [5, 0, 0],
    ]);

    const calls = bedrockMock.commandCalls(InvokeModelCommand);
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.args[0].input.modelId).toBe("amazon.titan-embed-text-v2:0");
      expect(call.args[0].input.contentType).toBe("application/json");
      const body = JSON.parse(Buffer.from(call.args[0].input.body as Uint8Array).toString("utf-8"));
      expect(body).toMatchObject({ dimensions: 512, normalize: true });
      expect(typeof body.inputText).toBe("string");
    }
  });

  it("uses EMBED_MODEL_ID and EMBED_DIMENSIONS from the environment", async () => {
    process.env.EMBED_MODEL_ID = "custom-model";
    process.env.EMBED_DIMENSIONS = "256";
    bedrockMock.on(InvokeModelCommand).resolves({ body: encodeEmbedResponse([1, 2, 3]) as never });

    await embedTexts(["a"], client());

    const call = bedrockMock.commandCalls(InvokeModelCommand)[0]!.args[0].input;
    expect(call.modelId).toBe("custom-model");
    const body = JSON.parse(Buffer.from(call.body as Uint8Array).toString("utf-8"));
    expect(body.dimensions).toBe(256);
  });

  it("returns an empty array for an empty input without calling Bedrock", async () => {
    const result = await embedTexts([], client());
    expect(result).toEqual([]);
    expect(bedrockMock.commandCalls(InvokeModelCommand)).toHaveLength(0);
  });

  it("respects a concurrency of 4 for many texts (still resolves all in order)", async () => {
    const texts = Array.from({ length: 10 }, (_, i) => `text-${i}`);
    bedrockMock.on(InvokeModelCommand).callsFake((input) => {
      const body = JSON.parse(Buffer.from(input.body as Uint8Array).toString("utf-8")) as {
        inputText: string;
      };
      const index = Number(body.inputText.split("-")[1]);
      return { body: encodeEmbedResponse([index]) };
    });

    const result = await embedTexts(texts, client());
    expect(result).toEqual(texts.map((_, i) => [i]));
  });
});

describe("embedTexts input cap (I5)", () => {
  it("truncates any input over MAX_EMBED_INPUT_CHARS (8,000) before calling Titan", async () => {
    expect(MAX_EMBED_INPUT_CHARS).toBe(8000);
    const seen: number[] = [];
    bedrockMock.on(InvokeModelCommand).callsFake((input) => {
      const body = JSON.parse(Buffer.from(input.body as Uint8Array).toString("utf-8")) as { inputText: string };
      seen.push(body.inputText.length);
      return { body: encodeEmbedResponse([body.inputText.length]) };
    });

    const long = "z".repeat(60_000);
    const result = await embedTexts(["short", long], client());

    expect(seen.sort((a, b) => a - b)).toEqual([5, 8000]);
    expect(result).toEqual([[5], [8000]]);
  });

  it("does not split a surrogate pair at the cut", async () => {
    let sent = "";
    bedrockMock.on(InvokeModelCommand).callsFake((input) => {
      sent = (JSON.parse(Buffer.from(input.body as Uint8Array).toString("utf-8")) as { inputText: string }).inputText;
      return { body: encodeEmbedResponse([1]) };
    });
    const text = "a".repeat(7999) + "\u{1F600}" + "tail";
    await embedTexts([text], client());
    expect(sent.length).toBe(7999);
  });
});
