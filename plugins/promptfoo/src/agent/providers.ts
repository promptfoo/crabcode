/**
 * LLM Provider Abstraction
 *
 * Allows the agent to work with OpenAI or Anthropic.
 */

import { toAnthropicTools, toOpenAITools } from './tools.js';

const DEFAULT_OPENAI_MODEL = 'gpt-6.2-sol';
const DEFAULT_ANTHROPIC_MODEL = 'claude-sonnet-5-6';
export const DEFAULT_PROVIDER = `openai:${DEFAULT_OPENAI_MODEL}`;

// Reasoning counts toward this limit, so leave room for it as well as the visible output.
const MAX_OUTPUT_TOKENS = 16000;

export type Message =
  | { role: 'user'; content: string }
  // `output` is the provider's own response, replayed verbatim: both APIs need their
  // signed/encrypted reasoning back, unmodified and in order, alongside tool results.
  | { role: 'assistant'; output: unknown[] }
  | { role: 'tool'; toolCallId: string; content: string };

export interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface ChatOptions {
  system: string;
  messages: Message[];
}

export interface ChatResponse {
  content: string;
  toolCalls: ToolCall[];
  output: unknown[];
  /** The response hit the output limit. Its content is partial and must not be replayed. */
  truncated: boolean;
}

export interface LLMProvider {
  chat(options: ChatOptions): Promise<ChatResponse>;
}

const TRUNCATED: ChatResponse = { content: '', toolCalls: [], output: [], truncated: true };

async function postJson<T>(name: string, url: string, headers: Record<string, string>, body: unknown): Promise<T> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    throw new Error(`${name} API error: ${response.status} - ${await response.text()}`);
  }
  return (await response.json()) as T;
}

type OpenAIOutputItem =
  | { type: 'message'; content: Array<{ type: 'output_text'; text: string } | { type: 'refusal'; refusal: string }> }
  | { type: 'function_call'; call_id: string; name: string; arguments: string }
  | { type: 'reasoning' };

/**
 * OpenAI Provider (Responses API; Chat Completions rejects tools with reasoning on current models)
 */
export class OpenAIProvider implements LLMProvider {
  private apiKey: string;
  private model: string;
  private baseUrl: string;
  private reasoningEffort?: string;

  constructor(options: { apiKey?: string; model?: string; baseUrl?: string; reasoningEffort?: string }) {
    this.apiKey = options.apiKey || process.env.OPENAI_API_KEY || '';
    this.model = options.model || DEFAULT_OPENAI_MODEL;
    this.baseUrl = options.baseUrl || 'https://api.openai.com/v1';
    this.reasoningEffort = options.reasoningEffort;

    if (!this.apiKey) {
      throw new Error('OpenAI API key required. Set OPENAI_API_KEY env var.');
    }
  }

  async chat({ system, messages }: ChatOptions): Promise<ChatResponse> {
    const isReasoning = /^(gpt-[5-9]|o\d)/.test(this.model);
    const data = await postJson<{
      status: string;
      incomplete_details?: { reason: string } | null;
      error?: { message: string } | null;
      output: OpenAIOutputItem[];
    }>('OpenAI', `${this.baseUrl}/responses`, { Authorization: `Bearer ${this.apiKey}` }, {
      model: this.model,
      instructions: system,
      input: messages.flatMap(toOpenAIInput),
      tools: toOpenAITools(),
      max_output_tokens: MAX_OUTPUT_TOKENS,
      store: false,
      ...(isReasoning ? { include: ['reasoning.encrypted_content'] } : {}),
      ...(isReasoning && this.reasoningEffort ? { reasoning: { effort: this.reasoningEffort } } : {}),
    });

    if (data.incomplete_details?.reason === 'max_output_tokens') {
      return TRUNCATED;
    }
    if (data.status !== 'completed') {
      const reason = data.error?.message || data.incomplete_details?.reason || data.status;
      throw new Error(`OpenAI response did not complete: ${reason}`);
    }

    let content = '';
    const toolCalls: ToolCall[] = [];
    for (const item of data.output) {
      if (item.type === 'function_call') {
        toolCalls.push({ id: item.call_id, name: item.name, arguments: JSON.parse(item.arguments) });
      } else if (item.type === 'message') {
        for (const part of item.content) {
          if (part.type === 'refusal') {
            throw new Error(`OpenAI refused the request: ${part.refusal}`);
          }
          content += part.text;
        }
      }
    }
    return { content, toolCalls, output: data.output, truncated: false };
  }
}

function toOpenAIInput(m: Message): unknown[] {
  switch (m.role) {
    case 'user':
      return [m];
    case 'assistant':
      return m.output;
    case 'tool':
      return [{ type: 'function_call_output', call_id: m.toolCallId, output: m.content }];
  }
}

type AnthropicContentBlock =
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'thinking' | 'redacted_thinking' };

/**
 * Anthropic Provider
 */
export class AnthropicProvider implements LLMProvider {
  private apiKey: string;
  private model: string;
  private baseUrl: string;

  constructor(options: { apiKey?: string; model?: string; baseUrl?: string }) {
    this.apiKey = options.apiKey || process.env.ANTHROPIC_API_KEY || '';
    this.model = options.model || DEFAULT_ANTHROPIC_MODEL;
    this.baseUrl = options.baseUrl || 'https://api.anthropic.com/v1';

    if (!this.apiKey) {
      throw new Error('Anthropic API key required. Set ANTHROPIC_API_KEY env var.');
    }
  }

  async chat({ system, messages }: ChatOptions): Promise<ChatResponse> {
    const data = await postJson<{ content: AnthropicContentBlock[]; stop_reason: string }>(
      'Anthropic',
      `${this.baseUrl}/messages`,
      { 'x-api-key': this.apiKey, 'anthropic-version': '2023-06-01' },
      {
        model: this.model,
        system,
        messages: messages.map(toAnthropicMessage),
        tools: toAnthropicTools(),
        max_tokens: MAX_OUTPUT_TOKENS,
      },
    );

    if (data.stop_reason === 'max_tokens') {
      return TRUNCATED;
    }
    if (data.stop_reason !== 'end_turn' && data.stop_reason !== 'tool_use') {
      throw new Error(`Anthropic response did not complete: ${data.stop_reason}`);
    }

    let content = '';
    const toolCalls: ToolCall[] = [];
    for (const block of data.content) {
      if (block.type === 'text') {
        content += block.text;
      } else if (block.type === 'tool_use') {
        toolCalls.push({ id: block.id, name: block.name, arguments: block.input });
      }
    }
    return { content, toolCalls, output: data.content, truncated: false };
  }
}

function toAnthropicMessage(m: Message): unknown {
  switch (m.role) {
    case 'user':
      return m;
    case 'assistant':
      return { role: 'assistant', content: m.output };
    case 'tool':
      return {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: m.toolCallId, content: m.content }],
      };
  }
}

/**
 * Create provider from string identifier
 */
export function createProvider(provider: string, options?: { reasoningEffort?: string }): LLMProvider {
  const [type, model] = provider.split(':');

  switch (type) {
    case 'openai':
      return new OpenAIProvider({ model, reasoningEffort: options?.reasoningEffort });
    case 'anthropic':
      return new AnthropicProvider({ model });
    default:
      throw new Error(`Unknown provider: ${type}. Supported: openai, anthropic`);
  }
}
