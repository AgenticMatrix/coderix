/**
 * Per-request image budget.
 *
 * A transcript replays every image it contains on every turn. Tool-heavy
 * sessions (screenshots, rendered frames) therefore grow the HTTP request body
 * without bound even though the token estimator counts an image as ~85 tokens
 * and never triggers compaction. One long CAD/video session reached ~70 MiB and
 * the provider's gateway rejected it with a bare `400 Bad request`.
 *
 * Cap how many images go over the wire: keep the most recent N (the model still
 * needs what it is currently working on) and replace older ones with a text
 * placeholder. This only shapes the request — the transcript itself keeps the
 * image data, so switching to a provider with a larger limit gets them back.
 */

/** Default number of images replayed to the model in one request. */
export const DEFAULT_MAX_IMAGES_PER_REQUEST = 32;

/** Safety ceiling for the base64 image payload in one request (48 MiB).
 *  Count alone is not enough: 32 full-resolution screenshots can still exceed
 *  a gateway's 64 MiB body limit, so older images are dropped to stay under it. */
export const DEFAULT_MAX_IMAGE_BASE64_BYTES_PER_REQUEST = 48 * 1024 * 1024;

/** Stand-in for an image dropped by the per-request cap. */
export const OMITTED_IMAGE_TEXT = '[image_read]';

/**
 * Duck-typed block, mirroring message-normalizer.ts's BlockLike.
 *
 * Fields are listed explicitly instead of using an index signature: core
 * `ContentBlock` is an interface, and interfaces are not assignable to types
 * with a string index signature. An index signature here makes the generic
 * `T` fail to infer and every caller collapses to this constraint.
 */
interface BlockLike {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  content?: string | BlockLike[];
  is_error?: boolean;
  thinking?: string;
  source?: { type?: string; media_type?: string; data?: string };
}

interface MessageLike {
  role: string;
  content: string | BlockLike[];
}

/**
 * Normalise the configured cap.
 *
 * - unset / non-numeric / NaN → the default (32)
 * - 0 or negative             → no cap (`Infinity`)
 */
export function resolveMaxImagesPerRequest(value?: number): number {
  if (value === undefined || typeof value !== 'number' || Number.isNaN(value)) {
    return DEFAULT_MAX_IMAGES_PER_REQUEST;
  }
  if (value <= 0) return Number.POSITIVE_INFINITY;
  return Math.floor(value);
}

function countImages(blocks: readonly BlockLike[]): number {
  let count = 0;
  for (const block of blocks) {
    if (block.type === 'image') {
      count++;
    } else if (block.type === 'tool_result' && Array.isArray(block.content)) {
      count += countImages(block.content);
    }
  }
  return count;
}

/** Number of image blocks a request would carry (top-level + tool results). */
export function countRequestImages(messages: readonly MessageLike[]): number {
  let count = 0;
  for (const message of messages) {
    if (Array.isArray(message.content)) count += countImages(message.content);
  }
  return count;
}

/** Base64 payload length of every image, in request order. */
function collectImageSizes(blocks: readonly BlockLike[], out: number[]): void {
  for (const block of blocks) {
    if (block.type === 'image') {
      const source = block.source as { data?: unknown } | undefined;
      out.push(typeof source?.data === 'string' ? source.data.length : 0);
    } else if (block.type === 'tool_result' && Array.isArray(block.content)) {
      collectImageSizes(block.content, out);
    }
  }
}

/** Base64 payload length of every image, in request order. */
function collectAllImageSizes(messages: readonly MessageLike[]): number[] {
  const sizes: number[] = [];
  for (const message of messages) {
    if (Array.isArray(message.content)) collectImageSizes(message.content, sizes);
  }
  return sizes;
}

/** Base64 payload length of all images, in request order. */
export function requestImageBase64Bytes(messages: readonly MessageLike[]): number {
  return collectAllImageSizes(messages).reduce((sum, size) => sum + size, 0);
}

/**
 * Replace the oldest images with `[image_read]` text blocks so the request
 * carries at most `maxImages` images and at most `maxBase64Bytes` of base64
 * image payload. The newest images are kept.
 *
 * Only copies the messages/blocks that change; the input is never mutated.
 */
export function limitRequestImages<T extends MessageLike>(
  messages: readonly T[],
  maxImages: number = DEFAULT_MAX_IMAGES_PER_REQUEST,
  maxBase64Bytes: number = DEFAULT_MAX_IMAGE_BASE64_BYTES_PER_REQUEST,
): T[] {
  const total = countRequestImages(messages);
  if (total === 0) return messages as T[];

  const cap = resolveMaxImagesPerRequest(maxImages);
  const countKeep = Number.isFinite(cap) ? Math.min(cap, total) : total;

  // The newest `byteKeep` images fit in the payload budget. Walking backwards
  // means a large image can't push the request over just because older, smaller
  // images were counted first.
  let byteKeep = total;
  if (
    typeof maxBase64Bytes === 'number' &&
    Number.isFinite(maxBase64Bytes) &&
    maxBase64Bytes > 0
  ) {
    const sizes = collectAllImageSizes(messages);
    let acc = 0;
    let keep = 0;
    for (let i = sizes.length - 1; i >= 0; i--) {
      if (acc + sizes[i]! > maxBase64Bytes) break;
      acc += sizes[i]!;
      keep++;
    }
    byteKeep = keep;
  }

  const keep = Math.min(countKeep, byteKeep);
  if (keep >= total) return messages as T[];

  const budget = { remaining: total - keep };

  const rewriteBlocks = (blocks: readonly BlockLike[]): BlockLike[] => {
    let changed = false;
    const next = blocks.map((block) => {
      if (block.type === 'image' && budget.remaining > 0) {
        budget.remaining--;
        changed = true;
        return { type: 'text', text: OMITTED_IMAGE_TEXT };
      }
      if (block.type === 'tool_result' && Array.isArray(block.content)) {
        const rewritten = rewriteBlocks(block.content);
        if (rewritten !== block.content) {
          changed = true;
          return { ...block, content: rewritten };
        }
      }
      return block;
    });
    return changed ? next : (blocks as BlockLike[]);
  };

  let anyChanged = false;
  const out = messages.map((message) => {
    if (!Array.isArray(message.content)) return message;
    const rewritten = rewriteBlocks(message.content);
    if (rewritten === message.content) return message;
    anyChanged = true;
    return { ...message, content: rewritten };
  });

  return (anyChanged ? out : (messages as T[])) as T[];
}