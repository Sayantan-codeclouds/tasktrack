import mongoose from "mongoose";

// Reuse one connection across hot reloads in dev and across route invocations.
const globalForMongoose = globalThis as unknown as {
  mongooseConn?: Promise<typeof mongoose>;
};

/**
 * One customer, one database. With COMPANY_ID set, the first site to use a database puts its name on it, and a site with
 * another name (or none) refuses to start on it, so a mistyped MONGODB_URI can't show one company another's work.
 * Without COMPANY_ID, and on a database nobody has named, nothing is checked.
 */
async function checkCompany(conn: typeof mongoose) {
  const mine = process.env.COMPANY_ID?.trim().toLowerCase() || null;
  const owners = conn.connection.db!.collection<{ _id: string; company: string }>("siteowner");
  if (mine) {
    await owners.updateOne({ _id: "owner" }, { $setOnInsert: { company: mine } }, { upsert: true }).catch((err) => {
      // Two instances starting together: the other one wrote it first, and it's compared below.
      if ((err as { code?: number }).code !== 11000) throw err;
    });
  }
  const owner = (await owners.findOne({ _id: "owner" }))?.company ?? null;
  if (owner !== mine) {
    await conn.disconnect();
    throw new Error("This database belongs to another company's site. Check MONGODB_URI and COMPANY_ID.");
  }
}

export function connectDB(): Promise<typeof mongoose> {
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error("MONGODB_URI is not set");

  if (!globalForMongoose.mongooseConn) {
    globalForMongoose.mongooseConn = mongoose
      .connect(uri)
      .then(async (conn) => {
        await checkCompany(conn);
        return conn;
      })
      .catch((err) => {
      globalForMongoose.mongooseConn = undefined;
      throw err;
    });
  }
  return globalForMongoose.mongooseConn;
}
