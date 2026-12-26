// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * src/client.js — XX_STYLE 浏览器半侧（lazy-CJS factory 形态）
 *
 * 两个面：
 *   1) 首次进入模态框（shell.overlay）：用户从未显式选过配置档时弹框，三档必选、不选不消失。
 *      第一次进入插件生效时弹窗要求用户主动设置；不是高亮，是下拉选择，
 *      提供默认的选择项。首次进入须显式确认，不静默生效。
 *      探测值（suggested）只是弹窗里的预选项，不是代选——用户点「确认」才写盘（source 才变 file）。
 *   2) 设置页「配置档」节（settings.section）：下拉形态（<select>），改档即写盘。
 *
 * 归属：@howardsong/xx-style-facade。客户端模块系统只扫「已启用的 Loader 条目」
 *   （dsh-client-modules/src/index.ts:695），facade 是 profile/bundle 里的那一行。
 *
 * 格式（参照 dsh-perf-boost lib/client.js）：
 *   window.__ModuleLoader__.load({ id, factory: function (require) { … return module.exports; } })
 * 不用 JSX（本族零构建链）：组件一律 React.createElement。
 * shell.overlay 契约（dsh-client-ui-agent-team src/client/mount.ts:40-52）：register({name,id})，
 *   组件返回 null 即不渲染。
 */
