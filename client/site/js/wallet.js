// The Polygon wallet: extensions announced through EIP-6963 (or the one at window.ethereum), or a phone through WalletConnect. The
// page holds no Polygon key. It asks the wallet to send a call it built, `{to, data}`, after checking it would succeed.
import { NETWORK } from './config.js';
import { WC_SOLANA, WC_TRON, b64 } from './nonevm.js';

const found = new Map();

// EIP-6963: each extension announces itself with a name and its own provider, so several can be installed without fighting over
// window.ethereum. Wallets answer either event, whichever side loads first.
window.addEventListener('eip6963:announceProvider', (e) => {
  const { info, provider } = e.detail ?? {};
  if (info?.uuid && provider?.request) found.set(info.uuid, { name: info.name, icon: info.icon, provider });
});
window.dispatchEvent(new Event('eip6963:requestProvider'));

export function extensionWallets() {
  const list = [...found.values()];
  // An older extension that only sets window.ethereum.
  if (!list.length && window.ethereum?.request) list.push({ name: window.ethereum.isMetaMask ? 'MetaMask' : 'Browser wallet', provider: window.ethereum });
  return list;
}

// The page's own chain, Polygon. A call can name another, such as Base for the EURC swap: { chainId, chainParams, walletConnectChain }.
const HOME = () => ({ chainId: NETWORK.chainId, chainParams: NETWORK.chainParams, walletConnectChain: NETWORK.walletConnectChain });
const hexChain = (chain) => `0x${chain.chainId.toString(16)}`;

// Asks the wallet to use `chain`, adding it if the wallet doesn't know it (EIP-3085, EIP-3326).
async function onChain(provider, chain = HOME()) {
  if ((await provider.request({ method: 'eth_chainId' })) === hexChain(chain)) return;
  try {
    await provider.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: hexChain(chain) }] });
  } catch (e) {
    if (e?.code !== 4902 && !/unrecognized|not added|unknown chain/i.test(e?.message ?? '')) throw e;
    await provider.request({ method: 'wallet_addEthereumChain', params: [chain.chainParams] });
  }
  if ((await provider.request({ method: 'eth_chainId' })) !== hexChain(chain)) throw new Error(`Switch the wallet to ${chain.chainParams.chainName}.`);
}

// A wallet the page can use: its name, its address, and `send`, which returns the transaction's hash.
function wrap(name, address, provider) {
  return {
    name,
    address,
    send: async ({ to, data, value = '0x0', chain = HOME() }) => {
      await onChain(provider, chain);
      return provider.request({ method: 'eth_sendTransaction', params: [{ from: address, to, data, value }] }, chain);
    },
    // An EIP-712 signature, on `chain`: wallets check the typed data's chain id against the one they are on.
    signTypedData: async (typed, chain = HOME()) => {
      await onChain(provider, chain);
      return provider.request({ method: 'eth_signTypedData_v4', params: [address, JSON.stringify(typed)] }, chain);
    },
  };
}

// silent reconnects only if the wallet already trusts this page, with no prompt.
export async function connectExtension(w, silent = false) {
  const accounts = await w.provider.request({ method: silent ? 'eth_accounts' : 'eth_requestAccounts' });
  const address = accounts?.[0];
  if (!address) throw new Error(`${w.name} gave no account.`);
  if (!silent) await onChain(w.provider);
  return wrap(w.name, address, w.provider);
}

// Loaded only when someone picks WalletConnect, or used it last time, because it is large and needs Reown's relay.
// One client for the page, per project. Each SignClient.init starts its own WalletConnect core on the same storage and relay, so with
// two (one restoring the last session at load, one connecting) the wallet's answer could reach the one that hadn't asked. It dropped
// it ("No matching key. proposal"), and the page never saw the wallet connect. The promise is kept, so calls that overlap share it.
const clients = new Map();
function walletConnectClient(projectId) {
  if (!clients.has(projectId)) {
    const made = import('../vendor/walletconnect.js').then(({ SignClient }) => SignClient.init({
      projectId,
      metadata: {
        name: 'liq2any', description: 'Trustless swaps between USDt on Liquid and USDT0 on Polygon',
        url: new URL('.', location.href).href, icons: [],
      },
    }));
    // A failed start, such as the relay being unreachable, can be tried again.
    made.catch(() => clients.delete(projectId));
    clients.set(projectId, made);
  }
  return clients.get(projectId);
}

const METHODS = ['eth_sendTransaction', 'eth_signTypedData_v4', 'wallet_switchEthereumChain', 'wallet_addEthereumChain'];
// Other chains a call may go to, asked for as optional, so a wallet that doesn't have them still connects: where EURC is swapped,
// Base, Avalanche and Ethereum, and the chains USDT0's bridge brings it in from (routes.js OFT_IN).
const EXTRA_CHAINS = ['eip155:8453', 'eip155:43114', 'eip155:1', ...[42161, 10, 9745, 80094, 143, 196, 5000, 57073, 130, 999, 1329, 14, 30, 2818, 4326].map((id) => `eip155:${id}`)];

