'use strict';
const test = require('node:test'), assert = require('node:assert/strict'), zlib = require('node:zlib');
const { validate } = require('../scripts/validate-ios-icon.cjs');
function chunk(type, data) {
  const label = Buffer.from(type), length = Buffer.alloc(4), checksum = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  let crc = -1;
  for (const byte of Buffer.concat([label, data])) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (-(crc & 1) & 0xedb88320);
  }
  checksum.writeUInt32BE((crc ^ -1) >>> 0);
  return Buffer.concat([length, label, data, checksum]);
}
function png({ width = 1024, color = 2, transparency = false, badRaster = false } = {}) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width); header.writeUInt32BE(1024, 4); header[8] = 8; header[9] = color;
  const raster = Buffer.alloc(badRaster ? 10 : 1024 * (width * (color === 6 ? 4 : 3) + 1));
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    ...(transparency ? [chunk('tRNS', Buffer.alloc(6))] : []), chunk('IDAT', zlib.deflateSync(raster)), chunk('IEND', Buffer.alloc(0))]);
}
test('iPhone icon validator accepts a decoded opaque RGB 1024px PNG', () => {
  assert.deepEqual(validate(png()), { width: 1024, height: 1024, colorType: 'RGB', alpha: false });
});
test('iPhone icon validator rejects an alpha channel', () => assert.throws(() => validate(png({ color: 6 })), /without an alpha/));
test('iPhone icon validator rejects RGB transparency metadata', () => assert.throws(() => validate(png({ transparency: true })), /transparency/));
test('iPhone icon validator rejects incorrect dimensions', () => assert.throws(() => validate(png({ width: 256 })), /1024x1024/));
test('iPhone icon validator rejects corrupt PNG bytes', () => {
  const bytes = png(); bytes[29] ^= 1;
  assert.throws(() => validate(bytes), /CRC/);
});
test('iPhone icon validator rejects an incomplete decoded raster', () => assert.throws(() => validate(png({ badRaster: true })), /pixel length/));
