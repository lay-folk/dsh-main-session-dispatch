// dsh-main-session-dispatch — client 半侧：把派发创建的子会话折叠显示在父会话下面。
//
// 只使用公开的会话行 DOM 契约（data-row-key="session:<id>"）和 sheet 插槽
// （shell.overlay 挂常驻样式）。父子关系来自 host 插件保存的 links，
// 通过 connection RPC（失败时回退 loopback GET）读取。不修改 DSH 安装包。
(function (root) {
  if (!root || !root.__ModuleLoader__ || typeof root.__ModuleLoader__.load !== 'function') return;

  root.__ModuleLoader__.load({
    id: 'dsh-main-session-dispatch',
    factory: function (require) {
      var React = null;
      try { React = require('react'); } catch (e) { React = null; }
      if (!React || typeof React.createElement !== 'function') return {};
      var h = React.createElement;

      var CHANNEL = '/dsh-main-session-dispatch';
      var ENDPOINT = 'links';
      var SPAWN_CHILD_ENDPOINT = 'spawn-child';
      var UNLINK_CHILD_ENDPOINT = 'unlink-child';
      var STORAGE_KEY = 'dsh-main-session-dispatch.collapsed.v1';
      var INDENT_PX = 18;
      var SLOT_PX = 16;
      // 连接线对齐父会话标题的起点（与 DSH 侧栏 16px 状态槽 + 6px 间距一致）。
      var ELBOW_WIDTH_PX = 12;

      var CSS = [
        '[data-msp-flex]{display:flex!important;flex-direction:column!important;}',
        '[data-msp-item][data-msp-order]{order:var(--msp-order,0);}',
        '[data-row-key^="session:"][data-msp-depth]{',
        'padding-inline-start:calc(var(--dsh-sidebar-row-padding,8px) - var(--dsh-sidebar-paint-inset,0px)',
        ' + var(--dsh-workspace-indent,0px) + var(--msp-indent,0px))!important;',
        '}',
        '[data-msp-item][data-msp-hidden],[data-row-key^="session:"][data-msp-hidden]{display:none!important;}',
        '[data-msp-item][data-msp-guides]{position:relative;--msp-line-color:var(--dsw-alias-label-tertiary,rgba(128,128,128,.55));}',
        '[data-msp-item][data-msp-guides]::before{content:"";position:absolute;inset:0;pointer-events:none;',
        'opacity:.4;background:var(--msp-guides,none);}',
        '[data-msp-item][data-msp-guides]::after{content:"";position:absolute;pointer-events:none;top:0;',
        'left:var(--msp-elbow-left,0px);height:50%;width:' + ELBOW_WIDTH_PX + 'px;box-sizing:border-box;',
        'border-left:1px solid var(--msp-line-color);border-bottom:1px solid var(--msp-line-color);',
        'border-bottom-left-radius:8px;opacity:.4;}',
      ].join('');

      function TreeStyles() {
        return h('style', { 'data-dsh-main-session-dispatch': 'tree' }, CSS);
      }

      function loadCollapsed() {
        try {
          var raw = root.localStorage && root.localStorage.getItem(STORAGE_KEY);
          var parsed = raw ? JSON.parse(raw) : [];
          var set = new Set();
          if (Array.isArray(parsed)) {
            for (var i = 0; i < parsed.length; i++) {
              if (typeof parsed[i] === 'string') set.add(parsed[i]);
            }
          }
          return set;
        } catch (e) {
          return new Set();
        }
      }

      function saveCollapsed(set) {
        try {
          if (root.localStorage) root.localStorage.setItem(STORAGE_KEY, JSON.stringify(Array.from(set)));
        } catch (e) { /* 存储不可用不影响折叠 */ }
      }

      function rowId(row) {
        var key = row && row.getAttribute ? row.getAttribute('data-row-key') : '';
        return key && key.indexOf('session:') === 0 ? key.slice(8) : '';
      }

      // DSH wraps each session row in the HoverCard anchor span. That wrapper
      // is the real direct child of the session list, so it is the element
      // whose CSS `order` participates in the list flex layout.
      function itemHost(row) {
        var parent = row && row.parentElement;
        if (parent && parent.tagName === 'SPAN' && parent.childElementCount === 1) return parent;
        return row;
      }

      function linkMapFrom(raw) {
        var out = Object.create(null);
        if (!raw || typeof raw !== 'object') return out;
        var keys = Object.keys(raw);
        for (var i = 0; i < keys.length; i++) {
          var child = keys[i];
          var parent = raw[child];
          if (typeof child === 'string' && typeof parent === 'string' && child !== parent) out[child] = parent;
        }
        return out;
      }

      function makesCycle(id, parent, links, idSet) {
        var seen = Object.create(null);
        var cur = parent;
        for (var guard = 0; guard < 128; guard++) {
          if (cur === id) return true;
          if (!cur || !idSet.has(cur) || seen[cur]) return false;
          seen[cur] = true;
          cur = links[cur];
        }
        return true; // 异常长链按环处理，避免死循环
      }

      function guideX(level) {
        // 行内容起点 = row-padding + workspace-indent（border 与 padding 合起来正好是 row-padding）。
        // 父标题起点再右移 16px 状态槽与 label-gap；竖线直接落在父标题左缘。
        var base = 'calc(var(--dsh-sidebar-row-padding,12px) + var(--dsh-workspace-indent,0px)';
        var offset = (level - 1) * INDENT_PX + SLOT_PX;
        return base + ' + ' + offset + 'px + var(--dsh-sidebar-label-gap,6px))';
      }

      function buildGuideBackground(depth, ancestorGuides, hasNextSibling) {
        if (!depth) return '';
        var color = 'var(--msp-line-color)';
        var layers = [];
        for (var i = 0; i < ancestorGuides.length; i++) {
          var level = ancestorGuides[i];
          layers.push('linear-gradient(' + color + ',' + color + ') ' + guideX(level) + ' 0 / 1px 100% no-repeat');
        }
        var ownX = guideX(depth);
        // 当前行上半段竖线与圆角分支由 ::after 绘制；这里只补下半段，
        // 让竖线在同父还有下一个兄弟时继续向下延伸，且不与 ::after 重叠加深。
        if (hasNextSibling) {
          layers.push('linear-gradient(' + color + ',' + color + ') ' + ownX + ' 50% / 1px 50% no-repeat');
        }
        return layers.join(',');
      }

      function computeTree(links) {
        var rows = Array.prototype.slice.call(document.querySelectorAll('[data-row-key^="session:"]'));
        var itemById = new Map();
        var rowById = new Map();
        for (var r = 0; r < rows.length; r++) {
          var id = rowId(rows[r]);
          if (id) {
            rowById.set(id, rows[r]);
            itemById.set(id, itemHost(rows[r]));
          }
        }
        var containers = new Map();
        for (var a = 0; a < rows.length; a++) {
          var row = rows[a];
          var idA = rowId(row);
          var itemA = itemById.get(idA);
          var containerA = itemA && itemA.parentElement;
          if (!idA || !containerA) continue;
          var list = containers.get(containerA);
          if (!list) { list = []; containers.set(containerA, list); }
          list.push(idA);
        }
        var infoById = new Map();
        containers.forEach(function (ids, container) {
          var idSet = new Set(ids);
          var directParent = new Map();
          for (var i = 0; i < ids.length; i++) {
            var cid = ids[i];
            var pid = links[cid];
            if (typeof pid === 'string' && pid !== cid && idSet.has(pid) && !makesCycle(cid, pid, links, idSet)) {
              directParent.set(cid, pid);
            }
          }
          var children = new Map();
          for (var j = 0; j < ids.length; j++) {
            var childId = ids[j];
            var parentId = directParent.get(childId);
            if (parentId === undefined) continue;
            var bucket = children.get(parentId);
            if (!bucket) { bucket = []; children.set(parentId, bucket); }
            bucket.push(childId);
          }
          var depth = new Map();
          var metaById = new Map();
          var ordered = [];
          function visit(nodeId, d, guideLevels, hasNextSibling) {
            if (depth.has(nodeId)) return;
            depth.set(nodeId, d);
            ordered.push(nodeId);
            var next = children.get(nodeId) || [];
            var guides = guideLevels || [];
            metaById.set(nodeId, {
              depth: d,
              parent: directParent.get(nodeId),
              hasChildren: next.length > 0,
              ancestorGuides: guides.slice(),
              hasNextSibling: d > 0 && !!hasNextSibling,
            });
            var childGuides = guides.slice();
            if (d > 0 && hasNextSibling) childGuides.push(d);
            for (var k = 0; k < next.length; k++) visit(next[k], d + 1, childGuides, k < next.length - 1);
          }
          for (var m = 0; m < ids.length; m++) {
            if (!directParent.has(ids[m]) && !depth.has(ids[m])) visit(ids[m], 0, [], false);
          }
          for (var n = 0; n < ids.length; n++) {
            if (!depth.has(ids[n])) visit(ids[n], 0, [], false);
          }
          for (var o = 0; o < ordered.length; o++) {
            var oid = ordered[o];
            var meta = metaById.get(oid);
            var hidden = false;
            var walk = directParent.get(oid);
            var guard = 0;
            while (walk !== undefined && guard++ < 128) {
              if (collapsedSet.has(walk)) { hidden = true; break; }
              walk = directParent.get(walk);
            }
            var kids = children.get(oid);
            infoById.set(oid, {
              container: container,
              item: itemById.get(oid),
              row: rowById.get(oid),
              depth: depth.get(oid) || 0,
              order: 1000 + o,
              parent: meta ? meta.parent : directParent.get(oid),
              hasChildren: meta ? meta.hasChildren : !!(kids && kids.length),
              hiddenAncestor: hidden,
              ancestorGuides: meta ? meta.ancestorGuides : [],
              hasNextSibling: meta ? meta.hasNextSibling : false,
            });
          }
        });
        return { rows: rows, containers: containers, infoById: infoById };
      }

      var state = {
        links: Object.create(null),
        blank: null,
        detached: new Set(),
        collapsed: loadCollapsed(),
        timer: 0,
        disposed: false,
        observer: null,
        interval: 0,
        rpc: null,
        fetchFn: null,
        ctx: null,
      };
      var collapsedSet = state.collapsed;

      function schedule(delay) {
        if (state.disposed) return;
        if (state.timer) clearTimeout(state.timer);
        state.timer = setTimeout(function () {
          state.timer = 0;
          paint();
        }, delay === undefined ? 30 : delay);
      }

      function paint() {
        if (state.disposed || !document.body) return;
        var observer = state.observer;
        if (observer) observer.disconnect();
        try {
          var tree = computeTree(state.links);
          for (var i = 0; i < tree.rows.length; i++) {
            var row = tree.rows[i];
            var id = rowId(row);
            var info = tree.infoById.get(id);
            if (!info) {
              clearRow(row);
              continue;
            }
            var item = info.item || itemHost(row);
            item.setAttribute('data-msp-item', '');
            item.setAttribute('data-msp-order', '');
            item.style.setProperty('--msp-order', String(info.order));
            if (info.depth > 0) {
              row.setAttribute('data-msp-depth', String(info.depth));
              row.setAttribute('data-msp-parent', String(info.parent));
              row.style.setProperty('--msp-indent', (info.depth * INDENT_PX) + 'px');
              item.setAttribute('data-msp-guides', '');
              item.style.setProperty('--msp-guides', buildGuideBackground(info.depth, info.ancestorGuides, info.hasNextSibling));
              item.style.setProperty('--msp-elbow-left', guideX(info.depth));
            } else {
              row.removeAttribute('data-msp-depth');
              row.removeAttribute('data-msp-parent');
              row.style.removeProperty('--msp-indent');
              item.removeAttribute('data-msp-guides');
              item.style.removeProperty('--msp-guides');
              item.style.removeProperty('--msp-elbow-left');
            }
            if (info.hasChildren) {
              row.setAttribute('data-msp-parent-of', '');
              row.setAttribute('aria-expanded', collapsedSet.has(id) ? 'false' : 'true');
            } else {
              row.removeAttribute('data-msp-parent-of');
              row.removeAttribute('aria-expanded');
            }
            if (info.hiddenAncestor) item.setAttribute('data-msp-hidden', '');
            else item.removeAttribute('data-msp-hidden');
          }
          tree.containers.forEach(function (ids, container) {
            var nested = false;
            for (var k = 0; k < ids.length; k++) {
              var infoK = tree.infoById.get(ids[k]);
              if (infoK && infoK.depth > 0) { nested = true; break; }
            }
            if (nested) {
              container.setAttribute('data-msp-flex', '');
              var children = Array.prototype.slice.call(container.children || []);
              var seenSessionRow = false;
              for (var c = 0; c < children.length; c++) {
                var childEl = children[c];
                var childKey = childEl.getAttribute ? (childEl.getAttribute('data-row-key') || '') : '';
                var isSessionRow = childKey.indexOf('session:') === 0 || !!childEl.hasAttribute('data-msp-item');
                if (isSessionRow) {
                  seenSessionRow = true;
                  continue;
                }
                if (seenSessionRow) {
                  childEl.setAttribute('data-msp-extra-order', '');
                  childEl.style.order = String(100000 + c);
                } else {
                  childEl.removeAttribute('data-msp-extra-order');
                  childEl.style.removeProperty('order');
                }
              }
            } else {
              container.removeAttribute('data-msp-flex');
              var leftover = container.querySelectorAll ? container.querySelectorAll(':scope > [data-msp-extra-order]') : [];
              for (var e = 0; e < leftover.length; e++) {
                leftover[e].removeAttribute('data-msp-extra-order');
                leftover[e].style.removeProperty('order');
              }
            }
          });
        } finally {
          if (state.observer && !state.disposed) {
            state.observer.observe(document.body, { childList: true, subtree: true });
          }
        }
      }

      function clearRow(row) {
        var item = itemHost(row);
        item.removeAttribute('data-msp-item');
        item.removeAttribute('data-msp-order');
        item.removeAttribute('data-msp-hidden');
        item.removeAttribute('data-msp-guides');
        item.style.removeProperty('--msp-order');
        item.style.removeProperty('--msp-guides');
        item.style.removeProperty('--msp-elbow-left');
        row.removeAttribute('data-msp-order');
        row.removeAttribute('data-msp-depth');
        row.removeAttribute('data-msp-parent');
        row.removeAttribute('data-msp-parent-of');
        row.removeAttribute('aria-expanded');
        row.removeAttribute('data-msp-hidden');
        row.style.removeProperty('--msp-order');
        row.style.removeProperty('--msp-indent');
      }

      function applyLinks(raw, rawBlank) {
        var next = linkMapFrom(raw);
        if (Array.isArray(rawBlank)) {
          var blank = new Set();
          for (var b = 0; b < rawBlank.length; b++) {
            if (typeof rawBlank[b] === 'string') blank.add(rawBlank[b]);
          }
          state.blank = blank;
        }
        // 已发出解除请求的空白子会话在 host 确认前先在本地隐藏，避免仍被画成子级；
        // host 已移除链接、或会话已经不再是空白（用户开始对话）时停止抑制。
        state.detached.forEach(function (id) {
          if (!(id in next)) {
            state.detached.delete(id);
            return;
          }
          if (state.blank && !state.blank.has(id)) {
            state.detached.delete(id);
            return;
          }
          delete next[id];
        });
        var changed = Object.keys(next).length !== Object.keys(state.links).length;
        if (!changed) {
          var keys = Object.keys(next);
          for (var i = 0; i < keys.length; i++) {
            if (state.links[keys[i]] !== next[keys[i]]) { changed = true; break; }
          }
        }
        if (changed) {
          state.links = next;
          schedule(0);
        }
      }

      function refreshLinks() {
        if (state.disposed) return;
        if (state.ctx && state.detached.size > 0) retryDetachedUnlinks(state.ctx);
        function viaHttp() {
          if (state.disposed || !state.fetchFn) return;
          try {
            Promise.resolve(state.fetchFn()).then(function (res) {
              if (!res || !res.ok) return null;
              return res.json();
            }).then(function (data) {
              if (data && data.links) applyLinks(data.links, data.blank);
            }).catch(function () { /* 静默 */ });
          } catch (e) { /* 忽略 */ }
        }
        try {
          if (state.rpc) {
            Promise.resolve(state.rpc()).then(function (result) {
              if (result && result.ok) {
                var value = result.value || {};
                applyLinks(value.links, value.blank);
                return;
              }
              viaHttp();
            }).catch(function () { viaHttp(); });
            return;
          }
        } catch (e) { /* 回退 GET */ }
        viaHttp();
      }

      function service(ctx, key) {
        try {
          if (ctx[key]) return ctx[key];
          if (typeof ctx.get === 'function') return ctx.get(key);
        } catch (e) { /* 服务不可用 */ }
        return null;
      }

      function requestUnlink(ctx, childId) {
        var connection = service(ctx, 'connection');
        if (!connection || !connection.rpc || typeof connection.rpc.call !== 'function') {
          return Promise.resolve(false);
        }
        try {
          return Promise.resolve(connection.rpc.call(CHANNEL, UNLINK_CHILD_ENDPOINT, { sessionId: childId }))
            .then(function (result) {
              return !!(result && result.ok && result.value && result.value.removed);
            })
            .catch(function () { return false; });
        } catch (e) {
          return Promise.resolve(false);
        }
      }

      function retryDetachedUnlinks(ctx) {
        state.detached.forEach(function (id) {
          requestUnlink(ctx, id);
        });
      }

      // DSH 的“新会话/工作区 +”会复用工作区里第一个空白会话。若复用的是本插件刚
      // “新开子会话”创建的空白会话，先解除它的临时父子关系，避免新会话默认缩进到旧父级下。
      function dissolveBlankLinkedChildren(ctx) {
        if (!state.blank) return 0;
        var candidates = [];
        Object.keys(state.links).forEach(function (id) {
          if (state.blank.has(id) && !state.detached.has(id)) candidates.push(id);
        });
        for (var i = 0; i < candidates.length; i++) {
          var id = candidates[i];
          delete state.links[id];
          state.detached.add(id);
          requestUnlink(ctx, id);
        }
        if (candidates.length > 0) schedule(0);
        return candidates.length;
      }

      function installNativeNewSessionGuard(ctx) {
        var ws = service(ctx, 'uiWorkspace');
        if (!ws || typeof ws.startSession !== 'function') return;
        var original = ws.startSession;
        function guardedStartSession() {
          dissolveBlankLinkedChildren(ctx);
          return original.apply(this, arguments);
        }
        try { ws.startSession = guardedStartSession; } catch (e) { return; }
        if (ws.startSession !== guardedStartSession) return;
        ctx.effect(function () {
          return function () {
            if (ws.startSession === guardedStartSession) {
              try { ws.startSession = original; } catch (e) { /* 恢复失败不影响页面 */ }
            }
          };
        }, 'dsh-main-session-dispatch: native new-session guard');
      }

      function createLinkedChild(ctx, parentSessionId) {
        var connection = service(ctx, 'connection');
        if (!connection || !connection.rpc || typeof connection.rpc.call !== 'function') {
          return Promise.reject(new Error('无法连接 DSH 主进程'));
        }
        return Promise.resolve(connection.rpc.call(CHANNEL, SPAWN_CHILD_ENDPOINT, { parentSessionId: parentSessionId }))
          .then(function (result) {
            if (!result || !result.ok) {
              var reason = result && result.error && result.error.message ? result.error.message : '创建子会话失败';
              throw new Error(reason);
            }
            var sessionId = result.value && result.value.sessionId;
            if (typeof sessionId !== 'string' || sessionId === '') throw new Error('创建子会话失败：未返回会话 ID');
            return sessionId;
          });
      }

      function openSessionWhenReady(ctx, sessionId) {
        var ws = service(ctx, 'uiWorkspace');
        if (!ws || typeof ws.openSession !== 'function') return Promise.reject(new Error('当前页面无法打开新会话'));
        var attempt = 0;
        function tryOpen() {
          try {
            ws.openSession(sessionId);
            return Promise.resolve();
          } catch (error) {
            attempt += 1;
            if (attempt >= 12) return Promise.reject(error);
            return new Promise(function (resolve) { setTimeout(resolve, 100); }).then(tryOpen);
          }
        }
        return tryOpen();
      }

      function installContextMenu(ctx) {
        var menus = service(ctx, 'contextMenus');
        if (!menus || typeof menus.register !== 'function') return;
        ctx.effect(function () {
          return menus.register({
            id: 'dsh-main-session-dispatch.session-menu',
            target: 'session',
            order: 20,
            resolve: function (target) {
              var parentSessionId = target && typeof target.sessionId === 'string' ? target.sessionId : '';
              if (!parentSessionId) return [];
              return [{
                id: 'new-child-session',
                label: '新开子会话',
                failureLabel: '新建子会话失败',
                run: function () {
                  return createLinkedChild(ctx, parentSessionId).then(function (sessionId) {
                    state.links[sessionId] = parentSessionId;
                    if (!state.blank) state.blank = new Set();
                    state.blank.add(sessionId);
                    if (state.collapsed.has(parentSessionId)) {
                      state.collapsed.delete(parentSessionId);
                      saveCollapsed(state.collapsed);
                    }
                    schedule(0);
                    return openSessionWhenReady(ctx, sessionId);
                  });
                },
              }];
            },
          });
        }, 'dsh-main-session-dispatch: session context menu');
      }

      function installTree(ctx) {
        state.ctx = ctx;
        state.fetchFn = function () {
          return root.fetch(CHANNEL + '/' + ENDPOINT, { credentials: 'same-origin', cache: 'no-store' });
        };
        try {
          var connection = ctx.connection || (typeof ctx.get === 'function' ? ctx.get('connection') : null);
          if (connection && connection.rpc && typeof connection.rpc.call === 'function') {
            state.rpc = function () { return connection.rpc.call(CHANNEL, ENDPOINT, {}); };
          }
        } catch (e) { /* 保留 GET 回退 */ }

        // 父会话行本身就是折叠开关：去掉占位的三角后，点击已选中的父行
        // 直接折叠/展开它的子会话。行内按钮/菜单等交互区不触发折叠，
        // 未选中的父行保持默认的“打开会话”行为。
        function onRowClick(event) {
          if (event.defaultPrevented) return;
          if (event.button !== undefined && event.button !== 0) return;
          if (event.detail > 1) return;
          var target = event.target;
          if (!target || !target.closest) return;
          if (target.closest('button, a, input, textarea, select, [role="button"], [contenteditable="true"], [class*="rowActions"]')) return;
          var row = target.closest('[data-row-key^="session:"]');
          if (!row) return;
          if (!row.hasAttribute('data-msp-parent-of')) return;
          if (row.getAttribute('aria-selected') !== 'true') return;
          var id = rowId(row);
          if (!id) return;
          event.preventDefault();
          event.stopPropagation();
          if (event.stopImmediatePropagation) event.stopImmediatePropagation();
          if (state.collapsed.has(id)) state.collapsed.delete(id);
          else state.collapsed.add(id);
          saveCollapsed(state.collapsed);
          paint();
        }
        document.addEventListener('click', onRowClick, true);

        function onNativeNewSessionClick(event) {
          if (event.defaultPrevented) return;
          if (event.button !== undefined && event.button !== 0) return;
          var target = event.target;
          if (!target || !target.closest) return;
          var button = target.closest('button,[role="button"]');
          if (!button) return;
          var aria = button.getAttribute ? (button.getAttribute('aria-label') || '') : '';
          if (/(新建会话|新会话|new session|new chat)/i.test(aria)) dissolveBlankLinkedChildren(ctx);
        }
        function onNativeNewSessionKey(event) {
          if (event.defaultPrevented) return;
          if (!(event.ctrlKey || event.metaKey) || !event.altKey) return;
          if (String(event.key || '').toLowerCase() !== 'n') return;
          dissolveBlankLinkedChildren(ctx);
        }
        document.addEventListener('click', onNativeNewSessionClick, true);
        document.addEventListener('keydown', onNativeNewSessionKey, true);

        ctx.effect(function () {
          state.disposed = false;
          state.observer = new MutationObserver(function () { schedule(30); });
          state.observer.observe(document.body, { childList: true, subtree: true });
          state.interval = setInterval(refreshLinks, 2000);
          refreshLinks();
          schedule(0);
          return function () {
            state.disposed = true;
            if (state.timer) { clearTimeout(state.timer); state.timer = 0; }
            if (state.interval) { clearInterval(state.interval); state.interval = 0; }
            if (state.observer) { state.observer.disconnect(); state.observer = null; }
            document.removeEventListener('click', onRowClick, true);
            document.removeEventListener('click', onNativeNewSessionClick, true);
            document.removeEventListener('keydown', onNativeNewSessionKey, true);
          };
        }, 'dsh-main-session-dispatch: sidebar tree');
      }

      function installStyles(ctx) {
        if (!ctx.slots || typeof ctx.slots.inject !== 'function') return;
        ctx.slots.inject('shell.overlay', function () {
          return ctx.slots.register(
            { name: 'shell.overlay', id: 'dsh-main-session-dispatch.tree-styles' },
            TreeStyles,
          );
        });
      }

      var plugin = {
        inject: ['slots', 'connection', 'contextMenus', 'uiWorkspace'],
        apply: function (ctx) {
          installStyles(ctx);
          installTree(ctx);
          installContextMenu(ctx);
          installNativeNewSessionGuard(ctx);
        },
      };
      if (root.__MSP_TEST__) {
        plugin.__test = {
          state: state,
          applyLinks: applyLinks,
          dissolveBlankLinkedChildren: dissolveBlankLinkedChildren,
          requestUnlink: requestUnlink,
          retryDetachedUnlinks: retryDetachedUnlinks,
          installContextMenu: installContextMenu,
          installNativeNewSessionGuard: installNativeNewSessionGuard,
        };
      }
      return plugin;
    },
  });
})(typeof window === 'undefined' ? undefined : window);
