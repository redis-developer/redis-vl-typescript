import { createHash } from 'node:crypto';
import { SearchIndex } from '../../../indexes/search-index.js';
import { IndexSchema, type FieldInput } from '../../../schema/schema.js';
import { VectorQuery } from '../../../query/search/vector.js';
import type { FilterInput } from '../../../query/search/base.js';
import type { AnyRedisClient } from '../../../redis/client-types.js';
import type { BaseVectorizer } from '../../../vectorizers/base-vectorizer.js';
import { HuggingFaceVectorizer } from '../../../vectorizers/huggingface-vectorizer.js';
import { RedisVLError, SchemaValidationError } from '../../../errors.js';

const DEFAULT_NAME = 'llmcache';
const DEFAULT_DISTANCE_THRESHOLD = 0.1;
const DEFAULT_MODEL = 'redis/langcache-embed-v2';

const ENTRY_ID_FIELD = 'entry_id';
const PROMPT_FIELD = 'prompt';
const RESPONSE_FIELD = 'response';
const INSERTED_AT_FIELD = 'inserted_at';
const UPDATED_AT_FIELD = 'updated_at';
const METADATA_FIELD = 'metadata';
const VECTOR_FIELD = 'prompt_vector';
const KEY_FIELD = 'key';

const RESERVED_FIELDS: readonly string[] = [
    ENTRY_ID_FIELD,
    PROMPT_FIELD,
    RESPONSE_FIELD,
    INSERTED_AT_FIELD,
    UPDATED_AT_FIELD,
    METADATA_FIELD,
    VECTOR_FIELD,
    KEY_FIELD,
];

/** Values a cache entry can carry as a filter, such as the id of a user. */
export type CacheFilters = Record<string, string | number | boolean>;

export interface SemanticCacheConfig {
    /** The Redis client the cache reads and writes through. */
    client: AnyRedisClient;

    /**
     * Name of the cache. It is used as the index name and as the key prefix.
     * @default 'llmcache'
     */
    name?: string;

    /**
     * Turns prompts into vectors. When omitted, the cache uses `HuggingFaceVectorizer`
     * with `redis/langcache-embed-v2`, which needs `@huggingface/transformers` installed
     * and downloads the model (about 600 MB) on first use.
     */
    vectorizer?: BaseVectorizer;

    /**
     * Largest cosine distance, from 0 to 2, at which a cached prompt still counts as a match.
     * Lower is stricter.
     * @default 0.1
     */
    distanceThreshold?: number;

    /** Seconds until an entry expires. Entries do not expire when this is omitted. */
    ttl?: number;

    /** Extra fields that entries can carry and `check()` can filter on. */
    filterableFields?: FieldInput[];

    /**
     * Whether a cache hit resets the TTL of the entries it returns.
     * @default true
     */
    refreshTtlOnHit?: boolean;

    /**
     * Recreate the index when it already exists. Without this, an existing index
     * whose vectors have a different size than the vectorizer's is refused.
     * @default false
     */
    overwrite?: boolean;
}

export interface CacheCheckOptions {
    /** The prompt to look up. Either `prompt` or `vector` is required. */
    prompt?: string;

    /** The embedding of the prompt, to skip the vectorizer. */
    vector?: number[];

    /**
     * How many entries to return at most.
     * @default 1
     */
    numResults?: number;

    /** Only consider entries that match this filter. */
    filter?: FilterInput;

    /** Overrides the cache's distance threshold for this call. */
    distanceThreshold?: number;

    /** Overrides whether this call resets the TTL of the hits. */
    refreshTtl?: boolean;
}

export interface CacheStoreOptions {
    prompt: string;
    response: string;

    /** The embedding of the prompt, to skip the vectorizer. */
    vector?: number[];

    /** Anything JSON can hold. It is returned unchanged by `check()`. */
    metadata?: Record<string, unknown>;

