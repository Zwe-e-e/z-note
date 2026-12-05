'use strict';
const fs = require('node:fs'), zlib = require('node:zlib');
function crc32(bytes) {
  let value = 0xffffffff;
  for (const byte of bytes) {
    value ^= byte;
    for (let n = 0; n < 8; n++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0);
  }
  return (value ^ 0xffffffff) >>> 0;
}
function validate(bytes) {
  const reject = message => { throw new Error('Invalid iPhone icon: ' + message); };
  if (!Buffer.isBuffer(bytes) || !bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) reject('not a PNG');
  let offset = 8, header = false, ended = false;
  const compressed = [];
  while (offset < bytes.length) {
    if (bytes.length - offset < 12) reject('truncated chunk');
    const size = bytes.readUInt32BE(offset), end = offset + 12 + size;
    if (end > bytes.length) reject('truncated chunk data');
    const type = bytes.toString('ascii', offset + 4, offset + 8), data = bytes.subarray(offset + 8, end - 4);
    if (crc32(bytes.subarray(offset + 4, end - 4)) !== bytes.readUInt32BE(end - 4)) reject('chunk CRC mismatch');
    if (!header && type !== 'IHDR') reject('missing first IHDR');
    if (type === 'IHDR') {
      if (header || size !== 13) reject('invalid IHDR');
      if (data.readUInt32BE(0) !== 1024 || data.readUInt32BE(4) !== 1024) reject('expected 1024x1024');
      if (data[8] !== 8 || data[9] !== 2) reject('expected RGB8 without an alpha channel');
      if (data[10] || data[11] || data[12]) reject('unexpected compression, filtering or interlacing');
      header = true;
    } else if (type === 'tRNS') reject('transparency is not allowed');
    else if (type === 'IDAT') compressed.push(data);
    else if (type === 'IEND') { if (size || end !== bytes.length) reject('invalid IEND'); ended = true; }
    offset = end;
  }
  if (!header || !ended || !compressed.length) reject('incomplete PNG');
  const stride = 1024 * 3 + 1, raster = zlib.inflateSync(Buffer.concat(compressed), { maxOutputLength: stride * 1024 });
  if (raster.length !== stride * 1024) reject('incorrect decoded pixel length');
  for (let row = 0; row < 1024; row++) if (raster[row * stride] > 4) reject('invalid PNG row filter');
  return { width: 1024, height: 1024, colorType: 'RGB', alpha: false };
}
module.exports = { validate };
if (require.main === module) {
  if (process.argv.length !== 3) throw new Error('Usage: node validate-ios-icon.cjs <generated-icon.png>');
  console.log('Verified generated iPhone icon: ' + JSON.stringify(validate(fs.readFileSync(process.argv[2]))));
}
