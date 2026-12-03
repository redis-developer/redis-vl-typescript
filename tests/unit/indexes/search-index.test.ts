import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { MockedFunction } from 'vitest';
import { SearchIndex } from '../../../src/indexes/search-index.js';
import { IndexSchema, IndexInfo } from '../../../src/schema/schema.js';
import { StorageType, VectorDataType } from '../../../src/schema/types.js';
import type { RedisClientType } from 'redis';
import { RedisVLError, SchemaValidationError } from '../../../src/errors.js';
import { VectorQuery } from '../../../src/query/search/vector.js';
import { TextQuery } from '../../../src/query/search/text.js';
import { FilterQuery } from '../../../src/query/search/filter-query.js';
import { CountQuery } from '../../../src/query/search/count.js';
import type { SearchResult } from '../../../src/query/search/base.js';
import { AggregationQuery, Reducers } from '../../../src/query/aggregate/aggregation.js';
import { encodeVectorBuffer } from '../../../src/redis/utils.js';

describe('SearchIndex', () => {
    let schema: IndexSchema;
    let mockClient: RedisClientType;

    type SearchFunction = RedisClientType['ft']['search'];

    beforeEach(() => {
        // Create a basic schema for testing
        const indexInfo = new IndexInfo({
            name: 'redisvl-test-index',
            prefix: 'rvl-test',
            storageType: StorageType.HASH, // camelCase input (TypeScript API)
        });

        schema = new IndexSchema({ index: indexInfo });
        schema.addField({ name: 'id', type: 'tag' }); // camelCase method
        schema.addField({ name: 'title', type: 'text' }); // camelCase method

        // Create a mock Redis client
        const mockPipeline = {
            hSet: vi.fn().mockReturnThis(),
            expire: vi.fn().mockReturnThis(),
            execAsPipeline: vi.fn().mockResolvedValue([]),
            json: {
                set: vi.fn().mockReturnThis(),
            },
        };

        mockClient = {
            ft: {
                create: vi.fn(),
                _list: vi.fn(),
                dropIndex: vi.fn(),
                info: vi.fn(),
                search: vi.fn(),
                aggregate: vi.fn(),
            },
            multi: vi.fn().mockReturnValue(mockPipeline),
            withTypeMapping: vi.fn().mockReturnThis(),
            hSet: vi.fn().mockResolvedValue(1),
            expire: vi.fn().mockResolvedValue(1),
            json: {
                set: vi.fn().mockResolvedValue('OK'),
            },
        } as unknown as RedisClientType;

        // Store pipeline reference for test assertions
        (mockClient as any).mockPipeline = mockPipeline;
    });

    describe('constructor', () => {
        it('should create a SearchIndex with schema and client', () => {
            const index = new SearchIndex(schema, mockClient);

            expect(index).toBeDefined();
            expect(index.schema).toBe(schema);
            expect(index.name).toBe('redisvl-test-index');
        });

        it('should throw RedisVLError if schema is not an IndexSchema instance', () => {
            expect(() => {
                new SearchIndex({} as IndexSchema, mockClient);
            }).toThrow(RedisVLError);
            expect(() => {
                new SearchIndex({} as IndexSchema, mockClient);
            }).toThrow(/Must provide a valid IndexSchema object/);
        });

        it('should throw RedisVLError if client is not provided', () => {
            expect(() => {
                new SearchIndex(schema, null as unknown as RedisClientType);
            }).toThrow(RedisVLError);
            expect(() => {
                new SearchIndex(schema, null as unknown as RedisClientType);
            }).toThrow(/Must provide a valid Redis client/);
        });

        it('should accept a client configured for RESP=3', () => {
            const resp3Client = {
                ...mockClient,
                options: { RESP: 3 },
            } as unknown as RedisClientType;
            expect(() => new SearchIndex(schema, resp3Client)).not.toThrow();
        });

        it('should accept a client whose options omit RESP', () => {
            const defaultClient = {
                ...mockClient,
                options: {},
            } as unknown as RedisClientType;
            expect(() => new SearchIndex(schema, defaultClient)).not.toThrow();
        });
    });

    describe('create()', () => {
        it('should create an index in Redis', async () => {
            (mockClient.ft.create as any).mockResolvedValue('OK');
            (mockClient.ft.info as any).mockRejectedValue(new Error('Unknown index name')); // Index doesn't exist

            const index = new SearchIndex(schema, mockClient);
            await index.create();

            expect(mockClient.ft.create).toHaveBeenCalledWith(
                'redisvl-test-index',
                expect.objectContaining({
                    id: expect.objectContaining({ type: 'TAG' }),
                    title: expect.objectContaining({ type: 'TEXT' }),
                }),
                expect.objectContaining({
                    ON: 'HASH',
                    PREFIX: 'rvl-test',
                })
            );
        });

        describe('stopwords', () => {
            const buildSchema = (stopwords?: string[]): IndexSchema => {
                const stopwordSchema = new IndexSchema({
                    index: new IndexInfo({
                        name: 'redisvl-test-stopwords',
                        prefix: 'rvl-test-stopwords',
                        storageType: StorageType.HASH,
                        stopwords,
                    }),
                });
                stopwordSchema.addField({ name: 'title', type: 'text' });
                return stopwordSchema;
            };

            beforeEach(() => {
                (mockClient.ft.create as any).mockResolvedValue('OK');
                (mockClient.ft.info as any).mockRejectedValue(new Error('Unknown index name'));
            });

            it.each([{ stopwords: ['the', 'a'] }, { stopwords: [] }])(
                'should pass schema.index.stopwords $stopwords to FT.CREATE',
                async ({ stopwords }) => {
                    await new SearchIndex(buildSchema(stopwords), mockClient).create();

                    expect(mockClient.ft.create).toHaveBeenCalledWith(
                        'redisvl-test-stopwords',
                        expect.anything(),
                        expect.objectContaining({ STOPWORDS: stopwords })
                    );
                }
            );

            it('should not send STOPWORDS when the schema does not set stopwords', async () => {
                await new SearchIndex(buildSchema(), mockClient).create();

                const options = (mockClient.ft.create as any).mock.calls[0][2];
                expect(options).not.toHaveProperty('STOPWORDS');
            });
        });

        it('should not create the index when checking for it fails for another reason', async () => {
            (mockClient.ft.info as any).mockRejectedValue(
                new Error('connect ECONNREFUSED 127.0.0.1:6379')
            );

            const index = new SearchIndex(schema, mockClient);

            await expect(index.create()).rejects.toThrow(RedisVLError);
            expect(mockClient.ft.create).not.toHaveBeenCalled();
        });

        it('should throw error if no fields are defined', async () => {
            const emptySchema = new IndexSchema({
                index: new IndexInfo({
                    name: 'redisvl-test-nofield',
                    prefix: 'rvl-test-nofield',
                    storageType: StorageType.HASH,
                }),
            });

            const index = new SearchIndex(emptySchema, mockClient);

            await expect(index.create()).rejects.toThrow(SchemaValidationError);
            await expect(index.create()).rejects.toThrow(/No fields defined for index/);
        });

        it('should not overwrite existing index by default', async () => {
            (mockClient.ft.create as any).mockResolvedValue('OK');
            (mockClient.ft.info as any).mockResolvedValue({ index_name: 'redisvl-test-index' }); // Index exists

            const index = new SearchIndex(schema, mockClient);
            await index.create();

            // Should check if exists and not create
            expect(mockClient.ft.info).toHaveBeenCalled();
            expect(mockClient.ft.create).not.toHaveBeenCalled();
        });

        it('should overwrite existing index when overwrite=true', async () => {
            (mockClient.ft.create as any).mockResolvedValue('OK');
            (mockClient.ft.dropIndex as any).mockResolvedValue('OK');
            (mockClient.ft._list as any).mockResolvedValue(['redisvl-test-index']); // Index exists

            const index = new SearchIndex(schema, mockClient);
            await index.create({ overwrite: true });

            expect(mockClient.ft.dropIndex).toHaveBeenCalledWith('redisvl-test-index');
            expect(mockClient.ft.create).toHaveBeenCalled();
        });

        it('should drop data when overwrite=true and drop=true', async () => {
            (mockClient.ft.create as any).mockResolvedValue('OK');
            (mockClient.ft.dropIndex as any).mockResolvedValue('OK');
            (mockClient.ft._list as any).mockResolvedValue(['redisvl-test-index']); // Index exists

            const index = new SearchIndex(schema, mockClient);
            await index.create({ overwrite: true, drop: true });

            expect(mockClient.ft.dropIndex).toHaveBeenCalledWith('redisvl-test-index', {
                DD: true,
            });
            expect(mockClient.ft.create).toHaveBeenCalled();
        });
    });

    describe('exists()', () => {
        it('should return true if index exists', async () => {
            (mockClient.ft.info as any).mockResolvedValue({ index_name: 'redisvl-test-index' });

            const index = new SearchIndex(schema, mockClient);
            const exists = await index.exists();

            expect(exists).toBe(true);
            expect(mockClient.ft.info).toHaveBeenCalledWith('redisvl-test-index');
        });

        it.each([
            'Unknown index name',
            'Unknown Index name',
            'no such index',
            'SEARCH_INDEX_NOT_FOUND Index not found: redisvl-test-index',
        ])('should return false when Redis reports the index is missing: %s', async (message) => {
            (mockClient.ft.info as any).mockRejectedValue(new Error(message));

            const index = new SearchIndex(schema, mockClient);
            const exists = await index.exists();

            expect(exists).toBe(false);
        });

        it.each([
            'connect ECONNREFUSED 127.0.0.1:6379',
            'NOPERM this user has no permissions to run the FT.INFO command',
        ])('should throw instead of returning false for other errors: %s', async (message) => {
            const failure = new Error(message);
            (mockClient.ft.info as any).mockRejectedValue(failure);

            const index = new SearchIndex(schema, mockClient);
            const checking = index.exists();

            await expect(checking).rejects.toThrow(RedisVLError);
            await expect(checking).rejects.toThrow(
                /Failed to check whether index 'redisvl-test-index' exists/
            );
            await expect(checking).rejects.toMatchObject({ cause: failure });
        });
    });

    describe('listAll()', () => {
        it('should list all search indices in the database', async () => {
            (mockClient.ft._list as any).mockResolvedValue(['redisvl-test-index', 'another-index']);

            const indices = await SearchIndex.listAll(mockClient);

            expect(indices).toEqual(['redisvl-test-index', 'another-index']);
            expect(mockClient.ft._list).toHaveBeenCalled();
        });

        it('should return an empty array when no indices exist', async () => {
            (mockClient.ft._list as any).mockResolvedValue([]);

            expect(await SearchIndex.listAll(mockClient)).toEqual([]);
        });

        it('should wrap client failures in RedisVLError', async () => {
            (mockClient.ft._list as any).mockRejectedValue(new Error('connection lost'));

            await expect(SearchIndex.listAll(mockClient)).rejects.toThrow(RedisVLError);
            await expect(SearchIndex.listAll(mockClient)).rejects.toThrow(/connection lost/);
        });
    });

    describe('delete()', () => {
        it('should delete index without dropping data by default', async () => {
            (mockClient.ft.dropIndex as any).mockResolvedValue('OK');

            const index = new SearchIndex(schema, mockClient);
            await index.delete();

            expect(mockClient.ft.dropIndex).toHaveBeenCalledWith('redisvl-test-index');
        });

        it('should drop data when drop=true', async () => {
            (mockClient.ft.dropIndex as any).mockResolvedValue('OK');

            const index = new SearchIndex(schema, mockClient);
            await index.delete({ drop: true });

            expect(mockClient.ft.dropIndex).toHaveBeenCalledWith('redisvl-test-index', {
                DD: true,
            });
        });

        it('should handle errors when deleting non-existent index', async () => {
            (mockClient.ft.dropIndex as any).mockRejectedValue(new Error('Unknown index name'));

            const index = new SearchIndex(schema, mockClient);

            await expect(index.delete()).rejects.toThrow();
        });
    });

    describe('info()', () => {
        it('should return index information', async () => {
            const mockInfo = {
                index_name: 'redisvl-test-index',
                num_docs: 100,
                num_records: 100,
            };

            (mockClient.ft.info as any).mockResolvedValue(mockInfo);

            const index = new SearchIndex(schema, mockClient);
            const info = await index.info();

            expect(info).toEqual(mockInfo);
            expect(mockClient.ft.info).toHaveBeenCalledWith('redisvl-test-index');
        });

        it('should handle errors when fetching info for non-existent index', async () => {
            (mockClient.ft.info as any).mockRejectedValue(new Error('Unknown index name'));

            const index = new SearchIndex(schema, mockClient);

            await expect(index.info()).rejects.toThrow();
        });
    });

    describe('load()', () => {
        let hashSchema: IndexSchema;
        let jsonSchema: IndexSchema;

        beforeEach(() => {
            // HASH storage schema
            const hashIndexInfo = new IndexInfo({
                name: 'redisvl-test-hash',
                prefix: 'rvl-test-hash',
                storageType: StorageType.HASH,
            });
            hashSchema = new IndexSchema({ index: hashIndexInfo });
            hashSchema.addField({ name: 'id', type: 'tag' });
            hashSchema.addField({ name: 'title', type: 'text' });
            hashSchema.addField({ name: 'score', type: 'numeric' });

            // JSON storage schema
            const jsonIndexInfo = new IndexInfo({
                name: 'redisvl-test-json',
                prefix: 'rvl-test-json',
                storageType: StorageType.JSON,
            });
            jsonSchema = new IndexSchema({ index: jsonIndexInfo });
            jsonSchema.addField({ name: 'id', type: 'tag' });
            jsonSchema.addField({ name: 'title', type: 'text' });
            jsonSchema.addField({ name: 'score', type: 'numeric' });

            // Mock HASH operations
            (mockClient as any).hSet = vi.fn().mockResolvedValue(1);
            (mockClient as any).expire = vi.fn().mockResolvedValue(1);

            // Mock JSON operations
            (mockClient as any).json = {
                set: vi.fn().mockResolvedValue('OK'),
            };
        });

        describe('HASH storage', () => {
            it('should load documents with auto-generated keys', async () => {
                const index = new SearchIndex(hashSchema, mockClient);
                const data = [
                    { id: '1', title: 'Document 1', score: 100 },
                    { id: '2', title: 'Document 2', score: 200 },
                ];

                const keys = await index.load(data);

                expect(keys).toHaveLength(2);
                expect(keys[0]).toMatch(/^rvl-test-hash:/); // Should start with prefix
                expect(keys[1]).toMatch(/^rvl-test-hash:/);
                expect((mockClient as any).mockPipeline.hSet).toHaveBeenCalledTimes(2);
                expect((mockClient as any).mockPipeline.execAsPipeline).toHaveBeenCalled();
            });

            it('should load documents with idField extraction', async () => {
                const index = new SearchIndex(hashSchema, mockClient);
                const data = [
                    { id: 'user1', title: 'Document 1', score: 100 },
                    { id: 'user2', title: 'Document 2', score: 200 },
                ];

                const keys = await index.load(data, { idField: 'id' });

                expect(keys).toEqual(['rvl-test-hash:user1', 'rvl-test-hash:user2']);
                expect((mockClient as any).mockPipeline.hSet).toHaveBeenCalledTimes(2);
                expect((mockClient as any).mockPipeline.hSet).toHaveBeenCalledWith(
                    'rvl-test-hash:user1',
                    expect.objectContaining({ id: 'user1', title: 'Document 1', score: 100 })
                );
            });

            it('should load documents with explicit keys', async () => {
                const index = new SearchIndex(hashSchema, mockClient);
                const data = [
                    { title: 'Document 1', score: 100 },
                    { title: 'Document 2', score: 200 },
                ];
                const customKeys = ['rvl-test-hash:custom1', 'rvl-test-hash:custom2'];

                const keys = await index.load(data, { keys: customKeys });

                expect(keys).toEqual(customKeys);
                expect((mockClient as any).mockPipeline.hSet).toHaveBeenCalledTimes(2);
                expect((mockClient as any).mockPipeline.hSet).toHaveBeenCalledWith(
                    'rvl-test-hash:custom1',
                    expect.objectContaining({ title: 'Document 1', score: 100 })
                );
            });

            it('should load documents with TTL', async () => {
                const index = new SearchIndex(hashSchema, mockClient);
                const data = [{ title: 'Document 1', score: 100 }];

                await index.load(data, { ttl: 3600 });

                expect((mockClient as any).mockPipeline.hSet).toHaveBeenCalledTimes(1);
                expect((mockClient as any).mockPipeline.expire).toHaveBeenCalledWith(
                    expect.any(String),
                    3600
                );
            });

            it('should load documents with preprocessing', async () => {
                const index = new SearchIndex(hashSchema, mockClient);
                const data = [
                    { title: 'Document 1', score: 100 },
                    { title: 'Document 2', score: 200 },
                ];

                const preprocess = async (doc: Record<string, unknown>) => ({
                    ...doc,
                    processed: true,
                    timestamp: Date.now(),
                });

                await index.load(data, { preprocess });

                expect((mockClient as any).mockPipeline.hSet).toHaveBeenCalledTimes(2);
                expect((mockClient as any).mockPipeline.hSet).toHaveBeenCalledWith(
                    expect.any(String),
                    expect.objectContaining({ processed: true, timestamp: expect.any(Number) })
                );
            });

            it('should throw error if idField not found in document', async () => {
                const index = new SearchIndex(hashSchema, mockClient);
                const data = [{ title: 'Document 1', score: 100 }]; // Missing 'userId' field

                await expect(index.load(data, { idField: 'userId' })).rejects.toThrow();
            });

            it('should throw error if keys length does not match data length', async () => {
                const index = new SearchIndex(hashSchema, mockClient);
                const data = [{ title: 'Document 1' }, { title: 'Document 2' }];
                const keys = ['doc:1']; // Only 1 key for 2 documents

                await expect(index.load(data, { keys })).rejects.toThrow();
            });

            it('should serialize HASH vector arrays using the schema datatype', async () => {
                const indexInfo = new IndexInfo({
                    name: 'redisvl-test-data-load-vector-float64',
                    prefix: 'rvl-test-data-load-vector-float64',
                    storageType: StorageType.HASH,
                });
                const vectorSchema = new IndexSchema({ index: indexInfo });
                vectorSchema.addField({ name: 'id', type: 'tag' });
                vectorSchema.addField({
                    name: 'embedding',
                    type: 'vector',
                    attrs: {
                        algorithm: 'flat',
                        dims: 3,
                        datatype: VectorDataType.FLOAT64,
                    },
                });

                const hSet = vi.fn().mockReturnThis();
                const mockPipeline = {
                    hSet,
                    expire: vi.fn().mockReturnThis(),
                    execAsPipeline: vi.fn().mockResolvedValue([]),
                };
                mockClient.multi = vi
                    .fn()
                    .mockReturnValue(mockPipeline) as RedisClientType['multi'];

                const index = new SearchIndex(vectorSchema, mockClient);
                await index.load([{ id: 'doc-1', embedding: [0.1, 0.2, 0.3] }], {
                    idField: 'id',
                });

                const storedDocument = hSet.mock.calls[0][1] as Record<string, unknown>;
                const embedding = storedDocument.embedding;

                expect(Buffer.isBuffer(embedding)).toBe(true);
                expect((embedding as Buffer).byteLength).toBe(24);
                expect((embedding as Buffer).readDoubleLE(0)).toBeCloseTo(0.1, 12);
                expect((embedding as Buffer).readDoubleLE(8)).toBeCloseTo(0.2, 12);
                expect((embedding as Buffer).readDoubleLE(16)).toBeCloseTo(0.3, 12);
            });

            it('should store a pre-encoded Buffer vector unchanged', async () => {
                const indexInfo = new IndexInfo({
                    name: 'redisvl-test-data-load-vector-buffer',
                    prefix: 'rvl-test-data-load-vector-buffer',
                    storageType: StorageType.HASH,
                });
                const vectorSchema = new IndexSchema({ index: indexInfo });
                vectorSchema.addField({ name: 'id', type: 'tag' });
                vectorSchema.addField({
                    name: 'embedding',
                    type: 'vector',
                    attrs: { algorithm: 'flat', dims: 3 },
                });

                const hSet = vi.fn().mockReturnThis();
                const mockPipeline = {
                    hSet,
                    expire: vi.fn().mockReturnThis(),
                    execAsPipeline: vi.fn().mockResolvedValue([]),
                };
                mockClient.multi = vi
                    .fn()
                    .mockReturnValue(mockPipeline) as RedisClientType['multi'];

                const preEncoded = encodeVectorBuffer([0.1, 0.2, 0.3], VectorDataType.FLOAT32);
                const index = new SearchIndex(vectorSchema, mockClient);
                await index.load([{ id: 'doc-1', embedding: preEncoded }], { idField: 'id' });

                const storedDocument = hSet.mock.calls[0][1] as Record<string, unknown>;

                expect(storedDocument.embedding).toBe(preEncoded);
            });
        });

        describe('JSON storage', () => {
            it('should load documents with auto-generated keys', async () => {
                const index = new SearchIndex(jsonSchema, mockClient);
                const data = [
                    { id: '1', title: 'Document 1', score: 100 },
                    { id: '2', title: 'Document 2', score: 200 },
                ];

                const keys = await index.load(data);

                expect(keys).toHaveLength(2);
                expect(keys[0]).toMatch(/^rvl-test-json:/);
                expect(keys[1]).toMatch(/^rvl-test-json:/);
                expect((mockClient as any).mockPipeline.json.set).toHaveBeenCalledTimes(2);
                expect((mockClient as any).mockPipeline.execAsPipeline).toHaveBeenCalled();
            });

            it('should load documents with idField extraction', async () => {
                const index = new SearchIndex(jsonSchema, mockClient);
                const data = [
                    { id: 'user1', title: 'Document 1', score: 100 },
                    { id: 'user2', title: 'Document 2', score: 200 },
                ];

                const keys = await index.load(data, { idField: 'id' });

                expect(keys).toEqual(['rvl-test-json:user1', 'rvl-test-json:user2']);
                expect((mockClient as any).mockPipeline.json.set).toHaveBeenCalledTimes(2);
                expect((mockClient as any).mockPipeline.json.set).toHaveBeenCalledWith(
                    'rvl-test-json:user1',
                    '$',
                    expect.objectContaining({ id: 'user1', title: 'Document 1', score: 100 })
                );
            });

            it('should load documents with explicit keys', async () => {
                const index = new SearchIndex(jsonSchema, mockClient);
                const data = [
                    { title: 'Document 1', score: 100 },
                    { title: 'Document 2', score: 200 },
                ];
                const customKeys = ['rvl-test-json:custom1', 'rvl-test-json:custom2'];

                const keys = await index.load(data, { keys: customKeys });

                expect(keys).toEqual(customKeys);
                expect((mockClient as any).mockPipeline.json.set).toHaveBeenCalledTimes(2);
            });

            it('should load documents with TTL', async () => {
                const index = new SearchIndex(jsonSchema, mockClient);
                const data = [{ title: 'Document 1', score: 100 }];

                await index.load(data, { ttl: 3600 });

                expect((mockClient as any).mockPipeline.json.set).toHaveBeenCalledTimes(1);
                expect((mockClient as any).mockPipeline.expire).toHaveBeenCalledWith(
                    expect.any(String),
                    3600
                );
            });

            it('should load documents with preprocessing', async () => {
                const index = new SearchIndex(jsonSchema, mockClient);
                const data = [
                    { title: 'Document 1', score: 100 },
                    { title: 'Document 2', score: 200 },
                ];

                const preprocess = async (doc: Record<string, unknown>) => ({
                    ...doc,
                    processed: true,
                });

                await index.load(data, { preprocess });

                expect((mockClient as any).mockPipeline.json.set).toHaveBeenCalledTimes(2);
                expect((mockClient as any).mockPipeline.json.set).toHaveBeenCalledWith(
                    expect.any(String),
                    '$',
                    expect.objectContaining({ processed: true })
                );
            });

            describe('vector fields', () => {
                const buildVectorSchema = (path?: string): IndexSchema => {
                    const vectorSchema = new IndexSchema({
                        index: new IndexInfo({
                            name: 'redisvl-test-json-vector',
                            prefix: 'rvl-test-json-vector',
                            storageType: StorageType.JSON,
                        }),
                    });
                    vectorSchema.addField({ name: 'id', type: 'tag' });
                    vectorSchema.addField({
                        name: 'embedding',
                        type: 'vector',
                        ...(path ? { path } : {}),
                        attrs: { algorithm: 'flat', dims: 3 },
                    });
                    return vectorSchema;
                };

                it('should store a number array vector as a JSON array', async () => {
                    const index = new SearchIndex(buildVectorSchema(), mockClient);

                    await index.load([{ id: 'doc-1', embedding: [0.1, 0.2, 0.3] }], {
                        idField: 'id',
                    });

                    expect((mockClient as any).mockPipeline.json.set).toHaveBeenCalledWith(
                        'rvl-test-json-vector:doc-1',
                        '$',
                        expect.objectContaining({ embedding: [0.1, 0.2, 0.3] })
                    );
                });

                it('should reject a Buffer vector instead of storing it as a JSON object', async () => {
                    const index = new SearchIndex(buildVectorSchema(), mockClient);
                    const preEncoded = encodeVectorBuffer([0.1, 0.2, 0.3], VectorDataType.FLOAT32);

                    const loading = index.load([{ id: 'doc-1', embedding: preEncoded }], {
                        idField: 'id',
                    });

                    await expect(loading).rejects.toThrow(SchemaValidationError);
                    await expect(loading).rejects.toThrow(/embedding/);
                    await expect(loading).rejects.toThrow(/number array/);
                    expect((mockClient as any).mockPipeline.json.set).not.toHaveBeenCalled();
                });

                it('should reject a Buffer vector even when validateOnLoad is off', async () => {
                    const index = new SearchIndex(buildVectorSchema(), mockClient);
                    const preEncoded = encodeVectorBuffer([0.1, 0.2, 0.3], VectorDataType.FLOAT32);

                    await expect(
                        index.load([{ id: 'doc-1', embedding: preEncoded }], {
                            idField: 'id',
                            validateOnLoad: false,
                        })
                    ).rejects.toThrow(SchemaValidationError);
                });

                it('should reject a Buffer vector at a nested JSON path', async () => {
                    const index = new SearchIndex(buildVectorSchema('$.nested.vec'), mockClient);
                    const preEncoded = encodeVectorBuffer([0.1, 0.2, 0.3], VectorDataType.FLOAT32);

                    await expect(
                        index.load([{ id: 'doc-1', nested: { vec: preEncoded } }], {
                            idField: 'id',
                        })
                    ).rejects.toThrow(SchemaValidationError);
                    expect((mockClient as any).mockPipeline.json.set).not.toHaveBeenCalled();
                });

                it('should not reject a document that is missing the vector field', async () => {
                    const index = new SearchIndex(buildVectorSchema(), mockClient);

                    await index.load([{ id: 'doc-1' }], { idField: 'id' });

                    expect((mockClient as any).mockPipeline.json.set).toHaveBeenCalledTimes(1);
                });
            });
        });

        it('should return empty array when loading empty data', async () => {
            const index = new SearchIndex(hashSchema, mockClient);
            const keys = await index.load([]);

            expect(keys).toEqual([]);
            expect(mockClient.hSet).not.toHaveBeenCalled();
        });
    });

    describe('Data Fetching', () => {
        describe('fetch()', () => {
            it('should fetch single document by key (HASH storage)', async () => {
                // Create index with HASH storage
                const indexInfo = new IndexInfo({
                    name: 'redisvl-test-data-fetch-hash',
                    prefix: 'rvl-test-data-fetch-hash',
                    storageType: StorageType.HASH,
                });
                const hashSchema = new IndexSchema({ index: indexInfo });
                hashSchema.addField({ name: 'id', type: 'tag' });
                hashSchema.addField({ name: 'name', type: 'text' });
                hashSchema.addField({ name: 'age', type: 'numeric' });

                // Mock document
                const mockDoc = { id: '123', name: 'John Doe', age: '30' };

                // Mock pipeline for get operation
                const mockHGetAll = vi.fn();
                const mockPipeline = {
                    hGetAll: mockHGetAll,
                    execAsPipeline: vi.fn().mockResolvedValue([mockDoc]),
                };

                (mockClient as any).multi = vi.fn().mockReturnValue(mockPipeline);

                const index = new SearchIndex(hashSchema, mockClient);

                // Fetch the document
                const result = await index.fetch('123');

                // Assert document matches
                expect(result).toEqual(mockDoc);
                expect(mockHGetAll).toHaveBeenCalledWith('rvl-test-data-fetch-hash:123');
            });

            it('should decode HASH vector fields into number arrays', async () => {
                const indexInfo = new IndexInfo({
                    name: 'redisvl-test-data-fetch-vector-hash',
                    prefix: 'rvl-test-data-fetch-vector-hash',
                    storageType: StorageType.HASH,
                });
                const hashSchema = new IndexSchema({ index: indexInfo });
                hashSchema.addField({ name: 'id', type: 'tag' });
                hashSchema.addField({ name: 'title', type: 'text' });
                hashSchema.addField({
                    name: 'embedding',
                    type: 'vector',
                    attrs: {
                        algorithm: 'flat',
                        dims: 3,
                        datatype: VectorDataType.FLOAT32,
                    },
                });

                const embedding = [0.25, -1.5, 3.75];
                const mockDoc = {
                    id: Buffer.from('123'),
                    title: Buffer.from('Vector doc'),
                    embedding: Buffer.from(new Float32Array(embedding).buffer),
                };

                const mockHGetAll = vi.fn();
                const mockPipeline = {
                    hGetAll: mockHGetAll,
                    execAsPipeline: vi.fn().mockResolvedValue([mockDoc]),
                };

                (mockClient as any).withTypeMapping = vi.fn().mockReturnValue({
                    multi: vi.fn().mockReturnValue(mockPipeline),
                });

                const index = new SearchIndex(hashSchema, mockClient);
                const result = await index.fetch('123');

                expect(result).toEqual({
                    id: '123',
                    title: 'Vector doc',
                    embedding,
                });
            });

            it('should fetch single document by key (JSON storage)', async () => {
                // Create index with JSON storage
                const indexInfo = new IndexInfo({
                    name: 'redisvl-test-data-fetch-json',
                    prefix: 'rvl-test-data-fetch-json',
                    storageType: StorageType.JSON,
                });
                const jsonSchema = new IndexSchema({ index: indexInfo });
                jsonSchema.addField({ name: 'id', type: 'tag' });
                jsonSchema.addField({ name: 'title', type: 'text' });
                jsonSchema.addField({ name: 'price', type: 'numeric' });

                // Mock document
                const mockDoc = { id: '456', title: 'Laptop', price: 999 };

                // Mock pipeline for JSON get operation
                const mockJsonGet = vi.fn();
                const mockPipeline = {
                    json: {
                        get: mockJsonGet,
                    },
                    execAsPipeline: vi.fn().mockResolvedValue([mockDoc]),
                };

                (mockClient as any).multi = vi.fn().mockReturnValue(mockPipeline);

                const index = new SearchIndex(jsonSchema, mockClient);

                // Fetch the document
                const result = await index.fetch('456');

                // Assert document matches
                expect(result).toEqual(mockDoc);
                expect(mockJsonGet).toHaveBeenCalledWith('rvl-test-data-fetch-json:456');
            });

            it('should return null for non-existent key (HASH storage)', async () => {
                const indexInfo = new IndexInfo({
                    name: 'redisvl-test-data-fetch-hash',
                    prefix: 'rvl-test-data-fetch-hash',
                    storageType: StorageType.HASH,
                });
                const hashSchema = new IndexSchema({ index: indexInfo });
                hashSchema.addField({ name: 'id', type: 'tag' });

                // Mock hGetAll to return empty object (key doesn't exist)
                const mockHGetAll = vi.fn();
                const mockPipeline = {
                    hGetAll: mockHGetAll,
                    execAsPipeline: vi.fn().mockResolvedValue([{}]),
                };

                (mockClient as any).multi = vi.fn().mockReturnValue(mockPipeline);

                const index = new SearchIndex(hashSchema, mockClient);

                // Fetch non-existent key
                const result = await index.fetch('999');

                // Assert returns null
                expect(result).toBeNull();
                expect(mockHGetAll).toHaveBeenCalledWith('rvl-test-data-fetch-hash:999');
            });

            it('should return null for non-existent key (JSON storage)', async () => {
                const indexInfo = new IndexInfo({
                    name: 'redisvl-test-fetch-nonexistent-json',
                    prefix: 'rvl-test-fetch-nonexistent-json',
                    storageType: StorageType.JSON,
                });
                const jsonSchema = new IndexSchema({ index: indexInfo });
                jsonSchema.addField({ name: 'id', type: 'tag' });

                // Mock json.get to return null (key doesn't exist)
                const mockJsonGet = vi.fn();
                const mockPipeline = {
                    json: {
                        get: mockJsonGet,
                    },
                    execAsPipeline: vi.fn().mockResolvedValue([null]),
                };

                (mockClient as any).multi = vi.fn().mockReturnValue(mockPipeline);

                const index = new SearchIndex(jsonSchema, mockClient);

                // Fetch non-existent key
                const result = await index.fetch('999');

                // Assert returns null
                expect(result).toBeNull();
                expect(mockJsonGet).toHaveBeenCalledWith('rvl-test-fetch-nonexistent-json:999');
            });

            it('should handle keys with custom separator', async () => {
                const indexInfo = new IndexInfo({
                    name: 'redisvl-test-custom-separator-hash',
                    prefix: 'rvl-test-custom-separator-hash',
                    keySeparator: '::',
                    storageType: StorageType.HASH,
                });
                const hashSchema = new IndexSchema({ index: indexInfo });
                hashSchema.addField({ name: 'id', type: 'tag' });

                const mockDoc = { id: '123', name: 'John' };
                const mockHGetAll = vi.fn();
                const mockPipeline = {
                    hGetAll: mockHGetAll,
                    execAsPipeline: vi.fn().mockResolvedValue([mockDoc]),
                };

                (mockClient as any).multi = vi.fn().mockReturnValue(mockPipeline);

                const index = new SearchIndex(hashSchema, mockClient);
                const result = await index.fetch('123');

                expect(result).toEqual(mockDoc);
                expect(mockHGetAll).toHaveBeenCalledWith('rvl-test-custom-separator-hash::123');
            });

            it('should read the key that load() writes when the prefix ends with several separators', async () => {
                const indexInfo = new IndexInfo({
                    name: 'redisvl-test-trailing-separators-hash',
                    prefix: 'rvl-test-trailing::',
                    keySeparator: ':',
                    storageType: StorageType.HASH,
                });
                const hashSchema = new IndexSchema({ index: indexInfo });
                hashSchema.addField({ name: 'id', type: 'tag' });

                const mockHGetAll = vi.fn();
                const mockPipeline = {
                    hGetAll: mockHGetAll,
                    execAsPipeline: vi.fn().mockResolvedValue([{ id: '123' }]),
                };
                (mockClient as any).multi = vi.fn().mockReturnValue(mockPipeline);

                const index = new SearchIndex(hashSchema, mockClient);
                await index.fetch('123');

                expect(mockHGetAll).toHaveBeenCalledWith('rvl-test-trailing:123');
            });

            it.each(['.', '|', '*'])(
                'should read keys built with the separator %s',
                async (separator) => {
                    const indexInfo = new IndexInfo({
                        name: 'redisvl-test-special-separator-hash',
                        prefix: 'rvl-test-special',
                        keySeparator: separator,
                        storageType: StorageType.HASH,
                    });
                    const hashSchema = new IndexSchema({ index: indexInfo });
                    hashSchema.addField({ name: 'id', type: 'tag' });

                    const mockHGetAll = vi.fn();
                    const mockPipeline = {
                        hGetAll: mockHGetAll,
                        execAsPipeline: vi.fn().mockResolvedValue([{ id: '123' }]),
                    };
                    (mockClient as any).multi = vi.fn().mockReturnValue(mockPipeline);

                    const index = new SearchIndex(hashSchema, mockClient);
                    await index.fetch('123');

                    expect(mockHGetAll).toHaveBeenCalledWith(`rvl-test-special${separator}123`);
                }
            );

            it('should handle array prefix (use first prefix)', async () => {
                const indexInfo = new IndexInfo({
                    name: 'redisvl-test-array-prefix',
                    prefix: ['user', 'person'],
                    storageType: StorageType.HASH,
                });
                const hashSchema = new IndexSchema({ index: indexInfo });
                hashSchema.addField({ name: 'id', type: 'tag' });

                const mockDoc = { id: '123', name: 'John' };
                const mockHGetAll = vi.fn();
                const mockPipeline = {
                    hGetAll: mockHGetAll,
                    execAsPipeline: vi.fn().mockResolvedValue([mockDoc]),
                };

                (mockClient as any).multi = vi.fn().mockReturnValue(mockPipeline);

                const index = new SearchIndex(hashSchema, mockClient);
                const result = await index.fetch('123');

                expect(result).toEqual(mockDoc);
                // Should use first prefix 'user'
                expect(mockHGetAll).toHaveBeenCalledWith('user:123');
            });
        });

        describe('fetchMany()', () => {
            it('should fetch multiple documents (HASH storage)', async () => {
                const indexInfo = new IndexInfo({
                    name: 'redisvl-test-data-fetch-many-hash',
                    prefix: 'rvl-test-data-fetch-many-hash',
                    storageType: StorageType.HASH,
                });
                const hashSchema = new IndexSchema({ index: indexInfo });
                hashSchema.addField({ name: 'id', type: 'tag' });
                hashSchema.addField({ name: 'name', type: 'text' });

                // Mock pipeline for batch fetching
                const mockDocs = [
                    { id: '1', name: 'Alice' },
                    { id: '2', name: 'Bob' },
                    { id: '3', name: 'Charlie' },
                ];

                const mockPipeline = {
                    hGetAll: vi
                        .fn()
                        .mockReturnValueOnce(Promise.resolve(mockDocs[0]))
                        .mockReturnValueOnce(Promise.resolve(mockDocs[1]))
                        .mockReturnValueOnce(Promise.resolve(mockDocs[2])),
                    execAsPipeline: vi.fn().mockResolvedValue(mockDocs),
                };

                mockClient.multi = vi.fn().mockReturnValue(mockPipeline);

                const index = new SearchIndex(hashSchema, mockClient);
                const results = await index.fetchMany(['1', '2', '3']);

                expect(results).toHaveLength(3);
                expect(results[0]).toEqual(mockDocs[0]);
                expect(results[1]).toEqual(mockDocs[1]);
                expect(results[2]).toEqual(mockDocs[2]);
            });

            it('should fetch multiple documents (JSON storage)', async () => {
                const indexInfo = new IndexInfo({
                    name: 'redisvl-test-data-fetch-many-json',
                    prefix: 'rvl-test-data-fetch-many-json',
                    storageType: StorageType.JSON,
                });
                const jsonSchema = new IndexSchema({ index: indexInfo });
                jsonSchema.addField({ name: 'id', type: 'tag' });
                jsonSchema.addField({ name: 'title', type: 'text' });

                // Mock pipeline for batch fetching
                const mockDocs = [
                    { id: '1', title: 'Laptop' },
                    { id: '2', title: 'Mouse' },
                    { id: '3', title: 'Keyboard' },
                ];

                const mockPipeline = {
                    json: {
                        get: vi
                            .fn()
                            .mockReturnValueOnce(Promise.resolve(mockDocs[0]))
                            .mockReturnValueOnce(Promise.resolve(mockDocs[1]))
                            .mockReturnValueOnce(Promise.resolve(mockDocs[2])),
                    },
                    execAsPipeline: vi.fn().mockResolvedValue(mockDocs),
                };

                mockClient.multi = vi.fn().mockReturnValue(mockPipeline);

                const index = new SearchIndex(jsonSchema, mockClient);
                const results = await index.fetchMany(['1', '2', '3']);

                expect(results).toHaveLength(3);
                expect(results[0]).toEqual(mockDocs[0]);
                expect(results[1]).toEqual(mockDocs[1]);
                expect(results[2]).toEqual(mockDocs[2]);
            });

            it('should return null for missing keys in array', async () => {
                const indexInfo = new IndexInfo({
                    name: 'redisvl-test-fetch-many-missing-keys',
                    prefix: 'rvl-test-fetch-many-missing-keys',
                    storageType: StorageType.HASH,
                });
                const hashSchema = new IndexSchema({ index: indexInfo });
                hashSchema.addField({ name: 'id', type: 'tag' });

                // Mock pipeline - key '2' doesn't exist (returns empty object)
                const mockPipeline = {
                    hGetAll: vi.fn(),
                    execAsPipeline: vi.fn().mockResolvedValue([
                        { id: '1', name: 'Alice' },
                        {}, // Missing key
                        { id: '3', name: 'Charlie' },
                    ]),
                };

                mockClient.multi = vi.fn().mockReturnValue(mockPipeline);

                const index = new SearchIndex(hashSchema, mockClient);
                const results = await index.fetchMany(['1', '2', '3']);

                expect(results).toHaveLength(3);
                expect(results[0]).toEqual({ id: '1', name: 'Alice' });
                expect(results[1]).toBeNull(); // Missing key
                expect(results[2]).toEqual({ id: '3', name: 'Charlie' });
            });

            it('should return empty array for empty keys array', async () => {
                const indexInfo = new IndexInfo({
                    name: 'redisvl-test-fetch-many-empty-keys',
                    prefix: 'rvl-test-fetch-many-empty-keys',
                    storageType: StorageType.HASH,
                });
                const hashSchema = new IndexSchema({ index: indexInfo });
                hashSchema.addField({ name: 'id', type: 'tag' });

                const index = new SearchIndex(hashSchema, mockClient);
                const results = await index.fetchMany([]);

                expect(results).toEqual([]);
                expect(mockClient.multi).not.toHaveBeenCalled();
            });

            it('should maintain order of results', async () => {
                const indexInfo = new IndexInfo({
                    name: 'redisvl-test-fetch-many-order',
                    prefix: 'rvl-test-fetch-many-order',
                    storageType: StorageType.HASH,
                });
                const hashSchema = new IndexSchema({ index: indexInfo });
                hashSchema.addField({ name: 'id', type: 'tag' });

                // Mock pipeline - fetch in order: c, a, b
                const mockPipeline = {
                    hGetAll: vi.fn(),
                    execAsPipeline: vi.fn().mockResolvedValue([
                        { id: 'c', name: 'Charlie' },
                        { id: 'a', name: 'Alice' },
                        { id: 'b', name: 'Bob' },
                    ]),
                };

                mockClient.multi = vi.fn().mockReturnValue(mockPipeline);

                const index = new SearchIndex(hashSchema, mockClient);
                const results = await index.fetchMany(['c', 'a', 'b']);

                // Results should match requested order
                expect(results[0]).toEqual({ id: 'c', name: 'Charlie' });
                expect(results[1]).toEqual({ id: 'a', name: 'Alice' });
                expect(results[2]).toEqual({ id: 'b', name: 'Bob' });
            });

            it('should use custom batch size', async () => {
                const indexInfo = new IndexInfo({
                    name: 'redisvl-test-fetch-many-batch-size',
                    prefix: 'rvl-test-fetch-many-batch-size',
                    storageType: StorageType.HASH,
                });
                const hashSchema = new IndexSchema({ index: indexInfo });
                hashSchema.addField({ name: 'id', type: 'tag' });

                // Create 5 documents
                const mockDocs = Array.from({ length: 5 }, (_, i) => ({
                    id: String(i + 1),
                    name: `User ${i + 1}`,
                }));

                const mockPipeline = {
                    hGetAll: vi.fn(),
                    execAsPipeline: vi
                        .fn()
                        .mockResolvedValueOnce([mockDocs[0], mockDocs[1]]) // Batch 1: docs 0-1
                        .mockResolvedValueOnce([mockDocs[2], mockDocs[3]]) // Batch 2: docs 2-3
                        .mockResolvedValueOnce([mockDocs[4]]), // Batch 3: doc 4
                };

                mockClient.multi = vi.fn().mockReturnValue(mockPipeline);

                const index = new SearchIndex(hashSchema, mockClient);
                const results = await index.fetchMany(['1', '2', '3', '4', '5'], 2);

                expect(results).toHaveLength(5);
                // With batchSize=2, should execute pipeline 3 times (2+2+1)
                expect(mockPipeline.execAsPipeline).toHaveBeenCalledTimes(3);
            });

            it('should build every key the way load() does', async () => {
                const indexInfo = new IndexInfo({
                    name: 'redisvl-test-fetch-many-trailing',
                    prefix: 'rvl-test-trailing::',
                    keySeparator: ':',
                    storageType: StorageType.HASH,
                });
                const hashSchema = new IndexSchema({ index: indexInfo });
                hashSchema.addField({ name: 'id', type: 'tag' });

                const mockHGetAll = vi.fn();
                const mockPipeline = {
                    hGetAll: mockHGetAll,
                    execAsPipeline: vi.fn().mockResolvedValue([{ id: '1' }, { id: '2' }]),
                };
                mockClient.multi = vi.fn().mockReturnValue(mockPipeline);

                const index = new SearchIndex(hashSchema, mockClient);
                await index.fetchMany(['1', '2']);

                expect(mockHGetAll).toHaveBeenCalledWith('rvl-test-trailing:1');
                expect(mockHGetAll).toHaveBeenCalledWith('rvl-test-trailing:2');
            });

            describe('batchSize validation', () => {
                const mockDocs = [
                    { id: '1', name: 'Alice' },
                    { id: '2', name: 'Bob' },
                    { id: '3', name: 'Charlie' },
                ];

                const buildIndex = (storageType: StorageType) => {
                    const batchSchema = new IndexSchema({
                        index: new IndexInfo({
                            name: 'redisvl-test-fetch-many-validation',
                            prefix: 'rvl-test-fetch-many-validation',
                            storageType,
                        }),
                    });
                    batchSchema.addField({ name: 'id', type: 'tag' });

                    const mockPipeline = {
                        hGetAll: vi.fn(),
                        json: { get: vi.fn() },
                        execAsPipeline: vi.fn().mockResolvedValue(mockDocs),
                    };
                    mockClient.multi = vi.fn().mockReturnValue(mockPipeline);

                    return { index: new SearchIndex(batchSchema, mockClient), mockPipeline };
                };

                describe.each([StorageType.HASH, StorageType.JSON])('%s storage', (storageType) => {
                    it.each([0, -1, NaN])(
                        'should reject batchSize %s before reading from Redis',
                        async (batchSize) => {
                            const { index, mockPipeline } = buildIndex(storageType);

                            const fetching = index.fetchMany(['1', '2', '3'], batchSize);

                            await expect(fetching).rejects.toThrow(RedisVLError);
                            await expect(fetching).rejects.toThrow(
                                /batchSize must be greater than 0/
                            );
                            expect(mockPipeline.execAsPipeline).not.toHaveBeenCalled();
                        }
                    );

                    it.each([0, -1, NaN])(
                        'should reject batchSize %s even when there are no keys',
                        async (batchSize) => {
                            const { index, mockPipeline } = buildIndex(storageType);

                            await expect(index.fetchMany([], batchSize)).rejects.toThrow(
                                /batchSize must be greater than 0/
                            );
                            expect(mockPipeline.execAsPipeline).not.toHaveBeenCalled();
                        }
                    );

                    it('should still read everything in one batch for an Infinity batchSize', async () => {
                        const { index, mockPipeline } = buildIndex(storageType);

                        const results = await index.fetchMany(['1', '2', '3'], Infinity);

                        expect(results).toHaveLength(3);
                        expect(mockPipeline.execAsPipeline).toHaveBeenCalledTimes(1);
                    });
                });
            });
        });
    });

    describe('dropKeys()', () => {
        let unlink: MockedFunction<(keys: string | string[]) => Promise<number>>;

        beforeEach(() => {
            unlink = vi
                .fn()
                .mockImplementation(async (keys: string | string[]) =>
                    Array.isArray(keys) ? keys.length : 1
                );
            (mockClient as any).unlink = unlink;
        });

        it('should unlink a single key and return the count deleted', async () => {
            const index = new SearchIndex(schema, mockClient);

            const deleted = await index.dropKeys('rvl-test:1');

            expect(deleted).toBe(1);
            expect(unlink).toHaveBeenCalledTimes(1);
            expect(unlink).toHaveBeenCalledWith(['rvl-test:1']);
        });

        it('should unlink an array of keys in one call', async () => {
            const index = new SearchIndex(schema, mockClient);

            const deleted = await index.dropKeys(['rvl-test:1', 'rvl-test:2', 'rvl-test:3']);

            expect(deleted).toBe(3);
            expect(unlink).toHaveBeenCalledTimes(1);
            expect(unlink).toHaveBeenCalledWith(['rvl-test:1', 'rvl-test:2', 'rvl-test:3']);
        });

        it('should unlink large key lists in chunks of 500 and add up the counts', async () => {
            const index = new SearchIndex(schema, mockClient);
            const keys = Array.from({ length: 1200 }, (_, i) => `rvl-test:${i}`);

            const deleted = await index.dropKeys(keys);

            expect(deleted).toBe(1200);
            expect(unlink.mock.calls.map(([chunk]) => chunk.length)).toEqual([500, 500, 200]);
        });

        it('should return 0 without calling Redis for an empty array', async () => {
            const index = new SearchIndex(schema, mockClient);

            expect(await index.dropKeys([])).toBe(0);
            expect(unlink).not.toHaveBeenCalled();
        });

        it('should unlink one key at a time on a cluster client', async () => {
            const clusterClient = { unlink, masters: [] } as unknown as RedisClientType;
            const index = new SearchIndex(schema, clusterClient);

            const deleted = await index.dropKeys(['rvl-test:1', 'rvl-test:2', 'rvl-test:3']);

            expect(deleted).toBe(3);
            expect(unlink).toHaveBeenCalledTimes(3);
            expect(unlink).toHaveBeenNthCalledWith(1, 'rvl-test:1');
            expect(unlink).toHaveBeenNthCalledWith(2, 'rvl-test:2');
            expect(unlink).toHaveBeenNthCalledWith(3, 'rvl-test:3');
        });

        it('should wrap Redis errors in RedisVLError and keep the cause', async () => {
            const cause = new Error('NOPERM this user has no permissions to run unlink');
            unlink.mockRejectedValueOnce(cause);
            const index = new SearchIndex(schema, mockClient);

            const dropping = index.dropKeys(['rvl-test:1']);

            await expect(dropping).rejects.toThrow(RedisVLError);
            await expect(dropping).rejects.toThrow(/Failed to drop keys/);
            await expect(dropping).rejects.toMatchObject({ cause });
        });
    });

    describe('expireKeys()', () => {
        let expire: MockedFunction<(key: string, ttl: number) => Promise<number>>;

        beforeEach(() => {
            expire = vi.fn().mockResolvedValue(1);
            (mockClient as any).expire = expire;
        });

        it('should set the TTL on a single key and return 1', async () => {
            const index = new SearchIndex(schema, mockClient);

            const updated = await index.expireKeys('rvl-test:1', 60);

            expect(updated).toBe(1);
            expect(expire).toHaveBeenCalledTimes(1);
            expect(expire).toHaveBeenCalledWith('rvl-test:1', 60);
        });

        it('should set the TTL on every key and count the ones that got it', async () => {
            expire.mockResolvedValueOnce(1).mockResolvedValueOnce(0).mockResolvedValueOnce(1);
            const index = new SearchIndex(schema, mockClient);

            const updated = await index.expireKeys(['rvl-test:1', 'rvl-test:2', 'rvl-test:3'], 60);

            expect(updated).toBe(2);
            expect(expire).toHaveBeenCalledTimes(3);
            expect(expire).toHaveBeenNthCalledWith(1, 'rvl-test:1', 60);
            expect(expire).toHaveBeenNthCalledWith(2, 'rvl-test:2', 60);
            expect(expire).toHaveBeenNthCalledWith(3, 'rvl-test:3', 60);
        });

        it('should handle more keys than fit in one chunk', async () => {
            const index = new SearchIndex(schema, mockClient);
            const keys = Array.from({ length: 1200 }, (_, i) => `rvl-test:${i}`);

            const updated = await index.expireKeys(keys, 60);

            expect(updated).toBe(1200);
            expect(expire).toHaveBeenCalledTimes(1200);
        });

        it('should return 0 without calling Redis for an empty array', async () => {
            const index = new SearchIndex(schema, mockClient);

            expect(await index.expireKeys([], 60)).toBe(0);
            expect(expire).not.toHaveBeenCalled();
        });

        describe.each([
            ['an array of keys', ['rvl-test:1']],
            ['an empty array', []],
        ])('ttl validation with %s', (_label, keys) => {
            // Redis deletes a key when it is given a TTL of 0 or less
            it.each([0, -5, 1.5, NaN])('should reject a ttl of %s', async (ttl) => {
                const index = new SearchIndex(schema, mockClient);

                const expiring = index.expireKeys(keys, ttl);

                await expect(expiring).rejects.toThrow(RedisVLError);
                await expect(expiring).rejects.toThrow(/ttl must be a positive integer/);
                expect(expire).not.toHaveBeenCalled();
            });
        });

        it('should wrap Redis errors in RedisVLError and keep the cause', async () => {
            const cause = new Error('NOPERM this user has no permissions to run expire');
            expire.mockRejectedValueOnce(cause);
            const index = new SearchIndex(schema, mockClient);

            const expiring = index.expireKeys(['rvl-test:1'], 60);

            await expect(expiring).rejects.toThrow(RedisVLError);
            await expect(expiring).rejects.toThrow(/Failed to set expiry on keys/);
            await expect(expiring).rejects.toMatchObject({ cause });
        });
    });

    describe('clear()', () => {
        let unlink: MockedFunction<(keys: string | string[]) => Promise<number>>;
        let search: MockedFunction<SearchFunction>;

        const pageOf = (...ids: string[]) => ({
            total: ids.length,
            documents: ids.map((id) => ({ id, value: {} })),
        });

        beforeEach(() => {
            unlink = vi
                .fn()
                .mockImplementation(async (keys: string | string[]) =>
                    Array.isArray(keys) ? keys.length : 1
                );
            (mockClient as any).unlink = unlink;
            search = mockClient.ft.search as MockedFunction<SearchFunction>;
        });

        it('should delete the indexed documents batch by batch until none are left', async () => {
            search
                .mockResolvedValueOnce(pageOf('rvl-test:1', 'rvl-test:2') as never)
                .mockResolvedValueOnce(pageOf('rvl-test:3') as never)
                .mockResolvedValueOnce(pageOf() as never);
            const index = new SearchIndex(schema, mockClient);

            const deleted = await index.clear();

            expect(deleted).toBe(3);
            expect(search).toHaveBeenCalledTimes(3);
            expect(search).toHaveBeenCalledWith('redisvl-test-index', '*', {
                RETURN: [],
                LIMIT: { from: 0, size: 500 },
                DIALECT: 2,
            });
            expect(unlink).toHaveBeenCalledTimes(2);
            expect(unlink).toHaveBeenNthCalledWith(1, ['rvl-test:1', 'rvl-test:2']);
            expect(unlink).toHaveBeenNthCalledWith(2, ['rvl-test:3']);
        });

        it('should return 0 without deleting anything for an empty index', async () => {
            search.mockResolvedValueOnce(pageOf() as never);
            const index = new SearchIndex(schema, mockClient);

            expect(await index.clear()).toBe(0);
            expect(search).toHaveBeenCalledTimes(1);
            expect(unlink).not.toHaveBeenCalled();
        });

        it('should stop instead of looping forever when a batch cannot be deleted', async () => {
            search.mockResolvedValue(pageOf('rvl-test:1', 'rvl-test:2') as never);
            unlink.mockResolvedValue(0);
            const index = new SearchIndex(schema, mockClient);

            expect(await index.clear()).toBe(0);
            expect(search).toHaveBeenCalledTimes(1);
            expect(unlink).toHaveBeenCalledTimes(1);
        });

        it('should unlink one key at a time on a cluster client', async () => {
            const clusterClient = {
                ft: mockClient.ft,
                unlink,
                masters: [],
            } as unknown as RedisClientType;
            search
                .mockResolvedValueOnce(pageOf('rvl-test:1', 'rvl-test:2') as never)
                .mockResolvedValueOnce(pageOf() as never);
            const index = new SearchIndex(schema, clusterClient);

            expect(await index.clear()).toBe(2);
            expect(unlink).toHaveBeenCalledTimes(2);
            expect(unlink).toHaveBeenNthCalledWith(1, 'rvl-test:1');
            expect(unlink).toHaveBeenNthCalledWith(2, 'rvl-test:2');
        });

        it('should wrap search errors in RedisVLError and keep the cause', async () => {
            const cause = new Error('SEARCH_INDEX_NOT_FOUND Index not found: redisvl-test-index');
            search.mockRejectedValueOnce(cause);
            const index = new SearchIndex(schema, mockClient);

            const clearing = index.clear();

            await expect(clearing).rejects.toThrow(RedisVLError);
            await expect(clearing).rejects.toThrow(/Failed to clear index/);
            await expect(clearing).rejects.toMatchObject({ cause });
        });

        it('should wrap delete errors in RedisVLError', async () => {
            search.mockResolvedValueOnce(pageOf('rvl-test:1') as never);
            unlink.mockRejectedValueOnce(new Error('NOPERM this user has no permissions'));
            const index = new SearchIndex(schema, mockClient);

            await expect(index.clear()).rejects.toThrow(/Failed to clear index.*NOPERM/);
        });
    });

    describe('key()', () => {
        const indexWith = (options: { prefix: string | string[]; keySeparator?: string }) => {
            const customSchema = new IndexSchema({
                index: new IndexInfo({
                    name: 'redisvl-test-key',
                    storageType: StorageType.HASH,
                    ...options,
                }),
            });
            return new SearchIndex(customSchema, mockClient);
        };

        it('should join the prefix, the key separator and the id', () => {
            const index = new SearchIndex(schema, mockClient);

            expect(index.key('123')).toBe('rvl-test:123');
        });

        it('should not repeat the separator when the prefix already ends with it', () => {
            expect(indexWith({ prefix: 'docs:' }).key('123')).toBe('docs:123');
        });

        it('should use the key separator of the schema', () => {
            expect(indexWith({ prefix: 'docs', keySeparator: '/' }).key('123')).toBe('docs/123');
        });

        it('should use the first prefix when the index has several', () => {
            expect(indexWith({ prefix: ['docs', 'archive'] }).key('123')).toBe('docs:123');
        });

        it('should return the id on its own when the prefix is empty', () => {
            expect(indexWith({ prefix: '' }).key('123')).toBe('123');
        });

        it('should drop every separator that ends the prefix', () => {
            expect(indexWith({ prefix: 'docs::', keySeparator: ':' }).key('123')).toBe('docs:123');
        });

        it.each(['.', '|', '*', '+', '?'])(
            'should join with the separator %s, which is special in a regular expression',
            (separator) => {
                expect(indexWith({ prefix: 'docs', keySeparator: separator }).key('123')).toBe(
                    `docs${separator}123`
                );
            }
        );

        it.each(['.', '|', '*'])(
            'should drop a trailing separator %s from the prefix',
            (separator) => {
                expect(
                    indexWith({ prefix: `docs${separator}`, keySeparator: separator }).key('123')
                ).toBe(`docs${separator}123`);
            }
        );

        it('should return the same key that load() writes for that id', async () => {
            const index = new SearchIndex(schema, mockClient);

            const [key] = await index.load([{ id: 'abc', title: 'Document' }], { idField: 'id' });

            expect(index.key('abc')).toBe(key);
        });
    });

    describe('Data Preprocessing', () => {
        describe('load() with preprocess option', () => {
            it('should apply preprocess function to each document', async () => {
                const indexInfo = new IndexInfo({
                    name: 'redisvl-test-data-preprocess',
                    prefix: 'rvl-test-data-preprocess',
                    storageType: StorageType.HASH,
                });
                const hashSchema = new IndexSchema({ index: indexInfo });
                hashSchema.addField({ name: 'id', type: 'tag' });
                hashSchema.addField({ name: 'name', type: 'text' });
                hashSchema.addField({ name: 'email', type: 'text' });

                const mockPipeline = {
                    hSet: vi.fn().mockResolvedValue(1),
                    execAsPipeline: vi.fn().mockResolvedValue([]),
                };
                (mockClient as any).multi = vi.fn().mockReturnValue(mockPipeline);

                const index = new SearchIndex(hashSchema, mockClient);

                const rawData = [
                    { id: '1', name: 'John', email: 'JOHN@EXAMPLE.COM' },
                    { id: '2', name: 'Jane', email: 'JANE@EXAMPLE.COM' },
                ];

                // Preprocess: lowercase email
                await index.load(rawData, {
                    keys: ['user:1', 'user:2'], // Provide explicit full keys with prefix
                    preprocess: async (doc) => ({
                        ...doc,
                        email: (doc.email as string).toLowerCase(),
                    }),
                });

                // Verify hSet was called with preprocessed data
                expect(mockPipeline.hSet).toHaveBeenCalledWith(
                    'user:1',
                    expect.objectContaining({ email: 'john@example.com' })
                );
                expect(mockPipeline.hSet).toHaveBeenCalledWith(
                    'user:2',
                    expect.objectContaining({ email: 'jane@example.com' })
                );
            });

            it('should add computed fields via preprocess', async () => {
                const indexInfo = new IndexInfo({
                    name: 'redisvl-test-computed-fields',
                    prefix: 'rvl-test-computed-fields',
                    storageType: StorageType.HASH,
                });
                const hashSchema = new IndexSchema({ index: indexInfo });
                hashSchema.addField({ name: 'id', type: 'tag' });
                hashSchema.addField({ name: 'firstName', type: 'text' });
                hashSchema.addField({ name: 'lastName', type: 'text' });
                hashSchema.addField({ name: 'fullName', type: 'text' });

                const mockPipeline = {
                    hSet: vi.fn().mockResolvedValue(1),
                    execAsPipeline: vi.fn().mockResolvedValue([]),
                };
                (mockClient as any).multi = vi.fn().mockReturnValue(mockPipeline);

                const index = new SearchIndex(hashSchema, mockClient);

                const rawData = [{ id: '1', firstName: 'John', lastName: 'Doe' }];

                // Preprocess: add fullName field
                await index.load(rawData, {
                    keys: ['user:1'], // Provide explicit full key with prefix
                    preprocess: async (doc) => ({
                        ...doc,
                        fullName: `${doc.firstName} ${doc.lastName}`,
                    }),
                });

                // Verify fullName was added
                expect(mockPipeline.hSet).toHaveBeenCalledWith(
                    'user:1',
                    expect.objectContaining({ fullName: 'John Doe' })
                );
            });

            it('should transform field names via preprocess', async () => {
                const indexInfo = new IndexInfo({
                    name: 'redisvl-test-field-transform',
                    prefix: 'rvl-test-field-transform',
                    storageType: StorageType.HASH,
                });
                const hashSchema = new IndexSchema({ index: indexInfo });
                hashSchema.addField({ name: 'id', type: 'tag' });
                hashSchema.addField({ name: 'name', type: 'text' });
                hashSchema.addField({ name: 'price', type: 'numeric' });

                const mockPipeline = {
                    hSet: vi.fn().mockResolvedValue(1),
                    execAsPipeline: vi.fn().mockResolvedValue([]),
                };
                (mockClient as any).multi = vi.fn().mockReturnValue(mockPipeline);

                const index = new SearchIndex(hashSchema, mockClient);

                const rawData = [{ product_id: '1', title: 'Laptop', price_string: '999.99' }];

                // Preprocess: rename and transform fields
                await index.load(rawData, {
                    keys: ['product:1'], // Provide explicit full key with prefix
                    preprocess: async (doc) => ({
                        id: doc.product_id,
                        name: doc.title,
                        price: parseFloat(doc.price_string as string),
                    }),
                });

                // Verify transformed data
                expect(mockPipeline.hSet).toHaveBeenCalledWith(
                    'product:1',
                    expect.objectContaining({
                        id: '1',
                        name: 'Laptop',
                        price: 999.99,
                    })
                );
            });

            it('should apply preprocess before validation', async () => {
                const indexInfo = new IndexInfo({
                    name: 'redisvl-test-preprocess-before-validation',
                    prefix: 'rvl-test-preprocess-before-validation',
                    storageType: StorageType.HASH,
                });
                const hashSchema = new IndexSchema({ index: indexInfo });
                hashSchema.addField({ name: 'id', type: 'tag' });
                hashSchema.addField({ name: 'age', type: 'numeric' });

                const mockPipeline = {
                    hSet: vi.fn().mockResolvedValue(1),
                    execAsPipeline: vi.fn().mockResolvedValue([]),
                };
                (mockClient as any).multi = vi.fn().mockReturnValue(mockPipeline);

                const index = new SearchIndex(hashSchema, mockClient, true);

                const rawData = [{ id: '1', age: '30' }]; // age is string

                // Preprocess: convert string to number (so validation passes)
                await index.load(rawData, {
                    keys: ['user:1'], // Provide explicit full key with prefix
                    validateOnLoad: true,
                    preprocess: async (doc) => ({
                        ...doc,
                        age: parseInt(doc.age as string),
                    }),
                });

                // Should not throw validation error because preprocess runs first
                expect(mockPipeline.hSet).toHaveBeenCalledWith(
                    'user:1',
                    expect.objectContaining({ age: 30 })
                );
            });

            it('should support async preprocess function', async () => {
                const indexInfo = new IndexInfo({
                    name: 'redisvl-test-async-preprocess',
                    prefix: 'rvl-test-async-preprocess',
                    storageType: StorageType.HASH,
                });
                const hashSchema = new IndexSchema({ index: indexInfo });
                hashSchema.addField({ name: 'id', type: 'tag' });
                hashSchema.addField({ name: 'text', type: 'text' });
                hashSchema.addField({ name: 'processed', type: 'text' });

                const mockPipeline = {
                    hSet: vi.fn().mockResolvedValue(1),
                    execAsPipeline: vi.fn().mockResolvedValue([]),
                };
                (mockClient as any).multi = vi.fn().mockReturnValue(mockPipeline);

                const index = new SearchIndex(hashSchema, mockClient);

                const rawData = [{ id: '1', text: 'hello world' }];

                // Async preprocess: simulate async operation (e.g., API call)
                await index.load(rawData, {
                    keys: ['doc:1'], // Provide explicit full key with prefix
                    preprocess: async (doc) => {
                        // Simulate async operation
                        await new Promise((resolve) => setTimeout(resolve, 10));
                        return {
                            ...doc,
                            processed: (doc.text as string).toUpperCase(),
                        };
                    },
                });

                // Verify async preprocessing worked
                expect(mockPipeline.hSet).toHaveBeenCalledWith(
                    'doc:1',
                    expect.objectContaining({ processed: 'HELLO WORLD' })
                );
            });

            it('should work without preprocess (undefined)', async () => {
                const indexInfo = new IndexInfo({
                    name: 'redisvl-test-no-preprocess',
                    prefix: 'rvl-test-no-preprocess',
                    storageType: StorageType.HASH,
                });
                const hashSchema = new IndexSchema({ index: indexInfo });
                hashSchema.addField({ name: 'id', type: 'tag' });
                hashSchema.addField({ name: 'name', type: 'text' });

                const mockPipeline = {
                    hSet: vi.fn().mockResolvedValue(1),
                    execAsPipeline: vi.fn().mockResolvedValue([]),
                };
                (mockClient as any).multi = vi.fn().mockReturnValue(mockPipeline);

                const index = new SearchIndex(hashSchema, mockClient);

                const rawData = [{ id: '1', name: 'John' }];

                // Load without preprocess
                await index.load(rawData, { keys: ['user:1'] });

                // Data should be unchanged
                expect(mockPipeline.hSet).toHaveBeenCalledWith(
                    'user:1',
                    expect.objectContaining({ id: '1', name: 'John' })
                );
            });

            it('should handle preprocess errors gracefully', async () => {
                const indexInfo = new IndexInfo({
                    name: 'redisvl-test-preprocess-errors',
                    prefix: 'rvl-test-preprocess-errors',
                    storageType: StorageType.HASH,
                });
                const hashSchema = new IndexSchema({ index: indexInfo });
                hashSchema.addField({ name: 'id', type: 'tag' });

                const index = new SearchIndex(hashSchema, mockClient);

                const rawData = [{ id: '1' }];

                // Preprocess that throws error
                await expect(
                    index.load(rawData, {
                        preprocess: async () => {
                            throw new Error('Preprocessing failed');
                        },
                    })
                ).rejects.toThrow('Preprocessing failed');
            });

            it('should apply preprocess to all documents in batch', async () => {
                const indexInfo = new IndexInfo({
                    name: 'redisvl-test-preprocess-batch',
                    prefix: 'rvl-test-preprocess-batch',
                    storageType: StorageType.HASH,
                });
                const hashSchema = new IndexSchema({ index: indexInfo });
                hashSchema.addField({ name: 'id', type: 'tag' });
                hashSchema.addField({ name: 'count', type: 'numeric' });

                const mockPipeline = {
                    hSet: vi.fn().mockResolvedValue(1),
                    execAsPipeline: vi.fn().mockResolvedValue([]),
                };
                (mockClient as any).multi = vi.fn().mockReturnValue(mockPipeline);

                const index = new SearchIndex(hashSchema, mockClient);

                const rawData = [
                    { id: '1', count: 0 },
                    { id: '2', count: 0 },
                    { id: '3', count: 0 },
                ];

                let counter = 0;

                // Preprocess: increment counter for each document
                await index.load(rawData, {
                    keys: ['user:1', 'user:2', 'user:3'], // Provide explicit full keys with prefix
                    preprocess: async (doc) => ({
                        ...doc,
                        count: ++counter,
                    }),
                });

                // Verify all documents were preprocessed
                expect(mockPipeline.hSet).toHaveBeenCalledWith(
                    'user:1',
                    expect.objectContaining({ count: 1 })
                );
                expect(mockPipeline.hSet).toHaveBeenCalledWith(
                    'user:2',
                    expect.objectContaining({ count: 2 })
                );
                expect(mockPipeline.hSet).toHaveBeenCalledWith(
                    'user:3',
                    expect.objectContaining({ count: 3 })
                );
            });
        });
    });

    describe('search()', () => {
        it('should normalize vector scores using the query score alias', async () => {
            const indexInfo = new IndexInfo({
                name: 'redisvl-test-search-normalize',
                prefix: 'rvl-test-search-normalize',
                storageType: StorageType.HASH,
            });
            const vectorSchema = new IndexSchema({ index: indexInfo });
            vectorSchema.addField({ name: 'title', type: 'text' });
            vectorSchema.addField({
                name: 'embedding',
                type: 'vector',
                attrs: {
                    algorithm: 'flat',
                    dims: 4,
                    distanceMetric: 'cosine',
                },
            });

            (mockClient.ft.search as any).mockResolvedValue({
                total: 2,
                documents: [
                    {
                        id: 'doc:1',
                        value: { title: 'exact', similarity: '0' },
                    },
                    {
                        id: 'doc:2',
                        value: { title: 'close', similarity: '0.00611627101898' },
                    },
                ],
            });

            const index = new SearchIndex(vectorSchema, mockClient);
            const query = new VectorQuery({
                vector: [1, 0, 0, 0],
                vectorField: 'embedding',
                numResults: 2,
                scoreAlias: 'similarity',
                returnFields: ['title'],
                normalizeDistance: true,
            });

            const results = await index.search(query);

            expect(mockClient.ft.search).toHaveBeenCalledWith(
                'redisvl-test-search-normalize',
                expect.any(String),
                expect.objectContaining({
                    RETURN: ['title', 'similarity'],
                })
            );
            expect(results.documents[0].score).toBe(1);
            expect(results.documents[1].score).toBeCloseTo(0.99694186449051, 10);
        });

        it('should serialize query vectors using the query datatype', async () => {
            const indexInfo = new IndexInfo({
                name: 'redisvl-test-search-float64',
                prefix: 'rvl-test-search-float64',
                storageType: StorageType.HASH,
            });
            const vectorSchema = new IndexSchema({ index: indexInfo });
            vectorSchema.addField({
                name: 'embedding',
                type: 'vector',
                attrs: {
                    algorithm: 'flat',
                    dims: 3,
                    datatype: VectorDataType.FLOAT64,
                },
            });

            const ftSearch = mockClient.ft.search as MockedFunction<SearchFunction>;
            ftSearch.mockResolvedValue({
                total: 0,
                documents: [],
                warnings: [],
            } as Awaited<ReturnType<SearchFunction>>);

            const index = new SearchIndex(vectorSchema, mockClient);
            await index.search(
                new VectorQuery({
                    vector: [0.1, 0.2, 0.3],
                    vectorField: 'embedding',
                    datatype: VectorDataType.FLOAT64,
                })
            );

            const searchOptions = ftSearch.mock.calls[0][2] as { PARAMS: { vector: Buffer } };
            const vector = searchOptions.PARAMS.vector;

            expect(vector.byteLength).toBe(24);
            expect(vector.readDoubleLE(0)).toBeCloseTo(0.1, 12);
            expect(vector.readDoubleLE(8)).toBeCloseTo(0.2, 12);
            expect(vector.readDoubleLE(16)).toBeCloseTo(0.3, 12);
        });

        it('should pass text query scorer to FT.SEARCH', async () => {
            const ftSearch = mockClient.ft.search as MockedFunction<SearchFunction>;
            ftSearch.mockResolvedValue({
                total: 0,
                documents: [],
                warnings: [],
            } as Awaited<ReturnType<SearchFunction>>);

            const index = new SearchIndex(schema, mockClient);
            await index.search(
                new TextQuery({
                    text: 'hello',
                    textFieldName: 'title',
                    textScorer: 'TFIDF',
                })
            );

            expect(ftSearch).toHaveBeenCalledWith(
                'redisvl-test-index',
                '@title:(hello)',
                expect.objectContaining({
                    SCORER: 'TFIDF',
                })
            );
        });

        it('should pass through warnings from the FT.SEARCH reply', async () => {
            const ftSearch = mockClient.ft.search as MockedFunction<SearchFunction>;
            ftSearch.mockResolvedValue({
                total: 0,
                documents: [],
                warnings: ['Timeout limit was reached'],
            } as Awaited<ReturnType<SearchFunction>>);

            const index = new SearchIndex(schema, mockClient);
            const results = await index.search(
                new TextQuery({ text: 'hello', textFieldName: 'title' })
            );

            expect(results.warnings).toEqual(['Timeout limit was reached']);
        });

        it('should pass chainable query sort fields to FT.SEARCH', async () => {
            const ftSearch = mockClient.ft.search as MockedFunction<SearchFunction>;
            ftSearch.mockResolvedValue({
                total: 0,
                documents: [],
                warnings: [],
            } as Awaited<ReturnType<SearchFunction>>);

            const index = new SearchIndex(schema, mockClient);
            await index.search(new FilterQuery().sortBy('title', { direction: 'DESC' }));

            expect(ftSearch).toHaveBeenCalledWith(
                'redisvl-test-index',
                '*',
                expect.objectContaining({
                    SORTBY: {
                        BY: 'title',
                        DIRECTION: 'DESC',
                    },
                })
            );
        });

        it('should let options.sortBy override query sort fields', async () => {
            const ftSearch = mockClient.ft.search as MockedFunction<SearchFunction>;
            ftSearch.mockResolvedValue({
                total: 0,
                documents: [],
                warnings: [],
            } as Awaited<ReturnType<SearchFunction>>);

            const index = new SearchIndex(schema, mockClient);
            await index.search(new FilterQuery().sortBy('title'), {
                sortBy: 'id',
                sortOrder: 'DESC',
            });

            expect(ftSearch).toHaveBeenCalledWith(
                'redisvl-test-index',
                '*',
                expect.objectContaining({
                    SORTBY: {
                        BY: 'id',
                        DIRECTION: 'DESC',
                    },
                })
            );
        });

        it('should pass options.sortBy as an object when no sort order is supplied', async () => {
            const ftSearch = mockClient.ft.search as MockedFunction<SearchFunction>;
            ftSearch.mockResolvedValue({
                total: 0,
                documents: [],
                warnings: [],
            } as Awaited<ReturnType<SearchFunction>>);

            const index = new SearchIndex(schema, mockClient);
            await index.search(new FilterQuery(), {
                sortBy: 'id',
            });

            expect(ftSearch).toHaveBeenCalledWith(
                'redisvl-test-index',
                '*',
                expect.objectContaining({
                    SORTBY: {
                        BY: 'id',
                    },
                })
            );
        });
    });

    describe('paginate()', () => {
        const buildPage = (ids: string[], total = ids.length) =>
            ({
                total,
                documents: ids.map((id) => ({ id: `rvl-test:${id}`, value: { title: id } })),
                warnings: [],
            }) as Awaited<ReturnType<SearchFunction>>;

        const collectPages = async (pages: AsyncIterable<SearchResult>) => {
            const collected: SearchResult[] = [];
            for await (const page of pages) {
                collected.push(page);
            }
            return collected;
        };

        it('should request consecutive pages until one comes back empty', async () => {
            const ftSearch = mockClient.ft.search as MockedFunction<SearchFunction>;
            ftSearch
                .mockResolvedValueOnce(buildPage(['a', 'b'], 5))
                .mockResolvedValueOnce(buildPage(['c', 'd'], 5))
                .mockResolvedValueOnce(buildPage(['e'], 5))
                .mockResolvedValueOnce(buildPage([], 5));

            const index = new SearchIndex(schema, mockClient);
            const pages = await collectPages(index.paginate(new FilterQuery(), 2));

            expect(pages.map((page) => page.documents.map((doc) => doc.id))).toEqual([
                ['rvl-test:a', 'rvl-test:b'],
                ['rvl-test:c', 'rvl-test:d'],
                ['rvl-test:e'],
            ]);
            expect(ftSearch.mock.calls.map((call) => call[2]?.LIMIT)).toEqual([
                { from: 0, size: 2 },
                { from: 2, size: 2 },
                { from: 4, size: 2 },
                { from: 6, size: 2 },
            ]);
        });

        it('should not yield an empty page when the total is an exact multiple of pageSize', async () => {
            const ftSearch = mockClient.ft.search as MockedFunction<SearchFunction>;
            ftSearch
                .mockResolvedValueOnce(buildPage(['a', 'b'], 4))
                .mockResolvedValueOnce(buildPage(['c', 'd'], 4))
                .mockResolvedValueOnce(buildPage([], 4));

            const index = new SearchIndex(schema, mockClient);
            const pages = await collectPages(index.paginate(new FilterQuery(), 2));

            expect(pages).toHaveLength(2);
            expect(ftSearch).toHaveBeenCalledTimes(3);
        });

        it('should yield nothing when the query matches no documents', async () => {
            const ftSearch = mockClient.ft.search as MockedFunction<SearchFunction>;
            ftSearch.mockResolvedValue(buildPage([], 0));

            const index = new SearchIndex(schema, mockClient);
            const pages = await collectPages(index.paginate(new FilterQuery(), 5));

            expect(pages).toEqual([]);
            expect(ftSearch).toHaveBeenCalledTimes(1);
        });

        it('should yield the total and documents that search() returns', async () => {
            const ftSearch = mockClient.ft.search as MockedFunction<SearchFunction>;
            ftSearch
                .mockResolvedValueOnce(buildPage(['a', 'b'], 7))
                .mockResolvedValueOnce(buildPage([], 7));

            const index = new SearchIndex(schema, mockClient);
            const [page] = await collectPages(index.paginate(new FilterQuery(), 2));

            expect(page.total).toBe(7);
            expect(page.documents).toEqual([
                { id: 'rvl-test:a', value: { title: 'a' }, score: undefined },
                { id: 'rvl-test:b', value: { title: 'b' }, score: undefined },
            ]);
        });

        it('should use a pageSize of 30 when none is given', async () => {
            const ftSearch = mockClient.ft.search as MockedFunction<SearchFunction>;
            ftSearch.mockResolvedValue(buildPage([], 0));

            const index = new SearchIndex(schema, mockClient);
            await collectPages(index.paginate(new FilterQuery()));

            expect(ftSearch.mock.calls[0][2]?.LIMIT).toEqual({ from: 0, size: 30 });
        });

        it('should start at offset 0 whatever paging the query already has', async () => {
            const ftSearch = mockClient.ft.search as MockedFunction<SearchFunction>;
            ftSearch.mockResolvedValue(buildPage([], 0));

            const index = new SearchIndex(schema, mockClient);
            await collectPages(index.paginate(new FilterQuery({ offset: 50, limit: 5 }), 10));

            expect(ftSearch.mock.calls[0][2]?.LIMIT).toEqual({ from: 0, size: 10 });
        });

        it('should leave the paging of the last request on the query it was given', async () => {
            const ftSearch = mockClient.ft.search as MockedFunction<SearchFunction>;
            ftSearch
                .mockResolvedValueOnce(buildPage(['a', 'b'], 2))
                .mockResolvedValueOnce(buildPage([], 2));

            const index = new SearchIndex(schema, mockClient);
            const query = new FilterQuery();
            await collectPages(index.paginate(query, 2));

            expect(query.offset).toBe(2);
            expect(query.limit).toBe(2);
        });

        it('should keep the sort of the query on every page', async () => {
            const ftSearch = mockClient.ft.search as MockedFunction<SearchFunction>;
            ftSearch
                .mockResolvedValueOnce(buildPage(['a', 'b'], 2))
                .mockResolvedValueOnce(buildPage([], 2));

            const index = new SearchIndex(schema, mockClient);
            await collectPages(index.paginate(new FilterQuery().sortBy('title'), 2));

            for (const call of ftSearch.mock.calls) {
                expect(call[2]).toEqual(
                    expect.objectContaining({
                        SORTBY: expect.objectContaining({ BY: 'title' }),
                    })
                );
            }
        });

        it('should stop requesting pages when the caller leaves the loop', async () => {
            const ftSearch = mockClient.ft.search as MockedFunction<SearchFunction>;
            ftSearch.mockResolvedValue(buildPage(['a', 'b'], 100));

            const index = new SearchIndex(schema, mockClient);
            for await (const page of index.paginate(new FilterQuery(), 2)) {
                expect(page.documents).toHaveLength(2);
                break;
            }

            expect(ftSearch).toHaveBeenCalledTimes(1);
        });

        it('should reject with RedisVLError when a page fails, after yielding the earlier pages', async () => {
            const ftSearch = mockClient.ft.search as MockedFunction<SearchFunction>;
            ftSearch
                .mockResolvedValueOnce(buildPage(['a', 'b'], 4))
                .mockRejectedValueOnce(new Error('connection lost'));

            const index = new SearchIndex(schema, mockClient);
            const pages: SearchResult[] = [];
            const iterating = (async () => {
                for await (const page of index.paginate(new FilterQuery(), 2)) {
                    pages.push(page);
                }
            })();

            await expect(iterating).rejects.toThrow(RedisVLError);
            await expect(iterating).rejects.toThrow(/connection lost/);
            expect(pages).toHaveLength(1);
        });

        it.each([0, -1, 1.5, NaN, Infinity])(
            'should reject pageSize %s before querying Redis',
            async (pageSize) => {
                const ftSearch = mockClient.ft.search as MockedFunction<SearchFunction>;
                const index = new SearchIndex(schema, mockClient);

                const iterating = collectPages(index.paginate(new FilterQuery(), pageSize));

                await expect(iterating).rejects.toThrow(RedisVLError);
                await expect(iterating).rejects.toThrow(/pageSize must be a positive integer/);
                expect(ftSearch).not.toHaveBeenCalled();
            }
        );

        it('should reject a CountQuery before querying Redis', async () => {
            const ftSearch = mockClient.ft.search as MockedFunction<SearchFunction>;
            const index = new SearchIndex(schema, mockClient);

            const iterating = collectPages(index.paginate(new CountQuery(), 10));

            await expect(iterating).rejects.toThrow(RedisVLError);
            await expect(iterating).rejects.toThrow(/does not support CountQuery/);
            expect(ftSearch).not.toHaveBeenCalled();
        });
    });

    describe('aggregate', () => {
        type AggregateFunction = RedisClientType['ft']['aggregate'];
        type AggregateReply = Awaited<ReturnType<AggregateFunction>>;

        it('preserves array values from TOLIST instead of stringifying them', async () => {
            const ftAggregate = mockClient.ft.aggregate as MockedFunction<AggregateFunction>;
            ftAggregate.mockResolvedValue({
                total: 1,
                results: [
                    {
                        brand: 'acme',
                        skus: ['a', 'b', 'c'],
                        revenue: 1625,
                    },
                ],
            } as unknown as AggregateReply);

            const index = new SearchIndex(schema, mockClient);
            const { results } = await index.aggregate(
                new AggregationQuery().groupBy('brand', [
                    Reducers.toList('sku', 'skus'),
                    Reducers.sum('price', 'revenue'),
                ])
            );

            expect(results).toHaveLength(1);
            expect(results[0].brand).toBe('acme');
            expect(results[0].skus).toEqual(['a', 'b', 'c']);
            expect(results[0].revenue).toBe('1625');
        });

        it('handles Map-shaped rows (RESP3 / MAP type-mapping)', async () => {
            const ftAggregate = mockClient.ft.aggregate as MockedFunction<AggregateFunction>;
            const row = new Map<string, unknown>([
                ['brand', 'omega'],
                ['skus', ['x', 'y']],
                ['total', 4],
            ]);
            ftAggregate.mockResolvedValue({
                total: 1,
                results: [row],
            } as unknown as AggregateReply);

            const index = new SearchIndex(schema, mockClient);
            const { results } = await index.aggregate(
                new AggregationQuery().groupBy('brand', Reducers.toList('sku', 'skus'))
            );

            expect(results[0].skus).toEqual(['x', 'y']);
            expect(results[0].total).toBe('4');
        });

        it('forwards GROUPBY 0 (no properties) to ft.aggregate for global reducers', async () => {
            const ftAggregate = mockClient.ft.aggregate as MockedFunction<AggregateFunction>;
            ftAggregate.mockResolvedValue({
                total: 1,
                results: [{ avg_price: '275' }],
            } as unknown as AggregateReply);

            const index = new SearchIndex(schema, mockClient);
            const { results } = await index.aggregate(
                new AggregationQuery().groupBy([], Reducers.avg('price', 'avg_price'))
            );

            expect(results[0].avg_price).toBe('275');
            const [, , options] = ftAggregate.mock.calls[0];
            const step = (options!.STEPS as unknown as Array<Record<string, unknown>>)[0];
            expect('properties' in step).toBe(false);
            expect(step.type).toBe('GROUPBY');
        });
    });
});
