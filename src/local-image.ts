/**
 * Turning an image an agent names into something the API takes.
 *
 * The API takes a source image as an http(s) URL or as a `data:` base64 URI,
 * which it stores under an address of its own for the model to fetch. An
 * agent cannot write megabytes of base64 into a tool call, so on a server
 * that runs on the user's own machine (stdio) a local file path is read here
 * and sent inline.
 *
 * That makes this the one place the server reads the user's disk, and what
 * it reads is uploaded. So it is narrow on purpose: a regular file, at most
 * 25 MB (the API's own limit), that begins with a PNG, JPEG, WebP or GIF
 * signature and is built as that format is, block after block (see
 * hasImageStructure). The signature alone is not enough to go by: a text
 * file can begin with "GIF89a". A key file or a document is refused whatever
 * its name is, and without saying more about it than that it is no image.
 * Over HTTP the server is not on the user's machine and paths are refused
 * outright.
 */

import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { KunavoInputError } from "./errors.js";

/** The API's upload limit (POST /v1/files and inline images). */
export const MAX_IMAGE_BYTES = 25 * 1024 * 1024;

const ascii = (bytes: Uint8Array, from: number, to: number): string =>
  Buffer.from(bytes.subarray(from, to)).toString("latin1");

/** The image type a file's leading bytes say it is, or null. */
export function sniffImageType(bytes: Uint8Array): string | null {
  if (bytes.length < 12) return null;
  const hex = Buffer.from(bytes.subarray(0, 8)).toString("hex");
  if (hex === "89504e470d0a1a0a") return "image/png";
  if (hex.startsWith("ffd8ff")) return "image/jpeg";
  const head = ascii(bytes, 0, 12);
  if (head.startsWith("GIF87a") || head.startsWith("GIF89a")) return "image/gif";
  if (head.startsWith("RIFF") && head.slice(8, 12) === "WEBP") return "image/webp";
  return null;
}

/** CRC-32 as PNG uses it (the polynomial of zlib), over `bytes`. */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** The size of a colour table a GIF's packed byte announces, or 0. */
const gifTable = (packed: number): number => (packed & 0x80 ? 3 * 2 ** ((packed & 0x07) + 1) : 0);

/** JPEG markers that are followed by a two-byte length and that many bytes. */
const jpegSegment = (marker: number): boolean =>
  (marker >= 0xc0 && marker <= 0xcf) ||
  (marker >= 0xdb && marker <= 0xdf) ||
  (marker >= 0xe0 && marker <= 0xef) ||
  marker === 0xfe;

/**
 * Whether the file is built the way its first bytes say it is, read as far as
 * the format lets a reader go without decoding the picture:
 *
 *  - PNG: every chunk to IEND, each with its length inside the file and a
 *    checksum that matches; the first is the 13-byte IHDR.
 *  - JPEG: the chain of segments up to the start of the scan, each with its
 *    length, and an end marker somewhere after it.
 *  - GIF: the screen descriptor, then every extension and image block to the
 *    trailer, with at least one image.
 *  - WebP: a RIFF length that fits the file, and chunks that fill it.
 *
 * Not a decoder, and what it is for is narrow: this code uploads the file, so
 * a file that only begins like an image (a text file that starts "GIF89a", a
 * signature with something else after it) must not pass. What a camera or an
 * editor leaves after the end of the picture is not looked at.
 */
