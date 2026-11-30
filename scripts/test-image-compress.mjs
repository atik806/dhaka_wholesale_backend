import assert from 'node:assert/strict';
import { test } from 'node:test';
import sharp from 'sharp';
import { compressImage, MAX_IMAGE_EDGE } from '../src/modules/upload/image-compress.ts';

test('large uploads become valid WebP images within the size limit', async () => {
  const input = await sharp({ create: { width: 2000, height: 100, channels: 3, background: '#ffffff' } }).png().toBuffer();
  const result = await compressImage(input);
  const image = await sharp(result.buffer).metadata();
  assert.equal(result.contentType, 'image/webp');
  assert.equal(result.extension, 'webp');
  assert.equal(image.format, 'webp');
  assert.equal(image.width, MAX_IMAGE_EDGE);
  assert.equal(image.height, 80);
});

test('small transparent images retain their size and transparency', async () => {
  const input = await sharp({ create: { width: 16, height: 16, channels: 4, background: '#00000000' } }).png().toBuffer();
  const result = await compressImage(input);
  const image = await sharp(result.buffer).metadata();
  assert.equal(image.width, 16);
  assert.equal(image.height, 16);
  assert.equal(image.hasAlpha, true);
});

test('malformed images are rejected', async () => {
  await assert.rejects(compressImage(Buffer.from('not an image')));
});
