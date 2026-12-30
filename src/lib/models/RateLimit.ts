import { Schema, deleteModel, model, models, type Model } from "mongoose";

/** How many attempts were made under a key (e.g. "login:email:…") in the current window. */
interface IRateLimit {
  _id: string;
  count: number;
  expiresAt: Date;
}

const RateLimitSchema = new Schema<IRateLimit>({
  _id: { type: String, required: true },
  count: { type: Number, default: 0 },
  expiresAt: { type: Date, required: true },
});

// MongoDB clears finished windows by itself.
RateLimitSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

// In dev, hot reload re-runs this file: drop the cached model so schema edits take effect.
if (process.env.NODE_ENV !== "production" && models.RateLimit) deleteModel("RateLimit");
export const RateLimit = (models.RateLimit as Model<IRateLimit>) || model<IRateLimit>("RateLimit", RateLimitSchema);
