// Self-tests for the Harborline Week Trend strategy core. Run: node node/test.mjs
import assert from 'node:assert/strict';
import { LIMITS, UNIVERSE, ema, mppm, phaseAt, signal, targets, volScale } from './strategy.mjs';

let passed = 0;
function check(name, fn) {
  fn();
  passed += 1;
  console.log(`ok ${passed} - ${name}`);
}

const rising = Array.from({ length: 90 }, (_, i) => 100 * Math.pow(1.0006, i));
const falling = Array.from({ length: 90 }, (_, i) => 100 * Math.pow(0.9994, i));
const flat = Array.from({ length: 90 }, () => 100);

check('ema tracks a constant series', () => assert.equal(ema(flat, 6), 100));
check('steady uptrend signals long', () => {
  const sig = signal(rising, rising.slice(-20));
  assert.equal(sig.trend, 1);
  assert.ok(sig.strength > 0.4 && sig.strength <= 1);
});
check('downtrend stays flat (long-only)', () => assert.equal(signal(falling, falling.slice(-20)).trend, 0));
check('flat market stays flat', () => assert.equal(signal(flat, flat.slice(-20)).trend, 0));
check('warmup history stays flat', () => assert.equal(signal([100, 101], [100]).trend, 0));
check('spike guard blocks chasing a >0.8% bar', () => {
  const spiked = [...rising.slice(0, -1), rising[rising.length - 1] * 1.012];
  const sig = signal(spiked, spiked.slice(-20));
  assert.equal(sig.trend, 0);
  assert.equal(sig.why, 'spike-guard');
});
check('volScale cuts jumpy names, boosts calm ones within bounds', () => {
  assert.ok(volScale(0.004) < volScale(0.0012));
  assert.ok(volScale(0.0001) <= 1.1);
  assert.ok(volScale(0.02) >= 0.35);
});
check('targets respect per-name caps and the gross cap', () => {
  const signals = new Map(UNIVERSE.map((u) => [u.symbol, { trend: 1, strength: 1, vol5m: 0.0005 }]));
  const t = targets(100000, signals);
  let gross = 0;
  for (const u of UNIVERSE) {
    assert.ok(t.get(u.symbol) <= u.cap * 100000 + 1e-6, `${u.symbol} over cap`);
    gross += t.get(u.symbol);
  }
  assert.ok(gross <= LIMITS.grossCap * 100000 + 1e-6, `gross ${gross} over cap`);
  assert.ok(gross > 20000, 'full-trend book should actually invest');
});
check('no trend means no targets', () => {
  const signals = new Map(UNIVERSE.map((u) => [u.symbol, { trend: 0, strength: 0, vol5m: 0.001 }]));
  for (const v of targets(100000, signals).values()) assert.equal(v, 0);
});
check('session phases: open, no-entry, flatten, closed, done', () => {
  assert.equal(phaseAt(new Date('2026-12-23T15:00:00Z')).phase, 'open');
  assert.equal(phaseAt(new Date('2026-12-23T14:35:00Z')).phase, 'no-entry'); // opening noise
  assert.equal(phaseAt(new Date('2026-12-23T20:30:00Z')).phase, 'no-entry'); // last 45m
  assert.equal(phaseAt(new Date('2026-12-23T20:50:00Z')).phase, 'flatten');
  assert.equal(phaseAt(new Date('2026-12-24T17:50:00Z')).phase, 'flatten'); // early close 18:00Z
  assert.equal(phaseAt(new Date('2026-12-24T19:00:00Z')).phase, 'closed');
  assert.equal(phaseAt(new Date('2026-12-25T15:00:00Z')).phase, 'closed'); // Christmas
  assert.equal(phaseAt(new Date('2026-12-26T15:00:00Z')).phase, 'closed'); // Saturday
  assert.equal(phaseAt(new Date('2026-12-30T22:13:00Z')).phase, 'done');
});
check('mppm: cash par is zero, steady gains beat volatile ones', () => {
  assert.equal(mppm([0, 0, 0, 0, 0]), 0);
  const steady = mppm([0.002, 0.002, 0.002, 0.002, 0.002]);
  const volatile = mppm([0.012, -0.008, 0.012, -0.008, 0.002]); // same mean
  assert.ok(steady > 0);
  assert.ok(volatile < steady, `gamma=10 must punish variance (${volatile} !< ${steady})`);
});
check('mppm: one bad day hurts more than one good day helps', () => {
  const gain = mppm([0.01, 0, 0, 0, 0]);
  const loss = mppm([-0.01, 0, 0, 0, 0]);
  assert.ok(Math.abs(loss) > gain);
});

console.log(`\n${passed} tests passed`);
