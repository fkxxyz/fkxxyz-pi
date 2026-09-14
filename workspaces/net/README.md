# Net Workspace

仅用于 Exa 网页搜索与内容读取。

- `.pi/disable-preset` 阻止加载默认预设。
- `.pi/settings.json` 只加载 Exa MCP、英文网络研究提示词和 Exa 工具白名单策略。
- 仅 `web_search_exa` 与 `web_fetch_exa` 处于活动状态；任何其他工具调用都会被拒绝。
- 每回合系统提示词替换为网络研究提示词，不保留默认、上下文、技能或追加提示词。

运行：

```bash
cd ~/pi/workspaces/net
pi
```
