// node --test client/test/nonevm.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  associatedTokenAccount, base58Decode, base58Encode, checkTronTx, depositMessage, onCurve, solanaTokenBalance, trc20Transfer, tronBody, tronTokenBalance, withSignature,
} from '../site/js/nonevm.js';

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

test("a Solana deposit, compiled byte for byte as @solana/web3.js's TransactionMessage.compileToLegacyMessage compiles it", async () => {
  // The same four instructions built with @solana/web3.js 1.x, 2026-11-29.
  const want = '010006097e8c088760bfde1dddcf32c17f209b8242ee52aaf131facd88d0ea2c6d0b06f21864ee8a8e7dc868f61be11b67a02ffef1003233fd3e344d8778421c2f79d86b06b47da6c2d705c86b33226c4b67a8a273f153bc9c9043a5a8e14597c063d9ce0306466fe5211732ffecadba72c39be7bc8ce5bbc5f7126b2c439b3a400000008c97258f4e2489f1bb3d1029148e0d830b5a1399daff1084048e7bd8dbe9f8594157b0580f31c5fce44a62582dbcf9d78ee75943a084a393b350368d22899308ce010e60afedb22717bd63192f54145a3f965a33bb82d2c7029eb2ce1e208264000000000000000000000000000000000000000000000000000000000000000006ddf6e1d765a193d9cbe146ceeb79ac1cb485ed5f5b37913a8cf5857eff00a9c8f3b09d23741669f85ccb45d4082dd77d5b4bc36ff3747df942d54a60931e1a0403000502803801000300090350c3000000000000040600010506070801010804020601000a0c105bfd050000000006';
  const { message, from, to, fee } = await depositMessage({
    owner: '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM', depositOwner: '5Q544fKrFoe6tsEbD7S8EmxGTJYAKtTVhAW5Q5pge4j1', mint: USDT, decimals: 6,
    amount: 100490000n, blockhash: 'EXS4VHhnJH6fw22WVX5ET4RVRCMPCf2nexzq7vsoQ7rq',
  });
  assert.equal(Buffer.from(message).toString('hex'), want);
  assert.equal(from, 'TB5FCqbNsnuLQgEjUuPaT9qtVPTT4U1A8rvi7qzEj2M');
  assert.equal(to, '2eE3rzUwZwHdymjQcDhNTHRgWjnFsqA4g3pZvHkcMR2a');
  assert.equal(fee, 5000n + 4000n);
  const tx = withSignature(message);
  assert.equal(tx[0], 1);
  assert.equal(tx.length, 1 + 64 + message.length);
});

test('a Tron transfer from the node passes the check only as asked, and the JSON a wallet shows must match its bytes', async () => {
  // Built by TronGrid's triggersmartcontract on 2026-11-29: 10 USDT from TNaRA… to TR7NH….
  const tx = {"raw_data": {"ref_block_bytes": "6553", "ref_block_hash": "1a36465950670dac", "expiration": 1795976463000, "contract": [{"parameter": {"value": {"owner_address": "TNaRAoLUyYEV2uF7GUrzSjRQTU8v5ZJ5VR", "contract_address": "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t", "data": "a9059cbb000000000000000000000000a614f803b6fd780986a42c78ec9c7f77e6ded13c0000000000000000000000000000000000000000000000000000000000989680"}, "type_url": "type.googleapis.com/protocol.TriggerSmartContract"}, "type": "TriggerSmartContract"}], "timestamp": 1795976406151, "fee_limit": 30000000}, "raw_data_hex": "0a02655322081a36465950670dac409885a8c4a2345aae01081f12a9010a31747970652e676f6f676c65617069732e636f6d2f70726f746f636f6c2e54726967676572536d617274436f6e747261637412740a15418a4a39b0e62a091608e9631ffd19427d2d338dbd121541a614f803b6fd780986a42c78ec9c7f77e6ded13c2244a9059cbb000000000000000000000000a614f803b6fd780986a42c78ec9c7f77e6ded13c00000000000000000000000000000000000000000000000000000000009896807087c9a4c4a23490018087a70e", "txID": "0b4429ffa7ad96e5b25d8326cbe3ed0bbfa6491af271f13611300c9947340148", "visible": true};
  const data = await trc20Transfer('TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t', 10000000n);
  const want = { owner: 'TNaRAoLUyYEV2uF7GUrzSjRQTU8v5ZJ5VR', contract: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t', data, maxFeeLimit: 30000000n, now: tx.raw_data.expiration - 60000 };
  const d = await checkTronTx(tx, want);
  assert.equal(d.owner, want.owner);
  assert.equal(d.feeLimit, 30000000n);
  const refused = (changed, field) => assert.rejects(checkTronTx(changed, want), new RegExp(field));
  await refused({ ...tx, txID: '00'.repeat(32) }, 'transaction id');
  await assert.rejects(checkTronTx(tx, { ...want, owner: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t' }), /sender/);
  await assert.rejects(checkTronTx(tx, { ...want, data: data.replace(/989680$/, '989681') }), /call data/);
  await assert.rejects(checkTronTx(tx, { ...want, maxFeeLimit: 1n }), /fee limit/);
  await assert.rejects(checkTronTx(tx, { ...want, now: tx.raw_data.expiration + 1 }), /expiration/);
  const shown = structuredClone(tx);
  shown.raw_data.fee_limit = 1;
  await refused(shown, 'displayed amounts');
});
