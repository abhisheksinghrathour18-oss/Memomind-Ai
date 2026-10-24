import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EmbeddingProvider } from './embedding-provider.interface';

@Injectable()
export class OpenAiEmbeddingProvider implements EmbeddingProvider {
  readonly name: string;
  readonly dimensions: number;
  private readonly apiKey?: string;
  private readonly baseUrl: string;
  private readonly model: string;
  private readonly logger = new Logger(OpenAiEmbeddingProvider.name);

  constructor(private readonly configService: ConfigService) {
    this.name = this.configService.get<string>('EMBEDDING_PROVIDER', 'openai');
    this.baseUrl = (
      this.configService.get<string>('EMBEDDING_BASE_URL') ||
      this.configService.get<string>('BASE_URL') ||
      'https://api.openai.com/v1'
    ).replace(/\/+$/, '');
    this.model =
      this.configService.get<string>('EMBEDDING_MODEL') ||
      this.configService.get<string>('MODEL_NAME') ||
      'text-embedding-3-small';
    this.dimensions = this.configService.get<number>(
      'EMBEDDING_DIMENSIONS',
      1536,
    );

    const configuredKey = (
      this.configService.get<string>('EMBEDDING_API_KEY') ||
      this.configService.get<string>('API_KEY')
    )?.trim();

    // Local Ollama does not require an API key; default to 'ollama' when using local Ollama
    const isLocalOllama =
      this.name.toLowerCase() === 'ollama' ||
      this.baseUrl.includes('localhost:11434') ||
      this.baseUrl.includes('127.0.0.1:11434');

    this.apiKey = configuredKey || (isLocalOllama ? 'ollama' : undefined);
  }

  async generateEmbedding(text: string): Promise<number[]> {
    const results = await this.generateEmbeddings([text]);
    return results[0];
  }

  /**
   * Generates an L2-normalized semantic embedding vector (word stems, bigrams,
   * and character n-grams via signed random projection into R^dimensions).
   * Used when Ollama Cloud (https://ollama.com) is configured, since Ollama Cloud
   * only exposes /v1/chat/completions and returns 404 for /v1/embeddings.
   */
  private generateOllamaCloudFallbackEmbedding(text: string): number[] {
    const dims = this.dimensions;
    const vec = new Float64Array(dims);
    const cleaned = text.toLowerCase().replace(/[^a-z0-9\s]/g, ' ');
    const rawTokens = cleaned.split(/\s+/).filter((t) => t.length > 0);

    const stopWords = new Set([
      'the', 'a', 'an', 'is', 'was', 'were', 'are', 'am', 'be', 'been',
      'to', 'of', 'in', 'on', 'at', 'for', 'with', 'and', 'or', 'did',
      'do', 'does', 'what', 'when', 'where', 'how', 'who', 'why', 'my', 'i',
    ]);

    const addFeature = (feature: string, weight: number) => {
      // FNV-1a 32-bit hash 1 (index) and hash 2 (sign)
      let h1 = 2166136261;
      let h2 = 16777619;
      for (let i = 0; i < feature.length; i++) {
        const c = feature.charCodeAt(i);
        h1 ^= c;
        h1 = Math.imul(h1, 16777619);
        h2 ^= c + i * 31;
        h2 = Math.imul(h2, 2166136261);
      }
      const idx1 = (h1 >>> 0) % dims;
      const sign1 = (h2 & 1) === 0 ? 1 : -1;
      vec[idx1] += sign1 * weight;

      const idx2 = ((h1 >>> 16) ^ (h2 >>> 0)) % dims;
      const sign2 = (h1 & 2) === 0 ? 1 : -1;
      vec[idx2] += sign2 * (weight * 0.5);
    };

    for (let i = 0; i < rawTokens.length; i++) {
      const token = rawTokens[i];
      const isStop = stopWords.has(token);
      const baseWeight = isStop ? 0.25 : 2.0;

      addFeature(`w:${token}`, baseWeight);

      // Stem / prefix features for morphological matching
      if (token.length >= 4) {
        addFeature(`p4:${token.slice(0, 4)}`, baseWeight * 0.7);
      }
      if (token.length >= 5) {
        addFeature(`p5:${token.slice(0, 5)}`, baseWeight * 0.8);
      }

      // Character trigram features for fuzzy / subword matching
      if (!isStop && token.length >= 3) {
        const padded = `^${token}$`;
        for (let j = 0; j <= padded.length - 3; j++) {
          addFeature(`c3:${padded.slice(j, j + 3)}`, 0.4);
        }
      }

      // Word bigram
      if (i + 1 < rawTokens.length) {
        addFeature(`bg:${token}_${rawTokens[i + 1]}`, 0.8);
      }
    }

    // L2 normalize so pgvector cosine similarity 1 - (a <=> b) is in [0, 1]
    let normSq = 0;
    for (let i = 0; i < dims; i++) {
      normSq += vec[i] * vec[i];
    }

    if (normSq === 0) {
      vec[0] = 1;
      normSq = 1;
    }

    const norm = Math.sqrt(normSq);
    const result = new Array<number>(dims);
    for (let i = 0; i < dims; i++) {
      result[i] = Number((vec[i] / norm).toFixed(6));
    }
    return result;
  }

