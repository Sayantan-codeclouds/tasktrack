import { NextResponse } from "next/server";
import { withUser } from "@/lib/api";
import { User, PUBLIC_USER_FIELDS } from "@/lib/models/User";
import { Task } from "@/lib/models/Task";
import { Team } from "@/lib/models/Team";
import { ensureTicketNumbers } from "@/lib/services";
import { hiddenIdsFor } from "@/lib/admin";
import { scopeFor, seesTeam, ticketFilter } from "@/lib/visibility";
import { appTimeZone, dayKey, startOfDay } from "@/lib/time";
import { trackerVersion } from "@/lib/trackerVersion";

export const dynamic = "force-dynamic";

const DONE_WINDOW_DAYS = 30;

// Tasks created before ticket numbers existed get numbered once per server start.
let backfilled: Promise<unknown> | null = null;

/** GET /api/tracker[?v=<version>] — everything on the board they may see, or just { unchanged: true } if nothing has changed since that version. */
export const GET = withUser(async (req, { user }) => {
  backfilled ??= ensureTicketNumbers().catch(() => (backfilled = null));
  await backfilled;
  // Read before the data: a change in between is then picked up by the next poll.
  const version = await trackerVersion(user);
  if (new URL(req.url).searchParams.get("v") === version) return NextResponse.json({ unchanged: true });
  const doneSince = new Date(Date.now() - DONE_WINDOW_DAYS * 86_400_000);

  const hidden = new Set(await hiddenIdsFor(user));
  const scope = await scopeFor(user);
  const mayRead = ticketFilter(scope);
  const [allTasks, allTeams, deletedTasks] = await Promise.all([
    // (teams fetched alongside so the board can switch between them)
    Task.find({ $and: [mayRead, { $or: [{ status: { $ne: "done" } }, { completedAt: { $gte: doneSince } }] }] })
      .populate("assignee", "name")
      .populate("collaborators", "name")
      .populate("createdBy", "name")
      .sort({ updatedAt: -1 })
      .lean(),
    Team.find().select("name color members.user telegramChatId lead manager shiftStart shiftEnd").sort({ name: 1 }).lean(),
    // The board's hidden "Deleted" column: the last 30 days, restorable.
    Task.find({ $and: [mayRead], deletedAt: { $gte: doneSince } })
      .populate("assignee", "name")
      .populate("collaborators", "name")
      .populate("createdBy", "name")
      .populate("deletedBy", "name")
      .sort({ deletedAt: -1 })
      .limit(100)
      .lean(),
  ]);
  const teams = allTeams.filter((t) => seesTeam(scope, t._id));
  // Their teams' people, plus anyone else on a ticket they see (so the ticket form can show them).
  const onTickets = allTasks.flatMap((t) => [t.assignee, ...(t.collaborators ?? [])]).flatMap((p) => (p ? [String((p as unknown as { _id: unknown })._id)] : []));
  const members = await User.find({
    // The admin account is invisible to everyone else.
    _id: { $nin: [...hidden], ...(scope.peopleIds ? { $in: [...new Set([...scope.peopleIds, ...onTickets])] } : {}) },
  })
    .select(PUBLIC_USER_FIELDS)
    .sort({ name: 1 })
    .lean();
  // Hide the admin's own tickets and any trace of them on other tickets.
  type Ref = { _id: unknown; name: string } | null;
  const isHidden = (r: unknown) => !!r && hidden.has(String((r as { _id: unknown })._id));
  const visible = <T extends (typeof allTasks)[number]>(list: T[]) =>
    hidden.size
      ? list
          .filter((t) => !isHidden(t.assignee) && !(!t.assignee && isHidden(t.createdBy)))
          .map((t) => ({
            ...t,
            createdBy: isHidden(t.createdBy) ? null : t.createdBy,
            collaborators: ((t.collaborators ?? []) as unknown as Ref[]).filter((c) => !isHidden(c)),
            ...(t.deletedBy !== undefined && { deletedBy: isHidden(t.deletedBy) ? null : t.deletedBy }),
          }))
      : list;
  const tasks = visible(allTasks);

  const me = String(user._id);
  const myTeamIds = teams
    .filter((t) => t.members.some((m) => String(m.user) === me) || String(t.lead ?? "") === me || String(t.manager ?? "") === me)
    .map((t) => String(t._id));

  const tz = appTimeZone();
  const today = startOfDay(dayKey(new Date(), tz), tz);

  const openByUser = new Map<string, number>();
  for (const t of tasks) {
    if (t.status === "done") continue;
    // Count a ticket for its assignee and everyone working on it with them.
    const people = [t.assignee, ...(t.collaborators ?? [])] as unknown as ({ _id: unknown } | null)[];
    for (const p of people) {
      if (!p) continue;
      const id = String(p._id);
      openByUser.set(id, (openByUser.get(id) ?? 0) + 1);
    }
  }

  return NextResponse.json({
    version,
    me: { _id: String(user._id), role: user.role, position: user.position ?? null, teamIds: myTeamIds },
    members: members.map((m) => ({ ...m, openTasks: openByUser.get(String(m._id)) ?? 0 })),
    tasks,
    deleted: visible(deletedTasks),
    teams: teams.map((t) => ({
      _id: String(t._id),
      name: t.name,
      color: t.color,
      telegramLinked: Boolean(t.telegramChatId),
      memberIds: t.members.map((m) => String(m.user)).filter((id) => !hidden.has(id)),
      leadId: t.lead && !hidden.has(String(t.lead)) ? String(t.lead) : null,
      managerId: t.manager && !hidden.has(String(t.manager)) ? String(t.manager) : null,
      shiftStart: t.shiftStart ?? null,
      shiftEnd: t.shiftEnd ?? null,
    })),
    stats: {
      online: members.filter((m) => m.presence === "online").length,
      onBreak: members.filter((m) => m.presence === "break").length,
      offline: members.filter((m) => m.presence === "offline").length,
      inProgress: tasks.filter((t) => t.status === "in_progress").length,
      blocked: tasks.filter((t) => t.status === "blocked").length,
      doneToday: tasks.filter((t) => t.completedAt && t.completedAt >= today).length,
    },
  });
});
