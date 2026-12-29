import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { loadHosts, loadPrefs, recommend } from '../lib/balance.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const BALANCE = join(REPO, 'bin/balance.mjs');
const PREFS = join(REPO, 'balance.prefs.example.json');

const HOSTS = {
  hosts: [
    { id: 'small', role: 'workstation', reachable: true, cores: 12, threads: 12, cpuPct: 20, memPct: 77, jobs: { total: 14 } },
    { id: 'large', role: 'builder', reachable: true, cores: 16, threads: 32, cpuPct: 5, memPct: 40, jobs: { total: 80 } },
    { id: 'mid', role: 'lab', reachable: true, cores: 24, threads: 24, cpuPct: 6, memPct: 13, jobs: { total: 4 } },
  ],
};

function run(...args) {
  return spawnSync(process.execPath, [BALANCE, ...args], { encoding: 'utf8' });
}

function withTemp(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'gantt-balance-'));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('fleet load balance', () => {
  it('prints help and exits zero', () => {
    const result = run('--help');
    assert.equal(result.status, 0);
    assert.match(result.stdout, /recommend/);
  });

  it('gives larger open hosts more slots and holds a workstation with high memory', () => {
    withTemp((dir) => {
      const hosts = join(dir, 'hosts.json');
      writeFileSync(hosts, JSON.stringify(HOSTS));
      const result = run('recommend', '--hosts', hosts, '--prefs', PREFS, '--assign', '10');
      assert.equal(result.status, 0, result.stderr);
      const data = JSON.parse(result.stdout);
      const byId = Object.fromEntries(data.hosts.map((row) => [row.id, row]));
      assert.equal(byId.small.hold, true);
      assert.ok(byId.small.holdReasons.includes('workstation-memory'));
      assert.equal(byId.small.recommendSlots, 0);
      assert.ok(byId.large.recommendSlots > byId.mid.recommendSlots);
      assert.equal(data.nextHost, 'large');
      const assigned = data.assignments.map((row) => row.hostId);
      assert.equal(assigned.length, 10);
      assert.ok(!assigned.includes('small'));
      assert.ok(assigned.filter((id) => id === 'large').length > assigned.filter((id) => id === 'mid').length);
      assert.equal(data.unassigned, 0);
    });
  });

  it('keeps a high job count open when CPU is low', () => {
    withTemp((dir) => {
      const hosts = join(dir, 'hosts.json');
      writeFileSync(hosts, JSON.stringify(HOSTS));
      const data = recommend(loadHosts(hosts), loadPrefs(PREFS));
      const large = data.hosts.find((row) => row.id === 'large');
      assert.equal(large.hold, false);
      assert.ok(large.spare > 0);
      assert.ok(large.jobPenalty > 0);
    });
  });

  it('holds CPU-high, memory-high, and unreachable hosts', () => {
    withTemp((dir) => {
      const path = join(dir, 'holds.json');
      writeFileSync(path, JSON.stringify({
        hosts: [
          { id: 'hot', threads: 8, cpuPct: 90, memPct: 20, jobs: 1 },
          { id: 'full', threads: 8, cpuPct: 10, memPct: 95, jobs: 1 },
          { id: 'down', threads: 8, cpuPct: 10, memPct: 20, jobs: 1, reachable: false },
        ],
      }));
      const result = run('recommend', '--hosts', path);
      assert.equal(result.status, 0, result.stderr);
      const data = JSON.parse(result.stdout);
      const reasons = Object.fromEntries(data.hosts.map((row) => [row.id, row.holdReasons]));
      assert.ok(reasons.hot.includes('cpu-high'));
      assert.ok(reasons.full.includes('mem-high'));
      assert.ok(reasons.down.includes('unreachable'));
      assert.equal(data.openSlots, 0);
      assert.equal(data.nextHost, null);
    });
  });

  it('fails closed when CPU is missing', () => {
    withTemp((dir) => {
      const path = join(dir, 'unknown.json');
      writeFileSync(path, JSON.stringify({ hosts: [{ id: 'mystery', threads: 4, memPct: 10 }] }));
      const result = run('recommend', '--hosts', path);
      assert.equal(result.status, 0, result.stderr);
      const data = JSON.parse(result.stdout);
      assert.deepEqual(data.hosts[0].holdReasons, ['cpu-unknown']);
      assert.equal(data.hosts[0].recommendSlots, 0);
    });
  });

  it('exits one for invalid hosts and prefs', () => {
    withTemp((dir) => {
      const missing = run('recommend', '--hosts', join(dir, 'nope.json'));
      assert.equal(missing.status, 1);
      assert.match(missing.stderr, /error:/);
      assert.ok(!missing.stderr.includes('    at '));
      const bad = join(dir, 'bad.json');
      writeFileSync(bad, '{');
      assert.equal(run('recommend', '--hosts', bad).status, 1);
      const prefs = join(dir, 'prefs.json');
      writeFileSync(prefs, JSON.stringify({ memSoftPct: 95, memHoldPct: 90 }));
      const result = run('check', '--prefs', prefs);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /memSoftPct/);
    });
  });

  it('writes a recommendation and validates prefs', () => {
    withTemp((dir) => {
      const hosts = join(dir, 'hosts.json');
      const out = join(dir, 'balance.json');
      writeFileSync(hosts, JSON.stringify(HOSTS));
      const result = run('recommend', '--hosts', hosts, '--prefs', PREFS, '--write', out);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(JSON.parse(readFileSync(out, 'utf8')).schema, 'fleet-balance/v1');
      assert.equal(JSON.parse(result.stdout).nextHost, 'large');
      const checked = run('check', '--prefs', PREFS);
      assert.equal(checked.status, 0, checked.stderr);
      assert.equal(JSON.parse(checked.stdout).ok, true);
    });
  });

  it('exits two on a usage error', () => {
    const result = run();
    assert.equal(result.status, 2);
  });
});
