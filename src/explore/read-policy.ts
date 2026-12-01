import type { ExploreReadPolicy } from "../types.js";
import { pathShape, queryType } from "./privacy.js";

const staticTypes = new Set(["stylesheet", "font", "image", "script", "media"]);
const destructive = /(?:^|[^\p{L}])(?:log[-_ ]?out|sign[-_ ]?out|switch[-_ ]?account|delete|destroy|remove)(?:$|[^\p{L}])|退出|登出|切换账号|注销|删除/iu;

export function destructiveUrl(url: URL): boolean {
  let text = url.pathname + "?" + url.searchParams.toString();
  for (let i = 0; i < 4; i++) {
    if (destructive.test(text)) return true;
    if (!text.includes("%")) return false;
    try { text = decodeURIComponent(text); } catch { return true; }
  }
  return destructive.test(text) || text.includes("%");
}

export interface ReadGuard { mode: "explore_readonly"; origin: string; entry: string; strict: boolean; policy?: ExploreReadPolicy }

export function readDecision(guard: ReadGuard, method: string, url: URL, resource: string): string | undefined {
  resource = resource.toLowerCase();
  if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) return "UNSAFE_URL";
  if (!["GET", "HEAD", "OPTIONS"].includes(method)) return "WRITE_METHOD";
  if (destructiveUrl(url)) return "DESTRUCTIVE_GET";
  if (url.origin !== guard.origin) {
    if (guard.strict || method !== "GET" || !staticTypes.has(resource)) return "CROSS_ORIGIN";
    return;
  }
  if (!guard.policy) return;
  // A business endpoint loaded in an <img> is still a business GET.
  if (staticTypes.has(resource) && !/^\/(?:api|graphql|rpc)(?:\/|$)/i.test(url.pathname) &&
    /\.(?:css|js|mjs|woff2?|ttf|otf|png|jpe?g|gif|svg|ico|webp|avif|mp[34]|webm|ogg)$/i.test(url.pathname)) return;
  const entry = new URL(guard.entry);
  if (resource === "document" && url.pathname === entry.pathname && url.search === entry.search) return;
  const parts = url.pathname.split("/");
  const allowed = guard.policy.allow_get.some(rule => {
    const template = rule.path_template.split("/");
    if (parts.length !== template.length || !template.every((p, i) => p === parts[i] ||
      (/^\{\w+\}$/.test(p) && /^[a-zA-Z0-9_-]{1,64}$/.test(parts[i]!)))) return false;
    const seen = new Set<string>();
    for (const [name, value] of url.searchParams) {
      if (!rule.query || !Object.hasOwn(rule.query, name) || seen.has(name)) return false;
      seen.add(name);
      const type = rule.query[name];
      if (value.length > 128 || (type === "id" ? !/^[\w-]{1,64}$/.test(value) :
        type !== "string" && type !== queryType(value))) return false;
    }
    return true;
  });
  return allowed ? undefined : "UNDECLARED_GET " + pathShape(url.pathname).slice(0, 160);
}
