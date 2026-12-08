import { projects } from "../../integrations/github/webhook";
export type { Http } from "../../integrations/discord/webhook";

export const releaseChannel = "1579685688087941212";

export function releaseMessage(repoId: number, tag: string) {
  const [repo, product, role] = projects.get(repoId)!;
  const label = tag.replace(/[^\w.+-]/g, "_").slice(0, 100);
  const url = `https://github.com/${repo}/releases/tag/${encodeURIComponent(tag)}`;
  return {
    content: `<@&${role}> **${product}** · \`${label}\`\n정식 릴리즈 · Stable release\n<${url}>`,
    allowed_mentions: { parse: [], roles: [role] }
  };
}
