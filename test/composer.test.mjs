import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { compose, normalizeTimeline, resolveConfig, scaleMidi, SCALES, BUILTIN_PRESETS, mulberry32 } from '../dashboard/composer.mjs';

const T0 = Date.parse('2026-01-01T00:00:00.000Z');
const iso = s => new Date(T0 + s * 1000).toISOString();
const agents = [{ id: 'A', model: 'sonnet', role: 'core' }, { id: 'B', model: 'opus', role: 'web' }, { id: 'C', model: 'haiku', role: 'qa' }];
function tokensAt(rate, fromS, toS, agent = 'A') {
  const out = [];
  for (let s = fromS; s < toS; s += 5) out.push({ t: iso(s), agent, in: 2, cacheWrite: 500, cacheRead: 20000, out: rate, model: 'claude-sonnet-5-5' });
  return out;
}
const cfg = { episode: 'glass_minimal', scale: 'lydian', root: 'C', octave: 4, tempo: 120 };
const opts = { from: T0, to: T0 + 120000, seed: 7 };

describe('composer', () => {
  it('is deterministic: same inputs and seed give identical output', () => {
    const tl = { agents, events: [{ t: iso(3), agent: 'A', state: 'start' }, { t: iso(60), agent: 'A', state: 'done' }], tokens: tokensAt(400, 0, 120) };
    const a = compose(tl, cfg, opts), b = compose(tl, cfg, opts);
    assert.ok(a.length > 10);
    assert.deepEqual(a, b);
    assert.notDeepEqual(compose(tl, cfg, { ...opts, seed: 8 }), a);
    for (let i = 1; i < a.length; i++) assert.ok(a[i].t >= a[i - 1].t, 'sorted by t');
    for (const n of a) for (const k of ['t', 'dur', 'midi', 'vel', 'voice', 'pan', 'motif']) assert.ok(n[k] !== undefined, k);
    // windowed composition equals whole-range composition (live sliding window)
    const half = T0 + 60000;
    const w = [...compose(tl, cfg, { ...opts, to: half, origin: T0 }), ...compose(tl, cfg, { ...opts, from: half, origin: T0 })];
    assert.deepEqual(w.filter(n => n.motif === 'melody'), a.filter(n => n.motif === 'melody'));
  });

  it('more output tokens in a window -> more melody notes (monotonic)', () => {
    const counts = [0, 50, 300, 2000, 20000].map(rate => compose({ agents, tokens: rate ? tokensAt(rate, 0, 120) : [] }, cfg, opts).filter(n => n.motif === 'melody').length);
    for (let i = 1; i < counts.length; i++) assert.ok(counts[i] >= counts[i - 1], `non-decreasing ${counts}`);
    assert.ok(counts[4] > counts[0] * 3, `strictly more at high rate ${counts}`);
    // higher output rate -> higher register on average
    const avg = r => { const m = compose({ agents, tokens: tokensAt(r, 0, 120) }, cfg, opts).filter(n => n.motif === 'melody'); return m.reduce((s, n) => s + n.midi, 0) / m.length; };
    assert.ok(avg(20000) > avg(50));
  });

  it('input + cacheWrite rate drives bass/pad cutoff; cache-read ratio drives brightness', () => {
    const lo = compose({ agents, tokens: tokensAt(100, 0, 120).map(r => ({ ...r, cacheWrite: 0, in: 10 })) }, cfg, opts).filter(n => n.motif === 'bass');
    const hi = compose({ agents, tokens: tokensAt(100, 0, 120).map(r => ({ ...r, cacheWrite: 60000 })) }, cfg, opts).filter(n => n.motif === 'bass');
    assert.ok(hi[hi.length - 1].cutoff > lo[lo.length - 1].cutoff);
    const dim = compose({ agents, tokens: tokensAt(500, 0, 120).map(r => ({ ...r, cacheRead: 0 })) }, cfg, opts).filter(n => n.motif === 'melody');
    const brt = compose({ agents, tokens: tokensAt(500, 0, 120) }, cfg, opts).filter(n => n.motif === 'melody');
    assert.ok(brt[brt.length - 1].bright > dim[dim.length - 1].bright);
    assert.ok(brt[brt.length - 1].rev > dim[dim.length - 1].rev);
  });

  it('each event type yields its motif', () => {
    const tl = {
      agents,
      events: [
        { t: iso(5), agent: 'A', state: 'start' },
        { t: iso(10), agent: 'A', state: 'progress', pct: 50 },
        { t: iso(15), agent: 'A', state: 'note' },
        { t: iso(20), agent: 'B', state: 'blocked' },
        { t: iso(25), agent: 'B', state: 'failed' },
        { t: iso(30), agent: 'A', state: 'done' },
      ],
      checks: [{ t: iso(35), name: 'build-core', status: 'pass' }, { t: iso(40), name: 'test-core', status: 'fail' }],
      phases: [{ id: 'p1', startedAt: iso(50), endedAt: iso(80) }],
    };
    const notes = compose(tl, cfg, opts);
    const by = m => notes.filter(n => n.motif === m);
    const start = by('start');
    assert.equal(start.length, 3);
    assert.ok(start[0].midi < start[1].midi && start[1].midi < start[2].midi, 'start rises');
    assert.equal(by('progress').length, 1);
    assert.equal(by('note').length, 1); assert.equal(by('note')[0].voice, 'tick');
    const blocked = by('blocked');
    assert.equal(blocked.length, 3); assert.ok(blocked.every(n => n.voice === 'drone' && n.dur >= 3));
    assert.deepEqual(blocked.map(n => n.midi - blocked[0].midi).sort((a, b) => a - b), [0, 5, 7], 'sus4');
    const failed = by('failed');
    const tonal = failed.filter(n => n.voice !== 'thud');
    assert.equal(tonal.length, 2); assert.equal(tonal[0].midi - tonal[1].midi, 1, 'falling minor second');
    assert.equal(failed.filter(n => n.voice === 'thud').length, 1);
    const done = by('done');
    assert.equal(done.length, 4);
    const pc = (scaleMidi(resolveConfig(cfg), 0, 0)) % 12;
    assert.equal(done[3].midi % 12, pc, 'cadence resolves to the tonic');
    assert.ok(by('check-pass').every(n => n.voice === 'chime') && by('check-pass').length === 2);
    assert.ok(by('check-fail').every(n => n.voice === 'buzz') && by('check-fail').length === 1);
    // phase change: modulate up a fourth each time
    const ph = by('phase');
    assert.equal(ph.length, 8);
    const first = ph.filter(n => n.t < 60).sort((a, b) => a.midi - b.midi)[0].midi;
    const second = ph.filter(n => n.t >= 60).sort((a, b) => a.midi - b.midi)[0].midi;
    assert.equal(((second - first) % 12 + 12) % 12, 5);
  });

  it('respects scale, root and episode from the sound-studio config', () => {
    const tl = { agents, tokens: tokensAt(3000, 0, 120) };
    for (const [scale, root] of [['hirajoshi', 'E'], ['major', 'G'], ['maqam_bayati', 'D']]) {
      const c = { ...cfg, episode: 'zen_garden', scale, root };
      const pcs = new Set(SCALES[scale].intervals.map(iv => ((['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'].indexOf(root) + iv) % 12 + 12) % 12));
      const mel = compose(tl, c, opts).filter(n => n.motif === 'melody');
      assert.ok(mel.length > 5);
      for (const n of mel) assert.ok(pcs.has(((n.midi % 12) + 12) % 12), `${scale}/${root}: ${n.midi}`);
    }
    // episode changes timbre; presets resolve by name
    const v1 = new Set(compose({ agents, tokens: [] }, { ...cfg, episode: 'tron_1977' }, opts).filter(n => n.motif === 'melody').map(n => n.voice));
    assert.ok(v1.has('saw')); // ambient lead timbre follows the episode
    assert.equal(resolveConfig(BUILTIN_PRESETS[0].name).episode, BUILTIN_PRESETS[0].config.episode);
    // per-agent voice: pan by lane, timbre by tier
    const T = normalizeTimeline({ agents, tokens: [...tokensAt(3000, 0, 120, 'A'), ...tokensAt(3000, 0, 120, 'B')] });
    const mel = compose(T, cfg, opts).filter(n => n.motif === 'melody');
    const pans = new Map(mel.map(n => [n.agent, n.pan]));
    assert.equal(pans.get('A'), -0.8); assert.equal(pans.get('B'), 0);
    assert.ok(mel.filter(n => n.agent === 'B').every(n => ['fm-brass', 'saw'].includes(n.voice)));
  });

  it('mulberry32 is a stable seeded PRNG', () => {
    const r = mulberry32(42);
    const seq = [r(), r(), r()];
    const r2 = mulberry32(42);
    assert.deepEqual([r2(), r2(), r2()], seq);
    assert.ok(seq.every(x => x >= 0 && x < 1));
  });
});
