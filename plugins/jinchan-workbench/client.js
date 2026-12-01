window.__ModuleLoader__.load({
  id: 'jinchan-workbench',
  factory: require => {
    const { createElement: h, useEffect, useState, useSyncExternalStore } = require('react');
    const { resolveSlotLabel } = require('@deepseek-ai/dsh-client-ui-slots/client');
    const storageKey = 'jinchan.workbench.navigation.v1';
    const pluginsPanelId = 'jinchan-plugins';
    const featureDescriptions = {
      general: '日常问答、信息整理与思路分析，帮你把问题想清楚，把计划理顺。',
      writing: '起草、改写与润色文案，根据受众、渠道和语气，打磨你的表达。',
    };
    const paths = {
      chat: ['M21 11.5a8.5 8.5 0 0 1-8.5 8.5H4l-2 2V11.5a9.5 9.5 0 1 1 19 0Z', 'M7 9h9M7 13h6'],
      pen: ['m15 4 5 5M4 20l4-1L20 7a2.8 2.8 0 0 0-4-4L4 15Z', 'M13 20h7'],
      plus: ['M12 5v14M5 12h14'],
      panel: ['M4 4h16v16H4zM9 4v16'],
      settings: ['M4 6h16M4 12h16M4 18h16', 'M8 4v4M16 10v4M10 16v4'],
      back: ['m10 5-7 7 7 7M3 12h18'],
      chevron: ['m9 5 7 7-7 7'],
      clock: ['M12 8v5l3 2', 'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0'],
      grid: ['M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z'],
      search: ['M16 16l5 5', 'M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0'],
    };
    const Icon = ({ name, size = 18 }) => h('svg', {
      width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
      stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
    }, (paths[name] || paths.chat).map((d, i) => h('path', { d, key: i })));
    function readNavigation() {
      try { return JSON.parse(localStorage.getItem(storageKey)) || {}; } catch { return {}; }
    }
    function apply(ctx) {
      const saved = readNavigation();
      let state = {
        features: [], panels: [], phase: 'loading', error: '', busy: false,
        selected: typeof saved.selected === 'string' ? saved.selected : 'general',
        mode: saved.mode === 'management' ? 'management' : 'features',
        panel: typeof saved.panel === 'string' ? saved.panel : pluginsPanelId,
        last: saved.last && typeof saved.last === 'object' ? saved.last : {},
      };
      const listeners = new Set();
      let sequence = 0, started = false, disposed = false, initializationQueued = false, selectionQueued = false;
      const pendingBlanks = new Map();
      const store = {
        getSnapshot: () => state,
        subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); },
      };
      function update(next, persist = false) {
        if (disposed) return;
        state = { ...state, ...next };
        if (persist) {
          try { localStorage.setItem(storageKey, JSON.stringify({ selected: state.selected, mode: state.mode, panel: state.panel, last: state.last })); } catch {}
        }
        listeners.forEach(listener => listener());
      }
      const findFeature = row => state.features.find(feature => feature.cwd === row?.cwd
        && row.projectionValues?.agentPreset === feature.preset && !row.parentId && row.origin !== 'subagent');
      function rowsFor(feature) {
        const list = ctx.sessions.list.getSnapshot();
        const archived = ctx.workspaces.list.getSnapshot().archivedSessionIds;
        return list.ids.map(id => list.byId[id]).filter(row =>
          row && findFeature(row)?.id === feature.id && !archived.includes(row.id)
        ).sort((a, b) => b.updatedAt - a.updatedAt);
      }
      async function blankFor(feature) {
        if (!pendingBlanks.has(feature.id)) {
          const task = ctx.uiWorkspace.connectWorkspace(feature.workspaceId, { agentPreset: feature.preset });
          pendingBlanks.set(feature.id, task);
          task.finally(() => pendingBlanks.delete(feature.id)).catch(() => {});
        }
        return pendingBlanks.get(feature.id);
      }
      async function openFeature(featureId, fresh = false, requestedId) {
        const feature = state.features.find(item => item.id === featureId);
        if (!feature) return;
        const turn = ++sequence;
        started = true;
        const signal = ctx.layout.beginNavigation();
        update({ selected: featureId, mode: 'features', busy: true, error: '' }, true);
        try {
          if (ctx.sessions.list.getSnapshot().phase !== 'ready') await ctx.sessions.refresh();
          const rows = rowsFor(feature);
          const target = requestedId
            ? rows.find(row => row.id === requestedId)
            : !fresh && (rows.find(row => row.id === state.last[featureId]) || rows[0]);
          if (requestedId && !target) throw new Error('这段对话已归档或不可用，请选择其他对话。');
          const id = target?.id || await blankFor(feature);
          if (disposed || turn !== sequence || signal.aborted) return;
          ctx.uiWorkspace.openSession(id);
          update({ last: { ...state.last, [featureId]: id } }, true);
        } catch (error) {
          if (turn === sequence && !signal.aborted) update({ error: error?.message || '暂时无法打开对话，请重试。' });
        } finally {
          if (turn === sequence) update({ busy: false });
        }
      }
      function management() {
        selectManagementPanel(state.panel);
      }
      function selectManagementPanel(id) {
        sequence++;
        ctx.layout.beginNavigation();
        const panel = state.panels.some(item => item.id === id) ? id : pluginsPanelId;
        ctx.layout.selectPanel(panel);
        update({ mode: 'management', panel, busy: false, error: '' }, true);
      }
      function newChat() {
        if (state.mode === 'management') ctx.uiWorkspace.startSession();
        else void openFeature(state.selected, true);
      }
      function syncPanels() {
        const panels = ctx.slots.entriesOfSlot('sidebar.panellist').map(({ options }) => ({
          id: options.id, order: options.order ?? 0,
          label: options.id === 'plugins' ? '插件管理' : resolveSlotLabel(options.label) || options.id,
        })).sort((a, b) => a.order - b.order);
        update({ panels });
      }
      async function loadFeatures() {
        update({ phase: 'loading', error: '' });
        try {
          const response = await fetch('/api/jinchan/functions', { credentials: 'same-origin' });
          if (!response.ok) throw new Error('功能列表加载失败，请重新打开服务链接后重试。');
          const { features } = await response.json();
          if (!Array.isArray(features) || !features.length || features.some(item => !item.cwd || !item.workspaceId || !item.preset)) {
            throw new Error('功能配置不完整，请检查服务状态。');
          }
          update({ features, phase: 'ready', selected: features.some(item => item.id === state.selected) ? state.selected : features[0].id });
          initialize();
        } catch (error) { update({ phase: 'error', error: error.message }); }
      }
      function initialize() {
        if (started || initializationQueued || disposed || state.phase !== 'ready'
          || ctx.sessions.list.getSnapshot().phase !== 'ready' || ctx.workspaces.list.getSnapshot().phase !== 'ready') return;
        // The native workspace owner restores its selection at boot. Wait for
        // that transaction to publish a main reference before restoring our
        // navigation, or its late restore can reopen the previous function.
        if (!Object.values(ctx.sessions.list.getSnapshot().byId).some(row => row.retainedBy.mainView > 0)) return;
        initializationQueued = true;
        queueMicrotask(() => {
          initializationQueued = false;
          if (started || disposed) return;
          started = true;
          if (state.mode === 'features') void openFeature(state.selected);
          else selectManagementPanel(state.panel);
        });
      }
      function syncSelection() {
        initialize();
        if (selectionQueued) return;
        selectionQueued = true;
        // Retaining the new main view and releasing the previous one emits
        // separate snapshots. Read only after both parts of that change settle.
        queueMicrotask(() => {
          selectionQueued = false;
          if (!started || disposed || state.busy || state.phase !== 'ready') return;
          const list = ctx.sessions.list.getSnapshot();
          const active = Object.values(list.byId).filter(item => item.retainedBy.mainView > 0);
          if (active.length !== 1) return;
          const row = active[0];
          const feature = findFeature(row);
          if (!feature || (state.selected === feature.id && state.last[feature.id] === row.id)) return;
          update({ selected: feature.id, last: { ...state.last, [feature.id]: row.id } }, true);
        });
      }
      function Leading() {
        const current = useSyncExternalStore(store.subscribe, store.getSnapshot);
        return h('div', { className: 'jc-leading' },
          h('button', { className: 'jc-icon-button', title: '展开功能区', 'aria-label': '展开功能区', onClick: () => ctx.layout.toggleSidebar() }, h(Icon, { name: 'panel' })),
          h('button', { className: 'jc-icon-button', title: '新建对话', 'aria-label': '新建对话', disabled: current.busy || current.phase !== 'ready', onClick: newChat }, h(Icon, { name: 'plus' })));
      }
      function JinchanPlugins() {
        const current = useSyncExternalStore(store.subscribe, store.getSnapshot);
        const [query, setQuery] = useState('');
        const normalized = query.trim().toLocaleLowerCase();
        const features = current.features.filter(feature =>
          `${feature.name} ${feature.description} ${featureDescriptions[feature.id] || ''}`.toLocaleLowerCase().includes(normalized));
        return h('section', { className: 'jc-plugins-page', 'data-jinchan-plugins': '', 'aria-labelledby': 'jc-plugins-title' },
          h('div', { className: 'jc-plugins-inner' },
            h('header', { className: 'jc-plugins-heading' },
              h('span', { className: 'jc-plugins-eyebrow' }, '金蝉AI平台 / 功能目录'),
              h('h1', { id: 'jc-plugins-title' }, '金蝉AI插件'),
              h('p', null, '查看已接入的 AI 功能，进入属于它的专属对话。')),
            h('div', { className: 'jc-plugins-toolbar' },
              h('div', { className: 'jc-plugins-summary' }, h('strong', null, '全部插件'), h('span', null, current.features.length)),
              h('label', { className: 'jc-plugins-search' }, h(Icon, { name: 'search', size: 17 }),
                h('input', { type: 'search', value: query, placeholder: '搜索金蝉AI插件', 'aria-label': '搜索金蝉AI插件', onChange: event => setQuery(event.target.value) }))),
            current.phase === 'loading' ? h('p', { className: 'jc-plugins-notice', role: 'status' }, '正在加载插件…')
              : current.phase === 'error' ? h('div', { className: 'jc-plugins-notice', role: 'alert' }, '插件目录暂时无法加载。',
                h('button', { className: 'jc-plugin-open', onClick: () => void loadFeatures() }, '重新加载'))
              : h('div', { className: 'jc-plugin-grid' }, ...features.map(feature =>
                h('article', { className: 'jc-plugin-card', key: feature.id, 'data-jinchan-plugin': feature.id },
                  h('div', { className: 'jc-plugin-top' },
                    h('span', { className: `jc-feature-icon jc-${feature.id}` }, h(Icon, { name: feature.icon, size: 24 })),
                    h('span', { className: 'jc-plugin-badge' }, '内置功能')),
                  h('h2', null, feature.name),
                  h('p', { className: 'jc-plugin-description' }, featureDescriptions[feature.id] || feature.description),
                  h('div', { className: 'jc-plugin-tags' }, ...feature.description.split(' · ').map(tag => h('span', { key: tag }, tag))),
                  h('div', { className: 'jc-plugin-bottom' },
                    h('span', null, '已加入我的功能'),
                    h('button', { className: 'jc-plugin-open', 'data-open-feature': feature.id,
                      'aria-label': `进入${feature.name}`, disabled: current.busy, onClick: () => void openFeature(feature.id) }, '进入对话'))))),
            current.phase === 'ready' && features.length === 0 && h('div', { className: 'jc-plugins-notice' },
              h('p', null, '没有找到匹配的金蝉AI插件'),
              h('button', { className: 'jc-plugin-open', onClick: () => setQuery('') }, '查看全部')),
            h('p', { className: 'jc-plugins-note' }, '已接入的功能也会显示在左侧「我的功能」中。')));
      }
      function PluginsIcon({ size = 18 }) { return h(Icon, { name: 'grid', size }); }
      function Sidebar(props) {
        // Management keeps a standalone workspace scroller below its fixed
        // navigation. New Harness versions request this capability explicitly.
        const [sectionScroller] = useState(() => ({
          bindScrollerRef: element => {
            if (!element) return;
            const previous = element.style.overscrollBehaviorY;
            element.style.overscrollBehaviorY = 'contain';
            return () => { element.style.overscrollBehaviorY = previous; };
          },
        }));
        const current = useSyncExternalStore(store.subscribe, store.getSnapshot);
        const list = props.useSessions(value => value);
        const workspace = props.useWorkspaces(value => value);
        const activePanel = props.usePanelInfo(value => value.activePanelId);
        const [query, setQuery] = useState('');
        const wide = !props.collapsed;
        const activeRow = Object.values(list.byId).find(row => row.retainedBy.mainView > 0);
        const feature = current.features.find(item => item.id === current.selected);
        const history = feature ? list.ids.map(id => list.byId[id]).filter(row =>
          findFeature(row)?.id === feature.id && !workspace.archivedSessionIds.includes(row.id)
          && (!row.blank || row.id === activeRow?.id)
          && (!query || (row.title || '新对话').toLocaleLowerCase().includes(query.toLocaleLowerCase()))
        ).sort((a, b) => b.updatedAt - a.updatedAt) : [];
        useEffect(() => { setQuery(''); }, [current.selected]);
        if (!wide) return h('nav', { className: 'jc-sidebar jc-rail', 'aria-label': '功能区' },
          h(Leading),
          ...(current.mode === 'management' ? [
            h('button', { key: 'back', className: 'jc-icon-button', title: '返回我的功能', 'aria-label': '返回我的功能', onClick: () => void openFeature(current.selected) }, h(Icon, { name: 'back' })),
            ...current.panels.map(panel => h('button', {
              key: panel.id, className: `jc-icon-button ${activePanel === panel.id ? 'is-active' : ''}`,
              title: panel.label, 'aria-label': panel.label, 'data-panel': panel.id, onClick: () => selectManagementPanel(panel.id),
            }, h(Icon, { name: panel.id === pluginsPanelId ? 'grid' : 'settings' }))),
          ] : current.features.map(item => h('button', {
            key: item.id, className: `jc-icon-button ${current.mode === 'features' && current.selected === item.id ? 'is-active' : ''}`,
            title: item.name, 'aria-label': item.name, 'data-feature': item.id, onClick: () => void openFeature(item.id),
          }, h(Icon, { name: item.icon })))),
          h('button', { className: 'jc-icon-button jc-rail-bottom', title: '管理入口', 'aria-label': '管理入口', onClick: management }, h(Icon, { name: 'settings' })));
        return h('nav', { className: 'jc-sidebar', 'aria-label': '功能区', 'data-jinchan-workbench': current.mode },
          h('div', { className: 'jc-brand' },
            h('span', { className: 'jc-brand-name' }, props.renderSlot('sidebar.brand.name')),
            h('button', { className: 'jc-icon-button', title: '收起功能区', 'aria-label': '收起功能区', onClick: () => ctx.layout.toggleSidebar() }, h(Icon, { name: 'panel' }))),
          h('button', { className: 'jc-new', 'data-action': 'new-chat', disabled: current.busy || current.phase !== 'ready', onClick: newChat },
            h(Icon, { name: 'plus' }), current.busy ? '正在打开…' : '新建对话'),
          current.mode === 'features' ? h('div', { className: 'jc-content' },
            h('div', { className: 'jc-section-heading' }, h('span', null, '我的功能'), h('span', { className: 'jc-count' }, current.features.length || '')),
            h('div', { className: 'jc-functions', 'aria-label': '我的功能' }, ...current.features.map(item => h('button', {
              key: item.id, className: `jc-feature ${current.selected === item.id && !activePanel ? 'is-active' : ''}`,
              'data-feature': item.id, 'aria-pressed': current.selected === item.id && !activePanel,
              onClick: () => void openFeature(item.id),
            }, h('span', { className: `jc-feature-icon jc-${item.id}` }, h(Icon, { name: item.icon, size: 20 })),
            h('span', { className: 'jc-feature-copy' }, h('strong', null, item.name), h('small', null, item.description)),
            h(Icon, { name: 'chevron', size: 14 })))),
            h('div', { className: 'jc-history' },
              h('div', { className: 'jc-section-heading' }, h('span', null, '最近对话'), h('span', { className: 'jc-history-feature' }, feature?.name)),
              h('input', { className: 'jc-search', type: 'search', placeholder: '搜索当前功能的对话', 'aria-label': '搜索当前功能的对话', value: query, onChange: event => setQuery(event.target.value) }),
              h('div', { className: 'jc-history-list' }, ...history.map(row => h('button', {
                key: row.id, className: `jc-session ${activeRow?.id === row.id && !activePanel ? 'is-selected' : ''}`,
                title: row.blank ? '新对话' : row.title || '未命名对话', 'data-session': row.id,
                'aria-current': activeRow?.id === row.id && !activePanel ? 'page' : undefined,
                onClick: () => void openFeature(feature.id, false, row.id),
              }, h(Icon, { name: row.running ? 'chat' : 'clock', size: 15 }),
              h('span', null, row.blank ? '新对话' : row.title || '未命名对话'),
              row.running && h('span', { className: 'jc-running', 'aria-label': '正在回复' }))),
              !history.length && h('p', { className: 'jc-empty' }, query ? '没有找到匹配的对话' : current.phase === 'loading' ? '正在加载功能…' : '从新建对话开始，记录会保存在这里。'))))
            : h('div', { className: 'jc-content jc-management' },
              h('button', { className: 'jc-return', onClick: () => void openFeature(current.selected) }, h(Icon, { name: 'back', size: 16 }), '返回我的功能'),
              h('div', { className: 'jc-section-heading' }, '平台管理'),
              ...current.panels.map(panel => h('button', {
                key: panel.id, className: `jc-panel ${activePanel === panel.id ? 'is-active' : ''}`,
                'data-panel': panel.id, onClick: () => selectManagementPanel(panel.id),
              }, h(Icon, { name: panel.id === pluginsPanelId ? 'grid' : 'settings', size: 17 }), panel.id === 'dsh-superagent' ? 'Superagent 管理' : panel.label)),
              h('div', { className: 'jc-old-workspaces' }, props.renderSlot('sidebar.workspaces',
                { wide: true, expandSidebar: () => {} }, { hookContext: { useSectionScroller: () => sectionScroller } }))),
          current.error && h('div', { className: 'jc-error', role: 'alert' }, current.error,
            h('button', { onClick: () => current.phase === 'error' ? void loadFeatures() : void openFeature(current.selected) }, '重试')),
          h('div', { className: 'jc-footer' },
            current.mode === 'features'
              ? h('button', { className: 'jc-manage-button', 'data-action': 'management', onClick: management }, h(Icon, { name: 'settings' }), '管理入口', h(Icon, { name: 'chevron', size: 14 }))
              : props.renderSlot('sidebar.settings', { wide: true }),
            current.mode === 'management' && props.renderSlot('sidebar.footer.action', { wide: true })));
      }
      ctx.slots.inject('sidebar', () => ctx.slots.register({
        name: 'sidebar',
        children: {
          'sidebar.brand.mark': { kind: 'single', scope: 'root' },
          'sidebar.brand.name': { kind: 'single', scope: 'root' },
          'sidebar.toggle.badge': { kind: 'single', scope: 'root' },
          'sidebar.panellist': { kind: 'list', scope: 'root' },
          'sidebar.panellist.actions': { kind: 'list', scope: 'root' },
          'sidebar.workspaces': {
            kind: 'single', scope: 'root',
            inject: { hooks: { sectionScroller: (_standard, { useSectionScroller }) => useSectionScroller } },
          },
          'sidebar.settings': { kind: 'single', scope: 'root' },
          'sidebar.footer.action': { kind: 'list', scope: 'root' },
        },
      }, Sidebar));
      ctx.slots.inject('shell.leading', () => ctx.slots.register({ name: 'shell.leading' }, Leading));
      ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: pluginsPanelId }, JinchanPlugins));
      ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist', id: pluginsPanelId, order: -10, label: () => '金蝉AI插件',
      }, PluginsIcon));
      ctx.effect(() => ctx.slots.subscribe('sidebar.panellist', syncPanels));
      ctx.effect(() => ctx.locale.subscribe(syncPanels));
      ctx.effect(() => ctx.sessions.list.subscribe(syncSelection));
      ctx.effect(() => ctx.workspaces.list.subscribe(initialize));
      ctx.effect(() => {
        const style = document.createElement('style');
        style.dataset.plugin = 'jinchan-workbench';
        style.textContent = CSS;
        document.head.appendChild(style);
        return () => { style.remove(); disposed = true; sequence++; };
      });
      syncPanels();
      void loadFeatures();
    }
    const CSS = `
      .jc-old-workspaces{container-type:size}
      /* Function navigation owns the workspace and preset. Keep the native
         controllers mounted, but hide their new-chat selectors. Preserve any
         independent hero options; remove the row when those options are empty. */
      [data-composer-seat] [class$="_heroWorkspaceRow"] > button[aria-haspopup="menu"],
      [data-composer-seat] [data-slot="conversation.hero.agentPreset"] > *,
      [data-composer-seat] [class$="_heroWorkspaceRow"]:not(:has([data-slot="conversation.hero.options"]:not(:empty))){display:none}
      /* Resolve from the app's theme tokens, including explicit Light/Dark
         preferences. OS-only media queries would override those preferences. */
      .jc-sidebar,.jc-leading,.jc-plugins-page{
        --jc-bg:var(--dsw-alias-bg-base);
        --jc-sidebar-bg:var(--dsw-specific-sidebar-fill);
        --jc-surface:var(--dsw-alias-bg-layer-1);
        --jc-text:var(--dsw-alias-label-primary);
        --jc-secondary:var(--dsw-alias-label-secondary);
        --jc-muted:var(--dsw-alias-label-tertiary);
        --jc-border:var(--dsw-alias-border-l2);
        --jc-hover:var(--dsw-specific-sidebar-nav-item-hover);
        --jc-input:var(--dsw-specific-sidebar-nav-item-hover);
        --jc-accent:var(--dsw-alias-state-business-primary);
        --jc-accent-soft:color-mix(in srgb,var(--jc-accent) 10%,var(--jc-bg));
        --jc-accent-hover:color-mix(in srgb,var(--jc-accent) 17%,var(--jc-bg));
        --jc-accent-border:color-mix(in srgb,var(--jc-accent) 24%,var(--jc-bg));
        --jc-violet:#8f65c4;
        --jc-violet-soft:color-mix(in srgb,var(--jc-violet) 12%,var(--jc-bg));
        --jc-error:var(--dsw-alias-state-error-primary);
        --jc-error-bg:color-mix(in srgb,var(--jc-error) 9%,var(--jc-bg));
      }
      body[data-ds-dark-theme] :is(.jc-sidebar,.jc-leading,.jc-plugins-page){--jc-violet:#bf9cf1}
      .jc-sidebar{display:flex;flex-direction:column;height:100%;min-height:0;box-sizing:border-box;background:var(--jc-sidebar-bg);color:var(--jc-text);padding:22px 16px 12px;font:14px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif;overflow:hidden}
      .jc-sidebar button,.jc-leading button{font:inherit;cursor:pointer;transition:background .15s,color .15s}.jc-sidebar button:disabled,.jc-leading button:disabled{opacity:.55;cursor:wait}.jc-sidebar button:focus-visible,.jc-leading button:focus-visible,.jc-search:focus-visible{outline:2px solid var(--jc-accent);outline-offset:2px}.jc-brand{display:flex;align-items:center;justify-content:space-between;gap:8px;margin:0 0 24px 4px}.jc-brand-name{font-size:19px;font-weight:650;letter-spacing:-.4px;white-space:nowrap}.jc-icon-button{display:inline-flex;flex-shrink:0;align-items:center;justify-content:center;width:30px;height:30px;padding:0;border:0;background:transparent;color:var(--jc-secondary);border-radius:7px}.jc-icon-button:hover{background:var(--jc-hover)}.jc-new{display:flex;justify-content:center;align-items:center;gap:8px;flex-shrink:0;width:100%;height:42px;border:1px solid var(--jc-accent-border);background:var(--jc-accent-soft);color:var(--jc-accent);border-radius:10px;font-weight:550!important;margin-bottom:25px}.jc-new:hover{background:var(--jc-accent-hover)}.jc-content{min-height:0;flex:1;display:flex;flex-direction:column}.jc-section-heading{display:flex;align-items:center;justify-content:space-between;gap:8px;color:var(--jc-muted);font-size:11px;font-weight:550;margin:0 7px 10px;letter-spacing:.6px}.jc-count{font-size:10px;background:var(--jc-input);border-radius:5px;padding:0 5px;color:var(--jc-muted)}.jc-functions{display:grid;gap:7px}.jc-feature{display:flex;align-items:center;width:100%;gap:10px;padding:10px;border:1px solid transparent;border-radius:11px;text-align:left;color:var(--jc-text);background:transparent}.jc-feature:hover{background:var(--jc-hover)}.jc-feature.is-active{background:var(--jc-surface);border-color:var(--jc-border);box-shadow:0 2px 5px #26385d05}.jc-feature>svg{color:var(--jc-muted)}.jc-feature.is-active>svg{color:var(--jc-accent)}.jc-feature-icon{display:grid;place-items:center;flex:0 0 34px;height:34px;border-radius:9px;background:var(--jc-accent-soft);color:var(--jc-accent)}.jc-writing{background:var(--jc-violet-soft);color:var(--jc-violet)}.jc-feature-copy{display:flex;flex:1;min-width:0;flex-direction:column;gap:3px}.jc-feature-copy strong{font-size:13px;font-weight:550}.jc-feature-copy small{font-size:10px;letter-spacing:.4px;color:var(--jc-muted)}.jc-history{display:flex;flex:1;flex-direction:column;min-height:0;margin-top:29px}.jc-history-feature{font-size:10px;letter-spacing:0;max-width:90px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.jc-search{box-sizing:border-box;width:100%;height:32px;border:1px solid transparent;border-radius:7px;background:var(--jc-input);padding:0 10px;margin-bottom:8px;font-family:inherit;font-size:11px;color:var(--jc-text)}.jc-search::placeholder{color:var(--jc-muted);font-size:11px}.jc-history-list{overflow-y:auto;min-height:0;padding:2px;scrollbar-width:thin}.jc-session{display:flex;align-items:center;gap:8px;min-height:36px;width:100%;padding:7px 8px;border:0;border-radius:7px;background:transparent;text-align:left;color:var(--jc-secondary);font-size:12px!important}.jc-session>svg{flex-shrink:0;opacity:.5}.jc-session>span:first-of-type{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1}.jc-session:hover,.jc-session.is-selected{background:var(--jc-accent-soft);color:var(--jc-accent)}.jc-running{display:block;width:6px;height:6px;border-radius:50%;background:var(--jc-accent);flex-shrink:0}.jc-empty{font-size:11px;line-height:1.8;color:var(--jc-muted);padding:9px 7px}.jc-footer{flex-shrink:0;padding-top:12px;margin-top:12px;border-top:1px solid var(--jc-border)}.jc-manage-button{display:flex;align-items:center;gap:10px;width:100%;height:37px;padding:0 9px;border:0;border-radius:8px;background:transparent;text-align:left;color:var(--jc-secondary);font-size:12px!important}.jc-manage-button:hover{background:var(--jc-hover)}.jc-manage-button>svg:last-child{margin-left:auto}.jc-error{font-size:12px;color:var(--jc-error);background:var(--jc-error-bg);border-radius:8px;padding:10px;margin-top:10px;overflow-wrap:anywhere}.jc-error button{border:0;background:transparent;color:inherit;text-decoration:underline;margin-left:4px}.jc-return{display:flex;align-items:center;gap:7px;background:transparent;border:0;color:var(--jc-accent);text-align:left;padding:3px 6px 18px;font-size:12px!important}.jc-panel{display:flex;align-items:center;gap:9px;background:transparent;border:0;border-radius:8px;padding:9px;color:var(--jc-text);text-align:left;font-size:12px!important}.jc-panel:hover,.jc-panel.is-active{background:var(--jc-accent-soft);color:var(--jc-accent)}.jc-old-workspaces{min-height:120px;flex:1;display:flex;flex-direction:column;overflow:hidden;margin-top:20px}.jc-rail{align-items:center;padding:14px 3px;gap:12px}.jc-rail .jc-leading{flex-direction:column;gap:14px}.jc-rail-bottom{margin-top:auto}.jc-leading{display:flex;align-items:center;gap:8px}.jc-icon-button.is-active{background:var(--jc-accent-soft);color:var(--jc-accent)}
      /* Presentation-only separation; keep the Host inventory and loaded
         bundles intact. Native cards expose stable package attributes. */
      [data-plugin-panel] [data-plugin-package="jinchan-brand"],
      [data-plugin-panel] [data-plugin-package="jinchan-workbench"]{display:none}
      [data-plugin-panel] [data-plugin-group]:has([data-plugin-package]):not(:has([data-plugin-package]:not([data-plugin-package="jinchan-brand"]):not([data-plugin-package="jinchan-workbench"]))):not(:has([data-plugin-item])){display:none}
      .jc-plugins-page{box-sizing:border-box;height:100%;overflow:auto;padding:48px clamp(22px,5vw,72px);color:var(--jc-text);font:16px/1.65 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif;background:var(--jc-bg)}
      .jc-plugins-inner{width:100%;max-width:960px;margin:0 auto}
      .jc-plugins-eyebrow{font-size:12px;color:var(--jc-muted);letter-spacing:1px}
      .jc-plugins-heading h1{font-size:30px;line-height:1.4;font-weight:650;letter-spacing:-.7px;margin:10px 0 10px}
      .jc-plugins-heading p{color:var(--jc-secondary);margin:0;font-size:16px}
      .jc-plugins-toolbar{display:flex;align-items:center;justify-content:space-between;gap:20px;margin:36px 0 20px;padding-top:26px;border-top:1px solid var(--jc-border)}
      .jc-plugins-summary{display:flex;align-items:center;gap:9px;white-space:nowrap}.jc-plugins-summary strong{font-size:16px;font-weight:550}.jc-plugins-summary span{font-size:12px;background:var(--jc-accent-soft);color:var(--jc-accent);border-radius:6px;padding:1px 7px}
      .jc-plugins-search{display:flex;align-items:center;gap:9px;padding:9px 13px;border:1px solid var(--jc-border);border-radius:9px;max-width:260px;color:var(--jc-muted)}
      .jc-plugins-search input{border:0;outline:0;width:100%;min-width:0;font-family:inherit;font-size:14px;line-height:1.5;color:var(--jc-text);background:transparent}.jc-plugins-search input::placeholder{color:var(--jc-muted)}.jc-plugins-search:focus-within{outline:2px solid var(--jc-accent);outline-offset:2px}
      .jc-plugin-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,280px),1fr));gap:20px}
      .jc-plugin-card{min-width:0;display:flex;flex-direction:column;padding:25px;border:1px solid var(--jc-border);border-radius:16px;background:var(--jc-surface);box-shadow:0 3px 10px #283b6303}
      .jc-plugin-top{display:flex;align-items:center;justify-content:space-between;gap:10px}.jc-plugin-top .jc-feature-icon{flex-basis:44px;height:44px;border-radius:12px}.jc-plugin-badge{font-size:12px;border:1px solid var(--jc-border);border-radius:6px;padding:2px 8px;color:var(--jc-secondary)}
      .jc-plugin-card h2{font-size:20px;font-weight:600;line-height:1.4;margin:20px 0 10px}.jc-plugin-description{font-size:16px;line-height:1.8;color:var(--jc-secondary);margin:0 0 18px;flex:1}
      .jc-plugin-tags{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:27px}.jc-plugin-tags span{font-size:12px;background:var(--jc-input);color:var(--jc-secondary);padding:3px 9px;border-radius:5px}
      .jc-plugin-bottom{display:flex;align-items:center;justify-content:space-between;gap:12px;padding-top:18px;border-top:1px solid var(--jc-border)}.jc-plugin-bottom>span{font-size:13px;color:var(--jc-muted)}
      .jc-plugin-open{font:inherit;font-size:14px;font-weight:500;line-height:1.5;cursor:pointer;color:var(--jc-accent);background:var(--jc-accent-soft);border:1px solid var(--jc-accent-border);border-radius:8px;padding:8px 16px;white-space:nowrap}.jc-plugin-open:hover{background:var(--jc-accent-hover)}.jc-plugin-open:focus-visible{outline:2px solid var(--jc-accent);outline-offset:3px}.jc-plugin-open:disabled{opacity:.55;cursor:wait}
      .jc-plugins-note{font-size:14px;color:var(--jc-muted);margin:24px 0 0}.jc-plugins-notice{padding:30px 0;color:var(--jc-secondary)}.jc-plugins-notice .jc-plugin-open{margin-top:10px}
      @media(max-width:680px){.jc-plugins-page{padding:30px 20px}.jc-plugins-heading h1{font-size:25px}.jc-plugins-toolbar{align-items:flex-start;flex-direction:column;gap:16px;margin-top:26px}.jc-plugins-search{box-sizing:border-box;max-width:none;width:100%}.jc-plugin-card{padding:20px}.jc-plugins-note{line-height:1.8}}
      @media(prefers-reduced-motion:reduce){.jc-sidebar button,.jc-leading button{transition:none}}
      @media(max-width:600px){.jc-sidebar{padding-top:14px}.jc-brand{margin-bottom:18px}.jc-brand-name{font-size:17px}}
    `;
    return { inject: ['slots', 'layout', 'sessions', 'workspaces', 'uiWorkspace', 'locale'], apply };
  },
});
