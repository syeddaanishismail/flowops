import { sql } from "drizzle-orm";

// SQLite samples 'now' once in each statement.
export const nowMs = sql`cast(round(unixepoch('now', 'subsec') * 1000) as integer)`;
