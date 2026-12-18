# Feishin 音乐播放器

Feishin 是一款面向自托管 **Navidrome**、**Jellyfin** 与 **OpenSubsonic** 音乐库的现代播放器，并内置 **AI 音乐工作室**，用于生成氛围歌单、撰写唱片导赏笔记与创作歌单封面图。

## 快速上手

1. **立即体验 AI 音乐工作室** - 在欢迎页、侧边栏或应用菜单中打开 **AI Music Studio**，无需先配置音乐服务器即可策展主题歌单、生成专辑背景导赏或创作方形封面。
2. **连接你的自托管音乐服务器** - 填入 Navidrome、Jellyfin 或 OpenSubsonic 服务器地址与账号凭据，即可浏览专辑、艺术家、歌单、同步歌词并使用 Web Audio 播放音乐。

## 配置与登录说明

- **音乐库播放** 需要你自行部署并可访问的 Navidrome、Jellyfin 或 OpenSubsonic 服务器，播放器将直接连接你配置的服务器地址。
- **AI 音乐工作室** 仅在你主动触发生成时按需调用已连接的 Nimi Runtime：
  - **歌单策展与导赏 (`curator`)**：必需文本模型槽位，用于生成主题歌单、曲目思路与唱片导赏。
  - **歌单封面创作 (`artwork`)**：可选图像模型槽位，用于生成定制方形歌单封面。

## 数据与存储说明

- 服务器配置、播放器偏好与本地 AI 策展记录保存在本地浏览器存储中（`localStorage`，歌词缓存位于 IndexedDB）。
- 当你主动选择将 AI 音乐工作室内容同步到 Nimi Runtime 存储时，仅会把已保存的歌单策展、导赏文本与不含密钥的服务器书签（名称、类型与地址，绝不包含密码或会话令牌）写入 `feishin/v1/studio.json`。
- 此 Nimi 适配版本已移除上游统计脚本与外部 GitHub 自动更新检查。

## 当前限制

- 音频播放采用内置 Web / Web Audio 与 Jukebox 播放器；仅限原生桌面壳的本地 MPV 播放、系统托盘与 Discord RPC 不包含在 `managed-web` 与 `web` 版本中。
- 在浏览器环境下访问自托管服务器时，需要服务器正确配置 CORS 与 HTTPS 证书。

## 获取帮助

- Nimi 版本问题反馈：https://github.com/nimiplatform/feishin/issues
- 上游 Feishin 项目（GPL-3.0）：https://github.com/jeffvli/feishin
