/**
 * @module Search Index
 * Main search index class for managing Redis search indexes.
 */

import type { RediSearchSchema } from '@redis/search';
import type { RedisClientType, RedisClusterType } from 'redis';
import type { AnyRedisClient } from '../redis/client-types.js';
import { IndexSchema } from '../schema/schema.js';
import { buildRedisVLSchemaFromRedisIndexInfo } from '../redis/index-info-parser.js';
import { BaseStorage, HashStorage, JsonStorage } from '../storage/index.js';
import { RedisVLError, SchemaValidationError } from '../errors.js';
import type {
    BaseQuery,
    SearchResult,
    SearchDocument,
    QueryOptions,
    HybridSearchResult,
} from '../query/search/base.js';
import { VectorQuery } from '../query/search/vector.js';
import { VectorRangeQuery } from '../query/search/range.js';
import { CountQuery } from '../query/search/count.js';
import { HybridQuery } from '../query/hybrid.js';
import type { AggregationQuery } from '../query/aggregate/aggregation.js';
import { DISTANCE_NORMALIZERS } from '../utils/distance.js';
import type { VectorFieldAttrs } from '../schema/fields.js';

const MISSING_INDEX_ERROR_FRAGMENTS = [
    'unknown index name',
    'no such index',
    'search_index_not_found',
    'index not found',
];

function isMissingIndexError(error: unknown): boolean {
    const message = (error instanceof Error ? error.message : String(error)).toLowerCase();
    return MISSING_INDEX_ERROR_FRAGMENTS.some((fragment) => message.includes(fragment));
}

/** Number of keys sent to Redis in one round trip by `dropKeys()`, `expireKeys()` and `clear()`. */
const KEY_BATCH_SIZE = 500;

/**
 * Options for creating an index.
 */
export interface CreateIndexOptions {
    /**
     * Whether to overwrite the index if it already exists.
     * @default false
     */
    overwrite?: boolean;

    /**
     * Whether to drop all keys associated with the index when overwriting.
     * Only applies when overwrite is true.
     * @default false
     */
    drop?: boolean;
}

/**
 * Options for deleting an index.
 */
export interface DeleteIndexOptions {
    /**
     * Whether to drop all keys associated with the index.
     * @default false
     */
    drop?: boolean;
}

/**
 * Options for loading data into an index.
 */
export interface LoadOptions {
    /**
     * Field name to use as the document ID.
     * If provided, the value of this field will be used as the key.
     * If not provided, keys will be auto-generated.
     */
    idField?: string;

    /**
     * Explicit keys to use for the documents.
     * Must match the length of the data array.
     */
    keys?: string[];

    /**
     * Time-to-live in seconds for the documents.
     * If provided, documents will expire after this duration.
     */
    ttl?: number;

    /**
     * Number of objects to write in a single Redis pipeline execution.
     * @default 200
     */
    batchSize?: number;

    /**
     * Preprocessing function to transform documents before loading.
     * The function receives a document and returns a Promise of the transformed document.
     *
     * @example
     * ```typescript
     * // Simple transformation
     * await index.load(data, {
     *   preprocess: async (doc) => ({ ...doc, timestamp: Date.now() })
     * });
     *
     * // generating embeddings
     * await index.load(data, {
     *   preprocess: async (doc) => ({
     *     ...doc,
     *     embedding: await vectorizer.embed(doc.text)
     *   })
     * });
     * ```
     */
    preprocess?: (doc: Record<string, unknown>) => Promise<Record<string, unknown>>;

    /**
     * Whether to validate documents against schema before loading.
     * @default false
     */
    validateOnLoad?: boolean;
}

/**
 * SearchIndex class for managing Redis vector search indices.
 *
 * This class provides methods to create, manage, and query Redis search indices.
 * Users create their own Redis client and pass it to the constructor.
 *
 * @example
 * ```typescript
 * import { createClient } from 'redis';
 * import { SearchIndex, IndexSchema, StorageType } from 'redis-vl';
 *
 * const client = createClient();
 * await client.connect();
 *
 * const schema = new IndexSchema({
 *   index: { name: 'my-index', prefix: 'doc', storageType: StorageType.HASH }
 * });
 * schema.addField({ name: 'title', type: 'text' });
 *
 * const searchIndex = new SearchIndex(schema, client);
 * await searchIndex.create();
 * ```
 */
export class SearchIndex {
    /**
     * The index schema defining the structure and fields.
     */
    public readonly schema: IndexSchema;

