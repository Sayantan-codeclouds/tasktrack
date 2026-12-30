import type { Context } from "grammy";
import { Types } from "mongoose";
import { Task, type ITask } from "../src/lib/models/Task";
import { User } from "../src/lib/models/User";
import { PRESENCE_LABEL, PRIORITY_LABEL, TASK_STATUS_LABEL, canEditTicket, ticketKey, type Position, type Presence, type Priority, type TaskStatus } from "../src/lib/constants";
import { addEodNote, createTask, setPresence, updateTask, type ActivityContext } from "../src/lib/services";
import { teamIdsForUser } from "../src/lib/teams";
import type { AiAction } from "./ai";

/**
 * What a message changes, with real ticket and people ids instead of the AI's short refs (T1, M2) — so it can be
 * applied right away, or kept with a question and applied when the sender taps an answer.
 */
export type Change =
  | { type: "set_status"; status: Presence; note: string | null }
  | { type: "eod_note"; text: string }
  | { type: "delete_task"; taskId: string }
  | {
      type: "update_task";
      taskId: string;
      progress: number | null;
      status: TaskStatus | null;
      note: string | null;
      addIds: string[];
      /** Missing on questions asked before these existed. */
      removeIds?: string[];
      assigneeId?: string | null;
      title?: string | null;
      /** "none" takes the deadline away. */
      dueDate?: string | null;
      priority?: Priority | null;
      /** Not one of the sender's own tickets: the website's edit rule applies. */
      checkEdit: boolean;
    }
  | {
      type: "create_task";
      title: string;
      description: string | null;
      assigneeId: string | null;
      helperIds: string[];
      dueDate: string | null;
      progress: number;
      status: TaskStatus | null;
      priority: Priority | null;
    };

type Person = { _id: Types.ObjectId; name: string; role: "admin" | "member"; position?: Position | null };
type TicketLike = Pick<ITask, "_id" | "title"> & { number?: number | null };

/** "TT-12 Fix invoice bug" for bot replies. */
export const ticket = (t: { number?: number | null; title: string }) => (t.number ? `${ticketKey(t.number)} ${t.title}` : t.title);

export function formatDue(d?: Date | null) {
  return d ? new Date(d).toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" }) : null;
}

const PRIORITY_MARK: Partial<Record<Priority, string>> = { urgent: " 🔴 Urgent", high: " 🟠 High" };

/** The website's edit rule, for tickets that aren't the sender's own. */
async function mayEdit(u: Person, t: ITask) {
  return canEditTicket(
    { _id: String(u._id), role: u.role, position: u.position ?? null, teamIds: await teamIdsForUser(u._id) },
    {
      team: t.team ? String(t.team) : null,
      assigneeId: t.assignee ? String(t.assignee) : null,
      createdById: t.createdBy ? String(t.createdBy) : null,
      collaboratorIds: (t.collaborators ?? []).map(String),
    },
  );
}

export interface Refs {
  tasks: { ref: string; task: TicketLike }[];
  members: { ref: string; member: { _id: Types.ObjectId; name: string } }[];
  /** Ids of tickets that aren't the sender's. */
  foreign: Set<string>;
}

/** Work for, or shared with, someone who isn't among the people here. */
export const namesStranger = (actions: AiAction[], refs: Refs) => {
  const unknown = (ref?: string | null) => Boolean(ref) && !refs.members.some((m) => m.ref === ref);
  return actions.some(
    (a) =>
      (a.type === "create_task" && (unknown(a.assignee) || a.collaborators?.some(unknown))) ||
      (a.type === "update_task" && (unknown(a.assignee) || a.addPeople?.some(unknown) || a.removePeople?.some(unknown))),
  );
};

