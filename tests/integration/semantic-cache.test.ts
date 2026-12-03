import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import { createClient, type RedisClientType } from 'redis';
import { SemanticCache, RedisVLError, Tag } from '../../src/index.js';
import { FakeVectorizer } from '../helpers/fake-vectorizer.js';

// Use naming convention (redisvl-test-*, rvl-test-*) to identify test data.
const FRANCE = 'What is the capital of France?';
const FRANCE_PARAPHRASE = "What's the capital city of France?";
const GOVERNMENT = 'Which city is the seat of the French government?';
const EVEREST = 'How tall is Mount Everest?';

// Cosine distance from FRANCE: paraphrase about 0.005, government 0.2, Everest 1
const vectorizer = new FakeVectorizer({
    [FRANCE]: [1, 0, 0, 0],
    [FRANCE_PARAPHRASE]: [0.99, 0.1, 0, 0],
    [GOVERNMENT]: [0.8, 0.6, 0, 0],
    [EVEREST]: [0, 1, 0, 0],
});

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

// Redis indexes new documents slightly after they are written
const settle = () => new Promise((resolve) => setTimeout(resolve, 200));

describe('SemanticCache Integration Tests', () => {
    let client: RedisClientType;
    const created: SemanticCache[] = [];

    beforeAll(async () => {
        client = createClient({
            url: process.env.REDIS_URL || 'redis://localhost:6379',
        });
        await client.connect();
    });

    afterEach(async () => {
        const caches = created.splice(0);
        await Promise.all(caches.map((cache) => cache.delete().catch(() => undefined)));
    });

    afterAll(async () => {
        await client.quit();
    });

    const newCache = async (
        suffix: string,
        config: Partial<Parameters<typeof SemanticCache.create>[0]> = {}
    ) => {
        const cache = await SemanticCache.create({
            client,
            vectorizer,
            name: `redisvl-test-cache-${suffix}`,
            overwrite: true,
            ...config,
        });
        created.push(cache);
        return cache;
    };

    describe('store() and check()', () => {
        it('should return the stored response for the same prompt', async () => {
            const cache = await newCache('same-prompt');

            const key = await cache.store({ prompt: FRANCE, response: 'Paris' });
            await settle();
            const hits = await cache.check({ prompt: FRANCE });

            expect(hits).toHaveLength(1);
            expect(hits[0]).toMatchObject({
                key,
                entryId: sha256(FRANCE),
                prompt: FRANCE,
                response: 'Paris',
            });
            expect(hits[0].vectorDistance).toBeCloseTo(0, 5);
            expect(hits[0].insertedAt).toBeGreaterThan(0);
        });

        it('should key the entry by the cache name and the SHA-256 hash of the prompt', async () => {
            const cache = await newCache('key-format');

            const key = await cache.store({ prompt: FRANCE, response: 'Paris' });

            expect(key).toBe(`redisvl-test-cache-key-format:${sha256(FRANCE)}`);
            expect(await client.exists(key)).toBe(1);
        });

        it('should hit on a paraphrase and miss on an unrelated prompt', async () => {
            const cache = await newCache('paraphrase');
            await cache.store({ prompt: FRANCE, response: 'Paris' });
            await settle();

            expect(await cache.check({ prompt: FRANCE_PARAPHRASE })).toHaveLength(1);
            expect(await cache.check({ prompt: EVEREST })).toHaveLength(0);
        });

        it('should overwrite the entry when the same prompt is stored again', async () => {
            const cache = await newCache('overwrite-entry');

            const first = await cache.store({ prompt: FRANCE, response: 'Paris' });
            const second = await cache.store({ prompt: FRANCE, response: 'Paris, France' });
            await settle();
            const hits = await cache.check({ prompt: FRANCE, numResults: 5, distanceThreshold: 2 });

            expect(second).toBe(first);
            expect(hits).toHaveLength(1);
            expect(hits[0].response).toBe('Paris, France');
        });

        it('should drop the metadata of the earlier entry when the same prompt is stored without it', async () => {
            const cache = await newCache('stale-metadata');

            await cache.store({ prompt: FRANCE, response: 'Paris', metadata: { stale: true } });
            await cache.store({ prompt: FRANCE, response: 'Paris, France' });
            await settle();
            const [hit] = await cache.check({ prompt: FRANCE });

            expect(hit.response).toBe('Paris, France');
            expect(hit.metadata).toBeUndefined();
        });

        it('should not return entries of another cache whose name starts with this one', async () => {
            const cache = await newCache('isolation');
            const privateCache = await newCache('isolation-private');
            await privateCache.store({ prompt: FRANCE, response: 'SECRET ANSWER' });
            await settle();

            expect(await cache.check({ prompt: FRANCE })).toHaveLength(0);
            expect(await privateCache.check({ prompt: FRANCE })).toHaveLength(1);
        });

        it('should round-trip metadata', async () => {
            const cache = await newCache('metadata');
            await cache.store({
                prompt: FRANCE,
                response: 'Paris',
                metadata: { model: 'test', tokens: 12, tags: ['geo'] },
            });
            await settle();

            const [hit] = await cache.check({ prompt: FRANCE });

            expect(hit.metadata).toEqual({ model: 'test', tokens: 12, tags: ['geo'] });
        });

        it('should store a vector given by the caller without embedding the prompt', async () => {
            const cache = await newCache('given-vector');
            const embeddedBefore = vectorizer.embedded.length;

            await cache.store({
                prompt: 'a prompt the vectorizer does not know',
                response: 'x',
                vector: [0, 0, 1, 0],
            });
            await settle();
            const hits = await cache.check({ vector: [0, 0, 1, 0] });

            expect(hits).toHaveLength(1);
            expect(vectorizer.embedded.length).toBe(embeddedBefore);
        });
    });

    describe('thresholds', () => {
        it('should only match identical prompts when the threshold is zero', async () => {
            const cache = await newCache('threshold-zero', { distanceThreshold: 0 });
            await cache.store({ prompt: FRANCE, response: 'Paris' });
            await settle();

            expect(await cache.check({ prompt: FRANCE })).toHaveLength(1);
            expect(await cache.check({ prompt: FRANCE_PARAPHRASE })).toHaveLength(0);
        });

        it('should count a distance equal to the threshold as a hit', async () => {
            const cache = await newCache('threshold-inclusive');
            await cache.store({ prompt: GOVERNMENT, response: 'Paris' });
            await settle();
            const [nearest] = await cache.check({ prompt: FRANCE, distanceThreshold: 2 });

            const atThreshold = await cache.check({
                prompt: FRANCE,
                distanceThreshold: nearest.vectorDistance,
            });
            const justBelow = await cache.check({
                prompt: FRANCE,
                distanceThreshold: nearest.vectorDistance - 0.01,
            });

            expect(atThreshold).toHaveLength(1);
            expect(justBelow).toHaveLength(0);
        });

        it('should use a threshold given to a single call instead of the cache threshold', async () => {
            const cache = await newCache('threshold-override');
            await cache.store({ prompt: GOVERNMENT, response: 'Paris' });
            await settle();

            expect(await cache.check({ prompt: FRANCE })).toHaveLength(0);
            expect(await cache.check({ prompt: FRANCE, distanceThreshold: 0.5 })).toHaveLength(1);
        });

        it('should follow setThreshold()', async () => {
            const cache = await newCache('set-threshold');
            await cache.store({ prompt: GOVERNMENT, response: 'Paris' });
            await settle();

            cache.setThreshold(0.5);

            expect(await cache.check({ prompt: FRANCE })).toHaveLength(1);
        });

        it('should return the nearest entries first', async () => {
            const cache = await newCache('nearest-first');
            await cache.store({ prompt: EVEREST, response: 'far' });
            await cache.store({ prompt: GOVERNMENT, response: 'middle' });
            await cache.store({ prompt: FRANCE_PARAPHRASE, response: 'near' });
            await settle();

            const hits = await cache.check({ prompt: FRANCE, numResults: 3, distanceThreshold: 2 });

            expect(hits.map((hit) => hit.response)).toEqual(['near', 'middle', 'far']);
        });
    });

    describe('filters', () => {
        const filterableFields = [{ name: 'user', type: 'tag' as const }];

        it('should keep a separate entry for the same prompt under each filter', async () => {
            const cache = await newCache('filters-separate', { filterableFields });

            const alice = await cache.store({
                prompt: FRANCE,
                response: 'for alice',
                filters: { user: 'alice' },
            });
            const bob = await cache.store({
                prompt: FRANCE,
                response: 'for bob',
                filters: { user: 'bob' },
            });

            expect(alice).not.toBe(bob);
        });

        it('should only return entries that match the filter', async () => {
            const cache = await newCache('filters-match', { filterableFields });
            await cache.store({
                prompt: FRANCE,
                response: 'for alice',
                filters: { user: 'alice' },
            });
            await cache.store({ prompt: FRANCE, response: 'for bob', filters: { user: 'bob' } });
            await settle();

            const hits = await cache.check({
                prompt: FRANCE,
                numResults: 5,
                filter: Tag('user').eq('alice'),
            });

            expect(hits.map((hit) => hit.response)).toEqual(['for alice']);
            expect(hits[0].filters).toEqual({ user: 'alice' });
        });

        it('should accept a raw filter string', async () => {
            const cache = await newCache('filters-string', { filterableFields });
            await cache.store({ prompt: FRANCE, response: 'for bob', filters: { user: 'bob' } });
            await settle();

            const hits = await cache.check({ prompt: FRANCE, filter: '@user:{bob}' });

            expect(hits).toHaveLength(1);
        });
    });

    describe('TTL', () => {
        it('should expire entries after the cache TTL', async () => {
            const cache = await newCache('ttl-default', { ttl: 100 });

            const key = await cache.store({ prompt: FRANCE, response: 'Paris' });

            const remaining = await client.ttl(key);
            expect(remaining).toBeGreaterThan(90);
            expect(remaining).toBeLessThanOrEqual(100);
        });

        it('should let a single store override the cache TTL', async () => {
            const cache = await newCache('ttl-override', { ttl: 100 });

            const key = await cache.store({ prompt: FRANCE, response: 'Paris', ttl: 20 });

            const remaining = await client.ttl(key);
            expect(remaining).toBeGreaterThan(10);
            expect(remaining).toBeLessThanOrEqual(20);
        });

        it('should leave entries without an expiry when there is no TTL', async () => {
            const cache = await newCache('ttl-none');

            const key = await cache.store({ prompt: FRANCE, response: 'Paris' });

            expect(await client.ttl(key)).toBe(-1);
        });

        it('should refresh the TTL of a hit', async () => {
            const cache = await newCache('ttl-refresh', { ttl: 100 });
            const key = await cache.store({ prompt: FRANCE, response: 'Paris' });
            await client.expire(key, 5);
            await settle();

            await cache.check({ prompt: FRANCE });

            expect(await client.ttl(key)).toBeGreaterThan(90);
        });

        it('should leave the TTL alone when refreshTtl is false', async () => {
            const cache = await newCache('ttl-no-refresh', { ttl: 100 });
            const key = await cache.store({ prompt: FRANCE, response: 'Paris' });
            await client.expire(key, 5);
            await settle();

            await cache.check({ prompt: FRANCE, refreshTtl: false });

            expect(await client.ttl(key)).toBeLessThanOrEqual(5);
        });

        it('should use the new TTL after setTtl()', async () => {
            const cache = await newCache('ttl-set', { ttl: 100 });

            cache.setTtl(40);
            const key = await cache.store({ prompt: FRANCE, response: 'Paris' });

            expect(await client.ttl(key)).toBeLessThanOrEqual(40);
        });
    });

    describe('update()', () => {
        it('should change the fields and move updatedAt forward', async () => {
            const cache = await newCache('update-fields');
            const key = await cache.store({ prompt: FRANCE, response: 'Paris' });
            await settle();
            await cache.update(key, { response: 'Lyon', metadata: { corrected: true } });
            await settle();

            const [hit] = await cache.check({ prompt: FRANCE });

            expect(hit.response).toBe('Lyon');
            expect(hit.metadata).toEqual({ corrected: true });
            expect(hit.updatedAt).toBeGreaterThan(hit.insertedAt);
        });

        it('should refresh the TTL, even when no fields are given', async () => {
            const cache = await newCache('update-ttl', { ttl: 100 });
            const key = await cache.store({ prompt: FRANCE, response: 'Paris' });
            await client.expire(key, 5);

            await cache.update(key, {});

            expect(await client.ttl(key)).toBeGreaterThan(90);
        });
    });

    describe('drop(), clear() and delete()', () => {
        it('should drop entries by id', async () => {
            const cache = await newCache('drop-ids');
            await cache.store({ prompt: FRANCE, response: 'Paris' });
            await settle();

            const dropped = await cache.drop({ ids: [sha256(FRANCE)] });
            await settle();

            expect(dropped).toBe(1);
            expect(await cache.check({ prompt: FRANCE })).toHaveLength(0);
        });

        it('should drop entries by full key', async () => {
            const cache = await newCache('drop-keys');
            const key = await cache.store({ prompt: FRANCE, response: 'Paris' });
            await settle();

            await cache.drop({ keys: [key] });
            await settle();

            expect(await cache.check({ prompt: FRANCE })).toHaveLength(0);
            expect(await client.exists(key)).toBe(0);
        });

        it('should clear every entry and leave the index in place', async () => {
            const cache = await newCache('clear');
            await cache.store({ prompt: FRANCE, response: 'Paris' });
            await cache.store({ prompt: EVEREST, response: '8849 m' });
            await settle();

            const cleared = await cache.clear();
            await settle();

            expect(cleared).toBe(2);
            expect(await cache.check({ prompt: FRANCE })).toHaveLength(0);
            expect(await cache.index.exists()).toBe(true);
        });

        it('should only clear its own entries when another cache name starts with its name', async () => {
            const cache = await newCache('clear-scope');
            const privateCache = await newCache('clear-scope-private');
            const privateKey = await privateCache.store({ prompt: FRANCE, response: 'Paris' });
            await settle();

            const cleared = await cache.clear();

            expect(cleared).toBe(0);
            expect(await client.exists(privateKey)).toBe(1);
        });

        it('should delete the index together with its entries', async () => {
            const cache = await newCache('delete');
            const key = await cache.store({ prompt: FRANCE, response: 'Paris' });

            await cache.delete();

            expect(await cache.index.exists()).toBe(false);
            expect(await client.exists(key)).toBe(0);
        });
    });

    describe('opening a cache that already exists', () => {
        it('should reuse the index and see the entries another instance stored', async () => {
            const first = await newCache('reuse');
            await first.store({ prompt: FRANCE, response: 'Paris' });
            await settle();

            const second = await SemanticCache.create({
                client,
                vectorizer,
                name: 'redisvl-test-cache-reuse',
            });

            const hits = await second.check({ prompt: FRANCE });
            expect(hits).toHaveLength(1);
        });

        it('should refuse an existing index whose vectors have different dimensions', async () => {
            await newCache('dimensions-mismatch');
            const widerVectorizer = new FakeVectorizer({}, 8);

            await expect(
                SemanticCache.create({
                    client,
                    vectorizer: widerVectorizer,
                    name: 'redisvl-test-cache-dimensions-mismatch',
                })
            ).rejects.toThrow(/dimensions.*overwrite/is);
        });

        it('should recreate the index when overwrite is true', async () => {
            await newCache('dimensions-overwrite');
            const widerVectorizer = new FakeVectorizer({ [FRANCE]: [1, 0, 0, 0, 0, 0, 0, 0] }, 8);

            const cache = await newCache('dimensions-overwrite', { vectorizer: widerVectorizer });
            await cache.store({ prompt: FRANCE, response: 'Paris' });
            await settle();

            expect(await cache.check({ prompt: FRANCE })).toHaveLength(1);
        });
    });

    describe('validation', () => {
        it('should reject a call with neither a prompt nor a vector', async () => {
            const cache = await newCache('validation');

            await expect(cache.check({})).rejects.toThrow(RedisVLError);
        });
    });
});
