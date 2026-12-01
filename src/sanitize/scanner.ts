import { readFileSync, readdirSync } from "node:fs";
import { isIPv4 } from "node:net";
import { extname, join, relative, sep } from "node:path";
import type { SanitizeFinding, SanitizeReport } from "../types.js";

const skippedDirectories = new Set(["node_modules", ".git", "dist", ".green-proof-ws"]);
const binaryExtensions = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".sqlite", ".db", ".zip", ".woff", ".woff2",
  ".bmp", ".tiff", ".avif", ".pdf", ".gz", ".tgz", ".7z", ".ttf", ".otf", ".mp4", ".mp3", ".wasm"
]);
const sessionFilename = /^(?:storage-state|auth-state|cookies)(?:[-_.].+)?\.json$/;
const allowedEnvNames = new Set([".env.example", ".env.test"]);
const posixHomePath = /(?<![\w/])(?:file:\/\/)?\/(?:Users|home|mnt\/c\/Users)\/[^/\\\r\n"'<>\x60]+\//i;
const windowsHomePath = /(?<!\w)[a-z]:\\{1,2}Users\\{1,2}[^/\\\r\n"'<>\x60]+\\{1,2}/i;
const credentials = [
  /\bAKIA[0-9A-Z]{16}(?![A-Za-z0-9])/,
  /\bghp_[A-Za-z0-9]{20,}/,
  /\bsk-[A-Za-z0-9]{20,}/,
  /\bBearer[ \t]+[A-Za-z0-9._-]{24,}/i,
  new RegExp(["-----BEGIN", "[^\\r\\n]*PRIVATE", "KEY-----"].join(" "))
];

function isSensitiveFile(name: string): boolean {
  return name === "id_rsa" || sessionFilename.test(name) || /\.(?:pem|key)$/.test(name) ||
    (!allowedEnvNames.has(name) && (name === ".env" || name.startsWith(".env.")));
}

function includesPrivateIp(line: string): boolean {
  const candidates = line.matchAll(/(?<![\w.])(?:10|172|192)(?:\.\d{1,3}){3}(?!\w|\.\d)/g);
  for (const [ip] of candidates) {
    if (!isIPv4(ip)) continue;
    const [first, second] = ip.split(".").map(Number);
    if (first === 10 || (first === 172 && second! >= 16 && second! <= 31) ||
      (first === 192 && second === 168)) return true;
  }
  return false;
}

export function scanDirectoryForSanitization(targetDir: string, options?: { blocklist?: string[] }): SanitizeReport {
  const findings: SanitizeFinding[] = [];
  const blocklist = (options?.blocklist ?? []).filter(word => word.length > 0).map(word => word.toLowerCase());
  let scanned_files = 0;
  let skipped_files = 0;

  function scanFile(path: string, file: string) {
    const bytes = readFileSync(path);
    // UTF-16 text is common in files saved from Windows editors.
    const utf16le = bytes[0] === 0xff && bytes[1] === 0xfe;
    const utf16be = bytes[0] === 0xfe && bytes[1] === 0xff;
    if (!utf16le && !utf16be && bytes.includes(0)) {
      skipped_files++;
      return;
    }
    scanned_files++;
    const encoding = utf16le ? "utf-16le" : utf16be ? "utf-16be" : "utf-8";
    const lines = new TextDecoder(encoding).decode(bytes).split(/\r\n|\n|\r/);
    for (const [index, text] of lines.entries()) {
      function flag(rule: string, excerpt: string) {
        findings.push({ file, line: index + 1, rule, severity: "error", excerpt });
      }
      if (includesPrivateIp(text)) flag("private_ip", "[private IP redacted]");
      if (posixHomePath.test(text) || windowsHomePath.test(text)) flag("personal_path", "[personal path redacted]");
      if (credentials.some(pattern => pattern.test(text))) flag("credential", "[credential redacted]");
      if (blocklist.length > 0) {
        const lower = text.toLowerCase();
        if (blocklist.some(word => lower.includes(word))) flag("blocklist", "[blocked term redacted]");
      }
    }
  }

  function scanDirectory(directory: string) {
    const entries = readdirSync(directory, { withFileTypes: true });
    entries.sort((left, right) => left.name < right.name ? -1 : left.name > right.name ? 1 : 0);
    for (const entry of entries) {
      const path = join(directory, entry.name);
      const name = entry.name.toLowerCase();
      const file = relative(targetDir, path).split(sep).join("/");
      if (entry.isDirectory()) {
        if (skippedDirectories.has(name)) skipped_files++;
        else scanDirectory(path);
      } else if (isSensitiveFile(name) || /(?:^|\/)auth\/[^/]+\.json$/i.test(file) ||
          /(?:^|\/)explore\/[^/]+\/(?:capability\.key|session\.sqlite(?:-wal|-shm|-journal)?)$/i.test(file)) {
        findings.push({ file, rule: "sensitive_filename", severity: "error", excerpt: "[sensitive file not opened]" });
        skipped_files++;
      } else if (name === ".git" || !entry.isFile() || binaryExtensions.has(extname(name))) {
        skipped_files++;
      } else {
        scanFile(path, file);
      }
    }
  }

  scanDirectory(targetDir);
  return { target_dir: targetDir, clean: findings.every(finding => finding.severity !== "error"), scanned_files, skipped_files, findings };
}
