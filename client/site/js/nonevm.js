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
