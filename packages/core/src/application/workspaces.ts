export const workspaceRoles = ["owner", "editor", "viewer"] as const;
export const workspaceNameLimit = 128;

export interface Workspace {
  id: string;
  name: string;
  role: (typeof workspaceRoles)[number];
}

type CreateWorkspaceResult =
  | { kind: "created"; workspace: Workspace }
  | { kind: "existing"; workspace: Workspace }
  | { kind: "identity_missing" };

export interface WorkspaceRepository {
  list(userId: string): Promise<Workspace[]>;
  get(userId: string, workspaceId: string): Promise<Workspace | null>;
  createFirst(
    userId: string,
    workspace: { id: string; name: string },
  ): Promise<CreateWorkspaceResult>;
}

export function createWorkspaceService(repository: WorkspaceRepository) {
  return {
    list: (userId: string) => repository.list(userId),
    get: (userId: string, workspaceId: string) =>
      repository.get(userId, workspaceId),
    async createFirst(userId: string, name: string) {
      const normalizedName = name.trim();
      if (!normalizedName || normalizedName.length > workspaceNameLimit) {
        return { kind: "invalid_name" } as const;
      }
      return repository.createFirst(userId, {
        id: crypto.randomUUID(),
        name: normalizedName,
      });
    },
  };
}

export type WorkspaceService = ReturnType<typeof createWorkspaceService>;
