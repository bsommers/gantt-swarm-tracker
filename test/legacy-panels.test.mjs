// Tests for the panels restored from the older per-repo dashboards:
// legacy .tracker/tokens.json, .tracker/media.json galleries, WAV waveform peaks,
// and /files confinement with symlinked out/ and dist/ roots.
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTrackerServer, parseWav, computePeaks, wavDuration } from '../bin/serve.mjs';

function get(port, path, headers = {}) {
  return new Promise((res, rej) => {
    const req = http.request({ host: '127.0.0.1', port, path, headers }, r => {
      const chunks = [];
      r.on('data', c => chunks.push(c));
      r.on('end', () => res({ status: r.statusCode, headers: r.headers, buf: Buffer.concat(chunks), body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', rej);
    req.end();
  });
}
const json = async (port, path) => { const r = await get(port, path); assert.equal(r.status, 200, path + ' -> ' + r.status + ' ' + r.body); return JSON.parse(r.body); };

// PCM WAV builder: fn(i) -> sample in -1..1, mono or multi-channel.
export function makeWav({ rate = 8000, seconds = 1, bits = 16, ch = 1, float = false, fn = i => Math.sin(i / 10) }) {
  const frames = Math.round(rate * seconds), bps = bits / 8, dataLen = frames * ch * bps;
  const b = Buffer.alloc(44 + dataLen);
  b.write('RIFF', 0, 'latin1'); b.writeUInt32LE(36 + dataLen, 4); b.write('WAVE', 8, 'latin1');
  b.write('fmt ', 12, 'latin1'); b.writeUInt32LE(16, 16); b.writeUInt16LE(float ? 3 : 1, 20); b.writeUInt16LE(ch, 22);
  b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * ch * bps, 28); b.writeUInt16LE(ch * bps, 32); b.writeUInt16LE(bits, 34);
  b.write('data', 36, 'latin1'); b.writeUInt32LE(dataLen, 40);
  for (let i = 0; i < frames; i++) for (let c = 0; c < ch; c++) {
    const v = Math.max(-1, Math.min(1, fn(i, c))), o = 44 + (i * ch + c) * bps;
    if (float) b.writeFloatLE(v, o);
    else if (bits === 8) b[o] = Math.round(v * 127 + 128);
    else if (bits === 16) b.writeInt16LE(Math.round(v * 32767), o);
    else if (bits === 24) b.writeIntLE(Math.round(v * 8388607), o, 3);
    else b.writeInt32LE(Math.round(v * 2147483647), o);
  }
  return b;
}

describe('WAV parsing and peaks', () => {
  it('parses 8/16/24/32-bit PCM and float32 headers and durations', () => {
    for (const [bits, float] of [[8, false], [16, false], [24, false], [32, false], [32, true]]) {
      const w = parseWav(makeWav({ rate: 4000, seconds: 0.5, bits, float, ch: 2 }));
      assert.ok(w, `bits=${bits} float=${float}`);
      assert.equal(w.rate, 4000); assert.equal(w.ch, 2); assert.equal(w.bits, bits);
      assert.ok(Math.abs(wavDuration(w) - 0.5) < 1e-9);
    }
  });
  it('rejects non-WAV and truncated input', () => {
    assert.equal(parseWav(Buffer.from('not a wav file at all, definitely not one, no')), null);
    assert.equal(parseWav(Buffer.alloc(10)), null);
    assert.equal(computePeaks(Buffer.from('RIFF....WAVEjunk'.padEnd(64, 'x')), 16), null);
  });
  it('computes a peak envelope that follows the signal (silence then loud)', () => {
    const buf = makeWav({ rate: 8000, seconds: 1, fn: i => (i < 4000 ? 0 : (i % 2 ? 0.8 : -0.8)) });
    const r = computePeaks(buf, 8);
    assert.equal(r.peaks.length, 8);
    assert.ok(r.peaks.slice(0, 4).every(p => p === 0), JSON.stringify(r.peaks));
    assert.ok(r.peaks.slice(4).every(p => p > 0.75 && p <= 1), JSON.stringify(r.peaks));
    assert.equal(r.duration, 1); assert.equal(r.rate, 8000); assert.equal(r.channels, 1);
  });
  it('reads every channel (signal only on the right channel)', () => {
    const r = computePeaks(makeWav({ ch: 2, fn: (i, c) => (c === 1 ? 0.5 : 0) }), 4);
    assert.ok(r.peaks.every(p => Math.abs(p - 0.5) < 0.01), JSON.stringify(r.peaks));
  });
});

describe('legacy panels server routes', () => {
  let work, outside, inst, port;

  before(async () => {
    work = mkdtempSync(join(tmpdir(), 'gantt-legacy-'));
    outside = mkdtempSync(join(tmpdir(), 'gantt-outside-'));
    const trk = join(work, '.tracker');
    mkdirSync(join(trk, 'tokens'), { recursive: true });
    writeFileSync(join(trk, 'plan.json'), JSON.stringify({
      project: 'Legacy Demo', phases: [{ id: 'build', name: 'Build', status: 'active' }],
      agents: [
        { id: 'engine', name: 'Engine', role: 'engine', model: 'sonnet', phase: 'build' },
        { id: 'art', name: 'Art', role: 'art', model: 'haiku', phase: 'build' },
        { id: 'lead', name: 'Lead', role: 'lead', model: 'opus', phase: 'build' },
      ],
    }));
    // Legacy aggregate written by the old tools/swarm-tracker/bin/tokens.mjs ("input" excludes cache writes).
    writeFileSync(join(trk, 'tokens.json'), JSON.stringify({
      updatedAt: '2026-11-01T10:00:00.000Z', estimate: true,
      agents: {
        engine: { input: 1000, output: 5000, cacheRead: 200000, cacheWrite: 30000, model: 'claude-sonnet-4-6', turns: 12, tokens: 236000, tier: 'sonnet', cost: 0.5 },
        art: { input: 500, output: 2000, cacheRead: 50000, cacheWrite: 10000, model: 'claude-haiku-4-5', turns: 5, tokens: 62500, tier: 'haiku', cost: 0.05 },
        lead: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, model: 'claude-opus-4-6', turns: 1 },
        'sub-ghost': { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, model: 'claude-haiku-4-5', turns: 1 },
        '': { input: 5 },
        bad: 'nope',
      },
      byTier: {}, total: { tokens: 298502, cost: 0.55 },
    }));
    // Per-agent token file wins over the legacy entry for the same id.
    writeFileSync(join(trk, 'tokens', 'lead.json'), JSON.stringify({ agent: 'lead', input: 7000, cacheWrite: 0, cacheRead: 0, output: 3000, model: 'claude-opus-4-6', turns: 3 }));

    // Media config: valid dirs plus entries that must be ignored.
    writeFileSync(join(trk, 'media.json'), JSON.stringify({
      shots: ['docs/screens', '../escape', '/etc', '.git', 'out'],
      chars: ['assets/models'], textures: ['assets/textures'],
      videos: ['assets/video'], audio: ['assets/sfx', 'assets/../../x'],
    }));
    for (const d of ['docs/screens', 'assets/models', 'assets/textures', 'assets/video', 'assets/sfx', 'out/music', 'out/sfx', 'out/videos', 'out/shots', 'out/recording/frames', '.git']) mkdirSync(join(work, d), { recursive: true });
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8cfc0f01f0005000201a5a3d8f40000000049454e44ae426082', 'hex');
    writeFileSync(join(work, 'docs/screens/menu.png'), png);
    writeFileSync(join(work, 'assets/models/hero.png'), png);
    writeFileSync(join(work, 'assets/textures/brick_color.jpg'), png);
    writeFileSync(join(work, 'assets/textures/brick_normal.jpg'), png);
    writeFileSync(join(work, 'out/top.png'), png);
    writeFileSync(join(work, 'out/recording/frames/frame_00001.png'), png);
    writeFileSync(join(work, 'out/shots/s1.png'), png);
    writeFileSync(join(work, '.git/leak.png'), png);
    writeFileSync(join(work, 'assets/video/intro.mp4'), Buffer.alloc(64, 1));
    writeFileSync(join(work, 'out/videos/clip.webm'), Buffer.alloc(64, 2));
    writeFileSync(join(work, 'out/music/theme.wav'), makeWav({ rate: 8000, seconds: 2, fn: i => Math.sin(i / 5) * 0.6 }));
    writeFileSync(join(work, 'out/sfx/jump.wav'), makeWav({ rate: 8000, seconds: 0.25, bits: 8 }));
    writeFileSync(join(work, 'out/sfx/coin.mp3'), Buffer.alloc(32, 3));
    writeFileSync(join(work, 'out/sfx/fake.wav'), Buffer.from('RIFF0000WAVEnot really a wav file, sorry; padding padding'));
    writeFileSync(join(work, 'assets/sfx/door.wav'), makeWav({ rate: 4000, seconds: 0.5, bits: 24, ch: 2 }));
    writeFileSync(join(work, 'out/range.bin'), '0123456789');

    // Secrets outside every root, and symlinks that try to reach them.
    writeFileSync(join(outside, 'secret.wav'), makeWav({ seconds: 0.1 }));
    writeFileSync(join(outside, 'secret.txt'), 'top secret');
    writeFileSync(join(trk, 'secret.txt'), 'tracker secret');
    symlinkSync(join(outside, 'secret.txt'), join(work, 'out', 'escape.txt'));
    symlinkSync(join(outside, 'secret.wav'), join(work, 'out', 'music', 'escape.wav'));
    symlinkSync(outside, join(work, 'assets', 'sfx', 'linkdir'));
    // dist/ is itself a symlink to a directory on "another disk".
    const distTarget = join(outside, 'dist-real');
    mkdirSync(join(distTarget, 'pkg'), { recursive: true });
    writeFileSync(join(distTarget, 'pkg', 'app.zip'), 'zipbytes');
    symlinkSync(distTarget, join(work, 'dist'));

    inst = createTrackerServer({ root: work, port: 0, host: '127.0.0.1', autoSongs: false });
    ({ port } = await inst.start());
  });

  after(async () => {
    if (inst) await inst.stop();
    rmSync(work, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  it('GET /api/tokens folds legacy .tracker/tokens.json into per-agent, per-model, totals and cost', async () => {
    const t = await json(port, '/api/tokens');
    assert.equal(t.available, true);
    assert.equal(t.legacy.file, '.tracker/tokens.json');
    assert.equal(t.legacy.updatedAt, '2026-11-01T10:00:00.000Z');
    assert.equal(t.legacy.agents, 4); // '' and the non-object entry are dropped
    assert.equal(t.legacy.used, 3); // lead comes from tokens/lead.json instead
    assert.deepEqual(t.legacy.reportedTotal, { tokens: 298502, cost: 0.55 });
    const engine = t.byTask.find(r => r.id === 'engine');
    assert.equal(engine.input, 31000, 'legacy input + cacheWrite');
    assert.equal(engine.cacheWrite, 30000);
    assert.equal(engine.cacheRead, 200000);
    assert.equal(engine.output, 5000);
    assert.equal(engine.turns, 12);
    assert.equal(engine.actualModel, 'claude-sonnet-4-6');
    assert.ok(engine.estCostUsd > 0);
    const lead = t.byTask.find(r => r.id === 'lead');
    assert.equal(lead.input, 7000); assert.equal(lead.output, 3000);
    const ghost = t.byTask.find(r => r.id === 'sub-ghost');
    assert.ok(ghost, 'unplanned legacy agents still count');
    const models = t.byModel.map(m => m.key).sort();
    assert.deepEqual(models, ['claude-haiku-4-5', 'claude-opus-4-6', 'claude-sonnet-4-6']);
    const sum = t.byTask.reduce((s, r) => s + r.estCostUsd, 0);
    assert.ok(Math.abs(sum - t.totals.estCostUsd) < 0.001);
    assert.equal(t.totals.output, 5000 + 2000 + 3000 + 10);
  });

  it('per-agent tokens from the legacy file appear on /api/state agents', async () => {
    const s = await json(port, '/api/state');
    const art = s.agents.find(a => a.id === 'art');
    assert.equal(art.tokens.output, 2000);
    assert.equal(s.tokenSummary.legacy.used, 3);
  });

  it('GET /api/media lists images by kind, audio and video from out/ and media.json roots only', async () => {
    const m = await json(port, '/api/media');
    assert.deepEqual(m.dirs, ['docs/screens', 'out', 'assets/models', 'assets/textures', 'assets/video', 'assets/sfx']);
    const paths = m.images.map(g => g.kind + ':' + g.path).sort();
    assert.deepEqual(paths, [
      'char:assets/models/hero.png',
      'shot:docs/screens/menu.png',
      'shot:out/shots/s1.png',
      'shot:out/top.png',
      'tex:assets/textures/brick_color.jpg',
    ]);
    assert.ok(!m.images.some(g => g.path.includes('frame_') || g.path.includes('.git')));
    const au = Object.fromEntries(m.audio.map(a => [a.path, a]));
    assert.equal(au['out/music/theme.wav'].kind, 'music');
    assert.equal(au['out/music/theme.wav'].duration, 2);
    assert.equal(au['out/music/theme.wav'].waveform, true);
    assert.equal(au['out/sfx/jump.wav'].duration, 0.25);
    assert.equal(au['out/sfx/coin.mp3'].waveform, false);
    assert.equal(au['out/sfx/coin.mp3'].duration, null);
    assert.equal(au['assets/sfx/door.wav'].kind, 'audio');
    assert.equal(au['assets/sfx/door.wav'].duration, 0.5);
    assert.deepEqual(m.videos.map(v => v.path).sort(), ['assets/video/intro.mp4', 'out/videos/clip.webm']);
    assert.equal(m.counts.chars, 1); assert.equal(m.counts.textures, 1); assert.equal(m.counts.videos, 2);
    const s = await json(port, '/api/state');
    assert.equal(s.media.counts.audio, m.counts.audio);
  });

  it('serves media files from media.json roots with the right types, and range requests', async () => {
    let r = await get(port, '/files/assets/models/hero.png');
    assert.equal(r.status, 200); assert.equal(r.headers['content-type'], 'image/png');
    r = await get(port, '/files/out/music/theme.wav');
    assert.equal(r.status, 200); assert.equal(r.headers['content-type'], 'audio/wav');
    r = await get(port, '/files/assets/video/intro.mp4');
    assert.equal(r.status, 200); assert.equal(r.headers['content-type'], 'video/mp4');
    r = await get(port, '/files/out/range.bin', { Range: 'bytes=-3' });
    assert.equal(r.status, 206); assert.equal(r.body, '789'); assert.equal(r.headers['content-range'], 'bytes 7-9/10');
    r = await get(port, '/files/out/range.bin', { Range: 'bytes=2-4' });
    assert.equal(r.status, 206); assert.equal(r.body, '234');
  });

  it('GET /api/wav-peaks returns a waveform for confined WAVs and refuses everything else', async () => {
    const p = await json(port, '/api/wav-peaks?n=32&f=' + encodeURIComponent('out/music/theme.wav'));
    assert.equal(p.peaks.length, 32); assert.equal(p.duration, 2); assert.equal(p.rate, 8000);
    assert.ok(p.peaks.every(v => v > 0.5 && v <= 0.61), JSON.stringify(p.peaks));
    const d = await json(port, '/api/wav-peaks?f=' + encodeURIComponent('assets/sfx/door.wav'));
    assert.equal(d.peaks.length, 96); assert.equal(d.channels, 2); assert.equal(d.bits, 24);
    const clamp = await json(port, '/api/wav-peaks?n=99999&f=out/sfx/jump.wav');
    assert.equal(clamp.peaks.length, 512);
    assert.equal((await get(port, '/api/wav-peaks?f=out/sfx/fake.wav')).status, 422);
    assert.equal((await get(port, '/api/wav-peaks?f=out/sfx/coin.mp3')).status, 403);
    assert.equal((await get(port, '/api/wav-peaks?f=out/sfx/missing.wav')).status, 404);
    assert.equal((await get(port, '/api/wav-peaks?f=' + encodeURIComponent('out/../.tracker/x.wav'))).status, 403);
    assert.equal((await get(port, '/api/wav-peaks?f=' + encodeURIComponent(join(outside, 'secret.wav')))).status, 403);
    assert.equal((await get(port, '/api/wav-peaks?f=out/music/escape.wav')).status, 403, 'symlink out of the root');
    assert.equal((await get(port, '/api/wav-peaks?f=assets/sfx/linkdir/secret.wav')).status, 403, 'symlinked dir out of a media root');
  });

  it('serves a symlinked dist/ root, but keeps every file inside that root (traversal test)', async () => {
    let r = await get(port, '/files/dist/pkg/app.zip');
    assert.equal(r.status, 200, 'dist/ symlinked to another directory is served');
    assert.equal(r.body, 'zipbytes');
    const s = await json(port, '/api/state');
    assert.ok(s.artifacts.some(a => a.path === 'dist/pkg/app.zip'));
    const forbidden = [
      '/files/out/escape.txt', // symlink inside out/ pointing outside
      '/files/dist/../.tracker/secret.txt',
      '/files/dist/%2e%2e/.tracker/secret.txt',
      '/files/dist/..%2f..%2f' + encodeURIComponent(outside.slice(1)) + '/secret.txt',
      '/files/out/%2e%2e/%2e%2e/etc/passwd',
      '/files/..%2f.tracker%2fplan.json',
      '/files/.tracker/plan.json',
      '/files/' + encodeURIComponent(join(outside, 'secret.txt')),
      '/files/.git/leak.png', // media.json ".git" entry was ignored
      '/files/assets/sfx/linkdir/secret.txt',
      '/files/assets/../.tracker/secret.txt',
      '/files/out/a%00b',
    ];
    for (const p of forbidden) {
      r = await get(port, p);
      assert.equal(r.status, 403, p + ' -> ' + r.status);
      assert.ok(!r.body.includes('secret'), p);
    }
    assert.equal((await get(port, '/files/out/nope.png')).status, 404);
  });

  it('serves a symlinked out/ root as well', async () => {
    const work2 = mkdtempSync(join(tmpdir(), 'gantt-outlink-'));
    const target = mkdtempSync(join(tmpdir(), 'gantt-outtarget-'));
    mkdirSync(join(work2, '.tracker'), { recursive: true });
    writeFileSync(join(work2, '.tracker', 'plan.json'), '{"project":"x","agents":[]}');
    mkdirSync(join(target, 'shots'), { recursive: true });
    writeFileSync(join(target, 'shots', 'a.png'), 'png');
    writeFileSync(join(target, '..', 'sibling-' + target.split('/').pop() + '.txt'), 'sibling secret');
    symlinkSync(target, join(work2, 'out'));
    const i2 = createTrackerServer({ root: work2, port: 0, host: '127.0.0.1', autoSongs: false });
    const { port: p2 } = await i2.start();
    try {
      const r = await get(p2, '/files/out/shots/a.png');
      assert.equal(r.status, 200); assert.equal(r.body, 'png');
      const s = await json(p2, '/api/state');
      assert.deepEqual(s.gallery.map(g => g.path), ['out/shots/a.png']);
      const sib = '/files/out/..%2f' + encodeURIComponent('sibling-' + target.split('/').pop() + '.txt');
      assert.equal((await get(p2, sib)).status, 403);
      assert.equal(realpathSync(join(work2, 'out')), realpathSync(target));
    } finally {
      await i2.stop();
      rmSync(work2, { recursive: true, force: true });
      rmSync(join(target, '..', 'sibling-' + target.split('/').pop() + '.txt'), { force: true });
      rmSync(target, { recursive: true, force: true });
    }
  });

  it('dashboard ships the token, media and waveform panels', async () => {
    const r = await get(port, '/');
    for (const id of ['id="tokPanel"', 'id="mediaPanel"', 'id="medTabs"', 'data-g="char"', 'data-g="tex"', '/api/wav-peaks', 'function drawPeaks']) {
      assert.ok(r.body.includes(id), id);
    }
  });
});
