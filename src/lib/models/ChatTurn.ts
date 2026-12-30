import { Schema, deleteModel, model, models, type Model, type Types } from "mongoose";

/** One line of someone's conversation with the bot: what makes "make it 90" or "and Ravi's?" work. */
export interface IChatTurn {
  _id: Types.ObjectId;
  chatId: string;
  telegramId: string;
  role: "user" | "assistant";
  text: string;
  createdAt: Date;
}

const ChatTurnSchema = new Schema<IChatTurn>({
  chatId: { type: String, required: true },
  telegramId: { type: String, required: true },
  role: { type: String, enum: ["user", "assistant"], required: true },
  text: { type: String, required: true },
  createdAt: { type: Date, required: true },
});

ChatTurnSchema.index({ chatId: 1, telegramId: 1, createdAt: -1 });
// The bot forgets after a day.
ChatTurnSchema.index({ createdAt: 1 }, { expireAfterSeconds: 86_400 });

// In dev, hot reload re-runs this file: drop the cached model so schema edits take effect.
if (process.env.NODE_ENV !== "production" && models.ChatTurn) deleteModel("ChatTurn");
export const ChatTurn = (models.ChatTurn as Model<IChatTurn>) || model<IChatTurn>("ChatTurn", ChatTurnSchema);
