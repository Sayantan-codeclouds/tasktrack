import "server-only";
import { createHash, randomInt } from "node:crypto";
import type { Types } from "mongoose";
import { mailEnabled, sendMail } from "./mail";
import { User, type IUser } from "./models/User";

// New accounts prove their email with a code typed where they signed up. A code rather than a link: someone whose
// address was used by a stranger can't confirm the stranger's account by clicking a link in an email.

const CODE_TTL_MS = 15 * 60_000;
const RESEND_AFTER_MS = 60_000;
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O/1/I

const hashCode = (userId: unknown, code: string) =>
  createHash("sha256").update(`${String(userId)}:${code.toUpperCase().replace(/[^A-Z0-9]/g, "")}`).digest("hex");

/** Signing in with Google proves the address as well. */
export const needsEmailCode = (u: Pick<IUser, "emailVerifiedAt" | "googleId">) => mailEnabled() && !u.emailVerifiedAt && !u.googleId;

/** Email a fresh code, unless one was sent in the last minute. Throws if the email can't be sent. */
export async function sendEmailCode(user: { _id: Types.ObjectId; name: string; email: string; verifyCodeSentAt?: Date | null }) {
  if (user.verifyCodeSentAt && Date.now() - user.verifyCodeSentAt.getTime() < RESEND_AFTER_MS) return;
  const code = Array.from({ length: 6 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
  await sendMail(
    user.email,
    `${code} is your TaskTrack code`,
    `Hi ${user.name},\n\nYour TaskTrack code is ${code}\n\nType it on the sign-in page within 15 minutes.\n\nDidn't sign up for TaskTrack? Ignore this email, and don't share the code.`,
  );
  await User.updateOne(
    { _id: user._id },
    { $set: { verifyCodeHash: hashCode(user._id, code), verifyCodeExpires: new Date(Date.now() + CODE_TTL_MS), verifyCodeSentAt: new Date() } },
  );
}

/** Use up a code. True if it was right: the email is now verified. */
export async function redeemEmailCode(userId: Types.ObjectId, code: string) {
  const res = await User.updateOne(
    { _id: userId, verifyCodeHash: hashCode(userId, code), verifyCodeExpires: { $gt: new Date() } },
    { $set: { emailVerifiedAt: new Date(), verifyCodeHash: null, verifyCodeExpires: null, verifyCodeSentAt: null } },
  );
  return res.modifiedCount > 0;
}
