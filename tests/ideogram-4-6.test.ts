/**
 * Integration + registry tests for Ideogram 4.6 on Fal.ai.
 *
 * Run via: node scripts/run-ideogram-4-6-test.mjs
 *
 * Request-shape checks use a throwaway key (the provider answers 401 before
 * generating, so nothing is billed). Live generations use keys from .env.local
 * (authorized per CLAUDE.md). Set TEST_OUTPUT_DIR to keep the generated images.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import {
  PROVIDERS,
  getModelSupportedImageSizes,
  getProvidersForModelName,
  modelSupportsImageToImage,
} from "../src/providers/index";
import { generateWithFal } from "../src/providers/fal";
import type {
  AspectRatio,
  GenerationRequest,
  GenerationResult,
  ImageSize,
} from "../src/types";

let pass = 0;
let fail = 0;
const failures: string[] = [];

function check(name: string, cond: boolean, detail = "") {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    fail++;
    failures.push(name + (detail ? ` -- ${detail}` : ""));
    console.log(`  ✗ ${name}${detail ? ` -- ${detail}` : ""}`);
  }
}

const FAL_ID = "ideogram/v4.6";
const NAME = "Ideogram 4.6";
const FAL_BASE = "https://fal.run";

const RATIOS: Exclude<AspectRatio, "auto">[] = [
  "1:1",
  "16:9",
  "9:16",
  "4:3",
  "3:4",
  "3:2",
  "2:3",
  "5:4",
  "4:5",
  "21:9",
];

// 1x1 red PNG (valid base64 payload for shape-only reference-image requests)
const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

// 256x256 RGB PNG: red square centered on white. Big enough for a real edit.
function makeReferencePng(): string {
  const size = 256;
  const raw = Buffer.alloc(size * (1 + size * 3));
  for (let y = 0; y < size; y++) {
    const row = y * (1 + size * 3);
    raw[row] = 0; // filter: none
    for (let x = 0; x < size; x++) {
      const inSquare = x >= 64 && x < 192 && y >= 64 && y < 192;
      const px = row + 1 + x * 3;
      raw[px] = 255;
      raw[px + 1] = inSquare ? 0 : 255;
      raw[px + 2] = inSquare ? 0 : 255;
    }
  }
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const typed = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(typed));
    return Buffer.concat([len, typed, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type: RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]).toString("base64");
}

function isPng(data: Uint8Array): boolean {
  return (
    data.length > 8 &&
    data[0] === 0x89 &&
    data[1] === 0x50 &&
    data[2] === 0x4e &&
    data[3] === 0x47
  );
}
function isJpeg(data: Uint8Array): boolean {
  return data.length > 3 && data[0] === 0xff && data[1] === 0xd8;
}

// Pixel dimensions from a PNG IHDR or a JPEG SOFn marker
function imageDimensions(
  data: Uint8Array,
): { width: number; height: number } | null {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  if (isPng(data)) {
    return { width: view.getUint32(16), height: view.getUint32(20) };
  }
  if (isJpeg(data)) {
    let i = 2;
    while (i + 9 < data.length) {
      if (data[i] !== 0xff) return null;
      const marker = data[i + 1];
      const len = view.getUint16(i + 2);
      const isSof =
        marker >= 0xc0 &&
        marker <= 0xcf &&
        marker !== 0xc4 &&
        marker !== 0xc8 &&
        marker !== 0xcc;
      if (isSof) {
        return { height: view.getUint16(i + 5), width: view.getUint16(i + 7) };
      }
      i += 2 + len;
    }
  }
  return null;
}

// ---- Capturing fetch wrapper: records outgoing requests, delegates to real fetch ----
interface Captured {
  url: string;
  method: string;
  body: any;
}
const realFetch = globalThis.fetch.bind(globalThis);
let captured: Captured[] = [];
function installCapture() {
  captured = [];
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = typeof input === "string" ? input : input.url;
    const method = init?.method || "GET";
    let body: any = init?.body;
    if (typeof body === "string") {
      try {
        body = JSON.parse(body);
      } catch {
        /* leave as-is */
      }
    }
    captured.push({ url, method, body });
    return realFetch(input, init);
  }) as typeof fetch;
}
function restoreFetch() {
  globalThis.fetch = realFetch;
}

type Generator = (request: GenerationRequest) => Promise<GenerationResult>;

// Runs one generation with request capture; returns the outgoing request too.
async function run(
  generator: Generator,
  request: GenerationRequest,
): Promise<{ req: Captured | undefined; res: GenerationResult }> {
  installCapture();
  const res = await generator(request);
  const req = captured.find((c) => c.method === "POST");
  restoreFetch();
  return { req, res };
}

