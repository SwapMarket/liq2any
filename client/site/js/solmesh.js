// The Legacy Mesh from Solana: a send to USDT0's composer on Arbitrum, with hop 2 to Polygon as its compose message, built here
// without @solana/web3.js. Ported from sol2tron's mesh.js (AGPL-3.0, docs/copied.md), which follows the program's source
// (LayerZero-Labs/usdt-native-mesh@4ce9a59, the verified build of Fuww9mfc…ZXf7) and resolves the LayerZero endpoint's accounts as
// Tether's @tetherto/wdk-protocol-bridge-usdt0-solana does (Apache-2.0). Changed here: the destination is Arbitrum, the compose
// message is set, and the transaction is a v0 message compiled as web3.js's MessageV0.compile compiles one.
//
// Checked 2026-12-01 against a real send of this kind (4wG5Vx…v7Xn): its instruction is `send` with dstEid 30110, `to` the composer,
// options with only the compose (500,000 gas and hop 2's ETH), `compose_msg` Some(hop 2's SendParam), and the fee in lamports.
import * as NE from './nonevm.js';

export const PROGRAM = 'Fuww9mfc8ntAwxPUzFia7VJFAdvLppyZwhPJoXySZXf7';
export const OFT_STORE = 'HyXJcgYpURfDhgzuyRL7zxP4FhLg7LZQMeDrR4MXZcMN';
export const ENDPOINT = '76y77prsiCMvXMjuoZ5VRrhG5qYBrUMYTE5WgHqgjEn6';
export const ULN = '7a4WjyR8VZ7yZz5XJAKm39BUGn5iT9CKcv2pmG9tdXVH';
export const USDT_MINT = 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB';
const SYSTEM = '11111111111111111111111111111111';
const ALT_PROGRAM = 'AddressLookupTab1e1111111111111111111111111';
const COMPUTE_BUDGET = 'ComputeBudget111111111111111111111111111111';
export const ARBITRUM_EID = 30110;
// The mesh's adapter on Arbitrum, as the Solana peer config for 30110 stores it.
export const ARBITRUM_PEER = `${'0'.repeat(24)}77652d5aba086137b595875263fc200182919b92`;
// Quotes made before a wallet is connected simulate with the mesh's upgrade authority as fee payer, a funded system account
// (sol2tron). Never sent anything.
export const QUOTE_PAYER = 'VHPQq7vmhCsTE6T5YKyEFRGL1krwyMzU54CJVXDwa33';

const DISC = {
  oftStore: 'c3d76886b9c3f072', peerConfig: 'b59d56c621c15ecb', quoteSend: 'cf0031d6a0d34cd3', send: '66fb14bb414b0c45',
  ulnSettings: 'e2c764fd2673a79a', sendLibraryConfig: '3dee1f48fb7542b0', ulnSendConfig: '5bdd878983c7ae19',
  executorConfig: '8611e2180aad9d4e', dvnConfig: '31512162eaa85d49',
};

const hexBytes = (h) => Uint8Array.from((h.replace(/^0x/, '').match(/../g) ?? []).map((x) => parseInt(x, 16)));
const toHex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
const enc = (s) => new TextEncoder().encode(s);
const be32 = (n) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n, false); return b; };
const key = (b58) => NE.base58Decode(b58).length === 32 ? NE.base58Decode(b58) : (() => { throw new Error(`bad key ${b58}`); })();
const b58 = (bytes) => NE.base58Encode(bytes);

// ---- Borsh ----

class Reader {
  constructor(bytes, disc) {
    this.b = bytes;
    this.v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.o = 0;
    if (disc && toHex(this.bytes(8)) !== disc) throw new Error('unexpected account type');
  }
  need(n) { if (this.o + n > this.b.length) throw new Error('truncated account'); }
  bytes(n) { this.need(n); const out = this.b.subarray(this.o, this.o + n); this.o += n; return out; }
  u8() { return this.bytes(1)[0]; }
  bool() { return this.u8() !== 0; }
  u16() { this.need(2); const x = this.v.getUint16(this.o, true); this.o += 2; return x; }
  u32() { this.need(4); const x = this.v.getUint32(this.o, true); this.o += 4; return x; }
  u64() { this.need(8); const x = this.v.getBigUint64(this.o, true); this.o += 8; return x; }
  key() { return b58(this.bytes(32)); }
  vec(f) { const n = this.u32(); return Array.from({ length: n }, () => f()); }
  vecBytes() { return this.bytes(this.u32()); }
  option(f) { return this.u8() ? f() : null; }
}

