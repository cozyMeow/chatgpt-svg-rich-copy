# ChatGPT 富文本与 SVG 图表增强复制 (PicGo 图床版)

解决 ChatGPT 新版（DIL / 交互式 UI）点击原生复制时丢失 SVG 架构图、流程图、Canvas 图表及外链图片失效的问题。

## 核心功能

- **一键复制全部对话为 Obsidian Markdown（右上角悬浮按钮 / 油猴菜单）**：
  - 按页面顺序完整提取 User 提问与 ChatGPT 回答（同时兼容新版 DIL 与经典 DOM 结构），自动附带标题与来源链接，用 `---` 分隔每轮对话；
  - 对话内所有 SVG / Canvas 图表与外链图片均自动转存本机 PicGo 图床，实时显示处理进度。
- **单条回答一键复制 Obsidian 纯净 Markdown（直传 PicGo 图床）**：
  - 自动识别 ChatGPT 新版 DIL `<img data-d-component="svg">`、内联 `<svg>` 与 `<canvas>`，以 2x 高清白底深字渲染为 PNG；
  - 自动抓取回答中的外链图片（如 OpenAI 临时签名图）并转存图床；
  - 通过 `GM_xmlhttpRequest` 直连本机 **PicGo 3.x**（`http://127.0.0.1:36677/upload`），将回答转为零 Base64 的轻量 Markdown（`![](https://...)`），粘贴到 Obsidian 秒开不卡。
- **10 MB SHA-256 持久化去重缓存（LRU）**：
  - 按图片内容 / SVG 源码 SHA-256 哈希持久化缓存已上传链接，刷新页面或重复复制零重复上传；
  - 油猴菜单支持随时查看/清空缓存及自定义 PicGo 上传地址。
- **多场景支持**：
  - **富文本复制**：适配飞书、Word、Notion（优先使用图床短链，PicGo 未启动时自动降级为内联 PNG）；
  - **单图悬浮工具条**：支持单图上传 PicGo、复制 PNG 图片、下载 PNG、复制 SVG 源码；
  - **导出离线 HTML**：一键下载自包含 HTML 文件。

## 安装方式

1. 安装 [Tampermonkey](https://www.tampermonkey.net/) 浏览器扩展；
2. 点击直接安装：[chatgpt-svg-rich-copy.user.js](https://raw.githubusercontent.com/cozyMeow/chatgpt-svg-rich-copy/main/chatgpt-svg-rich-copy.user.js)（或从 GreasyFork 安装）；
3. 如需自动上传图床，请保持本机 **PicGo（v2.4+ / v3.x）** 在后台运行并开启 Server（默认 `http://127.0.0.1:36677/upload`）。

## License

MIT © Henry