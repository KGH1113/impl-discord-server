export type Http = (url: string, options: RequestInit) => Promise<Response>;
export type WebhookDestination = { channelId: string; webhookUrl: string };
export type SendResult =
  | { state: "sent"; messageId: string }
  | { state: "retry"; delayMs: number; global: boolean }
  | { state: "failed" | "unconfirmed" };

export async function checkDestination(http: Http, url: string, channelId: string): Promise<boolean> {
  const response = await http(url, { redirect: "error", signal: AbortSignal.timeout(3000) });
  if (!response.ok) return false;
  const hook = await response.json();
  return hook.type === 1 && hook.channel_id === channelId;
}

export const validWebhookUrl = (url: string) => /^https:\/\/discord\.com\/api(?:\/v10)?\/webhooks\/\d{17,20}\/[A-Za-z0-9._-]+$/.test(url);

export type DiscordWebhookMessage = { content: string; allowed_mentions: { parse: string[]; roles?: string[] } };

export async function publishWebhook(http: Http, url: string, channelId: string, message: DiscordWebhookMessage): Promise<SendResult> {
  try {
    const result = await http(url + "?wait=true", {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(message)
    });
    if (result.status === 429) {
      const data = await result.json().catch(() => ({}));
      const seconds = Number(data.retry_after ?? result.headers.get("Retry-After"));
      return { state: "retry", delayMs: Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds * 1000) : 60_000,
        global: data.global === true || result.headers.get("X-RateLimit-Global") === "true" };
    }
    if (result.status >= 400 && result.status < 500) return { state: "failed" };
    if (result.ok) {
      const receipt = await result.json();
      if (receipt.channel_id === channelId && typeof receipt.id === "string" && /^\d{17,20}$/.test(receipt.id)) {
        return { state: "sent", messageId: receipt.id };
      }
    }
  } catch { /* Discord may have accepted the message even though its response was lost. */ }
  return { state: "unconfirmed" };
}
