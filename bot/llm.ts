import Groq from "groq-sdk";

/**
 * The one door to the language model. Each Groq model has its own limits (the free plan allows as little as 100
 * requests a day per model), so when one is used up or fails, the next one answers and nobody notices.
 */

const MAIN = () => process.env.GROQ_MODEL || "qwen/qwen3.8-27b";
const ANSWERS = () => process.env.GROQ_ANSWER_MODEL || "openai/gpt-oss-120b";
const SPARE = () => process.env.GROQ_FALLBACK_MODEL || "openai/gpt-oss-20b";

export type Job = "read" | "answer";
/** Reading messages and answering questions start on different models, so one never holds up the other. */
const modelsFor = (job: Job) => [...new Set(job === "read" ? [MAIN(), ANSWERS(), SPARE()] : [ANSWERS(), SPARE(), MAIN()])];

/** Models to leave alone until this time: they said they're over their limit. */
const restingUntil = new Map<string, number>();

let client: Groq | null = null;
function groq() {
  if (!client) {
    if (!process.env.GROQ_API_KEY) throw new Error("GROQ_API_KEY is not set");
    // No retries on the same model: the next model is the retry.
    client = new Groq({ apiKey: process.env.GROQ_API_KEY, timeout: 20_000, maxRetries: 0 });
  }
  return client;
}

/** The limits are per minute, so a busy moment passes by itself. Better a late 👍 than a lost update. */
const MAX_WAIT_MS = 25_000;

/** Every model is over its limit or failing. */
export class AiUnavailableError extends Error {}

export type ChatMessage = { role: "system" | "user" | "assistant"; content: string };

/**
 * Ask the models for `job` in turn. `accept` turns the text into a result; null means unusable, so the next model tries.
 * If they're all over their limit for the minute, wait for the first one that's free again.
 */
export async function complete<T>(job: Job, messages: ChatMessage[], opts: { json?: boolean; temperature?: number; accept: (text: string) => T | null }): Promise<T> {
  const giveUpAt = Date.now() + MAX_WAIT_MS;
  let left = modelsFor(job);
  let last = "all models are over their limit";
  while (left.length) {
    for (const model of left) {
      if ((restingUntil.get(model) ?? 0) > Date.now()) continue;
      try {
        const result = opts.accept(await ask(model, job, messages, opts));
        if (result !== null) return result;
        last = `${model}: unusable reply`;
        left = left.filter((m) => m !== model);
      } catch (err) {
        const e = err as { status?: number; message?: string; headers?: Headers | Record<string, string> };
        last = `${model}: ${e.status ?? ""} ${(e.message ?? "").slice(0, 160)}`;
        if (e.status === 429) {
          const h = e.headers instanceof Headers ? e.headers.get("retry-after") : e.headers?.["retry-after"];
          restingUntil.set(model, Date.now() + Math.min(Math.max(Number(h) || 30, 2), 3600) * 1000);
        } else left = left.filter((m) => m !== model);
      }
      console.warn(`[ai] ${last}`);
    }
    if (!left.length) break;
    const next = Math.min(...left.map((m) => restingUntil.get(m) ?? 0));
    if (next > giveUpAt) break;
    await new Promise((r) => setTimeout(r, Math.max(next - Date.now(), 0) + 50));
  }
  throw new AiUnavailableError(last);
}

async function ask(model: string, job: Job, messages: ChatMessage[], opts: { json?: boolean; temperature?: number }) {
  const res = await groq().chat.completions.create({
    model,
    messages,
    temperature: opts.temperature ?? 0,
    ...(opts.json ? { response_format: { type: "json_object" as const } } : {}),
    // Thinking stays out of the reply. The other settings only exist for gpt-oss.
    ...(model.includes("gpt-oss") ? { reasoning_effort: job === "read" ? ("medium" as const) : ("low" as const) } : { reasoning_format: "hidden" as const }),
  });
  return (res.choices[0]?.message?.content ?? "").trim();
}