    /**
     * The Redis client instance.
     */
    private readonly client: RedisClientType | RedisClusterType;

    /**
     * Internal storage handler for data operations.
     */
    private readonly storage: BaseStorage;

    /**
     * Whether to validate documents against schema when loading.
     * Can be overridden per load() call.
     */
    private readonly validateOnLoad: boolean;

    /**
     * Create a new SearchIndex instance.
     *
     * @param schema - The index schema
     * @param client - Redis client instance (created by user)
     * @param validateOnLoad - Whether to validate documents on load (default: false)
     * @throws {Error} If schema is not a valid IndexSchema instance
     * @throws {Error} If client is not provided
     */
    constructor(schema: IndexSchema, client: AnyRedisClient, validateOnLoad = false) {
        if (!(schema instanceof IndexSchema)) {
            throw new RedisVLError('Must provide a valid IndexSchema object');
        }

        if (!client) {
            throw new RedisVLError('Must provide a valid Redis client');
        }

        this.schema = schema;
        // Narrow the publicly-accepted wide client surface to the shape
        // this library is implemented against. See client-types.ts.
        this.client = client as RedisClientType | RedisClusterType;
        this.validateOnLoad = validateOnLoad;

        // Initialize appropriate storage based on storage type
        const isJson = this.schema.index.storageType.toLowerCase() === 'json';
        this.storage = isJson ? new JsonStorage(schema) : new HashStorage(schema);
    }

    /**
     * Load an existing index from Redis by name.
     *
     * This method fetches the index metadata using FT.INFO and reconstructs
     * the IndexSchema from the stored information.
     *
     * @param name - Name of the existing index in Redis
     * @param client - Redis client instance
     * @param validateOnLoad - Whether to validate documents on load (default: false)
     * @returns SearchIndex instance with reconstructed schema
     * @throws {RedisVLError} If index doesn't exist or cannot be loaded
     *
     * @example
     * ```typescript
     * // Load an existing index
     * const index = await SearchIndex.fromExisting('my-index', client);
     *
     * // Use the loaded index
     * const docs = await index.fetchMany(['key1', 'key2']);
     * ```
     */
    static async fromExisting(
        name: string,
        client: AnyRedisClient,
        validateOnLoad = false
    ): Promise<SearchIndex> {
        const ftClient = client as RedisClientType | RedisClusterType;
        let info: Awaited<ReturnType<(RedisClientType | RedisClusterType)['ft']['info']>>;
        try {
            info = await ftClient.ft.info(name);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            throw new RedisVLError(`Failed to load index '${name}' via FT.INFO: ${message}`, {
                cause: error,
            });
        }

        // Convert to IndexSchema
        // The parser accepts the raw return type from client.ft.info()
        const schema = buildRedisVLSchemaFromRedisIndexInfo(info);

        // Create SearchIndex with reconstructed schema
        return new SearchIndex(schema, client, validateOnLoad);
    }

    /**
     * Get the index name from the schema.
     */
    get name(): string {
        return this.schema.index.name;
    }

    /**
     * Convert schema fields to Redis field schema format.
     * Each field class knows how to convert itself via the toRedisField() method.
     * @private
     */
    private convertFieldsToRedisSchema(): RediSearchSchema {
        const redisSchema: RediSearchSchema = {};
        const isJson = this.schema.index.storageType.toLowerCase() === 'json';

        for (const field of Object.values(this.schema.fields)) {
            // Determine the field key for Redis schema
            let key: string;
            if (isJson) {
                // For JSON storage, use the path (which should already have $. prefix)
                key = field.path || field.name;
                // Safety check: ensure path starts with $.
                if (!key.startsWith('$.')) {
                    key = `$.${key}`;
                }
            } else {
                // For HASH storage, use the field name directly
                key = field.name;
            }

            // Converts each field to Redis format
            redisSchema[key] = field.toRedisField(isJson);
        }

        return redisSchema;
    }

    private getVectorScoreAlias(query: BaseQuery): string | null {
        if (query instanceof VectorQuery || query instanceof VectorRangeQuery) {
            return query.scoreAlias;
        }
        return null;
    }

