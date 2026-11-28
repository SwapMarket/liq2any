// node --test client/test/chain.test.mjs
// The Polygon reader's fallback: an endpoint that can't be reached gives way to the next, an answer is never retried elsewhere, and a
// reader told to avoid another's endpoint never uses it, so two readers that must agree stay independent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';

// chain.js imports the WebAssembly's module, which CI's test job hasn't built: an empty stand-in, since nothing here calls it.
const wasm = new URL('../site/wasm/liq2any_client_wasm.js', import.meta.url);
if (!existsSync(wasm)) {
  mkdirSync(new URL('.', wasm), { recursive: true });
  writeFileSync(wasm, 'export default async function init() {}\n');
}
const { Polygon } = await import('../site/js/chain.js');

// Endpoints by URL: 'down' can't be reached, 'error' answers with an RPC error, anything else answers with that result.
function stub(endpoints) {
  const asked = [];
  globalThis.fetch = async (url) => {
    asked.push(url);
    const what = endpoints[url];
    if (what === 'down') throw new TypeError('Failed to fetch');
    const body = what === 'error' ? { jsonrpc: '2.0', id: 1, error: { message: 'execution reverted' } } : { jsonrpc: '2.0', id: 1, result: what };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  };
  return asked;
}

test('an endpoint that can\'t be reached gives way to the next, which is kept', async () => {
  const asked = stub({ 'https://a/': 'down', 'https://b/': '0x89', 'https://c/': '0x89' });
  const p = new Polygon(['https://a/', 'https://b/', 'https://c/']);
  assert.equal(await p.rpc('eth_chainId'), '0x89');
  assert.deepEqual(asked, ['https://a/', 'https://b/']);
  assert.equal(p.url, 'https://b/');
  await p.rpc('eth_chainId');
  assert.equal(asked.at(-1), 'https://b/', 'the one that answered is asked first next time');
});

test('an answer, even an error, is never retried elsewhere', async () => {
  const asked = stub({ 'https://a/': 'error', 'https://b/': '0x1' });
  const p = new Polygon(['https://a/', 'https://b/']);
  await assert.rejects(p.rpc('eth_call'), /execution reverted/);
  assert.deepEqual(asked, ['https://a/']);
});

test('a second reader never uses the first one\'s endpoint, and fails rather than share it', async () => {
  stub({ 'https://a/': 'down', 'https://b/': '0x89', 'https://c/': 'down' });
  const first = new Polygon(['https://a/', 'https://b/', 'https://c/']);
  await first.rpc('eth_chainId');
  const second = new Polygon(['https://c/', 'https://b/', 'https://a/'], () => first.url);
  await assert.rejects(second.rpc('eth_chainId'), /No Polygon endpoint answered/);
});

test('with nothing reachable, it says so', async () => {
  stub({ 'https://a/': 'down' });
  await assert.rejects(new Polygon(['https://a/']).rpc('eth_chainId'), /No Polygon endpoint answered: Failed to fetch/);
});