export function hasImageStructure(bytes: Uint8Array, type: string): boolean {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const n = b.length;
  switch (type) {
    case "image/png": {
      let at = 8;
      let first = true;
      while (at + 12 <= n) {
        const length = b.readUInt32BE(at);
        const end = at + 12 + length;
        if (end > n) return false;
        const name = b.toString("latin1", at + 4, at + 8);
        if (!/^[A-Za-z]{4}$/.test(name)) return false;
        if (first && (name !== "IHDR" || length !== 13)) return false;
        if (crc32(b.subarray(at + 4, at + 8 + length)) !== b.readUInt32BE(at + 8 + length)) return false;
        if (name === "IEND") return true;
        first = false;
        at = end;
      }
      return false;
    }
    case "image/jpeg": {
      let at = 2;
      let segments = 0;
      while (at + 4 <= n) {
        if (b[at] !== 0xff) return false;
        // A marker may be preceded by any number of fill bytes.
        while (b[at + 1] === 0xff && at + 4 < n) at += 1;
        const marker = b[at + 1]!;
        if (marker === 0xda) {
          // The scan: the picture itself, up to an end marker.
          return segments >= 1 && b.indexOf(Buffer.from([0xff, 0xd9]), at + 2) !== -1;
        }
        if (!jpegSegment(marker)) return false;
        const length = b.readUInt16BE(at + 2);
        if (length < 2) return false;
        at += 2 + length;
        segments += 1;
      }
      return false;
    }
    case "image/gif": {
      if (n < 14) return false;
      /** Past a run of sub-blocks (a size byte, that many bytes, until a size of 0), or -1. */
      const pastSubBlocks = (from: number): number => {
        let at = from;
        while (at < n) {
          const size = b[at]!;
          at += 1;
          if (size === 0) return at;
          at += size;
        }
        return -1;
      };
      let at = 13 + gifTable(b[10]!);
      let images = 0;
      while (at < n) {
        const block = b[at]!;
        if (block === 0x3b) return images > 0;
        if (block === 0x21) {
          at = pastSubBlocks(at + 2);
        } else if (block === 0x2c) {
          if (at + 10 > n) return false;
          // Descriptor, a local colour table if it has one, the code size.
          at = pastSubBlocks(at + 10 + gifTable(b[at + 9]!) + 1);
          images += 1;
        } else {
          return false;
        }
        if (at < 0) return false;
      }
      // Ended on a block's last byte with no trailer: written short, and read
      // by everything all the same.
      return images > 0 && at === n;
    }
    case "image/webp": {
      if (n < 20) return false;
      // RIFF states the length of everything after its own eight bytes.
      const end = 8 + b.readUInt32LE(4);
      if (end < 20 || end > n + 1) return false;
      let at = 12;
      let chunks = 0;
      let extended = false;
      while (at + 8 <= Math.min(end, n)) {
        const name = b.toString("latin1", at, at + 4);
        if (!/^[\x20-\x7e]{4}$/.test(name)) return false;
        const size = b.readUInt32LE(at + 4);
        const data = at + 8;
        if (chunks === 0) {
          // The first chunk says which kind of WebP this is, and each kind
          // begins in a way of its own: a lossy frame with its start code, a
          // lossless one with its signature byte, an extended file with a
          // ten-byte header that other chunks follow.
          if (name === "VP8 ") {
            if (size < 10 || data + 6 > n || b.readUIntBE(data + 3, 3) !== 0x9d012a) return false;
          } else if (name === "VP8L") {
            if (size < 5 || data + 1 > n || b[data] !== 0x2f) return false;
          } else if (name === "VP8X") {
            if (size !== 10) return false;
            extended = true;
          } else {
            return false;
          }
        }
        at = data + size + (size & 1);
        chunks += 1;
      }
      // The chunks fill what RIFF announced (a last pad byte may be missing).
      return chunks > (extended ? 1 : 0) && at >= end - 1 && at <= end + 1;
    }
    default:
      return false;
  }
}

function toFilePath(ref: string): string {
  if (/^file:\/\//i.test(ref)) {
    try {
      return fileURLToPath(ref);
    } catch {
      throw new KunavoInputError(`Not a valid file URL: ${ref}`);
    }
  }
  if (ref === "~") return homedir();
  if (ref.startsWith("~/")) return path.join(homedir(), ref.slice(2));
  return path.resolve(ref);
}

/**
 * An image reference as the API takes it: an http(s) URL or a data: URI is
 * returned as written, a local path is read and returned as a data: URI.
 */
export async function resolveImageInput(
  ref: string,
  opts: { allowLocalFiles: boolean }
): Promise<string> {
  const value = ref.trim();
  if (!value) throw new KunavoInputError("An image reference is empty.");
  if (/^https?:\/\//i.test(value)) return value;
  if (/^data:/i.test(value)) return value;

  if (!opts.allowLocalFiles) {
    throw new KunavoInputError(
      "This server does not run on your machine, so it cannot read a local file. Pass the image as an https:// URL."
    );
  }

  const file = toFilePath(value);
  // One answer for a file that is something else and for an image that is
  // damaged or cut short: neither is uploaded, and nothing is said of it.
  const notAnImage = new KunavoInputError(
    `${file} is not a PNG, JPEG, WebP or GIF image that reads whole, and only those are read from disk.`
  );

  let handle;
  try {
    // Without blocking: opening a named pipe for reading otherwise waits for
    // a writer that may never come, and the tool call with it.
    handle = await open(file, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch {
    // Missing, a folder that cannot be opened, or no permission: all one
    // answer, so that the tool is no way of finding out which.
    throw new KunavoInputError(
      `No image that can be read at ${file}. Pass an https:// URL or the path of a PNG, JPEG, WebP or GIF file.`
    );
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new KunavoInputError(`${file} is not a file.`);

    // The first bytes decide before anything else is read or said: a file
    // that is not an image is refused without its size.
    const head = Buffer.alloc(12);
    const { bytesRead } = await handle.read(head, 0, 12, 0);
    const type = sniffImageType(head.subarray(0, bytesRead));
    if (!type) throw notAnImage;

    if (info.size > MAX_IMAGE_BYTES) {
      throw new KunavoInputError(
        `${file} is ${(info.size / 1024 / 1024).toFixed(1)} MB; the limit for a source image is 25 MB.`
      );
    }
    const bytes = await handle.readFile();
    if (bytes.length > MAX_IMAGE_BYTES || !hasImageStructure(bytes, type)) throw notAnImage;
    return `data:${type};base64,${bytes.toString("base64")}`;
  } finally {
    await handle.close();
  }
}
