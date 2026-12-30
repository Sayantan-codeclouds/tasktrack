import { Types, isValidObjectId, type QueryFilter } from "mongoose";
import type { IActivityLog } from "./models/ActivityLog";
import { ACTIVITY_TYPES, SOURCES, type ActivityType, type Source } from "./constants";

/**
 * The original message may be read by whoever wrote it, and by those who see the team if it was written in its group.
 * Entries from before that was recorded count as private. `readerId` is null when an admin is viewing as someone else.
 * `teamIds`: the teams the reader sees, null for all.
 */
export function readableRawText(log: Pick<IActivityLog, "rawText" | "rawInGroup" | "team">, actorId: unknown, readerId: string | null, teamIds: string[] | null) {
  return (log.rawInGroup && (teamIds === null || teamIds.includes(String(log.team ?? "")))) || (readerId && actorId && String(actorId) === readerId) ? (log.rawText ?? null) : null;
}

interface LogAccess {
  withCursor?: boolean;
  hideUserIds?: string[];
  readerId?: string | null;
  visible: QueryFilter<IActivityLog> | null;
  teamIds: string[] | null;
}

/**
 * Builds the activity-log filter from query params shared by /api/logs and /api/logs/export:
 * user, task, type, source, from (ISO), to (ISO), q (text search). `before` is the paging cursor.
 * `readerId`: whose private messages the text search may look in (see readableRawText).
 * `visible`: what the reader may see (activityFilter), null for everything. `teamIds`: the teams they see.
 */
export function buildLogFilter(
  q: URLSearchParams,
  { withCursor = true, hideUserIds = [], readerId = null, visible, teamIds }: LogAccess,
): QueryFilter<IActivityLog> {
  const and: QueryFilter<IActivityLog>[] = [];

  if (visible) and.push(visible);

  // Nothing by or about hidden accounts (the admin) for anyone else.
  if (hideUserIds.length) {
    const ids = hideUserIds.map((id) => new Types.ObjectId(id));
    and.push({ user: { $nin: ids } }, { actor: { $nin: ids } });
  }

  const user = q.get("user");
  if (user && isValidObjectId(user)) and.push({ $or: [{ user }, { actor: user }] });

  const task = q.get("task");
  if (task && isValidObjectId(task)) and.push({ task });

  const team = q.get("team");
  if (team && isValidObjectId(team)) and.push({ team });

  const type = q.get("type");
  if (type && ACTIVITY_TYPES.includes(type as ActivityType)) and.push({ type: type as ActivityType });

  const source = q.get("source");
  if (source && SOURCES.includes(source as Source)) and.push({ source: source as Source });

  const from = parseDate(q.get("from"));
  if (from) and.push({ createdAt: { $gte: from } });
  const to = parseDate(q.get("to"));
  if (to) and.push({ createdAt: { $lte: to } });
  const before = withCursor ? parseDate(q.get("before")) : null;
  if (before) and.push({ createdAt: { $lt: before } });

  const text = q.get("q")?.trim();
  if (text) {
    const re = { $regex: text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").slice(0, 100), $options: "i" };
    and.push({
      $or: [{ message: re }, { rawText: re, rawInGroup: true, ...(teamIds ? { team: { $in: teamIds.map((id) => new Types.ObjectId(id)) } } : {}) }, ...(readerId ? [{ rawText: re, actor: new Types.ObjectId(readerId) }] : [])],
    });
  }

  return and.length ? { $and: and } : {};
}

function parseDate(v: string | null) {
  if (!v) return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
}
