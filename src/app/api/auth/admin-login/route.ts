import { NextResponse } from "next/server";
import { startSession } from "@/lib/auth";
import { handleError } from "@/lib/api";
import { LoginBody, passwordLogin } from "@/lib/passwordLogin";
import { isAdminEmail } from "@/lib/admin";

/** POST /api/auth/admin-login — the admin's own sign-in (/admin/login). Anyone else gets the same answer as a wrong password. */
export async function POST(req: Request) {
  try {
    // Same message (and a short pause) whatever was wrong: it doesn't say which accounts exist or are admin.
    const { user, error } = await passwordLogin(req, LoginBody.parse(await req.json()), {
      allow: (u) => u.role === "admin" || isAdminEmail(u.email),
      hideWhy: true,
    });
    if (error) {
      if (error.status === 401) await new Promise((r) => setTimeout(r, 600));
      return error;
    }
    if (user.role !== "admin") {
      user.role = "admin";
      await user.save();
    }
    // No activity entry — the admin stays invisible to everyone else.
    await startSession(user);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return handleError(err);
  }
}
