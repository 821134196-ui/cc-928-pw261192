/*
 * 维护后挂起操作补放演练引擎
 * 纯确定性模型：生成场景 -> 核对 -> 受控补放 / 立即全量对照 -> 帧序列与事件。
 * 该文件同时可在浏览器经典脚本和 Node CommonJS 中运行。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.ReplayDrill = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const DEFAULT_CONFIG = Object.freeze({
    seed: 2611928,
    count: 168,
    horizonMin: 42,
    dtMin: 0.5,
    loadBudget: 120,          // 100% 对应的安全负载点
    initialLoadPct: 72,       // 维护结束时后端既有负载
    recoveredLoadPct: 23,
    recoveryTauMin: 6.2,
    controlledCeilingPct: 80,  // 受控补放红线
    hardOverloadPct: 118,      // 过载/熔断参考线
    drainPerMin: 48,          // 零背景负载时的负载点处理速度
    maxReleasePerStep: 13,
    maxControllerDrainMin: 4.5,
    releaseLookaheadMin: 13,
    earlyReleaseValueYuan: 8000,
    deadlineSafetyMin: 0.75,
    lateGraceMin: 5,
    lateValueFactor: 0.2,
    lowValueYuan: 1800,
    rejectLeadMin: 7,
    checkCompleteMin: 0.9,
    allowExpiredReject: true,
    allowLoadReject: true
  });

  const OP_TYPES = [
    { kind: 'payment', label: '支付扣款', domain: '支付', prefix: 'PAY', weight: 23, minValue: 2600, maxValue: 16800, minCost: 2.1, maxCost: 5.0, cancelChance: 0.08, idempotentChance: 0.84, minTimeout: 9, maxTimeout: 16 },
    { kind: 'refund', label: '退款执行', domain: '支付', prefix: 'RFD', weight: 16, minValue: 1800, maxValue: 9800, minCost: 1.8, maxCost: 4.2, cancelChance: 0.12, idempotentChance: 0.92, minTimeout: 10, maxTimeout: 18 },
    { kind: 'settlement', label: '结算入账', domain: '财务', prefix: 'STL', weight: 6, minValue: 6800, maxValue: 32000, minCost: 2.8, maxCost: 5.7, cancelChance: 0.03, idempotentChance: 0.96, minTimeout: 14, maxTimeout: 22 },
    { kind: 'order', label: '订单确认', domain: '交易', prefix: 'ORD', weight: 20, minValue: 900, maxValue: 5600, minCost: 1.2, maxCost: 3.4, cancelChance: 0.30, idempotentChance: 0.76, minTimeout: 7, maxTimeout: 14 },
    { kind: 'inventory', label: '库存扣减/释放', domain: '履约', prefix: 'INV', weight: 14, minValue: 500, maxValue: 2800, minCost: 1.0, maxCost: 2.8, cancelChance: 0.68, idempotentChance: 0.72, minTimeout: 6, maxTimeout: 12 },
    { kind: 'coupon', label: '优惠券核销/补发', domain: '营销', prefix: 'CPN', weight: 11, minValue: 120, maxValue: 1500, minCost: 0.55, maxCost: 1.7, cancelChance: 0.84, idempotentChance: 0.68, minTimeout: 5, maxTimeout: 10 },
    { kind: 'notify', label: '结果通知', domain: '消息', prefix: 'MSG', weight: 10, minValue: 80, maxValue: 900, minCost: 0.35, maxCost: 1.25, cancelChance: 0.92, idempotentChance: 0.58, minTimeout: 4, maxTimeout: 9 }
  ];

  const SYSTEMS = ['支付核心', '订单中心', '退款服务', '库存服务', '营销资产', '消息网关', '结算台账'];

  function mulberry32(seed) {
    let a = seed >>> 0;
    return function () {
      a += 0x6D2B79F5;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function round(value, digits = 0) {
    const p = Math.pow(10, digits);
    return Math.round((value + Number.EPSILON) * p) / p;
  }

  function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
  }

  function weightedType(rnd) {
    const total = OP_TYPES.reduce((s, t) => s + t.weight, 0);
    let roll = rnd() * total;
    for (const type of OP_TYPES) {
      roll -= type.weight;
      if (roll <= 0) return type;
    }
    return OP_TYPES[0];
  }

  function deadlineFor(rnd) {
    const roll = rnd();
    if (roll < 0.14) return -Math.floor(round(0.5 + rnd() * 15));       // 维护结束前业务期限已过
    if (roll < 0.37) return 1 + Math.floor(rnd() * 8);                // 1–8 分钟
    if (roll < 0.67) return 9 + Math.floor(rnd() * 13);               // 9–21
    if (roll < 0.88) return 22 + Math.floor(rnd() * 17);              // 22–38
    return 39 + Math.floor(rnd() * 22);                               // 39–60
  }

  function generateScenario(overrides = {}) {
    const config = Object.assign({}, DEFAULT_CONFIG, overrides);
    const rnd = mulberry32(config.seed);
    const ops = [];
    const prefixCounts = {};

    for (let i = 0; i < config.count; i += 1) {
      const type = weightedType(rnd);
      prefixCounts[type.prefix] = (prefixCounts[type.prefix] || 2400) + 1;
      const id = `${type.prefix}-${prefixCounts[type.prefix]}`;
      const valueYuan = Math.round((type.minValue + rnd() * (type.maxValue - type.minValue)) / 10) * 10;
      const amountYuan = Math.round((120 + rnd() * 9800) / 100) * 100;
      const cost = round(type.minCost + rnd() * (type.maxCost - type.minCost), 2);
      const deadlineMin = deadlineFor(rnd);
      const needsCheck = rnd() < 0.23;
      const truthRoll = rnd();
      const checkResult = needsCheck
        ? (truthRoll < 0.56 ? 'committed' : truthRoll < 0.84 ? 'failed' : 'unknown')
        : 'not_required';
      // 即使核对接口返回 unknown，演练引擎仍保留后端真实状态，用于盲放对照。
      const actualState = !needsCheck
        ? 'pending'
        : checkResult === 'committed'
          ? 'committed'
          : checkResult === 'failed'
            ? 'failed'
            : (rnd() < 0.52 ? 'committed' : 'failed');
      const cancellable = rnd() < type.cancelChance;
      const idempotent = rnd() < type.idempotentChance;
      ops.push({
        id,
        index: i,
        kind: type.kind,
        typeLabel: type.label,
        domain: type.domain,
        system: SYSTEMS[OP_TYPES.indexOf(type) % SYSTEMS.length],
        valueYuan,
        amountYuan,
        cost,
        deadlineMin,
        timeoutMin: Math.round(type.minTimeout + rnd() * (type.maxTimeout - type.minTimeout)),
        cancellable,
        idempotent,
        needsCheck,
        checkResult,
        actualState,
        checkedAt: needsCheck ? round(0.16 + rnd() * (config.checkCompleteMin - 0.16), 2) : null
      });
    }

    // 保证演练中一定能看到关键分支：若干过期可取消、过期不可取消、已核对成功。
    ensureBranch(ops, rnd, (op) => op.deadlineMin < 0 && op.cancellable, 7, (op, r) => {
      op.deadlineMin = -1 - Math.floor(r() * 12);
      op.cancellable = true;
    });
    ensureBranch(ops, rnd, (op) => op.deadlineMin < 0 && !op.cancellable, 5, (op, r) => {
      op.deadlineMin = -1 - Math.floor(r() * 10);
      op.cancellable = false;
    });
    ensureBranch(ops, rnd, (op) => op.needsCheck && op.checkResult === 'committed', 10, (op) => {
      op.needsCheck = true;
      op.checkResult = 'committed';
      op.actualState = 'committed';
      op.checkedAt = round(0.2 + rnd() * 0.6, 2);
    });
    ensureBranch(ops, rnd, (op) => op.needsCheck && op.checkResult === 'unknown', 3, (op) => {
      op.needsCheck = true;
      op.checkResult = 'unknown';
      op.actualState = rnd() < 0.5 ? 'committed' : 'failed';
      op.checkedAt = round(0.45 + rnd() * 0.35, 2);
    });

    return { config, ops };
  }

  function ensureBranch(ops, rnd, predicate, minimum, mutate) {
    let count = ops.filter(predicate).length;
    for (const op of ops) {
      if (count >= minimum) break;
      if (!predicate(op)) {
        mutate(op, rnd);
        if (predicate(op)) count += 1;
      }
    }
  }

  function backgroundPct(config, t) {
    return config.recoveredLoadPct
      + (config.initialLoadPct - config.recoveredLoadPct) * Math.exp(-t / config.recoveryTauMin);
  }

  function effectiveDrain(config, bgPctValue) {
    return config.drainPerMin * Math.max(0.12, 1 - bgPctValue / 100);
  }

  function priorityScore(op, t) {
    const slack = Math.max(0.45, op.deadlineMin - t + 1.15);
    const urgency = 10000 / Math.pow(slack, 1.55);
    const cancelWeight = op.cancellable ? 0 : 170;
    return urgency + cancelWeight + op.valueYuan / 90 - op.cost * 9;
  }

  function makeEvents() {
    return [];
  }

  function addEvent(events, t, arm, level, opId, message) {
    events.push({ t: round(t, 2), arm, level, opId: opId || null, message });
  }

  function realizedValue(op, completedAt, config) {
    if (completedAt <= op.deadlineMin + 1e-9) return op.valueYuan;
    if (completedAt <= op.deadlineMin + config.lateGraceMin) return Math.round(op.valueYuan * config.lateValueFactor);
    return 0;
  }

  function runControlled(baseOps, config, events) {
    const records = baseOps.map((op) => ({
      op,
      status: op.needsCheck ? 'checking' : 'pending',
      remaining: op.cost,
      admittedAt: null,
      completedAt: null,
      decidedAt: null,
      reason: null,
      valueRealized: 0,
      queueOrder: null
    }));
    const byId = new Map(records.map((r) => [r.op.id, r]));
    const queue = [];
    const frames = [];
    let peakBacklog = 0;
    let peakLoad = config.initialLoadPct;

    addEvent(events, 0, 'reconcile', 'info', null, `维护结束：先核对 ${baseOps.filter((o) => o.needsCheck).length} 笔“维护前已执行、未确认”操作，核对完成前不放行。`);

    function snapshot(t, bg) {
      const inFlightCost = queue.reduce((sum, r) => sum + r.op.cost, 0);
      const loadPct = (bg / 100) * 100 + inFlightCost / config.loadBudget * 100;
      const backlog = queue.length;
      peakBacklog = Math.max(peakBacklog, backlog);
      peakLoad = Math.max(peakLoad, loadPct);
      frames.push({
        t: round(t, 2),
        backlog,
        controllerHeld: records.filter((r) => ['pending', 'checking'].includes(r.status)).length,
        inFlightCost: round(inFlightCost, 1),
        loadPct: round(loadPct, 1),
        bgPct: round(bg, 1),
        releasedTotal: records.filter((r) => r.admittedAt !== null).length,
        succeededTotal: records.filter((r) => r.status === 'succeeded').length,
        rejectedTotal: records.filter((r) => String(r.status).startsWith('rejected')).length
      });
    }

    snapshot(0, backgroundPct(config, 0));

    const steps = Math.round(config.horizonMin / config.dtMin);
    for (let step = 1; step <= steps; step += 1) {
      const t = (step - 1) * config.dtMin;
      const nextT = step * config.dtMin;
      const bg = backgroundPct(config, t);
      const bgPoints = config.loadBudget * bg / 100;
      const ceilingPoints = config.loadBudget * config.controlledCeilingPct / 100;
      const drainRate = effectiveDrain(config, bg);

      // 1) 核对状态先落地。
      for (const rec of records) {
        const op = rec.op;
        if (rec.status === 'checking' && t + 1e-9 >= op.checkedAt) {
          if (op.checkResult === 'committed') {
            rec.status = 'verified_committed';
            rec.decidedAt = op.checkedAt;
            rec.valueRealized = op.valueYuan;
            rec.reason = '核对到维护前已成功入账，禁止重复补放';
            addEvent(events, op.checkedAt, 'reconcile', 'good', op.id, `${op.id} 核对为已成功，仅确认结果，不再次调用。`);
          } else if (op.checkResult === 'failed') {
            rec.status = 'pending';
            rec.reason = '核对确认维护前尝试失败，可幂等补放';
            addEvent(events, op.checkedAt, 'reconcile', 'info', op.id, `${op.id} 核对为失败/未入账，进入受控候选队列。`);
          } else {
            rec.status = 'held_unknown';
            rec.decidedAt = op.checkedAt;
            rec.reason = '核对状态未知，二次查询/人工对账前挂起';
            addEvent(events, op.checkedAt, 'reconcile', 'warn', op.id, `${op.id} 状态仍未知，挂起并转对账，不盲目重放。`);
          }
        }
      }

      // 2) 核对窗口完全结束后才打开受控补放；过期的可取消操作先拒绝。
      const replayOpen = t + 1e-9 >= config.checkCompleteMin;
      for (const rec of records) {
        const op = rec.op;
        if (rec.status !== 'pending' || !replayOpen) continue;
        if (op.deadlineMin < t && op.cancellable && config.allowExpiredReject) {
          rec.status = 'rejected_expired';
          rec.decidedAt = t;
          rec.reason = `业务期限 ${formatDeadline(op.deadlineMin)} 已过，且操作可取消，停止补放`;
          addEvent(events, t, 'controlled', 'warn', op.id, `${op.id} 已过截止时间且可取消，拒绝补放。`);
        }
      }

      // 3) 按截止时间、不可取消权重和业务价值排序。
      const candidates = replayOpen ? records
        .filter((r) => r.status === 'pending')
        .sort((a, b) => priorityScore(b.op, t) - priorityScore(a.op, t)) : [];

      let inFlightCost = queue.reduce((sum, r) => sum + r.op.cost, 0);
      let queueRemaining = queue.reduce((sum, r) => sum + r.remaining, 0);
      let admittedThisStep = 0;

      for (const rec of candidates) {
        if (admittedThisStep >= config.maxReleasePerStep) break;
        const op = rec.op;
        const loadRoom = ceilingPoints - bgPoints - inFlightCost;
        const projectedDrainMin = (queueRemaining + op.cost) / Math.max(3, drainRate);
        const completionEstimate = t + projectedDrainMin;
        const loadFits = op.cost <= loadRoom;
        const queueDrainFits = (queueRemaining + op.cost) / Math.max(3, drainRate) <= config.maxControllerDrainMin;
        const deadlineFits = completionEstimate <= op.deadlineMin - config.deadlineSafetyMin;
        const mandatory = !op.cancellable;
        const nearDeadline = op.deadlineMin - t <= config.rejectLeadMin;
        const lowValue = op.valueYuan <= config.lowValueYuan;
        const earlyAllowed = op.valueYuan >= config.earlyReleaseValueYuan;
        const insideReleaseWindow = op.deadlineMin <= t + config.releaseLookaheadMin || earlyAllowed;

        if (!insideReleaseWindow) {
          rec.reason = `截止时间尚远（${formatDeadline(op.deadlineMin)}），延后到临近窗口，避免无谓占用后端`;
          continue;
        }

        if (!loadFits || !queueDrainFits || (!deadlineFits && op.deadlineMin >= t)) {
          if (config.allowLoadReject && op.cancellable && lowValue && nearDeadline && !deadlineFits) {
            rec.status = 'rejected_overload';
            rec.decidedAt = t;
            rec.reason = '负载红线内无法按期完成；低价值且可取消，主动弃保以保护核心请求';
            addEvent(events, t, 'controlled', 'critical', op.id, `${op.id} 无法在期限内通过负载预算，主动拒绝以让出容量。`);
            continue;
          }
          rec.reason = !loadFits ? '后端负载接近红线，延后等待容量' : '排队排空预测偏长，延后释放以压低后端积压';
          continue;
        }

        if (!loadFits) continue;
        // 已过期但不可取消的操作允许在有负载空间时强制补放；其余必须满足预测期限。
        if (op.deadlineMin < t && !mandatory) continue;
        if (op.deadlineMin >= t && !deadlineFits && !mandatory) continue;

        rec.status = 'queued';
        rec.admittedAt = t;
        rec.queueOrder = queue.length;
        rec.reason = describeAdmission(op, bg, completionEstimate);
        queue.push(rec);
        inFlightCost += op.cost;
        queueRemaining += op.cost;
        admittedThisStep += 1;
        addEvent(events, t, 'controlled', 'good', op.id, `${op.id} 放行：${op.typeLabel}，截止 ${formatDeadline(op.deadlineMin)}，预测 ${completionEstimate.toFixed(1)} 分钟完成。`);
      }

      // 4) 后端按当前背景负载折算有效处理能力；受控队列按优先级处理。
      queue.sort((a, b) => priorityScore(b.op, t) - priorityScore(a.op, t));
      let workBudget = drainRate * config.dtMin;
      let allocatedWork = 0;
      for (let qi = 0; qi < queue.length; qi += 1) {
        const rec = queue[qi];
        if (workBudget <= 0) break;
        const use = Math.min(rec.remaining, workBudget);
        rec.remaining = round(rec.remaining - use, 3);
        workBudget -= use;
        allocatedWork += use;
        if (rec.remaining <= 0.01) {
          const completedAt = round(t + allocatedWork / Math.max(3, drainRate), 2);
          rec.status = 'succeeded';
          rec.completedAt = Math.min(t + config.dtMin, completedAt);
          rec.valueRealized = realizedValue(rec.op, rec.completedAt, config);
          rec.reason = rec.completedAt <= rec.op.deadlineMin
            ? '幂等补放成功，且在业务期限内确认'
            : `补放成功，但晚于业务期限；按 ${Math.round(config.lateValueFactor * 100)}% 计算残值`;
          addEvent(events, rec.completedAt, 'controlled', rec.completedAt <= rec.op.deadlineMin ? 'good' : 'warn', rec.op.id, `${rec.op.id} 回放成功并收到确认（${rec.completedAt.toFixed(1)} 分钟）。`);
        }
      }
      for (let i = queue.length - 1; i >= 0; i -= 1) {
        if (queue[i].status === 'succeeded') queue.splice(i, 1);
      }

      snapshot(nextT, backgroundPct(config, nextT));
    }

    for (const rec of records) {
      if (rec.status === 'pending') {
        rec.status = 'deferred_window';
        rec.decidedAt = config.horizonMin;
        rec.reason = '演练窗口内继续延后，等待更低负载或下一维护批次';
      } else if (rec.status === 'queued') {
        rec.status = 'deferred_in_flight';
        rec.reason = '窗口结束时仍在受控队列，未被记为成功';
      }
    }

    return { records, frames, byId, peakBacklog: Math.round(peakBacklog), peakLoad: round(peakLoad, 1) };
  }

  function describeAdmission(op, bg, estimate) {
    const why = [];
    why.push(`背景负载 ${bg.toFixed(0)}%`);
    why.push(op.deadlineMin < 0 ? '已过期但不可取消，按一致性请求优先' : `预测 ${estimate.toFixed(1)} 分钟完成`);
    if (!op.cancellable) why.push('不可取消加权');
    return why.join('；');
  }

  function runFlood(baseOps, config, events) {
    const records = baseOps.map((op) => {
      const duplicate = op.actualState === 'committed';
      return {
        op,
        status: 'queued',
        outcomeKind: duplicate ? (op.idempotent ? 'duplicate_deduped' : 'duplicate_effect') : 'replay',
        remaining: duplicate && op.idempotent ? 0.35 : op.cost,
        admittedAt: 0,
        completedAt: null,
        sacrificedAt: null,
        reason: null,
        valueRealized: 0,
        harmYuan: 0
      };
    });
    const queue = records.slice(); // 立即全量：不做优先级重排，保持进入后端的原始顺序。
    const frames = [];
    let peakBacklog = queue.length;
    let peakLoad = backgroundPct(config, 0) + queue.reduce((s, r) => s + r.op.cost, 0) / config.loadBudget * 100;
    peakLoad = Math.min(999, peakLoad);

    addEvent(events, 0, 'flood', 'critical', null, `对照臂立即全量放行：${baseOps.length} 笔请求同时进入后端，包括尚未核对的 ${baseOps.filter((o) => o.needsCheck).length} 笔。`);

    function snapshot(t, bg) {
      const inFlightCost = queue.reduce((sum, r) => sum + (r.status === 'queued' ? r.op.cost : 0), 0);
      const loadPct = bg + inFlightCost / config.loadBudget * 100;
      peakBacklog = Math.max(peakBacklog, queue.filter((r) => r.status === 'queued').length);
      peakLoad = Math.max(peakLoad, loadPct);
      frames.push({
        t: round(t, 2),
        backlog: queue.filter((r) => r.status === 'queued').length,
        controllerHeld: 0,
        inFlightCost: round(inFlightCost, 1),
        loadPct: round(loadPct, 1),
        bgPct: round(bg, 1),
        releasedTotal: baseOps.length,
        succeededTotal: records.filter((r) => r.status === 'succeeded' || r.status === 'duplicate_deduped' || r.status === 'duplicate_effect').length,
        rejectedTotal: records.filter((r) => r.status === 'sacrificed_timeout').length
      });
    }

    snapshot(0, backgroundPct(config, 0));

    const steps = Math.round(config.horizonMin / config.dtMin);
    for (let step = 1; step <= steps; step += 1) {
      const t = (step - 1) * config.dtMin;
      const nextT = step * config.dtMin;
      const bg = backgroundPct(config, t);
      const drainRate = effectiveDrain(config, bg);

      // 过载导致排队超过技术 SLA：网关超时/熔断，请求被牺牲。
      for (let i = queue.length - 1; i >= 0; i -= 1) {
        const rec = queue[i];
        if (rec.status !== 'queued') continue;
        if (t - rec.admittedAt >= rec.op.timeoutMin) {
          rec.status = 'sacrificed_timeout';
          rec.sacrificedAt = t;
          rec.reason = `全量涌入后排队/处理超过 ${rec.op.timeoutMin} 分钟 SLA，网关超时或过载丢弃`;
          addEvent(events, t, 'flood', 'critical', rec.op.id, `${rec.op.id} 在过载队列中等待过久，被超时/熔断牺牲。`);
          queue.splice(i, 1);
        }
      }

      let workBudget = drainRate * config.dtMin;
      let allocatedWork = 0;
      // FIFO：立即全量且不做业务优先级，后到的紧急请求排在大量低价值请求之后。
      for (let qi = 0; qi < queue.length; qi += 1) {
        const rec = queue[qi];
        if (rec.status !== 'queued' || workBudget <= 0) continue;
        const use = Math.min(rec.remaining, workBudget);
        rec.remaining = round(rec.remaining - use, 3);
        workBudget -= use;
        allocatedWork += use;
        if (rec.remaining <= 0.01) {
          const completedAt = round(t + allocatedWork / Math.max(3, drainRate), 2);
          rec.completedAt = Math.min(t + config.dtMin, completedAt);
          if (rec.outcomeKind === 'duplicate_deduped') {
            rec.status = 'duplicate_deduped';
            rec.valueRealized = rec.op.valueYuan;
            rec.reason = '盲放产生重复调用；幂等键拦截，未重复入账，但仍加剧积压';
            addEvent(events, rec.completedAt, 'flood', 'warn', rec.op.id, `${rec.op.id} 被幂等层识别为重复请求。`);
          } else if (rec.outcomeKind === 'duplicate_effect') {
            rec.status = 'duplicate_effect';
            rec.valueRealized = rec.op.valueYuan;
            rec.harmYuan = rec.op.amountYuan;
            rec.reason = '缺少有效幂等保护，维护前已成功的操作被再次执行，形成重复操作/资损风险';
            addEvent(events, rec.completedAt, 'flood', 'critical', rec.op.id, `${rec.op.id} 可能重复生效，交易金额 ¥${rec.op.amountYuan.toLocaleString('zh-CN')}。`);
          } else {
            rec.status = 'succeeded';
            rec.valueRealized = realizedValue(rec.op, rec.completedAt, config);
            rec.reason = rec.completedAt <= rec.op.deadlineMin
              ? '全量队列中最终按时完成'
              : `排队拥塞导致晚于业务期限，仅计 ${Math.round(config.lateValueFactor * 100)}% 残值`;
            addEvent(events, rec.completedAt, 'flood', rec.completedAt <= rec.op.deadlineMin ? 'info' : 'warn', rec.op.id, `${rec.op.id} 在全量队列中完成（${rec.completedAt.toFixed(1)} 分钟）。`);
          }
        }
      }
      for (let i = queue.length - 1; i >= 0; i -= 1) {
        if (queue[i].status !== 'queued') queue.splice(i, 1);
      }

      snapshot(nextT, backgroundPct(config, nextT));
    }

    for (const rec of records) {
      if (rec.status === 'queued') {
        rec.status = 'still_backlog';
        rec.reason = '演练窗口结束仍在全量积压队列中，业务结果未确认';
      }
    }

    return { records, frames, peakBacklog, peakLoad: round(peakLoad, 1) };
  }

  function formatDeadline(d) {
    if (d < 0) return `T0 ${d} 分钟（已过期 ${Math.abs(d)} 分钟）`;
    if (d === 0) return 'T0';
    return `T0+${d} 分钟`;
  }

  function summarize(scenario, controlled, flood) {
    const ops = scenario.ops;
    const c = controlled.records;
    const f = flood.records;
    const countBy = (rows, key, value) => rows.filter((r) => r[key] === value).length;
    const sum = (rows, fn) => rows.reduce((s, r) => s + fn(r), 0);

    const cOnTime = c.filter((r) => r.status === 'succeeded' && r.completedAt <= r.op.deadlineMin).length;
    const cLate = c.filter((r) => r.status === 'succeeded' && r.completedAt > r.op.deadlineMin).length;
    const cRejectedExpired = countBy(c, 'status', 'rejected_expired');
    const cRejectedOverload = countBy(c, 'status', 'rejected_overload');
    const cHeldUnknown = countBy(c, 'status', 'held_unknown');
    const cDeferred = c.filter((r) => ['deferred_window', 'deferred_in_flight'].includes(r.status)).length;
    const cDelayedRelease = c.filter((r) => r.admittedAt !== null && r.admittedAt >= 2).length;
    const cVerified = countBy(c, 'status', 'verified_committed');

    const fOnTime = f.filter((r) => r.status === 'succeeded' && r.completedAt <= r.op.deadlineMin).length;
    const fLate = f.filter((r) => r.status === 'succeeded' && r.completedAt > r.op.deadlineMin).length;
    const fSacrificed = countBy(f, 'status', 'sacrificed_timeout');
    const fDedup = countBy(f, 'status', 'duplicate_deduped');
    const fDuplicate = countBy(f, 'status', 'duplicate_effect');
    const fBacklog = countBy(f, 'status', 'still_backlog');

    const yuanWan = (yuan) => round(yuan / 10000, 1);
    const cOnTimeValue = sum(c.filter((r) => r.status === 'succeeded' && r.completedAt <= r.op.deadlineMin), (r) => r.valueRealized);
    const cLateValue = sum(c.filter((r) => r.status === 'succeeded' && r.completedAt > r.op.deadlineMin), (r) => r.valueRealized);
    const cVerifiedValue = sum(c.filter((r) => r.status === 'verified_committed'), (r) => r.valueRealized);
    const cDeferredValue = sum(c.filter((r) => String(r.status).startsWith('deferred') || r.status === 'held_unknown'), (r) => r.op.valueYuan);
    const cRejectedValue = sum(c.filter((r) => String(r.status).startsWith('rejected')), (r) => r.op.valueYuan);

    const fOnTimeValue = sum(f.filter((r) => ['succeeded', 'duplicate_deduped', 'duplicate_effect'].includes(r.status) && r.completedAt <= r.op.deadlineMin), (r) => r.valueRealized);
    const fLateValue = sum(f.filter((r) => ['succeeded', 'duplicate_deduped', 'duplicate_effect'].includes(r.status) && r.completedAt > r.op.deadlineMin), (r) => r.valueRealized);
    const fSacrificedValue = sum(f.filter((r) => r.status === 'sacrificed_timeout' || r.status === 'still_backlog'), (r) => r.op.valueYuan);
    const fDuplicateHarm = sum(f.filter((r) => r.status === 'duplicate_effect'), (r) => r.harmYuan);

    return {
      total: ops.length,
      needsCheck: ops.filter((o) => o.needsCheck).length,
      c: {
        verified: cVerified,
        heldUnknown: cHeldUnknown,
        onTime: cOnTime,
        late: cLate,
        succeeded: cOnTime + cLate,
        rejectedExpired: cRejectedExpired,
        rejectedOverload: cRejectedOverload,
        rejected: cRejectedExpired + cRejectedOverload,
        deferred: cDeferred,
        delayedRelease: cDelayedRelease,
        peakBacklog: controlled.peakBacklog,
        peakLoad: controlled.peakLoad,
        onTimeValueWan: yuanWan(cOnTimeValue),
        lateValueWan: yuanWan(cLateValue),
        verifiedValueWan: yuanWan(cVerifiedValue),
        realizedValueWan: yuanWan(cOnTimeValue + cLateValue + cVerifiedValue),
        releasedGainWan: yuanWan(cOnTimeValue + cLateValue),
        deferredValueWan: yuanWan(cDeferredValue),
        rejectedValueWan: yuanWan(cRejectedValue)
      },
      f: {
        onTime: fOnTime,
        late: fLate,
        sacrificed: fSacrificed,
        duplicateDeduped: fDedup,
        duplicateEffect: fDuplicate,
        stillBacklog: fBacklog,
        peakBacklog: flood.peakBacklog,
        peakLoad: flood.peakLoad,
        onTimeValueWan: yuanWan(fOnTimeValue),
        lateValueWan: yuanWan(fLateValue),
        realizedValueWan: yuanWan(fOnTimeValue + fLateValue),
        sacrificedValueWan: yuanWan(fSacrificedValue),
        duplicateHarmWan: yuanWan(fDuplicateHarm)
      },
      backlogReductionPct: round((1 - controlled.peakBacklog / Math.max(1, flood.peakBacklog)) * 100, 0)
    };
  }

  function runSimulation(overrides = {}) {
    const scenario = generateScenario(overrides);
    const events = [];
    const controlled = runControlled(scenario.ops, scenario.config, events);
    const flood = runFlood(scenario.ops, scenario.config, events);
    events.sort((a, b) => a.t - b.t || (a.arm === 'reconcile' ? -1 : 0));

    const controlledById = controlled.byId;
    const floodById = new Map(flood.records.map((r) => [r.op.id, r]));
    const decoratedOps = scenario.ops.map((op) => ({
      ...op,
      controlled: serializeRecord(controlledById.get(op.id)),
      flood: serializeRecord(floodById.get(op.id))
    }));

    return {
      config: scenario.config,
      ops: decoratedOps,
      controlledFrames: controlled.frames,
      floodFrames: flood.frames,
      events,
      summary: summarize(scenario, controlled, flood)
    };
  }

  function serializeRecord(rec) {
    if (!rec) return null;
    return {
      status: rec.status,
      outcomeKind: rec.outcomeKind || null,
      admittedAt: rec.admittedAt,
      completedAt: rec.completedAt,
      sacrificedAt: rec.sacrificedAt || null,
      decidedAt: rec.decidedAt || null,
      reason: rec.reason || '',
      valueRealized: rec.valueRealized || 0,
      harmYuan: rec.harmYuan || 0
    };
  }

  return {
    DEFAULT_CONFIG,
    generateScenario,
    runSimulation,
    backgroundPct,
    formatDeadline,
    mulberry32
  };
});
