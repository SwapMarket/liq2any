// Reading the connected wallet's tokens on Solana and Tron, where a WalletConnect session shares an account there: balances only,
// for the source list and Max, and the taker's own address for a refund. Nothing here signs. Base58 and Tron addresses from
// sol2tron's tron.js (AGPL-3.0, docs/copied.md); the rest written here.
//
// Endpoints, checked 2026-11-29 from a page's origin, each resolving through Quad9: Solana through Pocket Network, which answers
// getTokenAccountBalance (the indexed getTokenAccountsByOwner needs a key everywhere a page can reach, and Solana's own endpoint
// refuses browsers), so the page derives the owner's associated token account itself; Tron through TronGrid's
// triggerconstantcontract.

export const SOLANA_RPC = 'https://solana.api.pocket.network';
export const TRON_API = 'https://api.trongrid.io';
// WalletConnect's chain ids (CAIP-2), as sol2tron asks for them.
export const WC_SOLANA = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
export const WC_TRON = 'tron:0x2b6653dc';

const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export function base58Encode(bytes) {
  let n = 0n;
  for (const b of bytes) n = n * 256n + BigInt(b);
  let s = '';
  while (n > 0n) { s = ALPHABET[Number(n % 58n)] + s; n /= 58n; }
  for (const b of bytes) { if (b) break; s = '1' + s; }
  return s;
}
export function base58Decode(s) {
  let n = 0n;
  for (const ch of s) {
    const i = ALPHABET.indexOf(ch);
    if (i < 0) throw new Error('bad base58');
    n = n * 58n + BigInt(i);
  }
  const out = [];
  while (n > 0n) { out.unshift(Number(n % 256n)); n /= 256n; }
  for (const ch of s) { if (ch !== '1') break; out.unshift(0); }
  return Uint8Array.from(out);
}

const sha256 = async (bytes) => new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
const hex = (bytes) => Array.from(bytes, (x) => x.toString(16).padStart(2, '0')).join('');
const concat = (...parts) => Uint8Array.from(parts.flatMap((p) => [...p]));

// A Tron address's 20-byte body, as ABI encoding uses it, after its checksum checks out. Throws otherwise.
export async function tronBody(address) {
  if (!/^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(address)) throw new Error('Not a Tron address.');
  const raw = base58Decode(address);
  if (raw.length !== 25 || raw[0] !== 0x41) throw new Error('Not a Tron mainnet address.');
  const check = (await sha256(await sha256(raw.slice(0, 21)))).slice(0, 4);
  if (!check.every((b, i) => b === raw[21 + i])) throw new Error('This Tron address has a typo (its checksum is wrong).');
  return raw.slice(1, 21);
}

// A TRC-20 balance, in the token's base units.
export async function tronTokenBalance(contract, owner, fetcher = fetch) {
  const res = await fetcher(`${TRON_API}/wallet/triggerconstantcontract`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ owner_address: owner, contract_address: contract, function_selector: 'balanceOf(address)', parameter: hex(await tronBody(owner)).padStart(64, '0'), visible: true }),
  });
  const j = await res.json();
  const word = j?.constant_result?.[0];
  if (!res.ok || !/^[0-9a-f]{64}$/.test(word ?? '')) throw new Error(`TronGrid: ${j?.result?.message ?? `HTTP ${res.status}`}`);
  return BigInt(`0x${word}`);
}

// ---- Solana: the associated token account, derived as the token programs do, so the balance is one plain read ----

const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const ATA_PROGRAM = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
const key32 = (b58) => {
  const k = base58Decode(b58);
  if (k.length !== 32) throw new Error('Not a Solana address.');
  return k;
};

// Whether 32 bytes are an ed25519 point, as curve25519-dalek's decompress decides: (y² − 1) / (d·y² + 1) has a square root.
const P = 2n ** 255n - 19n;
const D = (-121665n * modPow(121666n, P - 2n)) % P;
function modPow(b, e) {
  let r = 1n;
  b %= P;
  if (b < 0n) b += P;
  for (; e > 0n; e >>= 1n, b = (b * b) % P) if (e & 1n) r = (r * b) % P;
  return r;
}
export function onCurve(bytes) {
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(i === 31 ? bytes[i] & 0x7f : bytes[i]);
  y %= P;
  const y2 = (y * y) % P;
  const u = (y2 - 1n + P) % P;
  const v = (D * y2 + 1n) % P;
  const ratio = (u * modPow(v, P - 2n)) % P;
  return ratio === 0n || modPow(ratio, (P - 1n) / 2n) === 1n;
}

