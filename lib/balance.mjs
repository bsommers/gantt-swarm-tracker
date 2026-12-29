// Recommend the next build-job slots from measured host capacity.
//
// Reads a hosts snapshot and optional preferences, then prints a
// deterministic recommendation. Larger thread counts receive more work. CPU
// percent and memory percent decide spare capacity. Job counts apply a mild
// penalty so idle sessions do not look like a full machine. A workstation whose
// memory is already high is held so heavy work stays off that machine.
//
//   node bin/balance.mjs recommend --hosts FILE [--prefs FILE] [--assign N] [--write FILE]
//   node bin/balance.mjs check [--prefs FILE]
import { readFileSync, writeFileSync } from 'node:fs';

export const SCHEMA = 'fleet-balance-prefs/v1';
export const DEFAULT_PREFS = {
  schema: SCHEMA,
  cpuHoldPct: 85.0,
  memHoldPct: 90.0,
  memSoftPct: 70.0,
  workstationMemGuardPct: 75.0,
  jobPenaltyPerOversubscribe: 0.1,
  jobPenaltyCap: 0.35,
  steadyFeed: true,
  preferLargerHosts: true,
};
const PREF_KEYS = Object.keys(DEFAULT_PREFS);

export class BalanceError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BalanceError';
  }
}

function isBool(value) {
  return typeof value === 'boolean';
}

function isNum(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function num(value, name) {
  if (isBool(value) || !isNum(value)) throw new BalanceError(`${name} must be a number`);
  return value;
}

function pct(value, name) {
  if (value == null) return null;
  const number = num(value, name);
  if (number < 0 || number > 100) throw new BalanceError(`${name} must be between 0 and 100`);
  return number;
}

function roundTo(value, digits) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export function loadPrefs(path) {
  const prefs = { ...DEFAULT_PREFS };
  if (path == null) return prefs;
  let raw;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    if (err && err.code === 'ENOENT') throw new BalanceError(`preferences file not found: ${path}`);
    throw new BalanceError(`preferences file is not JSON: ${path}`);
  }
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new BalanceError('preferences must be a JSON object');
  }
  const unknown = Object.keys(raw).filter((key) => !PREF_KEYS.includes(key)).sort();
  if (unknown.length) throw new BalanceError('unknown preference: ' + unknown[0]);
  Object.assign(prefs, raw);
  prefs.schema = SCHEMA;
  for (const key of [
    'cpuHoldPct',
    'memHoldPct',
    'memSoftPct',
    'workstationMemGuardPct',
    'jobPenaltyPerOversubscribe',
    'jobPenaltyCap',
  ]) {
    prefs[key] = num(prefs[key], key);
  }
  for (const key of ['cpuHoldPct', 'memHoldPct', 'memSoftPct', 'workstationMemGuardPct']) {
    if (prefs[key] < 0 || prefs[key] > 100) throw new BalanceError(`${key} must be between 0 and 100`);
  }
  if (prefs.memSoftPct >= prefs.memHoldPct) throw new BalanceError('memSoftPct must be < memHoldPct');
  if (prefs.workstationMemGuardPct > prefs.memHoldPct) {
    throw new BalanceError('workstationMemGuardPct must be <= memHoldPct');
  }
  if (prefs.jobPenaltyPerOversubscribe < 0 || prefs.jobPenaltyCap < 0) {
    throw new BalanceError('job penalty values must be >= 0');
  }
  if (prefs.jobPenaltyCap > 1) throw new BalanceError('jobPenaltyCap must be <= 1');
  for (const key of ['steadyFeed', 'preferLargerHosts']) {
    if (!isBool(prefs[key])) throw new BalanceError(`${key} must be true or false`);
  }
  return prefs;
}

export function loadHosts(path) {
  let raw;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    if (err && err.code === 'ENOENT') throw new BalanceError(`hosts file not found: ${path}`);
    throw new BalanceError(`hosts file is not JSON: ${path}`);
  }
  const items = raw && typeof raw === 'object' && !Array.isArray(raw) && 'hosts' in raw ? raw.hosts : raw;
  if (!Array.isArray(items) || items.length === 0) throw new BalanceError('hosts must be a non-empty list');
  const seen = new Set();
  const hosts = [];
  items.forEach((item, index) => {
    if (item == null || typeof item !== 'object' || Array.isArray(item)) {
      throw new BalanceError(`host ${index} must be an object`);
    }
    let hostId = item.id;
    if (typeof hostId !== 'string' || !hostId.trim()) throw new BalanceError(`host ${index} needs a non-empty id`);
    hostId = hostId.trim();
    if (seen.has(hostId)) throw new BalanceError(`duplicate host id: ${hostId}`);
    seen.add(hostId);
    hosts.push({ ...item, id: hostId });
  });
  return hosts;
}