// On mainnet the session also asks, as optional, for the other chains a swap can start from that WalletConnect reaches: Solana and
// Tron (CAIP-2 ids as sol2tron uses them). Their accounts are read for balances and a refund address, and sign a deposit there.
const OTHER_NAMESPACES = {
  solana: { chains: [WC_SOLANA], methods: ['solana_signTransaction'], events: [] },
  tron: { chains: [WC_TRON], methods: ['tron_signTransaction'], events: [] },
};

// The address a session shares on a non-EVM chain, or null.
const accountOn = (session, namespace, chain) => session.namespaces[namespace]?.accounts?.find((a) => a.startsWith(`${chain}:`))?.split(':')[2] ?? null;

function walletConnectWallet(client, session) {
  const chain = NETWORK.walletConnectChain;
  const account = session.namespaces.eip155?.accounts?.find((a) => a.startsWith(`${chain}:`));
  // Since 2.2x WalletConnect asks for every namespace as optional, so a wallet can approve without sharing an account on this chain.
  if (!account) throw new Error(`${session.peer?.metadata?.name ?? 'The wallet'} connected without sharing an account on ${NETWORK.chainParams.chainName}.`);
  const address = account.split(':')[2];
  // A session talks to one chain per request, named in it, so there is nothing to switch: the call's own chain is used.
  let current = chain;
  const provider = {
    request: ({ method, params }, to) => {
      if (method === 'wallet_switchEthereumChain' || method === 'wallet_addEthereumChain') {
        const want = params[0].chainId;
        const caip = `eip155:${Number(want)}`;
        if (!session.namespaces.eip155?.accounts?.some((a) => a.startsWith(`${caip}:`))) {
          return Promise.reject(new Error(`${session.peer?.metadata?.name ?? 'The wallet'} didn't share an account on chain ${Number(want)}. Connect it again, allowing that chain.`));
        }
        current = caip;
        return Promise.resolve(null);
      }
      if (method === 'eth_chainId') return Promise.resolve(`0x${Number(current.split(':')[1]).toString(16)}`);
      return client.request({ topic: session.topic, chainId: to?.walletConnectChain ?? current, request: { method, params } });
    },
  };
  const w = wrap(session.peer.metadata.name, address, provider);
  w.accounts = { solana: accountOn(session, 'solana', WC_SOLANA), tron: accountOn(session, 'tron', WC_TRON) };
  const ask = (chainId, method, params) => client.request({ topic: session.topic, chainId, request: { method, params } });
  // Solana: the unsigned transaction's bytes in; the wallet answers with the signed transaction, or the signature alone.
  w.signSolana = w.accounts.solana && (async (txBytes) => ask(WC_SOLANA, 'solana_signTransaction', { transaction: b64(txBytes) }));
  // Tron: wallets that set tron_method_version "v1" take the transaction itself, older ones expect it nested (sol2tron). Returns the
  // signed transaction, wherever the wallet put it.
  const v1 = session.sessionProperties?.tron_method_version === 'v1';
  w.signTron = w.accounts.tron && (async (tx) => {
    const res = await ask(WC_TRON, 'tron_signTransaction', { address: w.accounts.tron, transaction: v1 ? tx : { transaction: tx } });
    const signed = res?.signature ? res : res?.result?.signature ? res.result : res?.transaction?.signature ? res.transaction : null;
    if (!signed) throw new Error('The wallet returned no signature.');
    return signed;
  });
  return w;
}

export async function connectWalletConnect(projectId, showUri) {
  const client = await walletConnectClient(projectId);
  const { uri, approval } = await client.connect({
    optionalNamespaces: {
      eip155: { chains: [NETWORK.walletConnectChain, ...(NETWORK.name === 'mainnet' ? EXTRA_CHAINS : [])], methods: METHODS, events: ['chainChanged', 'accountsChanged'] },
      ...(NETWORK.name === 'mainnet' ? OTHER_NAMESPACES : {}),
    },
  });
  if (uri) showUri(uri);
  const session = await approval().catch((e) => {
    throw new Error(`Your wallet refused the connection. (${e?.message ?? e})`);
  });
  return walletConnectWallet(client, session);
}

// A session the phone approved earlier and hasn't ended, with no QR code. Null if there is none.
export async function restoreWalletConnect(projectId) {
  const client = await walletConnectClient(projectId);
  const session = client.session.getAll()
    .filter((x) => x.expiry * 1000 > Date.now() && x.namespaces.eip155?.accounts.some((a) => a.startsWith(`${NETWORK.walletConnectChain}:`)))
    .sort((a, b) => b.expiry - a.expiry)[0];
  return session ? walletConnectWallet(client, session) : null;
}