    private getVectorDistanceNormalizer(query: BaseQuery): ((distance: number) => number) | null {
        if (!(query instanceof VectorQuery) && !(query instanceof VectorRangeQuery)) {
            return null;
        }
        if (!query.normalizeDistance) {
            return null;
        }

        const vectorField = this.schema.fields[query.vectorField];
        const metricFromSchema =
            vectorField?.type === 'vector'
                ? (vectorField.attrs as VectorFieldAttrs).distanceMetric
                : undefined;
        const distanceMetric = (metricFromSchema ?? query.distanceMetric ?? 'COSINE').toUpperCase();

        return DISTANCE_NORMALIZERS[distanceMetric] || null;
    }

    /**
     * Create the index in Redis.
     *
     * @param options - Creation options
     * @throws {Error} If no fields are defined for the index
     * @throws {RedisVLError} If checking whether the index already exists fails
     * @returns The result from Redis FT.CREATE command
     */
    async create(options: CreateIndexOptions = {}) {
        const { overwrite = false, drop = false } = options;

        // Check that fields are defined
        const fields = Object.values(this.schema.fields);
        if (fields.length === 0) {
            throw new SchemaValidationError('No fields defined for index');
        }

        // Check if index already exists
        if (await this.exists()) {
            if (!overwrite) {
                // Index exists and we're not overwriting - do nothing
                return;
            }
            // Delete existing index
            await this.delete({ drop });
        }

        // Create the index using Redis FT.CREATE
        const fieldSchema = this.convertFieldsToRedisSchema();
        const { stopwords } = this.schema.index;

        return this.client.ft.create(this.name, fieldSchema, {
            ON: this.schema.index.storageType.toUpperCase() as 'HASH' | 'JSON',
            PREFIX: this.schema.index.prefix,
            ...(stopwords !== undefined && { STOPWORDS: stopwords }),
        });
    }

    /**
     * Check if the index exists in Redis.
     *
     * @returns True if the index exists, false if Redis reports it as missing
     * @throws {RedisVLError} If the check fails for any other reason, such as a connection
     * failure or insufficient permissions. The original error is available as `cause`.
     */
    async exists(): Promise<boolean> {
        try {
            await this.client.ft.info(this.name);
            return true;
        } catch (error) {
            if (isMissingIndexError(error)) {
                return false;
            }
            throw new RedisVLError(
                `Failed to check whether index '${this.name}' exists: ${error instanceof Error ? error.message : String(error)}`,
                { cause: error instanceof Error ? error : undefined }
            );
        }
    }

    /**
     * List the names of all search indices in the Redis database.
     *
     * @param client - Redis client instance
     * @returns Names of every search index in the database
     *
     * @example
     * ```typescript
     * const names = await SearchIndex.listAll(client);
     * // Next, you can load one of the existing index:
     * const index = await SearchIndex.fromExisting(names[0], client);
     * ```
     */
    static async listAll(client: AnyRedisClient) {
        const ftClient = client as RedisClientType | RedisClusterType;
        try {
            return await ftClient.ft._list();
        } catch (error) {
            throw new RedisVLError(
                `Failed to list indices: ${error instanceof Error ? error.message : String(error)}`,
                { cause: error instanceof Error ? error : undefined }
            );
        }
    }

    /**
     * Delete the index from Redis.
     *
     * @param options - Deletion options
     * @returns The result from Redis FT.DROPINDEX command
     */
    async delete(options: DeleteIndexOptions = {}) {
        const { drop = false } = options;

        if (drop) {
            // Drop index and associated data
            return this.client.ft.dropIndex(this.name, { DD: true });
        } else {
            // Drop index only, keep data
            return this.client.ft.dropIndex(this.name);
        }
    }

    /**
     * Get information about the index.
     *
     * @returns Index information from Redis
     */
    async info() {
        return this.client.ft.info(this.name);
    }

