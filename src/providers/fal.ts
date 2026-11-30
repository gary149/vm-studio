import type {
  GenerationRequest,
  GenerationResult,
  AspectRatio,
  ImageSize,
} from "../types";
import { extractImageFromDataUrl, fetchImageFromUrl } from "./utils";
import { getApiModelId } from "./index";

const FAL_BASE_URL = "https://fal.run";

// Calculate Z-Image dimensions based on aspect ratio and image size
function getZImageDimensions(
  aspectRatio: AspectRatio,
  imageSize: ImageSize,
): { width: number; height: number } {
  // Base sizes for each resolution tier (long edge)
  const baseSizes: Record<ImageSize, number> = {
    "1K": 1024,
    "2K": 2048,
    "4K": 4096,
  };

  const baseSize = baseSizes[imageSize] || 1024;

  // Aspect ratio multipliers [width, height]
  const ratios: Record<AspectRatio, [number, number]> = {
    auto: [4, 3],
    "1:1": [1, 1],
    "16:9": [16, 9],
    "9:16": [9, 16],
    "4:3": [4, 3],
    "3:4": [3, 4],
    "3:2": [3, 2],
    "2:3": [2, 3],
    "5:4": [5, 4],
    "4:5": [4, 5],
    "21:9": [21, 9],
  };

  const [wRatio, hRatio] = ratios[aspectRatio] || [4, 3];

  // Calculate dimensions where the longer edge equals baseSize
  if (wRatio >= hRatio) {
    const width = baseSize;
    const height = Math.round((baseSize * hRatio) / wRatio);
    return { width, height };
  } else {
    const height = baseSize;
    const width = Math.round((baseSize * wRatio) / hRatio);
    return { width, height };
  }
}

// Map aspect ratio to GPT-Image size enum
// t2i: "1024x1024", "1536x1024", "1024x1536" (no "auto")
// edit: adds "auto" option
function getGptImageSize(aspectRatio: AspectRatio, allowAuto: boolean): string {
  const mapping: Partial<Record<AspectRatio, string>> = {
    "1:1": "1024x1024",
    "3:2": "1536x1024",
    "16:9": "1536x1024",
    "4:3": "1536x1024",
    "21:9": "1536x1024",
    "5:4": "1024x1024",
    "2:3": "1024x1536",
    "9:16": "1024x1536",
    "3:4": "1024x1536",
    "4:5": "1024x1536",
  };
  if (aspectRatio === "auto") {
    return allowAuto ? "auto" : "1024x1024";
  }
  return mapping[aspectRatio] || "1024x1024";
}

// Snap a width/height pair to the GPT-Image 2 / 2.5 / 2.6 custom-size constraints
// (identical on Fal and the OpenAI API): both dimensions multiples of 16,
// long edge <= 3840, total pixels between 655,360 and 8,294,400 (3840x2160).
// The API silently rescales out-of-range requests (3840x3840 comes back as
// 2880x2880), so snapping client-side keeps the requested and delivered
// sizes identical. The aspect ratio is preserved; the image is scaled down
// when it exceeds the edge or pixel ceiling (e.g. 4K 1:1 -> 2880x2880) and
// scaled up when it falls under the pixel floor (e.g. 1K 21:9 -> 1248x544).
const GPT_IMAGE_MAX_EDGE = 3840;
const GPT_IMAGE_MIN_PIXELS = 655_360;
const GPT_IMAGE_MAX_PIXELS = 8_294_400;

function snapGptImage2Dimensions(dims: {
  width: number;
  height: number;
}): { width: number; height: number } {
  const longEdge = Math.max(dims.width, dims.height);
  let scale = longEdge > GPT_IMAGE_MAX_EDGE ? GPT_IMAGE_MAX_EDGE / longEdge : 1;
  const pixels = dims.width * dims.height * scale * scale;
  if (pixels > GPT_IMAGE_MAX_PIXELS) {
    scale *= Math.sqrt(GPT_IMAGE_MAX_PIXELS / pixels);
  }
  const scaledUp = pixels < GPT_IMAGE_MIN_PIXELS;
  if (scaledUp) {
    scale *= Math.sqrt(GPT_IMAGE_MIN_PIXELS / pixels);
  }
  // Round toward the bound we just enforced so the snapped result stays inside it
  const snap = (n: number) => {
    const scaled = n * scale;
    const units = scaledUp ? Math.ceil(scaled / 16) : Math.floor(scaled / 16);
    return Math.max(16, units * 16);
  };
  return { width: snap(dims.width), height: snap(dims.height) };
}

