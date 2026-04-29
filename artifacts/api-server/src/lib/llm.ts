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

export async function complete(opts: {
  system?: string;
  user: string;
  json?: boolean;
  model?: string;
}): Promise<string> {
  const contents = [{ role: "user", parts: [{ text: opts.user }] }];
  const config: Record<string, unknown> = { maxOutputTokens: 8192 };
  if (opts.system) config["systemInstruction"] = opts.system;
  if (opts.json) config["responseMimeType"] = "application/json";
  const res = await gemini.models.generateContent({
    model: opts.model ?? FAST_MODEL,
    contents,
    config,
  });
  return res.text ?? "";
}

export async function completeJson<T>(opts: {
  system?: string;
  user: string;
  model?: string;
}): Promise<T> {
  const text = await complete({ ...opts, json: true });
  try {
    return JSON.parse(text) as T;
  } catch (err) {
    logger.error({ err, text: text.slice(0, 400) }, "Gemini JSON parse failed");
    throw new Error("LLM returned non-JSON output");
  }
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