    /**
     * Load documents into the index.
     *
     * This method handles:
     * - Auto-generating keys using ULID if no idField or keys provided
     * - Extracting IDs from documents using idField
     * - Using explicit keys if provided
     * - Preprocessing documents before storage
     * - Setting TTL on documents
     * - Supporting both HASH and JSON storage types
     * - Batching operations using Redis pipelining for performance
     * - Optional schema validation
     *
     * @param data - Array of documents to load
     * @param options - Load options
     * @returns Array of keys that were loaded
     * @throws {Error} If keys length doesn't match data length
     * @throws {Error} If idField is not found in a document
     * @throws {SchemaValidationError} If validation fails when validateOnLoad is enabled
     * @throws {SchemaValidationError} If a vector field holds a Buffer on a JSON index
     * @throws {RedisVLError} If there's an error loading data to Redis
     *
     * @example
     * ```typescript
     * // Auto-generate keys
     * const keys = await index.load([
     *   { title: 'Doc 1', score: 100 },
     *   { title: 'Doc 2', score: 200 }
     * ]);
     *
     * // Use idField
     * const keys = await index.load(
     *   [{ id: 'user1', name: 'John' }],
     *   { idField: 'id' }
     * );
     *
     * // Use explicit keys
     * const keys = await index.load(
     *   [{ name: 'John' }],
     *   { keys: ['user:1'] }
     * );
     *
     * // With preprocessing, TTL, and validation
     * const keys = await index.load(
     *   [{ name: 'John' }],
     *   {
     *     ttl: 3600,
     *     batchSize: 100,
     *     validateOnLoad: true,
     *     preprocess: (doc) => ({ ...doc, timestamp: Date.now() })
     *   }
     * );
     * ```
     */
    async load(data: Record<string, unknown>[], options: LoadOptions = {}): Promise<string[]> {
        // Use instance-level validateOnLoad setting if not overridden in options
        const validateOnLoad = options.validateOnLoad ?? this.validateOnLoad;

        try {
            return await this.storage.write(this.client, data, { ...options, validateOnLoad });
        } catch (error) {
            if (error instanceof SchemaValidationError) {
                // Re-throw validation errors as-is with detailed information
                throw error;
            }
            // Wrap other errors as general RedisVL errors
            throw new RedisVLError(
                `Failed to load data: ${error instanceof Error ? error.message : String(error)}`,
                { cause: error instanceof Error ? error : undefined }
            );
        }
    }

    /**
     * Fetch a single document by key.
     *
     * @param key - The document key (without prefix)
     * @returns The document or null if not found
     *
     * @example
     * ```typescript
     * const doc = await index.fetch('123');
     */
    async fetch(key: string): Promise<Record<string, unknown> | null> {
        try {
            // Normalize prefix (use first prefix if array)
            const prefix = Array.isArray(this.schema.index.prefix)
                ? this.schema.index.prefix[0]
                : this.schema.index.prefix;

            // Build full key with prefix and separator
            // Normalize prefix by removing trailing separator to avoid double separators (e.g. ::)
            const normalizedPrefix = prefix.endsWith(this.schema.index.keySeparator)
                ? prefix.slice(0, -this.schema.index.keySeparator.length)
                : prefix;
            const fullKey = normalizedPrefix
                ? `${normalizedPrefix}${this.schema.index.keySeparator}${key}`
                : key;

            // Fetch using storage layer
            const results = await this.storage.get(this.client, [fullKey]);

            // Return first result (or null)
            return results[0];
        } catch (error) {
            throw new RedisVLError(
                `Failed to fetch document: ${error instanceof Error ? error.message : String(error)}`,
                { cause: error instanceof Error ? error : undefined }
            );
        }
    }

    /**
     * Fetch multiple documents by keys.
     * Uses pipelining for efficient batch retrieval.
     *
     * @param keys - Array of document keys (without prefix)
     * @param batchSize - Number of commands per pipeline batch (default: 200). Must be greater than 0.
     * @returns Array of documents (null for missing keys)
     * @throws {RedisVLError} If batchSize is not greater than 0, or reading from Redis fails
     *
     * @example
     * ```typescript
     * const docs = await index.fetchMany(['123', '456', '789']);
     */
    async fetchMany(keys: string[], batchSize = 200): Promise<(Record<string, unknown> | null)[]> {
        try {
            // Normalize prefix (use first prefix if array)
            const prefix = Array.isArray(this.schema.index.prefix)
                ? this.schema.index.prefix[0]
                : this.schema.index.prefix;

            // Build full keys with prefix and separator
            // Normalize prefix by removing trailing separator to avoid double separators (e.g. ::)
            const normalizedPrefix = prefix.endsWith(this.schema.index.keySeparator)
                ? prefix.slice(0, -this.schema.index.keySeparator.length)
                : prefix;
            const fullKeys = normalizedPrefix
                ? keys.map((key) => `${normalizedPrefix}${this.schema.index.keySeparator}${key}`)
                : keys;

            // Fetch using storage layer with pipelining
            return await this.storage.get(this.client, fullKeys, batchSize);
        } catch (error) {
            throw new RedisVLError(
                `Failed to fetch documents: ${error instanceof Error ? error.message : String(error)}`,
                { cause: error instanceof Error ? error : undefined }
            );
        }
    }

