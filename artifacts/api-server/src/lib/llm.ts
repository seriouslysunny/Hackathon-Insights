import { GoogleGenAI } from "@google/genai";
import { logger } from "./logger";

const baseUrl = process.env["AI_INTEGRATIONS_GEMINI_BASE_URL"];
const apiKey = process.env["AI_INTEGRATIONS_GEMINI_API_KEY"];

if (!baseUrl || !apiKey) {
  throw new Error(
    "Missing AI_INTEGRATIONS_GEMINI_BASE_URL or AI_INTEGRATIONS_GEMINI_API_KEY",
  );
}

export const gemini = new GoogleGenAI({
  apiKey,
  httpOptions: { baseUrl },
});

export const PRO_MODEL = "gemini-2.5-pro";
export const FAST_MODEL = "gemini-2.5-flash";

export interface UsageTotals {
  input: number;
  output: number;
  total: number;
}

export interface CompleteOpts {
  system?: string;
  user: string;
  json?: boolean;
  model?: string;
  signal?: AbortSignal;
  onUsage?: (usage: UsageTotals) => void;
}

export async function complete(opts: CompleteOpts): Promise<string> {
  if (opts.signal?.aborted) {
    throw new Error("aborted");
  }
  const contents = [{ role: "user", parts: [{ text: opts.user }] }];
  const config: Record<string, unknown> = { maxOutputTokens: 8192 };
  if (opts.system) config["systemInstruction"] = opts.system;
  if (opts.json) config["responseMimeType"] = "application/json";
  const res = await gemini.models.generateContent({
    model: opts.model ?? FAST_MODEL,
    contents,
    config,
  });
  if (opts.onUsage) {
    const usage = extractUsage(res);
    if (usage) opts.onUsage(usage);
  }
  return res.text ?? "";
}

export async function completeJson<T>(
  opts: Omit<CompleteOpts, "json">,
): Promise<T> {
  const text = await complete({ ...opts, json: true });
  try {
    return JSON.parse(text) as T;
  } catch (err) {
    logger.error({ err, text: text.slice(0, 400) }, "Gemini JSON parse failed");
    throw new Error("LLM returned non-JSON output");
  }
}

function extractUsage(res: unknown): UsageTotals | null {
  if (!res || typeof res !== "object") return null;
  const meta = (res as { usageMetadata?: unknown }).usageMetadata;
  if (!meta || typeof meta !== "object") return null;
  const m = meta as Record<string, unknown>;
  const input = pickNumber(m["promptTokenCount"]);
  const output = pickNumber(m["candidatesTokenCount"]);
  const total = pickNumber(m["totalTokenCount"]);
  if (input === null && output === null && total === null) return null;
  const inN = input ?? 0;
  const outN = output ?? 0;
  return {
    input: inN,
    output: outN,
    total: total ?? inN + outN,
  };
}
function pickNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * Embeddings via the user's own Google AI Studio key (Replit AI integration
 * does not support embeddings). Returns null if no key configured so callers
 * can fall back to lexical search.
 */
const studioKey = process.env["GOOGLE_AI_STUDIO_API_KEY"];

export async function embed(text: string): Promise<number[] | null> {
  if (!studioKey) return null;
  const url =
    "https://generativelanguage.googleapis.com/v1beta/models/text-embedding-004:embedContent?key=" +
    studioKey;
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      content: { parts: [{ text }] },
      taskType: "RETRIEVAL_DOCUMENT",
    }),
  });
  if (!res.ok) {
    logger.warn(
      { status: res.status, body: (await res.text()).slice(0, 200) },
      "Embedding call failed",
    );
    return null;
  }
  const json = (await res.json()) as { embedding?: { values?: number[] } };
  return json.embedding?.values ?? null;
}

export const embeddingsAvailable = (): boolean => Boolean(studioKey);
