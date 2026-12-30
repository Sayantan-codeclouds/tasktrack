import "server-only";

// Email goes out through Brevo's HTTPS API (free plan available). Plain SMTP isn't an option on Render's free plan, which blocks it.

/** Whether the site can send email. Without it, sign-up can't check addresses. */
export const mailEnabled = () => Boolean(process.env.BREVO_API_KEY && process.env.MAIL_FROM);

export async function sendMail(to: string, subject: string, text: string) {
  const res = await fetch("https://api.brevo.com/v3/smtp/email", {
    method: "POST",
    headers: { "api-key": process.env.BREVO_API_KEY!, "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({ sender: { name: "TaskTrack", email: process.env.MAIL_FROM }, to: [{ email: to }], subject, textContent: text }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`Email failed (${res.status}): ${(await res.text().catch(() => "")).slice(0, 200)}`);
}