/** The AI's actions with its refs looked up. Anything about a ticket that isn't there is dropped. */
export function toChanges(actions: AiAction[], refs: Refs): Change[] {
  const taskId = (ref: string) => {
    const t = refs.tasks.find((r) => r.ref === ref)?.task;
    return t ? String(t._id) : null;
  };
  const personId = (ref: string) => {
    const m = refs.members.find((r) => r.ref === ref)?.member;
    return m ? String(m._id) : null;
  };
  const people = (list?: string[] | null) => (list ?? []).map(personId).filter((id): id is string => Boolean(id));
  return actions.flatMap((a): Change[] => {
    switch (a.type) {
      case "set_status":
        return [{ type: a.type, status: a.status, note: a.note ?? null }];
      case "eod_note":
        return [{ type: a.type, text: a.text }];
      case "delete_task": {
        const id = taskId(a.task);
        return id ? [{ type: a.type, taskId: id }] : [];
      }
      case "update_task": {
        const id = taskId(a.task);
        if (!id) return [];
        return [
          {
            type: a.type,
            taskId: id,
            progress: a.progress ?? null,
            status: a.status ?? null,
            note: a.note ?? null,
            addIds: people(a.addPeople),
            removeIds: people(a.removePeople),
            assigneeId: a.assignee ? personId(a.assignee) : null,
            title: a.title?.trim() || null,
            dueDate: a.dueDate ?? null,
            priority: a.priority ?? null,
            checkEdit: refs.foreign.has(id),
          },
        ];
      }
      case "create_task":
        // For someone unknown: not made, rather than quietly given to the sender.
        if (a.assignee && !personId(a.assignee)) return [];
        return [
          {
            type: a.type,
            title: a.title.trim(),
            description: a.description ?? null,
            assigneeId: a.assignee ? personId(a.assignee) : null,
            helperIds: people(a.collaborators),
            dueDate: a.dueDate ?? null,
            progress: a.progress ?? 0,
            status: a.status ?? null,
            priority: a.priority ?? null,
          },
        ];
      default:
        return []; // questions and meeting calls aren't changes
    }
  });
}

/** One line per change, for "Did I get this right?". */
export function describeChanges(changes: Change[], refs: Refs) {
  const name = (id: string | null) => refs.members.find((m) => String(m.member._id) === id)?.member.name ?? null;
  const title = (id: string) => {
    const t = refs.tasks.find((r) => String(r.task._id) === id)?.task;
    return t ? ticket(t) : "a ticket";
  };
  return changes.map((c) => {
    switch (c.type) {
      case "set_status":
        return `Set you ${PRESENCE_LABEL[c.status].toLowerCase()}${c.note ? ` (${c.note})` : ""}`;
      case "eod_note":
        return "Save this as your EOD update";
      case "delete_task":
        return `Delete ${title(c.taskId)}`;
      case "create_task":
        return `New ticket: ${c.title}${name(c.assigneeId) ? ` → ${name(c.assigneeId)}` : ""}`;
      case "update_task": {
        const bits = [
          c.status && TASK_STATUS_LABEL[c.status],
          c.progress !== null && c.status !== "done" && `${c.progress}%`,
          c.addIds.length > 0 && `add ${c.addIds.map((id) => name(id) ?? "someone").join(", ")}`,
          c.removeIds?.length && `remove ${c.removeIds.map((id) => name(id) ?? "someone").join(", ")}`,
          c.assigneeId && `give to ${name(c.assigneeId) ?? "someone"}`,
          c.title && `rename to “${c.title}”`,
          c.dueDate && (c.dueDate === "none" ? "no deadline" : `due ${formatDue(new Date(c.dueDate))}`),
          c.priority && `${PRIORITY_LABEL[c.priority]} priority`,
        ].filter(Boolean);
        return `${title(c.taskId)}: ${bits.join(", ") || "add a note"}`;
      }
    }
  });
}

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** What really changed on a ticket, old → new, in one line. */
function whatChanged(before: ITask, after: ITask, names: Map<string, string>) {
  const who = (id: unknown) => (id ? (names.get(String(id)) ?? "someone") : "nobody");
  const ids = (t: ITask) => (t.collaborators ?? []).map(String);
  const added = ids(after).filter((id) => !ids(before).includes(id));
  // Someone who became the assignee hasn't left the ticket.
  const removed = ids(before).filter((id) => !ids(after).includes(id) && id !== String(after.assignee));
  return [
    before.title !== after.title && `renamed from “${before.title}”`,
    before.status !== after.status && `${TASK_STATUS_LABEL[before.status]} → ${TASK_STATUS_LABEL[after.status]}`,
    before.progress !== after.progress && `${before.progress}% → ${after.progress}%`,
    String(before.assignee ?? "") !== String(after.assignee ?? "") && `${who(before.assignee)} → ${who(after.assignee)}`,
    added.length > 0 && `added ${added.map(who).join(", ")}`,
    removed.length > 0 && `removed ${removed.map(who).join(", ")}`,
    String(before.dueDate ?? "") !== String(after.dueDate ?? "") && `due ${formatDue(before.dueDate) ?? "no date"} → ${formatDue(after.dueDate) ?? "no date"}`,
    before.priority !== after.priority && `priority ${PRIORITY_LABEL[before.priority]} → ${PRIORITY_LABEL[after.priority]}`,
  ]
    .filter(Boolean)
    .join(", ");
}

