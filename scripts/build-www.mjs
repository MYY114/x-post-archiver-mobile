// 把仓库根目录下的网页资源收进 www/，给 Capacitor 打包用。
// 根目录本身仍然是给 GitHub Pages 用的静态站点，两边共用同一份源码。
import { cp, mkdir, rm } from 'node:fs/promises';

const FILES = ['index.html', 'app.css', 'app.js', 'manifest.webmanifest', 'icons'];
const OUT = 'www';

await rm(OUT, { recursive: true, force: true });
await mkdir(OUT, { recursive: true });

for (const f of FILES) {
  await cp(f, `${OUT}/${f}`, { recursive: true });
}

console.log(`www/ 已生成：${FILES.join('、')}`);
