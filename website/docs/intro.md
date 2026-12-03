---
sidebar_position: 1
---

# Introduction

**RedisVL** is your TypeScript toolkit for AI on Redis. **High-performance vector search engineered for scale.**

**Use RedisVL for:**

- **Schema-driven index management** - Define your data model once, use it everywhere
- **Vector search abstractions** - Simplified APIs for similarity search and hybrid queries
- **Advanced tuning** - Algorithm-specific parameters, distance normalization, hybrid policies
- **AI-native utilities** - Semantic caching and vectorizer integrations, with LLM memory and semantic routing coming soon
- **Type safety** - Full TypeScript support with auto-complete and type checking
- **Production features** - Batch operations, validation, error handling, TTL management

---

## Installation

### Option A: Install from npm

```bash
npm install redis-vl
```

### Option B: Install from source

Clone the repo and link it locally:

```bash
git clone https://github.com/redis-developer/redis-vl-typescript.git
cd redis-vl-typescript
npm install
npm run build
npm link
# then in your project:
npm link redis-vl
```

## Prerequisites

You need **Redis 8 or later**, which includes the Search and JSON modules:

```bash
docker run -d --name redis -p 6379:6379 redis:8
```

Or use [Redis Cloud](https://redis.com/try-free/) for a managed solution.

---

## Quick Start

```typescript
import { SearchIndex, IndexSchema } from 'redis-vl';
import { createClient } from 'redis';

const client = createClient();
await client.connect();

// Define schema with vector field
const schema = IndexSchema.fromObject({
    index: { name: 'products', prefix: 'product:', storage_type: 'hash' },
    fields: [
        { name: 'title', type: 'text' },
        { name: 'category', type: 'tag' },
        { name: 'price', type: 'numeric' },
        {
            name: 'embedding',
            type: 'vector',
            attrs: {
                dims: 384,
                algorithm: 'hnsw',
                distanceMetric: 'cosine'
            }
        },
    ],
});

const index = new SearchIndex(schema, client);
await index.create();

// Load data with embeddings
await index.load([
    { title: 'Laptop', category: 'electronics', price: 999, embedding: [...] },
    { title: 'Phone', category: 'electronics', price: 599, embedding: [...] },
]);

// Vector search with filters
import { VectorQuery } from 'redis-vl';

const query = new VectorQuery({
    vector: queryEmbedding,
    vectorField: 'embedding',
    filter: '@category:{electronics} @price:[0 1000]',
    numResults: 10,
});

const results = await index.search(query);
console.log(`Found ${results.total} products`);
```

---

## Core Capabilities

### 🎯 Index Management

- Schema design with YAML or TypeScript objects
- Automatic index creation and updates
- CRUD operations with validation
- Batch loading with configurable pipeline sizes

### 🔍 Vector Search

- Similarity search with metadata filters
- Range, text, and hybrid queries (vector + text + numeric)
- Multiple distance metrics (cosine, L2, IP)
- Distance normalization for user-friendly 0-1 similarity scores
- Algorithm-specific tuning (HNSW and FLAT)

**Coming soon**:

- SVS-VAMANA indexes

### 🤖 AI Extensions

- **[Semantic Cache](./user-guide/semantic-cache)** - Cache LLM responses by semantic similarity
- **[Vectorizers](./user-guide/vectorizers)** - HuggingFace embeddings

**Coming soon**:

- **Semantic Routing**: Intent-based query classification
- **LLM Memory**: Manage conversation history for AI agents
- **More Vectorizers**: OpenAI, Cohere, Azure, VertexAI

---

## Next Steps

### Learn the Basics

- **[Schema](./user-guide/schema)**: Define your data structure with fields and storage types
- **[Search Index](./user-guide/search-index)**: Create indexes, load data, and perform CRUD operations
- **[Vectorizers](./user-guide/vectorizers)**: Generate embeddings for semantic search
- **[Semantic Cache](./user-guide/semantic-cache)**: Cache LLM responses and find them by the meaning of the prompt

### Reference

- **[API Reference](./api/)**: Complete API documentation (auto-generated from code)
- **[GitHub Repository](https://github.com/redis-developer/redis-vl-typescript)**: Source code and issues
