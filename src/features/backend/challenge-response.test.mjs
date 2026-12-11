import assert from 'node:assert/strict';
import test from 'node:test';
import { loadTranspiledModule } from '../workspace/test-module-loader.mjs';

const { createBackendClient, BackendApiError } = await loadTranspiledModule('src/features/backend/client.ts');
test('Cloudflare HTML challenge is identified before JSON parsing with a useful Ray ID', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response('<html>browser challenge</html>', {
    status: 403, headers: { 'cf-mitigated': 'challenge', 'cf-ray': 'test-ray', 'content-type': 'text/html' },
  }));
  await assert.rejects(createBackendClient({ baseUrl: 'https://example.invalid' }).health(), (error) => {
    assert.ok(error instanceof BackendApiError);
    assert.equal(error.code, 'cloudflare_challenge');
    assert.match(error.message, /test-ray/);
    assert.doesNotMatch(error.message, /<html>/);
    return true;
  });
});
test('unexpected HTML is not displayed as a raw server error page', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response('<html>private upstream diagnostic</html>', { status: 502 }));
  await assert.rejects(createBackendClient({ baseUrl: 'https://example.invalid' }).health(), (error) => {
    assert.equal(error.code, 'invalid_json');
    assert.doesNotMatch(error.message, /private upstream/);
    return true;
  });
});