// findProgramAddress: the first bump, from 255 down, whose hash is off the curve.
export async function associatedTokenAccount(owner, mint, tokenProgram = TOKEN_PROGRAM) {
  const seeds = [key32(owner), key32(tokenProgram), key32(mint)];
  const program = key32(ATA_PROGRAM);
  const marker = new TextEncoder().encode('ProgramDerivedAddress');
  for (let bump = 255; bump >= 0; bump--) {
    const h = await sha256(concat(...seeds, [bump], program, marker));
    if (!onCurve(h)) return base58Encode(h);
  }
  throw new Error('no program address');
}

// An SPL token balance, in base units: what the owner's associated account holds, or nothing when it has none.
export async function solanaTokenBalance(mint, owner, fetcher = fetch) {
  const account = await associatedTokenAccount(owner, mint);
  const res = await fetcher(SOLANA_RPC, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getTokenAccountBalance', params: [account] }),
  });
  const j = await res.json();
  if (j?.result?.value?.amount !== undefined) return BigInt(j.result.value.amount);
  if (/could not find account|Invalid param: could not find/i.test(j?.error?.message ?? '')) return 0n;
  throw new Error(`Solana: ${j?.error?.message ?? `HTTP ${res.status}`}`);
}

// ---- Solana: one USDT or USDC deposit, a legacy transaction built here, compiled as @solana/web3.js compiles one ----

const SYSTEM_PROGRAM = '11111111111111111111111111111111';
const COMPUTE_BUDGET = 'ComputeBudget111111111111111111111111111111';
// Rent for a token account, which the payer leaves in the deposit address's new USDT account if it has none (sol2tron).
export const TOKEN_ACCOUNT_RENT = 2_039_280n;

const compactU16 = (n) => { const out = []; for (;;) { const b = n & 0x7f; n >>= 7; if (n) out.push(b | 0x80); else { out.push(b); return out; } } };
const le = (v, bytes) => { const out = []; let x = BigInt(v); for (let i = 0; i < bytes; i++) { out.push(Number(x & 0xffn)); x >>= 8n; } return out; };

// A legacy message, keys ordered as web3.js's CompiledKeys orders them: the payer, then each instruction's program and accounts in
// the order they appear, grouped as writable signers, read-only signers, writable others, read-only others.
export function compileLegacy(payer, instructions, blockhash) {
  const keys = new Map([[payer, { signer: true, writable: true }]]);
  const add = (k, signer, writable) => {
    const m = keys.get(k) ?? { signer: false, writable: false };
    keys.set(k, { signer: m.signer || signer, writable: m.writable || writable });
  };
  for (const ix of instructions) {
    add(ix.program, false, false);
    for (const a of ix.accounts) add(a.key, a.signer, a.writable);
  }
  const all = [...keys];
  const group = (s, w) => all.filter(([, m]) => m.signer === s && m.writable === w).map(([k]) => k);
  const order = [...group(true, true), ...group(true, false), ...group(false, true), ...group(false, false)];
  const index = (k) => order.indexOf(k);
  const header = [group(true, true).length + group(true, false).length, group(true, false).length, group(false, false).length];
  return Uint8Array.from([
    ...header,
    ...compactU16(order.length), ...order.flatMap((k) => [...key32(k)]),
    ...key32(blockhash),
    ...compactU16(instructions.length),
    ...instructions.flatMap((ix) => [index(ix.program), ...compactU16(ix.accounts.length), ...ix.accounts.map((a) => index(a.key)), ...compactU16(ix.data.length), ...ix.data]),
  ]);
}

// The deposit: a compute budget, the deposit address's token account created if missing (idempotent), and a checked transfer of
// exactly `amount` from the owner's account. Returns the message and the two token accounts.
export async function depositMessage({ owner, depositOwner, mint, decimals, amount, blockhash, cuLimit = 80_000, microLamports = 50_000 }) {
  const from = await associatedTokenAccount(owner, mint);
  const to = await associatedTokenAccount(depositOwner, mint);
  const instructions = [
    { program: COMPUTE_BUDGET, accounts: [], data: [2, ...le(cuLimit, 4)] },
    { program: COMPUTE_BUDGET, accounts: [], data: [3, ...le(microLamports, 8)] },
    { program: ATA_PROGRAM, accounts: [{ key: owner, signer: true, writable: true }, { key: to, signer: false, writable: true }, { key: depositOwner, signer: false, writable: false }, { key: mint, signer: false, writable: false }, { key: SYSTEM_PROGRAM, signer: false, writable: false }, { key: TOKEN_PROGRAM, signer: false, writable: false }], data: [1] },
    { program: TOKEN_PROGRAM, accounts: [{ key: from, signer: false, writable: true }, { key: mint, signer: false, writable: false }, { key: to, signer: false, writable: true }, { key: owner, signer: true, writable: false }], data: [12, ...le(amount, 8), decimals] },
  ];
  return { message: compileLegacy(owner, instructions, blockhash), from, to, fee: 5000n + (BigInt(cuLimit) * BigInt(microLamports)) / 1_000_000n };
}

