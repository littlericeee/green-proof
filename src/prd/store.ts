import { closeSync, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import { basename, extname } from "node:path";
import { sha256Hex } from "../contracts/validator.js";
import { validateWorkspaceId } from "../storage/identifiers.js";
import type { WorkspaceLedger } from "../storage/ledger.js";
import {
  ContractError, type ImportPrdOptions, type PrdSectionOutline, type PrdSourceFormat,
  type ReadPrdOptions, type SearchPrdOptions
} from "../types.js";
import { docxToMarkdown, DOCX_BYTE_LIMIT } from "./docx.js";
import { decodeEntities } from "./entities.js";

const formats = new Map<string, PrdSourceFormat>([
  [".md", "markdown"], [".markdown", "markdown"], [".txt", "text"], [".text", "text"],
  [".html", "html"], [".htm", "html"], [".docx", "docx"]
]);

export function validatePrdModuleId(moduleId: string): string {
  return validateWorkspaceId(moduleId, "PRD module ID");
}

function htmlToMarkdown(html: string): string {
  const text = html.replace(/<!--[\s\S]*?(?:-->|$)/g, "")
    .replace(/<(script|style|noscript)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, "")
    .replace(/[\t\n\f\r ]+/g, " ")
    .replace(/<h([1-4])\b[^>]*>/gi, (_, n: string) => "\n" + "#".repeat(Number(n)) + " ")
    .replace(/<\/h[1-4]\s*>|<\/?(?:p|div|li|tr|br|section|article)\b[^>]*>/gi, "\n")
    .replace(/<\/(?:td|th)\s*>\s*<(?:td|th)\b[^>]*>/gi, " | ")
    .replace(/<\/?[a-z!](?:[^<>"']|"[^"]*"|'[^']*')*>/gi, "");
  return decodeEntities(text).split(/\r\n?|\n/).map(line => line.trim()).filter(Boolean).join("\n");
}

function splitSections(markdown: string, fallbackHeading: string) {
  const lines = markdown.split("\n");
  const sections: Array<PrdSectionOutline & { content: string }> = [];
  let start = 0, level = 0, heading = fallbackHeading;
  let fence: string | undefined;
  function finish(end: number) {
    const content = lines.slice(start, end).join("\n");
    const ordinal = sections.length + 1;
    sections.push({
      section_id: "SEC-" + String(ordinal).padStart(3, "0"), ordinal, heading, level,
      line_start: start + 1, line_end: end, char_count: content.length, content
    });
  }
  for (const [index, line] of lines.entries()) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1]!.startsWith(fence) && !marker[2]!.trim()) fence = undefined;
      continue;
    }
    if (marker && !(marker[1]![0] === "`" && marker[2]!.includes("`"))) {
      fence = marker[1];
      continue;
    }
    const match = /^(#{1,4})\s+(.+?)\s*$/.exec(line);
    if (!match || !match[2]!.trim()) continue;
    if (index > start) finish(index);
    start = index;
    heading = match[2]!.trim();
    level = match[1]!.length;
  }
  finish(lines.length);
  return sections;
}

function readDocx(path: string): Buffer {
  const fd = openSync(path, "r");
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > DOCX_BYTE_LIMIT) throw new ContractError("Expected a DOCX file of at most 20 MiB");
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (!count) throw new ContractError("Incomplete DOCX file");
      offset += count;
    }
    if (fstatSync(fd).size !== offset) throw new ContractError("DOCX file changed during import");
    return bytes;
  } finally { closeSync(fd); }
}

export function parsePrdSource(options: ImportPrdOptions) {
  validatePrdModuleId(options.moduleId);
  const ext = extname(options.filePath);
  const format = formats.get(ext.toLowerCase());
  if (!format) throw new ContractError("Unsupported PRD format. Expected Markdown, text, HTML or DOCX");
  const bytes = format === "docx" ? readDocx(options.filePath) : readFileSync(options.filePath);
  const text = format === "docx" ? docxToMarkdown(bytes) : decodePrdText(bytes);
  const markdown = (format === "html" ? htmlToMarkdown(text) : text).replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n").replaceAll("\0", "\ufffd").replace(/^(?:[ \t]*\n)+/, "").trimEnd();
  if (!markdown) throw new ContractError("PRD contains no text");
  const fallback = options.title?.trim() || basename(options.filePath, ext);
  const sections = splitSections(markdown, fallback);
  return {
    title: options.title?.trim() || sections.find(s => s.level > 0)?.heading || fallback,
    source_format: format, source_name: basename(options.filePath), sha256: sha256Hex(bytes), markdown, sections
  };
}

function decodePrdText(bytes: Buffer): string {
  const bom = bytes.length >= 2 ? bytes.readUInt16BE(0) : 0;
  const encoding = bom === 0xfffe ? "utf-16le" : bom === 0xfeff ? "utf-16be" : "utf-8";
  try { return new TextDecoder(encoding, { fatal: true }).decode(bytes); }
  catch { throw new ContractError("Invalid " + encoding + " byte sequence in PRD text"); }
}

export function importPrdDocument(ledger: WorkspaceLedger, options: ImportPrdOptions) {
  return ledger.importPrdDocument(options);
}

export function listPrdDocuments(ledger: WorkspaceLedger, moduleId?: string) {
  return ledger.listPrdDocuments(moduleId);
}

export function readPrdDocument(ledger: WorkspaceLedger, options: ReadPrdOptions) {
  return ledger.readPrdDocument(options);
}

export function searchPrdSections(ledger: WorkspaceLedger, options: SearchPrdOptions) {
  return ledger.searchPrdSections(options);
}
