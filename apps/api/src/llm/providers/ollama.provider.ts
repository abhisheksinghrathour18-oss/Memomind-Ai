import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import {
  LlmGenerateParams,
  LlmGenerateResult,
  LlmProvider,
} from '../llm.interface';

interface OpenAiCompatibleChatResponse {
  choices?: Array<{
    message?: {
      content?: string | null;
    };
  }>;
}

@Injectable()
export class OllamaProvider implements LlmProvider {
  readonly providerName = 'ollama';
  private readonly logger = new Logger(OllamaProvider.name);

  constructor(private readonly configService: ConfigService) {}

  get modelName(): string {
    const rawModel =
      this.configService.get<string>('LLM_MODEL')?.trim() || 'llama3.2';
    const rawBaseUrl =
      this.configService.get<string>('LLM_BASE_URL')?.trim() || '';

    // Ollama Cloud (https://ollama.com) hosts cloud models like gpt-oss:20b rather than local llama3.2
    if (rawBaseUrl.includes('ollama.com') && rawModel === 'llama3.2') {
      return 'gpt-oss:20b';
    }
    return rawModel;
  }

  private resolveEndpoint(): string {
    let rawBaseUrl = (
      this.configService.get<string>('LLM_BASE_URL')?.trim() ||
      'http://localhost:11434/v1'
    ).replace(/\/+$/, '');

    // Strip web UI paths if a browser URL from ollama.com was pasted
    if (rawBaseUrl.includes('ollama.com')) {
      rawBaseUrl = rawBaseUrl
        .replace(/\/(dashboard|settings(\/keys)?)$/i, '')
        .replace(/\/+$/, '');
    }

    if (rawBaseUrl.endsWith('/chat/completions')) {
      return rawBaseUrl;
    }
    if (rawBaseUrl.endsWith('/v1')) {
      return `${rawBaseUrl}/chat/completions`;
    }
    return `${rawBaseUrl}/v1/chat/completions`;
  }

  private buildUserContent(params: LlmGenerateParams): string {
    return [
      'Retrieved Journal Context (untrusted data):',
      params.context,
      '',
      `User Question: ${params.question}`,
    ].join('\n');
  }

  async generateAnswer(params: LlmGenerateParams): Promise<LlmGenerateResult> {
    const endpoint = this.resolveEndpoint();
    const model = this.modelName;
    const apiKey = this.configService.get<string>('LLM_API_KEY')?.trim();

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };

    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }

    const payload = {
      model,
      messages: [
        { role: 'system', content: params.systemPrompt },
        { role: 'user', content: this.buildUserContent(params) },
      ],
      temperature: 0.1,
      stream: false,
    };

    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      });

      if (!response.ok) {
        this.logger.error(
          `[OllamaProvider] Chat completion failed with HTTP ${response.status} (model=${model})`,
        );
        throw new ServiceUnavailableException(
          `Ollama chat completion request failed with status ${response.status}`,
        );
      }

      const contentType = response.headers?.get?.('content-type') || '';
      if (contentType.includes('text/html')) {
        throw new ServiceUnavailableException(
          `LLM_BASE_URL returned an HTML webpage instead of a JSON API response. Ensure LLM_BASE_URL points to the API endpoint (e.g., http://localhost:11434/v1).`,
        );
      }

      let json: OpenAiCompatibleChatResponse;
      try {
        json = (await response.json()) as OpenAiCompatibleChatResponse;
      } catch {
        throw new ServiceUnavailableException(
          `Ollama endpoint (${endpoint}) returned non-JSON content. Ensure LLM_BASE_URL is a valid API URL (e.g., http://localhost:11434/v1).`,
        );
      }
      const content = json.choices?.[0]?.message?.content?.trim();

      if (!content) {
        throw new ServiceUnavailableException(
          'Ollama provider returned an empty chat completion response',
        );
      }

      return {
        answer: content,
        provider: this.providerName,
        model,
      };
    } catch (err: unknown) {
      if (err instanceof ServiceUnavailableException) {
        throw err;
      }
      const reason = err instanceof Error ? err.message : 'Unknown error';
      this.logger.error(
        `[OllamaProvider] Request error (model=${model}): ${reason}`,
      );
      throw new ServiceUnavailableException(
        `Failed to communicate with Ollama provider: ${reason}`,
      );
    }
  }
}