    /** Values for the cache's `filterableFields`. They are part of the entry's identity. */
    filters?: CacheFilters;

    /** Seconds until this entry expires, instead of the cache's TTL. */
    ttl?: number;
}

export interface CacheHit {
    /** The full Redis key of the entry. */
    key: string;
    entryId: string;
    prompt: string;
    response: string;

    /** Cosine distance between the checked prompt and the cached one. */
    vectorDistance: number;

    /** Unix time in seconds. */
    insertedAt: number;

    /** Unix time in seconds. */
    updatedAt: number;
    metadata?: Record<string, unknown>;
    filters?: Record<string, string>;
}

function validateTtl(ttl: number): void {
    if (!Number.isInteger(ttl) || ttl <= 0) {
        throw new RedisVLError(`ttl must be a positive integer number of seconds, got ${ttl}`);
    }
}

function validateCacheThreshold(distanceThreshold: number): void {
    if (!Number.isFinite(distanceThreshold) || distanceThreshold < 0 || distanceThreshold > 2) {
        throw new RedisVLError(
            `distanceThreshold must be between 0 and 2 (cosine distance), got ${distanceThreshold}`
        );
    }
}

function validateMetadata(metadata: unknown): asserts metadata is Record<string, unknown> {
    if (typeof metadata !== 'object' || metadata === null || Array.isArray(metadata)) {
        throw new RedisVLError('metadata must be an object');
    }
}

function validateFilters(filters: CacheFilters): void {
    for (const name of Object.keys(filters)) {
        if (RESERVED_FIELDS.includes(name)) {
            throw new SchemaValidationError(
                `${name} is a reserved field name for the semantic cache and cannot be used as a filter`
            );
        }
    }
}

/**
 * The id of a cache entry: a SHA-256 hash of the prompt followed by the filters,
 * sorted by name. The same prompt and filters always give the same id.
 */
function makeEntryId(prompt: string, filters?: CacheFilters): string {
    let content = prompt;
    if (filters && Object.keys(filters).length > 0) {
        content += Object.keys(filters)
            .sort()
            .map((name) => `${name}${filters[name]}`)
            .join(' ');
    }
    return createHash('sha256').update(content, 'utf8').digest('hex');
}

async function resolveDimensions(vectorizer: BaseVectorizer): Promise<number> {
    try {
        return vectorizer.dims;
    } catch {
        // Some vectorizers only learn their dimensions from their first embedding
        await vectorizer.embed('dimension check');
        return vectorizer.dims;
    }
}

/**
 * Caches LLM responses in Redis and finds them again by the meaning of the prompt,
 * so a rephrased question can reuse an earlier answer.
 *
 * @example
 * ```typescript
 * const cache = await SemanticCache.create({ client, vectorizer, ttl: 3600 });
 *
 * await cache.store({ prompt: 'What is the capital of France?', response: 'Paris' });
 *
 * const [hit] = await cache.check({ prompt: "What's the capital city of France?" });
 * console.log(hit?.response); // 'Paris'
 * ```
 */
export class SemanticCache {
    private constructor(
        private readonly cacheIndex: SearchIndex,
        private readonly client: AnyRedisClient,
        private readonly vectorizer: BaseVectorizer,
        private readonly dimensions: number,
        private readonly filterNames: string[],
        private distanceThresholdValue: number,
        private ttlValue: number | undefined,
        private readonly refreshTtlOnHit: boolean
    ) {}

