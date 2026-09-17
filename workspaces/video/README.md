# Video Workspace

面向 Hypit 视频生成与修订。

- 通过仓库 `skills` 链接加载共享 Hypit、Veo 提示词与 Veo 生成技能。
- 默认系统提示以参考图驱动 Veo 3.1 Fast，并要求使用 Veo 提示词与生成技能。
- 允许基础工具、`apply_patch`、`read_image` 及 Exa 的 `web_search_exa`、`web_fetch_exa`；后者用于网络资源检索与读取。
- `.pi/disable-preset` 阻止加载默认预设。

运行：

```bash
cd ~/pi/workspaces/video
pi
```
