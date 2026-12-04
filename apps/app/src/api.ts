export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly currentRevision?: number,
  ) {
    super(message);
  }
}

export async function readJson<T>(
  path: string,
  init?: RequestInit,
): Promise<T> {
  const response = await fetch(path, init);
  if (!response.ok) {
    const result: { error?: string; currentRevision?: number } | null =
      await response.json().catch(() => null);
    throw new ApiError(
      result?.error || "Request failed. Try again.",
      response.status,
      result?.currentRevision,
    );
  }
  return response.json();
}

export function sendJson<T>(
  path: string,
  method: "POST" | "PUT",
  body: unknown,
  headers?: HeadersInit,
) {
  const requestHeaders = new Headers(headers);
  requestHeaders.set("Content-Type", "application/json");
  return readJson<T>(path, {
    method,
    headers: requestHeaders,
    body: JSON.stringify(body),
  });
}
