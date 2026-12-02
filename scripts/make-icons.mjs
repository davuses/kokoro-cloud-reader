// Generates Kokoro Cloud Reader PNG icons (16, 32, 48, 128) without external image dependencies:
// Signal Vermilion rounded square with a clean cloud silhouette and embedded audio waveform bars.
import { writeFileSync, mkdirSync } from "node:fs";
import { deflateSync } from "node:zlib";
import path from "node:path";

const outDir = path.resolve("src/icons");
mkdirSync(outDir, { recursive: true });

const CRC_TABLE = new Int32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});
function crc32(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
function png(width, height, rgba) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0;
    rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function inRoundedRect(x, y, x0, y0, x1, y1, r) {
  if (x < x0 || x > x1 || y < y0 || y > y1) return false;
  const cx = Math.min(Math.max(x, x0 + r), x1 - r);
  const cy = Math.min(Math.max(y, y0 + r), y1 - r);
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
}

function inCloud(x, y) {
  // Balanced modern cloud centered slightly upper-middle
  const c1 = (x - 0.34) ** 2 + (y - 0.56) ** 2 <= 0.145 ** 2;
  const c2 = (x - 0.49) ** 2 + (y - 0.43) ** 2 <= 0.19 ** 2;
  const c3 = (x - 0.67) ** 2 + (y - 0.54) ** 2 <= 0.155 ** 2;
  const base = inRoundedRect(x, y, 0.24, 0.53, 0.78, 0.705, 0.085);
  return c1 || c2 || c3 || base;
}

function inWaveCutout(x, y) {
  // Three crisp vertical waveform bars carved inside the cloud
  const bars = [
    [0.40, 0.48, 0.62],
    [0.50, 0.41, 0.64],
    [0.60, 0.50, 0.62],
  ];
  const halfW = 0.027;
  for (const [bx, y0, y1] of bars) {
    if (inRoundedRect(x, y, bx - halfW, y0, bx + halfW, y1, halfW)) return true;
  }
  return false;
}

function render(size) {
  const ss = 4;
  const out = Buffer.alloc(size * size * 4);
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const x = (px + (sx + 0.5) / ss) / size;
          const y = (py + (sy + 0.5) / ss) / size;
          if (!inRoundedRect(x, y, 0, 0, 1, 1, 0.23)) continue;
          // Signal Vermilion to deep terracotta gradient
          let cr = 208 + (242 - 208) * (x * 0.7 + (1 - y) * 0.3);
          let cg = 62 + (96 - 62) * (x * 0.7 + (1 - y) * 0.3);
          let cb = 34 + (58 - 34) * (x * 0.5 + y * 0.5);
          if (inCloud(x, y) && !inWaveCutout(x, y)) {
            cr = 255; cg = 255; cb = 255;
          }
          r += cr; g += cg; b += cb; a += 255;
        }
      }
      const n = ss * ss;
      const i = (py * size + px) * 4;
      if (a) {
        const cov = a / n / 255;
        out[i] = Math.round(r / (a / 255));
        out[i + 1] = Math.round(g / (a / 255));
        out[i + 2] = Math.round(b / (a / 255));
        out[i + 3] = Math.round(cov * 255);
      }
    }
  }
  return png(size, size, out);
}

for (const size of [16, 32, 48, 128]) {
  writeFileSync(path.join(outDir, `icon${size}.png`), render(size));
}
console.log("Icons written to", outDir);