function threadsOf(host) {
  for (const key of ['threads', 'cpuCount']) {
    if (key in host && host[key] != null) {
      const value = host[key];
      if (isBool(value) || !isNum(value) || Math.trunc(value) !== value) {
        throw new BalanceError(`${host.id}.${key} must be a positive integer`);
      }
      const count = Math.trunc(value);
      if (count < 1) throw new BalanceError(`${host.id}.${key} must be a positive integer`);
      return count;
    }
  }
  return null;
}

function coresOf(host, threads) {
  if (!('cores' in host) || host.cores == null) return threads;
  const value = host.cores;
  if (isBool(value) || !isNum(value) || Math.trunc(value) !== value || Math.trunc(value) < 1) {
    throw new BalanceError(`${host.id}.cores must be a positive integer`);
  }
  return Math.trunc(value);
}

function jobsOf(host) {
  let jobs = 'jobs' in host ? host.jobs : 0;
  if (jobs && typeof jobs === 'object' && !Array.isArray(jobs)) jobs = 'total' in jobs ? jobs.total : 0;
  if (jobs == null) return 0;
  if (isBool(jobs) || !isNum(jobs) || Math.trunc(jobs) !== jobs || jobs < 0) {
    throw new BalanceError(`${host.id}.jobs must be a non-negative integer`);
  }
  return Math.trunc(jobs);
}

function memFactor(memPct, prefs) {
  if (memPct == null) return 1.0;
  if (memPct <= prefs.memSoftPct) return 1.0;
  if (memPct >= prefs.memHoldPct) return 0.0;
  const span = prefs.memHoldPct - prefs.memSoftPct;
  return (prefs.memHoldPct - memPct) / span;
}

export function scoreHost(host, prefs) {
  const threads = threadsOf(host);
  const cores = coresOf(host, threads);
  const cpuPct = pct(host.cpuPct, `${host.id}.cpuPct`);
  const memPct = pct(host.memPct, `${host.id}.memPct`);
  const jobs = jobsOf(host);
  const reachable = 'reachable' in host ? host.reachable : true;
  if (!isBool(reachable)) throw new BalanceError(`${host.id}.reachable must be true or false`);
  const role = host.role || '';
  if (role != null && typeof role !== 'string') throw new BalanceError(`${host.id}.role must be a string`);

  const reasons = [];
  if (!reachable) reasons.push('unreachable');
  if (threads == null) reasons.push('capacity-unknown');
  if (cpuPct == null) reasons.push('cpu-unknown');
  if (cpuPct != null && cpuPct >= prefs.cpuHoldPct) reasons.push('cpu-high');
  if (memPct != null && memPct >= prefs.memHoldPct) reasons.push('mem-high');
  if (role === 'workstation' && memPct != null && memPct >= prefs.workstationMemGuardPct) {
    reasons.push('workstation-memory');
  }

  let headroom = 0.0;
  let spare = 0.0;
  let jobPenalty = 0.0;
  if (threads != null && cpuPct != null) {
    headroom = threads * Math.max(0.0, 1.0 - cpuPct / 100.0);
    const pressure = jobs / threads;
    jobPenalty = Math.min(
      prefs.jobPenaltyCap,
      Math.max(0.0, pressure - 1.0) * prefs.jobPenaltyPerOversubscribe,
    );
    spare = headroom * memFactor(memPct, prefs) * (1.0 - jobPenalty);
  }

  const held = reasons.length > 0;
  let recommend = 0;
  if (!held) recommend = prefs.steadyFeed ? Math.max(1, Math.floor(spare)) : Math.floor(spare);

  return {
    id: host.id,
    role,
    reachable,
    cores,
    threads,
    cpuPct,
    memPct,
    jobs,
    headroom: roundTo(headroom, 2),
    jobPenalty: roundTo(jobPenalty, 4),
    spare: roundTo(spare, 2),
    recommendSlots: recommend,
    hold: held,
    holdReasons: reasons,
  };
}

