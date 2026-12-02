# X 视频保存 · 手机端

粘贴一条 X（Twitter）链接，把**原画质视频、真 GIF、原图和整条文案**存进手机，没网也能看。

这是 [`MYY114/x-post-archiver`](https://github.com/MYY114/x-post-archiver) 的手机端外壳。抓取和渲染仍然由那个仓库的 GitHub Actions 完成——手机上不用装 Chrome、不用挂代理，只要点一下，云端渲染好再把结果拉回来。

## 用起来是什么样

1. 粘贴推文链接（`x.com/用户名/status/123` 或 `x.com/i/status/123` 都行），或从别的 App 直接分享过来。
2. App 触发云端任务，首页任务卡片按四步走：提交保存任务 → 解析推文和视频 → 下载原片和图片 → 存进手机，通常 1~3 分钟。
3. 完成后自动切到「资料库」，点开就能离线看，视频/GIF/原图都能再存到系统相册。

存档留在 `indexedDB` 里，不上传任何地方。

## 手机上安装

**Android：装安装包（推荐）**

下载 [x-archive.apk](https://github.com/MYY114/x-post-archiver-mobile/releases/latest/download/x-archive.apk)，在手机上打开安装（需要允许「安装未知来源应用」）。这是用 Capacitor 包的原生壳，网页资源全部打进包里，装好后图标、启动图、状态栏都是自己的，断网也能开。

**iPhone：添加到主屏幕**

Safari 打开 https://myy114.github.io/x-post-archiver-mobile/ ，分享 → 「添加到主屏幕」。

**Android：不想装包也可以**

Chrome 打开同一个地址，菜单 → 「安装应用」，效果一样，还能用系统分享面板投递链接。

首次打开需要联网加载一次外壳，之后离线也能启动。

视频按 X 提供的最高清晰度原样保存（常见为 1080p MP4，不转码、不压缩）；动图存成真正的 `.gif`，自动循环。图片保存的是原图尺寸，图片查看器里有「保存原图」，详情页里还能「保存视频到手机」。


## 部署自己的

1. Fork 或新建一个**公开**仓库，把本目录的文件推上去（`index.html`、`app.css`、`app.js`、`sw.js`、`manifest.webmanifest`、`icons/`）。
2. 仓库 Settings → Pages → Source 选 `Deploy from a branch`，分支 `main`、目录 `/`。
3. 打开 `https://<你的用户名>.github.io/<仓库名>/`。
4. 进 App 的「设置」填三样：
   - **GitHub Token**：Fine-grained token，只授权给存档仓库，权限给 `Actions: Read and write` + `Contents: Read and write`。
   - **仓库**：`用户名/仓库名`，例如 `MYY114/x-post-archiver`。
   - 工作流文件名 `archive.yml`、分支 `main`（默认就是这两个）。
   点「测试连接」，显示绿色就对了。

Token 只存在本机 `localStorage`，只会发给 `api.github.com`。

## 前置条件

存档仓库需要已经具备这两个东西（本仓库对应的服务端改动）：

- `.github/workflows/archive.yml`：支持 `workflow_dispatch`，输入 `url`。
- `tools/make_mobile.py`：渲染完成后额外生成 `post.json` 和 `mobile/` 里的压缩图片，手机端先读这份几 KB 的清单，图片按张下载。

没有 `post.json` 的老存档也能打开——App 会退回解析整页 `post.html`，只是慢一些。

## 目录

```
index.html                 界面骨架
app.css                    样式（深色、移动优先）
app.js                     全部逻辑：IndexedDB、GitHub API、解析、界面
sw.js                      Service Worker：外壳缓存 + 系统分享入口（仅网页版）
manifest.webmanifest       PWA 清单
icons/                     图标
scripts/build-www.mjs      把网页资源收进 www/ 给 Capacitor 打包
scripts/make-android-icons.mjs  从 icon.svg 生成安卓图标与启动图
android/                   Capacitor 生成的原生工程（可直接用 Android Studio 打开）
.github/workflows/android.yml   云端出 APK
```

无构建、无依赖、无框架，改完直接刷新。

## 自己出安装包

推一个 `v*` 开头的 tag（或在 Actions 里手动跑 `android` 工作流），云端会编译出 APK 挂到 Release：

```bash
git tag v1.1.0 && git push origin v1.1.0
```

签名用仓库 Secrets 里的 `ANDROID_KEYSTORE_BASE64`、`ANDROID_KEYSTORE_PASSWORD`、`ANDROID_KEY_ALIAS`、`ANDROID_KEY_PASSWORD`。没有这几个 Secret 时会退化成调试包（每次签名不同，不能覆盖升级）。密钥文件不要进仓库，`android/keystore/` 已在 `.gitignore` 里。

## 几个实现上的取舍

- **不吃整页**：一条推文的离线页有 8 MB 左右（图片全 base64 内嵌），手机网络下经常下到一半断掉。所以默认只取 `post.json`（约 20 KB）+ 逐张图片，图片失败可以单张重试。
- **网页存档和 PDF 懒加载**：点「打开网页存档」才下载完整 HTML，下完缓存在本机；PDF 走系统分享面板保存。
- **跨域直取**：`api.github.com` 的 raw 内容带 `Access-Control-Allow-Origin: *`，纯前端就能读，不需要后端代理。

## 已知限制

- 需要能访问 `api.github.com`。网络不通时任务会停在「派发任务」并给出 Actions 日志链接。
- X 偶尔会拦截云端抓取，任务会失败，重试一次通常就好。
- 单条推文最多取 12 张图。
