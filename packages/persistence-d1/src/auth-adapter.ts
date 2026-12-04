import { drizzleAdapter } from "@better-auth/drizzle-adapter";
import { and, eq, notExists } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { memberships, users } from "./schema";
import { accounts, sessions, verifications } from "./schema/auth";

export function createD1AuthStorage(binding: Parameters<typeof drizzle>[0]) {
  const db = drizzle(binding);
  return {
    adapter: drizzleAdapter(db, {
      provider: "sqlite",
      schema: {
        user: users,
        account: accounts,
        session: sessions,
        verification: verifications,
      },
      transaction: false,
    }),
    async discardUnlinkedUser(userId: string) {
      await db
        .delete(users)
        .where(
          and(
            eq(users.id, userId),
            notExists(
              db
                .select({ id: accounts.id })
                .from(accounts)
                .where(eq(accounts.userId, userId)),
            ),
            notExists(
              db
                .select({ id: sessions.id })
                .from(sessions)
                .where(eq(sessions.userId, userId)),
            ),
            notExists(
              db
                .select({ id: memberships.userId })
                .from(memberships)
                .where(eq(memberships.userId, userId)),
            ),
          ),
        );
    },
  };
}