// Map aspect ratio to GPT-Image 2 / 2.5 / 2.6 size (preset enum or custom
// dimensions). "auto" is only valid on the /edit endpoint; on t2i it returns
// 422. Preset enums are all 1K-tier, so 2K/4K always uses custom dimensions.
function getGptImage2Size(
  aspectRatio: AspectRatio,
  imageSize: ImageSize,
  allowAuto: boolean,
): string | { width: number; height: number } {
  if (aspectRatio === "auto") {
    if (allowAuto) return "auto";
    return imageSize === "1K"
      ? "landscape_4_3"
      : snapGptImage2Dimensions(getZImageDimensions("4:3", imageSize));
  }

  if (imageSize === "1K") {
    const enumMapping: Partial<Record<AspectRatio, string>> = {
      "1:1": "square_hd",
      "4:3": "landscape_4_3",
      "3:4": "portrait_4_3",
      "16:9": "landscape_16_9",
      "9:16": "portrait_16_9",
    };
    const enumValue = enumMapping[aspectRatio];
    if (enumValue) return enumValue;
  }

  return snapGptImage2Dimensions(getZImageDimensions(aspectRatio, imageSize));
}

// Map aspect ratio to FLUX.2 size (enum or custom dimensions). Krea 2 Turbo
// shares the format but defaults to square_hd, so "auto" resolves to the
// model's own documented default.
function getFlux2ImageSize(
  aspectRatio: AspectRatio,
  imageSize: ImageSize,
  autoDefault: string = "landscape_4_3", // FLUX.2 default
): string | { width: number; height: number } {
  // FLUX.2 supported enum values
  const enumMapping: Partial<Record<AspectRatio, string>> = {
    "1:1": "square_hd",
    "4:3": "landscape_4_3",
    "3:4": "portrait_4_3",
    "16:9": "landscape_16_9",
    "9:16": "portrait_16_9",
  };

  if (aspectRatio === "auto") {
    return autoDefault;
  }

  const enumValue = enumMapping[aspectRatio];
  if (enumValue) {
    return enumValue;
  }

  // Fallback to custom dimensions for unsupported ratios (3:2, 2:3, 5:4, 4:5, 21:9)
  return getZImageDimensions(aspectRatio, imageSize);
}

// Map aspect ratio to Ideogram 4 size (preset enum or custom {width, height}).
// Preset enums are all 1K-tier; "auto" is only valid on /image-to-image.
function getIdeogramImageSize(
  aspectRatio: AspectRatio,
  imageSize: ImageSize,
  allowAuto: boolean,
): string | { width: number; height: number } {
  if (aspectRatio === "auto") {
    if (allowAuto) return "auto";
    // t2i has no "auto"; fall back to the model's default square framing
    return imageSize === "1K"
      ? "square_hd"
      : getZImageDimensions("1:1", imageSize);
  }

  if (imageSize === "1K") {
    const enumMapping: Partial<Record<AspectRatio, string>> = {
      "1:1": "square_hd",
      "4:3": "landscape_4_3",
      "3:4": "portrait_4_3",
      "16:9": "landscape_16_9",
      "9:16": "portrait_16_9",
    };
    const enumValue = enumMapping[aspectRatio];
    if (enumValue) return enumValue;
  }

  return getZImageDimensions(aspectRatio, imageSize);
}

// Ideogram 4.5 rejects dimensions outside a fixed list. 21:9 has no 1K-tier
// entry, so both tiers use 3072x1280 (2.4:1) to keep the framing.
const IDEOGRAM_45_SIZES: Record<
  Exclude<AspectRatio, "auto">,
  { "1K": [number, number]; "2K": [number, number] }
