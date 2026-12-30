import { Types, type QueryFilter } from "mongoose";
import { Task, type ITask } from "./models/Task";
import { Team } from "./models/Team";
import type { IActivityLog } from "./models/ActivityLog";
import type { Position } from "./constants";
import type { IUser } from "./models/User";
import { overseenTeamIds } from "./oversight";
import { teamIdsForUser } from "./teams";

// Who sees what. The website, the bot and the reports all ask here, so a team's work can't show up in one of them
// after being hidden in another.
//  · Everyone: the teams they're in, and tickets they're on or created.
//  · Team Leads and Managers: also the teams they oversee (see oversight.ts).
//  · Senior Managers, the admin, and a Manager without a team: everything.
//  · In a team's Telegram group: that team only, whoever asks, because everyone in the group reads the answer.

export interface Scope {
  me: string;
  /** Null: every team. */
  teamIds: string[] | null;
  /** The people in those teams, and themselves. Null: everyone. */
  peopleIds: string[] | null;
  /** The people they lead or manage. They see these people's tickets that belong to no team. */
  ledIds: string[];
}

interface Viewer {
  _id: unknown;
  role?: string | null;
  position?: Position | null;
}

const oid = (id: string) => new Types.ObjectId(id);
const oids = (list: string[]) => list.map(oid);

export async function scopeFor(viewer: Viewer): Promise<Scope> {
  const me = String(viewer._id);
  const overseen = await overseenTeamIds({ _id: me, role: viewer.role, position: viewer.position ?? null });
  if (overseen === null) return { me, teamIds: null, peopleIds: null, ledIds: [] };
  const teamIds = [...new Set([...(await teamIdsForUser(me)), ...overseen])];
  const teams = await Team.find({ _id: { $in: teamIds } }).select("lead manager members.user").lean();
  const peopleOf = (list: typeof teams) => list.flatMap((t) => [...t.members.map((m) => String(m.user)), ...[t.lead, t.manager].filter(Boolean).map(String)]);
  return {
    me,
    teamIds,
    peopleIds: [...new Set([me, ...peopleOf(teams)])],
    ledIds: [...new Set(peopleOf(teams.filter((t) => overseen.includes(String(t._id)))))],
  };
}

export const seesTeam = (scope: Scope, teamId: unknown) => scope.teamIds === null || scope.teamIds.includes(String(teamId));

/** The tickets someone may see. Always combine with `$and`: it has an `$or` of its own. */
export function ticketFilter(scope: Scope): QueryFilter<ITask> {
  if (scope.teamIds === null) return {};
  const me = oid(scope.me);
  const led = oids(scope.ledIds);
  return {
    $or: [
      { team: { $in: oids(scope.teamIds) } },
      { assignee: me },
      { collaborators: me },
      { createdBy: me },
      ...(led.length ? [{ team: null, $or: [{ assignee: { $in: led } }, { collaborators: { $in: led } }, { createdBy: { $in: led } }] }] : []),
    ],
  };
}

/** What may be shown in a team's Telegram group: its own tickets, and the sender's that belong to no team. */
export function groupTicketFilter(teamId: unknown, senderId: unknown): QueryFilter<ITask> {
  const me = oid(String(senderId));
  return { $or: [{ team: oid(String(teamId)) }, { team: null, $or: [{ assignee: me }, { collaborators: me }] }] };
}

/** Work done on tickets that belong to no team, or written without one, isn't safe to show to teammates. */
const TEAMLESS_WORK = ["eod_note", "task_deleted"] as const;

/** The activity someone may see: their own, on tickets they see, in their teams, and their teammates' status. */
export async function activityFilter(scope: Scope): Promise<QueryFilter<IActivityLog> | null> {
  if (scope.teamIds === null) return null;
  const me = oid(scope.me);
  const people = oids(scope.peopleIds ?? []);
  // Naming deletedAt brings the deleted ones in too: their history stays readable.
  const tickets = await Task.find({ $and: [ticketFilter(scope)], deletedAt: { $not: { $type: "string" } } }).distinct("_id");
  return {
    $or: [
      { user: me },
      { actor: me },
      { task: { $in: tickets } },
      { task: null, team: { $in: oids(scope.teamIds) } },
      { task: null, team: null, type: { $nin: [...TEAMLESS_WORK] }, user: { $in: people } },
      { type: "status_change", user: { $in: people } },
    ],
  };
}

/** The people listed on the Team page: their teams', and those in no team yet, who still need a role or a team. */
export async function directoryFilter(scope: Scope): Promise<QueryFilter<IUser>> {
  if (scope.teamIds === null) return {};
  const teams = await Team.find().select("lead manager members.user").lean();
  const placed = teams.flatMap((t) => [...t.members.map((m) => m.user), t.lead, t.manager]).filter((id): id is Types.ObjectId => Boolean(id));
  return { $or: [{ _id: { $in: oids(scope.peopleIds ?? []) } }, { _id: { $nin: placed } }] };
}

const ticketNumbers = (text: string) => [...text.matchAll(/\bTT-(\d+)/gi)].map((m) => Number(m[1]));

/**
 * People in two teams write one EOD for both. This takes out the lines that name another team's ticket, so each team
 * reads only about its own. (Work described without a ticket number can't be recognised.)
 */
export async function linesFor(teamIds: string[], texts: string[]) {
  const numbers = [...new Set(texts.flatMap(ticketNumbers))];
  const elsewhere = new Set(
    numbers.length ? (await Task.find({ number: { $in: numbers }, team: { $nin: [null, ...oids(teamIds)] }, deletedAt: { $not: { $type: "string" } } }).select("number").lean()).map((t) => t.number) : [],
  );
  return (text: string) =>
    text
      .split("\n")
      .filter((line) => !ticketNumbers(line).some((n) => elsewhere.has(n)))
      .join("\n");
}
