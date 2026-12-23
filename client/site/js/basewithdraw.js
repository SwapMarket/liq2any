// Base's own bridge, the way back: Base's bridged USDT burned on Base, then the withdrawal proven and finalized on Ethereum through
// Base's OptimismPortal, which releases Ethereum's USDT from the L1StandardBridge. Read 2026-12-22/23 (sources: verified contracts on
// Sourcify, and a real 20,028 USDT withdrawal sent through Superbridge):
// - the burn: withdrawTo(Base USDT, to, amount, minGas, extraData) on Base's L2StandardBridge 0x42…10; the L2ToL1MessagePasser
//   0x42…16 logs MessagePassed with the withdrawal it stores;
// - the proof: proveWithdrawalTransaction(tx, gameIndex, outputRootProof, withdrawalProof) on the portal (OptimismPortal2 6.0.1),
//   against a dispute game of the respected type (621, Base's AggregateVerifier, one game per 6,000 Base blocks, about 46 minutes
//   after its block), with the storage proof of the withdrawal at the game's block;
// - the release: finalizeWithdrawalTransaction(tx), by the wallet that proved, once a day has passed since the proof
//   (proofMaturityDelaySeconds 86400) and the game has resolved: 5 days after it was made with one proof, as every game has had.
// The real one: burned at Base block 70516295, its game appeared 46 minutes later, proven 21 minutes after that (414,479 gas), the
// game resolved 5.0 days after it was made, and finalized later (293,282 gas).

import { keccak256 } from './keccak.js';

export const WITHDRAW = {
  l2Bridge: '0x4200000000000000000000000000000000000010',
  messagePasser: '0x4200000000000000000000000000000000000016',
  portal: '0x49048044D57e1C92A77f79988d21Fa8fAF74E97e',
  // Every withdrawal the L2 bridge sends goes through the messengers: from Base's L2CrossDomainMessenger 0x42…07 to its
  // L1CrossDomainMessenger on Ethereum, which calls the L1StandardBridge to release the USDT (as in the real withdrawal's log).
  l2Messenger: '0x4200000000000000000000000000000000000007',
  l1Messenger: '0x866E82a600A1414e583f7F13623F1aC5d58b0Afa',
  factory: '0x43edB88C4B80fDD2AdFF2412A7BebF9dF42cB40e',
  // The portal's anchorStateRegistry() (read 2026-12-23): isGameClaimValid(game) is what its checkWithdrawal asks before a release.
  anchorRegistry: '0x909f6cf47ed12f010A796527f562bFc26C7F4E72',
  l2Token: '0xfde4C96c8593536E31F229EA8f37b2ADa2699bb2',
  // The gas the release gets on Ethereum; Superbridge's withdrawal above asked 350,000.
  minGas: 350000,
  // MessagePassed(uint256 indexed nonce, address indexed sender, address indexed target, uint256 value, uint256 gasLimit, bytes data,
  // bytes32 withdrawalHash).
  messagePassed: '0x02a52367d10742d8032712c1bb8e0144ff1ec5ffda1ed7d70bb05a2744955054',
  proofMaturitySecs: 86400,
  // What the two Ethereum transactions used in the real withdrawal: for the cost shown before it starts.
  proveGas: 414479n,
  finalizeGas: 293282n,
  // How long it takes, told before it starts: the game (about an hour), its 5 days, and a little.
  secs: 5 * 86400 + 2 * 3600,
  // Base's dispute game type the portal accepts (respectedGameType, read 2026-12-23); a game of another type can't prove.
  gameType: 621,
  // Endpoints that answer eth_getProof for Base blocks days old, with CORS open (tried 2026-12-23: about 2.6 million blocks back);
  // mainnet.base.org keeps only the last few thousand.
  proofRpc: ['https://base.drpc.org', 'https://gateway.tenderly.co/public/base'],
};

// Calls, by selector (cast sig): the portal's and the dispute games'.
export const SEL = {
  paused: '0x5c975abb', respectedGameType: '0x3c9f397c', gameCount: '0x4d1975b4', gameAtIndex: '0xbb8aa1fc',
  l2SequenceNumber: '0x99735e32', rootClaim: '0xbcef3b55', status: '0x200d2ed2', expectedResolution: '0x2845e5bb', createdAt: '0xcf09e0d0',
  provenWithdrawals: '0xbb2c727e', finalizedWithdrawals: '0xa14238e7',
};
// GameStatus: IN_PROGRESS, CHALLENGER_WINS, DEFENDER_WINS.
export const GAME = { inProgress: 0, challengerWins: 1, defenderWins: 2 };

