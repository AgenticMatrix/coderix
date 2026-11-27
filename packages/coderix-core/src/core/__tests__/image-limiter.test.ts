import { describe, it, expect } from 'vitest';
import {
  DEFAULT_MAX_IMAGES_PER_REQUEST,
  OMITTED_IMAGE_TEXT,
  countRequestImages,
  limitRequestImages,
  requestImageBase64Bytes,
  resolveMaxImagesPerRequest,
} from '../image-limiter.js';

interface Block {
  type: string;
  text?: string;
  tool_use_id?: string;
  content?: string | Block[];
  [key: string]: unknown;
}

interface Msg {
  role: string;
  content: string | Block[];
}

function image(id: string): Block {
  return { type: 'image', source: { type: 'base64', media_type: 'image/png', data: id } };
}

function text(value: string): Block {
  return { type: 'text', text: value };
}

function toolResult(blocks: Block[]): Block {
  return { type: 'tool_result', tool_use_id: 't1', content: blocks };
}

function imagesIn(messages: readonly Msg[]): Block[] {
  const out: Block[] = [];
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block.type === 'image') out.push(block);
      if (block.type === 'tool_result' && Array.isArray(block.content)) {
        out.push(...block.content.filter((b) => b.type === 'image'));
      }
    }
  }
  return out;
}

describe('resolveMaxImagesPerRequest', () => {
  it('defaults when unset or invalid', () => {
    expect(resolveMaxImagesPerRequest()).toBe(DEFAULT_MAX_IMAGES_PER_REQUEST);
    expect(resolveMaxImagesPerRequest(Number.NaN)).toBe(DEFAULT_MAX_IMAGES_PER_REQUEST);
    expect(DEFAULT_MAX_IMAGES_PER_REQUEST).toBe(32);
  });

  it('floors fractions and treats 0/negative as unlimited', () => {
    expect(resolveMaxImagesPerRequest(10.9)).toBe(10);
    expect(resolveMaxImagesPerRequest(0)).toBe(Number.POSITIVE_INFINITY);
    expect(resolveMaxImagesPerRequest(-1)).toBe(Number.POSITIVE_INFINITY);
  });
});

describe('limitRequestImages', () => {
  it('keeps the newest N images and replaces the rest', () => {
    const messages: Msg[] = [
      { role: 'user', content: [image('a'), image('b'), image('c'), image('d'), image('e')] },
    ];

    const out = limitRequestImages(messages, 2);
    const blocks = out[0]!.content as Block[];

    expect(blocks.slice(0, 3)).toEqual([
      { type: 'text', text: OMITTED_IMAGE_TEXT },
      { type: 'text', text: OMITTED_IMAGE_TEXT },
      { type: 'text', text: OMITTED_IMAGE_TEXT },
    ]);
    expect(blocks.slice(3).map((b) => (b as { source?: { data?: string } }).source?.data)).toEqual(['d', 'e']);
    // The input transcript keeps every image.
    expect(imagesIn(messages)).toHaveLength(5);
  });

  it('counts and replaces images inside tool_result content', () => {
    const messages: Msg[] = [
      {
        role: 'user',
        content: [
          toolResult([text('[Image]'), image('old-1'), image('old-2')]),
          toolResult([text('[Image]'), image('new')]),
        ],
      },
    ];

    const out = limitRequestImages(messages, 2);
    const [first, second] = out[0]!.content as Block[];
    const firstParts = first!.content as Block[];
    const secondParts = second!.content as Block[];

    expect(firstParts[1]).toEqual({ type: 'text', text: OMITTED_IMAGE_TEXT });
    expect(firstParts[2]!.type).toBe('image');
    expect(secondParts[1]!.type).toBe('image');
    expect(imagesIn(out)).toHaveLength(2);
  });

  it('keeps the newest images across message boundaries', () => {
    const messages: Msg[] = [
      { role: 'user', content: [image('old-1'), image('old-2')] },
      { role: 'assistant', content: [text('ok')] },
      { role: 'user', content: [image('new-1')] },
    ];

    const out = limitRequestImages(messages, 2);
    expect(imagesIn(out).map((b) => (b.source as { data: string }).data)).toEqual(['old-2', 'new-1']);
    expect((out[0]!.content as Block[]).some((b) => b.type === 'text')).toBe(true);
  });

  it('is a no-op at or under the cap (same references)', () => {
    const messages: Msg[] = [{ role: 'user', content: [image('a'), image('b')] }];
    expect(limitRequestImages(messages, 2)).toBe(messages);
    expect(limitRequestImages(messages, 3)).toBe(messages);
  });

  it('treats 0 as unlimited', () => {
    const messages: Msg[] = [{ role: 'user', content: [image('a'), image('b')] }];
    expect(limitRequestImages(messages, 0)).toBe(messages);
  });

  it('also respects a base64 byte budget, keeping the newest images', () => {
    const messages: Msg[] = [
      { role: 'user', content: [image('a'.repeat(10)), image('b'.repeat(10)), image('c'.repeat(10))] },
    ];

    const out = limitRequestImages(messages, 32, 25);
    const blocks = out[0]!.content as Block[];

    expect(blocks[0]).toEqual({ type: 'text', text: OMITTED_IMAGE_TEXT });
    expect(imagesIn(out).map((b) => (b.source as { data: string }).data.length)).toEqual([10, 10]);
    expect(requestImageBase64Bytes(out)).toBe(20);
  });

  it('disables the byte budget with 0', () => {
    const messages: Msg[] = [
      { role: 'user', content: [image('a'.repeat(10)), image('b'.repeat(10))] },
    ];
    expect(limitRequestImages(messages, 32, 0)).toBe(messages);
  });

  it('leaves text-only messages untouched', () => {
    const messages: Msg[] = [{ role: 'user', content: 'hello' }];
    expect(limitRequestImages(messages, 1)).toBe(messages);
  });

  it('countRequestImages handles both top-level and nested images', () => {
    expect(
      countRequestImages([
        { role: 'user', content: [image('a'), toolResult([image('b'), text('x')])] },
      ]),
    ).toBe(2);
  });
});