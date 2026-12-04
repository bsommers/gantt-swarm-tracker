import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { resolveModel, estimateCost, contextWindowFor, cacheWriteMultFromEnv, PRICING_AS_OF } from '../lib/pricing.mjs';

const P = (i, c, o) => ({ in: i, cache: c, out: o });

describe('pricing', () => {
  it('prices a claude-sonnet-5-5 sample exactly, including cache writes at 2x input', () => {
    const r = resolveModel('claude-sonnet-5-5');
    assert.deepEqual(r.price, P(2, 0.10, 10));
    // input 1,000,000 (incl. 200,000 cache writes), cache read 2,000,000, output 100,000
    // = 800k*2 + 200k*2*2 + 2M*0.10 + 100k*10 (per 1M) = 1.6 + 0.8 + 0.2 + 1.0 = 3.60
    const usd = estimateCost({ input: 1_000_000, cacheWrite: 200_000, cacheRead: 2_000_000, output: 100_000 }, r.price, 2.0);
    assert.equal(usd, 3.6);
    // 5-minute TTL multiplier
    assert.equal(estimateCost({ input: 1_000_000, cacheWrite: 200_000, cacheRead: 2_000_000, output: 100_000 }, r.price, 1.25), 3.3);
    // explicit TTL breakdown wins over the multiplier
    assert.equal(estimateCost({ input: 1_000_000, cacheWrite: 200_000, cacheWrite5m: 200_000, cacheRead: 2_000_000, output: 100_000 }, r.price, 2.0), 3.3);
  });

  it('resolves every listed model id version-aware', () => {
    const cases = {
      'claude-sonnet-5-5': ['sonnet-5-5', P(2, 0.10, 10)],
      'sonnet-5-5': ['sonnet-5-5', P(2, 0.10, 10)],
      'claude-sonnet-5': ['sonnet-5-0', P(2, 0.10, 10)],
      'claude-opus-5-5': ['opus-5-5', P(4, 0.20, 20)],
      'claude-opus-5': ['opus-5-0', P(5, 0.50, 25)],
      'claude-opus-4-6': ['opus-4-6', P(5, 0.50, 25)],
      'claude-opus-4-7': ['opus-4-7', P(5, 0.50, 25)],
      'claude-opus-4-8': ['opus-4-8', P(5, 0.50, 25)],
      'claude-fable-5-2': ['fable-5-2', P(8, 0.20, 40)],
      'claude-mythos-5-2': ['mythos-5-2', P(8, 0.20, 40)],
      'claude-fable-5': ['fable-5-0', P(10, 1.00, 50)],
      'claude-fable-5-1': ['fable-5-1', P(10, 1.00, 50)],
      'claude-sonnet-4-6': ['sonnet-4-6', P(3, 0.30, 15)],
      'claude-haiku-5-5': ['haiku-5-5', P(0.10, 0.01, 0.50)],
      'claude-haiku-4-5-20251001': ['haiku-4-5', P(1, 0.10, 5)],
      'claude-opus-4-1': ['opus-4-1', P(15, 1.50, 75)],
      'claude-opus-4-20250514': ['opus-4-0', P(15, 1.50, 75)],
      'claude-3-opus-20240229': ['opus-3-0', P(15, 1.50, 75)],
      'claude-sonnet-4-5': ['sonnet-4-5', P(3, 0.30, 15)],
      'claude-sonnet-4-20250514': ['sonnet-4-0', P(3, 0.30, 15)],
      'claude-3-7-sonnet-20250219': ['sonnet-3-7', P(3, 0.30, 15)],
      'claude-3-5-sonnet-20241022': ['sonnet-3-5', P(3, 0.30, 15)],
      'claude-3-5-haiku-20241022': ['haiku-3-5', P(0.80, 0.08, 4)],
      'claude-3-haiku-20240307': ['haiku-3-0', P(0.25, 0.03, 1.25)],
    };
    for (const [id, [key, price]] of Object.entries(cases)) {
      const r = resolveModel(id);
      assert.equal(r.priceKey, key, id);
      assert.deepEqual(r.price, price, id);
      assert.equal(r.priceUnverified, false, id);
    }
    // version-aware: sonnet-5-5 is not priced like sonnet-4-6
    assert.notDeepEqual(resolveModel('claude-sonnet-5-5').price, resolveModel('sonnet-4-6').price);
  });

  it('flags unknown versions as unverified at the family newest price (claude-opus-9)', () => {
    const r = resolveModel('claude-opus-9');
    assert.equal(r.tier, 'opus');
    assert.equal(r.priceKey, 'opus-5-5');
    assert.deepEqual(r.price, P(4, 0.20, 20));
    assert.equal(r.priceUnverified, true);
    assert.equal(resolveModel('claude-opus-4-1').priceUnverified, false);
  });

  it('falls back to the plan label (current generation) and keeps Gemini / gpt-oss tiers', () => {
    assert.equal(resolveModel('', 'sonnet').priceKey, 'sonnet-5-5');
    assert.equal(resolveModel('', 'opus').priceKey, 'opus-5-5');
    assert.equal(resolveModel('', 'fable').priceKey, 'fable-5-2');
    assert.equal(resolveModel('', 'haiku').priceKey, 'haiku-5-5');
    assert.equal(resolveModel('<synthetic>', 'sonnet').tier, 'sonnet');
    assert.deepEqual(resolveModel('gemini-2.5-pro').price, P(1.25, 0.3125, 10));
    assert.equal(resolveModel('gemini-2.5-flash').tier, 'flash');
    assert.equal(resolveModel('gemini-2.5-flash-lite').tier, 'flash_lite');
    assert.equal(resolveModel('gpt-oss-120b').tier, 'gpt_oss');
  });

  it('applies .tracker/pricing.json-style overrides by id, version key or family', () => {
    const ov = { models: { 'sonnet-5-5': { in: 1, cacheRead: 0.05, out: 5 } } };
    assert.deepEqual(resolveModel('claude-sonnet-5-5', '', ov).price, P(1, 0.05, 5));
    assert.deepEqual(resolveModel('claude-opus-5-5', '', ov).price, P(4, 0.20, 20));
  });

  it('reports context windows: 1M for 5-family and opus/sonnet 4.6+, 200k for older', () => {
    for (const m of ['claude-sonnet-5-5', 'claude-opus-5', 'claude-fable-5-2', 'claude-haiku-5-5', 'claude-opus-4-6', 'claude-sonnet-4-6', 'claude-opus-4-8', 'sonnet']) assert.equal(contextWindowFor(m), 1_000_000, m);
    for (const m of ['claude-haiku-4-5', 'claude-sonnet-4-5', 'claude-opus-4-1', 'claude-opus-4', 'claude-3-5-sonnet-20241022']) assert.equal(contextWindowFor(m), 200_000, m);
    assert.equal(contextWindowFor('gpt-oss-120b'), 128_000);
  });

  it('reads the cache-write multiplier from TTL env, alias env and pricing.json', () => {
    assert.equal(cacheWriteMultFromEnv({}), 2.0);
    assert.equal(cacheWriteMultFromEnv({ TRACKER_CACHE_TTL: '5m' }), 1.25);
    assert.equal(cacheWriteMultFromEnv({ TRACKER_CACHE_TTL: '1h' }), 2.0);
    assert.equal(cacheWriteMultFromEnv({ TRACKER_CACHE_TTL: '5m', TRACKER_CACHE_WRITE_MULT: '1.5' }), 1.5);
    assert.equal(cacheWriteMultFromEnv({ TRACKER_CACHE_TTL: '5m' }, 3), 3);
    assert.equal(PRICING_AS_OF, '2026-11-03');
  });
});
