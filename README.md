# dsh-main-session-dispatch

让 DSH 主会话派发任务到其他普通主会话（独立侧栏会话，非 subagent），并把结果汇报回派发者。

## 工具

- `main_session_spawn`：创建并发送首个任务，可同步等待或后台回调
- `main_session_send`：给已派发会话继续发指令
- `main_session_wait`：等待指定会话完成
- `main_session_cancel`：取消指定会话当前回合
- `main_session_list`：列出插件跟踪的派发任务

## 侧栏树

0.2.0 起，派发关系保存在 `DSH_HOME/storages/main-session-dispatch/links.json`。客户端半侧（`client/client.js`）会在侧栏把子会话缩进显示在父会话下面，并绘制对齐父标题、圆角收尾的竖向/横向连接线（多级嵌套与同父多子均支持）；点击当前选中的父会话行即可折叠/展开它的子会话（不插入额外按钮或图标），折叠状态保存在浏览器 localStorage。实现不修改 DSH 安装包。

## 会话右键菜单

0.3.0 起，在任意会话的右键菜单中提供「新开子会话」：host 通过 `sessionController.create` 在同一工作区创建一个新的空白普通主会话，记录父子关系后由客户端打开它。新会话自动出现在父会话下方的树形分支中。

DSH 原生的「新会话」/工作区「+」/快捷键会复用同一工作区里第一个空白会话。0.3.1 起修复了「新开子会话」的空白会话被原生新建会话复用后仍缩进在旧父级下的问题：

- 触发原生新建会话时，客户端会先解除尚未开始对话（`blank: true`）的派生会话的临时父子关系，并对本地树做乐观隐藏；已发出首条消息的真实子会话不受影响。
- host 的 `unlink-child` 只允许解除 `blank: true` 的父子链接；`/links`（GET 与 RPC）返回 `{ links, blank }`，其中 `blank` 是仍为空白的已链接会话 ID 列表。
- 插件启动/首次读取 links 时，会清理上次进程遗留的空白子会话链接，避免升级重启后旧缩进残留。

## 测试

```bash
npm test
```

测试使用 Node 内置 `node:test`，覆盖 host 的链接/解除/启动清理/非空白保护，以及客户端本地隐藏、重试、`uiWorkspace.startSession` 拦截与右键菜单竞态。

启用新版本需要重启 DSH，让 host 插件挂载 `/dsh-main-session-dispatch/links`、`/spawn-child` 路由（RPC 方法 `unlink-child`）并加载更新后的客户端模块。
