import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createHash } from 'node:crypto';
import type { RedisClientType } from 'redis';
import { SemanticCache } from '../../../../../src/extensions/cache/llm/semantic-cache.js';
import { RedisVLError } from '../../../../../src/errors.js';
import { Tag } from '../../../../../src/query/filter.js';
import { FakeVectorizer, LazyDimsVectorizer } from '../../../../helpers/fake-vectorizer.js';

const PROMPT = 'What is the capital of France?';
const PROMPT_VECTOR = [1, 0, 0, 0];

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

const buildClient = () => {
    const pipeline = {
        hSet: vi.fn().mockReturnThis(),
        expire: vi.fn().mockReturnThis(),
        execAsPipeline: vi.fn().mockResolvedValue([]),
    };
    const mocks = {
        ft: {
            create: vi.fn().mockResolvedValue('OK'),
            // A rejected info() is how the client reports that the index does not exist
            info: vi.fn().mockRejectedValue(new Error('Unknown index name')),
            search: vi.fn().mockResolvedValue({ total: 0, documents: [] }),
            dropIndex: vi.fn().mockResolvedValue('OK'),
        },
        multi: vi.fn().mockReturnValue(pipeline),
        hSet: vi.fn().mockResolvedValue(1),
        hDel: vi.fn().mockResolvedValue(1),
        expire: vi.fn().mockResolvedValue(1),
        unlink: vi.fn().mockImplementation(async (keys: string[]) => keys.length),
    };
    return { client: mocks as unknown as RedisClientType, mocks, pipeline };
};

const hitDocument = (key: string, distance: string, overrides: Record<string, string> = {}) => ({
    id: key,
    value: {
        entry_id: key.split(':')[1] ?? key,
        prompt: PROMPT,
        response: 'Paris',
        inserted_at: '100',
        updated_at: '200',
        vector_distance: distance,
        ...overrides,
    },
});