    /**
     * Delete documents from Redis by key. The index itself is left in place.
     *
     * Takes full Redis keys, such as the ones `load()` returns or the `id` on
     * each search result. This differs from `fetch()` and `fetchMany()`, which
     * take ids without the prefix.
     *
     * Uses `UNLINK`, so Redis frees the memory in the background and a large
     * delete does not pause the server. On a cluster the keys are unlinked one
     * at a time, because keys in different slots cannot share one command.
     *
     * @param keys - A full Redis key, or an array of them
     * @returns How many keys were deleted. Keys that do not exist are not counted.
     * @throws {RedisVLError} If Redis fails to delete the keys
     *
     * @example
     * ```typescript
     * const keys = await index.load([{ title: 'Doc 1' }, { title: 'Doc 2' }]);
     * const deleted = await index.dropKeys(keys[0]); // 1
     * ```
     */
    async dropKeys(keys: string | string[]): Promise<number> {
        try {
            return await this.unlinkKeys(Array.isArray(keys) ? keys : [keys]);
        } catch (error) {
            throw new RedisVLError(
                `Failed to drop keys: ${error instanceof Error ? error.message : String(error)}`,
                { cause: error instanceof Error ? error : undefined }
            );
        }
    }

    /**
     * Unlink keys in chunks of {@link KEY_BATCH_SIZE} and add up how many were deleted.
     */
    private async unlinkKeys(keys: string[]): Promise<number> {
        const isCluster = 'masters' in this.client;
        let deleted = 0;

        for (let i = 0; i < keys.length; i += KEY_BATCH_SIZE) {
            const chunk = keys.slice(i, i + KEY_BATCH_SIZE);

            if (isCluster) {
                const counts = await Promise.all(chunk.map((key) => this.client.unlink(key)));
                deleted += counts.reduce((sum, count) => sum + count, 0);
            } else {
                deleted += await this.client.unlink(chunk);
            }
        }

        return deleted;
    }

    /**
     * Make documents expire: Redis deletes each key `ttl` seconds from now.
     *
     * Takes full Redis keys, like `dropKeys()`.
     *
     * @param keys - A full Redis key, or an array of them
     * @param ttl - Seconds until the keys expire. Must be a positive integer, because
     *   Redis deletes a key straight away when it is given a TTL of 0 or less.
     * @returns How many keys had the TTL set. Keys that do not exist are not counted.
     * @throws {RedisVLError} If ttl is not a positive integer, or Redis fails to set the expiry
     *
     * @example
     * ```typescript
     * const keys = await index.load([{ title: 'Doc 1' }, { title: 'Doc 2' }]);
     * const updated = await index.expireKeys(keys, 3600); // 2
     * ```
     */
    async expireKeys(keys: string | string[], ttl: number): Promise<number> {
        if (!Number.isInteger(ttl) || ttl <= 0) {
            throw new RedisVLError(`ttl must be a positive integer number of seconds, got ${ttl}`);
        }

        const keyList = Array.isArray(keys) ? keys : [keys];

        try {
            let updated = 0;

            for (let i = 0; i < keyList.length; i += KEY_BATCH_SIZE) {
                const chunk = keyList.slice(i, i + KEY_BATCH_SIZE);
                const replies = await Promise.all(chunk.map((key) => this.client.expire(key, ttl)));
                updated += replies.reduce((sum, reply) => sum + reply, 0);
            }

            return updated;
        } catch (error) {
            throw new RedisVLError(
                `Failed to set expiry on keys: ${error instanceof Error ? error.message : String(error)}`,
                { cause: error instanceof Error ? error : undefined }
            );
        }
    }

    /**
     * Delete every document in the index, keeping the index itself in place.
     *
     * Asks the index for its documents, deletes them in batches with `UNLINK` (see
     * `dropKeys()`), and repeats until the index is empty. Only documents the
     * index can see are deleted. A key under the prefix that the index does not
     * hold, such as a plain string or a document that failed to index, is left alone.
     * A document still being indexed may need a second `clear()`.
     *
     * @returns How many keys were deleted
     * @throws {RedisVLError} If the index does not exist, or Redis fails to search or delete
     *
     * @example
     * ```typescript
     * const deleted = await index.clear();
     * console.log(`Deleted ${deleted} documents`);
     * ```
     */
    async clear(): Promise<number> {
        try {
            let deleted = 0;
            let keys = await this.listIndexedKeys();

            while (keys.length > 0) {
                const unlinked = await this.unlinkKeys(keys);
                if (unlinked === 0) {
                    // The index keeps listing keys Redis cannot delete; stop instead of looping forever
                    break;
                }
                deleted += unlinked;
                keys = await this.listIndexedKeys();
            }

            return deleted;
        } catch (error) {
            throw new RedisVLError(
                `Failed to clear index '${this.name}': ${error instanceof Error ? error.message : String(error)}`,
                { cause: error instanceof Error ? error : undefined }
            );
        }
    }