function falShape(
  aspectRatio: AspectRatio,
  imageSize: ImageSize,
  inputImages?: string[],
): GenerationRequest {
  return {
    prompt: "shape check",
    providerId: "fal",
    modelId: FAL_ID,
    apiKey: "invalid-key-shape-check",
    aspectRatio,
    imageSize,
    inputImages,
  };
}

function checkLiveImage(
  label: string,
  res: GenerationResult,
  expected?: { width: number; height: number },
) {
  check(`${label} generation succeeded`, res.success === true, res.error);
  if (!res.success || !res.imageData) return;
  const dims = imageDimensions(res.imageData);
  check(
    `${label} returned a real image (${res.imageData.length} bytes, mime=${res.mimeType}, ${dims ? `${dims.width}x${dims.height}` : "?"})`,
    (isPng(res.imageData) || isJpeg(res.imageData)) &&
      res.imageData.length > 10000,
  );
  if (expected) {
    check(
      `${label} delivered ${expected.width}x${expected.height}`,
      dims?.width === expected.width && dims?.height === expected.height,
      dims ? `${dims.width}x${dims.height}` : "unreadable dimensions",
    );
  }
  const outDir = process.env.TEST_OUTPUT_DIR;
  if (outDir) {
    mkdirSync(outDir, { recursive: true });
    const ext = isPng(res.imageData) ? "png" : "jpg";
    const file = label.replace(/[^a-z0-9.-]+/gi, "_") + "." + ext;
    writeFileSync(join(outDir, file), res.imageData);
  }
}

