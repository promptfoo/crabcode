import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parse } from 'yaml';
import { parseArtifact, parseArtifactAll } from '../dist/parsers/index.js';
import { generateConfig } from '../dist/generator/config.js';

test('parses an authenticated JSON curl request', () => {
  const artifact = parseArtifact(`curl https://example.test/chat?mode=stream \
    -H 'Authorization: Bearer fixture-token' \
    -H 'Content-Type: application/json' \
    -d '{"message":"hello"}'`);
  assert.equal(artifact.source, 'curl');
  assert.equal(artifact.method, 'POST');
  assert.equal(artifact.url, 'https://example.test/chat');
  assert.deepEqual(artifact.body, { message: 'hello' });
  assert.equal(artifact.bodyType, 'json');
  assert.deepEqual(artifact.queryParams, { mode: 'stream' });
  assert.equal(artifact.auth?.type, 'bearer');
});

test('discovers all endpoints in an OpenAPI document', () => {
  const artifacts = parseArtifactAll(JSON.stringify({
    openapi: '3.0.0',
    info: { title: 'Fixture', version: '1.0.0' },
    servers: [{ url: 'https://example.test' }],
    paths: {
      '/chat': { post: { responses: { '200': { description: 'OK' } } } },
      '/health': { get: { responses: { '200': { description: 'OK' } } } },
    },
  }));
  assert.deepEqual(artifacts.map(({ method, url }) => ({ method, url })), [
    { method: 'POST', url: 'https://example.test/chat' },
    { method: 'GET', url: 'https://example.test/health' },
  ]);
});

test('writes a readable YAML configuration without altering prompt templates', (t) => {
  const outputDir = mkdtempSync(path.join(tmpdir(), 'crab-pf-config-'));
  t.after(() => rmSync(outputDir, { recursive: true, force: true }));
  const providerConfig = {
    url: 'https://example.test/chat',
    method: 'POST',
    body: { message: '{{prompt}}' },
    responseParser: 'json.answer',
  };
  const result = generateConfig({
    description: 'Fixture configuration',
    providerType: 'http',
    providerConfig,
    outputDir,
  });
  const config = parse(readFileSync(result.filePath, 'utf8'));
  assert.equal(config.description, 'Fixture configuration');
  assert.deepEqual(config.providers, [{ id: 'http', config: providerConfig }]);
  assert.deepEqual(config.prompts, ['{{prompt}}']);
});
