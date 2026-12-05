import { sql } from "drizzle-orm";
import { check, integer, sqliteTable } from "drizzle-orm/sqlite-core";

export const storageControl = sqliteTable(
  "storage_control",
  {
    id: integer("id").primaryKey().notNull(),
    intakePaused: integer("intake_paused", { mode: "boolean" }).notNull(),
  },
  (table) => [
    check("ck_storage_control_singleton", sql`${table.id} = 1`),
    check("ck_storage_control_paused", sql`${table.intakePaused} in (0, 1)`),
  ],
);
