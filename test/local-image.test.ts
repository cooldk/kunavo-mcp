import { execFileSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  ftruncateSync,
  mkdtempSync,
  openSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { KunavoInputError } from "../src/errors.js";
import { hasImageStructure, MAX_IMAGE_BYTES, resolveImageInput, sniffImageType } from "../src/local-image.js";
import { GIF, JPEG, PNG, WEBP } from "./images.js";

let dir: string;
const here = { allowLocalFiles: true };

const SAMPLES = { "a.png": PNG, "b.jpg": JPEG, "c.gif": GIF, "d.webp": WEBP };
const TYPES: Record<string, string> = { png: "image/png", jpg: "image/jpeg", gif: "image/gif", webp: "image/webp" };

/**
 * Files that begin the way an image begins and go on as something else: what
 * a signature check alone would upload. The secret in each is what must never
 * leave the machine.
 */
const SECRET = "AWS_SECRET_ACCESS_KEY=do-not-upload-this-0000000000000000";
const DRESSED = {
  "notes.gif": Buffer.from(`GIF89a is how this note begins\n${SECRET}\n`),
  // The fourteenth byte a ";", which is how a GIF ends.
  "semi.gif": Buffer.from(`GIF89a format; and then the note\n${SECRET}\n`),
  "dump.png": Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.from(`\n${SECRET}\n`.repeat(3))]),
  // A real header chunk, checksum and all, and then something else.
  "headed.png": Buffer.concat([PNG.subarray(0, 33), Buffer.from(`\n${SECRET}\n`.repeat(3))]),
  "blob.jpg": Buffer.concat([Buffer.from("ffd8ff", "hex"), Buffer.from(`\n${SECRET}\n`.repeat(3))]),
  // Real segments, and no picture after them.
  "headed.jpg": Buffer.concat([JPEG.subarray(0, 24), Buffer.from(`\n${SECRET}\n`.repeat(3))]),
  "fake.webp": Buffer.concat([Buffer.from("RIFF"), Buffer.from("zzzz"), Buffer.from("WEBP"), Buffer.from(`\n${SECRET}\n`)]),
  "headed.webp": Buffer.concat([WEBP.subarray(0, 20), Buffer.from(`\n${SECRET}\n`.repeat(3))]),
};

/** Images that are damaged or cut short: real ones, and not read whole. */
const BROKEN = {
  "cut.png": PNG.subarray(0, PNG.length - 6),
  "flipped.png": (() => {
    const copy = Buffer.from(PNG);
    copy[20] = copy[20]! ^ 0xff;
    return copy;
  })(),
  "cut.jpg": JPEG.subarray(0, JPEG.length - 2),
  "cut.gif": GIF.subarray(0, GIF.length - 3),
  "cut.webp": WEBP.subarray(0, WEBP.length - 5),
};

const refusal = async (ref: string): Promise<Error> => {
  const err = await resolveImageInput(ref, here).then(
    () => null,
    (e: unknown) => e
  );
  expect(err, ref).toBeInstanceOf(KunavoInputError);
  return err as Error;
};

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), "kunavo-img-"));
  for (const [name, data] of Object.entries({ ...SAMPLES, ...DRESSED, ...BROKEN })) writeFileSync(path.join(dir, name), data);
  // A named pipe nobody writes to: opening it must not wait for someone to.
  execFileSync("mkfifo", [path.join(dir, "pipe.png")]);
  writeFileSync(path.join(dir, "secret.env"), `${SECRET}\n`.repeat(4));
  writeFileSync(path.join(dir, "sound.wav"), Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(4, 1), Buffer.from("WAVE"), Buffer.alloc(16)]));
  writeFileSync(path.join(dir, "clip.mp4"), Buffer.concat([Buffer.alloc(4), Buffer.from("ftypisom"), Buffer.alloc(16)]));
  writeFileSync(path.join(dir, "page.svg"), "<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>");
  writeFileSync(path.join(dir, "tiny.png"), Buffer.from("89504e47", "hex"));
  writeFileSync(path.join(dir, "empty.png"), "");
  symlinkSync(path.join(dir, "secret.env"), path.join(dir, "looks-like.png"));
  symlinkSync(path.join(dir, "a.png"), path.join(dir, "link-to-a.png"));

  // Past the limit and taking no disk. One begins as a PNG does, so its size
  // is what refuses it; the other is nothing but zeros.
  const big = openSync(path.join(dir, "huge.png"), "w");
  writeSync(big, PNG);
  ftruncateSync(big, MAX_IMAGE_BYTES + 1);
  closeSync(big);
  const blank = openSync(path.join(dir, "huge.bin"), "w");
  ftruncateSync(blank, MAX_IMAGE_BYTES + 1);
  closeSync(blank);

  writeFileSync(path.join(dir, "locked.png"), PNG);
  chmodSync(path.join(dir, "locked.png"), 0o000);
});
afterAll(() => {
  chmodSync(path.join(dir, "locked.png"), 0o600);
  rmSync(dir, { recursive: true, force: true });
});

