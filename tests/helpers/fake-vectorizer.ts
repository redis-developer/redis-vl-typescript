import { BaseVectorizer } from '../../src/vectorizers/base-vectorizer.js';
import { VectorizerError } from '../../src/errors.js';

/**
 * Vectorizer for tests. Known texts map to fixed vectors, so a test controls
 * exactly how far apart two prompts are. Any other text maps to a vector that
 * is orthogonal to the others, at the maximum distance.
 */
export class FakeVectorizer extends BaseVectorizer {
    readonly embedded: string[] = [];

    constructor(
        protected readonly vectors: Record<string, number[]>,
        protected readonly size = 4
    ) {
        super();
    }

    async embed(text: string): Promise<number[]> {
        this.embedded.push(text);
        return this.vectors[text] ?? this.unknownVector();
    }

    async embedMany(texts: string[]): Promise<number[][]> {
        return Promise.all(texts.map((text) => this.embed(text)));
    }

    get dims(): number {
        return this.size;
    }

    get model(): string {
        return 'fake-vectorizer';
    }

    private unknownVector(): number[] {
        const vector = new Array<number>(this.size).fill(0);
        vector[this.size - 1] = 1;
        return vector;
    }
}

/**
 * Like HuggingFaceVectorizer, this one cannot report its dimensions until it
 * has embedded something once.
 */
export class LazyDimsVectorizer extends FakeVectorizer {
    private hasEmbedded = false;

    override async embed(text: string): Promise<number[]> {
        const vector = await super.embed(text);
        this.hasEmbedded = true;
        return vector;
    }

    override get dims(): number {
        if (!this.hasEmbedded) {
            throw new VectorizerError('Embedding dimensions not yet determined.');
        }
        return this.size;
    }
}
