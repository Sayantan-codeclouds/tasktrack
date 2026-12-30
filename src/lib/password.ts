import bcrypt from "bcryptjs";

// Apart from the session code (auth.ts) because the standalone bot uses it too, outside Next.js.
export const hashPassword = (password: string) => bcrypt.hash(password, 10);
export const verifyPassword = (password: string, hash: string) => bcrypt.compare(password, hash);