describe("sniffImageType", () => {
  it("knows the four image formats by their first bytes", () => {
    for (const [name, data] of Object.entries(SAMPLES)) {
      expect(sniffImageType(data), name).toBe(TYPES[name.split(".")[1]!]);
    }
  });

  it("knows nothing else, short files included", () => {
    expect(sniffImageType(Buffer.from("hello, this is text"))).toBeNull();
    expect(sniffImageType(Buffer.from("89504e47", "hex"))).toBeNull();
    expect(sniffImageType(new Uint8Array(0))).toBeNull();
  });
});

describe("hasImageStructure", () => {
  it("holds for the smallest file of each format", () => {
    for (const [name, data] of Object.entries(SAMPLES)) {
      expect(hasImageStructure(data, TYPES[name.split(".")[1]!]!), name).toBe(true);
    }
  });

  it("does not hold for a file that only begins like one", () => {
    for (const [name, data] of Object.entries(DRESSED)) {
      const type = sniffImageType(data);
      expect(type, name).not.toBeNull();
      expect(hasImageStructure(data, type!), name).toBe(false);
    }
  });

  it("nor for an image that is cut short or has a byte changed", () => {
    for (const [name, data] of Object.entries(BROKEN)) {
      const type = sniffImageType(data);
      expect(type, name).not.toBeNull();
      expect(hasImageStructure(data, type!), name).toBe(false);
    }
  });

  it("does not mind what follows the end of the picture", () => {
    const after = Buffer.from("thumbnail, depth map, whatever a camera adds");
    for (const [name, data] of Object.entries({ "a.png": PNG, "b.jpg": JPEG, "c.gif": GIF })) {
      expect(hasImageStructure(Buffer.concat([data, after]), TYPES[name.split(".")[1]!]!), name).toBe(true);
    }
  });

  it("reads a view into a larger buffer at its own offset", () => {
    const padded = Buffer.concat([Buffer.alloc(7, 0xaa), PNG, Buffer.alloc(5, 0xbb)]);
    const view = new Uint8Array(padded.buffer, padded.byteOffset + 7, PNG.length);
    expect(hasImageStructure(view, "image/png")).toBe(true);
  });

  it("takes a JPEG whose scan follows a single table, and one with comments and EXIF first", () => {
    const seg = (marker: number, data: Buffer) => {
      const len = Buffer.alloc(2);
      len.writeUInt16BE(data.length + 2);
      return Buffer.concat([Buffer.from([0xff, marker]), len, data]);
    };
    const scan = Buffer.concat([seg(0xda, Buffer.alloc(8)), Buffer.alloc(8), Buffer.from([0xff, 0xd9])]);
    const short = Buffer.concat([Buffer.from([0xff, 0xd8]), seg(0xdb, Buffer.alloc(65, 1)), scan]);
    expect(hasImageStructure(short, "image/jpeg")).toBe(true);
    const exif = Buffer.concat([
      Buffer.from([0xff, 0xd8]),
      seg(0xe1, Buffer.from("Exif\0\0MM\0*")),
      seg(0xfe, Buffer.from("made by a camera")),
      seg(0xe2, Buffer.alloc(40, 3)),
      // Fill bytes before a marker are allowed.
      Buffer.from([0xff, 0xff]),
      seg(0xdb, Buffer.alloc(65, 1)).subarray(1),
      scan,
    ]);
    expect(hasImageStructure(exif, "image/jpeg")).toBe(true);
    // Segments and no scan; a scan with nothing before it; a scan that never
    // ends; a segment whose length is impossible.
    expect(hasImageStructure(exif.subarray(0, exif.length - scan.length), "image/jpeg")).toBe(false);
    expect(hasImageStructure(Buffer.concat([Buffer.from([0xff, 0xd8]), scan]), "image/jpeg")).toBe(false);
    expect(hasImageStructure(short.subarray(0, short.length - 2), "image/jpeg")).toBe(false);
    expect(hasImageStructure(Buffer.from("ffd8ffe00001ffffffffffffffff", "hex"), "image/jpeg")).toBe(false);
  });

  it("takes a GIF with a colour table and an animated WebP", () => {
    // An extension block before the image, a local colour table on it, and
    // no trailer after it: written short, and read by everything.
    const gif = Buffer.concat([
      Buffer.from("GIF87a"),
      Buffer.from("01000100800000", "hex"),
      Buffer.alloc(6, 9),
      Buffer.from("21f9040000000000", "hex"),
      Buffer.from("2c000000000100010080", "hex"),
      Buffer.alloc(6, 9),
      Buffer.from("0202440100", "hex"),
    ]);
    expect(hasImageStructure(gif, "image/gif")).toBe(true);
    expect(hasImageStructure(Buffer.concat([gif, Buffer.from([0x3b])]), "image/gif")).toBe(true);
    // A screen and no image; a block that is none.
    expect(hasImageStructure(Buffer.concat([gif.subarray(0, 19), Buffer.from([0x3b])]), "image/gif")).toBe(false);
    expect(hasImageStructure(Buffer.concat([gif.subarray(0, 19), Buffer.from([0x99, 0x00])]), "image/gif")).toBe(false);
    const riff = (...chunks: Buffer[]) => {
      const body = Buffer.concat([Buffer.from("WEBP"), ...chunks]);
      const len = Buffer.alloc(4);
      len.writeUInt32LE(body.length);
      return Buffer.concat([Buffer.from("RIFF"), len, body]);
    };
    const chunk = (name: string, data: Buffer) => {
      const size = Buffer.alloc(4);
      size.writeUInt32LE(data.length);
      return Buffer.concat([Buffer.from(name), size, data, Buffer.alloc(data.length & 1)]);
    };
    const header = chunk("VP8X", Buffer.alloc(10, 2));
    const animated = riff(header, chunk("ANIM", Buffer.alloc(6)), chunk("ANMF", Buffer.alloc(31, 5)));
    expect(hasImageStructure(animated, "image/webp")).toBe(true);
    expect(hasImageStructure(riff(chunk("VP8L", Buffer.from("2f00000000", "hex"))), "image/webp")).toBe(true);
    // An extended header with nothing after it; a lossless chunk that does
    // not begin as one; a first chunk of another kind.
    expect(hasImageStructure(riff(header), "image/webp")).toBe(false);
    expect(hasImageStructure(riff(chunk("VP8L", Buffer.from("0000000000", "hex"))), "image/webp")).toBe(false);
    expect(hasImageStructure(riff(chunk("EXIF", Buffer.alloc(12))), "image/webp")).toBe(false);
    // A length that says the file is longer than it is.
    const long = Buffer.from(animated);
    long.writeUInt32LE(animated.length + 4096, 4);
    expect(hasImageStructure(long, "image/webp")).toBe(false);
  });

  it("knows no other type", () => {
    expect(hasImageStructure(PNG, "image/svg+xml")).toBe(false);
  });
});

