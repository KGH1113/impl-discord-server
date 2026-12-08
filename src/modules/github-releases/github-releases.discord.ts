const releaseChannel = "1579685688087941212";
export const projects = new Map<number, readonly [string, string, string]>([
  [1276706770, ["KGH1113/TUFReplay", "TUFReplay", "1579685696820486306"]],
  [1312194394, ["KGH1113/Element", "Element", "1579685709118177301"]],
  [1318747181, ["KGH1113/enhanced-countdown", "EnhancedCountdown", "1579685711005876255"]],
  [1296715167, ["KGH1113/TUFHelperLite", "TUFHelperLite", "1579685712746385479"]],
  [1226459994, ["T21C/TUFExtension", "TUFExtension", "1579685714696867981"]]
]);

export type Http = (url: string, options: RequestInit) => Promise<Response>;
export type SendResult =
  | { state: "sent"; messageId: string }
  | { state: "retry"; delayMs: number }
  | { state: "failed" | "unconfirmed" };

export async function checkDestination(http: Http, url: string): Promise<boolean> {
  const response = await http(url, { redirect: "error", signal: AbortSignal.timeout(3000) });
  if (!response.ok) return false;
  const hook = await response.json();
  return hook.type === 1 && hook.channel_id === releaseChannel;
}

export function releaseMessage(repoId: number, tag: string) {
  const [repo, product, role] = projects.get(repoId)!;
  const label = tag.replace(/[^\w.+-]/g, "_").slice(0, 100);
  const url = `https://github.com/${repo}/releases/tag/${encodeURIComponent(tag)}`;
  return {
    content: `<@&${role}> **${product}** · \`${label}\`\n정식 릴리즈 · Stable release\n<${url}>`,
    allowed_mentions: { parse: [], roles: [role] }
  };
}

export async function publish(http: Http, url: string, repoId: number, tag: string): Promise<SendResult> {
  try {
    const result = await http(url + "?wait=true", {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(releaseMessage(repoId, tag))
    });
    if (result.status === 429) {
      const data = await result.json().catch(() => ({}));
      const seconds = Number(data.retry_after ?? result.headers.get("Retry-After"));
      return { state: "retry", delayMs: Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds * 1000) : 60_000 };
    }
    if (result.status >= 400 && result.status < 500) return { state: "failed" };
    if (result.ok) {
      const receipt = await result.json();
      if (receipt.channel_id === releaseChannel && typeof receipt.id === "string" && /^\d{17,20}$/.test(receipt.id)) {
        return { state: "sent", messageId: receipt.id };
      }
    }
  } catch { /* Discord may have accepted the message even though its response was lost. */ }
  return { state: "unconfirmed" };
}
