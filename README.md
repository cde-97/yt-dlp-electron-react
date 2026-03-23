# yt-dlp Electron React

基于 Electron + React + Vite 的 yt-dlp 可视化原型。

## 当前能力

- 输入 URL 启动下载任务
- 支持视频模式 / 仅音频模式（mp3）
- 实时显示进度和命令行日志
- 支持手动停止任务
- 支持目录选择器
- 支持 `yt-dlp -F` 拉取格式并选择格式代码
- 支持下载队列（自动串行执行）
- 支持历史记录本地持久化

## 目录结构

```text
yt-dlp-electron-react/
  electron/
    main.js          # Electron 主进程
    preload.js       # 安全桥接层
    ytdlpService.js  # yt-dlp 子进程调用和输出解析
  src/
    App.jsx          # 可视化页面
    index.css        # 页面样式
```

## 开发启动

```bash
npm install
npm run dev
```

现在项目已改为**内置集成模式**：

- 首次启动时会自动下载 `yt-dlp` 到 Electron 用户数据目录（`userData/bin`）
- 后续直接使用本地二进制，不依赖系统全局 `PATH`
- 若首次下载失败，请检查网络或代理后重试

## 说明

- 当前是 MVP 原型，后续可继续扩展：
  - 任务队列
  - 历史记录
  - cookie/代理配置
  - 内置 yt-dlp 与 ffmpeg 路径管理