class Writer {
  constructor() { this.parts = []; }
  raw(b) { this.parts.push(Uint8Array.from(b)); return this; }
  u32(x) { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, x, true); return this.raw(b); }
  u64(x) { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(x), true); return this.raw(b); }
  bool(x) { return this.raw([x ? 1 : 0]); }
  vecBytes(b) { return this.u32(b.length).raw(b); }
  done() { const out = new Uint8Array(this.parts.reduce((n, p) => n + p.length, 0)); let o = 0; for (const p of this.parts) { out.set(p, o); o += p.length; } return out; }
}

export function parseOftStore(data) {
  const r = new Reader(data, DISC.oftStore);
  const s = { tokenMint: r.key(), tokenEscrow: r.key(), endpointProgram: r.key(), bump: r.u8(), feeBalance: r.u64() };
  r.key(); r.key(); r.key(); r.key(); // super admin, planner, lp admin, burn-and-nilify admin
  s.feeBps = BigInt(r.u16());
  s.alt = r.option(() => r.key());
  return s;
}
function parsePeerConfig(data) {
  const r = new Reader(data, DISC.peerConfig);
  return { peerAddress: r.bytes(32) };
}
// Credits: bump, then (eid u32, amount u64) entries. Returns { [eid]: amount }.
export function parseCredits(data) {
  const r = new Reader(data);
  r.bytes(8); r.u8();
  return Object.fromEntries(r.vec(() => [r.u32(), r.u64()]));
}
const parseSendLibraryConfig = (d) => new Reader(d, DISC.sendLibraryConfig).key();
function parseUlnSendConfig(d) {
  const r = new Reader(d, DISC.ulnSendConfig);
  r.u8(); r.u64(); r.u8(); r.u8(); r.u8();
  return { requiredDvns: r.vec(() => r.key()), optionalDvns: r.vec(() => r.key()), maxMessageSize: r.u32(), executor: r.key() };
}
function parseUlnTreasury(d) {
  const r = new Reader(d, DISC.ulnSettings);
  r.u32(); r.key(); r.key(); r.u8(); r.key();
  return r.option(() => { r.option(() => r.key()); return r.key(); }); // native receiver, or null
}
function parseExecutorPriceFeed(d) {
  const r = new Reader(d, DISC.executorConfig);
  r.u8(); r.key();
  for (let i = 0; i < 5; i++) r.vec(() => r.key()); // allow, deny, admins, executors, msglibs
  r.bool(); r.u16();
  return r.key();
}
function parseDvnPriceFeed(d) {
  const r = new Reader(d, DISC.dvnConfig);
  r.u32(); r.u8(); r.vec(() => r.bytes(64)); r.u8();
  r.vec(() => r.key()); r.vec(() => r.key()); r.bool(); r.vec(() => r.key()); r.vec(() => r.key());
  return r.key();
}
// Address lookup table: a 56-byte header, then 32-byte addresses.
function parseAlt(d) {
  if (d.length < 56 || (d.length - 56) % 32) throw new Error('bad lookup table');
  return Array.from({ length: (d.length - 56) / 32 }, (_, i) => b58(d.subarray(56 + 32 * i, 88 + 32 * i)));
}