window.__ModuleLoader__.load({
  id: '@howardsong/xx-style-facade',
  factory: function (require) {
    var module = { exports: {} };
    var exports = module.exports;
    var React = require('react');

    var ROUTE = '/api/xx-style/compat';
    // 首次选档完成后写的广播键（storage 事件用；值=时间戳，每次覆盖即可）
    var SETUP_DONE_KEY = 'xx-style.setupDoneAt';
    var SECTION_ID = 'xx-style';
    var OVERLAY_ID = 'xx-style.first-run';
    var ORDER = 930;
    var LABEL = 'XX_STYLE 配置档';

    var STYLE = {
      wrap: { display: 'flex', flexDirection: 'column', gap: '10px', padding: '4px 0' },
      row: { display: 'flex', flexDirection: 'column', gap: '6px' },
      title: { fontWeight: 600, fontSize: '14px' },
      hint: { fontSize: '12px', opacity: 0.72, lineHeight: 1.5 },
      select: { font: 'inherit', padding: '6px 8px', borderRadius: '6px', border: '1px solid #cbd5e1', background: '#ffffff', color: '#1a1a1a', width: '100%' },
      err: { fontSize: '12px', color: '#c0392b' },
      // 模态框
      // card 与 primary 用显式配色（浅卡+深字+蓝主按钮），不依赖宿主 CSS 变量；
      // select 的 background 显式白色，避免选项列表黑底。
      mask: { position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.45)', display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 1000 },
      card: { background: '#ffffff', color: '#1a1a1a', borderRadius: '10px', padding: '20px 22px', width: 'min(520px, 92vw)', boxShadow: '0 12px 40px rgba(0,0,0,0.5)', display: 'flex', flexDirection: 'column', gap: '12px' },
      h1: { fontSize: '16px', fontWeight: 600, margin: 0, color: '#1a1a1a' },
      desc: { fontSize: '13px', opacity: 0.8, lineHeight: 1.6, color: '#1a1a1a' },
      optDesc: { fontSize: '12px', opacity: 0.72, marginTop: '4px', lineHeight: 1.5, color: '#1a1a1a' },
      actions: { display: 'flex', justifyContent: 'flex-end', gap: '8px', marginTop: '4px' },
      primary: { font: 'inherit', padding: '7px 16px', borderRadius: '6px', border: 'none', background: '#2563eb', color: '#ffffff', fontWeight: 600, cursor: 'pointer' },
      secondary: { font: 'inherit', padding: '7px 16px', borderRadius: '6px', border: '1px solid #cbd5e1', background: '#ffffff', color: '#1a1a1a', cursor: 'pointer' },
      btnDisabled: { opacity: 0.5, cursor: 'default' },
      migrateBox: { border: '1px solid #cbd5e1', borderRadius: '6px', padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: '6px', background: '#f8fafc' },
      migrateLabel: { display: 'flex', alignItems: 'center', gap: '8px', fontSize: '13px', cursor: 'pointer', color: '#1a1a1a' },
    };

    function call(body) {
      return fetch(ROUTE, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body || {}),
      }).then(function (r) {
        return r.json().then(function (j) {
          if (!r.ok || !j || j.ok !== true) {
            throw new Error((j && j.error) || ('HTTP ' + r.status));
          }
          return j.data;
        });
      });
    }

    function descOf(options, id) {
      for (var i = 0; i < options.length; i++) if (options[i].id === id) return options[i].description || '';
      return '';
    }

    // ───────── 面板（设置页节，下拉形态）─────────
    function Panel() {
      var s1 = React.useState(null);
      var state = s1[0];
      var setState = s1[1];
      var s2 = React.useState(null);
      var err = s2[0];
      var setErr = s2[1];
      var s3 = React.useState('');
      var note = s3[0];
      var setNote = s3[1];
      var s4 = React.useState(false);
      var busy = s4[0];
      var setBusy = s4[1];

      var load = React.useCallback(function () {
        call({ method: 'get' })
          .then(function (d) { setState(d); setErr(null); })
          .catch(function (e) { setErr(String((e && e.message) || e)); });
      }, []);

      React.useEffect(function () { load(); }, [load]);

      var save = function (dir) {
        if (busy || !state || !dir || dir === state.dir) return;
        setBusy(true);
        call({ method: 'set', dir: dir })
          .then(function (d) {
            setNote(d && d.restartHint ? d.restartHint : '已保存');
            load();
          })
          .catch(function (e) { setErr(String((e && e.message) || e)); })
          .then(function () { setBusy(false); });
      };

      var options = (state && state.options) || [];
      var cur = state ? state.dir : '';
      var curDesc = descOf(options, cur);
      var children = [
        React.createElement('div', { key: 't', style: STYLE.title }, LABEL),
        React.createElement('div', { key: 'h', style: STYLE.hint },
          state
            ? '当前 ' + state.dir + '（来源 ' + state.source + (state.needsChoice ? '，尚未确认' : '') + '）。选中后只读写这一套配置目录；换档立即对每轮装配的面生效，'
              + 'M9 agent 预设与 M5 命令表需重载插件。'
            : '读取中…'),
      ];
      // 下拉（不是高亮，是下拉选择）
      children.push(React.createElement('select', {
        key: 'sel',
        value: cur,
        disabled: busy || options.length === 0,
        onChange: function (ev) { save(ev.target.value); },
        style: STYLE.select,
      }, options.map(function (o) {
        return React.createElement('option', { key: o.id, value: o.id }, o.id + (o.id === cur ? '（当前）' : ''));
      })));
      if (curDesc) children.push(React.createElement('div', { key: 'd', style: STYLE.hint }, curDesc));
      if (state && state.settingsFile) {
        children.push(React.createElement('div', { key: 'f', style: STYLE.hint }, '选择保存在：' + state.settingsFile));
      }
      if (note) children.push(React.createElement('div', { key: 'n', style: STYLE.hint }, note));
      if (err) children.push(React.createElement('div', { key: 'e', style: STYLE.err }, '读取/保存失败：' + err));
      return React.createElement('div', { style: STYLE.wrap }, children);
    }

    // ───────── 首次进入模态框（shell.overlay；needsChoice 才渲染）─────────
    function FirstRun() {
      var s1 = React.useState(undefined); // undefined=加载中, null=不需要弹, object=需要弹
      var data = s1[0];
      var setData = s1[1];
      var s2 = React.useState('');
      var pick = s2[0];
      var setPick = s2[1];
      var s3 = React.useState(false);
      var busy = s3[0];
      var setBusy = s3[1];
      var s4 = React.useState(null);
      var err = s4[0];
      var setErr = s4[1];
      var s5 = React.useState(false); // 「把现有内容搬过来」勾选（默认不勾=不搬）
      var doMigrate = s5[0];
      var setDoMigrate = s5[1];

      var load = React.useCallback(function () {
        call({ method: 'get' })
          .then(function (d) {
            if (d && d.needsChoice) {
              setData(d);
              setPick(function (prev) { return prev || d.suggested || (d.options && d.options[0] && d.options[0].id) || ''; });
            } else {
              setData(null);
            }
          })
          .catch(function () { setData(null); }); // 端点不可用：不弹（不挡用户）
      }, []);
      React.useEffect(function () { load(); }, [load]);

      // 多窗口同步（一处设定后其余窗口自动关闭，避免重复设置）：
      // 1) storage 事件：另一窗口 set 成功后写 localStorage，本窗口收到即重查服务端（needsChoice 变 false → 关）
      // 2) visibilitychange + 轮询兜底：storage 事件只在**其它**窗口触发，且同源才到；轮询保证最终一致
      React.useEffect(function () {
        if (data === undefined || data === null) return undefined;
        var onStorage = function (ev) { if (ev.key === SETUP_DONE_KEY) load(); };
        var onVis = function () { if (document.visibilityState === 'visible') load(); };
        window.addEventListener('storage', onStorage);
        document.addEventListener('visibilitychange', onVis);
        var timer = setInterval(load, 4000);
        return function () {
          window.removeEventListener('storage', onStorage);
          document.removeEventListener('visibilitychange', onVis);
          clearInterval(timer);
        };
      }, [data === undefined || data === null, load]);

      if (data === undefined || data === null) return null;

      var options = data.options || [];
      var pickDesc = descOf(options, pick);
      var offer = data.migrateOffer;
      var confirm = function () {
        if (!pick || busy) return;
        setBusy(true);
        var body = { method: 'set', dir: pick };
        // 软件根在首次弹窗的时候可以询问是否迁移（如果检测到有的话）：
        // 只有用户勾了才带 migrate:true（= 明确授权）；不勾绝不搬。
        if (offer && doMigrate) body.migrate = true;
        call(body)
          .then(function () {
            setData(null);
            // 广播给其它窗口：storage 只在别的窗口触发事件，所以本窗口先 setData(null)，别的窗口收到后重查
            try { localStorage.setItem(SETUP_DONE_KEY, String(Date.now())); } catch (_) { /* 隐私模式等：轮询兜底 */ }
          })
          .catch(function (e) { setErr(String((e && e.message) || e)); })
          .then(function () { setBusy(false); });
      };
      var KIND_NAMES = { memory: '记忆文件', agents: 'agent', commands: '命令', skills: '技能', styles: '输出样式' };

      return React.createElement('div', { style: STYLE.mask, role: 'dialog', 'aria-modal': 'true', 'aria-label': '选择配置档' },
        React.createElement('div', { style: STYLE.card }, [
          React.createElement('h1', { key: 'h', style: STYLE.h1 }, '选择配置档'),
          React.createElement('div', { key: 'p', style: STYLE.desc },
            '请选择本插件要读写的那一套配置目录。选中后只认这一个，不与其它目录合并；以后可以在设置页随时改。'),
          React.createElement('select', {
            key: 'sel',
            value: pick,
            disabled: busy,
            onChange: function (ev) { setPick(ev.target.value); },
            style: STYLE.select,
          }, options.map(function (o) {
            return React.createElement('option', { key: o.id, value: o.id },
              o.id + (data.suggested === o.id ? '（推荐）' : ''));
          })),
          pickDesc ? React.createElement('div', { key: 'pd', style: STYLE.optDesc }, pickDesc) : null,
          // 迁移询问（检测到他人根目录里有东西才出现）：默认不勾，勾了才搬
          offer ? React.createElement('div', { key: 'mo', style: STYLE.migrateBox }, [
            React.createElement('label', { key: 'l', style: STYLE.migrateLabel },
              React.createElement('input', {
                type: 'checkbox',
                checked: doMigrate,
                disabled: busy,
                onChange: function (ev) { setDoMigrate(ev.target.checked); },
              }),
              React.createElement('span', null, '把 ' + offer.from + ' 里现有的内容搬过来')),
            React.createElement('div', { key: 'd', style: STYLE.optDesc },
              '检测到 ' + (offer.fromRoot || offer.from) + ' 下有：'
              + (offer.kinds || []).map(function (k) { return KIND_NAMES[k] || k; }).join('、')
              + '。不勾则不搬，本插件也不会去读那个目录。'),
          ]) : null,
          React.createElement('div', { key: 'sf', style: STYLE.hint }, '选择保存在：' + (data.settingsFile || '')),
          err ? React.createElement('div', { key: 'e', style: STYLE.err }, '保存失败：' + err) : null,
          React.createElement('div', { key: 'a', style: STYLE.actions },
            React.createElement('button', {
              key: 'ok', type: 'button', disabled: busy || !pick, onClick: confirm,
              style: Object.assign({}, STYLE.primary, (busy || !pick) ? STYLE.btnDisabled : null),
            }, busy ? '保存中…' : '确认')),
        ]));
    }

    // 本客户端只包含设置页节与首启模态框；审批交宿主原生审批卡，不提供审批卡。

    var mounted = false;
    function mount() {
      if (mounted) return;
      var ctx = window.__xxStyleCtx;
      var slots = ctx && typeof ctx.get === 'function' ? ctx.get('slots') : null;
      if (!slots || typeof slots.inject !== 'function') return;
      // 设置页节
      slots.inject('settings.section', function () {
        return slots.register(
          { name: 'settings.section', id: SECTION_ID, order: ORDER, label: function () { return LABEL; } },
          function () { return React.createElement(Panel, null); },
        );
      });
      // 首次进入模态框（全局 overlay，只管首启选档）
      slots.inject('shell.overlay', function () {
        return slots.register(
          { name: 'shell.overlay', id: OVERLAY_ID },
          function () {
            return React.createElement(FirstRun, null);
          },
        );
      });
      mounted = true;
    }

    exports.inject = ['slots', 'sessions'];
    exports.apply = function (ctx) {
      window.__xxStyleCtx = ctx;
      try {
        mount();
      } catch (e) {
        try { console.warn('[xx-style-settings] 设置节/首启模态注册失败：', e); } catch (err) { void err; }
      }
    };

    return module.exports;
  },
});
