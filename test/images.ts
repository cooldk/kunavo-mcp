/**
 * The smallest files that are built the way each image format is built: what
 * the server's check of a local image looks for. Not pictures anyone could
 * look at.
 */

const u32be = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
};
const u32le = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
};
const segment = (marker: number, data: Buffer) => {
  const length = Buffer.alloc(2);
  length.writeUInt16BE(data.length + 2);
  return Buffer.concat([Buffer.from([0xff, marker]), length, data]);
};

/** Signature, an IHDR chunk, an IEND chunk. */
export const PNG = Buffer.concat([
  Buffer.from("89504e470d0a1a0a", "hex"),
  u32be(13),
  Buffer.from("IHDR"),
  Buffer.from("00000001000000010802000000", "hex"),
  Buffer.from("907753de", "hex"),
  u32be(0),
  Buffer.from("IEND"),
  Buffer.from("ae426082", "hex"),
]);

/** Start marker, an APP0, a quantisation table, a frame header, a scan, the end marker. */
export const JPEG = Buffer.concat([
  Buffer.from([0xff, 0xd8]),
  segment(0xe0, Buffer.concat([Buffer.from("JFIF\0"), Buffer.from("0101000001000100 00".replace(/ /g, ""), "hex")])),
  segment(0xdb, Buffer.alloc(65, 1)),
  segment(0xc0, Buffer.from("080001000101011100", "hex")),
  segment(0xda, Buffer.from("0101003f00", "hex")),
  Buffer.from([0x00, 0xff, 0xd9]),
]);

/**
 * Signature, a screen descriptor with a two-colour table, one image of a
 * single pixel (descriptor, code size, one data sub-block, its end), the
 * trailer.
 */
export const GIF = Buffer.concat([
  Buffer.from("GIF89a"),
  Buffer.from("01000100800000", "hex"),
  Buffer.from("000000ffffff", "hex"),
  Buffer.from("2c00000000010001000002024401003b", "hex"),
]);

/** RIFF with its length, WEBP, one VP8 chunk: a frame tag, the start code, a size of 1x1. */
export const WEBP = (() => {
  const chunk = Buffer.concat([Buffer.from("VP8 "), u32le(10), Buffer.from("0000009d012a01000100", "hex")]);
  const body = Buffer.concat([Buffer.from("WEBP"), chunk]);
  return Buffer.concat([Buffer.from("RIFF"), u32le(body.length), body]);
})();
