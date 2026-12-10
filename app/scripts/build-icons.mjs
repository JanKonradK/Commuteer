#!/usr/bin/env node
// Commuteer icon build (#305, #307–#310, #312–#317, #319–#320, #324–#325, #328–#329).
//
// One geometry table + app/src/brand.json in, every brand asset out:
//   app/src/assets/*.svg            SVG masters (mark, tile, small, mono, lockup)
//   app/public/*                    favicon.svg/.ico, PWA PNGs, manifest
//   app/android/app/src/main/res/*  VectorDrawables, AVD splash, legacy mipmaps, colors.xml
//   docs/brand/*.png                repository and release graphics
// then runs the #313 safe-zone verification. Output is deterministic: fixed resvg
// options, no system fonts, no timestamps, files written in sorted order.
//
//   npm run icons                          build + verify
//   node scripts/build-icons.mjs --check   verify the committed assets only (no writes)
//   node scripts/build-icons.mjs --check-fixture <file.svg> [--maskable]
//                                          verify one SVG (exits 1 on a violation)

import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync, readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { Resvg } from "@resvg/resvg-js";
import opentype from "opentype.js";
const parseFont = opentype.parse;

const APP = join(dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = join(APP, "..");
const RES = join(APP, "android/app/src/main/res");
const { colors: C } = JSON.parse(readFileSync(join(APP, "src/brand.json"), "utf8"));

// ---- geometry (108-unit adaptive canvas, centre (54, 54), safe circle r 33) -------------

const M = {
  loop: "M69.09 40.50 A21 21 0 1 0 69.09 67.50",
  loopAndroid: "M69.09,40.5 A21,21 0 1,0 69.09,67.5",
  loopWidth: 9,
  grad: { y1: 28.5, y2: 79.5 },
  node: { cx: 74, cy: 54, r: 6.5 },
  pulse: { r0: 6.5, r1: 11, width: 2, a0: 0.55 },
};
// Small optical master: 24×24, translated −0.18 u on x.
const S = {
  dx: -0.18,
  loop: "M15.50 6.64 A7 7 0 1 0 15.50 17.36",
  loopAndroid: "M15.5,6.64 A7,7 0 1,0 15.5,17.36",
  loopWidth: 3.5,
  grad: { y1: 3.25, y2: 20.75 },
  node: { cx: 19.5, cy: 12, r: 2.6 },
};
const TILE_PATH = "M24 0H84A24 24 0 0 1 108 24V84A24 24 0 0 1 84 108H24A24 24 0 0 1 0 84V24A24 24 0 0 1 24 0Z";
const TILE_INNER = "M24 1H84A24 24 0 0 1 108 25V85A24 24 0 0 1 84 109H24A24 24 0 0 1 0 85V25A24 24 0 0 1 24 1Z";

// ---- SVG builders ----------------------------------------------------------------------

const svgOpen = (w, h, vb = `0 0 ${w} ${h}`) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="${vb}">`;

const loopGrad = (id, g) =>
  `<linearGradient id="${id}" gradientUnits="userSpaceOnUse" x1="0" y1="${g.y1}" x2="0" y2="${g.y2}">` +
  `<stop offset="0" stop-color="${C.routeA1}"/><stop offset="1" stop-color="${C.routeA2}"/></linearGradient>`;

const tileGrad = (id, h) =>
  `<linearGradient id="${id}" gradientUnits="userSpaceOnUse" x1="0" y1="0" x2="0" y2="${h}">` +
  `<stop offset="0" stop-color="${C.tileTop}"/><stop offset="1" stop-color="${C.obsidian}"/></linearGradient>`;

function markBody(mono = false) {
  const stroke = mono ? C.mono : "url(#loop)";
  const fill = mono ? C.mono : C.orchid;
  return (
    `<path d="${M.loop}" stroke="${stroke}" stroke-width="${M.loopWidth}" stroke-linecap="round" fill="none"/>` +
    `<circle cx="${M.node.cx}" cy="${M.node.cy}" r="${M.node.r}" fill="${fill}"/>`
  );
}

function smallBody(mono = false) {
  const stroke = mono ? C.mono : "url(#loop)";
  const fill = mono ? C.mono : C.orchid;
  return (
    `<g transform="translate(${S.dx} 0)">` +
    `<path d="${S.loop}" stroke="${stroke}" stroke-width="${S.loopWidth}" stroke-linecap="round" fill="none"/>` +
    `<circle cx="${S.node.cx}" cy="${S.node.cy}" r="${S.node.r}" fill="${fill}"/></g>`
  );
}

// Tile defs + shapes (rounded 108 tile, vertical gradient, 1 u top inner highlight).
const tileDefs = () =>
  tileGrad("tile", 108) + `<clipPath id="tile-clip"><path d="${TILE_PATH}"/></clipPath>`;
const tileShapes = () =>
  `<path d="${TILE_PATH}" fill="url(#tile)"/>` +
  `<path d="${TILE_PATH} ${TILE_INNER}" fill="#FFFFFF" fill-opacity="0.08" fill-rule="evenodd" clip-path="url(#tile-clip)"/>`;

const svg = {
  mark: () => `${svgOpen(108, 108)}<defs>${loopGrad("loop", M.grad)}</defs>${markBody()}</svg>\n`,
  tile: () =>
    `${svgOpen(108, 108)}<defs>${tileDefs()}${loopGrad("loop", M.grad)}</defs>${tileShapes()}${markBody()}</svg>\n`,
  mono: () => `${svgOpen(108, 108)}${markBody(true)}</svg>\n`,
  small: () => `${svgOpen(24, 24)}<defs>${loopGrad("loop", S.grad)}</defs>${smallBody()}</svg>\n`,
  smallMono: () => `${svgOpen(24, 24)}${smallBody(true)}</svg>\n`,
  // Small master on a 24 u tile: favicon.ico at 16/32 px.
  smallTile: () =>
    `${svgOpen(24, 24)}<defs>${tileGrad("tile", 24)}${loopGrad("loop", S.grad)}</defs>` +
    `<rect width="24" height="24" rx="5.33" fill="url(#tile)"/>${smallBody()}</svg>\n`,
  // Full-bleed square (maskable, apple-touch): the platform applies its own mask.
  bleed: (withMark = true) =>
    `${svgOpen(108, 108)}<defs>${tileGrad("tile", 108)}${loopGrad("loop", M.grad)}</defs>` +
    `<rect width="108" height="108" fill="url(#tile)"/>${withMark ? markBody() : ""}</svg>\n`,
  // Legacy round launcher (API 24–25).
  round: () =>
    `${svgOpen(108, 108)}<defs>${tileGrad("tile", 108)}${loopGrad("loop", M.grad)}</defs>` +
    `<circle cx="54" cy="54" r="54" fill="url(#tile)"/>${markBody()}</svg>\n`,
  // Splash icon at the pulse peak with alpha still > 0: the worst case for #313.
  splashPeak: () =>
    `${svgOpen(108, 108)}<defs>${loopGrad("loop", M.grad)}</defs>${markBody()}` +
    `<circle cx="${M.node.cx}" cy="${M.node.cy}" r="${M.pulse.r1}" fill="none" stroke="${C.orchid}" ` +
    `stroke-width="${M.pulse.width}" stroke-opacity="${M.pulse.a0}"/></svg>\n`,
};

// ---- wordmark lockup (#310) ------------------------------------------------------------

function lockup() {
  const buf = readFileSync(join(APP, "node_modules/@fontsource/dm-sans/files/dm-sans-latin-600-normal.woff"));
  const font = parseFont(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length));
  const H = 108;
  const capH = 0.4 * H;
  const size = (capH * font.unitsPerEm) / font.tables.os2.sCapHeight;
  const baseline = H / 2 + capH / 2;
  const x0 = M.node.cx + M.node.r + 0.3 * H;
  const scale = size / font.unitsPerEm;
  // Plain cmap lookup: no ligatures/contextual forms in "Commuteer" (and opentype.js
  // cannot run DM Sans's ccmp lookups), kerning applied below.
  const glyphs = [..."Commuteer"].map((ch) => font.charToGlyph(ch));
  let x = x0;
  let d = "";
  let right = x0;
  glyphs.forEach((g, i) => {
    const p = g.getPath(x, baseline, size);
    d += p.toPathData(2);
    right = Math.max(right, p.getBoundingBox().x2);
    x += g.advanceWidth * scale - 0.01 * size;
    if (i < glyphs.length - 1) x += font.getKerningValue(g, glyphs[i + 1]) * scale;
  });
  const W = Math.ceil(right * 100) / 100;
  const text =
    `${svgOpen(W, H)}<title>Commuteer</title><defs>${tileDefs()}${loopGrad("loop", M.grad)}</defs>` +
    `${tileShapes()}${markBody()}<path id="wordmark" d="${d}" fill="${C.fg}"/></svg>\n`;
  return { text, W, H };
}

// ---- Android VectorDrawables -----------------------------------------------------------

const hex8 = (h) => `#FF${h.slice(1).toUpperCase()}`;
const circlePath = (cx, cy, r) => `M${cx - r},${cy} A${r},${r} 0 1,1 ${cx + r},${cy} A${r},${r} 0 1,1 ${cx - r},${cy} Z`;
const XML = `<?xml version="1.0" encoding="utf-8"?>\n`;
const GEN = `<!-- Generated by app/scripts/build-icons.mjs from app/src/brand.json. Do not edit. -->\n`;

const vecLoop = (strokeAttr) =>
  `    <path\n        android:pathData="${M.loopAndroid}"\n        android:strokeWidth="${M.loopWidth}"\n` +
  `        android:strokeLineCap="round"${strokeAttr}`;

const gradientStroke =
  `>\n        <aapt:attr name="android:strokeColor">\n            <gradient\n` +
  `                android:type="linear"\n                android:startX="0"\n                android:startY="${M.grad.y1}"\n` +
  `                android:endX="0"\n                android:endY="${M.grad.y2}"\n` +
  `                android:startColor="${hex8(C.routeA1)}"\n                android:endColor="${hex8(C.routeA2)}" />\n` +
  `        </aapt:attr>\n    </path>\n`;

const nodePath = (color) =>
  `    <path\n        android:pathData="${circlePath(M.node.cx, M.node.cy, M.node.r)}"\n        android:fillColor="${color}" />\n`;

const vecOpen = (dp, vp, aapt = true) =>
  `<vector xmlns:android="http://schemas.android.com/apk/res/android"\n` +
  (aapt ? `    xmlns:aapt="http://schemas.android.com/aapt"\n` : "") +
  `    android:width="${dp}dp"\n    android:height="${dp}dp"\n` +
  `    android:viewportWidth="${vp}"\n    android:viewportHeight="${vp}">\n`;

const indent = (s) => s.replace(/^(?=.)/gm, "        ");

const android = {
  foreground: () => XML + GEN + vecOpen(108, 108) + vecLoop(gradientStroke) + nodePath(hex8(C.orchid)) + `</vector>\n`,
  background: () =>
    XML + GEN + vecOpen(108, 108) +
    `    <path android:pathData="M0,0 H108 V108 H0 Z">\n        <aapt:attr name="android:fillColor">\n` +
    `            <gradient\n                android:type="linear"\n                android:startX="0"\n                android:startY="0"\n` +
    `                android:endX="0"\n                android:endY="108"\n` +
    `                android:startColor="${hex8(C.tileTop)}"\n                android:endColor="${hex8(C.obsidian)}" />\n` +
    `        </aapt:attr>\n    </path>\n</vector>\n`,
  monochrome: () =>
    XML + GEN + vecOpen(108, 108, false) +
    vecLoop(`\n        android:strokeColor="${hex8(C.mono)}" />\n`) + nodePath(hex8(C.mono)) + `</vector>\n`,
  stat: () =>
    XML + GEN + vecOpen(24, 24, false) +
    `    <group android:translateX="${S.dx}">\n` +
    `        <path\n            android:pathData="${S.loopAndroid}"\n            android:strokeWidth="${S.loopWidth}"\n` +
    `            android:strokeLineCap="round"\n            android:strokeColor="${hex8(C.mono)}" />\n` +
    `        <path\n            android:pathData="${circlePath(S.node.cx, S.node.cy, S.node.r)}"\n` +
    `            android:fillColor="${hex8(C.mono)}" />\n    </group>\n</vector>\n`,
  // AnimatedVectorDrawable: master viewport (108) on the 240 dp splash canvas. The pulse
  // ring starts invisible (strokeAlpha 0) so static rendering (API 24–30) shows no ring.
  splash: () =>
    XML + GEN +
    `<animated-vector xmlns:android="http://schemas.android.com/apk/res/android"\n` +
    `    xmlns:aapt="http://schemas.android.com/aapt">\n    <aapt:attr name="android:drawable">\n` +
    indent(
      `<vector\n    android:width="240dp"\n    android:height="240dp"\n` +
        `    android:viewportWidth="108"\n    android:viewportHeight="108">\n` +
        vecLoop(gradientStroke) +
        nodePath(hex8(C.orchid)),
    ) +
    `            <path\n                android:name="pulse"\n` +
    `                android:pathData="${circlePath(M.node.cx, M.node.cy, M.pulse.r0)}"\n` +
    `                android:strokeWidth="${M.pulse.width}"\n                android:strokeColor="${hex8(C.orchid)}"\n` +
    `                android:strokeAlpha="0" />\n        </vector>\n    </aapt:attr>\n` +
    `    <target\n        android:name="pulse"\n        android:animation="@animator/splash_pulse" />\n</animated-vector>\n`,
  pulse: () =>
    XML + GEN +
    `<set xmlns:android="http://schemas.android.com/apk/res/android"\n    android:ordering="together">\n` +
    `    <objectAnimator\n        android:duration="900"\n        android:interpolator="@android:interpolator/decelerate_cubic"\n` +
    `        android:propertyName="pathData"\n        android:valueType="pathType"\n` +
    `        android:valueFrom="${circlePath(M.node.cx, M.node.cy, M.pulse.r0)}"\n` +
    `        android:valueTo="${circlePath(M.node.cx, M.node.cy, M.pulse.r1)}" />\n` +
    `    <objectAnimator\n        android:duration="900"\n        android:interpolator="@android:interpolator/decelerate_cubic"\n` +
    `        android:propertyName="strokeAlpha"\n        android:valueType="floatType"\n` +
    `        android:valueFrom="${M.pulse.a0}"\n        android:valueTo="0" />\n</set>\n`,
  adaptive: () =>
    XML +
    `<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">\n` +
    `    <background android:drawable="@drawable/ic_launcher_background" />\n` +
    `    <foreground android:drawable="@drawable/ic_launcher_foreground" />\n` +
    `    <monochrome android:drawable="@drawable/ic_launcher_monochrome" />\n</adaptive-icon>\n`,
  colors: () => {
    const snake = (k) => k.replace(/([a-z])([A-Z0-9])/g, "$1_$2").toLowerCase();
    const rows = [
      // Capacitor library defaults referenced by styles.xml (#328): no default teal anywhere.
      ["colorPrimary", C.obsidian],
      ["colorPrimaryDark", C.obsidian],
      ["colorAccent", C.orchid],
      ...Object.keys(C).map((k) => [snake(k), C[k]]),
    ];
    return XML + GEN + `<resources>\n` + rows.map(([n, v]) => `    <color name="${n}">${v.toUpperCase()}</color>\n`).join("") + `</resources>\n`;
  },
  launcherBgColor: () =>
    XML + GEN + `<resources>\n    <color name="ic_launcher_background">${C.obsidian}</color>\n</resources>\n`,
};

// ---- raster + ICO ----------------------------------------------------------------------

function raster(svgText, width) {
  const r = new Resvg(svgText, {
    fitTo: { mode: "width", value: width },
    font: { loadSystemFonts: false },
    shapeRendering: 2,
    textRendering: 1,
    imageRendering: 0,
    dpi: 96,
  });
  return r.render();
}
const png = (svgText, w) => Buffer.from(raster(svgText, w).asPng());

function ico(images) {
  const head = Buffer.alloc(6 + 16 * images.length);
  head.writeUInt16LE(0, 0);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(images.length, 4);
  let offset = head.length;
  images.forEach(({ size, data }, i) => {
    const o = 6 + 16 * i;
    head.writeUInt8(size >= 256 ? 0 : size, o);
    head.writeUInt8(size >= 256 ? 0 : size, o + 1);
    head.writeUInt8(0, o + 2);
    head.writeUInt8(0, o + 3);
    head.writeUInt16LE(1, o + 4);
    head.writeUInt16LE(32, o + 6);
    head.writeUInt32LE(data.length, o + 8);
    head.writeUInt32LE(offset, o + 12);
    offset += data.length;
  });
  return Buffer.concat([head, ...images.map((i) => i.data)]);
}

// ---- #313 safe-zone verification -------------------------------------------------------

/** Fail if any pixel with alpha > 0 has its centre outside `fraction` × half-canvas. */
export function safeZoneViolations(svgText, fraction, size = 432) {
  const img = raster(svgText, size);
  const px = img.pixels;
  const c = size / 2;
  const limit = fraction * c;
  let bad = 0;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (px[(y * size + x) * 4 + 3] === 0) continue;
      if (Math.hypot(x + 0.5 - c, y + 0.5 - c) > limit) bad++;
    }
  }
  return bad;
}