// A transaction with one signature: zeros until the wallet signs.
export const withSignature = (message, signature = new Uint8Array(64)) => Uint8Array.from([...compactU16(1), ...signature, ...message]);
export const b64 = (bytes) => { let s = ''; for (const b of bytes) s += String.fromCharCode(b); return btoa(s); };
export const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

export async function solanaRpc(method, params = [], fetcher = fetch) {
  const res = await fetcher(SOLANA_RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const j = await res.json();
  if (j?.error || !res.ok) throw new Error(`Solana: ${j?.error?.message ?? `HTTP ${res.status}`}`);
  return j.result;
}

// ---- Tron: a TRC-20 transfer, built by TronGrid and decoded and checked here before the wallet sees it (sol2tron's tron.js) ----

const TRIGGER_SMART_CONTRACT = 31;
const hexToBytes = (h) => Uint8Array.from((h.replace(/^0x/, '').match(/../g) ?? []).map((x) => parseInt(x, 16)));
export const tronAddress = async (body21) => base58Encode(concat(body21, (await sha256(await sha256(body21))).slice(0, 4)));

// Reads the fields of one protobuf message: { [field number]: [values] }, each a bigint (varint, fixed) or bytes (length-delimited).
export function readProto(bytes) {
  const fields = {};
  let i = 0;
  const varint = () => {
    let v = 0n, shift = 0n;
    for (;;) {
      if (i >= bytes.length) throw new Error('truncated protobuf');
      const b = bytes[i++];
      v |= BigInt(b & 0x7f) << shift;
      if (!(b & 0x80)) return v;
      shift += 7n;
      if (shift > 63n) throw new Error('bad varint');
    }
  };
  while (i < bytes.length) {
    const key = varint();
    const field = Number(key >> 3n), wire = Number(key & 7n);
    let value;
    if (wire === 0) value = varint();
    else if (wire === 2) {
      const len = Number(varint());
      if (i + len > bytes.length) throw new Error('truncated protobuf');
      value = bytes.slice(i, i + len);
      i += len;
    } else if (wire === 1 || wire === 5) {
      const n = wire === 1 ? 8 : 4;
      if (i + n > bytes.length) throw new Error('truncated protobuf');
      value = bytes.slice(i, i + n).reduceRight((acc, b) => acc * 256n + BigInt(b), 0n);
      i += n;
    } else throw new Error(`unsupported protobuf wire type ${wire}`);
    (fields[field] ??= []).push(value);
  }
  return fields;
}
const one = (f, n, what) => {
  const v = f[n];
  if (!v) return undefined;
  if (v.length !== 1) throw new Error(`the transaction has ${v.length} ${what}`);
  return v[0];
};

// Decodes Transaction.raw as a TriggerSmartContract call; throws on anything else.
export async function decodeTrigger(rawHex) {
  const raw = readProto(hexToBytes(rawHex));
  const contracts = raw[11] ?? [];
  if (contracts.length !== 1) throw new Error(`the transaction has ${contracts.length} contracts, not 1`);
  for (const n of [9, 10, 12]) if (raw[n]) throw new Error(`the transaction carries unexpected field ${n}`);
  const c = readProto(contracts[0]);
  const type = Number(one(c, 1, 'types') ?? 0n);
  if (type !== TRIGGER_SMART_CONTRACT) throw new Error(`the transaction is of type ${type}, not a contract call`);
  if (c[3] || c[4]) throw new Error('the transaction carries an unexpected provider or contract name');
  const permission = Number(one(c, 5, 'permission ids') ?? 0n);
  const any = readProto(one(c, 2, 'parameters'));
  const typeUrl = new TextDecoder().decode(one(any, 1, 'type urls'));
  if (typeUrl !== 'type.googleapis.com/protocol.TriggerSmartContract') throw new Error(`unexpected parameter type ${typeUrl}`);
  const t = readProto(one(any, 2, 'values'));
  if (t[5] || t[6]) throw new Error('the call sends a TRC-10 token');
  return {
    expiration: Number(one(raw, 8, 'expirations') ?? 0n),
    feeLimit: one(raw, 18, 'fee limits') ?? 0n,
    permission,
    owner: await tronAddress(one(t, 1, 'owners')),
    contract: await tronAddress(one(t, 2, 'contract addresses')),
    callValue: one(t, 3, 'call values') ?? 0n,
    data: hex(one(t, 4, 'call data') ?? new Uint8Array()),
  };
}

// The check every transaction from the node passes before the wallet sees it: the bytes it signs, and the JSON it shows, say
// exactly what was asked. `want`: { owner, contract, data (hex, no 0x), maxFeeLimit, now (ms) }. Throws naming the field.
export async function checkTronTx(tx, want) {
  if (!tx?.raw_data_hex || !tx.txID || !tx.raw_data) throw new Error('The Tron node returned no transaction.');
  const d = await decodeTrigger(tx.raw_data_hex);
  const bad = (field) => { throw new Error(`The Tron node returned a different transaction than requested (${field}). Nothing was signed.`); };
  if (hex(await sha256(hexToBytes(tx.raw_data_hex))) !== tx.txID.toLowerCase()) bad('transaction id');
  if (d.owner !== want.owner) bad('sender');
  if (d.contract !== want.contract) bad('contract');
  if (d.data !== want.data.toLowerCase()) bad('call data');
  if (d.callValue !== BigInt(want.callValue ?? 0)) bad('TRX sent');
  if (d.feeLimit <= 0n || d.feeLimit > BigInt(want.maxFeeLimit)) bad('fee limit');
  if (d.permission !== 0) bad('permission');
  if (!(d.expiration > want.now && d.expiration <= want.now + 10 * 60_000)) bad('expiration');
  const j = tx.raw_data;
  const v = j.contract?.[0]?.parameter?.value ?? {};
  const addr = async (a) => (a?.startsWith?.('T') ? a : a ? tronAddress(hexToBytes(a)) : undefined);
  if (j.contract?.length !== 1 || j.contract[0].type !== 'TriggerSmartContract') bad('displayed type');
  if ((await addr(v.owner_address)) !== d.owner || (await addr(v.contract_address)) !== d.contract) bad('displayed addresses');
  if ((v.data ?? '').toLowerCase() !== d.data) bad('displayed call data');
  if (BigInt(v.call_value ?? 0) !== d.callValue || BigInt(j.fee_limit ?? 0) !== d.feeLimit || Number(j.expiration) !== d.expiration) bad('displayed amounts');
  return d;
}

// TRC-20 transfer(address,uint256) call data, hex without 0x.
export const trc20Transfer = async (to, amount) => `a9059cbb${hex(await tronBody(to)).padStart(64, '0')}${BigInt(amount).toString(16).padStart(64, '0')}`;

// TronGrid limits callers without a key (HTTP 429), so a refusal or an outage there is asked again of publicnode's node, which
// sol2tron's page uses too.
export const TRON_APIS = [TRON_API, 'https://tron-rpc.publicnode.com'];
export async function tronApi(path, body, fetcher = fetch) {
  let last;
  for (const base of TRON_APIS) {
    try {
      const res = await fetcher(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      if (res.ok) return res.json();
      last = new Error(`${base === TRON_API ? 'TronGrid' : 'Tron node'}: HTTP ${res.status}`);
    } catch (e) {
      last = e;
    }
  }
  throw last;
}

// A read-only call on Tron, as TronGrid runs it: the returned words as hex (no 0x) and the energy it used. Addresses are both
// base58 (T…) or both hex with Tron's 41 prefix. Throws with Tron's own reason when the call would revert.
export async function tronConstant(contract, data, owner, callValue = 0n, fetcher = fetch) {
  const r = await tronApi('/wallet/triggerconstantcontract', { owner_address: owner, contract_address: contract, data: data.replace(/^0x/, ''), call_value: Number(callValue), visible: owner.startsWith('T') }, fetcher);
  if (r?.result?.result !== true) {
    const why = r?.result?.message ? new TextDecoder().decode(Uint8Array.from(r.result.message.match(/../g) ?? [], (x) => parseInt(x, 16))) : 'no reason given';
    throw new Error(`Tron says the call would fail (${why || r?.result?.code}).`);
  }
  return { out: r.constant_result?.[0] ?? '', energy: BigInt(r.energy_used ?? 0) };
}

// Where a signed Solana transaction is sent: Pocket Network and publicnode, both of which take one from a page (checked 2026-11-29),
// so one that drops it doesn't lose it. The signature is the transaction's id either way.
export const SOLANA_SEND = [SOLANA_RPC, 'https://solana-rpc.publicnode.com'];
export async function solanaSend(signedB64, fetcher = fetch) {
  const tries = await Promise.allSettled(SOLANA_SEND.map(async (url) => {
    const res = await fetcher(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'sendTransaction', params: [signedB64, { encoding: 'base64', preflightCommitment: 'confirmed', maxRetries: 10 }] }) });
    const j = await res.json();
    if (j?.error || !res.ok) throw new Error(j?.error?.message ?? `HTTP ${res.status}`);
    return j.result;
  }));
  const ok = tries.find((t) => t.status === 'fulfilled');
  if (!ok) throw new Error(`Solana refused the transaction: ${tries[0].reason?.message}`);
  return ok.value;
}
