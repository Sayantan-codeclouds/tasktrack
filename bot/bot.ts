import { Bot, InlineKeyboard, InputFile, type BotConfig, type Context } from "grammy";
import type { ChatMember } from "grammy/types";
import type { Types } from "mongoose";
import { User, type IUser } from "../src/lib/models/User";
import { isBlocked } from "../src/lib/models/BlockedIdentity";
import { Task } from "../src/lib/models/Task";
import { Team, type ITeam } from "../src/lib/models/Team";
import {
  POSITION_GROUP,
  POSITION_LABEL,
  POSITION_RANK,
  PRESENCE_LABEL,
  TASK_STATUS_LABEL,
  canDeleteAnyTicket,
  isManagerOrAbove,
  rankOf,
  ticketKey,
  type Position,
  type Presence,
} from "../src/lib/constants";
import { addEodNote, createTask, deleteTask, logActivity, setPresence, updateTask } from "../src/lib/services";
import { buildTeamReport, formatReportText } from "../src/lib/reports";
import { buildEodPage, eodFileName, markEodDownloaded, type EodPage } from "../src/lib/eod";
import { renderEodPdf } from "../src/lib/eodPdf";
import { adminUserIds } from "../src/lib/admin";
import { addDays, formatDay } from "../src/lib/time";
import { PendingQuestion, type IPendingQuestion } from "../src/lib/models/PendingQuestion";
import {
  addMember,
  addPending,
  claimPendingMemberships,
  linkTeamChat,
  migrateChatId,
  removeMember,
  removePending,
  teamForChat,
  teamIdsForUser,
  todayForTeam,
  todayForUser,
  unlinkTeamChat,
  type TelegramPerson,
} from "../src/lib/teams";
import { answerQuestion, interpretMessage, plainKeys } from "./ai";
import { askContext, overlap, wordsOf } from "./ask";
import { groupTicketFilter, scopeFor, ticketFilter } from "../src/lib/visibility";
import { connectDB } from "../src/lib/db";
import { applyChanges, describeChanges, formatDue, namesStranger, ticket, toChanges, type Change, type Refs } from "./changes";
import { recall, remember, type Turn } from "./memory";
import { createResetLink } from "../src/lib/passwordReset";
import { buildTeamPack, sendTeamPack } from "./scheduler";
import { overseenTeams } from "../src/lib/oversight";

const MIN_CONFIDENCE = Number(process.env.AI_MIN_CONFIDENCE ?? 0.6);
const TIME_ZONE = process.env.APP_TIMEZONE || "UTC";

type TeamDoc = ITeam;
type UserDoc = IUser & { save(): Promise<unknown> };

// ---------- helpers ----------

/** Private chats always work; groups only once they're connected to a team. */
async function scopeOf(ctx: Context): Promise<{ ok: boolean; team: TeamDoc | null }> {
  const chat = ctx.chat;
  if (!chat) return { ok: false, team: null };
  if (chat.type === "private") return { ok: true, team: null };
  const team = await teamForChat(chat.id);
  return { ok: Boolean(team), team };
}

/**
 * The team this message counts for: the group's team, or — in a private chat — the sender's team
 * when they're in exactly one, so DM'd EOD notes and tickets still reach that team's EOD / EOW.
 */
async function teamIdFor(scope: { team: TeamDoc | null }, userId: Types.ObjectId) {
  if (scope.team) return scope.team._id;
  const ids = await teamIdsForUser(userId);
  return ids.length === 1 ? ids[0] : null;
}

const notConnectedWarned = new Set<number>();
async function warnNotConnected(ctx: Context) {
  if (!ctx.chat || notConnectedWarned.has(ctx.chat.id)) return;
  notConnectedWarned.add(ctx.chat.id);
  await ctx.reply(
    "This group isn't connected to a team yet.\n" +
      "A Manager can connect it: open the Team page in the tracker → your team → “Connect Telegram group”, then send /link CODE here.",
  );
}

async function findSender(ctx: Context) {
  if (!ctx.from) return null;
  return User.findOne({ telegramId: String(ctx.from.id) });
}

/** Keep the stored @username fresh and record that the person was active. */
async function touch(user: UserDoc, ctx: Context) {
  user.lastSeenAt = new Date();
  const username = ctx.from?.username ?? null;
  if (username !== (user.telegramUsername ?? null)) user.telegramUsername = username;
  await user.save();
}

/** Someone talking in a team's group belongs to that team (covers people who were there before the bot). */
async function ensureMember(team: TeamDoc | null, user: UserDoc) {
  if (!team || team.members.some((m) => String(m.user) === String(user._id))) return;
  await addMember(team._id, user._id, "telegram", { source: "telegram", teamId: team._id }, "active in the Telegram group");
}

/** Someone's open tickets. In a team's group only that team's, because everyone there can read them. */
async function openTasksFor(userId: Types.ObjectId, team: TeamDoc | null) {
  const here = team ? groupTicketFilter(team._id, userId) : {};
  return Task.find({ $and: [here, { $or: [{ assignee: userId }, { collaborators: userId }] }], status: { $ne: "done" } })
    .sort({ createdAt: 1 })
    .lean();
}

async function react(ctx: Context, emoji: "👍" | "🤔" | "✍") {
  try {
    await ctx.react(emoji);
  } catch {
    // Reactions can be disabled in a chat; that's fine.
  }
}

type Deleter = { _id: Types.ObjectId; role: "admin" | "member"; position?: Position | null };
/** Same rule as the website: the ticket's creator, or a Manager and above. */
const mayDelete = (u: Deleter, t: { createdBy?: Types.ObjectId | null }) =>
  canDeleteAnyTicket({ _id: String(u._id), role: u.role, position: u.position ?? null }) || String(t.createdBy ?? "") === String(u._id);

/** "Delete these tasks" → a confirm button first; nothing is deleted until it's tapped. */
async function askToDelete(ctx: Context, user: Deleter, tasks: { number?: number | null; title: string; createdBy?: Types.ObjectId | null }[]) {
  const allowed = tasks.filter((t) => t.number && mayDelete(user, t)).slice(0, 12);
  const denied = tasks.filter((t) => !mayDelete(user, t));
  const reply_parameters = ctx.msg ? { message_id: ctx.msg.message_id } : undefined;
  if (denied.length)
    await ctx.reply(`🚫 Only the person who created a ticket, or a Manager, can delete it:\n${denied.map((t) => `• ${ticket(t)}`).join("\n")}`, { reply_parameters });
  if (!allowed.length) return;
  await ctx.reply(`🗑 Delete ${allowed.length === 1 ? "this ticket" : `these ${allowed.length} tickets`}?\n${allowed.map((t) => `• ${ticket(t)}`).join("\n")}`, {
    reply_parameters,
    reply_markup: new InlineKeyboard().text("🗑 Delete", `del:${allowed.map((t) => t.number).join(",")}`).text("Cancel", "del:no"),
  });
}

const notLinkedWarned = new Set<number>();
async function warnNotLinked(ctx: Context) {
  if (!ctx.from || notLinkedWarned.has(ctx.from.id)) return;
  notLinkedWarned.add(ctx.from.id);
  await ctx.reply(
    `👋 ${ctx.from.first_name}, your Telegram isn't linked to the tracker yet.\n` +
      `Open your Profile page in the tracker, click "Link Telegram", then send me /link CODE.`,
    ctx.msg ? { reply_parameters: { message_id: ctx.msg.message_id } } : undefined,
  );
}

/**
 * Links the sender's Telegram to the tracker account that owns `code` (from Profile → Link Telegram).
 * False if no account has that code.
 */
async function linkPerson(ctx: Context, code: string) {
  const isGroup = ctx.chat?.type !== "private";
  const user = await User.findOne({ linkCode: code, linkCodeExpires: { $gt: new Date() } });
  if (user) {
    const telegramId = String(ctx.from!.id);
    if (await isBlocked({ telegramId })) return true;
    const existing = await User.findOne({ telegramId, _id: { $ne: user._id } });
    if (existing) {
      existing.telegramId = null;
      existing.telegramUsername = null;
      await existing.save();
    }
    user.telegramId = telegramId;
    user.telegramUsername = ctx.from!.username ?? null;
    user.linkCode = null;
    user.linkCodeExpires = null;
    await user.save();
    notLinkedWarned.delete(ctx.from!.id);

    const team = isGroup && ctx.chat ? await teamForChat(ctx.chat.id) : null;
    await logActivity(
      {
        type: "account_linked",
        user: user._id,
        message: `${user.name} linked Telegram${user.telegramUsername ? ` @${user.telegramUsername}` : ""}`,
      },
      { source: "telegram", teamId: team?._id },
    );
    // Join every team group they were already waiting in, plus this one.
    const joined = await claimPendingMemberships(user._id, telegramId);
    if (team && (await addMember(team._id, user._id, "telegram", { source: "telegram", teamId: team._id }, "linked their account"))) {
      joined.push(team.name);
    }
    const teams = [...new Set(joined)];
    await ctx.reply(
      `✅ Linked! Hi ${user.name} — your updates will now show on the tracker.` +
        (teams.length ? `\nYou're in: ${teams.join(", ")}` : ""),
    );
    return true;
  }
  return false;
}