const SAFE = 66 / 108;
function verify(checks) {
  let failed = false;
  for (const [name, text, fraction] of checks) {
    const bad = safeZoneViolations(text, fraction);
    console.log(`${bad ? "FAIL" : "ok  "} safe zone ${name} (r ≤ ${(fraction * 100).toFixed(1)}%): ${bad} pixel(s) outside`);
    if (bad) failed = true;
  }
  return !failed;
}
const standardChecks = (fg) => [
  ["adaptive foreground", fg, SAFE],
  ["splash icon (pulse peak)", svg.splashPeak(), SAFE],
  // Maskable: the full-bleed background is meant to be cropped, so check the mark layer.
  ["maskable-512 mark", fg, 0.8],
];

// ---- main ------------------------------------------------------------------------------

const args = process.argv.slice(2);
if (args[0] === "--check-fixture") {
  const ok = verify([[args[1], readFileSync(args[1], "utf8"), args.includes("--maskable") ? 0.8 : SAFE]]);
  process.exit(ok ? 0 : 1);
}
if (args[0] === "--check") {
  const ok = verify(standardChecks(readFileSync(join(APP, "src/assets/logo-mark.svg"), "utf8")));
  process.exit(ok ? 0 : 1);
}

const lk = lockup();
const scaleLockup = (H, cx, cy) =>
  `<g transform="translate(${(cx - (lk.W * H) / 108 / 2).toFixed(2)} ${(cy - H / 2).toFixed(2)}) scale(${(H / 108).toFixed(4)})">` +
  lk.text.replace(/^<svg[^>]*>/, "").replace(/<title>.*?<\/title>/, "").replace(/<\/svg>\n$/, "") +
  `</g>`;