const strip = (hex) => String(hex).toLowerCase().replace(/^0x/, '');
const word = (hex) => strip(hex).padStart(64, '0');
const uint = (v) => BigInt(v).toString(16).padStart(64, '0');
const padded = (hex) => { const h = strip(hex); return h + '0'.repeat((64 - (h.length % 64)) % 64); };
const bytesOf = (hex) => Uint8Array.from(strip(hex).match(/../g) ?? [], (b) => parseInt(b, 16));
const hexOf = (bytes) => `0x${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
export const keccakHex = (hex) => hexOf(keccak256(bytesOf(hex)));
const wordAt = (hex, i) => strip(hex).slice(i * 64, i * 64 + 64);

// withdrawTo(Base USDT, to, amount, minGas, extraData = 0x) on Base's L2StandardBridge.
export const withdrawToData = (to, amount) => `0xa3a79548${word(WITHDRAW.l2Token)}${word(to)}${uint(amount)}${uint(WITHDRAW.minGas)}${uint(0xa0)}${uint(0)}`;

// The withdrawal a MessagePassed log records: { nonce, sender, target, value, gasLimit, data, withdrawalHash }, all as text.
export function parseMessagePassed(log) {
  if (strip(log.address) !== strip(WITHDRAW.messagePasser) || log.topics?.[0] !== WITHDRAW.messagePassed) throw new Error('Not a MessagePassed log');
  const d = strip(log.data);
  const off = Number(BigInt(`0x${wordAt(d, 2)}`)) * 2;
  const len = Number(BigInt(`0x${d.slice(off, off + 64)}`)) * 2;
  return {
    nonce: BigInt(log.topics[1]).toString(), sender: `0x${log.topics[2].slice(-40)}`, target: `0x${log.topics[3].slice(-40)}`,
    value: BigInt(`0x${wordAt(d, 0)}`).toString(), gasLimit: BigInt(`0x${wordAt(d, 1)}`).toString(),
    data: `0x${d.slice(off + 64, off + 64 + len)}`, withdrawalHash: `0x${wordAt(d, 3)}`,
  };
}

// The withdrawal's fields as the ABI lays out the tuple (nonce, sender, target, value, gasLimit, data).
const txBody = (tx) => `${uint(tx.nonce)}${word(tx.sender)}${word(tx.target)}${uint(tx.value)}${uint(tx.gasLimit)}${uint(6 * 32)}${uint(strip(tx.data).length / 2)}${padded(tx.data)}`;
// Hashing.hashWithdrawal: keccak256(abi.encode(nonce, sender, target, value, gasLimit, data)).
export const withdrawalHash = (tx) => keccakHex(txBody(tx));
// The slot that holds it in the L2ToL1MessagePasser's sentMessages mapping, the contract's first slot.
export const storageKey = (hash) => keccakHex(`${word(hash)}${uint(0)}`);
// Hashing.hashOutputRootProof for version 0: what a dispute game claims for a Base block.
export const outputRoot = (stateRoot, storageRoot, blockHash) => keccakHex(`${uint(0)}${word(stateRoot)}${word(storageRoot)}${word(blockHash)}`);

// proveWithdrawalTransaction(tx, gameIndex, (version, stateRoot, messagePasserStorageRoot, latestBlockhash), proof).
export function proveData(tx, gameIndex, root, proof) {
  const head = 7 * 32;
  const txEnc = txBody(tx);
  const nodes = proof.map((p) => `${uint(strip(p).length / 2)}${padded(p)}`);
  let at = nodes.length * 32;
  const offsets = nodes.map((n) => { const o = at; at += n.length / 2; return uint(o); });
  const proofEnc = `${uint(proof.length)}${offsets.join('')}${nodes.join('')}`;
  return `0x4870496f${uint(head)}${uint(gameIndex)}${uint(0)}${word(root.stateRoot)}${word(root.storageRoot)}${word(root.blockHash)}${uint(head + txEnc.length / 2)}${txEnc}${proofEnc}`;
}
// finalizeWithdrawalTransaction(tx).
export const finalizeData = (tx) => `0x8c3152e9${uint(32)}${txBody(tx)}`;
// provenWithdrawals(hash, prover), finalizedWithdrawals(hash), gameAtIndex(i).
export const provenCall = (hash, prover) => `${SEL.provenWithdrawals}${word(hash)}${word(prover)}`;
export const finalizedCall = (hash) => `${SEL.finalizedWithdrawals}${word(hash)}`;
export const gameAtCall = (i) => `${SEL.gameAtIndex}${uint(i)}`;
// isGameClaimValid(game) on the AnchorStateRegistry.
export const claimValidCall = (game) => `0x6c4f4467${word(game)}`;
// (disputeGameProxy, timestamp) of a provenWithdrawals answer; the proxy is zero when it isn't proven by that wallet.
export const readProven = (hex) => ({ game: `0x${wordAt(hex, 0).slice(-40)}`, at: Number(BigInt(`0x${wordAt(hex, 1) || '0'}`)) });
// (gameType, timestamp, proxy) of a gameAtIndex answer.
export const readGameAt = (hex) => ({ type: Number(BigInt(`0x${wordAt(hex, 0)}`)), created: Number(BigInt(`0x${wordAt(hex, 1)}`)), proxy: `0x${wordAt(hex, 2).slice(-40)}` });
export const readUint = (hex) => BigInt(`0x${wordAt(hex, 0) || '0'}`);

// Checks a storage proof (eth_getProof) and a block against the game before anything is sent: the withdrawal stored (value 1) under
// its slot, the proof's storage root the block's withdrawalsRoot (Isthmus), and the output root the game's claim. Returns what the
// proof call needs. The portal checks all of it again on chain.
export function checkProof({ tx, block, proof, rootClaim }) {
  if (word(withdrawalHash(tx)) !== word(tx.withdrawalHash)) throw new Error('The withdrawal doesn\'t hash to what Base logged');
  const key = storageKey(tx.withdrawalHash);
  const slot = proof?.storageProof?.[0];
  if (!slot || word(slot.key) !== word(key)) throw new Error('The storage proof is for another slot');
  if (BigInt(slot.value ?? 0) !== 1n) throw new Error('The withdrawal isn\'t stored at that block');
  if (word(proof.storageHash) !== word(block.withdrawalsRoot)) throw new Error('The storage proof doesn\'t match the block');
  const root = { stateRoot: block.stateRoot, storageRoot: proof.storageHash, blockHash: block.hash };
  if (word(outputRoot(root.stateRoot, root.storageRoot, root.blockHash)) !== word(rootClaim)) throw new Error('The block doesn\'t match the dispute game\'s claim');
  return { root, nodes: slot.proof };
}

// When the release can be sent: a day after the proof, and once the game has resolved (its expected resolution, while it hasn't).
export const releaseAt = (provenAt, gameResolution) => Math.max(provenAt + WITHDRAW.proofMaturitySecs + 1, gameResolution);

// The newest game of Base's respected type, not lost, whose block is at or after `burnBlock`: { index, proxy, block, rootClaim },
// or null while there is none (one comes about every 6,000 Base blocks, 46 minutes after its block). `eth` reads Ethereum; it
// looks at the last `span` games only, newest first, since every type shares the factory's list.
export async function findGame(eth, burnBlock, span = 20) {
  const count = Number(readUint(await eth.call(WITHDRAW.factory, SEL.gameCount)));
  for (let i = count - 1; i >= Math.max(0, count - span); i--) {
    const g = readGameAt(await eth.call(WITHDRAW.factory, gameAtCall(i)));
    if (g.type !== WITHDRAW.gameType) continue;
    const block = Number(readUint(await eth.call(g.proxy, SEL.l2SequenceNumber)));
    if (block < burnBlock) return null;
    if (Number(readUint(await eth.call(g.proxy, SEL.status))) === GAME.challengerWins) continue;
    return { index: i, proxy: g.proxy, block, rootClaim: `0x${wordAt(await eth.call(g.proxy, SEL.rootClaim), 0)}` };
  }
  return null;
}

// Everything the proof needs at the game's block, checked: the header from `base` (any Base reader), the storage proof from the
// first of `proofReaders` that answers.
export async function buildProof(tx, game, base, proofReaders) {
  const tag = `0x${game.block.toString(16)}`;
  const block = await base.rpc('eth_getBlockByNumber', [tag, false]);
  if (!block) throw new Error(`Base has no block ${game.block}`);
  let last;
  for (const r of proofReaders) {
    try {
      const proof = await r.rpc('eth_getProof', [WITHDRAW.messagePasser, [storageKey(tx.withdrawalHash)], tag]);
      return checkProof({ tx, block, proof, rootClaim: game.rootClaim });
    } catch (e) {
      last = e;
    }
  }
  throw last ?? new Error('No endpoint gave the proof');
}
