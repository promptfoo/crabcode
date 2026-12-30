import { afterEach, expect, test, vi } from 'vitest';
import { runDiscoveryAgent } from '../src/agent/loop.js';
import { AnthropicProvider, createProvider } from '../src/agent/providers.js';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function sentBody(chat: () => Promise<unknown>, fetchMock: ReturnType<typeof vi.fn>) {
  await chat();
  return JSON.parse(fetchMock.mock.calls[0][1].body);
}

function stubAnthropic() {
  const fetchMock = vi.fn(async () =>
    new Response(JSON.stringify({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' })),
  );
  vi.stubGlobal('fetch', fetchMock);
  vi.stubEnv('ANTHROPIC_API_KEY', 'fixture-key');
  return fetchMock;
}

test.each([
  ['createProvider', () => createProvider('anthropic')],
  ['AnthropicProvider', () => new AnthropicProvider({})],
])('%s defaults to a supported model without sampling parameters', async (_name, build) => {
  const fetchMock = stubAnthropic();
  const body = await sentBody(() => build().chat({ messages: [], tools: [] }), fetchMock);
  expect(body.model).toBe('claude-sonnet-5-5');
  expect(body).not.toHaveProperty('temperature');
});

test('forwards an explicit temperature to Anthropic', async () => {
  const fetchMock = stubAnthropic();
  const body = await sentBody(
    () => createProvider('anthropic:claude-sonnet-4-6').chat({ messages: [], tools: [], temperature: 0 }),
    fetchMock,
  );
  expect(body.temperature).toBe(0);
});

test('omits explicit temperature on Sonnet 5.5 and keeps the requested output limit', async () => {
  const fetchMock = stubAnthropic();
  const body = await sentBody(
    () => createProvider('anthropic:claude-sonnet-5-5').chat({
      messages: [],
      tools: [],
      temperature: 0,
      maxTokens: 8192,
    }),
    fetchMock,
  );
  expect(body).not.toHaveProperty('temperature');
  expect(body.max_tokens).toBe(8192);
});

test('replays signed thinking with Anthropic tool results on the next discovery turn', async () => {
  const content = [
    { type: 'thinking', thinking: '', signature: 'fixture-signature' },
    { type: 'text', text: 'I will try a tool.' },
    { type: 'tool_use', id: 'toolu_first', name: 'unknown_fixture_tool', input: {} },
  ];
  const fetchMock = stubAnthropic();
  fetchMock
    .mockResolvedValueOnce(new Response(JSON.stringify({ content, stop_reason: 'tool_use' })))
    .mockResolvedValueOnce(new Response(JSON.stringify({
      content: [{
        type: 'tool_use',
        id: 'toolu_done',
        name: 'done',
        input: { summary: 'Complete', verified: true },
      }],
      stop_reason: 'tool_use',
    })));

  const result = await runDiscoveryAgent({
    context: 'Fixture target',
    provider: createProvider('anthropic'),
    maxTurns: 2,
  });

  expect(result.success).toBe(true);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  const body = JSON.parse(fetchMock.mock.calls[1][1].body);
  expect(body.messages.slice(-2)).toEqual([
    { role: 'assistant', content },
    {
      role: 'user',
      content: [{
        type: 'tool_result',
        tool_use_id: 'toolu_first',
        content: JSON.stringify({ error: 'Unknown tool: unknown_fixture_tool' }),
      }],
    },
  ]);
});

test('retries truncated thinking-only response with larger max_tokens instead of prefilling', async () => {
  const fetchMock = stubAnthropic();
  fetchMock
    .mockResolvedValueOnce(new Response(JSON.stringify({
      content: [{ type: 'thinking', thinking: 'long reasoning...', signature: 'sig-truncated' }],
      stop_reason: 'max_tokens',
    })))
    .mockResolvedValueOnce(new Response(JSON.stringify({
      content: [{
        type: 'tool_use',
        id: 'toolu_done',
        name: 'done',
        input: { summary: 'Complete', verified: true },
      }],
      stop_reason: 'tool_use',
    })));

  const result = await runDiscoveryAgent({
    context: 'Fixture target',
    provider: createProvider('anthropic'),
    maxTurns: 2,
  });

  expect(result.success).toBe(true);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  const firstBody = JSON.parse(fetchMock.mock.calls[0][1].body);
  const secondBody = JSON.parse(fetchMock.mock.calls[1][1].body);
  expect(secondBody.max_tokens).toBeGreaterThan(firstBody.max_tokens);
  expect(secondBody.messages.at(-1)?.role).toBe('user');
});
