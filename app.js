/* 页面交互与渲染：控件 -> ReplayDrill 引擎 -> KPI / SVG / 表格 / 时间线。 */
(function () {
  'use strict';

  const $ = (selector) => document.querySelector(selector);
  const $$ = (selector) => Array.from(document.querySelectorAll(selector));

  const state = {
    result: null,
    seed: 2611928,
    activeTab: 'all',
    search: '',
    sort: 'priority',
    currentTime: 0,
    playing: false,
    speed: 1,
    expandedId: null,
    rafId: null,
    lastFrameTs: null,
    charts: { backlog: null, load: null },
    resizeTimer: null
  };

  const STATUS_META = {
    verified_committed: { cls: 'blue', label: '已核对 · 维护前成功' },
    held_unknown: { cls: 'warn', label: '状态未知 · 挂起对账' },
    succeeded_on_time: { cls: 'good', label: '按时成功' },
    succeeded_late: { cls: 'warn', label: '延迟后成功' },
    rejected_expired: { cls: 'critical', label: '过期 · 拒绝补放' },
    rejected_overload: { cls: 'critical', label: '高负载 · 主动弃保' },
    deferred_window: { cls: 'neutral', label: '延后至后续窗口' },
    deferred_in_flight: { cls: 'neutral', label: '窗口结束仍在队列' },
    checking: { cls: 'blue', label: '核对中' },
    duplicate_deduped: { cls: 'warn', label: '重复调用 · 幂等拦截' },
    duplicate_effect: { cls: 'critical', label: '重复生效风险' },
    sacrificed_timeout: { cls: 'critical', label: '过载超时 · 请求牺牲' },
    still_backlog: { cls: 'neutral', label: '窗口末仍积压' }
  };

  document.addEventListener('DOMContentLoaded', init);

  function init() {
    initTheme();
    bindControls();
    runSimulation();
    window.addEventListener('resize', () => {
      clearTimeout(state.resizeTimer);
      state.resizeTimer = setTimeout(renderCharts, 160);
    });
  }

  function initTheme() {
    const saved = localStorage.getItem('replay-drill-theme');
    const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
    const dark = saved ? saved === 'dark' : prefersDark;
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    updateThemeButton();
    $('#themeToggle').addEventListener('click', () => {
      const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark';
      document.documentElement.dataset.theme = next;
      localStorage.setItem('replay-drill-theme', next);
      updateThemeButton();
      renderCharts();
    });
  }

  function updateThemeButton() {
    const dark = document.documentElement.dataset.theme === 'dark';
    const btn = $('#themeToggle');
    btn.textContent = dark ? '☀ 浅色模式' : '◐ 深色模式';
    btn.setAttribute('aria-pressed', String(dark));
  }

  function bindControls() {
    const countRange = $('#countRange');
    const loadRange = $('#loadRange');
    const ceilingRange = $('#ceilingRange');
    const capacityRange = $('#capacityRange');

    countRange.addEventListener('input', () => { $('#countValue').textContent = countRange.value; });
    loadRange.addEventListener('input', () => { $('#loadValue').textContent = `${loadRange.value}%`; });
    ceilingRange.addEventListener('input', () => { $('#ceilingValue').textContent = `${ceilingRange.value}%`; });
    capacityRange.addEventListener('input', () => { $('#capacityValue').textContent = `${capacityRange.value} 点/分`; });

    $('#runBtn').addEventListener('click', runSimulation);
    $('#rerunTop').addEventListener('click', runSimulation);
    $('#newScenarioBtn').addEventListener('click', () => {
      state.seed = Math.floor(Math.random() * 1_000_000_000);
      runSimulation();
    });

    $('#speedSelect').addEventListener('change', (e) => { state.speed = Number(e.target.value); });
    $('#playPauseBtn').addEventListener('click', togglePlay);
    $('#timeRange').addEventListener('input', (e) => {
      pausePlayback();
      state.currentTime = Number(e.target.value);
      updatePlaybackView();
      updateChartPlayheads();
    });

    $('#resultTabs').addEventListener('click', (e) => {
      const tab = e.target.closest('.tab');
      if (!tab) return;
      state.activeTab = tab.dataset.tab;
      renderTabs();
      renderTable();
    });
    $('#searchInput').addEventListener('input', (e) => {
      state.search = e.target.value.trim().toLowerCase();
      renderTable();
    });
    $('#sortSelect').addEventListener('change', (e) => {
      state.sort = e.target.value;
      renderTable();
    });
    $('#opsTableBody').addEventListener('click', (e) => {
      const row = e.target.closest('.op-row');
      if (!row) return;
      const id = row.dataset.id;
      state.expandedId = state.expandedId === id ? null : id;
      renderTable();
    });
    $('#sacrificeList').addEventListener('click', (e) => {
      const item = e.target.closest('.sacrifice-item');
      if (!item) return;
      state.activeTab = 'sacrificed';
      state.search = '';
      $('#searchInput').value = '';
      state.expandedId = item.dataset.id;
      renderTabs();
      renderTable();
      $('.table-card').scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
    $('#conclusionCard').addEventListener('click', (e) => {
      const button = e.target.closest('[data-jump-tab]');
      if (!button) return;
      state.activeTab = button.dataset.jumpTab;
      renderTabs();
      renderTable();
      $('.table-card').scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  }

  function readConfig() {
    return {
      seed: state.seed,
      count: Number($('#countRange').value),
      initialLoadPct: Number($('#loadRange').value),
      controlledCeilingPct: Number($('#ceilingRange').value),
      drainPerMin: Number($('#capacityRange').value),
      allowExpiredReject: $('#expiredRejectToggle').checked,
      allowLoadReject: $('#loadRejectToggle').checked
    };
  }

  function runSimulation() {
    pausePlayback();
    const config = readConfig();
    state.result = window.ReplayDrill.runSimulation(config);
    state.currentTime = 0;
    state.expandedId = null;
    const range = $('#timeRange');
    range.max = state.result.config.horizonMin;
    range.value = '0';
    renderAll();
  }

  function renderAll() {
    renderKpis();
    renderConclusion();
    renderBenefit();
    renderTabs();
    renderTable();
    renderCharts();
    renderChartTables();
    updatePlaybackView();
    updateChartPlayheads();
  }

  function renderKpis() {
    const s = state.result.summary;
    const kpis = [
      {
        label: '先核对的未确认操作',
        value: s.needsCheck,
        unit: '笔',
        delta: `<span class="good">${s.c.verified} 笔核对已成功</span> · ${s.c.heldUnknown} 笔未知挂起`,
        sub: [`全量盲放产生 ${s.f.duplicateDeduped + s.f.duplicateEffect} 次重复调用`, `${s.f.duplicateEffect} 笔可能重复生效`]
      },
      {
        label: '当场补放业务收益',
        value: s.c.releasedGainWan.toFixed(1),
        unit: '万元',
        delta: `<span class="good">按时 ${s.c.onTime} 笔</span> · 延迟残值 ${s.c.late} 笔`,
        sub: [`核对锁定既有收益 ${s.c.verifiedValueWan.toFixed(1)} 万`, `总落袋 ${s.c.realizedValueWan.toFixed(1)} 万`]
      },
      {
        label: '受控峰值后端积压',
        value: s.c.peakBacklog,
        unit: '笔',
        delta: `<span class="good">较全量峰值下降 ${s.backlogReductionPct}%</span>`,
        sub: [`峰值负载 ${s.c.peakLoad}%`, `红线 ${state.result.config.controlledCeilingPct}%`]
      },
      {
        label: '全量放行过载牺牲',
        value: s.f.sacrificed,
        unit: '笔',
        delta: `<span class="critical">牺牲价值 ${s.f.sacrificedValueWan.toFixed(1)} 万元</span>`,
        sub: [`峰值积压 ${s.f.peakBacklog} 笔`, `峰值负载 ${s.f.peakLoad}%`]
      },
      {
        label: '受控拒绝 / 延后',
        value: `${s.c.rejected} / ${s.c.deferred + s.c.heldUnknown}`,
        unit: '笔',
        delta: `过期拒绝 ${s.c.rejectedExpired} · 负载弃保 ${s.c.rejectedOverload}`,
        sub: [`拒绝面值 ${s.c.rejectedValueWan.toFixed(1)} 万`, `延后/挂起价值 ${s.c.deferredValueWan.toFixed(1)} 万`]
      }
    ];

    $('#kpiGrid').innerHTML = kpis.map((k) => `
      <article class="kpi">
        <div class="kpi-label">${k.label}</div>
        <div class="kpi-value">${k.value}<span class="unit">${k.unit}</span></div>
        <div class="kpi-delta">${k.delta}</div>
        <div class="kpi-subnumbers">${k.sub.map((x) => `<span>${x}</span>`).join('')}</div>
      </article>
    `).join('');
  }

  function renderConclusion() {
    const s = state.result.summary;
    $('#conclusionCard').innerHTML = `
      <div class="conclusion-icon" aria-hidden="true">策</div>
      <div>
        <p class="conclusion-title">建议路径：核对前置 → 截止时间/价值排序 → 红线内准入 → 过期或不可期请求拒绝/延后</p>
        <p class="conclusion-text">
          本批 <strong>${s.needsCheck} 笔</strong>“维护前已执行未确认”已先核对：<strong>${s.c.verified} 笔</strong>确认成功并阻止重复补放，<strong>${s.c.heldUnknown} 笔</strong>状态未知挂起对账。
          当前策略可当场确认 <strong>${s.c.onTime} 笔按时成功</strong>，补放收益 <strong>${s.c.releasedGainWan.toFixed(1)} 万元</strong>，连同核对锁定共落袋 <strong>${s.c.realizedValueWan.toFixed(1)} 万元</strong>；
          主动拒绝 <strong>${s.c.rejected} 笔</strong>、延后/挂起 <strong>${s.c.deferred + s.c.heldUnknown} 笔</strong>，把峰值后端积压控制在 <strong>${s.c.peakBacklog} 笔</strong>（较全量降低 ${s.backlogReductionPct}%）。
          若 T0 立即全量，峰值积压为 <strong>${s.f.peakBacklog} 笔</strong>、负载指数 <strong>${s.f.peakLoad}%</strong>，并会牺牲 <strong>${s.f.sacrificed} 笔 / ${s.f.sacrificedValueWan.toFixed(1)} 万元</strong>，另有 <strong>${s.f.duplicateEffect} 笔</strong>可能重复生效。
        </p>
      </div>
      <div class="conclusion-actions">
        <button class="btn small primary" type="button" data-jump-tab="released">查看当场放行</button>
        <button class="btn small" type="button" data-jump-tab="sacrificed">查看过载牺牲</button>
      </div>
    `;
  }

  function valueSegments(kind) {
    const ops = state.result.ops;
    const totalWan = ops.reduce((sum, op) => sum + op.valueYuan, 0) / 10000;
    const sumWan = (rows) => rows.reduce((sum, op) => sum + op.valueYuan, 0) / 10000;

    let segments;
    if (kind === 'controlled') {
      segments = [
        { key: 'onTime', label: '按时落袋', color: 'var(--aqua)', ops: ops.filter((o) => o.controlled.status === 'succeeded' && o.controlled.completedAt <= o.deadlineMin), value: null, get: (o) => o.controlled.valueRealized / 10000 },
        { key: 'late', label: '延迟残值', color: 'var(--warning)', ops: ops.filter((o) => o.controlled.status === 'succeeded' && o.controlled.completedAt > o.deadlineMin), get: (o) => o.controlled.valueRealized / 10000 },
        { key: 'verified', label: '核对锁定', color: 'var(--blue)', ops: ops.filter((o) => o.controlled.status === 'verified_committed'), get: (o) => o.controlled.valueRealized / 10000 },
        { key: 'deferred', label: '延后/未决', color: 'var(--muted)', ops: ops.filter((o) => ['held_unknown', 'deferred_window', 'deferred_in_flight'].includes(o.controlled.status)), get: (o) => o.valueYuan / 10000 },
        { key: 'rejected', label: '拒绝放弃', color: 'var(--critical)', ops: ops.filter((o) => String(o.controlled.status).startsWith('rejected')), get: (o) => o.valueYuan / 10000 }
      ];
    } else {
      segments = [
        { key: 'fOnTime', label: '按时完成', color: 'var(--aqua)', ops: ops.filter((o) => o.flood.status === 'succeeded' && o.flood.completedAt <= o.deadlineMin), get: (o) => o.flood.valueRealized / 10000 },
        { key: 'fLate', label: '延迟残值', color: 'var(--warning)', ops: ops.filter((o) => o.flood.status === 'succeeded' && o.flood.completedAt > o.deadlineMin), get: (o) => o.flood.valueRealized / 10000 },
        { key: 'duplicate', label: '重复调用/生效', color: 'var(--violet)', ops: ops.filter((o) => ['duplicate_deduped', 'duplicate_effect'].includes(o.flood.status)), get: (o) => o.valueYuan / 10000 },
        { key: 'sacrificed', label: '过载牺牲/未确认', color: 'var(--critical)', ops: ops.filter((o) => ['sacrificed_timeout', 'still_backlog'].includes(o.flood.status)), get: (o) => o.valueYuan / 10000 }
      ];
    }

    return segments.map((seg) => {
      const valueWan = seg.ops.reduce((sum, o) => sum + seg.get(o), 0);
      return { ...seg, valueWan, pct: Math.max(0, valueWan / totalWan * 100), count: seg.ops.length };
    });
  }

  function renderBenefit() {
    const s = state.result.summary;
    $('#benefitPanel').innerHTML = `
      <div class="benefit-hero">
        <div class="label">受控臂当场补放收益</div>
        <div class="hero-number">${s.c.releasedGainWan.toFixed(1)}<span class="unit">万元</span></div>
        <div class="hero-note">按时收益 ${s.c.onTimeValueWan.toFixed(1)} 万 + 延迟残值 ${s.c.lateValueWan.toFixed(1)} 万；另有 ${s.c.verifiedValueWan.toFixed(1)} 万既有收益经核对锁定。</div>
      </div>
      <div class="benefit-hero" style="background:linear-gradient(135deg,var(--orange-soft),transparent 72%),var(--surface-2);margin-bottom:0;">
        <div class="label">立即全量的实际结果</div>
        <div class="hero-number" style="font-size:34px;">${s.f.realizedValueWan.toFixed(1)}<span class="unit">万元确认收益</span></div>
        <div class="hero-note">${s.f.sacrificed} 笔过载牺牲 / 未确认，面值 ${s.f.sacrificedValueWan.toFixed(1)} 万；${s.f.duplicateEffect} 笔重复生效，潜在交易金额 ${s.f.duplicateHarmWan.toFixed(1)} 万。</div>
      </div>
    `;

    renderBar('controlledValueBar', 'controlledTotalValue', valueSegments('controlled'), s.total);
    renderBar('floodValueBar', 'floodTotalValue', valueSegments('flood'), s.total);
    $('#controlledTotalValue').textContent = `总面值 ${(state.result.ops.reduce((a, o) => a + o.valueYuan, 0) / 10000).toFixed(1)} 万`;
    $('#floodTotalValue').textContent = `实际确认 ${s.f.realizedValueWan.toFixed(1)} 万`;

    $('#valueLegend').innerHTML = [
      ['var(--aqua)', '按时收益'],
      ['var(--warning)', '延迟残值'],
      ['var(--blue)', '核对锁定'],
      ['var(--muted)', '延后/未决'],
      ['var(--violet)', '重复调用'],
      ['var(--critical)', '拒绝/牺牲']
    ].map(([color, label]) => `<span class="legend-item"><i class="legend-key bar" style="background:${color}"></i>${label}</span>`).join('');

    const topSacrificed = state.result.ops
      .filter((o) => o.flood.status === 'sacrificed_timeout')
      .sort((a, b) => b.valueYuan - a.valueYuan)
      .slice(0, 5);
    $('#sacrificeList').innerHTML = topSacrificed.map((o) => `
      <button class="sacrifice-item" type="button" data-id="${o.id}">
        <span class="badge critical">牺牲</span>
        <span>
          <span class="sacrifice-id">${o.id}</span>
          <span class="sacrifice-reason">${o.typeLabel} · ${o.flood.reason}</span>
        </span>
        <span class="sacrifice-value">¥${o.valueYuan.toLocaleString('zh-CN')}</span>
      </button>
    `).join('') || '<div class="empty-state">当前参数下没有过载牺牲请求。</div>';
  }

  function renderBar(barId, totalId, segments) {
    const bar = $(`#${barId}`);
    bar.innerHTML = segments.map((seg) => {
      const showLabel = seg.pct >= 8;
      const darkLabel = seg.key === 'late' || seg.key === 'deferred';
      return `
        <div class="segment ${darkLabel ? 'dark-label' : ''}" style="width:${seg.pct.toFixed(2)}%;background:${seg.color}" title="${seg.label}：${seg.count} 笔 / ${seg.valueWan.toFixed(1)} 万元">
          ${showLabel ? `<span>${seg.pct >= 13 ? `${seg.label} ${seg.valueWan.toFixed(1)}万` : `${seg.pct.toFixed(0)}%`}</span>` : ''}
        </div>
      `;
    }).join('');
    bar.setAttribute('aria-label', segments.map((s) => `${s.label} ${s.count}笔 ${s.valueWan.toFixed(1)}万元`).join('；'));
  }

  function renderTabs() {
    const s = state.result.summary;
    const tabs = [
      ['all', '全部', s.total],
      ['review', '需核对', s.needsCheck],
      ['released', '受控放行成功', s.c.succeeded],
      ['deferred', '延后/挂起', s.c.deferred + s.c.heldUnknown],
      ['rejected', '已拒绝', s.c.rejected],
      ['sacrificed', '全量牺牲', s.f.sacrificed + s.f.stillBacklog],
      ['duplicate', '重复风险', s.f.duplicateDeduped + s.f.duplicateEffect]
    ];
    $('#resultTabs').innerHTML = tabs.map(([id, label, count]) => `
      <button class="tab" type="button" role="tab" aria-selected="${state.activeTab === id}" data-tab="${id}">
        ${label}<span class="count">${count}</span>
      </button>
    `).join('');
  }

  function getFilteredOps() {
    let ops = state.result.ops.slice();
    switch (state.activeTab) {
      case 'review': ops = ops.filter((o) => o.needsCheck); break;
      case 'released': ops = ops.filter((o) => o.controlled.status === 'succeeded'); break;
      case 'deferred': ops = ops.filter((o) => ['held_unknown', 'deferred_window', 'deferred_in_flight'].includes(o.controlled.status)); break;
      case 'rejected': ops = ops.filter((o) => String(o.controlled.status).startsWith('rejected')); break;
      case 'sacrificed': ops = ops.filter((o) => ['sacrificed_timeout', 'still_backlog'].includes(o.flood.status)); break;
      case 'duplicate': ops = ops.filter((o) => ['duplicate_deduped', 'duplicate_effect'].includes(o.flood.status)); break;
    }
    if (state.search) {
      const q = state.search;
      ops = ops.filter((o) => [o.id, o.typeLabel, o.system, o.domain, o.kind].some((v) => String(v).toLowerCase().includes(q)));
    }
    switch (state.sort) {
      case 'deadline': ops.sort((a, b) => a.deadlineMin - b.deadlineMin); break;
      case 'value-desc': ops.sort((a, b) => b.valueYuan - a.valueYuan); break;
      case 'value-asc': ops.sort((a, b) => a.valueYuan - b.valueYuan); break;
      case 'cost-desc': ops.sort((a, b) => b.cost - a.cost); break;
      default: ops.sort((a, b) => priorityFallback(a) - priorityFallback(b));
    }
    return ops;
  }

  function priorityFallback(op) {
    if (op.deadlineMin < 0 && !op.cancellable) return 0;
    if (op.deadlineMin < 0) return 1;
    return 2 + op.deadlineMin - op.valueYuan / 10000;
  }

  function badge(status, extra) {
    const meta = STATUS_META[status] || { cls: 'neutral', label: status };
    return `<span class="badge ${meta.cls}">${extra || meta.label}</span>`;
  }

  function deadlineHtml(d) {
    const cls = d < 0 ? 'overdue' : d <= 5 ? 'urgent' : '';
    const text = d < 0 ? `已过期 ${Math.abs(d)} 分` : d === 0 ? 'T0 到期' : `T0+${d} 分`;
    return `<span class="deadline ${cls}">${text}</span>`;
  }

  function renderTable() {
    if (!state.result) return;
    const ops = getFilteredOps();
    const body = $('#opsTableBody');
    $('#emptyState').hidden = ops.length !== 0;

    body.innerHTML = ops.map((op) => {
      const cStatus = controlledDisplayStatus(op);
      const fStatus = floodDisplayStatus(op);
      const expanded = state.expandedId === op.id;
      return `
        <tr class="op-row" data-id="${op.id}" aria-expanded="${expanded}">
          <td><span class="op-id">${op.id}</span></td>
          <td><div class="op-type">${op.typeLabel}</div><div class="op-system">${op.domain} · ${op.system}</div></td>
          <td>${deadlineHtml(op.deadlineMin)}</td>
          <td class="num">¥${op.valueYuan.toLocaleString('zh-CN')}</td>
          <td><span class="boolean-pill">${op.cancellable ? '可取消' : '不可取消'}</span><br><span class="op-system">${op.idempotent ? '有幂等键' : '无幂等键'}</span></td>
          <td>${reconcileHtml(op)}</td>
          <td>${badge(cStatus.key, cStatus.label)}<div class="cell-reason">${op.controlled.reason || '—'}</div></td>
          <td>${badge(fStatus.key, fStatus.label)}<div class="cell-reason">${op.flood.reason || '—'}</div></td>
        </tr>
        ${expanded ? `
          <tr class="detail-row"><td colspan="8">
            <div class="detail-panel">
              ${detailColumn('受控补放', op.controlled, op)}
              ${detailColumn('立即全量', op.flood, op)}
            </div>
          </td></tr>` : ''}
      `;
    }).join('');
  }

  function controlledDisplayStatus(op) {
    const c = op.controlled;
    if (c.status === 'succeeded') {
      const late = c.completedAt - op.deadlineMin;
      return late <= 0
        ? { key: 'succeeded_on_time' }
        : { key: 'succeeded_late', label: `延迟 ${late.toFixed(1)} 分成功` };
    }
    return { key: c.status };
  }

  function floodDisplayStatus(op) {
    const f = op.flood;
    if (f.status === 'succeeded') {
      const late = f.completedAt - op.deadlineMin;
      return late <= 0
        ? { key: 'succeeded_on_time', label: '按时完成' }
        : { key: 'succeeded_late', label: `延迟 ${late.toFixed(1)} 分完成` };
    }
    return { key: f.status };
  }

  function reconcileHtml(op) {
    if (!op.needsCheck) return '<span class="badge neutral">无需核对</span>';
    if (op.checkResult === 'committed') return '<span class="badge blue">核对成功 · 已入账</span>';
    if (op.checkResult === 'failed') return '<span class="badge good">核对完成 · 原尝试失败</span>';
    return '<span class="badge warn">核对未知 · 挂起</span>';
  }

  function detailColumn(title, rec, op) {
    const rows = [];
    if (rec.admittedAt !== null && rec.admittedAt !== undefined) rows.push(`准入/发送：T+${Number(rec.admittedAt).toFixed(1)} 分`);
    if (rec.completedAt !== null && rec.completedAt !== undefined) rows.push(`确认完成：T+${Number(rec.completedAt).toFixed(1)} 分`);
    if (rec.sacrificedAt) rows.push(`牺牲时间：T+${Number(rec.sacrificedAt).toFixed(1)} 分`);
    if (rec.decidedAt !== null && rec.decidedAt !== undefined && !rec.admittedAt) rows.push(`决策时间：T+${Number(rec.decidedAt).toFixed(1)} 分`);
    rows.push(`确认业务价值：¥${Math.round(rec.valueRealized || 0).toLocaleString('zh-CN')}`);
    if (rec.harmYuan) rows.push(`重复交易金额：¥${Math.round(rec.harmYuan).toLocaleString('zh-CN')}`);
    return `
      <section>
        <h4>${title}</h4>
        ${rows.map((r) => `<p>${r}</p>`).join('')}
        <p class="reason-full"><strong>判定：</strong>${rec.reason || '—'}</p>
      </section>
    `;
  }

  function renderCharts() {
    if (!state.result) return;
    const r = state.result;
    if (state.charts.backlog) state.charts.backlog.destroy();
    if (state.charts.load) state.charts.load.destroy();

    state.charts.backlog = window.Charts.lineChart($('#backlogChart'), {
      title: '后端积压对照',
      ariaLabel: '受控补放与立即全量放行的后端积压折线图',
      xMax: r.config.horizonMin,
      unit: ' 笔',
      yFormatter: (v) => `${Math.round(v)}`,
      tooltipFormatter: (v) => `${Math.round(v)} 笔`,
      series: [
        {
          name: '受控补放', colorVar: '--blue', area: true, peakLabel: true,
          values: r.controlledFrames.map((f) => ({ x: f.t, y: f.backlog }))
        },
        {
          name: '立即全量放行', colorVar: '--orange', area: true, peakLabel: true,
          values: r.floodFrames.map((f) => ({ x: f.t, y: f.backlog }))
        }
      ]
    });

    state.charts.load = window.Charts.lineChart($('#loadChart'), {
      title: '后端负载指数',
      ariaLabel: '受控补放与立即全量放行的负载指数折线图',
      xMax: r.config.horizonMin,
      unit: '%',
      yFormatter: (v) => `${Math.round(v)}%`,
      tooltipFormatter: (v) => `${v.toFixed(1)}%`,
      referenceLines: [
        { y: r.config.controlledCeilingPct, label: `受控红线 ${r.config.controlledCeilingPct}%`, colorVar: '--warning', dashed: true, labelPosition: 'left', labelDy: 17 },
        { y: 100, label: '容量饱和 100%', colorVar: '--critical', dashed: true }
      ],
      series: [
        {
          name: '受控负载', colorVar: '--blue', area: false, peakLabel: true,
          peakLabelFormatter: (v) => `${Math.round(v)}%`,
          values: r.controlledFrames.map((f) => ({ x: f.t, y: f.loadPct }))
        },
        {
          name: '全量负载', colorVar: '--orange', area: true, peakLabel: true,
          peakLabelFormatter: (v) => `${Math.round(v)}%`,
          values: r.floodFrames.map((f) => ({ x: f.t, y: f.loadPct }))
        }
      ]
    });
    updateChartPlayheads();
  }

  function renderChartTables() {
    const r = state.result;
    const frameRows = r.controlledFrames.map((cf, i) => {
      const ff = r.floodFrames[i] || {};
      return `<tr><td>T+${cf.t.toFixed(1)}</td><td>${cf.backlog}</td><td>${ff.backlog ?? ''}</td><td>${cf.loadPct}%</td><td>${ff.loadPct ?? ''}%</td></tr>`;
    }).join('');
    $('#backlogTable').innerHTML = `
      <thead><tr><th>时间(分)</th><th>受控积压(笔)</th><th>全量积压(笔)</th></tr></thead>
      <tbody>${r.controlledFrames.map((cf, i) => `<tr><td>${cf.t.toFixed(1)}</td><td>${cf.backlog}</td><td>${r.floodFrames[i]?.backlog ?? ''}</td></tr>`).join('')}</tbody>
    `;
    $('#loadTable').innerHTML = `
      <thead><tr><th>时间(分)</th><th>受控负载</th><th>全量负载</th></tr></thead>
      <tbody>${r.controlledFrames.map((cf, i) => `<tr><td>${cf.t.toFixed(1)}</td><td>${cf.loadPct}%</td><td>${r.floodFrames[i]?.loadPct ?? ''}%</td></tr>`).join('')}</tbody>
    `;
  }

  function togglePlay() {
    if (state.playing) {
      pausePlayback();
      return;
    }
    if (state.currentTime >= state.result.config.horizonMin) state.currentTime = 0;
    state.playing = true;
    state.lastFrameTs = null;
    $('#playPauseBtn').innerHTML = '⏸ 暂停';
    state.rafId = requestAnimationFrame(playFrame);
  }

  function pausePlayback() {
    state.playing = false;
    if (state.rafId) cancelAnimationFrame(state.rafId);
    state.rafId = null;
    $('#playPauseBtn').innerHTML = '▶ 播放';
  }

  function playFrame(ts) {
    if (!state.playing) return;
    if (state.lastFrameTs === null) state.lastFrameTs = ts;
    const realDt = Math.min(0.1, (ts - state.lastFrameTs) / 1000);
    state.lastFrameTs = ts;
    // 1×：每秒推进 2 个演练分钟，42 分钟约 21 秒。
    state.currentTime = Math.min(state.result.config.horizonMin, state.currentTime + realDt * 2 * state.speed);
    updatePlaybackView();
    updateChartPlayheads();
    if (state.currentTime >= state.result.config.horizonMin) {
      pausePlayback();
      return;
    }
    state.rafId = requestAnimationFrame(playFrame);
  }

  function frameAt(frames, time) {
    let found = frames[0];
    for (const frame of frames) {
      if (frame.t <= time + 0.001) found = frame;
      else break;
    }
    return found;
  }

  function updatePlaybackView() {
    if (!state.result) return;
    const t = state.currentTime;
    $('#timeReadout').textContent = `T+${window.Charts.formatMinute(t)}`;
    $('#timeRange').value = t;
    const cf = frameAt(state.result.controlledFrames, t);
    const ff = frameAt(state.result.floodFrames, t);
    $('#timeControlledBacklog').textContent = cf.backlog;
    $('#timeFloodBacklog').textContent = ff.backlog;
    const eventCount = state.result.events.filter((e) => e.t <= t + 0.001).length;
    $('#timeEvents').textContent = eventCount;
    renderEventLog(t);
  }

  function updateChartPlayheads() {
    if (state.charts.backlog) state.charts.backlog.setPlayhead(state.currentTime);
    if (state.charts.load) state.charts.load.setPlayhead(state.currentTime);
  }

  function renderEventLog(t) {
    const events = state.result.events.filter((e) => e.t <= t + 0.001).slice(-180);
    const log = $('#eventLog');
    const nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
    log.innerHTML = events.map((e) => `
      <div class="event-item ${e.level}">
        <div class="event-time">+${window.Charts.formatMinute(e.t)}</div>
        <div class="event-body"><span class="event-arm ${e.arm}">${armLabel(e.arm)}</span>${e.message}</div>
      </div>
    `).join('');
    if (state.playing || nearBottom) log.scrollTop = log.scrollHeight;
  }

  function armLabel(arm) {
    return arm === 'reconcile' ? '核对' : arm === 'controlled' ? '受控' : '全量';
  }
})();