describe('SemanticCache', () => {
    let vectorizer: FakeVectorizer;
    let built: ReturnType<typeof buildClient>;

    beforeEach(() => {
        vectorizer = new FakeVectorizer({ [PROMPT]: PROMPT_VECTOR });
        built = buildClient();
    });

    const createCache = (config: Partial<Parameters<typeof SemanticCache.create>[0]> = {}) =>
        SemanticCache.create({ client: built.client, vectorizer, ...config });

    describe('create()', () => {
        it('should default to the name llmcache, a threshold of 0.1 and no TTL', async () => {
            const cache = await createCache();

            expect(cache.name).toBe('llmcache');
            expect(cache.distanceThreshold).toBe(0.1);
            expect(cache.ttl).toBeUndefined();
        });

        it('should create an index named after the cache, over the keys that start with the name and a colon', async () => {
            await createCache({ name: 'faq' });

            expect(built.mocks.ft.create).toHaveBeenCalledWith(
                'faq',
                expect.anything(),
                expect.objectContaining({ ON: 'HASH', PREFIX: 'faq:' })
            );
        });

        it('should describe the prompt vector as a flat cosine field with the vectorizer dimensions', async () => {
            await createCache();

            const schema = built.mocks.ft.create.mock.calls[0][1];
            expect(schema.prompt_vector).toMatchObject({
                ALGORITHM: 'FLAT',
                DIM: 4,
                DISTANCE_METRIC: 'COSINE',
            });
        });

        it('should learn the dimensions by embedding once when the vectorizer does not know them yet', async () => {
            const lazyVectorizer = new LazyDimsVectorizer({ [PROMPT]: PROMPT_VECTOR });

            await createCache({ vectorizer: lazyVectorizer });

            expect(lazyVectorizer.embedded).toHaveLength(1);
            expect(built.mocks.ft.create.mock.calls[0][1].prompt_vector.DIM).toBe(4);
        });

        it('should add the filterable fields to the index schema', async () => {
            await createCache({ filterableFields: [{ name: 'user', type: 'tag' }] });

            expect(built.mocks.ft.create.mock.calls[0][1]).toHaveProperty('user');
        });

        it.each([-0.1, 2.1, Number.NaN])(
            'should reject a distance threshold of %s before touching Redis',
            async (distanceThreshold) => {
                await expect(createCache({ distanceThreshold })).rejects.toThrow(RedisVLError);

                expect(built.mocks.ft.info).not.toHaveBeenCalled();
            }
        );

        it.each([0, -5, 1.5])('should reject a TTL of %s', async (ttl) => {
            await expect(createCache({ ttl })).rejects.toThrow(RedisVLError);
        });

        it.each([
            'entry_id',
            'prompt',
            'response',
            'inserted_at',
            'updated_at',
            'metadata',
            'prompt_vector',
            'key',
        ])(
            'should reject a filterable field named %s, which the cache uses itself',
            async (name) => {
                await expect(
                    createCache({ filterableFields: [{ name, type: 'tag' }] })
                ).rejects.toThrow(/reserved/i);
            }
        );
    });

    describe('store()', () => {
        it('should key the entry by the SHA-256 hash of the prompt', async () => {
            const cache = await createCache();

            const key = await cache.store({ prompt: PROMPT, response: 'Paris' });

            expect(key).toBe(`llmcache:${sha256(PROMPT)}`);
        });

        it('should add the sorted filters to the hash, so one prompt can be cached per filter', async () => {
            const cache = await createCache({
                filterableFields: [
                    { name: 'user', type: 'tag' },
                    { name: 'tenant', type: 'tag' },
                ],
            });

            const key = await cache.store({
                prompt: PROMPT,
                response: 'Paris',
                filters: { user: 'alice', tenant: 'acme' },
            });

            expect(key).toBe(`llmcache:${sha256(`${PROMPT}tenantacme useralice`)}`);
        });

        it('should write the prompt, response, timestamps, metadata and filters to the hash', async () => {
            const cache = await createCache({ filterableFields: [{ name: 'user', type: 'tag' }] });

            const key = await cache.store({
                prompt: PROMPT,
                response: 'Paris',
                metadata: { source: 'test' },
                filters: { user: 'alice' },
            });

            expect(built.pipeline.hSet).toHaveBeenCalledWith(
                key,
                expect.objectContaining({
                    entry_id: sha256(`${PROMPT}useralice`),
                    prompt: PROMPT,
                    response: 'Paris',
                    metadata: '{"source":"test"}',
                    user: 'alice',
                    inserted_at: expect.anything(),
                    updated_at: expect.anything(),
                    prompt_vector: expect.anything(),
                })
            );
        });

        it('should remove the metadata of an earlier entry when none is given', async () => {
            const cache = await createCache();

            const key = await cache.store({ prompt: PROMPT, response: 'Paris' });

            expect(built.mocks.hDel).toHaveBeenCalledWith(key, 'metadata');
        });

        it('should leave the metadata field alone when metadata is given', async () => {
            const cache = await createCache();

            await cache.store({ prompt: PROMPT, response: 'Paris', metadata: { source: 'test' } });

            expect(built.mocks.hDel).not.toHaveBeenCalled();
        });

        it('should embed the prompt unless a vector is given', async () => {
            const cache = await createCache();

            await cache.store({ prompt: PROMPT, response: 'Paris' });
            expect(vectorizer.embedded).toEqual([PROMPT]);

            await cache.store({ prompt: 'another prompt', response: 'x', vector: [0, 1, 0, 0] });
            expect(vectorizer.embedded).toEqual([PROMPT]);
        });

        it('should apply the cache TTL, and let a single call override it', async () => {
            const cache = await createCache({ ttl: 60 });

            const defaultKey = await cache.store({ prompt: PROMPT, response: 'Paris' });
            const overrideKey = await cache.store({ prompt: 'other', response: 'x', ttl: 5 });

            expect(built.pipeline.expire).toHaveBeenCalledWith(defaultKey, 60);
            expect(built.pipeline.expire).toHaveBeenCalledWith(overrideKey, 5);
        });

        it('should not set an expiry when there is no TTL', async () => {
            const cache = await createCache();

            await cache.store({ prompt: PROMPT, response: 'Paris' });

            expect(built.pipeline.expire).not.toHaveBeenCalled();
        });

        it.each(['', '   '])('should reject the prompt %j', async (prompt) => {
            const cache = await createCache();

            await expect(cache.store({ prompt, response: 'Paris' })).rejects.toThrow(RedisVLError);
        });

        it('should reject a response that is not a string', async () => {
            const cache = await createCache();

            await expect(
                cache.store({ prompt: PROMPT, response: 42 as unknown as string })
            ).rejects.toThrow(RedisVLError);
        });

        it('should reject a vector with the wrong number of dimensions', async () => {
            const cache = await createCache();

            await expect(
                cache.store({ prompt: PROMPT, response: 'Paris', vector: [1, 0] })
            ).rejects.toThrow(/dimensions/i);
        });

        it.each([['a string'], [['an', 'array']], [42]])(
            'should reject metadata that is not an object: %j',
            async (metadata) => {
                const cache = await createCache();

                await expect(
                    cache.store({
                        prompt: PROMPT,
                        response: 'Paris',
                        metadata: metadata as unknown as Record<string, unknown>,
                    })
                ).rejects.toThrow(RedisVLError);
            }
        );

        it('should reject a filter named like a field the cache uses itself', async () => {
            const cache = await createCache();

            await expect(
                cache.store({ prompt: PROMPT, response: 'Paris', filters: { response: 'x' } })
            ).rejects.toThrow(/reserved/i);
        });

        it.each([0, -1, 1.5])('should reject a TTL of %s', async (ttl) => {
            const cache = await createCache();

            await expect(cache.store({ prompt: PROMPT, response: 'Paris', ttl })).rejects.toThrow(
                RedisVLError
            );
        });
    });

    describe('check()', () => {
        it('should reject a call with neither a prompt nor a vector', async () => {
            const cache = await createCache();

            await expect(cache.check({})).rejects.toThrow(/prompt or a vector/i);
            expect(built.mocks.ft.search).not.toHaveBeenCalled();
        });

        it('should reject a vector with the wrong number of dimensions', async () => {
            const cache = await createCache();

            await expect(cache.check({ vector: [1, 0] })).rejects.toThrow(/dimensions/i);
        });

        it.each([-0.5, Number.NaN])('should reject a distance threshold of %s', async (value) => {
            const cache = await createCache();

            await expect(cache.check({ prompt: PROMPT, distanceThreshold: value })).rejects.toThrow(
                RedisVLError
            );
        });

        it('should embed the prompt, but not when a vector is given', async () => {
            const cache = await createCache();

            await cache.check({ prompt: PROMPT });
            expect(vectorizer.embedded).toEqual([PROMPT]);

            await cache.check({ vector: PROMPT_VECTOR });
            expect(vectorizer.embedded).toEqual([PROMPT]);
        });

        it('should ask Redis for the nearest numResults entries, narrowed by the filter', async () => {
            const cache = await createCache({ filterableFields: [{ name: 'user', type: 'tag' }] });

            await cache.check({ prompt: PROMPT, numResults: 3, filter: Tag('user').eq('alice') });

            const queryString = built.mocks.ft.search.mock.calls[0][1];
            expect(queryString).toContain('@user:{alice}');
            expect(queryString).toContain('KNN 3 @prompt_vector');
        });

        it('should return the hits within the threshold as typed objects', async () => {
            const cache = await createCache({ filterableFields: [{ name: 'user', type: 'tag' }] });
            built.mocks.ft.search.mockResolvedValue({
                total: 2,
                documents: [
                    hitDocument('llmcache:near', '0.05', {
                        metadata: '{"source":"test"}',
                        user: 'alice',
                    }),
                    hitDocument('llmcache:far', '0.3'),
                ],
            });

            const hits = await cache.check({ prompt: PROMPT, numResults: 2 });

            expect(hits).toEqual([
                {
                    key: 'llmcache:near',
                    entryId: 'near',
                    prompt: PROMPT,
                    response: 'Paris',
                    vectorDistance: 0.05,
                    insertedAt: 100,
                    updatedAt: 200,
                    metadata: { source: 'test' },
                    filters: { user: 'alice' },
                },
            ]);
        });

        it('should count a distance equal to the threshold as a hit', async () => {
            const cache = await createCache();
            built.mocks.ft.search.mockResolvedValue({
                total: 1,
                documents: [hitDocument('llmcache:edge', '0.1')],
            });

            expect(await cache.check({ prompt: PROMPT })).toHaveLength(1);
        });

        it('should only match identical prompts when the threshold is zero', async () => {
            const cache = await createCache({ distanceThreshold: 0 });
            built.mocks.ft.search.mockResolvedValue({
                total: 2,
                documents: [
                    hitDocument('llmcache:same', '0'),
                    hitDocument('llmcache:close', '0.001'),
                ],
            });

            const hits = await cache.check({ prompt: PROMPT, numResults: 2 });

            expect(hits.map((hit) => hit.key)).toEqual(['llmcache:same']);
        });

        it('should use a threshold given to a single call instead of the cache threshold', async () => {
            const cache = await createCache();
            built.mocks.ft.search.mockResolvedValue({
                total: 1,
                documents: [hitDocument('llmcache:far', '0.3')],
            });

            expect(await cache.check({ prompt: PROMPT })).toHaveLength(0);
            expect(await cache.check({ prompt: PROMPT, distanceThreshold: 0.5 })).toHaveLength(1);
        });

        it('should skip a document that came back without fields because it expired mid-query', async () => {
            const cache = await createCache({ ttl: 60 });
            built.mocks.ft.search.mockResolvedValue({
                total: 2,
                documents: [
                    { id: 'llmcache:gone', value: {} },
                    hitDocument('llmcache:kept', '0.05'),
                ],
            });

            const hits = await cache.check({ prompt: PROMPT, numResults: 2 });

            expect(hits.map((hit) => hit.key)).toEqual(['llmcache:kept']);
            expect(built.mocks.expire).toHaveBeenCalledTimes(1);
            expect(built.mocks.expire).toHaveBeenCalledWith('llmcache:kept', 60);
        });

        describe('refreshing the TTL of a hit', () => {
            const respondWithOneHit = () =>
                built.mocks.ft.search.mockResolvedValue({
                    total: 1,
                    documents: [hitDocument('llmcache:near', '0.05')],
                });

            it('should refresh the TTL of every hit by default', async () => {
                const cache = await createCache({ ttl: 60 });
                respondWithOneHit();

                await cache.check({ prompt: PROMPT });

                expect(built.mocks.expire).toHaveBeenCalledWith('llmcache:near', 60);
            });

            it('should not refresh when the call sets refreshTtl to false', async () => {
                const cache = await createCache({ ttl: 60 });
                respondWithOneHit();

                await cache.check({ prompt: PROMPT, refreshTtl: false });

                expect(built.mocks.expire).not.toHaveBeenCalled();
            });

            it('should not refresh when the cache was created with refreshTtlOnHit false', async () => {
                const cache = await createCache({ ttl: 60, refreshTtlOnHit: false });
                respondWithOneHit();

                await cache.check({ prompt: PROMPT });

                expect(built.mocks.expire).not.toHaveBeenCalled();
            });

            it('should let a single call turn refreshing back on', async () => {
                const cache = await createCache({ ttl: 60, refreshTtlOnHit: false });
                respondWithOneHit();

                await cache.check({ prompt: PROMPT, refreshTtl: true });

                expect(built.mocks.expire).toHaveBeenCalledWith('llmcache:near', 60);
            });

            it('should not refresh when the cache has no TTL', async () => {
                const cache = await createCache();
                respondWithOneHit();

                await cache.check({ prompt: PROMPT });

                expect(built.mocks.expire).not.toHaveBeenCalled();
            });
        });
    });

    describe('update()', () => {
        it('should reject a field that is not part of a cache entry', async () => {
            const cache = await createCache();

            await expect(cache.update('llmcache:abc', { nonsense: 'x' })).rejects.toThrow(
                /not a valid field/i
            );
        });

        it('should reject the prompt vector, which cannot be set from a plain value', async () => {
            const cache = await createCache();

            await expect(
                cache.update('llmcache:abc', { prompt_vector: [1, 0, 0, 0] })
            ).rejects.toThrow(RedisVLError);
        });

        it('should reject metadata that is not an object', async () => {
            const cache = await createCache();

            await expect(cache.update('llmcache:abc', { metadata: 'text' })).rejects.toThrow(
                RedisVLError
            );
        });

        it('should write the fields, stamp updated_at and refresh the TTL', async () => {
            const cache = await createCache({ ttl: 60 });

            await cache.update('llmcache:abc', { response: 'Lyon', metadata: { hits: 1 } });

            expect(built.mocks.hSet).toHaveBeenCalledWith(
                'llmcache:abc',
                expect.objectContaining({
                    response: 'Lyon',
                    metadata: '{"hits":1}',
                    updated_at: expect.anything(),
                })
            );
            expect(built.mocks.expire).toHaveBeenCalledWith('llmcache:abc', 60);
        });

        it('should only refresh the TTL when no fields are given', async () => {
            const cache = await createCache({ ttl: 60 });

            await cache.update('llmcache:abc', {});

            expect(built.mocks.hSet).not.toHaveBeenCalled();
            expect(built.mocks.expire).toHaveBeenCalledWith('llmcache:abc', 60);
        });
    });

    describe('drop()', () => {
        it('should reject a call with neither ids nor keys', async () => {
            const cache = await createCache();

            await expect(cache.drop({})).rejects.toThrow(/ids or keys/i);
        });

        it('should turn ids into full keys', async () => {
            const cache = await createCache();

            await cache.drop({ ids: ['one', 'two'] });

            expect(built.mocks.unlink).toHaveBeenCalledWith(['llmcache:one', 'llmcache:two']);
        });

        it('should pass full keys through unchanged', async () => {
            const cache = await createCache();

            await cache.drop({ keys: ['llmcache:one'] });

            expect(built.mocks.unlink).toHaveBeenCalledWith(['llmcache:one']);
        });

        it('should drop ids and keys given together', async () => {
            const cache = await createCache();

            const dropped = await cache.drop({ ids: ['one'], keys: ['llmcache:two'] });

            expect(dropped).toBe(2);
        });
    });

    describe('setThreshold() and setTtl()', () => {
        it('should change the threshold', async () => {
            const cache = await createCache();

            cache.setThreshold(0.4);

            expect(cache.distanceThreshold).toBe(0.4);
        });

        it.each([-0.1, 2.5, Number.NaN])('should reject a threshold of %s', async (value) => {
            const cache = await createCache();

            expect(() => cache.setThreshold(value)).toThrow(RedisVLError);
            expect(cache.distanceThreshold).toBe(0.1);
        });

        it('should change the TTL, and clear it when given undefined', async () => {
            const cache = await createCache({ ttl: 60 });

            cache.setTtl(120);
            expect(cache.ttl).toBe(120);

            cache.setTtl(undefined);
            expect(cache.ttl).toBeUndefined();
        });

        it.each([0, -1, 1.5])('should reject a TTL of %s', async (value) => {
            const cache = await createCache({ ttl: 60 });

            expect(() => cache.setTtl(value)).toThrow(RedisVLError);
            expect(cache.ttl).toBe(60);
        });
    });

    describe('delete()', () => {
        it('should drop the index together with its entries', async () => {
            const cache = await createCache();

            await cache.delete();

            expect(built.mocks.ft.dropIndex).toHaveBeenCalledWith('llmcache', { DD: true });
        });

        it('should return the reply Redis gives for dropping the index', async () => {
            const cache = await createCache();

            const reply = await cache.delete();

            expect(reply).toBe('OK');
        });
    });
});
