import { sql } from "drizzle-orm";
import { storageControl } from "./schema/storage";

export const intakeOpen = sql<number>`exists (
  select 1 from ${storageControl}
  where ${storageControl.id} = 1 and ${storageControl.intakePaused} = 0
)`;
