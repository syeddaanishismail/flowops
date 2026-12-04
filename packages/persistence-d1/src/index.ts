import type { StorageHealth } from "@flowops/core/storage-health";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";

export function createD1StorageHealth(binding: Parameters<typeof drizzle>[0]): StorageHealth {
  const database = drizzle(binding);

  return {
    async check() {
      await database.run(sql`SELECT 1`);
    },
  };
}