    /**
     * Get up to {@link KEY_BATCH_SIZE} keys of documents the index currently holds.
     */
    private async listIndexedKeys(): Promise<string[]> {
        // RETURN 0 asks Redis for the ids only, without the documents' fields
        const { documents } = await this.client.ft.search(this.name, '*', {
            RETURN: [],
            LIMIT: { from: 0, size: KEY_BATCH_SIZE },
            DIALECT: 2,
        });

        return documents.map((doc) => doc.id);
    }

    /**
     * Execute a search query against the index
     *
     * @param query - Query object (VectorQuery, FilterQuery, etc.)
     * @param options - Optional query execution options. If both query-level
     *   `query.sortBy(...)` and `options.sortBy` are supplied, `options.sortBy`
     *   takes precedence.
     * @returns Search results with documents and scores
     *
     * @example
     * ```typescript
     * import { VectorQuery } from 'redis-vl';
     *
     * // Vector similarity search
     * const query = new VectorQuery({
     *   vector: embedding,
     *   vectorField: 'embedding',
     *   topK: 10,
     *   returnFields: ['title', 'content']
     * });
     *
     * const results = await index.search(query);
     * console.log(`Found ${results.total} results`);
     *
     * results.documents.forEach((doc) => {
     *   console.log(`${doc.value.title} (score: ${doc.score})`);
     * });
     * ```
     *
     * @example
     * ```typescript
     * // Vector search with metadata filtering
     * const query = new VectorQuery({
     *   vector: embedding,
     *   vectorField: 'embedding',
     *   filter: '@category:{electronics}',
     *   topK: 5
     * });
     *
     * const results = await index.search(query);
     * ```
     */
    async search<T = Record<string, unknown>>(
        query: BaseQuery,
        options?: QueryOptions
    ): Promise<SearchResult<T>> {
        try {
            const queryString = query.buildQuery();
            const params = query.buildParams();
            const scoreAlias = this.getVectorScoreAlias(query);
            const normalizer = this.getVectorDistanceNormalizer(query);

            // Build FT.SEARCH options. Only include PARAMS when the query
            // actually produced parameter pairs — Redis rejects an empty
            // PARAMS clause with "Parameters must be specified in PARAM VALUE
            // pairs", which broke filter-only / text / count queries.
            const searchOptions: Record<string, unknown> = {
                DIALECT: options?.dialect ?? 2, // DIALECT 2 required for KNN
            };
            if (Object.keys(params).length > 0) {
                searchOptions.PARAMS = params;
            }

            // Add RETURN fields if specified
            // For VectorQuery, always include the score field (vector_distance by default)
            if (query.returnFields && query.returnFields.length > 0) {
                const returnFields = [...query.returnFields];
                if (scoreAlias && !returnFields.includes(scoreAlias)) {
                    returnFields.push(scoreAlias);
                }
                searchOptions.RETURN = returnFields;
            }

            // Add pagination
            if (query.limit !== undefined || query.offset !== undefined) {
                const offset = query.offset ?? 0;
                const limit = query.limit ?? 10;
                searchOptions.LIMIT = { from: offset, size: limit };
            }

            // Add sorting if specified on the query.
            const [sortField] = query.sortFields;
            if (sortField) {
                searchOptions.SORTBY = {
                    BY: sortField.field,
                    DIRECTION: sortField.direction,
                };
            }

            // Execution options override query-level sorting.
            if (options?.sortBy) {
                searchOptions.SORTBY = {
                    BY: options.sortBy,
                    ...(options.sortOrder ? { DIRECTION: options.sortOrder } : {}),
                };
            }

            // CountQuery (and any other consumer) can opt into NOCONTENT to
            // skip payload retrieval — Redis only returns the total + ids.
            if (query.noContent) {
                searchOptions.NOCONTENT = true;
            }

            if (query.textScorer) {
                searchOptions.SCORER = query.textScorer;
            }

            // Execute search
            const response = await this.client.ft.search(
                this.schema.index.name,
                queryString,
                searchOptions
            );

            // Transform response to SearchResult format
            const documents: SearchDocument<T>[] = response.documents.map((doc) => {
                const value = doc.value as Record<string, unknown>;
                const scoreValue = scoreAlias ? value[scoreAlias] : undefined;
                let score =
                    typeof scoreValue === 'string'
                        ? parseFloat(scoreValue)
                        : (scoreValue as number | undefined);

                // Apply normalization if needed
                if (score !== undefined && normalizer) {
                    score = normalizer(score);
                }

                return {
                    id: doc.id,
                    value: value as T,
                    score,
                };
            });

            return {
                total: response.total,
                documents,
                warnings: response.warnings,
            };
        } catch (error) {
            throw new RedisVLError(
                `Failed to execute search query: ${error instanceof Error ? error.message : String(error)}`,
                { cause: error instanceof Error ? error : undefined }
            );
        }
    }

