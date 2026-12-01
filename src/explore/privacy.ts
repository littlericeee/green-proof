const sensitive = /@|(?:https?|wss?):\/\/|\b(?:bearer|basic|api[-_ ]?key|password|secret|token)\b|(?:sk[-_]|gh[pousr]_|AKIA|eyJ)[\w.-]+|(?:\+?\d[\s().-]*){7,}|[a-f0-9]{16,}|[A-Za-z0-9_+/=-]{28,}|\[redacted\]/i;

export function staticLabel(raw: string, approved?: readonly string[]): string | undefined {
  const value = raw.replace(/\s+/gu, " ").trim();
  if (!value || value.length > 64 || sensitive.test(value) || /[\u0000-\u001f]/u.test(value)) return;
  if (approved && !approved.includes(value)) return;
  return value;
}

export function safeIdentifier(raw: string): string | undefined {
  return /^[A-Za-z][A-Za-z0-9_-]{0,47}$/.test(raw) && staticLabel(raw) ? raw : undefined;
}

export function pathShape(path: string): string {
  const parts = path.split("/");
  return parts.map((segment, index) => {
    if (!segment) return "";
    const collection = /^(?:accounts|users|members|customers|nodes|items|orders|projects|records|rules|teams|orgs)$/i.test(parts[index - 1] ?? "");
    return !collection && /^[a-z][a-z-]{0,23}$/.test(segment) && staticLabel(segment) ? segment : "{id}";
  }).join("/");
}

export function queryType(value: string) {
  if (/^\d{1,16}$/.test(value)) return "integer";
  if (/^(?:true|false)$/.test(value)) return "boolean";
  return "string";
}

export function routeShape(url: URL): string {
  const hashRoute = url.hash.startsWith("#/") ? url.hash.slice(1).split("?", 1)[0]! : "";
  return pathShape(url.pathname) + (hashRoute ? "#" + pathShape(hashRoute) : "");
}
