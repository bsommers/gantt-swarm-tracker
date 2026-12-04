import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTrackerServer } from '../bin/serve.mjs';
import { parseWavHeader, analyzeWav } from '../lib/synth.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SONG = join(REPO, 'bin', 'song.mjs');
const T0 = Date.parse('2026-01-01T00:00:00.000Z');
const iso = s => new Date(T0 + s * 1000).toISOString();

function request({ port, path, method = 'GET', headers = {}, body = null, chunks = null }) {
  return new Promise((res, rej) => {
    const req = http.request({ host: '127.0.0.1', port, path, method, headers }, r => {
      const bufs = []; r.on('data', c => bufs.push(c));
      r.on('end', () => { const t = Buffer.concat(bufs).toString('utf8'); let json = null; try { json = JSON.parse(t); } catch { /* */ } res({ status: r.statusCode, body: t, json }); });
    });
    req.on('error', e => (e.code === 'ECONNRESET' || e.code === 'EPIPE' ? res({ status: 0, reset: true }) : rej(e)));
    if (chunks) { (async () => { for (const c of chunks) { if (!req.write(c)) await new Promise(r => req.once('drain', r)); } req.end(); })().catch(() => {}); }
    else { if (body != null) req.write(body); req.end(); }
  });
}

function fixture(root) {
  const trk = join(root, '.tracker');
  mkdirSync(join(trk, 'events'), { recursive: true });
  mkdirSync(join(trk, 'checks'), { recursive: true });
  writeFileSync(join(trk, 'plan.json'), JSON.stringify({ project: 'Song Fixture', phases: [{ id: 'build', name: 'Build', status: 'active', startedAt: iso(0) }], agents: [{ id: 'A', model: 'sonnet', role: 'core' }, { id: 'B', model: 'opus', role: 'web' }] }));
  writeFileSync(join(trk, 'events', 'A.jsonl'), [[1, 'start'], [20, 'progress'], [50, 'done']].map(([s, st]) => JSON.stringify({ t: iso(s), agent: 'A', state: st, pct: st === 'done' ? 100 : 30, msg: 'x' })).join('\n') + '\n');
  writeFileSync(join(trk, 'events', 'B.jsonl'), [[5, 'start'], [40, 'failed']].map(([s, st]) => JSON.stringify({ t: iso(s), agent: 'B', state: st, msg: 'y' })).join('\n') + '\n');
  writeFileSync(join(trk, 'checks', 'build-core.json'), JSON.stringify({ name: 'build-core', status: 'pass', t: iso(45) }));
  const tl = [];
  for (let s = 0; s < 60; s += 2) tl.push({ t: iso(s), in: 2, cacheWrite: 300, cacheRead: 9000, out: 150 + s * 10, model: 'claude-sonnet-5-5', agent: s % 4 ? 'A' : 'B' });
  writeFileSync(join(trk, 'token-timeline.jsonl'), tl.map(r => JSON.stringify(r)).join('\n') + '\n');
}