    /**
     * Run a query one page at a time, for result sets too large to fetch in one call.
     *
     * Each loop gives you the next page, and the loop ends when no results are left.
     * The last page can have fewer than `pageSize` documents.
     *
     * Things to know:
     * - It changes the `offset` and `limit` of the query you pass in. Use a new query
     *   for any other search afterwards.
     * - Sort the query on a field with unique values, such as `id`, so pages don't
     *   repeat or skip documents.
     * - A `VectorQuery` returns at most `numResults` documents in total. Raise
     *   `numResults` to get more pages.
     * - Redis stops paging past 1,000,000 results by default (the
     *   `search-max-search-results` setting).
     *
     * @param query - The query to run. A `CountQuery` is rejected, as it never returns documents.
     * @param pageSize - Number of documents per page (default: 30). Must be a positive integer.
     * @yields One `SearchResult` per page, never with an empty `documents` array
     * @throws {RedisVLError} If pageSize is not a positive integer, the query is a
     *   `CountQuery`, or Redis fails to run the search. The error is thrown when the
     *   loop starts, not when you call `paginate()`.
     *
     * @example
     * ```typescript
     * const query = new FilterQuery({ filter: Tag('brand').eq('nike') }).sortBy('id');
     *
     * for await (const page of index.paginate(query, 100)) {
     *   for (const doc of page.documents) {
     *     console.log(doc.id, doc.value);
     *   }
     * }
     * ```
     */
    async *paginate<T = Record<string, unknown>>(
        query: BaseQuery,
        pageSize = 30
    ): AsyncGenerator<SearchResult<T>, void, undefined> {
        if (!Number.isInteger(pageSize) || pageSize <= 0) {
            throw new RedisVLError(`pageSize must be a positive integer, got ${pageSize}`);
        }
        if (query instanceof CountQuery) {
            throw new RedisVLError(
                'paginate() does not support CountQuery, because it never returns documents. Use search() and read the total instead'
            );
        }

        for (let offset = 0; ; offset += pageSize) {
            query.paging(offset, pageSize);
            const page = await this.search<T>(query);
            if (page.documents.length === 0) {
                return;
            }
            yield page;
        }
    }

    /**
     * Execute a hybrid (text + vector) search via Redis' built-in `FT.HYBRID`
     * command. Score fusion happens server-side — no client-side fusion.
     *
     * Requires Redis Open Source 8.4.0+ on the server (FT.HYBRID was
     * introduced in that release).
     *
     * @experimental Built on `client.ft.hybrid()` which `@redis/search` flags
     * experimental. The reply shape may shift between minor releases.
     *
     * @example
     * ```typescript
     * import { HybridQuery } from 'redis-vl';
     *
     * const q = new HybridQuery({
     *   text: 'machine learning',
     *   textFieldName: 'description',
     *   vector: embedding,
     *   vectorField: 'embedding',
     *   combine: { type: 'RRF' },
     *   vsimFilter: '@brand:{nike}',
     * });
     *
     * const { total, documents, executionTime } = await index.hybridSearch(q);
     * ```
     */
    async hybridSearch<T = Record<string, unknown>>(
        query: HybridQuery
    ): Promise<HybridSearchResult<T>> {
        try {
            const { options } = query.toCommand();

            // `client.ft.hybrid` is exposed by @redis/search but the type
            // bundle on RedisClientType doesn't surface it directly.
            const ft = this.client.ft as unknown as {
                hybrid: (
                    name: string,
                    opts: typeof options
                ) => Promise<{
                    totalResults: number;
                    executionTime: number;
                    warnings: string[];
                    results: Array<Record<string, unknown>>;
                }>;
            };

            const reply = await ft.hybrid(this.name, options);

            const documents: SearchDocument<T>[] = reply.results.map((row) =>
                this.mapHybridRow<T>(row, query.combinedScoreAlias)
            );

            return {
                total: reply.totalResults,
                documents,
                executionTime: reply.executionTime,
                warnings: reply.warnings,
            };
        } catch (error) {
            throw new RedisVLError(
                `Failed to execute hybrid search: ${error instanceof Error ? error.message : String(error)}`,
                { cause: error instanceof Error ? error : undefined }
            );
        }
    }