/**
 * Make the changes for `user`. New tickets are announced in the chat, under the message they came from. The rest is
 * handed back: `replies` to post, `done` (every change in words, for when the bot is spoken to and for its memory),
 * `problems` (what didn't happen) and `toDelete`, which always needs a separate confirmation.
 */
export async function applyChanges(ctx: Context, user: Person, changes: Change[], actx: ActivityContext, from: { chatId: string; messageId: number }) {
  const replies: string[] = [];
  const done: string[] = [];
  const problems: string[] = [];
  /** New tickets: already announced in the chat, so only for the memory. */
  const created: string[] = [];
  const already: string[] = [];
  const toDelete: ITask[] = [];
  let applied = 0;

  for (const c of changes) {
    try {
      if (c.type === "set_status") {
        if (await setPresence(user._id, c.status, c.note, actx)) {
          applied++;
          done.push(`✅ You're ${PRESENCE_LABEL[c.status].toLowerCase()}${c.note ? ` (${c.note})` : ""}`);
        }
      } else if (c.type === "eod_note") {
        if (await addEodNote(user._id, c.text, actx)) {
          applied++;
          done.push("✅ Saved to your EOD");
        }
      } else if (c.type === "delete_task") {
        const target = await Task.findById(c.taskId).lean();
        if (target && !toDelete.some((t) => String(t._id) === c.taskId)) toDelete.push(target);
      } else if (c.type === "update_task") {
        const target = await Task.findById(c.taskId).lean();
        if (!target) {
          problems.push("That ticket isn't there any more.");
          continue;
        }
        if (c.checkEdit && !(await mayEdit(user, target))) {
          problems.push(`🚫 Only the assignee, the creator, the team's Team Lead or a Manager can change ${ticket(target)}`);
          continue;
        }
        const on = [target.assignee, ...(target.collaborators ?? [])].map(String);
        const adding = c.addIds.filter((id) => !on.includes(id));
        const removing = c.removeIds ?? [];
        const newOwner = c.assigneeId && c.assigneeId !== String(target.assignee ?? "") ? c.assigneeId : null;
        const res = await updateTask(
          target._id,
          {
            progress: c.progress,
            status: c.status,
            note: c.note,
            ...(adding.length || removing.length
              ? { collaboratorIds: [...(target.collaborators ?? []), ...adding].filter((id) => !removing.includes(String(id))) }
              : {}),
            ...(newOwner ? { assigneeId: newOwner } : {}),
            ...(c.title ? { title: c.title } : {}),
            ...(c.dueDate ? { dueDate: c.dueDate === "none" ? null : new Date(c.dueDate) } : {}),
            ...(c.priority ? { priority: c.priority } : {}),
          },
          actx,
        );
        if (!res?.changed) {
          problems.push(`ℹ️ Already so: ${ticket(target)} is ${TASK_STATUS_LABEL[target.status]}, ${target.progress}%`);
          continue;
        }
        applied++;
        const involved = [target.assignee, res.task.assignee, ...(target.collaborators ?? []), ...(res.task.collaborators ?? [])].flatMap((id) => (id ? [id] : []));
        const names = new Map((await User.find({ _id: { $in: involved } }).select("name").lean()).map((n) => [String(n._id), n.name]));
        const what = whatChanged(target, res.task, names);
        done.push(`✅ ${ticket(res.task)}${what ? `: ${what}` : ""}${c.note ? ` (${c.note})` : ""}`);
        // In a group chat a reaction is enough for progress; who has the ticket, and until when, is worth saying.
        if (adding.length) replies.push(`👥 ${ticket(res.task)} — added ${adding.map((id) => names.get(id)).filter(Boolean).join(", ")}`);
        if (newOwner) replies.push(`👤 ${ticket(res.task)} → ${names.get(newOwner) ?? "someone"}`);
        if (c.dueDate && String(target.dueDate ?? "") !== String(res.task.dueDate ?? "")) replies.push(`📅 ${ticket(res.task)} — ${formatDue(res.task.dueDate) ? `due ${formatDue(res.task.dueDate)}` : "no deadline"}`);
        if (res.task.status === "done" && target.status !== "done") replies.push(`✅ Done: ${ticket(res.task)}`);
        else if (res.task.status === "blocked" && target.status !== "blocked") replies.push(`⛔ Blocked: ${ticket(res.task)}${c.note ? ` — ${c.note}` : ""}`);
      } else {
        const assigneeId = new Types.ObjectId(c.assigneeId ?? String(user._id));
        // Only within the same team: "already open" would otherwise name another team's ticket.
        const duplicate = await Task.findOne({
          assignee: assigneeId,
          ...(actx.teamId ? { team: actx.teamId } : String(assigneeId) === String(user._id) ? {} : { team: null }),
          status: { $ne: "done" },
          title: { $regex: `^${escapeRegex(c.title)}$`, $options: "i" },
        })
          .select("number title")
          .lean();
        if (duplicate) {
          already.push(ticket(duplicate));
          continue;
        }
        const task = await createTask(
          {
            title: c.title,
            description: c.description,
            assigneeId,
            createdById: user._id,
            teamId: actx.teamId,
            collaboratorIds: c.helperIds,
            dueDate: c.dueDate ? new Date(c.dueDate) : null,
            progress: c.progress,
            status: c.status,
            priority: c.priority,
            telegramChatId: from.chatId,
            telegramMessageId: from.messageId,
          },
          actx,
        );
        applied++;
        const names = new Map((await User.find({ _id: { $in: [assigneeId, ...task.collaborators] } }).select("name").lean()).map((p) => [String(p._id), p.name]));
        const who = [assigneeId, ...task.collaborators].map((id) => names.get(String(id))).filter(Boolean).join(" + ");
        const due = formatDue(task.dueDate);
        const sent = await ctx.reply(`🆕 ${ticket(task)} → ${who}${due ? ` (due ${due})` : ""}${PRIORITY_MARK[task.priority] ?? ""}`, {
          reply_parameters: { message_id: from.messageId, allow_sending_without_reply: true },
        });
        created.push(`🆕 ${ticket(task)} → ${who}${due ? ` (due ${due})` : ""}`);
        await Task.updateOne({ _id: task._id }, { telegramBotMessageId: sent.message_id }, { timestamps: false });
      }
    } catch (err) {
      console.error("[bot] failed to apply", c, err);
      problems.push("⚠️ Something went wrong with one of the changes. Please check it on the tracker.");
    }
  }
  if (already.length) problems.push(`ℹ️ Already open: ${already.join("; ")}`);
  return { applied, replies, done, created, problems, toDelete };
}
