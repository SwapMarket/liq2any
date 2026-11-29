// node --test client/test/nonevm.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { associatedTokenAccount, base58Decode, base58Encode, onCurve, solanaTokenBalance, tronBody, tronTokenBalance } from '../site/js/nonevm.js';

const USDT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

test("associated token accounts, as @solana/web3.js's findProgramAddressSync derives them", async () => {
  // Reference values from @solana/web3.js 1.x, 2026-11-29.
  for (const [owner, mint, want] of [
    ['5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1', USDT, '2eE3rzUwZwHdymjQcDhNTHRgWjnFsqA4g3pZvHkcMR2a'],
    ['5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1', USDC, 'BmeV7UWExZeSboQXYW4biUVEx2SyYDVTdWhHoQEQcUFu'],
    ['9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM', USDT, 'TB5FCqbNsnuLQgEjUuPaT9qtVPTT4U1A8rvi7qzEj2M'],
    ['11111111111111111111111111111111', USDC, 'HJt8Tjdsc9ms9i4WCZEzhzr4oyf3ANcdzXrNdLPFqm3M'],
  ]) assert.equal(await associatedTokenAccount(owner, mint), want, `${owner} ${mint}`);
  await assert.rejects(associatedTokenAccount('TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t', USDT), /Solana address/);
});

test('the curve check: a real public key is on it, and a derived account is not', () => {
  assert.equal(onCurve(base58Decode('9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM')), true);
  assert.equal(onCurve(base58Decode('TB5FCqbNsnuLQgEjUuPaT9qtVPTT4U1A8rvi7qzEj2M')), false);
});

test('base58 round trips, leading zeros included', () => {
  for (const bytes of [[0, 0, 1, 2, 255], [255], []]) assert.deepEqual([...base58Decode(base58Encode(Uint8Array.from(bytes)))], bytes);
});

test('a Tron address: its 20-byte body, and a typo refused', async () => {
  assert.equal(Buffer.from(await tronBody('TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t')).toString('hex'), 'a614f803b6fd780986a42c78ec9c7f77e6ded13c');
  await assert.rejects(tronBody('TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6u'), /checksum/);
  await assert.rejects(tronBody('0xa614f803b6fd780986a42c78ec9c7f77e6ded13c'), /Tron address/);
});

test('balances from the endpoints, with no account read as zero, and an error never as a balance', async () => {
  const answer = (j, ok = true) => async () => ({ ok, status: ok ? 200 : 500, json: async () => j });
  assert.equal(await solanaTokenBalance(USDT, '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM', answer({ result: { value: { amount: '1234500' } } })), 1234500n);
  assert.equal(await solanaTokenBalance(USDT, '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM', answer({ error: { message: 'Invalid param: could not find account' } })), 0n);
  await assert.rejects(solanaTokenBalance(USDT, '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM', answer({ error: { message: 'rate limited' } })), /rate limited/);
  assert.equal(await tronTokenBalance('TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t', 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t', answer({ constant_result: ['0'.repeat(60) + '3039'] })), 12345n);
  await assert.rejects(tronTokenBalance('TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t', 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t', answer({ result: { message: 'no' } })), /TronGrid/);
});
