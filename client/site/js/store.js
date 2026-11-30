// Browser storage. WalletConnect moves localStorage keys containing "walletconnect", "wc@", "wc_" or "wallet_connect" elsewhere,
// so names here avoid those. This holds secrets until a swap settles, which is why the recovery file exists too.
import { storageKey } from './config.js';

const SWAPS = storageKey('liq2any.swaps');
const SETTINGS = storageKey('liq2any.settings');

function read(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem(key)) ?? fallback;
  } catch {
    return fallback;
  }
}

function write(key, value) {
  localStorage.setItem(key, JSON.stringify(value));
}

export const loadSwaps = () => read(SWAPS, {});

export function saveSwap(swap) {
  const all = loadSwaps();
  all[swap.id] = swap;
  write(SWAPS, all);
}

export function removeSwap(id) {
  const all = loadSwaps();
  delete all[id];
  write(SWAPS, all);
}

// One writer per swap. A tick waits on the network, and meanwhile a relay message or a button can change the swap, so each of them
// runs here in turn, starting from what is stored now. Without this, a slow tick saved its old copy over newer facts, such as
// that we had locked, or the maker's one-time signature share.
const queues = new Map();

export function withSwap(id, fn) {
  const next = (queues.get(id) ?? Promise.resolve()).catch(() => {}).then(() => {
    const swap = loadSwaps()[id];
    return swap ? fn(swap) : undefined;
  });
  queues.set(id, next);
  return next;
}

export const loadSettings = () => read(SETTINGS, {});
export const saveSettings = (settings) => write(SETTINGS, settings);

// Onward legs, by order: what was sent where, and how far it got. No secrets: the funds are in the taker's own wallet until sent.
const ONWARD = storageKey('liq2any.onward');
export const loadOnward = (order) => read(ONWARD, {})[order] ?? null;
export function saveOnward(order, leg) {
  const all = read(ONWARD, {});
  all[order] = leg;
  write(ONWARD, all);
}

// Legs from the Polygon wallet with no swap before them, by id, shaped as a swap so the onward card serves both: owner, target,
// recipient and amount. No secrets.
const DIRECT = storageKey('liq2any.direct');
export const loadDirect = () => read(DIRECT, {});
export function saveDirect(rec) {
  const all = read(DIRECT, {});
  all[rec.id] = rec;
  write(DIRECT, all);
}
// Forgotten from History, with its leg: only once finished, which the page checks.
export function forgetDirect(id) {
  const all = read(DIRECT, {});
  delete all[id];
  write(DIRECT, all);
  const legs = read(ONWARD, {});
  delete legs[id];
  write(ONWARD, legs);
}

// Transfers into Polygon before a P→L swap, by id: where the taker was told to pay, and how far it got. No secrets.
const INBOUND = storageKey('liq2any.inbound');
export const loadInbound = () => read(INBOUND, {});
export function saveInbound(rec) {
  const all = read(INBOUND, {});
  all[rec.id] = rec;
  write(INBOUND, all);
}
export function forgetInbound(id) {
  const all = read(INBOUND, {});
  delete all[id];
  write(INBOUND, all);
}
