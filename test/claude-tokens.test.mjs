import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, appendFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTrackerServer } from '../bin/serve.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BIN = join(REPO, 'bin', 'claude-tokens.mjs');
const SECRET = 'sk-ant-FAKE-SECRET-do-not-leak-1234567890';

const asst = (id, ts, usage, text) => JSON.stringify({
  type: 'assistant', uuid: 'u-' + id + ts, timestamp: ts, sessionId: 's1',
  message: { id, model: 'claude-sonnet-5-5', role: 'assistant', content: [{ type: 'text', text }], usage },
});
const user = (ts, text) => JSON.stringify({ type: 'user', timestamp: ts, message: { role: 'user', content: text } });

describe('gantt-claude-tokens collector', () => {
  let dir, root, sess;
  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'gantt-ctok-'));
    root = join(dir, 'proj'); sess = join(dir, 'session');
    mkdirSync(join(root, '.tracker'), { recursive: true });
    mkdirSync(join(sess, 'tasks'), { recursive: true });
    const u1 = { input_tokens: 10, cache_creation_input_tokens: 1000, cache_read_input_tokens: 5000, output_tokens: 200, cache_creation: { ephemeral_5m_input_tokens: 1000, ephemeral_1h_input_tokens: 0 } };
    const u2 = { input_tokens: 5, cache_creation_input_tokens: 300, cache_read_input_tokens: 6000, output_tokens: 400 };
    // msg_A appears twice (split content blocks repeat usage) -> counted once.
    writeFileSync(join(dir, 'main.jsonl'), [
      user('2026-01-01T00:00:00.000Z', 'Please use ' + SECRET),
      asst('msg_A', '2026-01-01T00:00:01.000Z', u1, 'thinking about ' + SECRET),
      asst('msg_A', '2026-01-01T00:00:01.500Z', u1, 'tool call with ' + SECRET),
      asst('msg_B', '2026-01-01T00:00:03.000Z', u2, 'done ' + SECRET),
    ].join('\n') + '\n');
    writeFileSync(join(sess, 'tasks', 'a1b2c3d4e5f6a7b8c.output'), asst('msg_C', '2026-01-01T00:00:02.000Z', { input_tokens: 3, cache_creation_input_tokens: 0, cache_read_input_tokens: 100, output_tokens: 50 }, SECRET) + '\n');
    writeFileSync(join(sess, 'tasks', 'bash123.output'), 'plain text bash output ' + SECRET + '\n');
    writeFileSync(join(root, '.tracker', 'agents.map.json'), JSON.stringify({ ORCH: join(dir, 'main.jsonl') }));
    execFileSync(process.execPath, [BIN, '--root', root, '--session-dir', sess, '--once', '--quiet']);
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  it('dedupes by message id and writes the tokens/<agent>.json totals', () => {
    const t = JSON.parse(readFileSync(join(root, '.tracker', 'tokens', 'ORCH.json'), 'utf8'));
    assert.equal(t.turns, 2);
    assert.equal(t.cacheWrite, 1300);
    assert.equal(t.input, 15 + 1300);
    assert.equal(t.cacheRead, 11000);
    assert.equal(t.output, 600);
    assert.equal(t.contextPeak, 5 + 300 + 6000);
    assert.equal(t.contextUsed, 6305);
    assert.equal(t.model, 'claude-sonnet-5-5');
    assert.equal(t.firstT, '2026-01-01T00:00:01.500Z'); // last occurrence of msg_A wins (same as token_collector.py)
    assert.equal(t.lastT, '2026-01-01T00:00:03.000Z');
  });

  it('auto-discovers unmapped subagent transcripts as sub-<first8> and writes a sorted timeline', () => {
    const files = readdirSync(join(root, '.tracker', 'tokens')).sort();
    assert.deepEqual(files, ['ORCH.json', 'sub-a1b2c3d4.json']);
    const lines = readFileSync(join(root, '.tracker', 'token-timeline.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.equal(lines.length, 3);
    assert.deepEqual(lines.map(l => l.agent), ['ORCH', 'sub-a1b2c3d4', 'ORCH']);
    assert.deepEqual(Object.keys(lines[0]).sort(), ['agent', 'cacheRead', 'cacheWrite', 'in', 'model', 'out', 't']);
  });

  it('never copies message content into outputs', () => {
    const all = readdirSync(join(root, '.tracker'), { recursive: true }).filter(f => /\.jsonl?$/.test(String(f)));
    assert.ok(all.length >= 3);
    for (const f of all) {
      const txt = readFileSync(join(root, '.tracker', String(f)), 'utf8');
      assert.ok(!txt.includes(SECRET), 'secret leaked into ' + f);
      assert.ok(!txt.includes('thinking about'), 'content leaked into ' + f);
    }
  });

  it('serve.mjs reads Claude Code transcripts via agents.map.json without collector output', async () => {
    const r2 = join(dir, 'proj2');
    mkdirSync(join(r2, '.tracker'), { recursive: true });
    writeFileSync(join(r2, '.tracker', 'plan.json'), JSON.stringify({ project: 'P2', agents: [{ id: 'ORCH', model: 'sonnet', role: 'orchestrator' }] }));
    writeFileSync(join(r2, '.tracker', 'agents.map.json'), JSON.stringify({ ORCH: join(dir, 'main.jsonl') }));
    const inst = createTrackerServer({ root: r2, port: 0, autoSongs: false });
    const s = await inst.buildState();
    const tk = s.agents.find(a => a.id === 'ORCH').tokens;
    assert.equal(tk.turns, 2);
    assert.equal(tk.output, 600);
    assert.equal(tk.cacheWrite, 1300);
    assert.equal(tk.priceKey, 'sonnet-5-5');
    assert.equal(tk.contextWindow, 1_000_000);
    // 15*2 + 1000*2*1.25 (5m TTL) + 300*2*2 + 11000*0.1 + 600*10 = 30+2500+1200+1100+6000 = 10830 / 1e6
    assert.equal(tk.estCostUsd, 0.0108);
    // incremental append is picked up
    appendFileSync(join(dir, 'main.jsonl'), asst('msg_D', '2026-01-01T00:00:09.000Z', { input_tokens: 1, cache_read_input_tokens: 0, output_tokens: 7 }, SECRET) + '\n');
    const s2 = await inst.buildState();
    assert.equal(s2.agents.find(a => a.id === 'ORCH').tokens.turns, 3);
    assert.ok(!JSON.stringify(s2).includes(SECRET));
  });
});