// findProgramAddressSync: the first bump, from 255 down, whose hash is off the curve.
export async function pda(seeds, program) {
  const marker = enc('ProgramDerivedAddress');
  for (let bump = 255; bump >= 0; bump--) {
    const parts = [...seeds, [bump], key(program), marker];
    const h = new Uint8Array(await crypto.subtle.digest('SHA-256', Uint8Array.from(parts.flatMap((p) => [...p]))));
    if (!NE.onCurve(h)) return b58(h);
  }
  throw new Error('no program address');
}
export const ata = async (owner, mint = USDT_MINT) => pda([key(owner), key('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'), key(mint)], 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL');

// ---- The route on Solana ----

// getMultipleAccounts: [{ owner, data } | null], in order.
export async function fetchAccounts(keys, rpc = NE.solanaRpc) {
  const r = await rpc('getMultipleAccounts', [keys, { encoding: 'base64', commitment: 'confirmed' }]);
  return r.value.map((a) => (a ? { owner: a.owner, data: NE.unb64(a.data[0]) } : null));
}

// Everything a quote and a send to Arbitrum need, each account's owner and type checked.
export async function loadRoute(fetch = fetchAccounts) {
  const [peer, credits, eventAuthority] = await Promise.all([pda([enc('Peer'), be32(ARBITRUM_EID)], PROGRAM), pda([enc('Credits')], PROGRAM), pda([enc('__event_authority')], PROGRAM)]);
  const [storeAcct, peerAcct, creditsAcct] = await fetch([OFT_STORE, peer, credits]);
  const owned = (a, program, what) => { if (!a || a.owner !== program) throw new Error(`${what} not found on Solana`); return a.data; };
  const store = parseOftStore(owned(storeAcct, PROGRAM, 'Legacy Mesh OFT store'));
  if (store.tokenMint !== USDT_MINT) throw new Error('The Legacy Mesh OFT store is not for USDT.');
  if (store.endpointProgram !== ENDPOINT) throw new Error('The Legacy Mesh OFT store uses another LayerZero endpoint.');
  const peerConfig = parsePeerConfig(owned(peerAcct, PROGRAM, 'Legacy Mesh peer'));
  if (toHex(peerConfig.peerAddress) !== ARBITRUM_PEER) throw new Error('The Legacy Mesh peer for Arbitrum is not its adapter.');
  const creditsBy = parseCredits(owned(creditsAcct, PROGRAM, 'Legacy Mesh credits'));
  let lookupTables = [];
  if (store.alt) {
    const [alt] = await fetch([store.alt]);
    lookupTables = [{ key: store.alt, addresses: parseAlt(owned(alt, ALT_PROGRAM, 'Lookup table')) }];
  }
  const endpoint = await endpointRoute(fetch, OFT_STORE, ARBITRUM_EID, peerConfig.peerAddress);
  return { peer, credits, eventAuthority, store, credit: creditsBy[ARBITRUM_EID] ?? 0n, lookupTables, endpoint };
}

async function endpointRoute(fetch, sender, dstEid, receiver) {
  const eid = be32(dstEid), s = key(sender);
  const [sendLibraryConfig, defaultSendLibraryConfig, uln, sendConfig, defaultSendConfig] = await Promise.all([
    pda([enc('SendLibraryConfig'), s, eid], ENDPOINT), pda([enc('SendLibraryConfig'), eid], ENDPOINT), pda([enc('MessageLib')], ULN),
    pda([enc('SendConfig'), eid, s], ULN), pda([enc('SendConfig'), eid], ULN),
  ]);
  const [lib, defLib, sc, defSc, ulnAcct] = await fetch([sendLibraryConfig, defaultSendLibraryConfig, sendConfig, defaultSendConfig, uln]);
  if (!lib || !defLib || lib.owner !== ENDPOINT || defLib.owner !== ENDPOINT) throw new Error('LayerZero send library not set up.');
  let messageLib = parseSendLibraryConfig(lib.data);
  if (messageLib === SYSTEM) messageLib = parseSendLibraryConfig(defLib.data);
  if (messageLib !== uln) throw new Error('Unsupported LayerZero message library.');
  if (!defSc || !ulnAcct || [defSc, ulnAcct, ...(sc ? [sc] : [])].some((a) => a.owner !== ULN)) throw new Error('LayerZero ULN config not found.');
  const defaults = parseUlnSendConfig(defSc.data);
  const custom = sc ? parseUlnSendConfig(sc.data) : null;
  const executor = custom && custom.executor !== SYSTEM ? custom.executor : defaults.executor;
  const pick = (k) => (custom?.[k].length ? custom[k].filter((d) => d !== SYSTEM) : defaults[k]);
  const workers = [executor, ...pick('requiredDvns'), ...pick('optionalDvns')];
  const configs = await fetch(workers);
  const feeds = configs.map((c, i) => {
    if (!c) throw new Error(`LayerZero worker ${workers[i]} not found.`);
    return { program: c.owner, config: workers[i], priceFeed: i === 0 ? parseExecutorPriceFeed(c.data) : parseDvnPriceFeed(c.data) };
  });
  const feedAccts = await fetch(feeds.map((f) => f.priceFeed));
  for (const [i, f] of feeds.entries()) {
    if (!feedAccts[i]) throw new Error(`LayerZero price feed ${f.priceFeed} not found.`);
    f.priceFeedProgram = feedAccts[i].owner;
  }
  const [sendLibraryInfo, endpointSettings, nonce, endpointEventAuthority, ulnEventAuthority] = await Promise.all([
    pda([enc('MessageLib'), key(uln)], ENDPOINT), pda([enc('Endpoint')], ENDPOINT), pda([enc('Nonce'), s, eid, receiver], ENDPOINT),
    pda([enc('__event_authority')], ENDPOINT), pda([enc('__event_authority')], ULN),
  ]);
  return {
    sender, uln, sendLibraryConfig, defaultSendLibraryConfig, sendConfig, defaultSendConfig, workers: feeds, sendLibraryInfo,
    endpointSettings, nonce, endpointEventAuthority, ulnEventAuthority, treasury: parseUlnTreasury(ulnAcct.data),
  };
}

const meta = (k, writable = false, signer = false) => ({ key: k, writable, signer });

function quoteEndpointAccounts(e) {
  return [
    meta(ENDPOINT), meta(ULN), meta(e.sendLibraryConfig), meta(e.defaultSendLibraryConfig), meta(e.sendLibraryInfo), meta(e.endpointSettings),
    meta(e.nonce), meta(e.uln), meta(e.sendConfig), meta(e.defaultSendConfig),
    ...e.workers.flatMap((w) => [meta(w.program), meta(w.config), meta(w.priceFeedProgram), meta(w.priceFeed)]),
  ];
}
function sendEndpointAccounts(payer, e) {
  return [
    meta(ENDPOINT), meta(e.sender), meta(ULN), meta(e.sendLibraryConfig), meta(e.defaultSendLibraryConfig), meta(e.sendLibraryInfo),
    meta(e.endpointSettings), meta(e.nonce, true), meta(e.endpointEventAuthority), meta(ENDPOINT), meta(e.uln), meta(e.sendConfig),
    meta(e.defaultSendConfig), meta(payer, true, true), e.treasury ? meta(e.treasury, true) : meta(ULN), meta(SYSTEM), meta(e.ulnEventAuthority), meta(ULN),
    ...e.workers.flatMap((w) => [meta(w.program), meta(w.config, true), meta(w.priceFeedProgram), meta(w.priceFeed)]),
  ];
}

// SendParam in Borsh: dst_eid, to, amount_ld, min_amount_ld, options, compose_msg (Some), as the program reads it.
function sendParams(w, { to, amount, min, options, compose }) {
  return w.u32(ARBITRUM_EID).raw(to).u64(amount).u64(min).vecBytes(options).raw([1]).vecBytes(compose);
}

// `parts` is the WASM crate's `mesh_in_parts`: { to, options, compose } as hex.
const sendArgs = (parts, amount, min) => ({ to: hexBytes(parts.to), amount, min, options: hexBytes(parts.options), compose: hexBytes(parts.compose) });

export function quoteSendIx(route, parts, amount, min) {
  return { program: PROGRAM, accounts: [meta(OFT_STORE), meta(route.credits), meta(route.peer), ...quoteEndpointAccounts(route.endpoint)], data: [...sendParams(new Writer().raw(hexBytes(DISC.quoteSend)), sendArgs(parts, amount, min)).bool(false).done()] };
}

export async function sendIx(route, owner, parts, amount, min, nativeFee) {
  return {
    program: PROGRAM,
    accounts: [
      meta(owner, false, true), meta(route.peer), meta(OFT_STORE, true), meta(route.credits, true), meta(await ata(owner), true),
      meta(route.store.tokenEscrow, true), meta(route.store.tokenMint), meta('TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'), meta(route.eventAuthority), meta(PROGRAM),
      ...sendEndpointAccounts(owner, route.endpoint),
    ],
    data: [...sendParams(new Writer().raw(hexBytes(DISC.send)), sendArgs(parts, amount, min)).u64(nativeFee).u64(0n).done()],
  };
}

const le = (v, n) => { const out = []; let x = BigInt(v); for (let i = 0; i < n; i++) { out.push(Number(x & 0xffn)); x >>= 8n; } return out; };
export const computeBudget = (units, microLamports) => [
  { program: COMPUTE_BUDGET, accounts: [], data: [2, ...le(units, 4)] },
  { program: COMPUTE_BUDGET, accounts: [], data: [3, ...le(microLamports, 8)] },
];

// Return data: quoteSend's (native fee, lz fee); send's (guid, nonce, fees, amount sent, amount received).
export function decodeQuoteReturn(bytes) {
  if (bytes.length !== 16) throw new Error('unexpected quote return data');
  const r = new Reader(bytes);
  return { nativeFee: r.u64(), lzTokenFee: r.u64() };
}
export function returnDataOf(sim) {
  const [data, encoding] = sim.returnData?.data ?? [];
  if (sim.returnData?.programId !== PROGRAM || encoding !== 'base64') throw new Error('The Legacy Mesh program returned nothing.');
  return NE.unb64(data);
}

// ---- A v0 message, compiled as @solana/web3.js's MessageV0.compile compiles one ----

const compactU16 = (n) => { const out = []; for (;;) { const b = n & 0x7f; n >>= 7; if (n) out.push(b | 0x80); else { out.push(b); return out; } } };

// Keys in first-seen order (the payer, then each instruction's program and its accounts), with signer, writable and invoked flags;
// those a lookup table holds (and that neither sign nor are invoked) are taken from it, writable then read-only, table by table;
// the rest are static, as writable signers, read-only signers, writable others, read-only others.
export function compileV0(payer, instructions, blockhash, lookupTables = []) {
  const metas = new Map([[payer, { signer: true, writable: true, invoked: false }]]);
  const get = (k) => { if (!metas.has(k)) metas.set(k, { signer: false, writable: false, invoked: false }); return metas.get(k); };
  for (const ix of instructions) {
    get(ix.program).invoked = true;
    for (const a of ix.accounts) { const m = get(a.key); m.signer ||= a.signer; m.writable ||= a.writable; }
  }
  const lookups = [];
  const loadedW = [], loadedR = [];
  for (const t of lookupTables) {
    const drain = (want) => {
      const idx = [], keys = [];
      for (const [k, m] of [...metas]) {
        if (m.signer || m.invoked || m.writable !== want) continue;
        const i = t.addresses.indexOf(k);
        if (i < 0 || i > 255) continue;
        idx.push(i); keys.push(k); metas.delete(k);
      }
      return { idx, keys };
    };
    const w = drain(true), r = drain(false);
    if (w.idx.length || r.idx.length) {
      lookups.push({ key: t.key, writable: w.idx, readonly: r.idx });
      loadedW.push(...w.keys); loadedR.push(...r.keys);
    }
  }
  const all = [...metas];
  const group = (s, w) => all.filter(([, m]) => m.signer === s && m.writable === w).map(([k]) => k);
  const statics = [...group(true, true), ...group(true, false), ...group(false, true), ...group(false, false)];
  const header = [group(true, true).length + group(true, false).length, group(true, false).length, group(false, false).length];
  const order = [...statics, ...loadedW, ...loadedR];
  const index = (k) => { const i = order.indexOf(k); if (i < 0) throw new Error(`key ${k} not in the message`); return i; };
  return Uint8Array.from([
    0x80, ...header,
    ...compactU16(statics.length), ...statics.flatMap((k) => [...key(k)]),
    ...key(blockhash),
    ...compactU16(instructions.length),
    ...instructions.flatMap((ix) => [index(ix.program), ...compactU16(ix.accounts.length), ...ix.accounts.map((a) => index(a.key)), ...compactU16(ix.data.length), ...ix.data]),
    ...compactU16(lookups.length),
    ...lookups.flatMap((l) => [...key(l.key), ...compactU16(l.writable.length), ...l.writable, ...compactU16(l.readonly.length), ...l.readonly]),
  ]);
}