> = {
  "1:1": { "1K": [1024, 1024], "2K": [2048, 2048] },
  "16:9": { "1K": [1280, 720], "2K": [2560, 1440] },
  "9:16": { "1K": [720, 1280], "2K": [1440, 2560] },
  "4:3": { "1K": [1152, 864], "2K": [2304, 1728] },
  "3:4": { "1K": [864, 1152], "2K": [1728, 2304] },
  "3:2": { "1K": [1248, 832], "2K": [2496, 1664] },
  "2:3": { "1K": [832, 1248], "2K": [1664, 2496] },
  "5:4": { "1K": [1120, 896], "2K": [2240, 1792] },
  "4:5": { "1K": [896, 1120], "2K": [1792, 2240] },
  "21:9": { "1K": [3072, 1280], "2K": [3072, 1280] },
};

// Map aspect ratio to an Ideogram 4.5 size. /edit takes "auto" (keep the source
// framing) and only accepts multiples of 32, which rules out 1280x720.
function getIdeogram45ImageSize(
  aspectRatio: AspectRatio,
  imageSize: ImageSize,
  isEdit: boolean,
): string | { width: number; height: number } {
  if (aspectRatio === "auto" && isEdit) return "auto";

  const ratio = aspectRatio === "auto" ? "1:1" : aspectRatio;
  const tier = imageSize === "1K" ? "1K" : "2K";
  if (isEdit && tier === "1K") {
    if (ratio === "16:9") return { width: 1024, height: 576 };
    if (ratio === "9:16") return { width: 576, height: 1024 };
  }
  const [width, height] = IDEOGRAM_45_SIZES[ratio][tier];
  return { width, height };
}

// Map aspect ratio to an Ideogram 4.6 size. Any size works as long as both
// edges are multiples of 32 and at most 4096, so 1K/2K/4K snap the long-edge
// dimensions to that grid. "auto" lets the model frame text-to-image and keeps
// the source framing on /edit.
function getIdeogram46ImageSize(
  aspectRatio: AspectRatio,
  imageSize: ImageSize,
): string | { width: number; height: number } {
  if (aspectRatio === "auto") return "auto";

  const { width, height } = getZImageDimensions(aspectRatio, imageSize);
  const snap = (n: number) => Math.min(4096, Math.max(256, Math.round(n / 32) * 32));
  return { width: snap(width), height: snap(height) };
}

// Map aspect ratio to Krea 2's supported enum values
// (1:1, 4:3, 3:2, 16:9, 2.35:1, 4:5, 2:3, 9:16); unsupported ratios
// snap to the closest available value.
function getKrea2AspectRatio(aspectRatio: AspectRatio): string {
  const mapping: Record<AspectRatio, string> = {
    auto: "1:1", // Krea 2 default
    "1:1": "1:1",
    "16:9": "16:9",
    "9:16": "9:16",
    "4:3": "4:3",
    "3:4": "4:5", // 0.75 is closer to 4:5 (0.8) than to 2:3 (0.67)
    "3:2": "3:2",
    "2:3": "2:3",
    "5:4": "4:3", // 1.25 is closest to 4:3 (1.33)
    "4:5": "4:5",
    "21:9": "2.35:1",
  };
  return mapping[aspectRatio] || "1:1";
}

interface FalImageFile {
  url: string;
  content_type: string;
  file_name?: string;
}

interface FalResponse {
  images: FalImageFile[];
  description?: string;
}

interface FalValidationError {
  type?: string;
  loc?: Array<string | number>;
  msg?: string;
  input?: unknown;
}

interface FalErrorResponse {
  detail?: string | FalValidationError[];
  error?: string;
  message?: string;
}

function formatFalError(data: FalErrorResponse, status: number): string {
  if (typeof data.detail === "string" && data.detail) return data.detail;
  if (Array.isArray(data.detail) && data.detail.length > 0) {
    // Group Pydantic union errors by field; pick the most informative msg per field.
    const byField = new Map<string, string>();
    for (const e of data.detail) {
      const loc = Array.isArray(e.loc)
        ? e.loc.filter((p) => p !== "body" && typeof p === "string")
        : [];
      const field = loc[0] ? String(loc[0]) : "";
      const msg = e.msg || "Invalid value";
      if (!byField.has(field) || msg.length > (byField.get(field)?.length || 0)) {
        byField.set(field, msg);
      }
    }
    return Array.from(byField.entries())
      .map(([field, msg]) => (field ? `${field}: ${msg}` : msg))
      .join("; ");
  }
  if (data.error) return data.error;
  if (data.message) return data.message;
  return `HTTP ${status}`;
}

