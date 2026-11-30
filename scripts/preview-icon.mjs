import sharp from 'sharp';

const S = 432;
const fg = 'android/app/src/main/res/mipmap-xxxhdpi/ic_launcher_foreground.png';
const mask = Buffer.from(
  `<svg width="${S}" height="${S}"><circle cx="${S / 2}" cy="${S / 2}" r="${S / 2}" fill="#fff"/></svg>`
);
const bg = await sharp({ create: { width: S, height: S, channels: 4, background: '#08080a' } })
  .png()
  .toBuffer();
const icon = await sharp(bg)
  .composite([{ input: fg }, { input: mask, blend: 'dest-in' }])
  .png()
  .toBuffer();
await sharp({ create: { width: S, height: S, channels: 4, background: '#3a3a42' } })
  .composite([{ input: icon }])
  .png()
  .toFile('android/preview-round.png');
console.log('preview ok');
