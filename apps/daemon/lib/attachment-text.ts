import { extractText, getDocumentProxy } from "unpdf";

/** The most text of one file that goes to the model, in characters. */
export const MAX_ATTACHMENT_TEXT_CHARS = 100_000;

export const CANNOT_READ_FILE = "Alfred can't read this kind of file yet.";
export const PDF_WITHOUT_TEXT =
  "This PDF has no text Alfred can read. Scanned PDFs aren't supported yet.";

/** The text Alfred can read out of a file, and what kind of file it is. */
export interface ReadableFile {
  mediaType: string;
  /** At most {@link MAX_ATTACHMENT_TEXT_CHARS} characters. */
  text: string;
  /** The file had more text than that. */
  truncated: boolean;
}

/** Why a file can't be read, so the store can refuse it with the right words. */
export type Unreadable = "unsupported_type" | "no_text";

const TEXT_TYPES: Readonly<Record<string, string>> = {
  txt: "text/plain",
  md: "text/markdown",
  markdown: "text/markdown",
  csv: "text/csv",
  json: "application/json",
};

function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot < 0 ? "" : name.slice(dot + 1).toLowerCase();
}

function cap(text: string): Pick<ReadableFile, "text" | "truncated"> {
  if (text.length <= MAX_ATTACHMENT_TEXT_CHARS) return { text, truncated: false };
  let end = MAX_ATTACHMENT_TEXT_CHARS;
  // Never cut a character in two.
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return { text: text.slice(0, end), truncated: true };
}

function utf8(bytes: Buffer): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return undefined;
  }
}

async function pdfText(bytes: Buffer): Promise<{ text: string } | Unreadable> {
  try {
    const document = await getDocumentProxy(new Uint8Array(bytes));
    const { text } = await extractText(document, { mergePages: true });
    return text.trim().length === 0 ? "no_text" : { text };
  } catch {
    return "unsupported_type";
  }
}

/**
 * Read a file by what its bytes are and what its name says: a PDF by its `%PDF-` header, text
 * files by their extension and valid UTF-8 (JSON must also parse). The type the sender claimed
 * is never trusted.
 */
export async function readFile(name: string, bytes: Buffer): Promise<ReadableFile | Unreadable> {
  if (bytes.subarray(0, 5).toString("latin1") === "%PDF-") {
    const pdf = await pdfText(bytes);
    return typeof pdf === "string" ? pdf : { mediaType: "application/pdf", ...cap(pdf.text) };
  }
  const mediaType = TEXT_TYPES[extensionOf(name)];
  if (mediaType === undefined) return "unsupported_type";
  const decoded = utf8(bytes);
  if (decoded === undefined) return "unsupported_type";
  const text = decoded.startsWith("﻿") ? decoded.slice(1) : decoded;
  if (mediaType === "application/json") {
    try {
      JSON.parse(text);
    } catch {
      return "unsupported_type";
    }
  }
  return { mediaType, ...cap(text) };
}