describe("resolveImageInput", () => {
  it("returns a URL and a data: URI as written", async () => {
    expect(await resolveImageInput(" https://example.com/a.png ", here)).toBe("https://example.com/a.png");
    expect(await resolveImageInput("http://example.com/a.png", { allowLocalFiles: false })).toBe(
      "http://example.com/a.png"
    );
    const data = "data:image/png;base64,iVBORw0KGgo=";
    expect(await resolveImageInput(data, { allowLocalFiles: false })).toBe(data);
  });

  it("reads each image format from disk as a data: URI of the type its bytes say", async () => {
    for (const [name, data] of Object.entries(SAMPLES)) {
      const uri = await resolveImageInput(path.join(dir, name), here);
      expect(uri, name).toBe(`data:${TYPES[name.split(".")[1]!]};base64,${data.toString("base64")}`);
    }
  });

  it("goes by the bytes, not by the name", async () => {
    writeFileSync(path.join(dir, "photo.txt"), JPEG);
    expect(await resolveImageInput(path.join(dir, "photo.txt"), here)).toMatch(/^data:image\/jpeg;base64,/);
  });

  it("takes a file: URL, a link to an image and a path under the home directory", async () => {
    const viaUrl = await resolveImageInput(pathToFileURL(path.join(dir, "a.png")).href, here);
    expect(viaUrl).toMatch(/^data:image\/png;base64,/);
    expect(await resolveImageInput(path.join(dir, "link-to-a.png"), here)).toBe(viaUrl);
    // ~ is the home directory, where this file is not.
    const err = await refusal("~/no-such-kunavo-test-image.png");
    expect(err.message).toMatch(/^No image that can be read at \/.+no-such-kunavo-test-image\.png/);
    await expect(resolveImageInput("file://%zz", here)).rejects.toThrow(/Not a valid file URL/);
  });

  it("reads nothing that is not an image, whatever its name or type", async () => {
    for (const name of ["secret.env", "sound.wav", "clip.mp4", "page.svg", "tiny.png", "empty.png", "looks-like.png"]) {
      const err = await refusal(path.join(dir, name));
      expect(err.message, name).toContain("is not a PNG, JPEG, WebP or GIF image");
      expect(err.message, name).not.toContain("do-not-upload");
    }
  });

  it("nor a file that begins with an image's signature and is something else", async () => {
    for (const name of Object.keys(DRESSED)) {
      const err = await refusal(path.join(dir, name));
      expect(err.message, name).toContain("is not a PNG, JPEG, WebP or GIF image");
      expect(err.message, name).not.toContain("do-not-upload");
    }
  });

  it("nor an image that is damaged or cut short, with the same words", async () => {
    const other = await refusal(path.join(dir, "secret.env"));
    for (const name of Object.keys(BROKEN)) {
      const err = await refusal(path.join(dir, name));
      expect(err.message.replace(name, "secret.env"), name).toBe(other.message);
    }
  });

  it("does not wait at a named pipe", async () => {
    const started = Date.now();
    const err = await refusal(path.join(dir, "pipe.png"));
    expect(err.message).toMatch(/is not a file/);
    expect(Date.now() - started).toBeLessThan(2_000);
  }, 5_000);

  it("refuses an image over the API's limit by its size, and says nothing of the size of anything else", async () => {
    const err = await refusal(path.join(dir, "huge.png"));
    expect(err.message).toMatch(/is 25\.0 MB; the limit for a source image is 25 MB/);
    // Not an image: the same answer as for any other file, with no size in it.
    const other = await refusal(path.join(dir, "huge.bin"));
    expect(other.message).toContain("is not a PNG, JPEG, WebP or GIF image");
    expect(other.message).not.toMatch(/\d MB/);
  });

  it("gives one answer for a file that is missing and one it may not open", async () => {
    const missing = await refusal(path.join(dir, "missing.png"));
    expect(missing.message).toMatch(/^No image that can be read at /);
    // Skipped where the user can read everything (root in a container).
    if (process.getuid?.() !== 0) {
      const locked = await refusal(path.join(dir, "locked.png"));
      expect(locked.message.replace("locked.png", "missing.png")).toBe(missing.message);
    }
  });

  it("refuses a folder and an empty reference", async () => {
    const folder = await refusal(dir);
    expect(folder.message).toMatch(/is not a file|No image that can be read at/);
    await expect(resolveImageInput("   ", here)).rejects.toThrow(/empty/);
  });

  it("refuses every path when it is not on the user's machine", async () => {
    for (const ref of [path.join(dir, "a.png"), "./a.png", "~/a.png", pathToFileURL(path.join(dir, "a.png")).href]) {
      await expect(resolveImageInput(ref, { allowLocalFiles: false }), ref).rejects.toThrow(
        /cannot read a local file/
      );
    }
  });
});