    /**
     * Create the cache, and its index in Redis if it does not exist yet.
     *
     * @throws {RedisVLError} If the threshold, TTL or a filterable field is invalid, or if
     *   the index already exists with vectors of a different size and `overwrite` is not set
     */
    static async create(config: SemanticCacheConfig): Promise<SemanticCache> {
        const {
            client,
            name = DEFAULT_NAME,
            distanceThreshold = DEFAULT_DISTANCE_THRESHOLD,
            ttl,
            filterableFields = [],
            refreshTtlOnHit = true,
            overwrite = false,
        } = config;

        validateCacheThreshold(distanceThreshold);
        if (ttl !== undefined) {
            validateTtl(ttl);
        }
        for (const field of filterableFields) {
            if (RESERVED_FIELDS.includes(field.name)) {
                throw new SchemaValidationError(
                    `${field.name} is a reserved field name for the semantic cache schema`
                );
            }
        }

        const vectorizer =
            config.vectorizer ??
            new HuggingFaceVectorizer({ model: DEFAULT_MODEL, pooling: 'cls', normalize: false });
        const dimensions = await resolveDimensions(vectorizer);

        const schema = IndexSchema.fromObject({
            index: { name, prefix: `${name}:`, storage_type: 'hash' },
            fields: [
                { name: PROMPT_FIELD, type: 'text' },
                { name: RESPONSE_FIELD, type: 'text' },
                { name: INSERTED_AT_FIELD, type: 'numeric' },
                { name: UPDATED_AT_FIELD, type: 'numeric' },
                {
                    name: VECTOR_FIELD,
                    type: 'vector',
                    attrs: {
                        algorithm: 'flat',
                        dims: dimensions,
                        distance_metric: 'cosine',
                        datatype: 'float32',
                    },
                },
                ...filterableFields,
            ],
        });
        const index = new SearchIndex(schema, client);

        if (!overwrite && (await index.exists())) {
            const existing = await SearchIndex.fromExisting(name, client);
            const existingAttrs = existing.schema.fields[VECTOR_FIELD]?.attrs as
                { dims?: number } | undefined;
            if (existingAttrs?.dims !== undefined && existingAttrs.dims !== dimensions) {
                throw new RedisVLError(
                    `Index '${name}' already exists with vectors of ${existingAttrs.dims} dimensions, ` +
                        `but the vectorizer produces ${dimensions} dimensions. ` +
                        'Pass overwrite: true to recreate the index.'
                );
            }
        }
        await index.create({ overwrite });

        return new SemanticCache(
            index,
            client,
            vectorizer,
            dimensions,
            filterableFields.map((field) => field.name),
            distanceThreshold,
            ttl,
            refreshTtlOnHit
        );
    }

    /** The name of the cache, which is also its index name and key prefix. */
    get name(): string {
        return this.cacheIndex.name;
    }

    /** The search index that holds the cache entries. */
    get index(): SearchIndex {
        return this.cacheIndex;
    }

    get distanceThreshold(): number {
        return this.distanceThresholdValue;
    }

    get ttl(): number | undefined {
        return this.ttlValue;
    }

    /**
     * Change the largest cosine distance at which a cached prompt counts as a match.
     * @throws {RedisVLError} If the threshold is not between 0 and 2
     */
    setThreshold(distanceThreshold: number): void {
        validateCacheThreshold(distanceThreshold);
        this.distanceThresholdValue = distanceThreshold;
    }

    /**
     * Change the TTL that new entries get and that cache hits reset. Pass `undefined`
     * to stop expiring entries. Entries that already exist keep their current expiry.
     * @throws {RedisVLError} If the TTL is not a positive integer
     */
    setTtl(ttl: number | undefined): void {
        if (ttl !== undefined) {
            validateTtl(ttl);
        }
        this.ttlValue = ttl;
    }

