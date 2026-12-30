/**
 * Client half of the QQ bot bundle: the management page inside Settings.
 *
 * Everything talks to the Host half over the same-origin JSON API the bundle
 * registers at `/dsh-QQntFishbowl-api/*`, so the page works without any Host RPC bridge.
 */
window.__ModuleLoader__.load({
  id: 'dsh-QQntFishbowl',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useState, useEffect, useRef, useCallback } = React;

    const API = '/dsh-QQntFishbowl-api';
    const NS = 'dsh-QQntFishbowl';

    const DICT_ZH = {
      'nav.label': 'dsh-QQntFishbowl',
      'status.connected': '已连接',
      'status.connecting': '连接中',
      'status.nochat': '等待打开会话',
      'status.off': '未连接',
      'tab.connect': '连接',
      'tab.chat': '自主聊天',
      'tab.persona': '人设与模型',
      'tab.logs': '日志与测试',
      'loading': '加载中…',
    };

    const CSS = `
.qqb-root { display: flex; flex-direction: column; gap: 14px; padding: 2px 0 28px; font-size: 13px; color: var(--dsw-alias-label-primary); }
.qqb-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.qqb-title { font-size: 15px; font-weight: 600; }
.qqb-sub { color: var(--dsw-alias-label-secondary); font-size: 12px; line-height: 1.6; margin-top: 3px; max-width: 46em; }
.qqb-pill { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; padding: 3px 10px; border-radius: 999px; border: 1px solid var(--dsw-alias-border-l1); background: var(--dsw-alias-bg-layer-2); white-space: nowrap; }
.qqb-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--dsw-alias-state-idle-primary); flex: none; }
.qqb-dot.on { background: var(--dsw-alias-state-success-primary); }
.qqb-dot.err { background: var(--dsw-alias-state-error-primary); }
.qqb-dot.busy { background: var(--dsw-alias-state-warn-primary); }
.qqb-tabs { display: flex; gap: 4px; flex-wrap: wrap; border-bottom: 1px solid var(--dsw-alias-border-l1); padding-bottom: 8px; }
.qqb-tab { padding: 4px 11px; border-radius: 6px; border: 1px solid transparent; background: transparent; cursor: pointer; color: var(--dsw-alias-label-secondary); font-size: 12.5px; font-family: inherit; }
.qqb-tab:hover { color: var(--dsw-alias-label-primary); }
.qqb-tab.active { background: var(--dsw-alias-bg-layer-2); border-color: var(--dsw-alias-border-l1); color: var(--dsw-alias-label-primary); }
.qqb-card { border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; background: var(--dsw-alias-bg-layer-1); padding: 13px 15px; }
.qqb-card + .qqb-card { margin-top: 12px; }
.qqb-card-title { font-weight: 600; font-size: 13px; }
.qqb-card-desc { color: var(--dsw-alias-label-secondary); font-size: 11.5px; line-height: 1.55; margin: 3px 0 8px; }
.qqb-row { display: flex; align-items: center; justify-content: space-between; gap: 14px; padding: 7px 0; }
.qqb-row + .qqb-row { border-top: 1px solid var(--dsw-alias-border-l1); }
.qqb-row.stack { flex-direction: column; align-items: stretch; }
.qqb-label { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.qqb-label-text { font-size: 12.5px; }
.qqb-hint { color: var(--dsw-alias-label-secondary); font-size: 11px; line-height: 1.5; }
.qqb-input, .qqb-select, .qqb-textarea { background: var(--dsw-alias-bg-layer-2); border: 1px solid var(--dsw-alias-border-l1); color: inherit; border-radius: 6px; padding: 5px 8px; font-size: 12.5px; font-family: inherit; min-width: 0; box-sizing: border-box; }
.qqb-input:focus, .qqb-select:focus, .qqb-textarea:focus { outline: none; border-color: var(--dsw-alias-brand-primary); }
.qqb-input { width: 100%; max-width: 260px; }
.qqb-input.wide { max-width: none; }
.qqb-input.num { width: 96px; text-align: right; }
.qqb-textarea { width: 100%; min-height: 84px; resize: vertical; line-height: 1.6; }
.qqb-code { margin: 6px 0 0; padding: 7px 9px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 6px; background: var(--dsw-alias-bg-layer-2); font-size: 11.5px; line-height: 1.55; white-space: pre-wrap; word-break: break-word; max-height: 220px; overflow: auto; }
.qqb-btn { border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-2); color: inherit; border-radius: 7px; padding: 5px 12px; cursor: pointer; font-size: 12.5px; font-family: inherit; }
.qqb-btn:hover:not(:disabled) { border-color: var(--dsw-alias-brand-primary); }
.qqb-btn.primary { background: var(--dsw-alias-bg-layer-2); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 18%, var(--dsw-alias-bg-layer-2)); border-color: var(--dsw-alias-brand-primary); border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 55%, var(--dsw-alias-border-l2)); color: var(--dsw-alias-label-primary); font-weight: 600; }
.qqb-btn.primary:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-2); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 28%, var(--dsw-alias-bg-layer-2)); }
.qqb-btn.danger { color: var(--dsw-alias-state-error-primary); border-color: var(--dsw-alias-border-l2); border-color: color-mix(in srgb, var(--dsw-alias-state-error-primary) 45%, var(--dsw-alias-border-l2)); }
.qqb-btn.danger:hover:not(:disabled) { background: var(--dsw-alias-bg-layer-2); background: color-mix(in srgb, var(--dsw-alias-state-error-primary) 12%, var(--dsw-alias-bg-layer-2)); }
.qqb-btn:disabled { opacity: 0.5; cursor: default; }
.qqb-hstack { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.qqb-switch { width: 38px; height: 21px; border-radius: 999px; border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-2); position: relative; cursor: pointer; flex: none; padding: 0; transition: background 0.15s; }
.qqb-switch::after { content: ''; position: absolute; top: 2px; left: 2px; width: 15px; height: 15px; border-radius: 50%; background: var(--dsw-alias-label-secondary); transition: transform 0.15s, background 0.15s; }
.qqb-switch.on { background: var(--dsw-alias-bg-layer-2); background: color-mix(in srgb, var(--dsw-alias-brand-primary) 32%, var(--dsw-alias-bg-layer-2)); border-color: var(--dsw-alias-brand-primary); border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 55%, var(--dsw-alias-border-l2)); }
.qqb-switch.on::after { transform: translateX(17px); background: var(--dsw-alias-label-primary); }
.qqb-divider { height: 1px; background: var(--dsw-alias-border-l1); margin: 13px 0 11px; }
.qqb-sectitle { font-size: 12.5px; font-weight: 600; color: var(--dsw-alias-label-primary); margin-bottom: 6px; }
.qqb-range-row { display: flex; align-items: center; gap: 10px; width: 100%; }
.qqb-range { flex: 1; min-width: 120px; height: 18px; accent-color: var(--dsw-alias-brand-primary); cursor: pointer; }
.qqb-range-value { flex: none; min-width: 62px; text-align: right; font-family: ui-monospace, Consolas, monospace; font-size: 12px; color: var(--dsw-alias-label-secondary); }
.qqb-range-value.on { color: var(--dsw-alias-label-primary); font-weight: 600; }
.qqb-sticker-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(98px, 1fr)); gap: 10px; margin-top: 12px; }
.qqb-sticker { display: flex; flex-direction: column; gap: 6px; padding: 8px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; background: var(--dsw-alias-bg-layer-2); }
.qqb-sticker.off { opacity: 0.5; }
.qqb-sticker-img { width: 100%; height: 74px; object-fit: contain; border-radius: 6px; background: var(--dsw-alias-bg-base); cursor: pointer; }
.qqb-sticker-img.empty { display: flex; align-items: center; justify-content: center; font-size: 11px; color: var(--dsw-alias-label-secondary); cursor: default; }
.qqb-sticker-title { font-size: 12px; font-weight: 600; color: var(--dsw-alias-label-primary); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.qqb-sticker-desc { font-size: 11px; line-height: 1.45; color: var(--dsw-alias-label-secondary); min-height: 30px; }
.qqb-sticker-foot { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
.qqb-sticker-table { display: flex; flex-direction: column; gap: 8px; margin-top: 10px; max-height: 420px; overflow: auto; padding-right: 4px; }
.qqb-sticker-row { display: flex; gap: 10px; align-items: flex-start; padding: 8px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; background: var(--dsw-alias-bg-layer-2); }
.qqb-sticker-thumb { width: 56px; height: 56px; object-fit: contain; border-radius: 8px; background: var(--dsw-alias-bg-base); flex: 0 0 auto; }
.qqb-sticker-thumb.empty { display: flex; align-items: center; justify-content: center; font-size: 11px; color: var(--dsw-alias-label-secondary); }
.qqb-sticker-fields { display: flex; flex-direction: column; gap: 6px; flex: 1 1 auto; min-width: 0; }
.qqb-sticker-fields .qqb-input { max-width: none; }
.qqb-sticker-help { margin: 0 0 10px; padding: 8px 10px; border: 1px solid var(--dsw-alias-border-l1); border-radius: 10px; background: var(--dsw-alias-bg-layer-1); font-size: 11px; line-height: 1.55; color: var(--dsw-alias-label-secondary); }
.qqb-sticker-help summary { cursor: pointer; font-size: 12px; color: var(--dsw-alias-label-primary); }
.qqb-sticker-help-list { margin: 8px 0 0; padding-left: 18px; display: flex; flex-direction: column; gap: 4px; }
.qqb-sticker-help-list b { color: var(--dsw-alias-label-primary); font-weight: 600; }
.qqb-btn.tiny { padding: 2px 8px; font-size: 11px; }
.qqb-logs { max-height: 330px; overflow: auto; display: flex; flex-direction: column; gap: 3px; font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 11.5px; line-height: 1.55; padding: 8px 10px; background: var(--dsw-alias-bg-layer-2); border-radius: 8px; border: 1px solid var(--dsw-alias-border-l1); }
.qqb-log { display: flex; gap: 8px; white-space: pre-wrap; word-break: break-word; }
.qqb-log-time { color: var(--dsw-alias-label-secondary); flex: none; }
.qqb-log-tag { flex: none; min-width: 30px; color: var(--dsw-alias-label-secondary); }
.qqb-log.error { color: var(--dsw-alias-state-error-primary); }
.qqb-log.reply { color: var(--dsw-alias-state-success-primary); }
.qqb-log.debug { opacity: 0.65; }
.qqb-note { border: 1px solid var(--dsw-alias-border-l1); border-left: 3px solid var(--dsw-alias-state-warn-primary); border-radius: 6px; padding: 8px 11px; font-size: 12px; line-height: 1.6; color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-bg-layer-2); }
.qqb-result { border: 1px dashed var(--dsw-alias-border-l2); border-radius: 8px; padding: 9px 11px; font-size: 12px; line-height: 1.65; background: var(--dsw-alias-bg-layer-2); }
.qqb-kv { display: grid; grid-template-columns: auto 1fr; gap: 3px 12px; font-size: 12px; }
.qqb-k { color: var(--dsw-alias-label-secondary); }
.qqb-badge { display: inline-block; padding: 1px 8px; border-radius: 999px; font-size: 12px; border: 1px solid var(--dsw-alias-border-l1); color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-bg-layer-2); }
.qqb-badge.test { border-color: color-mix(in srgb, var(--dsw-alias-state-success-primary) 55%, transparent); color: var(--dsw-alias-state-success-primary); background: color-mix(in srgb, var(--dsw-alias-state-success-primary) 14%, transparent); }
.qqb-mono { font-family: ui-monospace, Consolas, monospace; word-break: break-all; }
.qqb-footer { display: flex; justify-content: flex-end; align-items: center; gap: 10px; }
.qqb-toast { color: var(--dsw-alias-state-success-primary); font-size: 12px; }
.qqb-err { color: var(--dsw-alias-state-error-primary); font-size: 12px; line-height: 1.6; }
.qqb-quiet-list { display: flex; flex-direction: column; gap: 8px; margin-top: 6px; }
.qqb-quiet-slot { border: 1px solid var(--dsw-alias-border-l1); border-radius: 8px; padding: 8px 10px; display: flex; flex-direction: column; gap: 7px; background: var(--dsw-alias-bg-layer-2); }
.qqb-days { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
.qqb-day { border: 1px solid var(--dsw-alias-border-l2); background: transparent; color: var(--dsw-alias-label-secondary); border-radius: 999px; width: 26px; height: 22px; font-size: 11.5px; cursor: pointer; font-family: inherit; padding: 0; }
.qqb-day.on { background: transparent; background: color-mix(in srgb, var(--dsw-alias-brand-primary) 20%, var(--dsw-alias-bg-layer-1)); border-color: var(--dsw-alias-brand-primary); border-color: color-mix(in srgb, var(--dsw-alias-brand-primary) 60%, var(--dsw-alias-border-l2)); color: var(--dsw-alias-label-primary); font-weight: 600; }
`;

    /* ------------------------------- helpers ------------------------------- */

    async function api(path, body) {
      const init = { method: body === undefined ? 'GET' : 'POST', headers: {} };
      if (body !== undefined) {
        init.headers['content-type'] = 'application/json';
        init.headers['x-dsh-QQntFishbowl'] = '1';
        init.body = JSON.stringify(body);
      }
      const response = await fetch(API + path, init);
      let data = null;
      try {
        data = await response.json();
      } catch {
        data = null;
      }
      if (!response.ok || (data && data.ok === false)) {
        const error = new Error((data && (data.error || data.result?.error)) || `HTTP ${response.status}`);
        error.status = response.status;
        error.data = data || {};
        throw error;
      }
      return data || {};
    }

    function setIn(obj, path, value) {
      if (path.length === 0) return value;
      const [key, ...rest] = path;
      const source = obj && typeof obj === 'object' ? obj : {};
      const copy = Array.isArray(source) ? [...source] : { ...source };
      copy[key] = setIn(source[key], rest, value);
      return copy;
    }

    const WEEKDAY_LABELS = ['一', '二', '三', '四', '五', '六', '日'];

    function looksConnected(status) {
      if (!status) return 'off';
      if (status.running && status.chat) return 'on';
      if (status.running || status.connecting) return 'busy';
      if (status.lastError) return 'err';
      return 'off';
    }

    function statusText(t, status) {
      if (!status) return t('loading');
      if (status.running && status.chat) return t('status.connected');
      if (status.running) return t('status.nochat');
      if (status.connecting) return t('status.connecting');
      return t('status.off');
    }

    function splitList(value) {
      return String(value ?? '')
        .split(/[,，\s]+/)
        .map((item) => item.trim())
        .filter(Boolean);
    }

    // 会话名/昵称可以合法地包含空格，只有逗号、中文逗号和换行才是分隔符。
    function splitNameList(value) {
      return String(value ?? '')
        .split(/[,，\n]+/)
        .map((item) => item.trim())
        .filter(Boolean);
    }

    function listsFromConfig(cfg) {
      return {
        keywords: (cfg?.talk?.keywords || []).join(', '),
        chats: (cfg?.access?.allowChats || []).join('\n'),
        deny: (cfg?.access?.denySenders || []).join('\n'),
        mute: (cfg?.talk?.muteKeywords || []).join('\n'),
      };
    }

    const HOLIDAY_SOURCE_LABELS = {
      'holiday-cn': '国务院放假日历',
      timor: 'timor 接口',
      builtin: '内置表',
      custom: '自定义',
    };

    function stampTime(value) {
      const ms = Number(value) || 0;
      if (!ms) return '—';
      const date = new Date(ms);
      const pad = (n) => String(n).padStart(2, '0');
      return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
    }

    /** 静默卡片里「节假日表」那一行的说明。 */
    function holidayLabel(info, custom = []) {
      if (!info) return '读取中…';
      const tables = Array.isArray(info.tables) ? info.tables : [];
      const parts = [];
      const builtin = Array.isArray(info.builtinYears) && info.builtinYears.length ? info.builtinYears.join('、') : '—';
      parts.push(tables.length ? `已联网同步 ${tables.map((item) => item.year).join('、')}` : `仅内置 ${builtin}`);
      if (Array.isArray(custom) && custom.length) parts.push(`自定义 ${custom.length} 条`);
      if (info.lastError) parts.push('上次同步失败');
      return parts.join(' · ');
    }

    /** 同步状态 + 今天到底是什么日子。 */
    function holidayStatus(info) {
      if (!info) return '';
      const today = info.today || {};
      const label = today.holiday
        ? today.label || '节假日'
        : today.workday
          ? '调休上班'
          : '普通工作日';
      const sourceName = HOLIDAY_SOURCE_LABELS[today.source] || today.source || '—';
      const parts = [`今天：${label}（${sourceName}）`];
      const tables = Array.isArray(info.tables) ? info.tables : [];
      if (tables.length) {
        const latest = tables[tables.length - 1];
        parts.push(`已同步 ${tables.map((item) => item.year).join('、')} 年，最近一次 ${stampTime(latest.fetchedAt)}`);
      }
      if (info.lastError) parts.push(`上次同步失败：${info.lastError}`);
      return parts.join(' · ');
    }

    function formatBytes(bytes) {
      const value = Number(bytes) || 0;
      if (value < 1024) return `${value} B`;
      if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
      return `${(value / (1024 * 1024)).toFixed(2)} MB`;
    }

    function normalizeSlots(list, prefix, startFallback, endFallback, fallback) {
      if (Array.isArray(list) && list.length > 0) {
        return list.map((slot, index) => ({
          id: String(slot?.id ?? `${prefix}-${index + 1}`),
          label: String(slot?.label ?? ''),
          days: Array.isArray(slot?.days) ? slot.days.map(Number) : [],
          start: String(slot?.start ?? startFallback),
          end: String(slot?.end ?? endFallback),
        }));
      }
      return (
        fallback ?? [{ id: `${prefix}-1`, label: '', days: [], start: startFallback, end: endFallback }]
      ).map((slot) => ({ ...slot }));
    }

    function fromConfig(cfg) {
      const safe = cfg || {};
      return {
        enabled: safe.enabled !== false,
        qqnt: {
          pollMs: safe.qqnt?.pollMs ?? 2500,
          autoConnect: safe.qqnt?.autoConnect !== false,
          testChat: safe.qqnt?.testChat ?? '',
        },
        model: {
          provider: safe.model?.provider ?? '',
          model: safe.model?.model ?? '',
          reasoningEffort: safe.model?.reasoningEffort ?? '',
          temperature: safe.model?.temperature ?? 0.9,
          maxTokens: safe.model?.maxTokens ?? 800,
          maxRequestBytes: Number(safe.model?.maxRequestBytes ?? 1048576) || 0,
        },
        persona: {
          name: safe.persona?.name ?? '蓝色大肥鱼',
          prompt: safe.persona?.prompt ?? '',
          systemPrompt: safe.persona?.systemPrompt ?? '',
        },
        memory: { enabled: safe.memory?.enabled !== false },
        auto: { ...(safe.auto || {}) },
        talk: {
          atMention: safe.talk?.atMention !== false,
          nameMention: safe.talk?.nameMention !== false,
          question: safe.talk?.question !== false,
          keywords: safe.talk?.keywords ?? [],
          wakeProbability: safe.talk?.wakeProbability ?? 0.05,
          observeMs: safe.talk?.observeMs ?? 8000,
          onMentionObserveMs: safe.talk?.onMentionObserveMs ?? 1500,
          wakeWindowMinutes: safe.talk?.wakeWindowMinutes ?? 1,
          maxWakePerWindow: safe.talk?.maxWakePerWindow ?? 1,
          noActionLimit: safe.talk?.noActionLimit ?? 3,
          engageWindowMs: safe.talk?.engageWindowMs ?? 120000,
          maxRounds: safe.talk?.maxRounds ?? 3,
          perSay: safe.talk?.perSay ?? 3,
          preSleepWaitMs: safe.talk?.preSleepWaitMs ?? 180000,
          privateQuietMs: safe.talk?.privateQuietMs ?? 120000,
          sleepMinMs: safe.talk?.sleepMinMs ?? 60000,
          sleepMaxMs: safe.talk?.sleepMaxMs ?? 0,
          // 这两项以前漏在 fromConfig 里：保存时拿不到值 → 服务端只能回落默认值，
          // 表现就是「设置页输入的安静关键词存不住」。
          muteKeywords: Array.isArray(safe.talk?.muteKeywords) ? safe.talk.muteKeywords : ['鱼鱼house'],
          muteMs: safe.talk?.muteMs ?? 300000,
        },
        proactive: { ...(safe.proactive || {}) },
        access: {
          allowAll: safe.access?.allowAll !== false,
          allowChats: safe.access?.allowChats ?? [],
          denySenders: safe.access?.denySenders ?? [],
        },
        quiet: {
          enabled: safe.quiet?.enabled === true,
          slots: normalizeSlots(safe.quiet?.slots, 'quiet', '01:00', '07:00'),
          peak: {
            enabled: safe.quiet?.peak?.enabled !== false,
            pausePolling: safe.quiet?.peak?.pausePolling !== false,
            slots: normalizeSlots(safe.quiet?.peak?.slots, 'peak', '09:00', '12:00', [
              { id: 'peak-1', label: '高峰·上午', days: [1, 2, 3, 4, 5], start: '09:00', end: '12:00' },
              { id: 'peak-2', label: '高峰·下午', days: [1, 2, 3, 4, 5], start: '14:00', end: '18:00' },
            ]),
          },
        },
        holidays: {
          custom: Array.isArray(safe.holidays?.custom) ? safe.holidays.custom.slice() : [],
        },
        tasks: (Array.isArray(safe.tasks) ? safe.tasks : []).map((task, index) => ({
          ...(task && typeof task === 'object' ? task : {}),
          id: String(task?.id ?? `task-${index + 1}`),
          label: String(task?.label ?? ''),
          time: String(task?.time ?? '09:00'),
          days: Array.isArray(task?.days) ? task.days.slice() : [],
          target: String(task?.target ?? ''),
          prompt: String(task?.prompt ?? ''),
          enabled: task?.enabled !== false,
          once: task?.once === true,
        })),
        sticker: {
          enabled: safe.sticker?.enabled !== false,
          maxPerTurn: Number.isFinite(Number(safe.sticker?.maxPerTurn)) ? Number(safe.sticker.maxPerTurn) : 5,
        },
        debug: {
          dryRun: safe.debug?.dryRun === true,
          verbose: safe.debug?.verbose !== false,
        },
        contextTtl: {
          retentionHours: Number(safe.contextTtl?.retentionHours) || 72,
          keepMinVisible: Number(safe.contextTtl?.keepMinVisible) || 6,
          scheduleTime: String(safe.contextTtl?.scheduleTime || '04:00'),
        },
      };
    }

    /* ------------------------------ components ----------------------------- */

    function Card({ title, desc, children }) {
      return h(
        'section',
        { className: 'qqb-card' },
        title ? h('div', { className: 'qqb-card-title' }, title) : null,
        desc ? h('div', { className: 'qqb-card-desc' }, desc) : null,
        children,
      );
    }

    /** "11-21 09:00" for a millisecond timestamp. */
    function formatMoment(ms) {
      const value = Number(ms);
      if (!Number.isFinite(value) || value <= 0) return '';
      const date = new Date(value);
      const pad = (part) => String(part).padStart(2, '0');
      return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
    }

    function Row({ label, hint, children, stack }) {
      return h(
        'div',
        { className: stack ? 'qqb-row stack' : 'qqb-row' },
        h('div', { className: 'qqb-label' }, h('span', { className: 'qqb-label-text' }, label), hint ? h('span', { className: 'qqb-hint' }, hint) : null),
        children,
      );
    }

    function Switch({ checked, onChange, disabled }) {
      return h('button', {
        type: 'button',
        className: checked ? 'qqb-switch on' : 'qqb-switch',
        'aria-pressed': checked ? 'true' : 'false',
        disabled,
        onClick: () => onChange(!checked),
      });
    }

    function TextInput({ value, onChange, placeholder, wide, num }) {
      return h('input', {
        className: `qqb-input${wide ? ' wide' : ''}${num ? ' num' : ''}`,
        value: value ?? '',
        placeholder: placeholder || '',
        onChange: (event) => onChange(event.target.value),
      });
    }

    function NumberInput({ value, onChange, min, max, step }) {
      return h('input', {
        className: 'qqb-input num',
        type: 'number',
        value: Number.isFinite(value) ? value : '',
        min,
        max,
        step: step ?? 1,
        onChange: (event) => {
          const raw = event.target.value;
          onChange(raw === '' ? 0 : Number(raw));
        },
      });
    }

    function Slider({ value, onChange, min = 0, max = 10, step = 0.1 }) {
      return h('input', {
        className: 'qqb-range',
        type: 'range',
        min,
        max,
        step,
        value: Number.isFinite(value) ? value : min,
        onChange: (event) => onChange(Number(event.target.value)),
      });
    }

    function TextArea({ value, onChange, placeholder, rows }) {
      return h('textarea', {
        className: 'qqb-textarea',
        rows: rows ?? 4,
        value: value ?? '',
        placeholder: placeholder || '',
        onChange: (event) => onChange(event.target.value),
      });
    }

    /** Reusable editor for a list of weekday-scoped time windows (quiet or peak). */
    function SlotEditor({ slots, onChange, prefix, labelPlaceholder, actions }) {
      const list = Array.isArray(slots) ? slots : [];
      const makeId = () => `${prefix || 'slot'}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      const update = (index, patch) => onChange(list.map((slot, position) => (position === index ? { ...slot, ...patch } : slot)));
      const append = (slot) => {
        if (list.length >= 24) return;
        onChange([...list, slot || { id: makeId(), label: '', days: [], start: '09:00', end: '12:00' }]);
      };
      const remove = (index) => {
        if (list.length <= 1) return;
        onChange(list.filter((_slot, position) => position !== index));
      };
      const toggleDay = (index, day) => {
        onChange(
          list.map((slot, position) => {
            if (position !== index) return slot;
            const days = (slot.days || []).includes(day)
              ? slot.days.filter((item) => item !== day)
              : [...(slot.days || []), day].sort((a, b) => a - b);
            return { ...slot, days };
          }),
        );
      };

      return h(
        'div',
        { className: 'qqb-quiet-list' },
        list.map((slot, index) =>
          h(
            'div',
            { className: 'qqb-quiet-slot', key: slot.id || index },
            h(
              'div',
              { className: 'qqb-hstack', style: { justifyContent: 'space-between', alignItems: 'center' } },
              h(
                'div',
                { className: 'qqb-hstack' },
                h(TextInput, { value: slot.start, onChange: (value) => update(index, { start: value }), placeholder: '09:00' }),
                h('span', { className: 'qqb-hint' }, '→'),
                h(TextInput, { value: slot.end, onChange: (value) => update(index, { end: value }), placeholder: '12:00' }),
              ),
              h(
                'button',
                { type: 'button', className: 'qqb-btn', onClick: () => remove(index), disabled: list.length <= 1 },
                '删除',
              ),
            ),
            h(
              'div',
              { className: 'qqb-days' },
              [1, 2, 3, 4, 5, 6, 7].map((day) =>
                h(
                  'button',
                  {
                    type: 'button',
                    key: day,
                    className: `qqb-day${(slot.days || []).includes(day) ? ' on' : ''}`,
                    onClick: () => toggleDay(index, day),
                  },
                  WEEKDAY_LABELS[day - 1],
                ),
              ),
              h('span', { className: 'qqb-hint' }, (slot.days || []).length === 0 ? '（未选 = 每天）' : ''),
            ),
            h(TextInput, {
              value: slot.label,
              onChange: (value) => update(index, { label: value }),
              placeholder: labelPlaceholder || '备注（可选）',
            }),
          ),
        ),
        h(
          'div',
          { className: 'qqb-hstack', style: { marginTop: '8px' } },
          h('button', { type: 'button', className: 'qqb-btn', onClick: () => append() }, '添加时段'),
          (actions || []).map((action) =>
            h(
              'button',
              {
                type: 'button',
                key: action.label,
                className: 'qqb-btn',
                onClick: () => action.onClick(append, list, onChange),
              },
              action.label,
            ),
          ),
        ),
      );
    }

    /* ----------------------------- task editor ----------------------------- */

    /** Editor for scheduled tasks: pick a time + weekdays, write what should be said. */
    function TaskEditor({ tasks, onChange, onRun, onReset, live, busy }) {
      const list = Array.isArray(tasks) ? tasks : [];
      const makeId = () => `task-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
      const update = (index, patch) => onChange(list.map((task, position) => (position === index ? { ...task, ...patch } : task)));
      const append = () => {
        if (list.length >= 30) return;
        onChange([...list, { id: makeId(), label: '', time: '09:00', days: [], prompt: '', enabled: true, once: false }]);
      };
      const remove = (index) => onChange(list.filter((_task, position) => position !== index));
      const toggleDay = (index, day) => {
        update(index, {
          days: (list[index].days || []).includes(day)
            ? list[index].days.filter((item) => item !== day)
            : [...(list[index].days || []), day].sort((a, b) => a - b),
        });
      };
      const info = (task) => (live || {})[task.id] || null;

      return h(
        'div',
        { className: 'qqb-quiet-list' },
        list.length === 0 ? h('div', { className: 'qqb-hint' }, '还没有定时任务。点下面的「添加任务」建一条。') : null,
        list.map((task, index) =>
          h(
            'div',
            { className: 'qqb-quiet-slot', key: task.id || index },
            h(
              'div',
              { className: 'qqb-hstack', style: { justifyContent: 'space-between', alignItems: 'center' } },
              h(
                'div',
                { className: 'qqb-hstack' },
                h(TextInput, { value: task.time, onChange: (value) => update(index, { time: value }), placeholder: '09:00' }),
                h('span', { className: 'qqb-hint' }, '发送'),
              ),
              h(
                'div',
                { className: 'qqb-hstack' },
                h(Switch, { checked: task.enabled !== false, onChange: (value) => update(index, { enabled: value }) }),
                h('button', { type: 'button', className: 'qqb-btn', disabled: busy === `task-${task.id}`, onClick: () => onRun(task) }, busy === `task-${task.id}` ? '发送中…' : '现在发'),
                h('button', { type: 'button', className: 'qqb-btn', onClick: () => remove(index) }, '删除'),
              ),
            ),
            h(
              'div',
              { className: 'qqb-days' },
              [1, 2, 3, 4, 5, 6, 7].map((day) =>
                h(
                  'button',
                  {
                    type: 'button',
                    key: day,
                    className: `qqb-day${(task.days || []).includes(day) ? ' on' : ''}`,
                    onClick: () => toggleDay(index, day),
                  },
                  WEEKDAY_LABELS[day - 1],
                ),
              ),
              h('span', { className: 'qqb-hint' }, (task.days || []).length === 0 ? '（未选 = 每天）' : ''),
            ),
            h(TextArea, {
              rows: 3,
              value: task.prompt || '',
              onChange: (value) => update(index, { prompt: value }),
              placeholder: '任务内容：到点要让机器人说什么。例如「早上好，提醒大家今天上午 10 点开会」',
            }),
            h(TextInput, { value: task.label || '', onChange: (value) => update(index, { label: value }), placeholder: '备注（可选），例如「早安」' }),
            h(
              'div',
              { className: 'qqb-hint' },
              (() => {
                const meta = info(task);
                if (!meta) return task.enabled === false ? '已停用' : '';
                const parts = [];
                parts.push(meta.enabled === false ? '已停用' : '启用中');
                if (meta.nextRunAt) parts.push(`下次 ${formatMoment(meta.nextRunAt)}`);
                if (meta.lastRunAt) parts.push(`上次 ${formatMoment(meta.lastRunAt)}（共 ${meta.runs} 次）`);
                // A due slot that cannot run right now says why, so "it never fires" is answerable
                // without reading the log.
                if (meta.blocked) parts.push(`现在跑不了：${meta.blocked}（一小时内会再试）`);
                else if (meta.due) parts.push('到点了，马上发');
                return parts.join(' · ');
              })(),
            ),
          ),
        ),
        h(
          'div',
          { className: 'qqb-hstack', style: { marginTop: '8px' } },
          h('button', { type: 'button', className: 'qqb-btn', onClick: append }, '添加任务'),
          h('button', { type: 'button', className: 'qqb-btn', onClick: () => onReset() }, '清空执行记录'),
        ),
      );
    }


    class SectionBoundary extends React.Component {
      constructor(props) {
        super(props);
        this.state = { error: null };
      }

      static getDerivedStateFromError(error) {
        return { error };
      }

      render() {
        if (this.state.error) {
          const message = String(this.state.error?.message ?? this.state.error);
          return h(
            'div',
            { className: 'qqb-root' },
            h(
              'div',
              { className: 'qqb-card' },
              h('div', { className: 'qqb-card-title' }, 'dsh-QQntFishbowl'),
              h('div', { className: 'qqb-err', style: { marginTop: '8px' } }, `页面渲染出错：${message}`),
              h(
                'button',
                {
                  type: 'button',
                  className: 'qqb-btn',
                  style: { marginTop: '10px' },
                  onClick: () => this.setState({ error: null }),
                },
                '重试',
              ),
            ),
          );
        }
        return this.props.children;
      }
    }

    function QqBotSection() {
      const [state, setState] = useState(null);
      const [draft, setDraft] = useState(null);
      const [lists, setLists] = useState({ keywords: '', chats: '', deny: '', mute: '' });
      const [tab, setTab] = useState('connect');
      const [error, setError] = useState('');
      const [toast, setToast] = useState('');
      const [busy, setBusy] = useState('');
      const [logs, setLogs] = useState([]);
      const [vision, setVision] = useState(null);
      const [stickerLib, setStickerLib] = useState(null);
      const [holidays, setHolidays] = useState(null);
      const [holidayBusy, setHolidayBusy] = useState(false);
      const [sessionInfo, setSessionInfo] = useState(null);
      const [contextInfo, setContextInfo] = useState(null);
      const [promptInfo, setPromptInfo] = useState(null);
      const [stickerBusy, setStickerBusy] = useState('');
      const [stickerTableOpen, setStickerTableOpen] = useState(false);
      const [stickerEdits, setStickerEdits] = useState({});
      const [simText, setSimText] = useState('在吗，随便聊两句呗');
      const [simSend, setSimSend] = useState(false);
      const [simResult, setSimResult] = useState(null);
      const [sendTarget, setSendTarget] = useState('');
      const [sendText, setSendText] = useState('');
      const [dataRoot, setDataRoot] = useState(null);
      const [rootPath, setRootPath] = useState('');
      const [rootBusy, setRootBusy] = useState('');
      const seqRef = useRef(0);
      const mountedRef = useRef(true);

      const applyState = useCallback((next, { resetDraft }) => {
        setState(next);
        if (resetDraft && next && next.config) {
          const cfg = fromConfig(next.config);
          setDraft(cfg);
          setLists(listsFromConfig(cfg));
        }
      }, []);

      const refresh = useCallback(
        async (resetDraft) => {
          try {
            const data = await api('/state');
            if (!mountedRef.current) return;
            applyState(data, { resetDraft });
            setError('');
          } catch (err) {
            if (mountedRef.current) setError(err?.message ?? String(err));
          }
        },
        [applyState],
      );

      const loadStickers = useCallback(async () => {
        try {
          const data = await api('/stickers');
          if (mountedRef.current) setStickerLib(data.library || null);
        } catch {
          /* the library endpoint is optional for the rest of the page */
        }
      }, []);

      const loadHolidays = useCallback(async () => {
        try {
          const data = await api('/holidays');
          if (mountedRef.current) setHolidays(data);
        } catch {
          /* the holiday endpoint is optional for the rest of the page */
        }
      }, []);

      const loadSessions = useCallback(async () => {
        try {
          const data = await api('/sessions');
          if (mountedRef.current) setSessionInfo(data);
        } catch {
          /* the session endpoint is optional for the rest of the page */
        }
      }, []);

      const loadContext = useCallback(async () => {
        try {
          const data = await api('/context');
          if (mountedRef.current) setContextInfo({ active: data.active || null, status: data.status || null });
        } catch {
          /* the context endpoint is optional for the rest of the page */
        }
      }, []);

      const loadPromptInfo = useCallback(async () => {
        try {
          const data = await api('/prompt/system');
          if (mountedRef.current) setPromptInfo(data);
        } catch {
          /* the prompt endpoint is optional for the rest of the page */
        }
      }, []);

      const loadDataRoot = useCallback(async () => {
        try {
          const data = await api('/data/root');
          if (mountedRef.current) setDataRoot(data);
        } catch {
          /* the data-root endpoint is optional for the rest of the page */
        }
      }, []);

      const migrateRoot = useCallback(
        async () => {
          if (rootBusy) return;
          const target = rootPath.trim();
          setRootBusy('正在复制并核对…');
          const complete = async () => {
            setToast(target ? '已复制并核对一致，数据目录已切换；旧目录保留在原处' : '已切回默认根；旧目录保留在原处');
            setRootPath('');
            await Promise.all([loadDataRoot(), refresh(true)]);
          };
          try {
            await api('/data/root', { path: target });
            await complete();
          } catch (error) {
            const data = error?.data || {};
            if (data.needRisk) {
              if (window.confirm(`${data.error || error?.message || '网络盘迁移风险较高'}\n\n仍要继续迁移到网络盘吗？`)) {
                try {
                  await api('/data/root', { path: target, riskAccepted: true });
                  await complete();
                } catch (retryError) {
                  setToast(retryError?.message || String(retryError));
                }
              } else {
                setToast(data.error || error?.message || '已取消迁移');
              }
            } else {
              setToast(error?.message || String(error));
            }
          } finally {
            if (mountedRef.current) setRootBusy('');
          }
        },
        [rootPath, rootBusy, refresh, loadDataRoot, setToast],
      );

      useEffect(() => {
        mountedRef.current = true;
        refresh(true);
        loadStickers();
        loadHolidays();
        loadSessions();
        loadContext();
        loadPromptInfo();
        loadDataRoot();
        api('/vision')
          .then((data) => {
            if (mountedRef.current) setVision(data);
          })
          .catch(() => {});
        const id = setInterval(() => {
          if (document.hidden) return;
          refresh(false);
        }, 3000);
        return () => {
          mountedRef.current = false;
          clearInterval(id);
        };
      }, [refresh]);

      useEffect(() => {
        if (tab !== 'logs') return undefined;
        let alive = true;
        const pull = async () => {
          if (document.hidden) return;
          try {
            const data = await api(`/logs?since=${seqRef.current}`);
            if (!alive) return;
            if (data.entries && data.entries.length > 0) {
              seqRef.current = data.seq || seqRef.current;
              setLogs((current) => current.concat(data.entries).slice(-220));
            } else if (data.seq) {
              seqRef.current = data.seq;
            }
          } catch {
            /* ignore polling errors */
          }
        };
        pull();
        const id = setInterval(pull, 1500);
        return () => {
          alive = false;
          clearInterval(id);
        };
      }, [tab]);

      const update = useCallback((path, value) => {
        setDraft((current) => (current ? setIn(current, path, value) : current));
        setToast('');
      }, []);

      const run = useCallback(
        async (name, action, successText) => {
          setBusy(name);
          setError('');
          try {
            const result = await action();
            if (successText) setToast(successText);
            return result;
          } catch (err) {
            setError(err?.message ?? String(err));
            return undefined;
          } finally {
            if (mountedRef.current) setBusy('');
          }
        },
        [],
      );

      const runTask = useCallback(
        async (task) => {
          const result = await run(`task-${task.id}`, () => api('/tasks/run', { id: task.id }), '');
          if (!result) return;
          if (result.ok) {
            setToast(`已发送到「${result.result?.chat ?? '当前会话'}」：${result.result?.text ?? ''}`.slice(0, 120));
            refresh();
          } else {
            setError(result.result?.error || result.error || '发送失败');
          }
        },
        [refresh, run],
      );

      const resetTasks = useCallback(async () => {
        const result = await run('tasks-reset', () => api('/tasks/reset', {}), '已清空执行记录');
        if (result) refresh();
      }, [refresh, run]);

      const personaPatch = useCallback(async () => {
        let systemPrompt = String(draft?.persona?.systemPrompt ?? '');
        try {
          // 与默认逐字相同就写空，免得把默认文案固化进账号配置。
          const defaults = await api('/prompt/defaults');
          const text = String(defaults?.defaults?.systemPrompt ?? defaults?.systemPrompt ?? '').trim();
          if (systemPrompt.trim() && text && systemPrompt.trim() === text) systemPrompt = '';
        } catch { /* 取不到默认就按用户输入保存 */ }
        // 只提交真正改变的字段：未改的 prompt/systemPrompt 若每次随 patch 重发，
        // 后端会把它当成提示词更新，普通保存也会打断回合并重建全部会话。
        const current = state?.config?.persona || {};
        const changed = {};
        if (draft.persona.name !== (current.name ?? '')) changed.name = draft.persona.name;
        if (draft.persona.prompt !== (current.prompt ?? '')) changed.prompt = draft.persona.prompt;
        if (systemPrompt !== String(current.systemPrompt ?? '')) changed.systemPrompt = systemPrompt;
        return changed;
      }, [draft, state]);
      const save = useCallback(async () => {
        if (!draft) return;
        const patch = {
          enabled: draft.enabled,
          qqnt: {
            pollMs: Number(draft.qqnt.pollMs),
            autoConnect: draft.qqnt.autoConnect,
            testChat: String(draft.qqnt.testChat ?? '').trim(),
          },
          model: {
            provider: draft.model.provider,
            model: draft.model.model,
            reasoningEffort: draft.model.reasoningEffort,
            temperature: Number(draft.model.temperature),
            maxTokens: Number(draft.model.maxTokens),
            maxRequestBytes: Math.max(0, Math.min(10 * 1024 * 1024, Math.round(Number(draft.model.maxRequestBytes) || 0))),
          },
          persona: await personaPatch(),
          auto: { ...draft.auto },
          talk: { ...draft.talk, keywords: splitList(lists.keywords), muteKeywords: splitNameList(lists.mute) },
          proactive: { ...draft.proactive },
          access: {
            allowAll: draft.access.allowAll,
            allowChats: splitNameList(lists.chats),
            denySenders: splitNameList(lists.deny),
          },
          quiet: {
            enabled: draft.quiet.enabled,
            slots: draft.quiet.slots.map((slot, index) => ({
              id: slot.id || `quiet-${index + 1}`,
              label: slot.label || '',
              days: slot.days,
              start: slot.start,
              end: slot.end,
            })),
            peak: {
              enabled: draft.quiet.peak.enabled,
              pausePolling: draft.quiet.peak.pausePolling,
            },
          },
          tasks: draft.tasks.map((task, index) => ({
            ...(task && typeof task === 'object' ? task : {}),
            id: task.id || `task-${index + 1}`,
            label: task.label || '',
            time: String(task.time || '').trim(),
            days: Array.isArray(task.days) ? task.days : [],
            target: String(task.target || '').trim(),
            prompt: String(task.prompt || ''),
            enabled: task.enabled !== false,
            once: task.once === true,
          })),
          sticker: {
            enabled: draft.sticker.enabled,
            maxPerTurn: Math.max(1, Math.min(8, Math.round(Number(draft.sticker.maxPerTurn) || 5))),
          },
          debug: { ...draft.debug },
          contextTtl: {
            retentionHours: Math.max(1, Math.min(8760, Math.round(Number(draft.contextTtl.retentionHours) || 72))),
            keepMinVisible: Math.max(1, Math.min(200, Math.round(Number(draft.contextTtl.keepMinVisible) || 6))),
            scheduleTime: String(draft.contextTtl.scheduleTime || '04:00').trim(),
          },
        };
        const result = await run('save', () => api('/config', { config: patch }), '已保存');
        if (result) {
          setState((current) => (current ? { ...current, config: result.config, status: result.status || current.status } : current));
          setDraft(fromConfig(result.config));
          setLists(listsFromConfig(fromConfig(result.config)));
          setToast('已保存');
          if (result.status) setState((current) => (current ? { ...current, status: result.status } : current));
          loadContext();
          loadPromptInfo();
        }
      }, [draft, lists, run, loadContext, loadPromptInfo]);

      const resetConfig = useCallback(async () => {
        if (!window.confirm('恢复默认配置？定时任务、表情库、账号绑定和统计数据都会保留；未保存的当前修改会丢失。')) return;
        const result = await run('config-reset', () => api('/config/reset', {}), '已恢复默认配置');
        if (!result) return;
        await refresh(true);
        loadContext();
        loadPromptInfo();
        loadSessions();
      }, [run, refresh, loadContext, loadPromptInfo, loadSessions]);

      const status = state?.status;
      const dot = looksConnected(status);
      const stats = state?.stats || {};
      const usage = state?.usage || {};
      const quietStatus = state?.quiet || null;
      const billingStatus = state?.billing || null;

      const tabs = [
        ['connect', 'tab.connect'],
        ['chat', 'tab.chat'],
        ['persona', 'tab.persona'],
        ['logs', 'tab.logs'],
      ];

      if (!state || !draft) {
        return h(
          'div',
          { className: 'qqb-root' },
          h('div', { className: 'qqb-card' }, error ? h('div', { className: 'qqb-err' }, error) : '加载中…'),
        );
      }

      // The sticker library lives under 自主聊天 → 说话与表情 → 表情库 now; the separate 表情库
      // tab is gone, so these two values are read early and shared with the meaning table.
      const stickerLibData = stickerLib || { items: [], total: 0, described: 0, syncedAt: '' };
      const stickerItems = Array.isArray(stickerLibData.items) ? stickerLibData.items : [];

      const stickerAction = (kind, label, extra = {}) =>
        h(
          'button',
          {
            type: 'button',
            className: 'qqb-btn',
            disabled: Boolean(extra.disabled) || stickerBusy === kind,
            onClick: extra.onClick,
          },
          stickerBusy === kind ? extra.busyLabel || '处理中…' : label,
        );

      const runStickerSync = () =>
        run('stickerSync', async () => {
          setStickerBusy('sync');
          try {
            const result = await api('/stickers/sync', {});
            await loadStickers();
            if (!result.authoritative || Number(result.partial) > 0) {
              const readable = Number.isFinite(Number(result.usable)) ? Number(result.usable) : Math.max(0, Number(result.panel) - Number(result.partial));
              setToast(`面板扫描不完整（可用 ${readable}/${result.panel}），旧图已全部保留，本轮未移出任何表情`);
            } else {
              const extra = Number(result.dropped) > 0 ? `，移出 ${result.dropped} 张已不在收藏的旧图` : '';
              setToast(`同步完成：库内 ${result.total} 张（本次新增 ${result.added}${extra}）`);
            }
          } finally {
            if (mountedRef.current) setStickerBusy('');
          }
        }, '同步完成');

      const runStickerDescribe = () =>
        run('stickerDescribe', async () => {
          setStickerBusy('describe');
          try {
            const result = await api('/stickers/describe', { limit: 6 });
            await loadStickers();
            setToast(`识别完成 ${result.done} 张，剩余 ${result.remaining} 张`);
          } finally {
            if (mountedRef.current) setStickerBusy('');
          }
        }, '识别完成');

      const runStickerReset = () =>
        run('stickerReset', async () => {
          setStickerBusy('reset');
          try {
            await api('/stickers/reset', {});
            await loadStickers();
            setStickerEdits({});
            setToast('表情库已清空，请重新同步');
          } finally {
            if (mountedRef.current) setStickerBusy('');
          }
        }, '已清空');

      // Hand-editing the meanings: one row per sticker, only the fields that steer the model.
      const stickerEditOf = (item) => ({
        title: item.title || '',
        desc: item.desc || '',
        mood: item.mood || '',
        tags: Array.isArray(item.tags) ? item.tags.join('、') : '',
        contexts: Array.isArray(item.contexts) ? item.contexts.join('、') : '',
        ...(stickerEdits[item.hash] || {}),
      });

      const saveStickerEdit = (item) =>
        run('stickerSave', async () => {
          const edit = stickerEditOf(item);
          await api('/stickers/update', {
            hash: item.hash,
            patch: {
              title: String(edit.title || '').trim(),
              desc: String(edit.desc || '').trim(),
              mood: String(edit.mood || '').trim(),
              tags: String(edit.tags || '').split(/[、,,]/).map((tag) => tag.trim()).filter(Boolean),
              contexts: String(edit.contexts || '').split(/[、,,]/).map((tag) => tag.trim()).filter(Boolean),
            },
          });
          setStickerEdits((current) => {
            const next = { ...current };
            delete next[item.hash];
            return next;
          });
          await loadStickers();
        }, '已保存');

      // 字段说明（方案 A）：五个框各写什么、写错会怎样，默认折叠。
      const stickerHints = {
        title: 'QQ 面板里的名字，可改；重名会自动加序号',
        mood: '2–6 个字，它传达的态度：无语 / 得意 / 委屈',
        desc: '一句话：画的是什么 + 大概想表达什么（20 字左右最好）',
        tags: '3–6 个短词，模型会拿它们匹配聊天内容：摸头、贴贴、可爱',
        contexts: '什么情况下适合发：被夸时、撒娇、安慰对方',
      };

      const stickerHelp = h(
        'details',
        { className: 'qqb-sticker-help' },
        h('summary', {}, '这些文字会被模型拿来挑表情（点开看每项写什么）'),
        h(
          'ul',
          { className: 'qqb-sticker-help-list' },
          h('li', {}, h('b', {}, '标题'), '：QQ 收藏面板里的名字，可以自己改；重名会自动加序号。'),
          h('li', {}, h('b', {}, '情绪'), '：2–6 个字，概括它传达的态度：无语 / 得意 / 委屈。'),
          h('li', {}, h('b', {}, '画面/含义'), '：一句话，先说画面再说意思：蓝毛小鲨鱼被摸头，眯眼享受。'),
          h('li', {}, h('b', {}, '标签'), '：3–6 个短词，模型会拿它们和聊天内容匹配：摸头、贴贴、可爱。'),
          h('li', {}, h('b', {}, '适用场景'), '：2–4 条，什么情况下适合发：被夸时、撒娇、安慰对方。'),
        ),
        h('div', { className: 'qqb-hint' }, '小提示：标签和场景里尽量用群里真会出现的词；写成长句反而匹配不到。'),
      );

      const stickerTable = h(
        'div',
        { className: 'qqb-sticker-table' },
        stickerHelp,
        stickerItems.length === 0
          ? h('div', { className: 'qqb-hint' }, '表情库还是空的，先点「同步收藏表情」。')
          : stickerItems.map((item) => {
              const edit = stickerEditOf(item);
              const editField = (key, placeholder, props = {}) =>
                h('input', {
                  type: 'text',
                  className: 'qqb-input',
                  placeholder,
                  title: stickerHints[key],
                  value: edit[key],
                  onChange: (event) => {
                    const value = event?.target?.value ?? '';
                    setStickerEdits((current) => ({ ...current, [item.hash]: { ...(current[item.hash] || {}), [key]: value } }));
                  },
                  ...props,
                });
              return h(
                'div',
                { key: item.hash, className: 'qqb-sticker-row' },
                item.hasImage
                  ? h('img', { className: 'qqb-sticker-thumb', src: `${API}/stickers/image?hash=${encodeURIComponent(item.hash)}`, alt: item.title })
                  : h('div', { className: 'qqb-sticker-thumb empty' }, '无图'),
                h(
                  'div',
                  { className: 'qqb-sticker-fields' },
                  h('div', { className: 'qqb-hstack' }, editField('title', '标题（可改，如：摸摸头）', { style: { flex: '1 1 120px' } }), editField('mood', '情绪（如：无语 / 得意）', { style: { flex: '1 1 100px' } })),
                  editField('desc', '画面/含义（如：蓝毛小鲨鱼被摸头，眯眼享受）'),
                  editField('tags', '标签（用、分隔，如：摸头、贴贴、可爱）'),
                  editField('contexts', '适用场景（用、分隔，如：被夸时、撒娇、安慰）'),
                  h(
                    'div',
                    { className: 'qqb-hstack' },
                    h('span', { className: 'qqb-hint' }, `用过 ${item.uses || 0} 次`),
                    h(
                      'button',
                      {
                        type: 'button',
                        className: 'qqb-btn tiny',
                        onClick: () =>
                          run('stickerToggle', async () => {
                            await api('/stickers/update', { hash: item.hash, patch: { enabled: item.enabled === false } });
                            await loadStickers();
                          }, '已更新'),
                      },
                      item.enabled === false ? '启用' : '停用',
                    ),
                    h('button', { type: 'button', className: 'qqb-btn tiny primary', onClick: () => saveStickerEdit(item) }, '保存'),
                  ),
                ),
              );
            }),
      );

      const header = h(
        'div',
        { className: 'qqb-head' },
        h(
          'div',
          {},
          h('div', { className: 'qqb-title' }, 'dsh-QQntFishbowl'),
          h(
            'div',
            { className: 'qqb-sub' },
            '以 Windows UI 自动化直接操作本机 QQNT 窗口收发消息：不注入、不改 QQ 文件，也不需要 NapCat / SnowLuma；后台运行，不抢你的键鼠。',
          ),
        ),
        h(
          'div',
          { className: 'qqb-hstack' },
          h(
            'span',
            { className: 'qqb-pill' },
            h('span', { className: `qqb-dot ${dot === 'on' ? 'on' : dot === 'err' ? 'err' : dot === 'busy' ? 'busy' : ''}` }),
            statusText((key) => DICT_ZH[key] || key, status),
          ),
          h(
            'button',
            {
              type: 'button',
              className: 'qqb-btn',
              title: '恢复插件内置默认值；保留定时任务、表情库、账号绑定和数据统计',
              disabled: busy === 'config-reset' || busy === 'save',
              onClick: resetConfig,
            },
            busy === 'config-reset' ? '恢复中…' : '恢复默认配置',
          ),
        ),
      );

      const notes = [];
      if (error) notes.push(h('div', { className: 'qqb-err', key: 'err' }, error));
      if (status?.lastError) notes.push(h('div', { className: 'qqb-note', key: 'last' }, `最近错误：${status.lastError}`));
      if (draft.debug.dryRun) notes.push(h('div', { className: 'qqb-note', key: 'dry' }, '演练模式：只生成回复并写入日志，不会真的发到 QQ。'));

      /* ------------------------------ connect tab ------------------------------ */

      const connectTab = h(
        'div',
        {},
        h(
          Card,
          { title: '连接状态', desc: '插件通过 Windows UI 自动化直接操作本机 QQNT 窗口收发消息：不注入、不修改 QQ 文件，也不需要 NapCat / SnowLuma。' },
          h(
            'div',
            { className: 'qqb-hstack', style: { justifyContent: 'space-between' } },
            h(
              'div',
              { className: 'qqb-kv' },
              h('span', { className: 'qqb-k' }, '登录账号'),
              h('span', {}, status?.self ? status.self : '—'),
              h('span', { className: 'qqb-k' }, '当前会话'),
              h('span', {}, status?.chat ? `${status.chat}${status.chatKind === 'group' ? '（群聊）' : '（私聊）'}` : '未打开会话'),
              h('span', { className: 'qqb-k' }, '窗口类型'),
              h(
                'span',
                { className: status?.mode === 'test' ? 'qqb-badge test' : 'qqb-badge' },
                status?.mode === 'test' ? '测试窗口（有消息就回）' : status?.mode === 'chat' ? '正常聊天窗口（按规则回）' : '未识别',
              ),
              h('span', { className: 'qqb-k' }, '统计'),
              h('span', {}, `收到 ${stats.received || 0} · 回复 ${stats.replied || 0} · 发送 ${stats.sent || 0} · 失败 ${stats.errors || 0}`),
              h('span', { className: 'qqb-k' }, '窗口'),
              h('span', {}, (() => {
                const geo = status?.geometry;
                const size = geo && geo.w > 0 ? `${geo.w}×${geo.h}` : '—';
                const scale = Number(status?.scale) > 0 ? Math.round(Number(status.scale) * 100) : 100;
                const flag = status?.minimized ? '已最小化（挂起）' : status?.connected ? '正常' : '未连接';
                return `${size} · 缩放 ${scale}% · ${flag}`;
              })()),
              h('span', { className: 'qqb-k' }, '账号'),
              h('span', {}, (() => {
                const account = state?.account;
                if (!account?.uin) return '未绑定：在 QQ 里登录并打开一个会话，插件会自动识别';
                const name = account.nickname ? ` · ${account.nickname}` : '';
                const pending = account.verified ? '' : ' · 待核对';
                return `#${account.uin}${name}${pending}`;
              })()),
              h('span', { className: 'qqb-k' }, '数据目录'),
              h('span', { className: 'qqb-mono' }, (() => {
                const account = state?.account;
                if (!account?.dir) return '—';
                const root = String(account.root || '');
                const rel = root && String(account.dir).startsWith(root) ? String(account.dir).slice(root.length).replace(/^[\\/]/, '') : account.dir;
                return rel || '—';
              })()),
            ),
            h(
              'div',
              { className: 'qqb-hstack' },
              h(
                'button',
                {
                  type: 'button',
                  className: 'qqb-btn primary',
                  disabled: busy === 'connect' || status?.connected,
                  onClick: () =>
                    run(
                      'connect',
                      async () => {
                        const result = await api('/connect', {});
                        setState((current) => (current ? { ...current, status: result.status } : current));
                        if (!result.ok) throw new Error(result.error || '连接失败');
                        return result;
                      },
                      '连接成功',
                    ),
                },
                '连接',
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'qqb-btn',
                  disabled: busy === 'disconnect' || (!status?.connected && !status?.desired),
                  onClick: () =>
                    run('disconnect', async () => {
                      const result = await api('/disconnect', {});
                      setState((current) => (current ? { ...current, status: result.status } : current));
                    }, '已断开'),
                },
                '断开',
              ),
              h(
                'button',
                {
                  type: 'button',
                  className: 'qqb-btn',
                  disabled: busy === 'account-detect',
                  onClick: () =>
                    run('account-detect', async () => {
                      const result = await api('/account/detect', {});
                      if (!result.ok) throw new Error(result.error || '没有识别到账号');
                      const next = await api('/state');
                      setState(next);
                      return result;
                    }, '账号已识别'),
                },
                '重新识别账号',
              ),
            ),
            h(
              'div',
              { className: 'qqb-hint', style: { marginTop: '6px' } },
              state?.account?.waiting
                ? `等待中：${state.account.waiting}`
                : '账号由 QQNT 的登录状态自动识别，插件不保存密码、也不启动 QQ：登录并打开任意会话后，资料会存到 accounts/<QQ号>/',
            ),
          ),
          h(Row, { label: '总开关', hint: '关闭后不再自动回复，连接仍可保留' }, h(Switch, { checked: draft.enabled, onChange: (value) => update(['enabled'], value) })),
          h(Row, { label: '轮询间隔', hint: '读取 QQ 窗口的间隔，毫秒；太大反应慢，太小耗 CPU', stack: true },
            h(NumberInput, { min: 400, max: 10000, step: 100, value: draft.qqnt.pollMs, onChange: (value) => update(['qqnt', 'pollMs'], value) })),
          h(Row, { label: '启动时自动连接', hint: 'DSH 启动后自动接管 QQ 窗口' }, h(Switch, { checked: draft.qqnt.autoConnect, onChange: (value) => update(['qqnt', 'autoConnect'], value) })),
          h(Row, { label: '测试窗口', hint: '这个会话里的消息一律直接回复，不做关键词/冷却/概率判断；其它窗口按正常规则聊天', stack: true },
            h(TextInput, { value: draft.qqnt.testChat, placeholder: '例如：测试好友', onChange: (value) => update(['qqnt', 'testChat'], value) })),
          h(Row, {
            label: 'DSH 会话',
            hint: `一个 QQ 会话对应一个 DSH 会话（聊天记录在 DSH 里可回看）。当前绑定 ${Object.keys(sessionInfo?.registry || {}).length} 个，磁盘上 ${(sessionInfo?.stored || []).length} 个。`,
            stack: true,
          },
            h('div', { className: 'qqb-hstack' },
              h('button', {
                type: 'button',
                className: 'qqb-btn danger',
                disabled: busy === 'sessions-reset',
                onClick: () => run('sessions-reset', async () => {
                  const result = await api('/sessions/reset', {});
                  await loadSessions();
                  return result;
                }, '已清空 QQ 会话'),
              }, '清空 QQ 会话'),
              h('button', { type: 'button', className: 'qqb-btn', onClick: () => loadSessions() }, '刷新列表'),
            ),
          ),
          h(
            'div',
            { className: 'qqb-note' },
            '提示：插件不会自己去搜索会话。请保持左侧会话列表打开，需要切窗口时点一下列表里的那一行，或者用左侧图标栏切换；当前窗口不是测试窗口时按正常聊天规则处理。',
          ),
        ),
        h(
          Card,
          {
            title: '数据目录',
            desc: '配置、聊天记录、表情与统计都存在这里；可按账号整体备份或搬走（settings.json 只存路径与账号绑定，永远留在默认根）。',
          },
          h(Row, { label: '当前目录', stack: true },
            h('div', { className: 'qqb-mono' }, dataRoot?.root || '—'),
            h('div', { className: 'qqb-hint', style: { marginTop: '4px' } },
              dataRoot?.custom ? '自定义目录（旧数据保留在原处）' : '默认目录'),
          ),
          h(Row, {
            label: '迁移到新路径',
            hint: '填一个全新的绝对路径，例如 D:\\dsh-QQntFishbowlData。只复制当前账号数据，旧目录原样保留、不会删除；把路径留空再点迁移 = 回默认根。目标账号目录已有内容时会拒绝，请换一个全新目录。',
            stack: true,
          },
            h('div', { className: 'qqb-hstack' },
              h(TextInput, { value: rootPath, placeholder: 'D:\\dsh-QQntFishbowlData', onChange: setRootPath }),
              h('button', {
                type: 'button',
                className: 'qqb-btn primary',
                disabled: Boolean(rootBusy),
                onClick: () => migrateRoot(),
              }, rootBusy || (rootPath.trim() ? '迁移' : '回默认根')),
            ),
            h('div', { className: 'qqb-hint', style: { marginTop: '6px' } },
              '迁移前确认当前会话已闲置（没有进行中的回合）。如果还连着 NTQQ，插件会先断开，复制并逐文件核对成功、切换到新目录后再自动重连；若不一致，会提示失败并继续使用旧目录。备份：整份复制 <数据目录>\\accounts\\<QQ号>\\ 即可。'),
          ),
        ),
                h(
          'div',
          { className: 'qqb-footer' },
          toast ? h('span', { className: 'qqb-toast' }, toast) : null,
          h('button', { type: 'button', className: 'qqb-btn primary', disabled: busy === 'save', onClick: save }, busy === 'save' ? '保存中…' : '保存'),
        ),
      );

      /* ------------------------------- chat tab -------------------------------- */

      const chatTab = h(
        'div',
        {},
        h(
          Card,
          {
            title: '什么时候会被叫醒',
            desc: '被叫到一定醒（@、叫名字、命中关键词、私聊），其余消息按概率与沉睡状态决定；醒来先等这句说完，再由模型判断接不接。',
          },
          h(Row, { label: '被 @ 或引用时叫醒' }, h(Switch, { checked: draft.talk.atMention !== false, onChange: (value) => update(['talk', 'atMention'], value) })),
          h(Row, { label: '被叫名字时叫醒' }, h(Switch, { checked: draft.talk.nameMention !== false, onChange: (value) => update(['talk', 'nameMention'], value) })),
          h(Row, { label: '有人提问时叫醒', hint: '群里出现问句（吗、怎么、为什么、多少、哪…）时醒来看一眼' }, h(Switch, { checked: draft.talk.question !== false, onChange: (value) => update(['talk', 'question'], value) })),
          h(
            Row,
            { label: '关键词', hint: '用逗号或空格分隔；命中即唤醒，不受概率和沉睡限制', stack: true },
            h(TextArea, { rows: 2, value: lists.keywords, onChange: (value) => setLists((current) => ({ ...current, keywords: value })) }),
          ),
          h(Row, { label: '普通消息唤醒概率', hint: '没被叫到时，随一条消息醒过来的概率' }, h('div', { className: 'qqb-hstack' }, h(NumberInput, { min: 0, max: 100, value: Math.round((draft.talk.wakeProbability || 0) * 100), onChange: (value) => update(['talk', 'wakeProbability'], Math.min(100, Math.max(0, value)) / 100) }), h('span', { className: 'qqb-hint' }, '%'))),
          h(Row, { label: '停顿多久再判断', hint: '最后一条消息之后这么久没人再说，才判断接不接（一群人在刷时会一直等）；被直接叫到时用右边那个短停顿' }, h('div', { className: 'qqb-hstack' }, h(NumberInput, { min: 0.5, max: 60, step: 0.5, value: Math.round((draft.talk.observeMs || 0) / 100) / 10, onChange: (value) => update(['talk', 'observeMs'], Math.round(Math.max(0.5, value) * 1000)) }), h('span', { className: 'qqb-hint' }, '秒'), h(NumberInput, { min: 0, max: 10, step: 0.1, value: Math.round((draft.talk.onMentionObserveMs || 0) / 100) / 10, onChange: (value) => update(['talk', 'onMentionObserveMs'], Math.round(Math.max(0, value) * 1000)) }), h('span', { className: 'qqb-hint' }, '秒（被叫到时）'))),
          ),
          h(
            Card,
            { title: '一轮怎么聊、什么时候睡', desc: '一轮没有时间上限：只说一句、想走就调 qq_sleep 退场，醒了接着用同一个会话。这里决定一次说几条、隔多久算「还在聊」，以及大家都不说话时什么时候睡。' },
          h(Row, { label: '一次发言最多几条', hint: '一次 qq_say 最多带几条（1–8）；只说一句就完，不会自动续说' }, h('div', { className: 'qqb-hstack' }, h(NumberInput, { min: 1, max: 8, value: draft.talk.perSay ?? 3, onChange: (value) => update(['talk', 'perSay'], value) }), h('span', { className: 'qqb-hint' }, '条'))),
          h(Row, { label: '刚聊完多久算接着聊', hint: '刚和你聊过的人，在这段时间内再说话会被直接唤醒（不同群同理），不用重新抽概率' }, h('div', { className: 'qqb-hstack' }, h(NumberInput, { min: 10, max: 3600, value: Math.round((draft.talk.engageWindowMs || 120000) / 1000), onChange: (value) => update(['talk', 'engageWindowMs'], value * 1000) }), h('span', { className: 'qqb-hint' }, '秒'))),
          h(
            Row,
            { label: '安静关键词', hint: '长回合进行中，有人这么说就当成「别插话」：立刻结束这一轮，并在下面这段时间里不再被唤醒；空闲时出现这些词不算（留空表示不启用）', stack: true },
            h(TextArea, {
              rows: 2,
              placeholder: '别说了, 闭嘴, 安静点',
              value: lists.mute,
              onChange: (value) => setLists((current) => ({ ...current, mute: value })),
            }),
          ),
          h(Row, { label: '安静多久', hint: '命中安静关键词后，这段时间内谁说话都不接' }, h('div', { className: 'qqb-hstack' }, h(NumberInput, { min: 1, max: 60, value: Math.round((draft.talk.muteMs || 0) / 60000), onChange: (value) => update(['talk', 'muteMs'], Math.max(1, value) * 60000) }), h('span', { className: 'qqb-hint' }, '分钟'))),
          h(Row, { label: '唤醒频率上限', hint: '防止一群人刷屏时被反复叫醒；被 @ / 引用 / 叫名字 / 命中关键词等直接唤醒不计入（一定醒）' }, h('div', { className: 'qqb-hstack' }, h('span', { className: 'qqb-hint' }, '每'), h(NumberInput, { min: 1, max: 1440, value: draft.talk.wakeWindowMinutes, onChange: (value) => update(['talk', 'wakeWindowMinutes'], value) }), h('span', { className: 'qqb-hint' }, '分钟最多'), h(NumberInput, { min: 1, max: 600, value: draft.talk.maxWakePerWindow, onChange: (value) => update(['talk', 'maxWakePerWindow'], value) }), h('span', { className: 'qqb-hint' }, '次'))),
          h(Row, { label: '不接话观望次数', hint: '同一长回合里累计不接话达到这个次数后，模型可以主动 qq_sleep 退场；成功发言会清零。达到次数不会自动睡，新的空等超时也可能撤回退场许可' }, h('div', { className: 'qqb-hstack' }, h(NumberInput, { min: 1, max: 20, value: draft.talk.noActionLimit, onChange: (value) => update(['talk', 'noActionLimit'], value) }), h('span', { className: 'qqb-hint' }, '次'))),
          h(Row, { label: '群聊沉睡前观察', hint: '大家都不说话了，这么长时间之后就进入沉睡' }, h('div', { className: 'qqb-hstack' }, h(NumberInput, { min: 1, max: 60, value: Math.round((draft.talk.preSleepWaitMs || 0) / 60000), onChange: (value) => update(['talk', 'preSleepWaitMs'], value * 60000) }), h('span', { className: 'qqb-hint' }, '分钟'))),
          h(Row, { label: '私聊沉睡前观察' }, h('div', { className: 'qqb-hstack' }, h(NumberInput, { min: 1, max: 60, value: Math.round((draft.talk.privateQuietMs || 0) / 60000), onChange: (value) => update(['talk', 'privateQuietMs'], value * 60000) }), h('span', { className: 'qqb-hint' }, '分钟'))),
          h(Row, { label: '潜水时长', hint: '0 分钟表示一直睡到被叫醒；私聊不受影响（私聊消息一律唤醒）' }, h('div', { className: 'qqb-hstack' }, h(NumberInput, { min: 0, max: 120, value: Math.round((draft.talk.sleepMinMs || 0) / 60000), onChange: (value) => update(['talk', 'sleepMinMs'], value * 60000) }), h('span', { className: 'qqb-hint' }, '~'), h(NumberInput, { min: 0, max: 120, value: Math.round((draft.talk.sleepMaxMs || 0) / 60000), onChange: (value) => update(['talk', 'sleepMaxMs'], value * 60000) }), h('span', { className: 'qqb-hint' }, '分钟'))),
          ),
          h(
            Card,
            { title: '主动找话', desc: '群里安静久了，偶尔自己醒来看一眼、起个话头。它同样受会话白名单和唤醒频率约束；不想让它乱开口就把概率调低。' },
          h(Row, { label: '启用', hint: '群里长时间没人说话时，偶尔自己醒来看一眼、起个话头' }, h(Switch, { checked: draft.proactive.enabled, onChange: (value) => update(['proactive', 'enabled'], value) })),
          h(Row, { label: '安静阈值' }, h('div', { className: 'qqb-hstack' }, h(NumberInput, { min: 1, max: 1440, value: Math.round((draft.proactive.idleThresholdMs || 0) / 60000), onChange: (value) => update(['proactive', 'idleThresholdMs'], value * 60000) }), h('span', { className: 'qqb-hint' }, '分钟'))),
          h(Row, { label: '检查间隔' }, h('div', { className: 'qqb-hstack' }, h(NumberInput, { min: 1, max: 1440, value: Math.round((draft.proactive.checkMinMs || 0) / 60000), onChange: (value) => update(['proactive', 'checkMinMs'], value * 60000) }), h('span', { className: 'qqb-hint' }, '~'), h(NumberInput, { min: 1, max: 1440, value: Math.round((draft.proactive.checkMaxMs || 0) / 60000), onChange: (value) => update(['proactive', 'checkMaxMs'], value * 60000) }), h('span', { className: 'qqb-hint' }, '分钟'))),
          h(Row, { label: '起话头概率' }, h('div', { className: 'qqb-hstack' }, h(NumberInput, { min: 0, max: 100, value: Math.round((draft.proactive.probability || 0) * 100), onChange: (value) => update(['proactive', 'probability'], Math.min(100, Math.max(0, value)) / 100) }), h('span', { className: 'qqb-hint' }, '%'))),
        ),
        h(
          Card,
            { title: '说话与表情', desc: '收图时看不看图、以及机器人自己发表情的开关与每轮上限（语气和条数由会话头里的固定规则决定，这一页不管）。' },
          h(Row, { label: '看图（接收图片）', hint: vision && vision.supported === false ? '当前模型不支持图片输入，开启也不会生效' : '有人发图或发表情包时，把图片裁出来交给模型看（模型需要支持图片输入）' }, h(Switch, { checked: draft.auto.readImages !== false, onChange: (value) => update(['auto', 'readImages'], value) })),
          h(Row, { label: '优先用原图', hint: '能从本机 QQ 的图片缓存里认回同一张图时，用原图代替截图（只读，不改 QQ 的文件）。缓存默认在「文档\Tencent Files\<QQ号>\nt_qq\nt_data\Pic」；换过位置或找不到时自动退回截图' }, h(Switch, { checked: draft.auto.preferOriginalImage !== false, onChange: (value) => update(['auto', 'preferOriginalImage'], value) })),
          h('div', { className: 'qqb-divider' }),
          h('div', { className: 'qqb-sectitle' }, '表情包'),
          h(
            'div',
            { className: 'qqb-card-desc' },
            '上面「看图」负责收：别人发的表情包会当作图片交给模型识别；这里负责发：机器人自己挑一张合适的表情发出去。两个开关互相独立，都关掉就只打字。',
          ),
          h(
            Row,
            { label: '发表情包', hint: '允许在合适的时候主动发一张收藏表情；表情库为空时自动只发文字' },
            h(Switch, { checked: !!draft.sticker.enabled, onChange: (next) => update(['sticker', 'enabled'], next) }),
          ),
          h(Row, { label: '表情节奏', hint: '每个会话各自计算：一轮最多发送几张；发不发由模型自己判断' }, h('div', { className: 'qqb-hstack' }, h(NumberInput, { min: 1, max: 8, value: Number(draft.sticker.maxPerTurn) || 5, onChange: (value) => update(['sticker', 'maxPerTurn'], value) }), h('span', { className: 'qqb-hint' }, '张/轮'))),
          h('div', { className: 'qqb-divider' }),
          h('div', { className: 'qqb-sectitle' }, '表情库'),
          h(
            'div',
            { className: 'qqb-card-desc' },
            `机器人在用到表情时会自己去库里挑（通过工具调取，不再把整库塞进对话）。库内 ${stickerLibData.total} 张 · 已识别含义 ${stickerLibData.described} 张 · 上次同步 ${
              stickerLibData.syncedAt ? new Date(stickerLibData.syncedAt).toLocaleString('zh-CN', { hour12: false }) : '从未'
            }`,
          ),
          h(
            'div',
            { className: 'qqb-hstack', style: { marginTop: '8px', flexWrap: 'wrap' } },
            stickerAction('sync', '同步收藏表情', { onClick: runStickerSync, busyLabel: '同步中…' }),
            stickerAction('describe', '识别含义', {
              onClick: runStickerDescribe,
              busyLabel: '识别中…',
              disabled: stickerLibData.described >= stickerLibData.total,
            }),
            stickerAction('reset', '清空表情库', { onClick: runStickerReset, busyLabel: '清空中…' }),
            h(
              'button',
              {
                type: 'button',
                className: stickerTableOpen ? 'qqb-btn primary' : 'qqb-btn',
                onClick: () => setStickerTableOpen((open) => !open),
              },
              stickerTableOpen ? '收起表情包含义表' : '打开表情包含义表',
            ),
          ),
          stickerTableOpen ? stickerTable : null,
        ),
        h(
          Card,
          {
            title: '静默时段',
            desc: '只放用户自定义的时段：可以配多个时间段（分别选星期几，跨零点自动识别），命中就完全不回复。高峰时段的规则静默由下方「高峰时段」负责，两边任一判定静默都优先静默。消息始终照常记录。',
          },
          h(
            'div',
            { className: 'qqb-row' },
            h(
              'div',
              { className: 'qqb-label' },
              h('span', { className: 'qqb-label-text' }, '启用静默'),
              h('span', { className: 'qqb-hint' }, '关闭后下面所有时段都不生效'),
            ),
            h(Switch, { checked: draft.quiet.enabled, onChange: (value) => update(['quiet', 'enabled'], value) }),
          ),
          quietStatus ? h('div', { className: 'qqb-note' }, `当前：${quietStatus.quiet ? '静默中' : '不在静默'} —— ${quietStatus.reason}`) : null,
          h('div', { className: 'qqb-hint' }, '这里只管你自定义的时段。高峰时段按计费规则静默（见下方「高峰时段」卡片），两边任一判定静默，这一轮都不会发言——静默优先，不受另一个模块影响。'),
          h(SlotEditor, {
            slots: draft.quiet.slots,
            prefix: 'quiet',
            labelPlaceholder: '备注（可选），例如「上午上班」「午休」',
            onChange: (slots) => setDraft((current) => (current ? { ...current, quiet: { ...current.quiet, slots } } : current)),
            actions: [
              {
                label: '生成「工作日 9:00-12:00 + 14:00-18:00」',
                onClick: (add) => {
                  const stamp = Date.now().toString(36);
                  add({ id: `quiet-${stamp}-1`, label: '上午上班', days: [1, 2, 3, 4, 5], start: '09:00', end: '12:00' });
                  add({ id: `quiet-${stamp}-2`, label: '下午上班', days: [1, 2, 3, 4, 5], start: '14:00', end: '18:00' });
                },
              },
            ],
          }),
        ),
        h(
          Card,
          { title: '高峰时段（省钱）', desc: '按公开计费规则算高峰：高峰期间可以选择不发言或少读消息；这里的法定节假日表决定哪些天按闲时计。静默时段与这里任一判定静默，都优先静默。' },
          h(
            'div',
            { className: 'qqb-card-desc' },
            'DeepSeek 没有「当前是否闲时」的接口，峰谷是公开的计费规则，这里按本机时间自己算：默认高峰＝周一至周五 9:00-12:00、14:00-18:00，法定节假日全天按闲时计。',
          ),
          billingStatus
            ? h(
                'div',
                { className: 'qqb-note' },
                `当前：${billingStatus.peak ? '高峰' : '闲时'} —— ${billingStatus.reason}`,
                billingStatus.nextChangeAt
                  ? `；下次切换：${formatMoment(billingStatus.nextChangeAt)} → ${billingStatus.nextPhase === 'peak' ? '高峰' : '闲时'}`
                  : '',
                billingStatus.paused ? '（已暂停读取 QQ 消息）' : '',
              )
            : null,
          h(
            Row,
            { label: '高峰时不发言', hint: '高峰时段一律不回复；闲时照常自主聊天' },
            h(Switch, { checked: draft.quiet.peak.enabled, onChange: (value) => update(['quiet', 'peak', 'enabled'], value) }),
          ),
          h(
            Row,
            { label: '高峰时暂停读取', hint: '彻底不读 QQ 窗口，最省资源；高峰期间到的消息不会被读到，也不会补回' },
            h(Switch, { checked: draft.quiet.peak.pausePolling, onChange: (value) => update(['quiet', 'peak', 'pausePolling'], value) }),
          ),
          h('div', { className: 'qqb-divider' }),
          h('div', { className: 'qqb-sectitle' }, '法定节假日'),
          h(
            'div',
            { className: 'qqb-card-desc' },
            '节假日与调休每年由国务院另行通知，日期并不固定：这里按联网同步的表判定（没同步过的年份才退回内置表）。法定节假日全天按闲时计，不算高峰。',
          ),
          h(
            'div',
            { className: 'qqb-row' },
            h(
              'div',
              { className: 'qqb-label' },
              h('span', { className: 'qqb-label-text' }, '节假日表'),
              h('span', { className: 'qqb-hint' }, holidayLabel(holidays, draft.holidays.custom)),
            ),
            h(
              'button',
              {
                type: 'button',
                className: 'qqb-btn',
                disabled: holidayBusy,
                onClick: () => {
                  run('holidaySync', async () => {
                    setHolidayBusy(true);
                    try {
                      const data = await api('/holidays/sync', {});
                      await loadHolidays();
                      setToast(`已同步 ${data.year ?? ''} 年节假日表（${data.source ?? ''}，放假 ${data.offDays ?? 0} 天、调休 ${data.workdays ?? 0} 天）`);
                    } catch (error) {
                      setToast(`同步失败：${error?.message ?? error}`);
                      await loadHolidays();
                    } finally {
                      if (mountedRef.current) setHolidayBusy(false);
                    }
                  });
                },
              },
              holidayBusy ? '同步中…' : '同步最新的节假日表',
            ),
          ),
          holidayStatus(holidays) ? h('div', { className: 'qqb-note' }, holidayStatus(holidays)) : null,
        ),
        h(
          Card,
          {
            title: '定时任务',
            desc: '到点让机器人按你写的内容生成并发出（不是照抄）。格式、语气、条数全部由任务内容决定：正文按行拆条，每行一条；插件不再追加「只发一条」之类规则。任务只会发到 QQ 里当前打开的会话，插件不切换会话。静默时段与高峰静默期间会跳过并留日志。',
          },
          h(TaskEditor, {
            tasks: draft.tasks,
            onChange: (tasks) => update(['tasks'], tasks),
            onRun: runTask,
            onReset: resetTasks,
            live: Object.fromEntries((state?.tasks || []).map((task) => [task.id, task])),
            busy,
          }),
        ),
h(
          Card,
          { title: '会话白名单', desc: '按「当前打开的会话名」匹配：群聊填群名，私聊填好友昵称。' },
          h(Row, { label: '放行全部', hint: '谨慎使用：任何能给它发消息的人都会触发回复' }, h(Switch, { checked: draft.access.allowAll, onChange: (value) => update(['access', 'allowAll'], value) })),
          h(Row, { label: '允许的会话', hint: '每行一个会话名，也可用逗号分隔；名称里的空格会原样保留', stack: true }, h(TextArea, { rows: 2, value: lists.chats, onChange: (value) => setLists((current) => ({ ...current, chats: value })), placeholder: '例如 示例群\n示例好友' })),
          h(Row, { label: '发言人黑名单', hint: '名单内的昵称永远不回复；每行一个昵称，也可用逗号分隔', stack: true }, h(TextArea, { rows: 2, value: lists.deny, onChange: (value) => setLists((current) => ({ ...current, deny: value })) })),
        ),
                h(
          'div',
          { className: 'qqb-footer' },
          toast ? h('span', { className: 'qqb-toast' }, toast) : null,
          h('button', { type: 'button', className: 'qqb-btn primary', disabled: busy === 'save', onClick: save }, busy === 'save' ? '保存中…' : '保存'),
        ),
      );

      /* ------------------------------- persona tab ----------------------------- */

      const personaTab = h(
        'div',
        {},
        h(
          Card,
          { title: '人设', desc: '这段文字会作为系统提示词，决定它怎么说话、什么性格。' },
          h(Row, { label: '昵称', hint: '被叫到名字时会优先回复；改这里会顺手把人设卡里的旧名字一起换掉' }, h(TextInput, { value: draft.persona.name, onChange: (value) => update(['persona', 'name'], value) })),
          h(Row, { label: '人设提示词', stack: true }, h(TextArea, { rows: 8, value: draft.persona.prompt, onChange: (value) => update(['persona', 'prompt'], value) })),
        ),
        h(
          Card,
          { title: '系统注入', desc: '这里显示会话头实际注入的内容：系统注入文本、人设提示词、固定行为规则合并在 DSH system prompt 的 dsh-QQntFishbowl-persona 一节（order 900）。与上面的人设提示词分工：这里写硬约束，人设写性格和说话方式。' },
          h(Row, { label: '系统注入文本', hint: '留空保存 = 使用默认三行硬约束；默认文本已直接显示在框里，修改并保存后立即重建会话生效。', stack: true }, h(TextArea, { rows: 6, value: draft.persona.systemPrompt || promptInfo?.defaultSystemPrompt || '', onChange: (value) => update(['persona', 'systemPrompt'], value) })),
          h(
            'div',
            { className: 'qqb-hint' },
            promptInfo?.systemPromptSource === 'custom'
              ? '当前使用：自定义系统注入文本。清空后保存会恢复默认。'
              : '当前使用：默认系统注入文本（配置为空）。',
          ),
          h(
            'div',
            { className: 'qqb-hint' },
            '实际拼接顺序：系统注入文本 → 人设提示词 → 固定行为规则。系统注入文本与人设之间单换行，人设与固定规则之间空一行；DSH 各节之间再以空行合并。节名 dsh-QQntFishbowl-persona 不会显示给模型。',
          ),
          h('div', { className: 'qqb-divider' }),
          h('div', { className: 'qqb-sectitle' }, '固定行为规则（只读）'),
          h('div', { className: 'qqb-hint' }, '始终拼在会话头末尾，用户不可修改。'),
          h('pre', { className: 'qqb-code' }, promptInfo?.fixedRules || '正在读取固定规则…'),
          h('div', { className: 'qqb-divider' }),
          h('div', { className: 'qqb-sectitle' }, '固定工具包与限制（只读）'),
          h('div', { className: 'qqb-hint' }, '工具定义作为 API tools 注入，不占用 system prompt 文本；这里显示当前保留/拒绝策略（显示与实际 restrict 同源）。'),
          h(
            'pre',
            { className: 'qqb-code' },
            promptInfo?.tools
              ? [
                  `【保留】${(promptInfo.tools.own || []).join('、')}`,
                  `【拒绝】${(promptInfo.tools.denied || []).join('、')}`,
                  ...(promptInfo.tools.rules || []).map((rule) => `• ${rule}`),
                ].join('\n')
              : '正在读取工具策略…',
          ),
        ),
        h(
          Card,
          { title: '记忆系统', desc: '关掉就回到「只用 DSH 会话自己的上下文」：不转写聊天、不生成摘要、不注入检索工具、不回填旧记录。适合接了外部记忆插件时使用。' },
          h(
            Row,
            { label: '启用记忆系统', hint: '切换时会先请它退场，等这一轮结束再重建会话（聊天记录本身不会丢）；关掉后仍然认得群里每个人的昵称 → QQ 号，也能照常聊天' },
            h(Switch, {
              checked: draft.memory?.enabled !== false,
              onChange: (value) => {
                if (!value && !window.confirm('关闭后 dsh-QQntFishbowl 不再写聊天记录、不生成摘要、也不给模型检索工具（磁盘上的旧记录不删）。确定关闭？')) return;
                run('memory', async () => {
                  const result = await api('/memory', { enabled: value });
                  setState((current) => (current ? { ...current, config: result.config } : current));
                  setDraft(fromConfig(result.config));
                }, value ? '记忆系统已开启' : '记忆系统已关闭');
              },
            }),
          ),
          h('div', { className: 'qqb-hint' }, '关掉不会删除 chats/ 下的旧文件；只读的历史接口（排查用）照常可用。'),
        ),
        h(
          Card,
          {
            title: '上下文保留',
            desc: '按时间裁剪 DSH 会话里模型能看到的对话：超过保留时长的旧前缀会被替换掉（聊天记录与磁盘转写都还在），而且只对「正在使用的那个 QQ 会话」生效。',
          },
          h(Row, { label: '触发时间', hint: '每天到这个时间点触发一次清理（24 小时制，本地时间）。到点时若会话空闲，会在下一次发消息时清理；若正在聊天，会等这一轮结束后、下一轮的第一个 step 再清理' }, h(TextInput, { value: draft.contextTtl.scheduleTime, placeholder: '04:00', onChange: (value) => update(['contextTtl', 'scheduleTime'], value) })),
          h(Row, { label: '保留时长（小时）', hint: '默认 72 小时（3 天）：保留最近 3 天的对话，更早的从上下文里清掉' }, h(NumberInput, { min: 1, max: 8760, value: draft.contextTtl.retentionHours, onChange: (value) => update(['contextTtl', 'retentionHours'], value) })),
          h(Row, { label: '至少保留消息数', hint: '即使全都过期，也至少留下这么多条可见消息，防止把上下文清空' }, h(NumberInput, { min: 1, max: 200, value: draft.contextTtl.keepMinVisible, onChange: (value) => update(['contextTtl', 'keepMinVisible'], value) })),
          h('div', { className: 'qqb-hint' }, '启用与关闭跟随上面的「记忆系统」总开关：关掉记忆就不再按时间裁剪，重新开启后按这里的时间与保留时长执行。'),
          h(
            'div',
            { className: 'qqb-card-desc', style: { marginTop: '8px', marginBottom: 0 } },
            contextInfo?.active
              ? `当前激活会话：${contextInfo.active.title}（${contextInfo.active.sessionId}）`
              : '当前没有正在使用的 QQ 会话：这项功能会在开始聊天后自动生效。',
            contextInfo?.status?.lastCleanup
              ? ` · 最近一次清理：${new Date(contextInfo.status.lastCleanup.at).toLocaleString()}，移除 ${contextInfo.status.lastCleanup.nodes ?? contextInfo.status.lastCleanup.removed ?? 0} 个节点`
              : '',
          ),
        ),
        h(
          Card,
          { title: '模型', desc: '模型、温度和看图能力现在都由会话自己决定（在 DSH 会话里设置），这里只保留一条保命用的请求体上限。' },
          h(
            Row,
            {
              label: '请求体上限',
              hint: '直连模型时（会话不可用或带图片）请求体超过这个大小就不再调用，直接回一条「503」；拖动到 0 表示不限制',
              stack: true,
            },
            h(
              'div',
              { className: 'qqb-range-row' },
              h(Slider, {
                min: 0,
                max: 10,
                step: 0.1,
                value: (Number(draft.model.maxRequestBytes) || 0) / (1024 * 1024),
                onChange: (mb) => update(['model', 'maxRequestBytes'], Math.round(mb * 1024 * 1024)),
              }),
              h(
                'span',
                { className: `qqb-range-value${draft.model.maxRequestBytes > 0 ? ' on' : ''}` },
                draft.model.maxRequestBytes > 0 ? `${((Number(draft.model.maxRequestBytes) || 0) / (1024 * 1024)).toFixed(1)} MB` : '不限制',
              ),
            ),
            h(
              'div',
              { className: 'qqb-hint' },
              usage.lastCall?.requestBytes
                ? `最近一次实际请求体：${formatBytes(usage.lastCall.requestBytes)}${usage.lastCall.ok ? '' : '（失败）'}`
                : '还没有调用记录，聊几句后这里会显示实际请求体大小',
            ),
          ),
        ),
h(
          Card,
          { title: '模型用量', desc: '每次生成回复都会记录请求体大小、Token 消耗与耗时；数据来自模型返回的 usage。' },
          h(
            'div',
            { className: 'qqb-kv' },
            h('span', { className: 'qqb-k' }, '调用次数'),
            h('span', {}, `${usage.calls || 0} 次${usage.failedCalls ? `（失败 ${usage.failedCalls}）` : ''}`),
            h('span', { className: 'qqb-k' }, 'Token'),
            h('span', {}, `输入 ${usage.inputTokens || 0} · 输出 ${usage.outputTokens || 0} · 合计 ${usage.totalTokens || 0}`),
            h('span', { className: 'qqb-k' }, '缓存'),
            h('span', {}, `命中读 ${usage.cacheReadTokens || 0} · 写入 ${usage.cacheWriteTokens || 0}${usage.reasoningTokens ? ` · 推理 ${usage.reasoningTokens}` : ''}`),
            h('span', { className: 'qqb-k' }, '请求体'),
            h('span', {}, `累计 ${formatBytes(usage.requestBytes || 0)}${usage.calls ? ` · 平均 ${formatBytes(Math.round((usage.requestBytes || 0) / usage.calls))}` : ''}`),
            h('span', { className: 'qqb-k' }, '耗时'),
            h('span', {}, usage.calls ? `累计 ${((usage.latencyMs || 0) / 1000).toFixed(1)} 秒 · 平均 ${Math.round((usage.latencyMs || 0) / usage.calls)} ms` : '—'),
            h('span', { className: 'qqb-k' }, '最近一次'),
            h(
              'span',
              {},
              usage.lastCall
                ? `${usage.lastCall.provider}/${usage.lastCall.model} · ${usage.lastCall.ok ? '成功' : '失败'} · 输入 ${usage.lastCall.inputTokens || 0} / 输出 ${usage.lastCall.outputTokens || 0} · ${formatBytes(usage.lastCall.requestBytes || 0)} · ${usage.lastCall.latencyMs} ms`
                : '暂无调用记录',
            ),
          ),
          h(
            'div',
            { className: 'qqb-hstack', style: { marginTop: '10px' } },
            h(
              'button',
              {
                type: 'button',
                className: 'qqb-btn',
                disabled: busy === 'usageReset',
                onClick: () =>
                  run(
                    'usageReset',
                    async () => {
                      await api('/usage/reset', {});
                      await refresh();
                    },
                    '用量已重置',
                  ),
              },
              '重置用量',
            ),
          ),
        ),
                h(
          'div',
          { className: 'qqb-footer' },
          toast ? h('span', { className: 'qqb-toast' }, toast) : null,
          h('button', { type: 'button', className: 'qqb-btn primary', disabled: busy === 'save', onClick: save }, busy === 'save' ? '保存中…' : '保存'),
        ),
      );

      /* -------------------------------- logs tab ------------------------------- */

      const logsTab = h(
        'div',
        {},
h(
          Card,
          { title: '调试', desc: '先演练再上线，可以确认提示词和触发规则的效果。' },
          h(Row, { label: '演练模式', hint: '只生成并写日志，不真的发到 QQ' }, h(Switch, { checked: draft.debug.dryRun, onChange: (value) => update(['debug', 'dryRun'], value) })),
          h(Row, { label: '记录跳过原因', hint: '日志里显示每轮为什么没说话' }, h(Switch, { checked: draft.debug.verbose, onChange: (value) => update(['debug', 'verbose'], value) })),
          h(Row, { label: '演练/直连上下文条数', hint: '只有直连模型（演练预览、会话不可用时）才用得上：带上最近多少条消息。真正的聊天回合用的是 DSH 会话自己的上下文' }, h(NumberInput, { min: 2, max: 80, value: draft.auto.contextWindow, onChange: (value) => update(['auto', 'contextWindow'], value) })),
        ),
        h(
          Card,
          { title: '手动发一条', desc: '不经过自动策略，直接以机器人身份发出去（需已连接）。' },
          h(
            'div',
            { className: 'qqb-hstack' },
            h(TextInput, { value: sendTarget, placeholder: '群号或 QQ 号', onChange: setSendTarget }),
            h('button', {
              type: 'button',
              className: 'qqb-btn primary',
              disabled: busy === 'send' || !sendTarget || !sendText,
              onClick: () =>
                run('send', async () => {
                  const chatType = String(sendTarget).length > 9 ? 'group' : 'private';
                  await api('/send', { chatType, target: sendTarget, text: sendText });
                  setSendText('');
                }, '已发送'),
            }, '发送'),
          ),
          h(TextInput, { value: sendText, wide: true, placeholder: '要发送的内容', onChange: setSendText }),
        ),
        h(
          Card,
          { title: '模拟一条消息', desc: '走完整的判定流程：先判断要不要回，再真的调模型生成。默认不发到 QQ；勾上「真的发出去」会进一次真实长回合——只有模型在回合里调用 qq_say 才会真的发出去（拿测试群或测试好友来试，别在正式群里点）。' },
          h(TextInput, { value: simText, wide: true, onChange: setSimText }),
          h(Row, { label: '真的发出去', hint: '发给 QQ 里当前打开的会话（测试窗口用这个）' }, h(Switch, { checked: simSend, onChange: setSimSend })),
          h(
            'div',
            { className: 'qqb-hstack', style: { marginTop: '8px' } },
            h('button', {
              type: 'button',
              className: 'qqb-btn',
              disabled: busy === 'simulate' || !simText,
              onClick: () =>
                run('simulate', async () => {
                  setSimResult(null);
                  const result = await api('/simulate', simSend
                    ? { text: simText, nickname: '测试群友', userId: '10001', send: true }
                    : { text: simText, nickname: '测试群友', userId: '10001', chatType: 'group', groupId: '123456' });
                  setSimResult(result);
                }),
            }, busy === 'simulate' ? (simSend ? '发送中…' : '生成中…') : '模拟'),
          ),
          simResult
            ? h(
                'div',
                { className: 'qqb-result', style: { marginTop: '10px' } },
                simResult.turn
                  ? h('div', {}, simResult.turn.said
                    ? `长回合结束：说了 ${simResult.turn.said} 次` + (simResult.turn.slept ? '，已退场' : '')
                    : '长回合结束：没有调用 qq_say，这一轮什么都没发')
                  : null,
                simResult.decision
                  ? h('div', {}, `判定：${simResult.decision?.reply ? '会回复' : '不回复'} — ${simResult.decision?.reason || ''}`)
                  : null,
                simResult.error ? h('div', { className: 'qqb-err' }, `生成失败：${simResult.error}`) : null,
                simResult.answer ? h('div', { style: { marginTop: '6px' } }, `生成内容：${simResult.answer}`) : null,
              )
            : null,
        ),
        h(
          Card,
          { title: '日志', desc: `最近 ${logs.length} 条` },
          h(
            'div',
            { className: 'qqb-logs' },
            logs.length === 0
              ? h('div', { className: 'qqb-hint' }, '暂无日志')
              : logs
                  .slice()
                  .reverse()
                  .map((entry) =>
                    h(
                      'div',
                      { key: entry.seq, className: `qqb-log ${entry.kind}` },
                      h('span', { className: 'qqb-log-time' }, new Date(entry.at).toLocaleTimeString('zh-CN', { hour12: false })),
                      h('span', { className: 'qqb-log-tag' }, entry.kind === 'reply' ? '发' : entry.kind === 'msg' ? '收' : entry.kind === 'error' ? '错' : '·'),
                      h('span', {}, entry.text),
                    ),
                  ),
          ),
          h(
            'div',
            { className: 'qqb-hstack', style: { marginTop: '10px' } },
            h('button', {
              type: 'button',
              className: 'qqb-btn',
              onClick: () =>
                run('clear', async () => {
                  await api('/logs/clear', {});
                  setLogs([]);
                  seqRef.current = 0;
                }, '已清空'),
            }, '清空日志'),
            h('button', {
              type: 'button',
              className: 'qqb-btn danger',
              onClick: () =>
                run('reset', async () => {
                  const result = await api('/stats/reset', {});
                  setState((current) => (current ? { ...current, stats: result.stats } : current));
                }, '已重置'),
            }, '重置统计'),
          ),
        ),
        h(
          'div',
          { className: 'qqb-footer' },
          toast ? h('span', { className: 'qqb-toast' }, toast) : null,
          h('button', { type: 'button', className: 'qqb-btn primary', disabled: busy === 'save', onClick: save }, busy === 'save' ? '保存中…' : '保存'),
        ),
      );
      const body = tab === 'connect' ? connectTab : tab === 'chat' ? chatTab : tab === 'persona' ? personaTab : logsTab;

      return h(
        'div',
        { className: 'qqb-root' },
        header,
        notes,
        h(
          'div',
          { className: 'qqb-tabs' },
          tabs.map(([id, key]) =>
            h('button', { key: id, type: 'button', className: id === tab ? 'qqb-tab active' : 'qqb-tab', onClick: () => setTab(id) }, DICT_ZH[key] || key),
          ),
        ),
        body,
      );
    }

    // 只有中文界面：字典只留一份，别的语言直接落到中文。
    const LABELS = {
      zh: DICT_ZH,
      'zh-CN': DICT_ZH,
      'zh-TW': DICT_ZH,
    };

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => {
          const cleanups = [];
          const style = document.createElement('style');
          style.dataset.qqBot = '1';
          style.textContent = CSS;
          document.head.appendChild(style);
          cleanups.push(() => style.remove());

          let t = (key) => LABELS.zh[key] || key;
          try {
            if (ctx.locale?.register) {
              for (const [locale, dict] of Object.entries(LABELS)) {
                const dispose = ctx.locale.register(NS, locale, dict);
                if (typeof dispose === 'function') cleanups.push(dispose);
              }
            }
            if (ctx.locale?.getLocale) {
              const pick = () => {
                const current = ctx.locale.getLocale?.();
                const id = typeof current === 'string' ? current : current?.id ?? current?.locale;
                const dict = LABELS[id] || LABELS.zh;
                t = (key) => dict[key] || LABELS.zh[key] || key;
              };
              pick();
              if (ctx.locale.subscribe) cleanups.push(ctx.locale.subscribe(pick));
            }
          } catch {
            /* locale is optional; fall back to the built-in dictionary */
          }

          const disposeSlot = ctx.slots.inject('settings.section', () =>
            ctx.slots.register(
              { name: 'settings.section', id: 'dsh-QQntFishbowl', order: 22, label: () => t('nav.label') },
              () => h(SectionBoundary, null, h(QqBotSection, { useRemoteAccess: () => true })),
            ),
          );
          if (typeof disposeSlot === 'function') cleanups.push(disposeSlot);

          return () => {
            for (const dispose of cleanups.reverse()) {
              try {
                dispose();
              } catch {
                /* ignore */
              }
            }
          };
        });
      },
    };
  },
});
