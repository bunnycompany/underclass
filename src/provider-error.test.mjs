import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeProviderError, errorDetail } from '../dist/provider-error.js';

test('known provider failures are compact and do not expose routing payloads', () => {
  assert.equal(summarizeProviderError('403: {"message":"only available on agentic harnesses","metadata":{"routing_funnel":[]}}'), 'restricted to approved agent apps (403)');
  assert.equal(summarizeProviderError('502: {"error":{"raw":"Failed to generate completions"}}'), 'provider unavailable (502)');
  assert.equal(summarizeProviderError('Stream ended without finish_reason'), 'incomplete or empty response');
  assert.equal(summarizeProviderError('Connection error.'), 'connection failed');
  assert.equal(summarizeProviderError('{"unexpected":"private request text"}'), 'request failed');
  assert.equal(summarizeProviderError('429: rate limit exceeded'), 'rate or quota limit (429)');
  assert.ok(summarizeProviderError('a'.repeat(10000)).length <= 160);
});

test('diagnostic details strip control sequences, mask common credentials and stay bounded', () => {
  const detail = errorDetail('\x1b[2J502: token sk-example123 Authorization: Bearer secret api_key=abc\nmore');
  assert.doesNotMatch(detail, /\x1b|sk-example123|secret|abc/);
  assert.match(detail, /\nmore/);
  assert.equal(errorDetail('x'.repeat(10000)).length, 8192);
});