const atmosphere = (w, h) =>
  `<defs><radialGradient id="glow-a" cx="0.18" cy="0.1" r="0.7"><stop offset="0" stop-color="${C.ultraviolet}" stop-opacity="0.28"/>` +
  `<stop offset="1" stop-color="${C.ultraviolet}" stop-opacity="0"/></radialGradient>` +
  `<radialGradient id="glow-b" cx="0.88" cy="0.95" r="0.6"><stop offset="0" stop-color="${C.routeA1}" stop-opacity="0.16"/>` +
  `<stop offset="1" stop-color="${C.routeA1}" stop-opacity="0"/></radialGradient></defs>` +
  `<rect width="${w}" height="${h}" fill="${C.obsidian}"/><rect width="${w}" height="${h}" fill="url(#glow-a)"/>` +
  `<rect width="${w}" height="${h}" fill="url(#glow-b)"/>`;
const banner = (w, h, H) => `${svgOpen(w, h)}${atmosphere(w, h)}${scaleLockup(H, w / 2, h / 2)}</svg>\n`;

const mark = svg.mark();
const tile = svg.tile();
const manifest =
  JSON.stringify(
    {
      name: "Commuteer",
      short_name: "Commuteer",
      start_url: "/",
      scope: "/",
      display: "standalone",
      background_color: C.obsidian,
      theme_color: C.obsidian,
      icons: [
        { src: "/favicon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" },
        { src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
        { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
        { src: "/maskable-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
      ],
    },
    null,
    2,
  ) + "\n";

const out = {
  "app/src/assets/logo.svg": tile,
  "app/src/assets/logo-mark.svg": mark,
  "app/src/assets/logo-16.svg": svg.small(),
  "app/src/assets/logo-mono.svg": svg.mono(),
  "app/src/assets/logo-16-mono.svg": svg.smallMono(),
  "app/src/assets/logo-lockup.svg": lk.text,
  "app/public/favicon.svg": tile,
  "app/public/favicon.ico": ico([16, 32].map((size) => ({ size, data: png(svg.smallTile(), size) }))),
  "app/public/icon-192.png": png(tile, 192),
  "app/public/icon-512.png": png(tile, 512),
  "app/public/maskable-512.png": png(svg.bleed(), 512),
  "app/public/apple-touch-icon.png": png(svg.bleed(), 180),
  "app/public/manifest.webmanifest": manifest,
  "docs/brand/icon-512.png": png(tile, 512),
  "docs/brand/social-1280x640.png": png(banner(1280, 640, 200), 1280),
  "docs/brand/release-header.png": png(banner(1280, 320, 128), 1280),
};
const r = (p) => `app/android/app/src/main/res/${p}`;
Object.assign(out, {
  [r("drawable/ic_launcher_foreground.xml")]: android.foreground(),
  [r("drawable/ic_launcher_background.xml")]: android.background(),
  [r("drawable/ic_launcher_monochrome.xml")]: android.monochrome(),
  [r("drawable/ic_stat_commuteer.xml")]: android.stat(),
  [r("drawable/splash_icon.xml")]: android.splash(),
  [r("animator/splash_pulse.xml")]: android.pulse(),
  [r("mipmap-anydpi-v26/ic_launcher.xml")]: android.adaptive(),
  [r("mipmap-anydpi-v26/ic_launcher_round.xml")]: android.adaptive(),
  [r("values/colors.xml")]: android.colors(),
  [r("values/ic_launcher_background.xml")]: android.launcherBgColor(),
});
for (const [dpi, size] of [["mdpi", 48], ["hdpi", 72], ["xhdpi", 96], ["xxhdpi", 144], ["xxxhdpi", 192]]) {
  out[r(`mipmap-${dpi}/ic_launcher.png`)] = png(tile, size);
  out[r(`mipmap-${dpi}/ic_launcher_round.png`)] = png(svg.round(), size);
}

// Capacitor defaults and legacy splash bitmaps replaced by the files above (#314, #321).
const obsolete = [
  "drawable-v24/ic_launcher_foreground.xml",
  "drawable/splash.png",
  ...["mdpi", "hdpi", "xhdpi", "xxhdpi", "xxxhdpi"].flatMap((d) => [
    `mipmap-${d}/ic_launcher_foreground.png`,
    `drawable-port-${d}/splash.png`,
    `drawable-land-${d}/splash.png`,
  ]),
].map((p) => join(RES, p));
for (const f of obsolete.sort()) {
  if (existsSync(f)) {
    rmSync(f);
    if (readdirSync(dirname(f)).length === 0) rmSync(dirname(f), { recursive: true });
    console.log(`deleted ${relative(ROOT, f).replaceAll("\\", "/")}`);
  }
}

for (const path of Object.keys(out).sort()) {
  const file = join(ROOT, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, out[path]);
}
console.log(`wrote ${Object.keys(out).length} files`);

if (!verify(standardChecks(mark))) process.exit(1);
