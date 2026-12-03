<div align="center">
    <img width="300" src="https://redis-developer.github.io/redis-vl-typescript/img/logo.svg" alt="Redis">
    <h1>Redis Vector Library</h1>
    <p><strong>The AI-native Redis TypeScript/Node.js client</strong></p>
</div>

<div align="center">

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
![Language](https://img.shields.io/badge/language-TypeScript-blue)
![Node Version](https://img.shields.io/badge/node-%3E%3D22.0.0-brightgreen)

</div>

---

## Introduction

Redis Vector Library (RedisVL) is the TypeScript/Node.js client for building AI applications on Redis.

## Features

- **Index Management**: Schema design, data loading, and CRUD operations
- **Vector Search**: Similarity, range, text, and hybrid queries with a type-safe filter API
- **Vectorizers**: HuggingFace embeddings for semantic search
- **Semantic Cache**: Cache LLM responses and find them by the meaning of the prompt
- **Distance Normalization**: User-friendly 0-1 similarity scores

### Use Cases

- **RAG Pipelines** — Combine vector similarity search with metadata filtering to retrieve the most relevant context for your LLMs
- **Recommendation Systems** — Find similar items using vector similarity search

## Getting Started

**Option A: Install from npm:**

```bash
npm install redis-vl
```

**Option B: Install from source** by cloning the repo and linking it locally:

```bash
git clone https://github.com/redis-developer/redis-vl-typescript.git
cd redis-vl-typescript
npm install
npm run build
npm link
# then in your project:
npm link redis-vl
```

### Redis

You need Redis 8 or later, which includes the Search and JSON modules. Choose from multiple Redis deployment options:

1. [Redis Cloud](https://redis.io/try-free): Managed cloud database (free tier available)
2. [Redis](https://hub.docker.com/_/redis): Docker image for development

    ```bash
    docker run -d --name redis -p 6379:6379 redis:8
    ```

> Enhance your experience and observability with the free [Redis Insight GUI](https://redis.io/insight/).

## Overview

RedisVL is a TypeScript client for building AI applications on Redis. It sits on top of [node-redis](https://github.com/redis/node-redis) and handles the common patterns you need: managing indexes, loading data, generating embeddings, vector search, and techniques like semantic caching and LLM memory to improve the performance of your AI applications at scale.

**What it does:**

- **Schema Management** - Define indexes with YAML or objects
- **Vector Search** - Semantic similarity search with metadata filtering
- **Data Operations** - Batch loading with validation, TTL, and preprocessing
- **Embeddings** - Generate vectors with HuggingFace (local, no API key)
- **Type Safety** - Full TypeScript support

📚 **[Read the full documentation →](https://redis-developer.github.io/redis-vl-typescript/)**

## Features

### Schema Definition

Define your data structure with fields for text, tags, numbers, geo locations, and vectors:

```typescript
import { IndexSchema } from 'redis-vl';

const schema = IndexSchema.fromObject({
    index: { name: 'products', prefix: 'product:', storage_type: 'json' },
    fields: [
        { name: 'title', type: 'text' },
        { name: 'category', type: 'tag' },
        { name: 'price', type: 'numeric' },
        {
            name: 'embedding',
            type: 'vector',
            attrs: { algorithm: 'hnsw', dims: 768, distance_metric: 'cosine' },
        },
    ],
});
```

**[Learn more about schemas →](https://redis-developer.github.io/redis-vl-typescript/docs/user-guide/schema)**

### Index Operations

Create and manage search indexes:

```typescript
import { createClient } from 'redis';
import { SearchIndex } from 'redis-vl';

const client = createClient();
await client.connect();

const index = new SearchIndex(schema, client);
await index.create();
```

**[Learn more about indexes →](https://redis-developer.github.io/redis-vl-typescript/docs/user-guide/search-index)**

### Data Loading & Retrieval

Load documents and retrieve them by key:

```typescript
const documents = [
    { id: '1', title: 'Product A', price: 99 },
    { id: '2', title: 'Product B', price: 149 },
];

// Load with explicit IDs
await index.load(documents, { idField: 'id' });

// Fetch documents
const doc = await index.fetch('1');
const docs = await index.fetchMany(['1', '2']);
```

**[Learn more about CRUD operations →](https://redis-developer.github.io/redis-vl-typescript/docs/user-guide/search-index#crud-operations)**

### Vector Search

Perform semantic similarity search:

```typescript
import { VectorQuery } from 'redis-vl';

// Create query
const query = new VectorQuery({
    vector: embedding,
    vectorField: 'embedding',
    filter: '@category:{electronics}',
    numResults: 10,
});

// Execute search
const results = await index.search(query);
results.documents.forEach((doc) => {
    console.log(`${doc.value.title} (score: ${doc.score})`);
});
```

**[Learn more about vector search →](https://redis-developer.github.io/redis-vl-typescript/docs/user-guide/search-index#vector-search)**

### Vectorizers

Generate embeddings for semantic search:

```typescript
import { HuggingFaceVectorizer } from 'redis-vl';

const vectorizer = new HuggingFaceVectorizer({
    model: 'Xenova/all-MiniLM-L6-v2',
});

const embedding = await vectorizer.embed('Hello world');

// Use with data loading
await index.load(documents, {
    preprocess: async (doc) => ({
        ...doc,
        embedding: await vectorizer.embed(doc.content),
    }),
});
```

**[Learn more about vectorizers →](https://redis-developer.github.io/redis-vl-typescript/docs/user-guide/vectorizers)**

### Semantic Cache

Cache LLM responses, and find them again by the meaning of the prompt:

```typescript
import { SemanticCache } from 'redis-vl';

const cache = await SemanticCache.create({ client, vectorizer, ttl: 3600 });

const [hit] = await cache.check({ prompt: question });
if (!hit) {
    const response = await askTheLlm(question);
    await cache.store({ prompt: question, response });
}
```

**[Learn more about the semantic cache →](https://redis-developer.github.io/redis-vl-typescript/docs/user-guide/semantic-cache)**

## Coming Soon

- **Semantic Routing**: Intent-based query classification
- **LLM Memory**: Context management for AI agents
- **More Vectorizers**: OpenAI, Cohere, Azure, VertexAI

## Helpful Links

For additional help, check out the following resources:

- [Redis AI Recipes](https://github.com/redis-developer/redis-ai-resources)
