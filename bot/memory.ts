import type { Context } from "grammy";
import { ChatTurn } from "../src/lib/models/ChatTurn";

// What the bot remembers of a conversation. Kept per person AND per chat, so something said to the bot in private
// never comes up in a group. No page or export shows it, and it's gone after a day.

export interface Turn {
  role: "user" | "assistant";
  text: string;
  at: Date;
}

const MAX_TURNS = 10;
const MAX_CHARS = 500;
const RECENT_MS = 12 * 3600_000;

const keyOf = (ctx: Context) => (ctx.chat && ctx.from ? { chatId: String(ctx.chat.id), telegramId: String(ctx.from.id) } : null);

/** The latest exchange with this person in this chat, oldest first. */
export async function recall(ctx: Context): Promise<Turn[]> {
  const key = keyOf(ctx);
  if (!key) return [];
  const turns = await ChatTurn.find({ ...key, createdAt: { $gte: new Date(Date.now() - RECENT_MS) } })
    .sort({ createdAt: -1, _id: -1 })
    .limit(MAX_TURNS)
    .select("role text createdAt")
    .lean();
  return turns.reverse().map((t) => ({ role: t.role, text: t.text, at: t.createdAt }));
}

/** Remember what they said (null: they tapped a button) and what the bot said or did about it. */
export async function remember(ctx: Context, userText: string | null, botText: string | null) {
  const key = keyOf(ctx);
  if (!key) return;
  const now = Date.now();
  const turn = (role: Turn["role"], text: string, at: number) => ({ ...key, role, text: text.length > MAX_CHARS ? `${text.slice(0, MAX_CHARS)}…` : text, createdAt: new Date(at) });
  const turns = [...(userText ? [turn("user", userText, now)] : []), ...(botText ? [turn("assistant", botText, now + 1)] : [])];
  // Forgetting one exchange is better than failing the message.
  if (turns.length) await ChatTurn.insertMany(turns).catch((err) => console.error("[memory] not saved:", (err as Error).message));
}
