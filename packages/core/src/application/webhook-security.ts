const encoder = new TextEncoder();
const maxClockSkewSeconds = 5 * 60;
export const webhookBodyLimit = 128 * 1024;

function hex(bytes: Uint8Array) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
}

function decodeHex(value: string) {
  return Uint8Array.from(value.match(/.{2}/g) ?? [], (byte) =>
    Number.parseInt(byte, 16),
  );
}

export function createWebhookSecurity(secretKey: string | undefined) {
  if (!secretKey || !/^[0-9a-f]{64}$/i.test(secretKey)) return null;
  const keyBytes = decodeHex(secretKey);
  return {
    async issue(scope: string) {
      const key = await crypto.subtle.importKey(
        "raw",
        keyBytes,
        "AES-GCM",
        false,
        ["encrypt"],
      );
      const secret = hex(crypto.getRandomValues(new Uint8Array(32)));
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const cipher = await crypto.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData: encoder.encode(scope) },
        key,
        encoder.encode(secret),
      );
      return { secret, envelope: `${hex(iv)}.${hex(new Uint8Array(cipher))}` };
    },
    async verify(
      scope: string,
      envelope: string,
      proof: WebhookProof,
      body: ArrayBuffer,
    ) {
      const [iv, ciphertext] = envelope.split(".");
      const key = await crypto.subtle.importKey(
        "raw",
        keyBytes,
        "AES-GCM",
        false,
        ["decrypt"],
      );
      const secret = await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: decodeHex(iv),
          additionalData: encoder.encode(scope),
        },
        key,
        decodeHex(ciphertext),
      );
      const hmac = await crypto.subtle.importKey(
        "raw",
        secret,
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["verify"],
      );
      const prefix = encoder.encode(`${proof.timestamp}.${proof.delivery}.`);
      const message = new Uint8Array(prefix.byteLength + body.byteLength);
      message.set(prefix);
      message.set(new Uint8Array(body), prefix.byteLength);
      return crypto.subtle.verify("HMAC", hmac, proof.signature, message);
    },
  };
}

export interface WebhookProof {
  timestamp: string;
  delivery: string;
  signature: Uint8Array<ArrayBuffer>;
}

export function parseWebhookProof(
  headers: Headers,
  now: number,
): WebhookProof | null {
  const timestamp = headers.get("X-FlowOps-Timestamp") ?? "";
  const delivery = headers.get("X-FlowOps-Delivery") ?? "";
  const signature = headers.get("X-FlowOps-Signature") ?? "";
  if (
    !/^\d{1,12}$/.test(timestamp) ||
    Math.abs(Math.floor(now / 1000) - Number(timestamp)) >
      maxClockSkewSeconds ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(delivery) ||
    !/^v1=[0-9a-f]{64}$/i.test(signature)
  )
    return null;
  return { timestamp, delivery, signature: decodeHex(signature.slice(3)) };
}