function cmpRank(a, b, prefs) {
  if (a.recommendSlots !== b.recommendSlots) return b.recommendSlots - a.recommendSlots;
  if (a.spare !== b.spare) return b.spare - a.spare;
  const aThreads = prefs.preferLargerHosts ? (a.threads || 0) : 0;
  const bThreads = prefs.preferLargerHosts ? (b.threads || 0) : 0;
  if (aThreads !== bThreads) return bThreads - aThreads;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function reverseIdKey(id) {
  return [...id].map((ch) => -ch.codePointAt(0));
}

function cmpAssign(a, b, remaining, prefs) {
  if (remaining[a.id] !== remaining[b.id]) return remaining[a.id] - remaining[b.id];
  if (a.spare !== b.spare) return a.spare - b.spare;
  const aThreads = prefs.preferLargerHosts ? (a.threads || 0) : 0;
  const bThreads = prefs.preferLargerHosts ? (b.threads || 0) : 0;
  if (aThreads !== bThreads) return aThreads - bThreads;
  const aKey = reverseIdKey(a.id);
  const bKey = reverseIdKey(b.id);
  const n = Math.max(aKey.length, bKey.length);
  for (let i = 0; i < n; i++) {
    const av = i < aKey.length ? aKey[i] : 0;
    const bv = i < bKey.length ? bKey[i] : 0;
    if (av !== bv) return av - bv;
  }
  return 0;
}

export function recommend(hosts, prefs, assign = null) {
  const scored = hosts.map((host) => scoreHost(host, prefs));
  const ranked = [...scored].sort((a, b) => cmpRank(a, b, prefs));
  const assignments = [];
  const remaining = Object.fromEntries(scored.map((row) => [row.id, row.recommendSlots]));
  if (assign != null) {
    if (assign < 0) throw new BalanceError('--assign must be >= 0');
    for (let index = 0; index < assign; index++) {
      const openHosts = ranked.filter((row) => remaining[row.id] > 0);
      if (!openHosts.length) break;
      const chosen = openHosts.reduce((best, row) => (cmpAssign(row, best, remaining, prefs) > 0 ? row : best));
      remaining[chosen.id] -= 1;
      assignments.push({ job: `j${index + 1}`, hostId: chosen.id });
    }
  }
  const openSlots = scored.reduce((sum, row) => sum + row.recommendSlots, 0);
  return {
    schema: 'fleet-balance/v1',
    prefs,
    hosts: ranked,
    openSlots,
    heldHosts: ranked.filter((row) => row.hold).map((row) => row.id),
    nextHost: ranked.find((row) => row.recommendSlots > 0)?.id ?? null,
    assignments,
    unassigned: assign == null ? 0 : assign - assignments.length,
  };
}

function sortedClone(value) {
  if (Array.isArray(value)) return value.map(sortedClone);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = sortedClone(value[key]);
    return out;
  }
  return value;
}

function dump(value) {
  return JSON.stringify(sortedClone(value), null, 2);
}

function usage(toStderr = true) {
  const text = `Recommend the next build-job slots from measured host capacity.

  node bin/balance.mjs recommend --hosts FILE [--prefs FILE] [--assign N] [--write FILE]
  node bin/balance.mjs check [--prefs FILE]
`;
  (toStderr ? console.error : console.log)(text);
}

function parseArgs(argv) {
  const args = { command: null, hosts: null, prefs: null, assign: null, write: null, help: false };
  if (!argv.length) return args;
  if (argv[0] === '--help' || argv[0] === '-h') {
    args.help = true;
    return args;
  }
  args.command = argv[0];
  for (let i = 1; i < argv.length; i++) {
    const flag = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new BalanceError(`${flag} needs a value`);
      return argv[++i];
    };
    if (flag === '--hosts') args.hosts = next();
    else if (flag === '--prefs') args.prefs = next();
    else if (flag === '--assign') {
      const raw = next();
      const value = Number(raw);
      if (!Number.isInteger(value)) throw new BalanceError('--assign must be an integer');
      args.assign = value;
    } else if (flag === '--write') args.write = next();
    else if (flag === '--help' || flag === '-h') args.help = true;
    else throw new BalanceError(`unknown argument: ${flag}`);
  }
  return args;
}

export function main(argv = process.argv.slice(2)) {
  try {
    const args = parseArgs(argv);
    if (args.help) {
      usage(false);
      return 0;
    }
    if (args.command == null) {
      usage(true);
      return 2;
    }
    if (args.command !== 'recommend' && args.command !== 'check') {
      usage(true);
      return 2;
    }
    const prefs = loadPrefs(args.prefs);
    if (args.command === 'check') {
      console.log(dump({ ok: true, prefs }));
      return 0;
    }
    if (!args.hosts) throw new BalanceError('--hosts is required');
    const result = recommend(loadHosts(args.hosts), prefs, args.assign);
    const text = dump(result);
    if (args.write) writeFileSync(args.write, text + '\n');
    console.log(text);
    return 0;
  } catch (err) {
    if (err instanceof BalanceError) {
      console.error('error: ' + err.message);
      return 1;
    }
    throw err;
  }
}
