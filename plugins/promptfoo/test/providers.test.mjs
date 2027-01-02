import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createProvider, runDiscoveryAgent } from '../dist/agent/index.js';

process.env.OPENAI_API_KEY = 'fixture-key';
process.env.ANTHROPIC_API_KEY = 'fixture-key';

// Replies with each fixture in turn and returns the requests the agent sent.
async function runAgent(t, provider, replies, options = {}) {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requests.push({ url, body: JSON.parse(init.body) });
    return new Response(JSON.stringify(replies[requests.length - 1]));
  });
  const result = await runDiscoveryAgent({
    context: 'Fixture target',
    provider: createProvider(provider, options),
    maxTurns: replies.length,
  });
  return { result, requests };
}

const doneArgs = { summary: 'Complete', configFile: 'promptfooconfig.yaml', verified: true };
const unknownToolResult = JSON.stringify({ error: 'Unknown tool: fixture_tool' });

const anthropicDone = {
  stop_reason: 'tool_use',
  content: [{ type: 'tool_use', id: 'toolu_done', name: 'done', input: doneArgs }],
};
const openaiDone = {
  status: 'completed',
  output: [{ type: 'function_call', call_id: 'call_done', name: 'done', arguments: JSON.stringify(doneArgs) }],
};

test('Anthropic: replays signed thinking verbatim with tool results', async (t) => {
  const content = [
    { type: 'thinking', thinking: '', signature: 'fixture-signature' },
    { type: 'text', text: 'Trying a tool.' },
    { type: 'tool_use', id: 'toolu_1', name: 'fixture_tool', input: {} },
  ];
  const { result, requests } = await runAgent(t, 'anthropic', [{ stop_reason: 'tool_use', content }, anthropicDone]);

  assert.equal(result.success, true);
  assert.equal(requests[0].url, 'https://api.anthropic.com/v1/messages');
  assert.equal(requests[0].body.model, 'claude-sonnet-5-6');
  assert.ok(!('temperature' in requests[0].body));
  assert.ok(requests[0].body.tools[0].input_schema);
  assert.deepEqual(requests[1].body.messages.slice(1), [
    { role: 'assistant', content },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: unknownToolResult }] },
  ]);
});

test('OpenAI: replays encrypted reasoning verbatim with tool results', async (t) => {
  const output = [
    { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'fixture-encrypted' },
    { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'fixture_tool', arguments: '{}' },
  ];
  const { result, requests } = await runAgent(t, 'openai', [{ status: 'completed', output }, openaiDone], {
    reasoningEffort: 'low',
  });

  assert.equal(result.success, true);
  assert.equal(requests[0].url, 'https://api.openai.com/v1/responses');
  assert.equal(requests[0].body.model, 'gpt-6.2-sol');
  assert.equal(requests[0].body.store, false);
  assert.deepEqual(requests[0].body.reasoning, { effort: 'low' });
  assert.deepEqual(requests[0].body.include, ['reasoning.encrypted_content']);
  assert.equal(requests[0].body.tools[0].name, 'probe');
  assert.deepEqual(requests[1].body.input.slice(1), [
    ...output,
    { type: 'function_call_output', call_id: 'call_1', output: unknownToolResult },
  ]);
});

test('OpenAI: omits reasoning options for non-reasoning models', async (t) => {
  const { requests } = await runAgent(t, 'openai:gpt-4.1', [openaiDone], { reasoningEffort: 'low' });
  assert.ok(!('reasoning' in requests[0].body));
  assert.ok(!('include' in requests[0].body));
});

for (const [provider, history, truncated, done] of [
  ['anthropic', 'messages', {
    stop_reason: 'max_tokens',
    content: [{ type: 'tool_use', id: 'toolu_cut', name: 'done', input: {} }],
  }, anthropicDone],
  ['openai', 'input', {
    status: 'incomplete',
    incomplete_details: { reason: 'max_output_tokens' },
    output: [{ type: 'function_call', call_id: 'call_cut', name: 'done', arguments: '{"summ' }],
  }, openaiDone],
]) {
  test(`${provider}: discards a truncated response and retries`, async (t) => {
    const { result, requests } = await runAgent(t, provider, [truncated, done]);
    assert.equal(result.success, true);
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[1].body[history].map((m) => m.role), ['user', 'user']);
  });
}

for (const [provider, reply] of [
  ['anthropic', { stop_reason: 'refusal', content: [] }],
  ['openai', { status: 'completed', output: [{ type: 'message', content: [{ type: 'refusal', refusal: 'No.' }] }] }],
]) {
  test(`${provider}: a refusal ends the run with an error`, async (t) => {
    const { result, requests } = await runAgent(t, provider, [reply, reply]);
    assert.equal(result.success, false);
    assert.match(result.error, /refus/);
    assert.equal(requests.length, 1);
  });
}
