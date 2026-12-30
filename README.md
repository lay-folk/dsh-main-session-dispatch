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

启用新版本需要重启 DSH，让 host 插件挂载 `/dsh-main-session-dispatch/links`、`/spawn-child` 路由并加载更新后的客户端模块。
