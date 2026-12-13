import { BedrockRuntimeClient, ConverseCommand } from "@aws-sdk/client-bedrock-runtime";
import { ANSWER_SYSTEM_PROMPT, answerUserMessage, parseGroundedAnswer, AnswerFormatError, type AnswerRequest, type GroundedAnswer } from "./answers.ts";

export class AnswerConfigurationError extends Error {}
export class AnswerProviderError extends Error {}

export type ModelReply = { text: string; stopReason?: string; inputTokens: number; outputTokens: number };
export type AnswerProvider = "bedrock" | "ollama";

const OLLAMA_DEFAULT_URL = "http://127.0.0.1:11434";

// Bedrock stays the default so existing .env.local files keep working; Ollama is opt-in.
export function answerProvider(): AnswerProvider {
  const provider = process.env.ANSWER_PROVIDER?.trim() || "bedrock";
  if (provider !== "bedrock" && provider !== "ollama") throw new AnswerConfigurationError(`Unknown ANSWER_PROVIDER: ${provider}`);
  return provider;
}

// A small local model on a laptop is much slower than Bedrock, especially on its first call.
export function answerTimeoutMs(): number {
  return answerProvider() === "ollama" ? 120_000 : 45_000;
}

// One model call without validation; usage lets evaluations report token counts.
export async function requestAnswer(input: AnswerRequest, signal?: AbortSignal): Promise<ModelReply> {
  return answerProvider() === "ollama" ? requestOllama(input, signal) : requestBedrock(input, signal);
}

// Paid Converse call.
async function requestBedrock(input: AnswerRequest, signal?: AbortSignal): Promise<ModelReply> {
  const region = process.env.AWS_REGION;
  const modelId = process.env.BEDROCK_MODEL_ID;
  if (!region || !modelId) throw new AnswerConfigurationError("Bedrock region and model are not configured.");

  // The SDK resolves AWS credentials on the server; none are sent to the browser.
  const client = new BedrockRuntimeClient({ region, maxAttempts: 1 });
  try {
    const response = await client.send(new ConverseCommand({
      modelId,
      system: [{ text: ANSWER_SYSTEM_PROMPT }],
      messages: [{ role: "user", content: [{ text: answerUserMessage(input) }] }],
      inferenceConfig: { maxTokens: 1200, temperature: 0 },
    }), { abortSignal: signal });
    return {
      text: (response.output?.message?.content ?? []).map((part) => part.text ?? "").join(""),
      stopReason: response.stopReason,
      inputTokens: response.usage?.inputTokens ?? 0,
      outputTokens: response.usage?.outputTokens ?? 0,
    };
  } finally {
    client.destroy();
  }
}

// Constrains a small local model to the answer shape; parseGroundedAnswer still verifies every quote.
const ANSWER_JSON_SCHEMA = {
  type: "object",
  properties: {
    status: { type: "string", enum: ["answered", "not_found"] },
    claims: {
      type: "array",
      items: {
        type: "object",
        properties: { text: { type: "string" }, sourceId: { type: "string" }, quote: { type: "string" } },
        required: ["text", "sourceId", "quote"],
      },
    },
  },
  required: ["status", "claims"],
};

// Free call to a model served by Ollama on this machine.
async function requestOllama(input: AnswerRequest, signal?: AbortSignal): Promise<ModelReply> {
  const model = process.env.OLLAMA_MODEL?.trim();
  if (!model) throw new AnswerConfigurationError("Ollama model is not configured.");
  const url = new URL("/api/chat", process.env.OLLAMA_URL?.trim() || OLLAMA_DEFAULT_URL);

  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      stream: false,
      format: ANSWER_JSON_SCHEMA,
      messages: [
        { role: "system", content: ANSWER_SYSTEM_PROMPT },
        { role: "user", content: answerUserMessage(input) },
      ],
      options: { temperature: 0, num_predict: 1200, num_ctx: 4096 },
    }),
    signal,
  });
  if (!response.ok) {
    const error = new Error(`Ollama returned HTTP ${response.status}.`);
    error.name = "OllamaHttpError";
    throw error;
  }
  const body = await response.json() as { message?: { content?: string }; done_reason?: string; prompt_eval_count?: number; eval_count?: number };
  return {
    text: body.message?.content ?? "",
    // Same meaning as Bedrock's stop reasons, so validateReply treats both providers alike.
    stopReason: body.done_reason === "stop" ? "end_turn" : body.done_reason === "length" ? "max_tokens" : body.done_reason,
    inputTokens: body.prompt_eval_count ?? 0,
    outputTokens: body.eval_count ?? 0,
  };
}

export function validateReply(reply: ModelReply, input: AnswerRequest): GroundedAnswer {
  if (reply.stopReason !== "end_turn") throw new AnswerProviderError("Incomplete or blocked answer.");
  return parseGroundedAnswer(reply.text, input.passages);
}

export async function generateAnswer(input: AnswerRequest, signal?: AbortSignal) {
  return validateReply(await requestAnswer(input, signal), input);
}

export function answerErrorResponse(error: unknown): { status: number; error: string } {
  if (error instanceof AnswerConfigurationError) return { status: 503, error: "Cevap üretme şu anda kullanılamıyor. Belge bölümlerini inceleyebilirsiniz." };
  if (error instanceof AnswerFormatError || error instanceof AnswerProviderError) return { status: 502, error: "Kaynağı doğrulanabilen bir cevap oluşturulamadı. Belge bölümlerini inceleyin veya sorunuzu farklı ifade edin." };
  const name = error instanceof Error ? error.name : "";
  if (["AbortError", "TimeoutError"].includes(name)) return { status: 504, error: "Cevap oluşturma zaman aşımına uğradı. Lütfen tekrar deneyin." };
  if (["ThrottlingException", "ServiceQuotaExceededException"].includes(name)) return { status: 429, error: "Cevap servisi şu anda yoğun. Biraz sonra tekrar deneyin." };
  return { status: 503, error: "Cevap servisine erişilemiyor. Lütfen daha sonra tekrar deneyin." };
}