/** Parses "/cmd rest of text" → "rest of text" (handles /cmd@BotName). */
const argsOf = (ctx: Context) => (typeof ctx.match === "string" ? ctx.match.trim() : "");

const isIn = (m: ChatMember) =>
  m.status === "member" || m.status === "administrator" || m.status === "creator" || (m.status === "restricted" && m.is_member);

// ---------- membership sync ----------

async function handleJoin(ctx: Context, team: TeamDoc, person: TelegramPerson, greet: boolean) {
  const user = await User.findOne({ telegramId: String(person.id) });
  if (user) {
    const added = await addMember(team._id, user._id, "telegram", { source: "telegram", teamId: team._id }, "added to the Telegram group");
    if (added && greet) await ctx.reply(`👋 Welcome ${user.name}! You're now in ${team.name} on the tracker.`);
  } else if (!(await isBlocked({ telegramId: String(person.id) }))) {
    await addPending(team._id, person);
    if (greet) {
      await ctx.reply(
        `👋 Welcome ${person.first_name}! To appear in ${team.name} on the tracker:\n` +
          `1. Sign up on the tracker website\n2. Profile → “Link Telegram”\n3. Send /link CODE here or to me privately`,
      );
    }
  }
}

async function handleLeave(team: TeamDoc, person: TelegramPerson, how: string) {
  const user = await User.findOne({ telegramId: String(person.id) }).select("_id").lean();
  if (user) await removeMember(team._id, user._id, { source: "telegram", teamId: team._id }, how);
  await removePending(team._id, person.id);
}

// Notes the shared actions hand back (see noteFor / the /menu buttons).
const SENT_PRIVATELY = "📩 Sent to you privately.";
const NOT_LINKED = "NOT_LINKED";

/** Tags that mean a group of the team's people: @all, @developers, @designers, @leads, @managers. */
const GROUP_TAG_ROLES: Record<string, "all" | "development" | "design" | "lead" | "management"> = {
  all: "all",
  everyone: "all",
  team: "all",
  developers: "development",
  developer: "development",
  devs: "development",
  dev: "development",
  designers: "design",
  designer: "design",
  leads: "lead",
  lead: "lead",
  tl: "lead",
  managers: "management",
  manager: "management",
  management: "management",
};
// Not inside an email address or a longer @name (@alliance).
const GROUP_TAG = /(?<![\w@])@(all|everyone|team|developers|developer|devs|dev|designers|designer|leads|lead|tl|managers|manager|management)\b(?![.\w])/gi;

const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** "join our team call", "team meeting now", "standup", "huddle", "meeting link" — calling the team in. */
const MEETING_CALL =
  /\b(join|hop on|come on|get on)\b.{0,15}\b(our|team)( team)? (call|meet|meeting)\b|\b(team call|team meeting|standup|stand-up|huddle) (now|in \d+)|\b(join|hop on).{0,15}\b(standup|stand-up|huddle)\b|@(all|everyone)\b.{0,30}\b(call|meeting|meet)\b|\b(team )?meeting link\b/i;

/**
 * Looks like it was meant for the tracker: a ticket key, a list of jobs ("Tasks:" / "1. …"), or a tracker word next to
 * an @person or ticket. If nothing comes of such a message, the bot reacts 🤔 instead of staying silent.
 */
function looksLikeInstruction(text: string) {
  const key = /\b[A-Z]{2,5}-\d+\b/.test(text);
  const list = /^\s*(tasks?|todo|to do|today|plan|eod)\s*:/im.test(text) || (text.match(/^\s*(\d+[.)]|[-•*])\s+\S/gm)?.length ?? 0) >= 2;
  const verb = /\b(add|assign|reassign|move|remove|create|done|completed?|finished|blocked|progress|\d{1,3}\s?%)/i.test(text);
  // "@ravi done?" is a question to Ravi, not to the bot.
  return key || list || (verb && /@\w{3,}/.test(text) && !text.includes("?"));
}

/** "ok", "haha", "👍": nothing for the tracker in it, so in a group it isn't worth one of the AI's limited requests. */
const isChatter = (text: string) =>
  !/[\p{L}\p{N}]/u.test(text) ||
  /^(ok(ay)?|k|lol|lmao|(ha)+h?|he(he)+|hm+|thanks?( you| u)?( so much| a lot)?|thx|ty|tysm|np|no problem|welcome|cool|nice( one)?|great|awesome|perfect|wow|yes|yep|yeah|ya|no|nope|sure|noted|congrats|congratulations|same|true|right|exactly|good (one|job)|well done)[\s!.,)(:😀-🙏👍]*$/iu.test(text);

/** How long after the bot's last words an untagged group message may still be part of the conversation. */
const TALKING_MS = 10 * 60_000;

