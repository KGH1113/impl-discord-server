import { validWebhookUrl, type WebhookDestination } from "../discord/webhook";
import { projects } from "./webhook";

export type ProductDestinations = ReadonlyMap<number, WebhookDestination>;

function checkedDestinations(destinations: ProductDestinations, name: string): ProductDestinations {
  if (destinations.size !== projects.size) throw new Error(`Expected all five public repositories in ${name}`);
  for (const [id, [repo]] of projects) {
    const entry = destinations.get(id);
    if (!entry || typeof entry.channelId !== "string" || !/^\d{17,20}$/.test(entry.channelId)
        || typeof entry.webhookUrl !== "string" || !validWebhookUrl(entry.webhookUrl)) {
      throw new Error(`Invalid or missing destination for ${repo} in ${name}`);
    }
  }
  return destinations;
}

export function parseDestinations(raw: string, name: string): ProductDestinations {
  let value;
  try { value = JSON.parse(raw); } catch { throw new Error(`Invalid JSON in ${name}`); }
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== projects.size) {
    throw new Error(`Expected all five public repositories in ${name}`);
  }
  const destinations = new Map<number, WebhookDestination>();
  for (const [id, [repo]] of projects) {
    destinations.set(id, value[repo]);
  }
  return checkedDestinations(destinations, name);
}

export function resolveDestinations(
  products: ProductDestinations | undefined, webhookUrl: string | undefined, channelId: string
): ProductDestinations {
  if (products) return checkedDestinations(products, "GitHub webhook configuration");
  if (!webhookUrl || !validWebhookUrl(webhookUrl)) throw new Error("Invalid Discord webhook configuration");
  return new Map(Array.from(projects.keys(), id => [id, { channelId, webhookUrl }]));
}