async function main() {
  const FAL_KEY = process.env.FAL_API_KEY || "";
  const REFERENCE_PNG = makeReferencePng();
  const EDIT_PROMPT =
    "Turn the red square into a blue circle. Keep the white background.";
  const T2I_PROMPT =
    'a minimalist poster on a white background with the words "VM STUDIO" in bold black letters';

  console.log("\n=== 1. Registry / config assertions (no network) ===");
  {
    const model = PROVIDERS.fal.models.find((m) => m.id === FAL_ID);
    check(`Fal registry has ${NAME}`, model?.name === NAME, model?.name);
    check(
      "Ideogram 4 and 4.5 are still registered",
      ["ideogram/v4", "ideogram/v4.5"].every((id) => PROVIDERS.fal.models.some((m) => m.id === id)),
    );
    check(`modelSupportsImageToImage('${FAL_ID}') === true`, modelSupportsImageToImage(FAL_ID) === true);
    check(
      `'${FAL_ID}' offers 1K/2K/4K`,
      JSON.stringify(getModelSupportedImageSizes(FAL_ID)) === JSON.stringify(["1K", "2K", "4K"]),
    );
    const providers = getProvidersForModelName(NAME).map((p) => p.providerId).join(",");
    check(`'${NAME}' offered by [fal]`, providers === "fal", providers);
  }

  console.log("\n=== 2. Request shapes (throwaway key) ===");
  {
    const t2i = await run(generateWithFal, falShape("16:9", "2K"));
    check(`t2i posts to /${FAL_ID}`, t2i.req?.url === `${FAL_BASE}/${FAL_ID}`, t2i.req?.url);
    check(
      "t2i body: quality=high, num_images=1, sync_mode, no output_format",
      t2i.req?.body?.quality === "high" &&
        t2i.req?.body?.num_images === 1 &&
        t2i.req?.body?.sync_mode === true &&
        !("output_format" in t2i.req.body),
      JSON.stringify(t2i.req?.body),
    );
    check("t2i omits image_url", t2i.req?.body && !("image_url" in t2i.req.body));

    const auto = await run(generateWithFal, falShape("auto", "1K"));
    check("t2i 'auto' lets the model pick the size", auto.req?.body?.image_size === "auto", JSON.stringify(auto.req?.body?.image_size));

    // Every ratio/tier combination must meet the 4.6 size rules on both endpoints
    const expectedLongEdge: Record<string, number> = { "1K": 1024, "2K": 2048, "4K": 4096 };
    for (const ratio of RATIOS) {
      for (const tier of ["1K", "2K", "4K"] as ImageSize[]) {
        for (const inputImages of [undefined, [TINY_PNG_B64]]) {
          const { req } = await run(generateWithFal, falShape(ratio, tier, inputImages));
          const { width, height } = req?.body?.image_size ?? {};
          const [rw, rh] = ratio.split(":").map(Number);
          const label = `${inputImages ? "edit" : "t2i"} ${ratio} ${tier} -> ${width}x${height}`;
          check(
            `${label} meets the size rules`,
            width % 32 === 0 &&
              height % 32 === 0 &&
              Math.min(width, height) >= 256 &&
              Math.max(width, height) === expectedLongEdge[tier] &&
              Math.abs(width / height - rw / rh) / (rw / rh) < 0.05,
          );
        }
      }
    }

    const edit = await run(generateWithFal, falShape("auto", "1K", [TINY_PNG_B64]));
    check(`i2i posts to /${FAL_ID}/edit`, edit.req?.url === `${FAL_BASE}/${FAL_ID}/edit`, edit.req?.url);
    check("i2i sends image_url as a data URI", edit.req?.body?.image_url?.startsWith("data:image/png;base64,"));
    check("i2i 'auto' keeps the source framing", edit.req?.body?.image_size === "auto");
    check("i2i omits image_urls", edit.req?.body && !("image_urls" in edit.req.body));
    check("single input omits reference_image_urls", edit.req?.body && !("reference_image_urls" in edit.req.body));

    const refs = await run(generateWithFal, falShape("1:1", "1K", Array(5).fill(TINY_PNG_B64)));
    check(
      "5 inputs: first is image_url, other 4 are reference_image_urls",
      !!refs.req?.body?.image_url && refs.req?.body?.reference_image_urls?.length === 4,
    );

    const tooMany = await run(generateWithFal, falShape("1:1", "1K", Array(6).fill(TINY_PNG_B64)));
    check(
      "6 inputs are rejected before any request, naming 4.6",
      !tooMany.req && tooMany.res.success === false && !!tooMany.res.error?.includes("Ideogram 4.6"),
      tooMany.res.error,
    );

    // Ideogram 4.5 keeps its fixed size list
    const v45 = await run(generateWithFal, { ...falShape("21:9", "1K"), modelId: "ideogram/v4.5" });
    check(
      "Ideogram 4.5 21:9 1K still maps to 3072x1280",
      v45.req?.body?.image_size?.width === 3072 && v45.req?.body?.image_size?.height === 1280,
      JSON.stringify(v45.req?.body?.image_size),
    );
    const v45Auto = await run(generateWithFal, { ...falShape("auto", "1K"), modelId: "ideogram/v4.5" });
    check(
      "Ideogram 4.5 t2i 'auto' still falls back to 1024x1024",
      v45Auto.req?.body?.image_size?.width === 1024,
      JSON.stringify(v45Auto.req?.body?.image_size),
    );
    const v45TooMany = await run(generateWithFal, { ...falShape("1:1", "1K", Array(6).fill(TINY_PNG_B64)), modelId: "ideogram/v4.5" });
    check("Ideogram 4.5 error still names 4.5", !!v45TooMany.res.error?.includes("Ideogram 4.5"), v45TooMany.res.error);
  }

  console.log("\n=== 3. Fal live generation ===");
  if (!FAL_KEY) {
    console.log("  ! FAL_API_KEY missing - skipping Fal live tests");
  } else {
    const live = (
      aspectRatio: AspectRatio,
      imageSize: ImageSize,
      prompt: string,
      inputImages?: string[],
    ) =>
      generateWithFal({
        prompt,
        providerId: "fal",
        modelId: FAL_ID,
        apiKey: FAL_KEY,
        aspectRatio,
        imageSize,
        inputImages,
      });

    const results = await Promise.all([
      live("16:9", "2K", T2I_PROMPT),
      live("21:9", "1K", T2I_PROMPT),
      live("1:1", "4K", T2I_PROMPT),
      live("16:9", "1K", EDIT_PROMPT, [REFERENCE_PNG]),
      live("auto", "1K", EDIT_PROMPT, [REFERENCE_PNG, REFERENCE_PNG]),
    ]);
    checkLiveImage("Fal t2i 2K 16:9", results[0], { width: 2048, height: 1152 });
    checkLiveImage("Fal t2i 1K 21:9", results[1], { width: 1024, height: 448 });
    checkLiveImage("Fal t2i 4K 1:1", results[2], { width: 4096, height: 4096 });
    checkLiveImage("Fal i2i 1K 16:9", results[3], { width: 1024, height: 576 });
    checkLiveImage("Fal i2i auto with reference", results[4]);
  }

  console.log(`\n=== RESULT: ${pass} passed, ${fail} failed ===`);
  if (fail > 0) {
    console.log("\nFailures:");
    for (const f of failures) console.log("  - " + f);
    process.exit(1);
  }
}

main().catch((e) => {
  console.error("FATAL:", e);
  process.exit(1);
});