    /**
     * Look up cached responses for a prompt or a vector.
     *
     * Finds the nearest `numResults` entries, and keeps those whose distance is at
     * most the threshold. A threshold of 0 matches identical prompts only.
     *
     * @returns The matching entries, nearest first. Empty when nothing is close enough.
     * @throws {RedisVLError} If neither prompt nor vector is given, the vector has the
     *   wrong size, or the threshold is negative
     */
    async check(options: CacheCheckOptions): Promise<CacheHit[]> {
        const { prompt, vector, numResults = 1, filter, distanceThreshold, refreshTtl } = options;

        if (!prompt && !vector) {
            throw new RedisVLError('Either a prompt or a vector must be given');
        }
        if (prompt !== undefined && typeof prompt !== 'string') {
            throw new RedisVLError('prompt must be a string');
        }
        if (
            distanceThreshold !== undefined &&
            (!Number.isFinite(distanceThreshold) || distanceThreshold < 0)
        ) {
            throw new RedisVLError(
                `distanceThreshold must be a non-negative number, got ${distanceThreshold}`
            );
        }

        const queryVector = vector ?? (await this.vectorizer.embed(prompt as string));
        this.validateDimensions(queryVector);
        const threshold = distanceThreshold ?? this.distanceThresholdValue;

        const result = await this.cacheIndex.search(
            new VectorQuery({
                vector: queryVector,
                vectorField: VECTOR_FIELD,
                numResults,
                returnFields: [
                    ENTRY_ID_FIELD,
                    PROMPT_FIELD,
                    RESPONSE_FIELD,
                    INSERTED_AT_FIELD,
                    UPDATED_AT_FIELD,
                    METADATA_FIELD,
                    ...this.filterNames,
                ],
                filter,
            })
        );

        const hits: CacheHit[] = [];
        for (const document of result.documents) {
            const hit = this.toHit(document.id, document.value, document.score, threshold);
            if (hit) {
                hits.push(hit);
            }
        }

        const shouldRefresh = refreshTtl ?? this.refreshTtlOnHit;
        if (shouldRefresh && this.ttlValue !== undefined && hits.length > 0) {
            await this.cacheIndex.expireKeys(
                hits.map((hit) => hit.key),
                this.ttlValue
            );
        }

        return hits;
    }

    /**
     * Cache a response for a prompt.
     *
     * The entry's id is a hash of the prompt and filters, so storing the same prompt
     * with the same filters again replaces the earlier entry.
     *
     * @returns The Redis key of the entry
     * @throws {RedisVLError} If an option is invalid or the vector has the wrong size
     */
    async store(options: CacheStoreOptions): Promise<string> {
        const { prompt, response, vector, metadata, filters, ttl } = options;

        if (typeof prompt !== 'string' || prompt.trim() === '') {
            throw new RedisVLError('prompt must be a non-empty string');
        }
        if (typeof response !== 'string') {
            throw new RedisVLError('response must be a string');
        }
        if (metadata !== undefined) {
            validateMetadata(metadata);
        }
        if (filters !== undefined) {
            validateFilters(filters);
        }
        if (ttl !== undefined) {
            validateTtl(ttl);
        }

        const promptVector = vector ?? (await this.vectorizer.embed(prompt));
        this.validateDimensions(promptVector);

        const now = Date.now() / 1000;
        const entry: Record<string, unknown> = {
            [ENTRY_ID_FIELD]: makeEntryId(prompt, filters),
            [PROMPT_FIELD]: prompt,
            [RESPONSE_FIELD]: response,
            [INSERTED_AT_FIELD]: now,
            [UPDATED_AT_FIELD]: now,
            [VECTOR_FIELD]: promptVector,
        };
        if (metadata !== undefined) {
            entry[METADATA_FIELD] = JSON.stringify(metadata);
        }
        for (const [name, value] of Object.entries(filters ?? {})) {
            entry[name] = String(value);
        }

        const [key] = await this.cacheIndex.load([entry], {
            idField: ENTRY_ID_FIELD,
            ttl: ttl ?? this.ttlValue,
        });
        if (metadata === undefined) {
            await this.client.hDel(key, METADATA_FIELD);
        }
        return key;
    }

