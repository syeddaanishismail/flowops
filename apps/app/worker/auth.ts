import { betterAuth, type BetterAuthOptions } from "better-auth/minimal";

export interface AuthEnvironment {
  BETTER_AUTH_URL?: string;
  BETTER_AUTH_SECRET?: string;
  GITHUB_CLIENT_ID?: string;
  GITHUB_CLIENT_SECRET?: string;
}

interface AuthSettings {
  origin: string;
  secret: string;
  githubClientId: string;
  githubClientSecret: string;
}

export interface IdentityAccess {
  origin: string;
  handle(request: Request): Promise<Response>;
  userId(headers: Headers): Promise<string | null>;
}

export function readAuthSettings(env: AuthEnvironment): AuthSettings | null {
  const {
    BETTER_AUTH_URL: baseUrl,
    BETTER_AUTH_SECRET: secret,
    GITHUB_CLIENT_ID: githubClientId,
    GITHUB_CLIENT_SECRET: githubClientSecret,
  } = env;
  if (
    !baseUrl ||
    !secret ||
    secret.trim().length < 32 ||
    !githubClientId ||
    !githubClientSecret
  ) {
    return null;
  }
  const url = URL.parse(baseUrl);
  if (
    !url ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    return null;
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && local))
    return null;
  return { origin: url.origin, secret, githubClientId, githubClientSecret };
}

export function createIdentityAccess(
  settings: AuthSettings,
  storage: {
    adapter: NonNullable<BetterAuthOptions["database"]>;
    discardUnlinkedUser(userId: string): Promise<void>;
  },
): IdentityAccess {
  const { origin, secret, githubClientId, githubClientSecret } = settings;
  const auth = betterAuth({
    appName: "FlowOps",
    baseURL: origin,
    secret,
    database: storage.adapter,
    telemetry: { enabled: false },
    logger: {
      level: "error",
      log() {
        // Adapter errors may include bound credential and identity values.
        console.error("FlowOps authentication request failed");
      },
    },
    socialProviders: {
      github: { clientId: githubClientId, clientSecret: githubClientSecret },
    },
    account: {
      encryptOAuthTokens: true,
      accountLinking: { disableImplicitLinking: true },
    },
    advanced: { ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] } },
    databaseHooks: {
      user: {
        create: {
          async after(user, context) {
            if (
              context?.path !== "/callback/:id" ||
              context.params?.id !== "github"
            )
              return;
            // Better Auth runs this hook after the D1 account write attempt, including on failure.
            try {
              await storage.discardUnlinkedUser(user.id);
            } catch {
              console.error(
                "FlowOps could not reconcile an incomplete GitHub registration",
              );
            }
          },
        },
      },
    },
  });

  return {
    origin,
    async handle(request) {
      const response = await auth.handler(request);
      // Preserve the provider's cookies and redirect, and keep session responses private.
      const headers = new Headers(response.headers);
      headers.set("Cache-Control", "no-store");
      return new Response(response.body, { status: response.status, headers });
    },
    async userId(headers) {
      const session = await auth.api.getSession({
        headers,
        query: { disableRefresh: true },
      });
      return session?.user.id ?? null;
    },
  };
}
