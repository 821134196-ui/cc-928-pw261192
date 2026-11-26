const test = require('node:test');
const assert = require('node:assert/strict');
const E = require('../engine.js');

function run(overrides = {}) {
  return E.runSimulation({ seed: 424242, count: 120, ...overrides });
}

test('deterministic scenario for the same seed', () => {
  const a = run();
  const b = run();
  assert.deepEqual(a.ops.map((o) => o.id), b.ops.map((o) => o.id));
  assert.deepEqual(a.summary, b.summary);
});

test('every operation reaches a complete controlled and flood outcome', () => {
  const r = run();
  const controlledTerminal = new Set([
    'verified_committed', 'held_unknown', 'succeeded',
    'rejected_expired', 'rejected_overload',
    'deferred_window', 'deferred_in_flight'
  ]);
  const floodTerminal = new Set([
    'succeeded', 'duplicate_deduped', 'duplicate_effect',
    'sacrificed_timeout', 'still_backlog'
  ]);

  assert.equal(r.ops.length, 120);
  for (const op of r.ops) {
    assert.ok(controlledTerminal.has(op.controlled.status), `${op.id}: ${op.controlled.status}`);
    assert.ok(floodTerminal.has(op.flood.status), `${op.id}: ${op.flood.status}`);
  }

  const c = r.summary.c;
  assert.equal(
    c.verified + c.heldUnknown + c.succeeded + c.rejected + c.deferred,
    r.summary.total
  );
  const f = r.summary.f;
  assert.equal(
    f.onTime + f.late + f.sacrificed + f.duplicateDeduped + f.duplicateEffect + f.stillBacklog,
    r.summary.total
  );
});

test('all controlled release admissions happen after reconciliation window', () => {
  const r = run();
  for (const op of r.ops) {
    if (op.controlled.admittedAt !== null) {
      assert.ok(op.controlled.admittedAt >= r.config.checkCompleteMin - 0.001);
    }
  }
  const firstReleaseEvent = r.events
    .filter((e) => e.arm === 'controlled' && e.message.includes('放行'))
    .sort((a, b) => a.t - b.t)[0];
  assert.ok(firstReleaseEvent.t >= r.config.checkCompleteMin - 0.001);
});

test('expired cancellable operations are rejected after reconciliation clears them', () => {
  const r = run({ allowExpiredReject: true });
  const expiredCancellable = r.ops.filter((o) => o.deadlineMin < 0 && o.cancellable && o.checkResult !== 'unknown');
  assert.ok(expiredCancellable.length >= 5);
  for (const op of expiredCancellable) {
    assert.ok(['rejected_expired', 'verified_committed'].includes(op.controlled.status));
  }
  assert.ok(r.summary.c.rejectedExpired >= 5);
});

test('disabling expiration rejection keeps expired cancellable requests in flow', () => {
  const r = run({ allowExpiredReject: false, allowLoadReject: false });
  const expiredCancellable = r.ops.filter((o) => o.deadlineMin < 0 && o.cancellable);
  assert.ok(expiredCancellable.length > 0);
  assert.ok(expiredCancellable.every((o) => o.controlled.status !== 'rejected_expired'));
});

test('controlled replay creates materially less peak backlog than full release', () => {
  const r = run();
  assert.ok(r.summary.f.peakBacklog > r.summary.c.peakBacklog * 3);
  assert.ok(r.summary.backlogReductionPct >= 65);
  assert.equal(r.floodFrames[0].backlog, r.summary.total);
  assert.equal(r.controlledFrames[0].backlog, 0);
});

test('full release causes overload sacrifices in calibrated scenario', () => {
  const r = run();
  assert.ok(r.summary.f.sacrificed >= 10);
  assert.ok(r.summary.f.sacrificedValueWan > 0);
  assert.ok(r.summary.f.peakLoad > 100);
});

test('controlled load remains around or below configured ceiling plus one operation', () => {
  const r = run();
  // 准入按离散步长执行，允许单笔负载点造成少量越线；峰值不应接近全量臂。
  assert.ok(r.summary.c.peakLoad <= r.config.controlledCeilingPct + 18);
  assert.ok(r.summary.c.peakLoad < r.summary.f.peakLoad / 3);
});

test('frame timelines share the configured horizon and are monotonic', () => {
  const r = run();
  for (const frames of [r.controlledFrames, r.floodFrames]) {
    for (let i = 1; i < frames.length; i += 1) {
      assert.ok(frames[i].t >= frames[i - 1].t);
    }
    assert.ok(Math.abs(frames[frames.length - 1].t - r.config.horizonMin) < 0.001);
  }
});
