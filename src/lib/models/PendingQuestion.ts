import { Schema, deleteModel, model, models, type Model, type Types } from "mongoose";

/** Something the bot asked because a message was unclear, with what each answer button does. */
export interface IPendingQuestion {
  _id: Types.ObjectId;
  chatId: string;
  /** Whose message it's about: only they can answer. */
  telegramId: string;
  /** Their message, and the bot's question under it. */
  sourceMessageId: number;
  botMessageId?: number | null;
  text: string;
  question: string;
  confidence: number;
  team?: Types.ObjectId | null;
  /** `actions` are ready to apply (real ticket and people ids): see Change in bot/changes.ts. */
  options: { label: string; actions: unknown[] }[];
  createdAt: Date;
}

const PendingQuestionSchema = new Schema<IPendingQuestion>(
  {
    chatId: { type: String, required: true },
    telegramId: { type: String, required: true },
    sourceMessageId: { type: Number, required: true },
    botMessageId: { type: Number, default: null },
    text: { type: String, required: true },
    question: { type: String, required: true },
    confidence: { type: Number, default: 0 },
    team: { type: Schema.Types.ObjectId, ref: "Team", default: null },
    options: [{ _id: false, label: { type: String, required: true }, actions: { type: [Schema.Types.Mixed], default: [] } }],
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

PendingQuestionSchema.index({ chatId: 1, telegramId: 1, createdAt: -1 });
// Unanswered questions disappear after a day.
PendingQuestionSchema.index({ createdAt: 1 }, { expireAfterSeconds: 86_400 });

// In dev, hot reload re-runs this file: drop the cached model so schema edits take effect.
if (process.env.NODE_ENV !== "production" && models.PendingQuestion) deleteModel("PendingQuestion");
export const PendingQuestion =
  (models.PendingQuestion as Model<IPendingQuestion>) || model<IPendingQuestion>("PendingQuestion", PendingQuestionSchema);
