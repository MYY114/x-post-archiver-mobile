# X 存档 · 手机端

把一条 X（Twitter）推文变成手机里的离线存档：正文、配图、原帖网页、PDF，全部存在本机，没网也能翻。

这是 [`MYY114/x-post-archiver`](https://github.com/MYY114/x-post-archiver) 的手机端外壳。抓取和渲染仍然由那个仓库的 GitHub Actions 完成——手机上不用装 Chrome、不用挂代理，只要点一下，云端渲染好再把结果拉回来。

## 用起来是什么样

1. 粘贴推文链接（`x.com/用户名/status/123` 或 `x.com/i/status/123` 都行），或从别的 App 直接分享过来。
2. App 触发云端任务，首页任务卡片按四步走：派发任务 → 云端渲染 → 下载内容 → 存入手机，通常 1~3 分钟。
3. 完成后自动进入详情页，之后完全离线可看。

存档留在 `indexedDB` 里，不上传任何地方。

## 手机上安装

用手机浏览器打开部署地址：

- **Android / Chrome**：菜单 → 「安装应用」或「添加到主屏幕」，之后就是独立窗口的 App，还能在系统分享面板里直接选它。
- **iOS / Safari**：分享 → 「添加到主屏幕」。

首次打开需要联网加载一次外壳，之后离线也能启动。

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
sw.js                      Service Worker：外壳缓存 + 系统分享入口
manifest.webmanifest       PWA 清单
icons/                     图标
```

无构建、无依赖、无框架，改完直接刷新。

## 几个实现上的取舍

- **不吃整页**：一条推文的离线页有 8 MB 左右（图片全 base64 内嵌），手机网络下经常下到一半断掉。所以默认只取 `post.json`（约 20 KB）+ 逐张图片，图片失败可以单张重试。
- **网页存档和 PDF 懒加载**：点「打开网页存档」才下载完整 HTML，下完缓存在本机；PDF 走系统分享面板保存。
- **跨域直取**：`api.github.com` 的 raw 内容带 `Access-Control-Allow-Origin: *`，纯前端就能读，不需要后端代理。

## 已知限制

- 需要能访问 `api.github.com`。网络不通时任务会停在「派发任务」并给出 Actions 日志链接。
- X 偶尔会拦截云端抓取，任务会失败，重试一次通常就好。
- 单条推文最多取 12 张图。
