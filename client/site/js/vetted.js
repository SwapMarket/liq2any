// Makers vetted by SwapMarket, by network. To change this list, change this file: its history is the record of who was added and when.
// A key is the maker's full Nostr public key in lowercase hex, as "Maker answering quotes as ..." prints it. Offers are signed
// by that key, so a maker can't take on a listed key without holding it. Being listed says a maker is expected to follow through.
// It doesn't protect funds, because a swap's safety never depends on the maker.
export const VETTED_MAKERS = {
  testnet: [
    // Added 2026-11-28: the VPS maker on Liquid testnet and Amoy.
    { key: '0cfa38072eeaf44dde5352c5130c8763b63785618cc06d217578eac152ce91e6', name: 'SwapMarket test maker' },
  ],
  mainnet: [
    // Added 2026-11-28: the Raspberry Pi maker, first on mainnet.
    { key: 'e1d4db6b08fc2263683eae5b27b775f0b1cc3013000d41fbab6e19c40db556bf', name: 'SwapMarket maker' },
  ],
};

export const vettedMaker = (network, key) => (VETTED_MAKERS[network] ?? []).find((m) => m.key === key) ?? null;

// Whether there is anyone to filter for. With nobody listed, "only vetted makers" would hide every offer.
export const anyVetted = (network) => (VETTED_MAKERS[network] ?? []).length > 0;