describe('songs, WAV render and token-timeline API', () => {
  let dir, root, inst, port;
  before(async () => {
    dir = mkdtempSync(join(tmpdir(), 'gantt-songs-'));
    root = join(dir, 'proj');
    fixture(root);
    inst = createTrackerServer({ root, port: 0, host: '127.0.0.1', autoSongs: false, renderMinIntervalMs: 60000 });
    port = (await inst.start()).port;
  });
  after(async () => {
    for (let i = 0; i < 200 && (inst.songRender.busy || inst.songRender.pending); i++) await new Promise(r => setTimeout(r, 100));
    await inst.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  it('GET /api/token-timeline is bounded and validates params', async () => {
    const all = await request({ port, path: '/api/token-timeline' });
    assert.equal(all.status, 200);
    assert.equal(all.json.records.length, 30);
    const lim = await request({ port, path: '/api/token-timeline?limit=5&since=' + encodeURIComponent(iso(10)) });
    assert.equal(lim.status, 200);
    assert.equal(lim.json.records.length, 5);
    assert.ok(lim.json.records.every(r => Date.parse(r.t) > T0 + 10000));
    assert.equal(lim.json.truncated, true);
    assert.equal((await request({ port, path: '/api/token-timeline?limit=5000' })).status, 200);
    for (const bad of ['limit=5001', 'limit=0', 'limit=-1', 'limit=abc', 'limit=1.5', 'since=not-a-date', 'since=2026-13-99T00:00:00Z']) {
      const r = await request({ port, path: '/api/token-timeline?' + bad });
      assert.equal(r.status, 400, bad);
    }
    const st = await request({ port, path: '/api/state' });
    assert.ok(st.json.tokenSummary.rates && Array.isArray(st.json.tokenSummary.rates.series));
    assert.equal(st.json.tokenSummary.pricing.asOf, '2026-11-03');
  });

  it('POST /api/songs accepts only audio/webm|ogg, caps size, ignores client file names', async () => {
    const bad = await request({ port, path: '/api/songs', method: 'POST', headers: { 'Content-Type': 'text/html' }, body: '<script>' });
    assert.equal(bad.status, 415);
    const bad2 = await request({ port, path: '/api/songs', method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: 'x' });
    assert.equal(bad2.status, 415);
    const xs = await request({ port, path: '/api/songs', method: 'POST', headers: { 'Content-Type': 'audio/webm', Origin: 'https://evil.example' }, body: 'x' });
    assert.equal(xs.status, 403);

    const evil = '../../../escape';
    const ok = await request({ port, path: '/api/songs?session=' + encodeURIComponent(evil) + '&name=' + encodeURIComponent('../../pwn.webm') + '&from=' + encodeURIComponent(iso(0)) + '&preset=Glass', method: 'POST', headers: { 'Content-Type': 'audio/webm;codecs=opus', 'X-Filename': '../../pwn.webm' }, body: Buffer.from('1A45DFA3fakewebm', 'utf8') });
    assert.equal(ok.status, 200);
    assert.match(ok.json.name, /^song-fixture-live-[a-z0-9]+\.webm$/);
    const files = readdirSync(join(root, 'out', 'songs'));
    assert.ok(files.includes(ok.json.name));
    assert.ok(!existsSync(join(dir, 'escape.webm')) && !existsSync(join(root, 'pwn.webm')) && !existsSync(join(dir, 'pwn.webm')));
    const meta = JSON.parse(readFileSync(join(root, 'out', 'songs', ok.json.name.replace(/\.webm$/, '.json')), 'utf8'));
    assert.equal(meta.kind, 'live'); assert.equal(meta.project, 'Song Fixture'); assert.equal(meta.from, iso(0)); assert.equal(meta.preset, 'Glass');
    // same valid session token overwrites the same file (autosave)
    const again = await request({ port, path: '/api/songs?session=abcdef123', method: 'POST', headers: { 'Content-Type': 'audio/ogg' }, body: 'OggS1' });
    const again2 = await request({ port, path: '/api/songs?session=abcdef123', method: 'POST', headers: { 'Content-Type': 'audio/ogg' }, body: 'OggS2' });
    assert.equal(again.json.name, again2.json.name);
    assert.equal(readFileSync(join(root, 'out', 'songs', again2.json.name), 'utf8'), 'OggS2');
    // served through the confined /files/ route
    const served = await request({ port, path: again2.json.url });
    assert.equal(served.status, 200); assert.equal(served.body, 'OggS2');
    const trav = await request({ port, path: '/files/out/songs/..%2F..%2F.tracker%2Fplan.json' });
    assert.equal(trav.status, 403);

    // size cap: declared and streamed (chunked) bodies over 50 MB are refused
    const big = await request({ port, path: '/api/songs', method: 'POST', headers: { 'Content-Type': 'audio/webm', 'Content-Length': String(50 * 1024 * 1024 + 1) }, body: 'x'.repeat(10) });
    assert.ok(big.status === 413 || big.reset, 'declared oversize refused');
    const chunk = Buffer.alloc(1024 * 1024, 1);
    const streamed = await request({ port, path: '/api/songs', method: 'POST', headers: { 'Content-Type': 'audio/webm', 'Transfer-Encoding': 'chunked' }, chunks: Array.from({ length: 51 }, () => chunk) });
    assert.ok(streamed.status === 413 || streamed.reset, 'streamed oversize refused');
    const list = await request({ port, path: '/api/songs' });
    assert.ok(list.json.songs.every(s => s.size < 50 * 1024 * 1024));
    assert.ok(list.json.songs.some(s => s.kind === 'live'));
  });

  it('POST /api/songs/render is debounced and runs one render at a time', async () => {
    const first = await request({ port, path: '/api/songs/render', method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ minutes: 0.25 }) });
    assert.equal(first.status, 202);
    assert.match(first.json.file, /^song-fixture-session-\d{8}T\d{6}Z\.wav$/);
    const second = await request({ port, path: '/api/songs/render', method: 'POST', body: '{}' });
    assert.equal(second.status, 429);
    assert.equal(second.json.busy, true);
    for (let i = 0; i < 300 && (inst.songRender.busy || inst.songRender.pending); i++) await new Promise(r => setTimeout(r, 100));
    const third = await request({ port, path: '/api/songs/render', method: 'POST', body: '{}' });
    assert.equal(third.status, 429);
    assert.equal(third.json.debounced, true);
    assert.ok(third.json.retryAfterMs > 0);
    const wav = readFileSync(join(root, 'out', 'songs', first.json.file));
    assert.equal(parseWavHeader(wav).channels, 2);
    assert.ok(existsSync(join(root, 'out', 'songs', first.json.file.replace(/\.wav$/, '.json'))));
  });

  it('bin/song.mjs writes a valid, deterministic 16-bit stereo WAV of the requested length', () => {
    const a = join(dir, 'a.wav'), b = join(dir, 'b.wav');
    const rep = JSON.parse(execFileSync(process.execPath, [SONG, '--root', root, '--minutes', '0.25', '--seed', '3', '--out', a, '--json'], { encoding: 'utf8' }));
    execFileSync(process.execPath, [SONG, '--root', root, '--minutes', '0.25', '--seed', '3', '--out', b]);
    const wa = readFileSync(a), wb = readFileSync(b);
    assert.ok(wa.equals(wb), 'same inputs -> identical bytes');
    const h = parseWavHeader(wa);
    assert.equal(h.format, 1); assert.equal(h.channels, 2); assert.equal(h.bitsPerSample, 16); assert.equal(h.sampleRate, 44100);
    assert.equal(h.blockAlign, 4); assert.equal(h.byteRate, 44100 * 4);
    assert.equal(h.riffSize, wa.length - 8); assert.equal(h.dataBytes, wa.length - 44);
    assert.ok(Math.abs(h.durationSec - 18) < 0.5, '15 s of music + 3 s tail, got ' + h.durationSec);
    const an = analyzeWav(wa);
    assert.ok(an.peak > 0.1 && an.peak <= 0.96, 'peak ' + an.peak);
    assert.ok(an.rmsDb > -40, 'not silent');
    assert.ok(rep.notes.total > 10 && rep.notes.byMotif.melody > 0 && rep.notes.byMotif.failed > 0);
    const c = join(dir, 'c.wav');
    execFileSync(process.execPath, [SONG, '--root', root, '--minutes', '0.25', '--seed', '4', '--out', c]);
    assert.ok(!readFileSync(c).equals(wa), 'different seed -> different audio');
  });
});