export async function generateWithFal(
  request: GenerationRequest,
  onProgress?: (status: string) => void,
): Promise<GenerationResult> {
  const { prompt, modelId, apiKey, aspectRatio, imageSize, inputImages } =
    request;

  if (!apiKey) {
    return { success: false, error: "Fal.ai API key is required" };
  }

  onProgress?.("Sending request to Fal.ai...");

  try {
    const hasInputImages = inputImages && inputImages.length > 0;
    const isZImage = modelId.includes("z-image");
    const isSeedream = modelId.includes("seedream");
    // "gpt-image-2" also matches the 2.5 / 2.6 slugs ("openai/gpt-image-2.6/flare"),
    // which share GPT-Image 2's request body; only the endpoint layout differs.
    const isGptImage2 = modelId.includes("gpt-image-2");
    const isGptImage25Plus = /gpt-image-2\.[5-9]/.test(modelId);
    const isGptImage = modelId.includes("gpt-image-1");
    const isFlux2 = modelId.includes("flux-2");
    // "fal-ai/krea-2/turbo" (open-weights Turbo) vs "krea/v2/..." (Medium/Large
    // partner endpoints) — different API slugs and request formats.
    const isKrea2Turbo = modelId.includes("krea-2");
    const isKrea2 = modelId.includes("krea/v2");
    const isMaiImage = modelId.includes("mai-image");
    const isNanoBananaLite = modelId.includes("nano-banana-lite");
    const isIdeogram = modelId.includes("ideogram");
    // Ideogram 4.5 and 4.6 share endpoints and inputs; only sizing differs.
    const isIdeogram45Plus = /ideogram\/v4\.[5-9]/.test(modelId);
    const isIdeogram46 = modelId.includes("ideogram/v4.6");

    // The path segment on fal.run is the API slug, which may differ from the
    // internal model id (see getApiModelId).
    const apiModelId = getApiModelId(modelId);

    // Determine endpoint based on model and whether we have input images
    let endpoint: string;
    if (isSeedream || isGptImage25Plus) {
      // Seedream and GPT-Image 2.5+ use /text-to-image and /edit suffixes
      endpoint = hasInputImages
        ? `${FAL_BASE_URL}/${apiModelId}/edit`
        : `${FAL_BASE_URL}/${apiModelId}/text-to-image`;
    } else if (isIdeogram && !isIdeogram45Plus) {
      // Ideogram 4 uses /image-to-image (not /edit) for i2i
      endpoint = hasInputImages
        ? `${FAL_BASE_URL}/${apiModelId}/image-to-image`
        : `${FAL_BASE_URL}/${apiModelId}`;
    } else {
      // Other models use base path for t2i, /edit suffix for i2i
      endpoint = hasInputImages
        ? `${FAL_BASE_URL}/${apiModelId}/edit`
        : `${FAL_BASE_URL}/${apiModelId}`;
    }

    // Build body based on model type
    const body: Record<string, unknown> = { prompt };

    // Add input images for image-to-image
    if (hasInputImages) {
      // Ideogram i2i accepts a single image_url, not an image_urls array;
      // reject extra inputs instead of silently dropping them
      if (isIdeogram && !isIdeogram45Plus && inputImages.length > 1) {
        return {
          success: false,
          error:
            "Ideogram 4 accepts a single input image. Select one layer and try again.",
        };
      }
      if (isIdeogram45Plus && inputImages.length > 5) {
        return {
          success: false,
          error: `Ideogram ${isIdeogram46 ? "4.6" : "4.5"} accepts up to 5 input images. Select fewer layers and try again.`,
        };
      }
      const dataUrls = inputImages.map(
        (base64) => `data:image/png;base64,${base64}`,
      );
      if (isIdeogram) {
        body.image_url = dataUrls[0];
        // Ideogram 4.5+: the first image is edited, the rest guide the edit
        if (isIdeogram45Plus && dataUrls.length > 1) {
          body.reference_image_urls = dataUrls.slice(1);
        }
      } else {
        body.image_urls = dataUrls;
      }
    }

    if (isGptImage2) {
      // GPT-Image 2 / 2.5 / 2.6: preset enums (square_hd, landscape_4_3, ...) or custom {width, height}
      body.num_images = 1;
      body.image_size = getGptImage2Size(
        aspectRatio || "auto",
        imageSize || "1K",
        !!hasInputImages,
      );
      body.quality = "high";
      body.output_format = "png";
      body.sync_mode = true;
    } else if (isGptImage) {
      // GPT-Image: t2i doesn't support "auto" size, edit does
      body.image_size = getGptImageSize(
        aspectRatio || "auto",
        !!hasInputImages,
      );
      body.quality = "high";
      body.output_format = "png";
      body.sync_mode = true;
    } else if (isFlux2 || isKrea2Turbo) {
      // FLUX.2 models (turbo, klein/9b) and Krea 2 Turbo share the same
      // enum-based image_size format
      body.num_images = 1;
      body.image_size = getFlux2ImageSize(
        aspectRatio || "auto",
        imageSize || "1K",
        isKrea2Turbo ? "square_hd" : "landscape_4_3",
      );
      body.output_format = "png";
      body.sync_mode = true;
    } else if (isKrea2) {
      // Krea 2 Medium/Large: aspect_ratio enum only; no num_images,
      // output_format, sync_mode, or resolution params in the schema
      body.aspect_ratio = getKrea2AspectRatio(aspectRatio || "auto");
    } else if (isZImage) {
      // Z-Image: custom dimensions, inference steps
      body.num_images = 1;
      body.output_format = "png";
      body.sync_mode = true;
      body.image_size = getZImageDimensions(
        aspectRatio || "auto",
        imageSize || "1K",
      );
      body.num_inference_steps = 8;
    } else if (isSeedream) {
      // Seedream: custom dimensions
      body.num_images = 1;
      body.output_format = "png";
      body.sync_mode = true;
      body.image_size = getZImageDimensions(
        aspectRatio || "auto",
        imageSize || "2K",
      );
    } else if (isIdeogram45Plus) {
      // Ideogram 4.5 / 4.6: explicit sizes; no output_format param in the schema
      body.num_images = 1;
      body.quality = "high";
      body.sync_mode = true;
      body.image_size = isIdeogram46
        ? getIdeogram46ImageSize(aspectRatio || "auto", imageSize || "1K")
        : getIdeogram45ImageSize(
            aspectRatio || "auto",
            imageSize || "1K",
            !!hasInputImages,
          );
    } else if (isIdeogram) {
      // Ideogram 4: preset enums (square_hd, landscape_4_3, ...) or custom
      // {width, height}; defaults to jpeg so force png output
      body.num_images = 1;
      body.output_format = "png";
      body.sync_mode = true;
      body.image_size = getIdeogramImageSize(
        aspectRatio || "auto",
        imageSize || "1K",
        !!hasInputImages,
      );
    } else if (isMaiImage || isNanoBananaLite) {
      // MAI-Image 2.5 & Nano Banana 2 Lite: aspect_ratio enum (incl. "auto"),
      // no resolution param (fixed 1K output). Nano Banana 2 Lite also supports
      // i2i via the /edit endpoint (image_urls is set generically above).
      body.num_images = 1;
      body.output_format = "png";
      body.sync_mode = true;
      body.aspect_ratio = aspectRatio || "auto";
    } else {
      // Other Fal models: standard params
      body.num_images = 1;
      body.output_format = "png";
      body.sync_mode = true;
      if (aspectRatio && aspectRatio !== "auto") {
        body.aspect_ratio = aspectRatio;
      }
      if (imageSize) {
        body.resolution = imageSize;
      }
    }

    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Key ${apiKey}`,
      },
      body: JSON.stringify(body),
    });

    if (!response.ok) {
      const errorData = (await response
        .json()
        .catch(() => ({}))) as FalErrorResponse;
      return {
        success: false,
        error: `Fal.ai error: ${formatFalError(errorData, response.status)}`,
      };
    }

    onProgress?.("Processing response...");

    const data: FalResponse = await response.json();

    if (!data.images || data.images.length === 0) {
      return { success: false, error: "No images in Fal.ai response" };
    }

    const imageUrl = data.images[0].url;

    // Check if it's a data URI or a regular URL
    if (imageUrl.startsWith("data:")) {
      onProgress?.("Extracting image data...");
      return await extractImageFromDataUrl(imageUrl);
    } else {
      onProgress?.("Downloading image...");
      return await fetchImageFromUrl(imageUrl);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    return { success: false, error: `Failed to generate image: ${message}` };
  }
}
