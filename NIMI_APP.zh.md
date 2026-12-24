# Feishin 音乐播放器

Feishin 是一款面向自托管 **Navidrome**、**Jellyfin** 与 **OpenSubsonic** 音乐库的现代桌面播放器，内置 **AI 音乐工作室**，支持氛围歌单策展、唱片导赏撰写、歌单方形封面创作，以及通过 Nimi 跨应用集成与本地 Navidrome 协同工作。

## 快速上手

1. **连接本地、局域网或远程音乐服务器** - 在添加服务器窗口中填入任意 `http://` 或 `https://` 的 Navidrome、OpenSubsonic 或 Jellyfin 地址（例如 `http://127.0.0.1:4533` 或 `http://192.168.x.x:4533`）及音乐服务器账号凭据，即可浏览专辑、艺术家、歌单、同步歌词并使用 Web Audio 播放音频。
2. **按需使用 AI 音乐工作室** - 从欢迎页、侧边栏或应用菜单打开 **AI Music Studio**，即可策展主题歌单、撰写专辑导赏、生成封面图，或通过 Nimi 集成发现本地 Navidrome 并将歌单一键写入音乐库。

## 与 Navidrome 协作的两种独立方式

Feishin 明确区分直接流媒体播放协议与 Nimi 跨应用集成调用：

1. **直接音乐服务器流媒体连接（Navidrome / OpenSubsonic / Jellyfin HTTP 与 HTTPS）**：
   - 在 Feishin **添加服务器** 界面中通过音乐服务器地址及本地服务器用户名、密码完成认证。
   - 原生桌面安装态仅向你显式保存或提交的 `http://` 与 `https://` 音乐服务器源转发请求，完整支持 `Range`（`206 Partial Content`）音频流播放、封面加载与 Web Audio 引擎，无需连接 Nimi PC。
2. **Nimi 跨应用集成（`io.github.nimiplatform.navidrome.library.v1`）**：
   - 位于 **AI Music Studio -> Local Navidrome (Nimi Integration)**，由 **Nimi Home -> Integrations** 统一授权与管控。
   - 点击 **Check Local Navidrome via Nimi** 可发现正在运行的本地 Navidrome（调用 `library.server_info` 与 `library.list_playlists`）并一键复制服务器地址用于 OpenSubsonic 配置；还可通过 `library.search` 检索本地已扫描曲目，或点击 **Save Playlist via Nimi Integration** 调用 `library.create_playlist` 将 AI 策展歌单直接保存至本地 Navidrome。

## 模型槽位与权限说明

- **音乐库播放** 仅需可访问的 Navidrome、Jellyfin 或 OpenSubsonic 服务器。
- **AI 音乐工作室** 仅在你主动触发 AI 生成或跨应用集成功能时按需请求 Nimi Runtime：
  - **歌单策展与导赏 (`curator`)**：必需文本模型槽位（`text.generate`），用于歌单策展、曲目说明与唱片导赏。
  - **歌单封面创作 (`artwork`)**：可选图像模型槽位（`image.generate`），用于生成定制方形封面。
  - **Navidrome 跨应用集成 (`integration.consume`)**：通过 Nimi Home Integrations 授权后访问 `io.github.nimiplatform.navidrome.library.v1`。

## 数据处理、存储与账户隔离说明

- 在 `app-owned-os-storage` 存储策略下，音乐服务器元数据、播放偏好、歌词缓存（`localStorage` 与 IndexedDB）、本地 AI 策展草稿以及当前激活的音乐服务器源白名单（`feishin-music-proxy-allowlist.json`）保存在当前电脑 **本地操作系统用户 / Nimi 宿主安装配置目录** 的 Electron `userData` 中，**不会**按 Nimi 账号隔离。
- 音乐服务器会话令牌及可选保存的密码均通过操作系统级 Electron `safeStorage` 加密存储（`feishin-server-credentials.enc.json`），绝不以明文写入 `localStorage` 或磁盘；当设备无法使用系统加密时，凭据仅保留在当前会话内存中，重启后需重新登录。
- 当 Nimi Runtime 会话失效（如退出、切换 Nimi 账号或 Runtime 会话重置）时，Feishin 会重置渲染窗口以清理按 Nimi 账号隔离的状态，同时在主进程中保留本机音乐服务器设置及 `safeStorage` 加密（或会话内存）音乐服务器凭据；断开音乐服务器则仅清理该服务器凭据、缓存与代理源，不影响 Nimi 会话。
- 当你在 AI 音乐工作室中主动点击 **Save to Storage** 或 **Load from Storage** 时，仅会将已保存的策展内容、导赏文本与不含密钥的服务器书签（名称、类型与地址，绝不包含密码或会话令牌）同步到当前登录 Nimi 账号的 `feishin/v1/studio.json`。
- 此 Nimi 版本已禁用上游统计脚本与外部 GitHub 自动更新检查。

## 当前限制

- 音频播放采用内置 Web / Web Audio（支持系统音频输出设备选择）、Jukebox 模式与原生局域网 DLNA 投射引擎，未内置外部本地 MPV 二进制程序、FFmpeg DLNA 变速转码与 Discord Rich Presence。

## 获取帮助

- Nimi 版本问题反馈：[Nimi Issues](https://github.com/nimiplatform/nimi/issues)
- 上游 Feishin 项目（GPL-3.0）：https://github.com/jeffvli/feishin