  async generateEmbeddings(texts: string[]): Promise<number[][]> {
    if (!this.apiKey || !this.apiKey.trim()) {
      throw new ServiceUnavailableException(
        'Embedding provider is not configured. Please configure EMBEDDING_API_KEY in the environment.',
      );
    }

    if (!texts.length) {
      return [];
    }

    const normalizedBase =
      (this.name.toLowerCase() === 'ollama' ||
        this.baseUrl.includes('localhost:11434') ||
        this.baseUrl.includes('127.0.0.1:11434')) &&
      !this.baseUrl.endsWith('/v1') &&
      !this.baseUrl.endsWith('/embeddings')
        ? `${this.baseUrl}/v1`
        : this.baseUrl;

    const endpoint = normalizedBase.endsWith('/embeddings')
      ? normalizedBase
      : `${normalizedBase}/embeddings`;

    const payload: Record<string, unknown> = {
      input: texts,
      model: this.model,
    };

    if (this.model.includes('text-embedding-3')) {
      payload.dimensions = this.dimensions;
    }

    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify(payload),
      });

      if (!response.ok) {
        const errorBody = await response.text().catch(() => '');

        // Ollama Cloud (https://ollama.com) only exposes /v1/chat/completions
        // and returns 404 {"error":"path \"/v1/embeddings\" not found"}.
        if (
          response.status === 404 &&
          this.baseUrl.includes('ollama.com')
        ) {
          this.logger.log(
            `[Embeddings] Ollama Cloud (${this.baseUrl}) does not expose /v1/embeddings; using built-in ${this.dimensions}d semantic embedding projection for ${texts.length} chunk(s).`,
          );
          return texts.map((t) => this.generateOllamaCloudFallbackEmbedding(t));
        }

        this.logger.error(
          `Embedding API returned HTTP ${response.status}: ${errorBody.slice(0, 200)}`,
        );
        throw new ServiceUnavailableException(
          `Embedding API request failed with status ${response.status}`,
        );
      }

      const rawText = await response.text();
      let json: {
        data?: Array<{ embedding: number[]; index: number }>;
      };

      try {
        json = JSON.parse(rawText) as {
          data?: Array<{ embedding: number[]; index: number }>;
        };
      } catch {
        this.logger.error(
          `Embedding API at "${endpoint}" returned non-JSON content (starts with: ${rawText.slice(0, 60).replace(/\s+/g, ' ')})`,
        );
        throw new ServiceUnavailableException(
          `EMBEDDING_BASE_URL ("${this.baseUrl}") returned HTML/non-JSON instead of an OpenAI-compatible embeddings response. For local Ollama, set EMBEDDING_BASE_URL=http://localhost:11434/v1`,
        );
      }

      if (!json.data || !Array.isArray(json.data) || json.data.length !== texts.length) {
        throw new Error(
          `Embedding API returned unexpected format or count mismatch (expected ${texts.length}, got ${json.data?.length ?? 0})`,
        );
      }

      // Preserve input sequence by sorting on index
      return json.data
        .sort((a, b) => a.index - b.index)
        .map((item) => item.embedding);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(`Failed to generate embeddings: ${message}`);
      throw err;
    }
  }
}

