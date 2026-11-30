// 从 icons/icon.svg 生成 Android 的启动图标与启动图。
// 用法：node scripts/make-android-icons.mjs
import { readFile, writeFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';

const SVG = await readFile('icons/icon.svg', 'utf8');
const RES = 'android/app/src/main/res';
const BG = '#08080a';

const DENSITIES = [
  ['mdpi', 48, 108],
  ['hdpi', 72, 162],
  ['xhdpi', 96, 216],
  ['xxhdpi', 144, 324],
  ['xxxhdpi', 192, 432]
];

// 自适应图标的前景：只留图形，去掉底，缩到安全区里
const GLYPH = SVG
  .replace(/\s*<rect[^>]*\/>/g, '')
  .replace('<svg ', '<svg ')
  .replace(
    '</defs>',
    '</defs>\n<g transform="translate(256 256) scale(0.85) translate(-256 -256)">'
  )
  .replace('</svg>', '</g>\n</svg>');

const iconBuf = await sharp(Buffer.from(SVG)).resize(512, 512).png().toBuffer();

for (const [density, legacy, foreground] of DENSITIES) {
  const dir = join(RES, `mipmap-${density}`);

  await sharp(iconBuf).resize(legacy, legacy).png().toFile(join(dir, 'ic_launcher.png'));

  const mask = Buffer.from(
    `<svg width="${legacy}" height="${legacy}"><circle cx="${legacy / 2}" cy="${legacy / 2}" r="${legacy / 2}" fill="#fff"/></svg>`
  );
  await sharp(iconBuf)
    .resize(legacy, legacy)
    .composite([{ input: mask, blend: 'dest-in' }])
    .png()
    .toFile(join(dir, 'ic_launcher_round.png'));

  await sharp(Buffer.from(GLYPH)).resize(foreground, foreground).png().toFile(
    join(dir, 'ic_launcher_foreground.png')
  );

  console.log(`mipmap-${density}: ${legacy}px / 前景 ${foreground}px`);
}

// 启动图：深色底 + 居中图标，尺寸沿用模板里各密度原有的画布
const splashFiles = (await readdir(RES, { withFileTypes: true }))
  .filter((e) => e.isDirectory() && e.name.startsWith('drawable'))
  .map((e) => join(RES, e.name, 'splash.png'));

for (const file of splashFiles) {
  let meta;
  try {
    meta = await sharp(file).metadata();
  } catch {
    continue;
  }
  const w = meta.width;
  const h = meta.height;
  const logo = Math.round(Math.min(w, h) * 0.26);
  const logoBuf = await sharp(iconBuf).resize(logo, logo).png().toBuffer();
  await sharp({ create: { width: w, height: h, channels: 4, background: BG } })
    .composite([{ input: logoBuf, gravity: 'center' }])
    .png()
    .toFile(file);
}

console.log(`启动图已重绘 ${splashFiles.length} 张`);

await writeFile(
  join(RES, 'values', 'ic_launcher_background.xml'),
  `<?xml version="1.0" encoding="utf-8"?>
<resources>
    <color name="ic_launcher_background">${BG}</color>
</resources>
`
);

console.log('自适应图标底色已改为深色');
