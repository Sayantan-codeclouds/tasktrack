import { NextResponse } from "next/server";
import { startSession } from "@/lib/auth";
import { handleError } from "@/lib/api";
import { LoginBody, passwordLogin } from "@/lib/passwordLogin";
import { logActivity } from "@/lib/services";
import { isAdminEmail } from "@/lib/admin";

export async function POST(req: Request) {
  try {
    const { user, error } = await passwordLogin(req, LoginBody.parse(await req.json()));
    if (error) return error;
    // Keep listed admins admin (e.g. ADMIN_EMAILS was set after they signed up).
    if (user.role !== "admin" && isAdminEmail(user.email)) {
      user.role = "admin";
      await user.save();
    }
    await startSession(user);
    await logActivity(
      { type: "login", user: user._id, message: `${user.name} signed in to the tracker` },
      { source: "web" },
    );
    return NextResponse.json({ ok: true, telegramLinked: Boolean(user.telegramId) });
  } catch (err) {
    return handleError(err);
  }
}
