import { crc32, inflateRawSync } from "node:zlib";
import { ContractError } from "../types.js";
import { decodeEntities } from "./entities.js";

export const DOCX_BYTE_LIMIT = 20 * 1024 * 1024;

function invalidZip(): never {
  throw new ContractError("Malformed or unsupported DOCX ZIP archive");
}

function documentXml(zip: Buffer): string {
  if (zip.length > DOCX_BYTE_LIMIT) throw new ContractError("DOCX exceeds the 20 MiB input limit");
  // The EOCD may be followed by a ZIP comment of up to 65535 bytes.
  let end = zip.length - 22;
  const first = Math.max(0, end - 65535);
  while (end >= first && !(zip.readUInt32LE(end) === 0x06054b50 &&
    end + 22 + zip.readUInt16LE(end + 20) === zip.length)) end--;
  if (end < first || zip.readUInt32LE(end + 4) !== 0) invalidZip();
  const entries = zip.readUInt16LE(end + 10);
  let cursor = zip.readUInt32LE(end + 16);
  const centralStart = cursor;
  if (entries !== zip.readUInt16LE(end + 8) || cursor + zip.readUInt32LE(end + 12) !== end) invalidZip();

  let xml: Buffer | undefined;
  for (let i = 0; i < entries; i++) {
    if (cursor + 46 > end || zip.readUInt32LE(cursor) !== 0x02014b50) invalidZip();
    const at = cursor;
    const nameLength = zip.readUInt16LE(at + 28);
    cursor += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
    if (cursor > end) invalidZip();
    const name = zip.subarray(at + 46, at + 46 + nameLength);
    if (name.toString() !== "word/document.xml") continue;
    const flags = zip.readUInt16LE(at + 8);
    const method = zip.readUInt16LE(at + 10);
    const compressed = zip.readUInt32LE(at + 20);
    const size = zip.readUInt32LE(at + 24);
    const local = zip.readUInt32LE(at + 42);
    if (size > DOCX_BYTE_LIMIT) throw new ContractError("DOCX document XML exceeds 20 MiB");
    if (xml || (flags & 0x41) || ![0, 8].includes(method) || zip.readUInt16LE(at + 34) !== 0 ||
        local + 30 > centralStart || zip.readUInt32LE(local) !== 0x04034b50 ||
        zip.readUInt16LE(local + 6) !== flags || zip.readUInt16LE(local + 8) !== method) invalidZip();
    const nameEnd = local + 30 + zip.readUInt16LE(local + 26);
    const start = nameEnd + zip.readUInt16LE(local + 28);
    if (start + compressed > centralStart || !name.equals(zip.subarray(local + 30, nameEnd))) invalidZip();
    if (!(flags & 8) && (zip.readUInt32LE(local + 14) !== zip.readUInt32LE(at + 16) ||
        zip.readUInt32LE(local + 18) !== compressed || zip.readUInt32LE(local + 22) !== size)) invalidZip();
    const payload = zip.subarray(start, start + compressed);
    if (method === 0 && compressed !== size) invalidZip();
    try {
      xml = method === 0 ? payload : inflateRawSync(payload, { maxOutputLength: Math.max(1, size) });
    } catch { throw new ContractError("Invalid or oversized deflated DOCX document XML"); }
    if (xml.length !== size || crc32(xml) !== zip.readUInt32LE(at + 16)) invalidZip();
  }
  if (cursor !== end || !xml) invalidZip();
  try { return new TextDecoder("utf-8", { fatal: true }).decode(xml); }
  catch { throw new ContractError("DOCX document XML requires UTF-8"); }
}

export function docxToMarkdown(zip: Buffer): string {
  const xml = documentXml(zip);
  const lines: string[] = [];
  const tags: string[] = [];
  // Paragraphs collect runs, cells collect paragraphs, and rows collect cells.
  const blocks: Array<{ tag: string; parts: string[]; level: number }> = [];
  let seenDocument = false;
  let pos = 0;
  const token = /<!--[\s\S]*?-->|<\?[^?]*\?>|<\/?[\w:.-]+(?:[^<>"']|"[^"]*"|'[^']*')*>|[^<]+/gy;
  const invalid = () => new ContractError("Malformed DOCX document XML");
  while (pos < xml.length) {
    const match = token.exec(xml);
    if (!match) throw invalid();
    const text = match[0];
    pos = token.lastIndex;
    const block = blocks.at(-1);
    if (text[0] !== "<") {
      if (tags.at(-1) === "w:t" && block?.tag === "w:p") block.parts.push(decodeEntities(text));
      else if (!tags.length && text.trim()) throw invalid();
      continue;
    }
    if (text.startsWith("<?") || text.startsWith("<!--")) continue;
    const tag = /^<\/?([\w:.-]+)/.exec(text)![1]!;
    if (!text.startsWith("</")) {
      if (!tags.length) {
        if (tag !== "w:document" || seenDocument) throw invalid();
        seenDocument = true;
      }
      tags.push(tag);
      if (tag === "w:p" || tag === "w:tc" || tag === "w:tr") blocks.push({ tag, parts: [], level: 0 });
      if (block?.tag === "w:p") {
        if (tag === "w:tab" || tag === "w:br") block.parts.push(tag === "w:tab" ? "\t" : "\n");
        if (tag === "w:pStyle" || tag === "w:outlineLvl") {
          const val = /\bw:val\s*=\s*(["'])(.*?)\1/.exec(text)?.[2] ?? "";
          const level = tag === "w:pStyle" ? /^(?:Heading\s*)?([1-6])$/i.exec(val)?.[1] :
            /^[0-5]$/.test(val) ? Number(val) + 1 : undefined;
          if (level) block.level = Math.min(4, Number(level));
        }
      }
      if (!text.endsWith("/>")) continue;
    }
    if (tags.pop() !== tag) throw invalid();
    if (blocks.at(-1)?.tag === tag) {
      const finished = blocks.pop()!;
      const parent = blocks.at(-1);
      const separator = tag === "w:tr" ? " | " : tag === "w:tc" ? " " : "";
      const prefix = !parent && finished.level ? "#".repeat(finished.level) + " " : "";
      (parent?.parts ?? lines).push(prefix + finished.parts.join(separator));
    }
  }
  if (!seenDocument || tags.length) throw invalid();
  return lines.join("\n");
}
