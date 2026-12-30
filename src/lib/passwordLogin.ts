import "server-only";
import { NextResponse } from "next/server";
import { z } from "zod";
import { jsonError } from "./api";
import { connectDB } from "./db";
import { needsEmailCode, sendEmailCode, redeemEmailCode } from "./emailVerify";
import { User } from "./models/User";
import { verifyPassword } from "./password";
import { clearAttempts, clientIp, giveBackAttempt, takeAttempt } from "./rateLimit";

const WINDOW_MS = 15 * 60_000;
/** Wrong tries per account, wherever they come from. */
const MAX_PER_EMAIL = 10;
/** Wrong tries per address: higher, because a whole office can share one. */
const MAX_PER_IP = 50;

export const LoginBody = z.object({
  email: z.email("Enter a valid email"),
  password: z.string().min(1, "Enter your password").max(200),
  /** From the email, the first time someone signs in to an account whose address isn't verified yet. */
  code: z.string().trim().max(20).optional(),
});

/**
 * Email + password (+ emailed code) sign-in, shared by the team's and the admin's sign-in: limits wrong tries
 * and checks the email is verified. Returns the user, or the response to send instead.
 */
export async function passwordLogin(req: Request, body: z.infer<typeof LoginBody>, opts: { allow?: (u: { role: string; email: string }) => boolean; hideWhy?: boolean } = {}) {
  await connectDB();
  const email = body.email.toLowerCase();
  const byEmail = `login:email:${email}`;
  const byIp = `login:ip:${clientIp(req)}`;
  const tries = await Promise.all([takeAttempt(byEmail, MAX_PER_EMAIL, WINDOW_MS), takeAttempt(byIp, MAX_PER_IP, WINDOW_MS)]);
  const stopped = tries.filter((t) => !t.ok);
  if (stopped.length) {
    const wait = Math.max(...stopped.map((t) => t.retryAfterMs));
    const error = jsonError(`Too many tries. Wait ${Math.max(1, Math.ceil(wait / 60_000))} min, or reset your password with /forgotpass in Telegram.`, 429);
    error.headers.set("Retry-After", String(Math.ceil(wait / 1000)));
    return { error };
  }

  const user = await User.findOne({ email });
  if (user && !user.passwordHash && !opts.hideWhy) {
    return { error: jsonError("This account uses Google sign-in — click “Continue with Google”", 401) };
  }
  if (!user?.passwordHash || (opts.allow && !opts.allow(user)) || !(await verifyPassword(body.password, user.passwordHash))) {
    return { error: jsonError("Wrong email or password", 401) };
  }

  if (needsEmailCode(user)) {
    if (!body.code) {
      await Promise.all([giveBackAttempt(byEmail), giveBackAttempt(byIp)]);
      try {
        await sendEmailCode(user);
      } catch (err) {
        console.error("[mail] couldn't send a sign-in code:", (err as Error).message);
        return { error: jsonError("We couldn't send the code to your email. Try again in a few minutes.", 502) };
      }
      return { error: NextResponse.json({ needCode: true }) };
    }
    if (!(await redeemEmailCode(user._id, body.code))) return { error: jsonError("That code is wrong or has expired", 401) };
  }
  await Promise.all([clearAttempts(byEmail), giveBackAttempt(byIp)]);
  return { user };
}
