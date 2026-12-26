import { sql } from "drizzle-orm";
import { db } from "../server/db";
import { migrateWeeklyCourses } from "../server/weeklyCourseMigration";

async function run() {
  const mode = process.argv[2] ?? "--preview";
  if (!["--preview", "--apply"].includes(mode) || process.argv.length > 3) {
    throw new Error("Specify --preview or --apply");
  }
  const apply = mode === "--apply";
  const result = await db.transaction(async tx => {
    if (!apply) await tx.execute(sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`);
    return migrateWeeklyCourses(tx, apply);
  });
  console.log(JSON.stringify(result, null, 2));
}

run().catch(() => {
  console.error("Weekly course migration failed. No changes committed. Check the target schema and retry.");
  process.exitCode = 1;
}).finally(() => db.$client.end());
