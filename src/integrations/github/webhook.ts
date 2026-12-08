import { createHmac, timingSafeEqual } from "node:crypto";

export const projects = new Map<number, readonly [string, string, string]>([
  [1276706770, ["KGH1113/TUFReplay", "TUFReplay", "1579685696820486306"]],
  [1312194394, ["KGH1113/Element", "Element", "1579685709118177301"]],
  [1318747181, ["KGH1113/enhanced-countdown", "EnhancedCountdown", "1579685711005876255"]],
  [1296715167, ["KGH1113/TUFHelperLite", "TUFHelperLite", "1579685712746385479"]],
  [1226459994, ["T21C/TUFExtension", "TUFExtension", "1579685714696867981"]]
]);

export const webhookReply = (status: number, text: string) =>
  new Response(text, { status, headers: { "Cache-Control": "no-store" } });

export async function verifiedGithubEvent(request: Request, secret: string) {
  const delivery = request.headers.get("X-GitHub-Delivery") || "";
  if (!/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(delivery)) return webhookReply(400, "Missing delivery ID");
  const signature = request.headers.get("X-Hub-Signature-256") || "";
  if (!/^sha256=[0-9a-f]{64}$/.test(signature) || !request.body) return webhookReply(401, "Invalid signature");
  const hmac = createHmac("sha256", secret);
  const chunks: Uint8Array[] = [];
  let length = 0;
  let body;
  try {
    for await (const chunk of request.body) {
      length += chunk.byteLength;
      if (length > 4 * 1024 * 1024) return webhookReply(413, "Payload too large");
      hmac.update(chunk);
      chunks.push(chunk);
    }
    if (!timingSafeEqual(hmac.digest(), Buffer.from(signature.slice(7), "hex"))) return webhookReply(401, "Invalid signature");
    body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch { return webhookReply(400, "Invalid request body"); }
  const repo = body?.repository;
  const project = projects.get(repo?.id);
  if (!project || repo.private !== false || repo.full_name !== project[0]) return webhookReply(403, "Repository rejected");
  return { delivery: delivery.toLowerCase(), body, repoId: Number(repo.id), event: request.headers.get("X-GitHub-Event") };
}