    /**
     * Execute an {@link AggregationQuery} (`FT.AGGREGATE`) against this index.
     *
     * Returns the raw aggregate result: a `total` row count and a list of
     * rows, where each row is a `Record<string, string | string[]>` of field
     * name to value. GROUPBY/REDUCE/APPLY aliases appear as keys on each row.
     *
     * Scalar reducers (`COUNT`, `SUM`, `AVG`, …) yield strings — numeric
     * casting is the caller's job. List reducers (`TOLIST`) yield
     * `string[]`, preserving the array structure Redis returns on the wire.
     *
     * @example
     * ```typescript
     * import { AggregationQuery, Reducers } from 'redis-vl';
     *
     * const q = new AggregationQuery('@category:{electronics}')
     *   .groupBy('@brand', Reducers.sum('price', 'revenue'))
     *   .sortBy([{ field: 'revenue', direction: 'DESC' }])
     *   .limit(0, 5);
     *
     * const { total, results } = await index.aggregate(q);
     * for (const row of results) console.log(row.brand, row.revenue);
     * ```
     */
    async aggregate(
        query: AggregationQuery
    ): Promise<{ total: number; results: Array<Record<string, string | string[]>> }> {
        try {
            const { query: queryString, options } = query.toCommand();
            const reply = await this.client.ft.aggregate(this.name, queryString, options);

            // node-redis returns each row as a MapReply, which resolves to a
            // plain object by default or to a real `Map` when the caller has
            // opted into Map type-mapping via `client.withTypeMapping(...)`.
            // Handle both shapes. Preserve array values verbatim (TOLIST
            // returns string[]); coerce scalar non-strings via String() so
            // numeric reducers come back as strings consistent with the
            // FT.AGGREGATE wire format.
            const results: Array<Record<string, string | string[]>> = reply.results.map((row) => {
                const out: Record<string, string | string[]> = {};
                const entries: Iterable<[string, unknown]> =
                    row instanceof Map
                        ? (row.entries() as Iterable<[string, unknown]>)
                        : Object.entries(row as Record<string, unknown>);
                for (const [k, v] of entries) {
                    if (Array.isArray(v)) {
                        out[k] = v.map((item) => (typeof item === 'string' ? item : String(item)));
                    } else {
                        out[k] = typeof v === 'string' ? v : String(v);
                    }
                }
                return out;
            });

            return { total: reply.total, results };
        } catch (error) {
            throw new RedisVLError(
                `Failed to execute aggregate query: ${error instanceof Error ? error.message : String(error)}`,
                { cause: error instanceof Error ? error : undefined }
            );
        }
    }

    /**
     * Convert a single FT.HYBRID result row into our public SearchDocument
     * shape. The server returns each row as a flat key/value object that
     * includes `__key` (the document key), any user-loaded fields, and the
     * score aliases configured on the query.
     */
    private mapHybridRow<T>(
        row: Record<string, unknown>,
        combinedScoreAlias: string
    ): SearchDocument<T> {
        const id = (row['__key'] ?? '') as string;

        const rawScore = row[combinedScoreAlias] ?? row['__combined_score'] ?? row['__score'];
        const score =
            typeof rawScore === 'string' ? parseFloat(rawScore) : (rawScore as number | undefined);

        const value: Record<string, unknown> = {};
        const scoreKeys = new Set(['__key', combinedScoreAlias, '__combined_score', '__score']);
        for (const [key, val] of Object.entries(row)) {
            if (scoreKeys.has(key)) continue;
            value[key] = val;
        }

        return { id, value: value as T, score };
    }
}
