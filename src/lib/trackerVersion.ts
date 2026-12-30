import "server-only";
import { createHash } from "node:crypto";
import { Task } from "./models/Task";
import { Team } from "./models/Team";
import { User } from "./models/User";
import { appTimeZone, dayKey } from "./time";

/**
 * A short fingerprint of everything on the board: it changes whenever a ticket, person or team does. Open tabs
 * send back the one they have, and only get the whole board again when it's different. Five tiny indexed lookups.
 */
export async function trackerVersion(viewer: { _id: unknown }) {
  const [task, deleted, deletedCount, user, users, team, teams] = await Promise.all([
    Task.findOne().sort({ updatedAt: -1 }).select("updatedAt").lean(),
    // Deleting and restoring don't touch updatedAt.
    Task.findOne({ deletedAt: { $type: "date" } }).sort({ deletedAt: -1 }).select("deletedAt").lean(),
    Task.countDocuments({ deletedAt: { $type: "date" } }),
    User.findOne().sort({ updatedAt: -1 }).select("updatedAt").lean(),
    User.estimatedDocumentCount(),
    Team.findOne().sort({ updatedAt: -1 }).select("updatedAt").lean(),
    Team.estimatedDocumentCount(),
  ]);
  const parts = [String(viewer._id), dayKey(new Date(), appTimeZone()), task?.updatedAt, deleted?.deletedAt, deletedCount, user?.updatedAt, users, team?.updatedAt, teams];
  return createHash("sha1").update(parts.map((p) => (p instanceof Date ? p.getTime() : (p ?? ""))).join("|")).digest("base64url").slice(0, 16);
}