    /**
     * Change fields of an existing entry, and move its `updated_at` forward. With no
     * fields, only the TTL is reset.
     *
     * @param key - The full Redis key, as returned by `store()` or found on a hit
     * @param fields - Fields to set: `prompt`, `response`, `metadata`, or a filterable field
     * @throws {RedisVLError} If a field is not part of a cache entry, or `metadata` is not an object
     */
    async update(key: string, fields: Record<string, unknown>): Promise<void> {
        const allowed = new Set([...this.cacheIndex.schema.fieldNames, METADATA_FIELD]);
        const mapping: Record<string, string | number> = {};

        for (const [name, value] of Object.entries(fields)) {
            if (!allowed.has(name)) {
                throw new RedisVLError(`${name} is not a valid field within the cache entry`);
            }
            if (name === VECTOR_FIELD) {
                throw new RedisVLError(
                    'The prompt vector cannot be updated. Store the entry again instead.'
                );
            }
            if (name === METADATA_FIELD) {
                validateMetadata(value);
                mapping[name] = JSON.stringify(value);
            } else {
                mapping[name] = typeof value === 'number' ? value : String(value);
            }
        }

        if (Object.keys(mapping).length > 0) {
            mapping[UPDATED_AT_FIELD] = Date.now() / 1000;
            await this.client.hSet(key, mapping);
        }
        if (this.ttlValue !== undefined) {
            await this.cacheIndex.expireKeys([key], this.ttlValue);
        }
    }

    /**
     * Remove entries by id, by full key, or both.
     *
     * @param options.ids - Entry ids, which are the keys without the cache prefix
     * @param options.keys - Full Redis keys
     * @returns How many entries were deleted
     * @throws {RedisVLError} If neither ids nor keys are given
     */
    async drop(options: { ids?: string[]; keys?: string[] }): Promise<number> {
        const { ids, keys } = options;
        if (ids === undefined && keys === undefined) {
            throw new RedisVLError('At least one of ids or keys must be provided');
        }

        const allKeys = [...(ids ?? []).map((id) => this.cacheIndex.key(id)), ...(keys ?? [])];
        if (allKeys.length === 0) {
            return 0;
        }
        return this.cacheIndex.dropKeys(allKeys);
    }

    /**
     * Remove every entry the index holds and keep the index.
     * @returns How many entries were deleted
     */
    async clear(): Promise<number> {
        return this.cacheIndex.clear();
    }

    /** Delete the index together with all of its entries. */
    async delete() {
        return this.cacheIndex.delete({ drop: true });
    }

    private validateDimensions(vector: number[]): void {
        if (vector.length !== this.dimensions) {
            throw new RedisVLError(
                `The vector has ${vector.length} dimensions, but the cache expects ${this.dimensions} dimensions`
            );
        }
    }

    private toHit(
        key: string,
        value: Record<string, unknown>,
        distance: number | undefined,
        threshold: number
    ): CacheHit | undefined {
        const fields = value as Record<string, string | undefined>;

        // A document that expired while the search ran comes back without its fields
        if (
            distance === undefined ||
            fields[PROMPT_FIELD] === undefined ||
            fields[RESPONSE_FIELD] === undefined
        ) {
            return undefined;
        }
        if (distance > threshold) {
            return undefined;
        }

        const hit: CacheHit = {
            key,
            entryId: fields[ENTRY_ID_FIELD] ?? key,
            prompt: fields[PROMPT_FIELD],
            response: fields[RESPONSE_FIELD],
            vectorDistance: distance,
            insertedAt: Number(fields[INSERTED_AT_FIELD]),
            updatedAt: Number(fields[UPDATED_AT_FIELD]),
        };

        const metadata = fields[METADATA_FIELD];
        if (metadata !== undefined) {
            try {
                hit.metadata = JSON.parse(metadata) as Record<string, unknown>;
            } catch {
                // Metadata that is not valid JSON was not written by store() or update()
            }
        }

        const filters: Record<string, string> = {};
        for (const name of this.filterNames) {
            const filterValue = fields[name];
            if (filterValue !== undefined) {
                filters[name] = filterValue;
            }
        }
        if (Object.keys(filters).length > 0) {
            hit.filters = filters;
        }

        return hit;
    }
}
