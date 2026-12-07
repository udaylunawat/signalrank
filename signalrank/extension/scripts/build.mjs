import { build } from "esbuild";
import { mkdirSync, copyFileSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync, deflateSync } from "node:zlib";

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, "..");
const distDir = join(rootDir, "dist");
const assetsDir = join(rootDir, "assets");
const distIconsDir = join(distDir, "icons");

const CONTENT_MAX_GZIP_BYTES = 35 * 1024; // 35 KB

// --- Minimal canvas-free PNG generator (RGBA) ---
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  const combined = Buffer.concat([typeBuf, data]);
  crcBuf.writeUInt32BE(crc32(combined), 0);
  return Buffer.concat([len, combined, crcBuf]);
}

function generateIconPng(size) {
  // Crisp rounded-square badge in SignalRank indigo (#4F46E5) with white inner mark
  const raw = Buffer.alloc(size * (1 + size * 4));
  const rCorner = Math.max(2, Math.floor(size * 0.22));

  for (let y = 0; y < size; y++) {
    const rowStart = y * (1 + size * 4);
    raw[rowStart] = 0; // filter: None
    for (let x = 0; x < size; x++) {
      const px = rowStart + 1 + x * 4;
      // Check rounded rect
      const dx = Math.min(x, size - 1 - x);
      const dy = Math.min(y, size - 1 - y);
      let inside = true;
      if (dx < rCorner && dy < rCorner) {
        const distSq = (rCorner - dx - 0.5) ** 2 + (rCorner - dy - 0.5) ** 2;
        if (distSq > rCorner ** 2) inside = false;
      }

      if (!inside) {
        raw[px] = 0;
        raw[px + 1] = 0;
        raw[px + 2] = 0;
        raw[px + 3] = 0;
        continue;
      }

      // Simple geometric "S" / bolt mark in center
      const nx = x / size;
      const ny = y / size;
      const isMark =
        (nx >= 0.3 && nx <= 0.7 && ny >= 0.24 && ny <= 0.36) ||
        (nx >= 0.3 && nx <= 0.44 && ny >= 0.24 && ny <= 0.54) ||
        (nx >= 0.3 && nx <= 0.7 && ny >= 0.44 && ny <= 0.56) ||
        (nx >= 0.56 && nx <= 0.7 && ny >= 0.44 && ny <= 0.76) ||
        (nx >= 0.3 && nx <= 0.7 && ny >= 0.64 && ny <= 0.76);

      if (isMark) {
        raw[px] = 255;
        raw[px + 1] = 255;
        raw[px + 2] = 255;
        raw[px + 3] = 255;
      } else {
        // Indigo gradient (#4F46E5 -> #6366F1)
        raw[px] = 79;
        raw[px + 1] = 70;
        raw[px + 2] = 229;
        raw[px + 3] = 255;
      }
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const idat = deflateSync(raw);
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([sig, pngChunk("IHDR", ihdr), pngChunk("IDAT", idat), pngChunk("IEND", Buffer.alloc(0))]);
}

function ensureIcons() {
  mkdirSync(assetsDir, { recursive: true });
  mkdirSync(distIconsDir, { recursive: true });
  for (const size of [16, 32, 48, 128]) {
    const srcPath = join(assetsDir, `icon${size}.png`);
    if (!existsSync(srcPath)) {
      writeFileSync(srcPath, generateIconPng(size));
    }
    copyFileSync(srcPath, join(distIconsDir, `icon${size}.png`));
  }
}

async function runBuild() {
  mkdirSync(distDir, { recursive: true });
  ensureIcons();

  const entryPoints = [
    { in: join(rootDir, "src/background.ts"), out: "background" },
    { in: join(rootDir, "src/content.ts"), out: "content" },
    { in: join(rootDir, "src/pair_bridge.ts"), out: "pair_bridge" },
    { in: join(rootDir, "src/ui/popup.ts"), out: "popup" }
  ];

  await build({
    entryPoints: entryPoints.map((e) => ({ in: e.in, out: e.out })),
    outdir: distDir,
    bundle: true,
    minify: true,
    sourcemap: false,
    format: "iife",
    target: ["chrome120"],
    platform: "browser",
    logLevel: "silent"
  });

  // Copy static files
  copyFileSync(join(rootDir, "manifest.json"), join(distDir, "manifest.json"));
  copyFileSync(join(rootDir, "src/ui/popup.html"), join(distDir, "popup.html"));
  copyFileSync(join(rootDir, "src/ui/popup.css"), join(distDir, "popup.css"));

  console.log("SignalRank Extension Build Complete:");
  for (const e of entryPoints) {
    const outPath = join(distDir, `${e.out}.js`);
    const buf = readFileSync(outPath);
    const gz = gzipSync(buf);
    const kb = (gz.length / 1024).toFixed(2);
    console.log(`  dist/${e.out}.js  raw=${(buf.length / 1024).toFixed(2)} KB  gzip=${kb} KB`);
    if (e.out === "content" && gz.length >= CONTENT_MAX_GZIP_BYTES) {
      console.error(`ERROR: dist/content.js gzipped (${gz.length} B) exceeds 35 KB limit!`);
      process.exit(1);
    }
  }
}

runBuild().catch((err) => {
  console.error(err);
  process.exit(1);
});
