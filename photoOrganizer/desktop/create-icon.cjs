// Small code-drawn calendar icon, packaged locally with the app.
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const size = 256, pixels = Buffer.alloc((size * 4 + 1) * size);
function inside(x, y, a, b, w, h, radius) {
  const dx = Math.max(a + radius - x, 0, x - (a + w - radius));
  const dy = Math.max(b + radius - y, 0, y - (b + h - radius));
  return x >= a && x < a + w && y >= b && y < b + h && dx * dx + dy * dy <= radius * radius;
}
for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
  let color = [0, 0, 0, 0];
  if (inside(x, y, 8, 8, 240, 240, 50)) color = [33, 104, 91, 255];
  if (inside(x, y, 53, 67, 150, 139, 17)) color = [241, 245, 225, 255];
  if (inside(x, y, 81, 47, 14, 43, 7) || inside(x, y, 161, 47, 14, 43, 7)) color = [191, 214, 163, 255];
  if (inside(x, y, 71, 105, 114, 5, 2)) color = [177, 200, 159, 255];
  for (let row = 0; row < 2; row++) for (let col = 0; col < 3; col++) {
    if (inside(x, y, 77 + col * 38, 128 + row * 36, 24, 23, 5)) color = col === 1 && row === 0 ? [168, 192, 131, 255] : [53, 113, 89, 255];
  }
  const offset = y * (size * 4 + 1) + 1 + x * 4;
  for (let c = 0; c < 4; c++) pixels[offset + c] = color[c];
}
function crc(buffer) {
  let c = 0xffffffff;
  for (const byte of buffer) { c ^= byte; for (let bit = 0; bit < 8; bit++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1; }
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(name, data) {
  const type = Buffer.from(name), len = Buffer.alloc(4), sum = Buffer.alloc(4);
  len.writeUInt32BE(data.length); sum.writeUInt32BE(crc(Buffer.concat([type, data])));
  return Buffer.concat([len, type, data, sum]);
}
const header = Buffer.alloc(13); header.writeUInt32BE(size); header.writeUInt32BE(size, 4); header[8] = 8; header[9] = 6;
const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', zlib.deflateSync(pixels)), chunk('IEND', Buffer.alloc(0))]);
const ico = Buffer.alloc(22); ico.writeUInt16LE(1, 2); ico.writeUInt16LE(1, 4); ico.writeUInt16LE(1, 10); ico.writeUInt16LE(32, 12); ico.writeUInt32LE(png.length, 14); ico.writeUInt32LE(22, 18);
const directory = path.join(__dirname, 'assets'); fs.mkdirSync(directory, { recursive: true });
fs.writeFileSync(path.join(directory, 'icon.png'), png); fs.writeFileSync(path.join(directory, 'icon.ico'), Buffer.concat([ico, png]));
