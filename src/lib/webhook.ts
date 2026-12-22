import { createHmac } from "node:crypto";

export type WebhookEvent = "book.translate_requested" | "book.translated" | "book.failed";

export function isWebhookConfigured(): boolean {
  return Boolean(process.env.LIBREGET_NOTIFY_WEBHOOK?.trim());
}

/**
 * Notify an external automation endpoint (e.g. a DAEX generic webhook).
 * Requests are signed with `x-signature: sha256=<hmac hex>` when
 * LIBREGET_WEBHOOK_SECRET is configured.
 */
export async function notifyWebhook(
  event: WebhookEvent,
  data: Record<string, unknown>,
): Promise<boolean> {
  const url = process.env.LIBREGET_NOTIFY_WEBHOOK?.trim();
  if (!url) return false;

  const payload = JSON.stringify({
    event,
    timestamp: new Date().toISOString(),
    ...data,
  });

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "User-Agent": "Shuyi/1.0",
    "x-libreget-event": event,
  };
  const secret = process.env.LIBREGET_WEBHOOK_SECRET?.trim();
  if (secret) {
    const signature = createHmac("sha256", secret).update(payload).digest("hex");
    headers["x-signature"] = `sha256=${signature}`;
  }

  let lastError = "";
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const response = await fetch(url, {
        method: "POST",
        headers,
        body: payload,
        signal: AbortSignal.timeout(10000),
      });
      if (response.ok) return true;
      lastError = `HTTP ${response.status}`;
      // Do not retry on client errors (bad signature, filtered, etc.).
      if (response.status >= 400 && response.status < 500) break;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    if (attempt === 0) {
      await new Promise((resolve) => setTimeout(resolve, 800));
    }
  }
  console.error(`[webhook] ${event} delivery failed: ${lastError}`);
  return false;
}
