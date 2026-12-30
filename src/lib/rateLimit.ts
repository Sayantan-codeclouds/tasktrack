import "server-only";
import { connectDB } from "./db";
import { RateLimit } from "./models/RateLimit";

/**
 * Count one attempt under `key` and say whether it's allowed. The attempt is counted before it's checked, so a
 * burst of parallel requests can't slip past the limit.
 */
export async function takeAttempt(key: string, max: number, windowMs: number) {
  await connectDB();
  const now = new Date();
  const running = { $gt: ["$expiresAt", now] };
  const count = () =>
    RateLimit.findOneAndUpdate(
      { _id: key },
      [
        {
          $set: {
            count: { $cond: [running, { $add: ["$count", 1] }, 1] },
            expiresAt: { $cond: [running, "$expiresAt", new Date(now.getTime() + windowMs)] },
          },
        },
      ],
      { upsert: true, returnDocument: "after", updatePipeline: true },
    ).lean();
  // Two first attempts at the same moment can both try to create the record; the loser just tries again.
  const doc = await count().catch((err: { code?: number }) => {
    if (err.code === 11000) return count();
    throw err;
  });
  return { ok: doc!.count <= max, retryAfterMs: Math.max(0, doc!.expiresAt.getTime() - now.getTime()) };
}

/** Take back one attempt (it turned out fine). */
export const giveBackAttempt = (key: string) => RateLimit.updateOne({ _id: key, count: { $gt: 0 } }, { $inc: { count: -1 } });

export const clearAttempts = (key: string) => RateLimit.deleteOne({ _id: key });

/** The caller's address as the hosting proxy reports it. It can be faked, so never rely on it alone. */
export function clientIp(req: Request) {
  return req.headers.get("x-forwarded-for")?.split(",")[0].trim() || req.headers.get("x-real-ip") || "unknown";
}