/** Sounds like something was changed: only allowed out if something was. */
const CLAIMS_A_CHANGE =
  /^(done|updated|marked|created|added|assigned|deleted|moved|saved|noted down|all set)\b|\bI(['’]ve| have| just| already)* (updated|marked|created|added|assigned|reassigned|deleted|removed|moved|renamed|set|saved|changed|sent|notified|reminded|logged)\b/i;

/**
 * The tickets a single update could equally be about, going by the words used. Empty when it's clear: a ticket key, a reply
 * to the ticket's message, words that fit one ticket best, or no title words at all ("make it 90", from the conversation).
 */
function lookalikes<T extends { _id: Types.ObjectId; title: string }>(changes: Change[], text: string, mine: T[], isReply: boolean): T[] {
  const [c] = changes;
  if (changes.length !== 1 || c.type !== "update_task" || isReply || /\bTT-\d+\b/i.test(text)) return [];
  const words = wordsOf(text);
  const chosen = mine.find((t) => String(t._id) === c.taskId);
  const score = chosen ? overlap(chosen.title, words) : 0;
  if (!score) return [];
  const same = mine.filter((t) => overlap(t.title, words) >= score);
  return same.length > 1 ? same.slice(0, 3) : [];
}

/** Only repeats the ✅ line that follows it ("Got it, updated to 85%."). */
const REPEATS_THE_CHANGE = /%|\b(updat|mark|chang|mov|renam|revert|restor|(re)?assign|add|creat|set|saved?|logged)(e|ed|d|ing|s)?\b|\bdeadline|\bdue\b/i;

const PRESENCE_MARK: Record<Presence, string> = { online: "🟢", break: "☕", offline: "🔴" };
const APP_URL = process.env.APP_URL?.replace(/\/$/, "") || null;

/** The /menu buttons ("m:<action>", handled in createBot), plus a link to the tracker. */
function menuKeyboard() {
  const kb = new InlineKeyboard()
    .text("🟢 Online", "m:online")
    .text("☕ Break", "m:break")
    .text("🔴 Offline", "m:offline")
    .row()
    .text("📋 My tasks", "m:tasks")
    .text("📝 Write EOD", "m:eod")
    .row()
    .text("📄 My EOD (PDF)", "m:myeod")
    .text("📄 My EOW (PDF)", "m:myeow")
    .row()
    .text("📄 Yesterday's EOD (PDF)", "m:myeody")
    .row()
    .text("📊 Team EOD", "m:report")
    .text("📊 Team EOW", "m:reportw")
    .row()
    .text("📥 Everyone's EODs", "m:teameod")
    .text("📥 Everyone's EOWs", "m:teameow")
    .row()
    .text("📹 Team meeting", "m:meet")
    .row()
    .text("🔑 Forgot password", "m:forgot")
    .text("❓ All commands", "m:help");
  if (APP_URL) kb.row().url("🌐 Open the tracker", APP_URL);
  return kb;
}

// ---------- the bot ----------

const HELP = `I track your team's status and tickets from this chat.

Just talk normally — I'll understand things like:
• "Good morning, starting now" → Online
• "Lunch, back in 30" → On break
• "Login page is about 70% done" → Progress
• "@ravi please build the payment API by Friday" → New ticket for Ravi
• "Finished the dashboard, logging off" → Done + Offline
• "Tasks: 1. Badges 2. Hawaii shipping" → A ticket for each
• "Badges, add @priya" → Priya added to that ticket
• "Push it to Friday", "give it to Ravi", "make it urgent", "undo that" → I remember what we were talking about
• If I'm not sure what you mean, I'll ask — tap an answer, or reply to my question
• "Delete TT-31 and TT-32" (or "delete these" as a reply) → Deleted after you confirm; restore from the board's 🗑 Deleted column

Ask me about the work and I'll answer from the tracker:
• "What's the progress on Auxre?"
• "Who's working on the PrivateLabelNutra website?"
• "What did we finish today?" · "What's blocked?" · "Who's online?"
In a group I answer questions for the team (not ones you ask a teammate). @mention me or use /ask to be sure.

Tag a group: @all, @developers, @designers, @leads or @managers and I'll tag each of those people so they're notified.
"@all please join our team call" also gets the team's meeting link.

Teams: each team has its own group. Add people to the group and they join the team on the tracker.

Commands (if you want to be exact) — or send /menu for buttons:
/menu — buttons for everything below
/online [note] · /break [note] · /offline [note]
/tasks — your open tickets
/progress <#> <percent> [note] — e.g. /progress 2 80
/done <#> — mark a ticket done
/new <title> — create a ticket for yourself
/eod <text> — your end-of-day update (or just start a message with "EOD:")
/ask <question> — ask about tickets, progress, who's on what
/meet — the team's meeting link
/report · /report week — this team's EOD / EOW summary
/myeod · /myeod yesterday · /myeod week — your own EOD / EOW as a PDF, sent to you privately (edit it on the website's EOD / EOW page)
/teameod · /teameod week — Team Leads and Managers: every person's EOD / EOW PDF, sent privately
/forgotpass — forgot your tracker password? I'll send you a reset link privately
/link <CODE> — link your account, or connect this group to a team
/chatid — show this chat's id`;

/** Telegram's limit for one message. */
const MAX_MESSAGE = 4096;

/** The original message, for the activity log. Outside a group, only the person who wrote it can read it there. */
const said = (ctx: Context, text: string | null | undefined) => ({
  rawText: text ?? null,
  rawInGroup: ctx.chat?.type === "group" || ctx.chat?.type === "supergroup",
});

export function createBot(token: string, options?: BotConfig<Context>) {
  const bot = new Bot(token, options);

  // Everything the bot sends, wherever it's sent from:
  // · still arrives if the message it replies to was deleted meanwhile;
  // · is cut into several messages, between lines, if it's longer than Telegram allows.
  bot.api.config.use(async (send, method, payload, signal) => {
    const p = payload as { text?: string; parse_mode?: string; reply_parameters?: object; reply_markup?: object };
    if (p.reply_parameters) p.reply_parameters = { allow_sending_without_reply: true, ...p.reply_parameters };
    if (method !== "sendMessage" || !p.text || p.text.length <= MAX_MESSAGE || p.parse_mode) return send(method, payload, signal);
    const parts = [""];
    for (const line of p.text.split("\n").flatMap((l) => l.match(/[^]{1,4000}/g) ?? [""])) {
      if (parts[parts.length - 1].length + line.length + 1 > MAX_MESSAGE) parts.push(line);
      else parts[parts.length - 1] += (parts[parts.length - 1] ? "\n" : "") + line;
    }
    const last = parts.pop()!;
    const { reply_markup: _buttons, ...plain } = p;
    for (const text of parts) await send(method, { ...plain, text } as typeof payload, signal);
    return send(method, { ...p, text: last } as typeof payload, signal);
  });

  // Telegram delivers a message again if it isn't sure it arrived: once is enough.
  const seen = new Set<number>();
  // One person's messages in a chat are handled in the order they were sent, each after the one before is finished.
  // Otherwise "login 50%" can land after "sorry, 80%" when the AI is slower on the first.
  const queue = new Map<string, Promise<void>>();
  bot.use(async (ctx, next) => {
    const id = ctx.update.update_id;
    if (seen.has(id)) return;
    seen.add(id);
    if (seen.size > 1000) seen.delete(seen.values().next().value!);

    const key = `${ctx.chat?.id}:${ctx.from?.id}`;
    const before = queue.get(key) ?? Promise.resolve();
    let finished = () => {};
    const mine = new Promise<void>((r) => (finished = r));
    queue.set(key, mine);
    try {
      await before;
      // The first message after a restart may come before anything else has opened the database.
      await connectDB();
      await next();
    } finally {
      finished();
      if (queue.get(key) === mine) queue.delete(key);
    }
  });

  // "Open Telegram" on the Profile page opens t.me/<bot>?start=link_<CODE>: tapping Start links the account.
  bot.command("start", async (ctx) => {
    const payload = argsOf(ctx);
    if (/^link_[A-Z0-9]+$/i.test(payload)) {
      if (await linkPerson(ctx, payload.slice(5).toUpperCase())) return;
      return ctx.reply("❌ That link has expired. On the tracker's Profile page, press “Open Telegram” again.");
    }
    return ctx.reply(HELP, { reply_markup: menuKeyboard() });
  });
  bot.command("help", (ctx) => ctx.reply(HELP, { reply_markup: menuKeyboard() }));

  // /menu → buttons for everything. A button always acts for whoever taps it, so one menu in a group serves everyone.
  bot.command("menu", (ctx) =>
    ctx.reply("📋 Menu — tap a button. It acts for you, whoever posted the menu.", { reply_markup: menuKeyboard() }),
  );

  // The confirm buttons under "Delete these tickets?". Whoever taps is checked again, so only the creator or a Manager can.
  bot.callbackQuery(/^del:(no|\d+(?:,\d+)*)$/, async (ctx) => {
    if (ctx.match[1] === "no") {
      await ctx.editMessageText("Cancelled — nothing was deleted.").catch(() => {});
      return ctx.answerCallbackQuery();
    }
    const user = await findSender(ctx);
    if (!user) return ctx.answerCallbackQuery({ text: "Link your Telegram to the tracker first.", show_alert: true });
    const tasks = await Task.find({ number: { $in: ctx.match[1].split(",").map(Number) } }).lean();
    const mine = tasks.filter((t) => mayDelete(user, t));
    if (!mine.length)
      return ctx.answerCallbackQuery({ text: tasks.length ? "Only the person who created these tickets, or a Manager, can delete them." : "Already deleted.", show_alert: true });
    for (const t of mine) await deleteTask(t._id, { source: "telegram", actorId: user._id, teamId: t.team ?? null });
    await remember(ctx, null, `✅ Deleted ${mine.map((t) => ticket(t)).join(", ")}`);
    const left = tasks.filter((t) => !mine.includes(t));
    await ctx
      .editMessageText(
        `🗑 Deleted by ${user.name}:\n${mine.map((t) => `• ${ticket(t)}`).join("\n")}\n(Restore from the board's 🗑 Deleted column.)` +
          (left.length ? `\n\nNot deleted (only their creator or a Manager can):\n${left.map((t) => `• ${ticket(t)}`).join("\n")}` : ""),
      )
      .catch(() => {});
    await ctx.answerCallbackQuery();
  });

  // The answer buttons under a question the bot asked. Only the person it asked can answer, once.
  bot.callbackQuery(/^q:([a-f0-9]{24}):(\d|no)$/, async (ctx) => {
    const [, id, pick] = ctx.match;
    const asked = await PendingQuestion.findById(id).lean();
    if (!asked) {
      await ctx.editMessageReplyMarkup().catch(() => {});
      return ctx.answerCallbackQuery({ text: "This question was already answered or has expired." });
    }
    if (asked.telegramId !== String(ctx.from.id)) return ctx.answerCallbackQuery({ text: "This question is for whoever sent the message.", show_alert: true });
    const user = await findSender(ctx);
    if (!user) return ctx.answerCallbackQuery({ text: "Link your Telegram to the tracker first.", show_alert: true });
    // Taking it out first means a double tap can't apply it twice.
    if (!(await PendingQuestion.findOneAndDelete({ _id: asked._id }))) return ctx.answerCallbackQuery();
    await ctx.answerCallbackQuery().catch(() => {});

    const option = pick === "no" ? null : asked.options[Number(pick)];
    if (!option) {
      await ctx.editMessageText(`${asked.question}\n\n✖️ OK, nothing changed.`).catch(() => {});
      await remember(ctx, null, "(They tapped No, so nothing was changed.)");
      return;
    }
    const res = await applyChanges(
      ctx,
      user,
      option.actions as Change[],
      { source: "telegram", actorId: user._id, ...said(ctx, asked.text), aiConfidence: asked.confidence, teamId: asked.team ?? null },
      { chatId: asked.chatId, messageId: asked.sourceMessageId },
    );
    const outcome = [...res.done, ...res.problems].join("\n") || (res.applied || res.toDelete.length ? `✅ ${option.label}` : "Nothing needed changing.");
    await ctx.editMessageText(`${asked.question}\n\n${outcome}`).catch(() => {});
    await remember(ctx, null, [...res.created, ...res.done, ...res.problems].join("\n") || null);
    if (res.toDelete.length) await askToDelete(ctx, user, res.toDelete);
  });

  bot.callbackQuery(/^m:(\w+)$/, async (ctx) => {
    const action = ctx.match[1];
    let note: string | null = null;
    switch (action) {
      case "online":
      case "break":
      case "offline":
        note = await setMyPresence(ctx, action, null, null);
        break;
      case "tasks":
        note = await replyMyTasks(ctx);
        break;
      case "myeod":
      case "myeow":
        note = await sendMyEod(ctx, action === "myeod" ? "day" : "week");
        break;
      case "myeody":
        note = await sendMyEod(ctx, "day", true);
        break;
      case "teameod":
      case "teameow":
        note = await sendTeamEods(ctx, action === "teameod" ? "day" : "week");
        break;
      case "report":
      case "reportw":
        note = await replyTeamReport(ctx, action === "report" ? "day" : "week");
        break;
      case "eod":
        await ctx.reply(
          `📝 Write your EOD: send /eod followed by what you did (or start a message with "EOD:")` +
            (APP_URL ? `, or fill it in on the tracker: ${APP_URL}/eod` : "."),
          { link_preview_options: { is_disabled: true } },
        );
        break;
      case "forgot":
        note = await sendResetLink(ctx);
        break;
      case "meet":
        note = await replyMeeting(ctx);
        break;
      case "help":
        await ctx.reply(HELP);
        break;
    }
    if (note === NOT_LINKED) {
      await warnNotLinked(ctx);
      note = "Link your Telegram first — see my message.";
    }
    // Long notes don't fit a pop-up: show them as an alert the person dismisses.
    await ctx.answerCallbackQuery(note ? { text: note, show_alert: note.length > 60 } : undefined).catch(() => {});
  });
  bot.command("chatid", (ctx) => ctx.reply(`This chat's id is ${ctx.chat.id}`));

  // One command for both: a person's code links their account, a team's code connects this group.
  bot.command("link", async (ctx) => {
    const code = argsOf(ctx).toUpperCase();
    if (!code) return ctx.reply("Send /link CODE — get the code from the tracker (Profile page, or Team page for a group).");
    const isGroup = ctx.chat.type !== "private";
    const removeCode = () => (isGroup ? ctx.deleteMessage().catch(() => {}) : undefined);

    // 1) A person's code
    if (await linkPerson(ctx, code)) {
      await removeCode();
      return;
    }

    // 2) A team's code → connect this group
    if (!isGroup) {
      if (await Team.exists({ linkCode: code, linkCodeExpires: { $gt: new Date() } })) {
        return ctx.reply("That's a team code — send it inside the team's Telegram group, not here.");
      }
      return ctx.reply("❌ That code is invalid or expired. Generate a new one in the tracker.");
    }
    const sender = await findSender(ctx);
    const result = await linkTeamChat(code, { id: ctx.chat.id, title: "title" in ctx.chat ? ctx.chat.title : undefined }, {
      source: "telegram",
      actorId: sender?._id ?? null,
    });
    if (!result) return ctx.reply("❌ That code is invalid or expired. Generate a new one in the tracker.");
    if ("error" in result) return ctx.reply(`❌ ${result.error}`);

    notConnectedWarned.delete(ctx.chat.id);
    if (sender) await addMember(result.team._id, sender._id, "telegram", { source: "telegram", teamId: result.team._id }, "connected the group");
    await ctx.reply(
      `✅ This group is now connected to team ${result.team.name}.\n\n` +
        `• Add people to this group and they join ${result.team.name} on the tracker; remove them and they leave.\n` +
        `• People already here are added the first time they send a message.\n` +
        `• Everyone needs to link their own account once: Profile → “Link Telegram” → send /link CODE here.`,
    );
    await removeCode();
  });

  /** Set the asker's status (from /online etc. or a /menu button). */
  async function setMyPresence(ctx: Context, presence: Presence, note: string | null, rawText: string | null): Promise<string | null> {
    const scope = await scopeOf(ctx);
    if (!scope.ok) {
      await warnNotConnected(ctx);
      return null;
    }
    const user = await findSender(ctx);
    if (!user) return NOT_LINKED;
    await touch(user, ctx);
    await ensureMember(scope.team, user);
    await setPresence(user._id, presence, note, { source: "telegram", ...said(ctx, rawText), teamId: scope.team?._id });
    return `${PRESENCE_MARK[presence]} You're ${PRESENCE_LABEL[presence].toLowerCase()}`;
  }

  function presenceCommand(presence: Presence) {
    return async (ctx: Context) => {
      const note = await setMyPresence(ctx, presence, argsOf(ctx) || null, ctx.msg?.text ?? null);
      if (note === NOT_LINKED) return warnNotLinked(ctx);
      if (note) await react(ctx, "👍");
    };
  }
  bot.command("online", presenceCommand("online"));
  bot.command("break", presenceCommand("break"));
  bot.command("offline", presenceCommand("offline"));

  /** List the asker's open tickets in the chat. */
  async function replyMyTasks(ctx: Context): Promise<string | null> {
    const scope = await scopeOf(ctx);
    if (!scope.ok) {
      await warnNotConnected(ctx);
      return null;
    }
    const user = await findSender(ctx);
    if (!user) return NOT_LINKED;
    const tasks = await openTasksFor(user._id, scope.team);
    if (!tasks.length) {
      await ctx.reply(scope.team ? `${user.name}, you have no open tickets in ${scope.team.name} 🎉` : `${user.name}, you have no open tickets 🎉`);
      return null;
    }
    const lines = tasks.map((t, i) => {
      const due = formatDue(t.dueDate);
      return `${i + 1}. ${ticket(t)} — ${TASK_STATUS_LABEL[t.status]}, ${t.progress}%${due ? ` (due ${due})` : ""}`;
    });
    await ctx.reply(`${user.name}'s open tickets${scope.team ? ` in ${scope.team.name}` : ""}:\n${lines.join("\n")}`);
    return null;
  }
  bot.command("tasks", async (ctx) => noteFor(ctx, await replyMyTasks(ctx)));

  async function taskByIndex(ctx: Context, userId: Types.ObjectId, team: TeamDoc | null, raw: string | undefined) {
    const n = Number(raw);
    const tasks = await openTasksFor(userId, team);
    if (!Number.isInteger(n) || n < 1 || n > tasks.length) {
      await ctx.reply("Ticket number not found — use /tasks to see the numbers.");
      return null;
    }
    return tasks[n - 1];
  }

  bot.command("progress", async (ctx) => {
    const scope = await scopeOf(ctx);
    if (!scope.ok) return warnNotConnected(ctx);
    const user = await findSender(ctx);
    if (!user) return warnNotLinked(ctx);
    await touch(user, ctx);
    await ensureMember(scope.team, user);
    const [idx, pct, ...note] = argsOf(ctx).split(/\s+/);
    // No number is a mistake, not 0%.
    const percent = pct ? Number(pct.replace("%", "")) : NaN;
    if (!Number.isFinite(percent) || percent < 0 || percent > 100) return ctx.reply("Usage: /progress <ticket #> <percent> [note]");
    const task = await taskByIndex(ctx, user._id, scope.team, idx);
    if (!task) return;
    await updateTask(
      task._id,
      { progress: percent, note: note.join(" ") || null },
      { source: "telegram", actorId: user._id, ...said(ctx, ctx.msg?.text), teamId: scope.team?._id },
    );
    await react(ctx, "👍");
  });

  bot.command("done", async (ctx) => {
    const scope = await scopeOf(ctx);
    if (!scope.ok) return warnNotConnected(ctx);
    const user = await findSender(ctx);
    if (!user) return warnNotLinked(ctx);
    await touch(user, ctx);
    await ensureMember(scope.team, user);
    const [idx] = argsOf(ctx).split(/\s+/);
    const task = await taskByIndex(ctx, user._id, scope.team, idx);
    if (!task) return;
    await updateTask(
      task._id,
      { status: "done" },
      { source: "telegram", actorId: user._id, ...said(ctx, ctx.msg?.text), teamId: scope.team?._id },
    );
    await ctx.reply(`✅ Done: ${ticket(task)}`);
  });

  bot.command("new", async (ctx) => {
    const scope = await scopeOf(ctx);
    if (!scope.ok) return warnNotConnected(ctx);
    const user = await findSender(ctx);
    if (!user) return warnNotLinked(ctx);
    await touch(user, ctx);
    await ensureMember(scope.team, user);
    const title = argsOf(ctx);
    if (title.length < 2) return ctx.reply("Usage: /new <ticket title>");
    const task = await createTask(
      {
        title,
        assigneeId: user._id,
        createdById: user._id,
        teamId: await teamIdFor(scope, user._id),
        telegramChatId: String(ctx.chat.id),
        telegramMessageId: ctx.msg.message_id,
      },
      { source: "telegram", actorId: user._id, ...said(ctx, ctx.msg.text) },
    );
    const sent = await ctx.reply(`🆕 ${ticket(task)} → ${user.name}`);
    await Task.updateOne({ _id: task._id }, { telegramBotMessageId: sent.message_id });
  });

  // ---------- EOD notes & reports ----------

  bot.command("eod", async (ctx) => {
    const scope = await scopeOf(ctx);
    if (!scope.ok) return warnNotConnected(ctx);
    const user = await findSender(ctx);
    if (!user) return warnNotLinked(ctx);
    const text = argsOf(ctx);
    if (text.length < 2) return ctx.reply("Usage: /eod what you did today, and what's next\ne.g. /eod Finished TT-12 login, started TT-15 payments. Tomorrow: tests.");
    await touch(user, ctx);
    await ensureMember(scope.team, user);
    await addEodNote(user._id, text, { source: "telegram", ...said(ctx, ctx.msg?.text), teamId: await teamIdFor(scope, user._id) });
    await react(ctx, "✍");
  });

  // /report → today's EOD for this group's team · /report week → this week's EOW
  /** Post this group's team EOD / EOW. */
  async function replyTeamReport(ctx: Context, period: "day" | "week"): Promise<string | null> {
    const scope = await scopeOf(ctx);
    if (!scope.team) {
      if (scope.ok) return "The team report works inside a team's group.";
      await warnNotConnected(ctx);
      return null;
    }
    const report = await buildTeamReport(String(scope.team._id), period, await todayForTeam(scope.team._id), {
      hideUserIds: await adminUserIds(),
    });
    if (report) await ctx.reply(formatReportText(report, { attendance: false }));
    return null;
  }
  bot.command("report", async (ctx) => noteFor(ctx, await replyTeamReport(ctx, /^w/i.test(argsOf(ctx)) ? "week" : "day")));

  // Shared by commands and /menu buttons. Each returns a short note for the person (or null when the reply
  // itself says it all): commands post it in the chat, buttons show it as a pop-up.

  /** They were online that day, or saved an EOD for it. */
  const worked = (p: EodPage) => p.saved || p.attendance.some((a) => a.onlineMinutes > 0 || a.login);

  /** Your EOD / EOW as a PDF, sent privately — ready to forward to HR. Yesterday: the last day they worked. */
  async function sendMyEod(ctx: Context, period: "day" | "week", yesterday = false): Promise<string | null> {
    const user = await findSender(ctx);
    if (!user) return NOT_LINKED;
    const today = await todayForUser(user._id);
    let page = await buildEodPage(String(user._id), period, yesterday ? addDays(today, -1) : today);
    // "Yesterday" on a Monday (or after a day off) means the last day they worked.
    for (let back = 2; yesterday && page && !worked(page) && back <= 7; back++) {
      page = await buildEodPage(String(user._id), "day", addDays(today, -back));
    }
    if (!page) return null;
    if (yesterday && !worked(page)) return `${user.name}, I couldn't find a working day in the last week.`;
    const pdf = await renderEodPdf(page);
    const kind = period === "day" ? "EOD" : "EOW";
    const when = yesterday ? ` — ${formatDay(page.from, { weekday: "short", day: "numeric", month: "short" })}` : "";
    const caption = `${kind}${when} — ${user.name}${page.saved ? "" : " (automatic; edit it on the EOD / EOW page)"}`;
    // Always to the person privately — never into the group.
    try {
      await ctx.api.sendDocument(ctx.from!.id, new InputFile(pdf, eodFileName(page)), { caption });
    } catch {
      // Telegram won't let a bot message someone who hasn't started a chat with it.
      return `📩 ${user.name}, I can't message you privately yet — open https://t.me/${ctx.me.username}, tap Start, then try again.`;
    }
    await markEodDownloaded(String(user._id), page.period, page.from, "telegram");
    return ctx.chat?.type === "private" ? null : SENT_PRIVATELY;
  }

  /** A one-time link to set a new tracker password, always sent privately. */
  async function sendResetLink(ctx: Context): Promise<string | null> {
    const user = await findSender(ctx);
    if (!user) return "Your Telegram isn't linked to a tracker account, so I can't check it's you. Ask your manager to help you get back in.";
    const link = await createResetLink(user._id);
    if ("error" in link) return `❌ ${link.error}`;
    try {
      await ctx.api.sendMessage(
        ctx.from!.id,
        `🔑 Password reset for ${user.name} (${user.email})\n\n` +
          `Open this link within 30 minutes to choose a new password:\n${link.url}\n\n` +
          `It works once, and signs you out everywhere else. Didn't ask for this? Ignore it — nothing has changed.`,
        { link_preview_options: { is_disabled: true } },
      );
    } catch {
      return `📩 I can't message you privately yet — open https://t.me/${ctx.me.username}, tap Start, then try again.`;
    }
    return ctx.chat?.type === "private" ? null : SENT_PRIVATELY;
  }

  /** Post a command's note: a 👍 when it went privately, otherwise as a reply. */
  async function noteFor(ctx: Context, note: string | null) {
    if (note === NOT_LINKED) return warnNotLinked(ctx);
    if (note === SENT_PRIVATELY) return react(ctx, "👍");
    if (note)
      await ctx.reply(note, {
        ...(ctx.msg ? { reply_parameters: { message_id: ctx.msg.message_id } } : {}),
        link_preview_options: { is_disabled: true },
      });
  }

  /**
   * Every person's EOD / EOW PDF (plus the team PDF), sent privately: Managers get every team,
   * Team Leads the teams they lead or are in. Managers also get this automatically at each team's EOD.
   */
  async function sendTeamEods(ctx: Context, period: "day" | "week"): Promise<string | null> {
    const user = await findSender(ctx);
    if (!user) return NOT_LINKED;
    const me = { _id: String(user._id), role: user.role, position: user.position ?? null };
    if (!isManagerOrAbove(me) && rankOf(me.position) < POSITION_RANK.team_lead) return "Only Team Leads and Managers can get everyone's EODs. Use /myeod for your own.";
    // A Manager's teams, or a Team Lead's one team.
    const teams = await overseenTeams(me);
    if (!teams.length) return "You're not in any team yet.";
    const hide = await adminUserIds();
    try {
      for (const t of teams) {
        const date = await todayForTeam(t._id);
        const report = await buildTeamReport(String(t._id), period, date, { hideUserIds: hide });
        if (report) await sendTeamPack(ctx.api, ctx.from!.id, await buildTeamPack(report, date), period === "day" ? "EOD" : "EOW");
      }
    } catch (err) {
      if (/chat not found|bot was blocked|can't initiate/i.test((err as Error).message))
        return `📩 ${user.name}, I can't message you privately yet — open https://t.me/${ctx.me.username}, tap Start, then try again.`;
      throw err;
    }
    return ctx.chat?.type === "private" ? null : SENT_PRIVATELY;
  }
  bot.command("teameod", async (ctx) => noteFor(ctx, await sendTeamEods(ctx, /^w/i.test(argsOf(ctx)) ? "week" : "day")));

  // /myeod → your EOD as a PDF, sent to you privately · /myeod week → your EOW · /myeod yesterday → your last working day's EOD
  bot.command("myeod", async (ctx) => {
    const arg = argsOf(ctx);
    await noteFor(ctx, await sendMyEod(ctx, /^w/i.test(arg) ? "week" : "day", /^y/i.test(arg)));
  });

  // /forgotpass. Telegram reads "/forgot-pass" as /forgot (commands can't contain "-"), so that works too.
  bot.command(["forgot", "forgotpass", "forgot_password", "resetpassword"], async (ctx) => noteFor(ctx, await sendResetLink(ctx)));

  // ---------- group membership → team membership ----------

  bot.on("message:new_chat_members", async (ctx) => {
    const team = await teamForChat(ctx.chat.id);
    if (!team) return;
    for (const person of ctx.msg.new_chat_members) {
      if (!person.is_bot) await handleJoin(ctx, team, person, true);
    }
  });

  bot.on("message:left_chat_member", async (ctx) => {
    const person = ctx.msg.left_chat_member;
    if (person.is_bot) return;
    const team = await teamForChat(ctx.chat.id);
    if (team) await handleLeave(team, person, "left the Telegram group");
  });

  // Delivered when the bot is an admin — also catches joins/leaves whose service message is hidden.
  bot.on("chat_member", async (ctx) => {
    const { old_chat_member: before, new_chat_member: after } = ctx.chatMember;
    if (after.user.is_bot) return;
    const team = await teamForChat(ctx.chat.id);
    if (!team) return;
    if (!isIn(before) && isIn(after)) await handleJoin(ctx, team, after.user, false);
    else if (isIn(before) && !isIn(after)) {
      await handleLeave(team, after.user, after.status === "kicked" ? "removed from the Telegram group" : "left the Telegram group");
    }
  });

  // The bot itself was added to / removed from a group.
  bot.on("my_chat_member", async (ctx) => {
    if (ctx.chat.type === "private") return;
    const { old_chat_member: before, new_chat_member: after } = ctx.myChatMember;
    if (!isIn(before) && isIn(after)) {
      const team = await teamForChat(ctx.chat.id);
      await ctx.reply(
        team
          ? `👋 Hi again! This group is connected to team ${team.name}.`
          : "👋 Hi! I'm the TaskTrack bot.\n\nTo connect this group to a team, a Manager opens the Team page in the tracker → the team → “Connect Telegram group”, then sends /link CODE here.\n\nTip: make me an admin so I can tidy up /link codes and see everyone who joins.",
      );
    } else if (isIn(before) && !isIn(after)) {
      const team = await teamForChat(ctx.chat.id);
      if (team) await unlinkTeamChat(team._id, { source: "telegram" }, "the bot was removed from the group");
    }
  });

  // A group upgraded to a supergroup gets a new id.
  bot.on("message:migrate_to_chat_id", async (ctx) => {
    await migrateChatId(ctx.chat.id, ctx.msg.migrate_to_chat_id);
  });

  // /meet → the team's meeting link: this group's team, or in private the sender's teams.
  async function replyMeeting(ctx: Context): Promise<string | null> {
    const scope = await scopeOf(ctx);
    if (!scope.ok) {
      await warnNotConnected(ctx);
      return null;
    }
    let teams: { name: string; meetingUrl?: string | null }[];
    if (scope.team) teams = [scope.team];
    else {
      const user = await findSender(ctx);
      if (!user) return NOT_LINKED;
      teams = await Team.find({ _id: { $in: await teamIdsForUser(user._id) } }).select("name meetingUrl").sort({ name: 1 }).lean();
    }
    const withLink = teams.filter((t) => t.meetingUrl);
    if (!withLink.length) {
      await ctx.reply(
        teams.length
          ? `No meeting link set for ${teams.map((t) => t.name).join(", ")} yet. The Team Lead can add it on the tracker's Team page.`
          : "You're not in a team yet.",
      );
      return null;
    }
    const kb = new InlineKeyboard();
    withLink.forEach((t, i) => (i ? kb.row() : kb).url(withLink.length > 1 ? `📹 Join ${t.name}` : "📹 Join the meeting", t.meetingUrl!));
    await ctx.reply(withLink.map((t) => `📹 ${t.name} meeting: ${t.meetingUrl}`).join("\n"), {
      reply_markup: kb,
      link_preview_options: { is_disabled: true },
    });
    return null;
  }
  bot.command("meet", async (ctx) => noteFor(ctx, await replyMeeting(ctx)));

  // "@all please join our team call" → the team's meeting link, once per call (not again for a few minutes
  // when others say "joining" or repeat it).
  const lastCallPost = new Map<number, number>();
  /** Posts the link, tagging `mentions` (if any) so they're notified. False if it wasn't posted. */
  async function postMeetingLink(ctx: Context, team: TeamDoc, mentions: string[] = []) {
    if (!team.meetingUrl || !ctx.chat || !ctx.msg) return false;
    if (Date.now() - (lastCallPost.get(ctx.chat.id) ?? 0) < 3 * 60_000) return false;
    lastCallPost.set(ctx.chat.id, Date.now());
    const [first, ...rest] = mentionChunks(mentions);
    await ctx.reply(`📹 <b>${escapeHtml(team.name)} team call</b> — join here: ${escapeHtml(team.meetingUrl)}${first ? `\n\n${first}` : ""}`, {
      parse_mode: "HTML",
      reply_parameters: { message_id: ctx.msg.message_id },
      reply_markup: new InlineKeyboard().url("📹 Join the call", team.meetingUrl),
      link_preview_options: { is_disabled: true },
    });
    for (const chunk of rest) await ctx.reply(chunk, { parse_mode: "HTML" });
    return true;
  }

  // ---------- @all / @developers / @designers … → tag those people ----------

  /**
   * The people a message's group tags (@all, @developers, …) point to, as Telegram mentions: @username, or a
   * tappable name for people without one (it notifies them the same way). Not the sender. Empty if no tags.
   */
  async function groupMentions(ctx: Context, team: TeamDoc, text: string): Promise<string[]> {
    const tags = [...text.matchAll(GROUP_TAG)].map((m) => m[1].toLowerCase());
    if (!tags.length) return [];
    const everyone = tags.some((t) => GROUP_TAG_ROLES[t] === "all");
    const groups = new Set(tags.map((t) => GROUP_TAG_ROLES[t]));
    const people = await User.find({ _id: { $in: team.members.map((m) => m.user) }, telegramId: { $ne: null } })
      .select("name position telegramId telegramUsername")
      .sort({ name: 1 })
      .lean();
    const me = String(ctx.from?.id ?? "");
    const mention = (p: { telegramId: string; telegramUsername?: string | null; name: string }) =>
      p.telegramUsername ? `@${p.telegramUsername}` : `<a href="tg://user?id=${p.telegramId}">${escapeHtml(p.name)}</a>`;
    const picked = people
      .filter((p) => p.telegramId !== me && (everyone || (p.position && groups.has(POSITION_GROUP[p.position]))))
      .map((p) => mention({ telegramId: p.telegramId!, telegramUsername: p.telegramUsername, name: p.name }));
    // @all also reaches people in the group who haven't linked the tracker yet.
    if (everyone) for (const p of team.pending ?? []) if (p.telegramId !== me) picked.push(mention({ telegramId: p.telegramId, telegramUsername: p.username, name: p.name }));
    return picked;
  }

  /** Mentions as message lines, a few dozen per message so Telegram notifies them all. */
  const mentionChunks = (mentions: string[]) => Array.from({ length: Math.ceil(mentions.length / 40) }, (_, i) => mentions.slice(i * 40, i * 40 + 40).join(" "));

  async function tagPeople(ctx: Context, mentions: string[]) {
    if (!mentions.length || !ctx.msg) return;
    const [first, ...rest] = mentionChunks(mentions);
    await ctx.reply(`📣 ${first}`, { parse_mode: "HTML", reply_parameters: { message_id: ctx.msg.message_id } });
    for (const chunk of rest) await ctx.reply(chunk, { parse_mode: "HTML" });
  }

  // ---------- questions → answers from the tracker ----------

  /** Say something back: under their message in a group, plainly in a private chat. */
  const say = (ctx: Context, text: string) => ctx.reply(text, ctx.msg && ctx.chat?.type !== "private" ? { reply_parameters: { message_id: ctx.msg.message_id } } : undefined);

  /** Answers a question about the work from what the asker may see: the group's team, or in private their teams. */
  async function replyAnswer(ctx: Context, user: UserDoc, team: TeamDoc | null, question: string, history: Turn[], original = question) {
    await ctx.replyWithChatAction("typing").catch(() => {});
    let answer: string;
    try {
      // The help text only for questions about using the bot, to keep the request small.
      const howTo = /\b(how|help|command|use|link|password|menu|bot)\b/i.test(question) ? HELP : null;
      const data = await askContext(user, team?._id ?? null, howTo, TIME_ZONE, question);
      answer = await answerQuestion({
        question,
        original,
        botName: ctx.me.first_name,
        history,
        asker: { name: user.name, role: user.position ? POSITION_LABEL[user.position] : null },
        data,
        now: new Date(),
        timeZone: TIME_ZONE,
      });
    } catch (err) {
      console.error("[ask] failed:", err);
      answer = "";
    }
    console.log(`[ask] ${team ? `[${team.name}] ` : ""}${user.name}: "${question.slice(0, 80)}" → ${answer.length} chars`);
    // Telegram's limit is 4096 characters.
    const text = answer ? (answer.length > 4000 ? `${answer.slice(0, 4000)}…` : answer) : "Sorry, I couldn't look that up just now. Try again in a few minutes.";
    await say(ctx, text);
    return answer;
  }

  // /ask <question> → always answered.
  bot.command("ask", async (ctx) => {
    const question = argsOf(ctx);
    if (!question) return ctx.reply("Ask me about the work, e.g. /ask what's the progress on Auxre?");
    const scope = await scopeOf(ctx);
    if (!scope.ok) return warnNotConnected(ctx);
    const user = await findSender(ctx);
    if (!user) return warnNotLinked(ctx);
    await remember(ctx, question, await replyAnswer(ctx, user, scope.team, question, await recall(ctx)));
  });

  // ---------- not sure → ask ----------

  /** Ask the sender what they meant. Each option is a button; replying in words works too. */
  async function askSender(
    ctx: Context,
    q: { text: string; question: string; options: { label: string; actions: Change[] }[]; confidence: number; teamId: Types.ObjectId | string | null },
  ) {
    const options = q.options.filter((o) => o.actions.length);
    if (!options.length || !ctx.chat || !ctx.msg || !ctx.from) return false;
    const asked = await PendingQuestion.create({
      chatId: String(ctx.chat.id),
      telegramId: String(ctx.from.id),
      sourceMessageId: ctx.msg.message_id,
      text: q.text.slice(0, 2000),
      question: q.question,
      confidence: q.confidence,
      team: q.teamId,
      options,
    });
    const kb = new InlineKeyboard();
    options.forEach((o, i) => kb.text(o.label, `q:${asked._id}:${i}`).row());
    kb.text("✖️ No, ignore it", `q:${asked._id}:no`);
    const sent = await ctx.reply(`🤔 ${q.question}`, { reply_parameters: { message_id: ctx.msg.message_id }, reply_markup: kb });
    await PendingQuestion.updateOne({ _id: asked._id }, { botMessageId: sent.message_id });
    return true;
  }

  /** The bot's open question this message answers: one it replies to or, in a private chat, one from the last 10 minutes. */
  async function questionAnsweredBy(ctx: Context): Promise<IPendingQuestion | null> {
    if (!ctx.chat || !ctx.from || !ctx.msg) return null;
    const mine = { chatId: String(ctx.chat.id), telegramId: String(ctx.from.id) };
    const reply = ctx.msg.reply_to_message;
    if (reply) return PendingQuestion.findOne({ ...mine, botMessageId: reply.message_id }).lean();
    if (ctx.chat.type !== "private") return null;
    return PendingQuestion.findOne({ ...mine, createdAt: { $gte: new Date(Date.now() - 10 * 60_000) } }).sort({ createdAt: -1 }).lean();
  }

  // ---------- free text → AI ----------

  bot.on("message:text", async (ctx) => {
    const text = plainKeys(ctx.msg.text.trim());
    if (text.startsWith("/") || text.length < 2) return;
    if (ctx.from.is_bot) return;
    const scope = await scopeOf(ctx);
    if (!scope.ok) return; // unconnected group: stay quiet
    const team = scope.team;
    // @all / @developers … → tag those people. The usual ways of calling the team in get the meeting link
    // (with the tags) straight away, without waiting for the AI.
    const mentions = team ? await groupMentions(ctx, team, text) : [];
    let tagged = false;
    if (team && MEETING_CALL.test(text)) tagged = await postMeetingLink(ctx, team, mentions);
    if (!tagged && mentions.length) {
      await tagPeople(ctx, mentions);
      tagged = true;
    }

    const user = await findSender(ctx);
    if (!user) return warnNotLinked(ctx);
    await touch(user, ctx);
    await ensureMember(team, user);

    const reply = ctx.msg.reply_to_message;
    // Talking to the bot: a private chat, an @mention, or a reply to one of its messages.
    const direct =
      ctx.chat.type === "private" ||
      (!!ctx.me.username && text.toLowerCase().includes(`@${ctx.me.username.toLowerCase()}`)) ||
      reply?.from?.id === ctx.me.id;
    if (!direct && isChatter(text)) return;
    if (direct) await ctx.replyWithChatAction("typing").catch(() => {});
    const history = await recall(ctx);
    // People don't tag the bot again for every line of a conversation.
    const justTalked = !direct && history.some((t) => t.role === "assistant" && Date.now() - t.at.getTime() < TALKING_MS);

    // What the AI gets to see: the group's team, or in private what the sender may see on the website. It can't repeat
    // what it was never given.
    const seen = await scopeFor(user);
    const readable = team ? groupTicketFilter(team._id, user._id) : ticketFilter(seen);
    // In a team's group, the AI only assigns work within that team.
    const memberIds = team
      ? (await Team.findById(team._id).select("members.user").lean())?.members.map((m) => m.user) ?? []
      : seen.peopleIds;
    const [ownTasks, assignedByMe, recentlyDone, members] = await Promise.all([
      openTasksFor(user._id, team),
      Task.find({ $and: [readable], createdBy: user._id, assignee: { $ne: user._id }, status: { $ne: "done" } })
        .sort({ updatedAt: -1 })
        .limit(10)
        .lean(),
      // Just finished — so "Badges, add @priya" still finds the ticket.
      Task.find({
        $and: [readable],
        $or: [{ assignee: user._id }, { collaborators: user._id }, { createdBy: user._id }],
        status: "done",
        updatedAt: { $gte: new Date(Date.now() - 3 * 86_400_000) },
      })
        .sort({ updatedAt: -1 })
        .limit(10)
        .lean(),
      User.find({ role: { $ne: "admin" }, ...(memberIds ? { _id: { $in: memberIds } } : {}) })
        .select("name telegramUsername position")
        .sort({ name: 1 })
        .lean(),
    ]);

    let replyTask = null;
    if (reply) {
      replyTask = await Task.findOne({
        $and: [readable],
        telegramChatId: String(ctx.chat.id),
        $or: [{ telegramMessageId: reply.message_id }, { telegramBotMessageId: reply.message_id }],
      }).lean();
    }

    const taskPool = [...ownTasks, ...assignedByMe];
    for (const t of recentlyDone) if (!taskPool.some((p) => String(p._id) === String(t._id))) taskPool.push(t);
    // Tickets named by key here or in the replied-to message ("delete these" under the bot's 🆕 list), even if not theirs.
    // And in the last things said, for "make it 90".
    const quoted = reply && "text" in reply ? (reply.text ?? "") : "";
    const lately = history.slice(-4).map((t) => t.text).join("\n");
    const named = [...`${text}\n${quoted}\n${lately}`.matchAll(/\bTT-(\d+)\b/gi)].map((m) => Number(m[1]));
    // Not theirs: changing these needs the website's edit rule (checked when applying).
    const foreign = new Set<string>();
    if (named.length) {
      for (const t of await Task.find({ $and: [readable], number: { $in: named } }).lean()) {
        if (taskPool.some((p) => String(p._id) === String(t._id))) continue;
        taskPool.unshift(t);
        foreign.add(String(t._id));
      }
    }
    // Doesn't exist, or belongs to another team: the bot gives the same answer to both.
    const notHere = [...new Set([...text.matchAll(/\bTT-(\d+)\b/gi)].map((m) => Number(m[1])))].filter((n) => !taskPool.some((t) => t.number === n)).map(ticketKey);
    if (replyTask && !taskPool.some((t) => String(t._id) === String(replyTask._id))) taskPool.push(replyTask);
    // Other people's tickets in the same teams that the message may be about, so it isn't taken for new work.
    const words = wordsOf(`${text}\n${quoted}`);
    if (words.length) {
      const near = await Task.find({ $and: [readable], status: { $ne: "done" }, _id: { $nin: taskPool.map((t) => t._id) } })
        .sort({ updatedAt: -1 })
        .limit(300)
        .lean();
      for (const t of near.filter((t) => overlap(t.title, words) > 0).sort((a, b) => overlap(b.title, words) - overlap(a.title, words)).slice(0, 8)) {
        taskPool.push(t);
        foreign.add(String(t._id));
      }
    }
    // The likeliest first: only 30 go to the AI.
    const likely = (t: (typeof taskPool)[number]) => (named.includes(t.number ?? -1) || String(t._id) === String(replyTask?._id) ? 100 : 0) + overlap(t.title, words);
    taskPool.sort((a, b) => likely(b) - likely(a));
    const nameById = new Map(members.map((m) => [String(m._id), m.name]));

    const taskRefs = taskPool.slice(0, 30).map((t, i) => ({ ref: `T${i + 1}`, task: t }));
    const memberRefs = members.map((m, i) => ({ ref: `M${i + 1}`, member: m }));

    const asked = await questionAnsweredBy(ctx);

    let result;
    try {
      result = await interpretMessage({
        text,
        botName: ctx.me.first_name,
        history,
        sender: { name: user.name, ref: memberRefs.find((m) => String(m.member._id) === String(user._id))?.ref ?? null, presence: user.presence, presenceNote: user.presenceNote },
        tasks: taskRefs.map(({ ref, task }) => ({
          ref,
          key: ticketKey(task.number),
          title: task.title,
          status: task.status,
          progress: task.progress,
          assignee: task.assignee ? (nameById.get(String(task.assignee)) ?? "someone else") : null,
          dueDate: task.dueDate ? task.dueDate.toISOString().slice(0, 10) : null,
          priority: task.priority,
        })),
        members: memberRefs.map(({ ref, member }) => ({
          ref,
          name: member.name,
          username: member.telegramUsername ?? null,
          role: member.position ? POSITION_LABEL[member.position] : null,
        })),
        notHere,
        replyToTaskRef: replyTask ? taskRefs.find((r) => String(r.task._id) === String(replyTask._id))?.ref : null,
        replyToText: reply && "text" in reply ? (reply.text ?? null) : null,
        addressedToBot: direct,
        justTalked,
        followUp: asked ? { original: asked.text, question: asked.question } : null,
        now: new Date(),
        timeZone: TIME_ZONE,
      });
    } catch (err) {
      console.error("[ai] interpret failed:", (err as Error).message);
      if (direct) await say(ctx, "Sorry, I can't process that right now, so nothing was changed. Try me again in a few minutes. Commands like /tasks, /progress and /done still work.");
      else if (!tagged && (looksLikeInstruction(text) || (justTalked && text.includes("?")))) await react(ctx, "🤔");
      return;
    }

    console.log(
      `[ai] ${team ? `[${team.name}] ` : ""}${user.name}: "${text.slice(0, 80)}" → ${JSON.stringify(result.actions)}${result.clarify ? ` ask ${JSON.stringify(result.clarify)}` : ""} (conf ${result.confidence}) ${result.reason}`,
    );
    const refs: Refs = { tasks: taskRefs, members: memberRefs, foreign };
    // A question it left unanswered, or answered off the cuff from the few tickets it gets to read a message with: look it up.
    const unanswered = (direct || result.toBot) && !result.reply;
    if (!result.actions.length && !result.dropped && !result.clarify && !notHere.length && text.includes("?") && (unanswered || /\bTT-\d/.test(result.reply ?? ""))) {
      result.actions.push({ type: "ask", question: text });
    }
    // They wrote ticket numbers: only those tickets change, or ones whose title they also mention. The AI may not swap in
    // another ticket for a number it can't find.
    const keys = [...text.matchAll(/\bTT-(\d+)\b/gi)].map((m) => Number(m[1]));
    const meant = (c: Change) => {
      if (!keys.length || !("taskId" in c) || c.taskId === String(replyTask?._id)) return true;
      const t = taskPool.find((x) => String(x._id) === c.taskId);
      return Boolean(t && (keys.includes(t.number ?? -1) || overlap(t.title, wordsOf(text)) > 0));
    };
    const changes = toChanges(result.actions, refs).filter(meant);
    const stranger = namesStranger(result.actions, refs);
    // About a ticket that isn't here and nothing else: "can't find it" is the whole answer.
    const questions = notHere.length && notHere.length === new Set(keys).size ? [] : result.actions.flatMap((a) => (a.type === "ask" ? [a.question] : []));
    // Untagged in a group, but the AI heard it was for the bot: answer. A change there still only gets its 👍.
    const addressed = direct || (result.toBot && !changes.length);
    const calling = result.actions.some((a) => a.type === "meeting_call");
    /** They asked for a change the AI got wrong: a ticket or a format that doesn't exist. Its reply can't be trusted then. */
    const lost = result.dropped > 0 || result.actions.filter((a) => a.type !== "ask" && a.type !== "meeting_call").length > changes.length;
    const teamId = await teamIdFor(scope, user._id);

    /** Everything the bot says or does about this message, for its memory. */
    const memory: string[] = [];
    const tell = async (t: string) => {
      memory.push(t);
      await say(ctx, t);
    };
    const ask = async (question: string, options: { label: string; actions: Change[] }[]) => {
      const sent = await askSender(ctx, { text: asked ? `${asked.text}\n${text}` : text, question, options, confidence: result.confidence, teamId });
      if (sent) memory.push(`${question} (${options.map((o) => o.label).join(" / ")})`);
      return sent;
    };
    /** What the AI itself wasn't sure about. */
    const clarify = async () =>
      result.clarify ? ask(result.clarify.question, result.clarify.options.map((o) => ({ label: o.label, actions: toChanges(o.actions, refs) }))) : false;

    if (team && calling) {
      await postMeetingLink(ctx, team, tagged ? [] : mentions);
      memory.push("Posted the meeting link.");
    }
    // They answered in words: the buttons under that question would now do it a second time.
    if (asked && (changes.length || result.clarify)) {
      await PendingQuestion.deleteOne({ _id: asked._id });
      if (asked.botMessageId) await ctx.api.editMessageReplyMarkup(ctx.chat.id, asked.botMessageId).catch(() => {});
    }

    let spoke = tagged || calling || questions.length > 0;
    const twins = lookalikes(changes, text, taskPool.filter((t) => !foreign.has(String(t._id)) && t.status !== "done"), Boolean(replyTask));
    if (twins.length) {
      // "The page is done" with two page tickets: the AI sometimes just picks one, so this is checked here.
      const change = changes[0];
      spoke = (await ask("Which ticket do you mean?", twins.map((t) => ({ label: ticket(t).slice(0, 40), actions: [{ ...change, taskId: String(t._id) } as Change] })))) || spoke;
    } else if (changes.length && result.confidence < MIN_CONFIDENCE) {
      // A guess: check with them before changing anything. A wild guess isn't worth a question.
      const worthAsking = addressed || result.confidence >= 0.3 || looksLikeInstruction(text);
      const lines = describeChanges(changes, refs).map((l) => `• ${l}`);
      if (worthAsking) spoke = (await ask(`Did I get this right?\n${lines.join("\n")}`, [{ label: "✅ Yes, do it", actions: changes }])) || spoke;
      if (!memory.length) await react(ctx, "🤔");
    } else {
      const { applied, replies, done, created, problems, toDelete } = await applyChanges(
        ctx,
        user,
        changes,
        { source: "telegram", actorId: user._id, ...said(ctx, text), aiConfidence: result.confidence, teamId },
        { chatId: String(ctx.chat.id), messageId: ctx.msg.message_id },
      );
      memory.push(...created);
      if (notHere.length && (addressed || lost || !/@\w/.test(text)))
        problems.push(`🔍 I can't find ${notHere.join(", ")} here.${team ? " If it's another team's, ask me in a private chat." : ""}`);
      else if (stranger) problems.push(`👤 I don't know everyone you named: they aren't ${team ? `in ${team.name}` : "in your teams"} on the tracker. So ${changes.length ? "I left them out" : "nothing was changed"}.`);
      else if (lost && addressed) problems.push("I couldn't work out part of that. Can you tell me the ticket, person or date again?");
      if (applied || problems.length || toDelete.length) spoke = true;

      if (addressed) {
        // Its own words first, then what really happened. If something didn't, the facts speak alone.
        let words = problems.length || result.clarify || questions.length ? null : result.reply;
        // Nothing was changed (a delete still waits for its confirmation), so it can't say so. Asked about earlier changes, it can.
        if (words && !applied && CLAIMS_A_CHANGE.test(words) && !(text.includes("?") && history.some((t) => /✅|🆕/.test(t.text)))) words = null;
        if (toDelete.length) words = null;
        if (words && done.length && words.length < 160 && REPEATS_THE_CHANGE.test(words)) words = null;
        // A new ticket's own message is answer enough.
        if (created.length && !done.length) words = null;
        const lines = [...(words ? [words] : []), ...done, ...problems];
        if (lines.length) {
          await tell(lines.join("\n"));
          spoke = true;
        }
      } else {
        // Overheard in a group: a reaction, and words only when people need to know. ✍ for an EOD note on its own.
        if (applied) await react(ctx, changes.every((c) => c.type === "eod_note") ? "✍" : "👍");
        const lines = [...replies, ...problems];
        if (lines.length) await say(ctx, lines.join("\n"));
        memory.push(...done, ...problems);
      }
      if (toDelete.length) {
        await askToDelete(ctx, user, toDelete);
        memory.push(`(Asked them to confirm deleting ${toDelete.map((t) => ticket(t)).join(", ")}; not deleted yet.)`);
      }
      spoke = (await clarify()) || spoke;

      if (!spoke && (addressed || looksLikeInstruction(text))) {
        // Said to the bot itself: offer the likely thing. In a group a 🤔 is enough, it may well be between people.
        const title = text.split("\n")[0].replace(/@\w+/g, "").replace(/\s+/g, " ").trim().slice(0, 120);
        const offer = addressed && looksLikeInstruction(text) && !/\bTT-\d+\b/i.test(text) && title.length >= 3;
        const create: Change = { type: "create_task", title, description: null, assigneeId: null, helperIds: [], dueDate: null, progress: 0, status: null, priority: null };
        if (offer) await ask(`I'm not sure what to do with this. Should I create a new ticket “${title}”?`, [{ label: "🆕 Create the ticket", actions: [create] }]);
        else if (addressed) await tell("I didn't quite get that. Tell me the ticket and what changed, or ask me anything about the work.");
        else await react(ctx, "🤔");
      }
    }

    // Questions are answered last, so an update in the same message is already in the answer.
    if (questions.length && (addressed || result.confidence >= MIN_CONFIDENCE)) {
      const answer = await replyAnswer(ctx, user, team, questions.join("\n"), history, text);
      if (answer) memory.push(answer);
    }
    // In a group, only what involved the bot is worth remembering.
    if (addressed || memory.length) await remember(ctx, text, memory.join("\n") || null);
  });

  bot.catch((err) => console.error("[bot] error:", err.error));
  return bot;
}

export const BOT_COMMANDS = [
  { command: "menu", description: "Buttons for everything" },
  { command: "online", description: "Set yourself online" },
  { command: "break", description: "Go on a break" },
  { command: "offline", description: "Go offline" },
  { command: "tasks", description: "List your open tickets" },
  { command: "progress", description: "Update progress: /progress 2 80" },
  { command: "done", description: "Mark a ticket done: /done 2" },
  { command: "new", description: "Create a ticket for yourself" },
  { command: "eod", description: "Post your end-of-day update" },
  { command: "ask", description: "Ask about the work: /ask progress on Auxre?" },
  { command: "meet", description: "The team's meeting link" },
  { command: "report", description: "Team EOD report (/report week for EOW)" },
  { command: "myeod", description: "Your EOD as a PDF (/myeod yesterday, /myeod week)" },
  { command: "teameod", description: "Leads & Managers: everyone's EOD PDFs (/teameod week)" },
  { command: "forgotpass", description: "Forgot your tracker password? Get a reset link" },
  { command: "link", description: "Link your account or connect this group" },
  { command: "help", description: "How to use the bot" },
];
