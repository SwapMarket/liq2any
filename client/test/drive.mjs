// Drives the real page in a real browser, against whatever maker the caller started. Everything is real except the Polygon wallet,
// which is a test wallet that announces itself through EIP-6963 as an extension would, and lives only in this file. It sends
// through anvil, which signs for its own accounts, and for any other once told to act as it.
//
// Run through the daemon's suite:  CLIENT_TEST=1 SCENARIO="browser" cargo test -p liq2any-maker --test e2e -- --ignored --nocapture
import { createServer } from 'node:http';
import { readFileSync, existsSync, mkdtempSync, cpSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { execFile, execFileSync, execSync } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir, homedir } from 'node:os';
import path from 'node:path';
import { chromium } from 'playwright-core';

const env = process.env;
const run = promisify(execFile);
const SITE = path.resolve(import.meta.dirname, '../site');
// A copy stamped as the deploy stamps it (client/stamp.mjs), served untouched under /stamped/.
const STAMPED = mkdtempSync(path.join(tmpdir(), 'liq2any-stamped-'));
cpSync(SITE, STAMPED, { recursive: true });
execFileSync(process.execPath, [path.resolve(import.meta.dirname, '../stamp.mjs'), STAMPED, 'test']);
const rpcArgs = JSON.parse(env.ELEMENTS_ARGS);
const cli = (...args) => run(env.ELEMENTS_CLI, [...rpcArgs, ...args], { maxBuffer: 1 << 26 }).then((r) => r.stdout.trim());
const walletCli = (...args) => cli('-rpcwallet=w', ...args);

// ---- An Esplora API over the node, with the CORS headers the real ones send ----
async function scan(address) {
  for (let i = 0; ; i++) {
    try {
      return JSON.parse(await cli('scantxoutset', 'start', JSON.stringify([`addr(${address})`])));
    } catch (e) {
      if (i > 100 || !String(e.stderr ?? e).includes('already in progress')) throw e;
      await new Promise((r) => setTimeout(r, 100));
    }
  }
}

// A transaction as Esplora lists it under an address, and the addresses it is listed under: every one it pays or spends from,
// with each input's spent output and each output's script, in hex.
async function esploraEntry(t) {
  // Each spent output from those the scan has passed, which in block order come first; the node only for anything else.
  const prevouts = await Promise.all(t.vin.map(async (i) => {
    if (!i.txid) return null;
    const known = outputsSeen.get(`${i.txid}:${i.vout}`);
    if (known) return known;
    // Some the node can't give, such as the genesis block's: that input's spent output is simply unknown.
    const parent = await cli('getrawtransaction', i.txid, '1').then(JSON.parse, () => null);
    return parent?.vout[i.vout]?.scriptPubKey ?? null;
  }));
  t.vout.forEach((o, n) => { if (o.scriptPubKey) outputsSeen.set(`${t.txid}:${n}`, o.scriptPubKey); });
  const entry = {
    txid: t.txid,
    vin: prevouts.map((p) => ({ prevout: p && { scriptpubkey: p.hex, scriptpubkey_address: p.address ?? null } })),
    vout: t.vout.map((o) => ({ scriptpubkey: o.scriptPubKey?.hex, scriptpubkey_address: o.scriptPubKey?.address ?? null })),
  };
  return { entry, addresses: new Set([...t.vout.map((o) => o.scriptPubKey?.address), ...prevouts.map((p) => p?.address)].filter(Boolean)) };
}

async function esplora(pathname, method, body) {
  const m = (re) => re.exec(pathname);
  let x;
  if (pathname === '/blocks/tip/height') return cli('getblockcount');
  if (pathname === '/block-height/0') return cli('getblockhash', '0');
  if ((x = m(/^\/address\/([^/]+)\/utxo$/))) {
    const found = await scan(x[1]);
    const confirmed = found.unspents.map((u) => ({ txid: u.txid, vout: u.vout, status: { confirmed: true, block_height: u.height } }));
    // And, as Esplora lists them, coins still in the mempool, unconfirmed, unless the mempool already spends them.
    const pool = await Promise.all(JSON.parse(await cli('getrawmempool')).map(async (txid) => JSON.parse(await cli('getrawtransaction', txid, '1'))));
    const spent = new Set(pool.flatMap((t) => t.vin.map((i) => `${i.txid}:${i.vout}`)));
    const pending = pool.flatMap((t) => t.vout.filter((o) => o.scriptPubKey?.address === x[1]).map((o) => ({ txid: t.txid, vout: o.n, status: { confirmed: false } })));
    return JSON.stringify([...confirmed, ...pending].filter((u) => !spent.has(`${u.txid}:${u.vout}`)));
  }
  if ((x = m(/^\/tx\/([0-9a-f]+)\/hex$/))) return cli('getrawtransaction', x[1]);
  if ((x = m(/^\/tx\/([0-9a-f]+)\/status$/))) {
    // As Blockstream's Esplora answers: a transaction it has never seen is `{"confirmed":false}`, like one in its mempool.
    const info = await cli('getrawtransaction', x[1], '1').then(JSON.parse, () => null);
    return JSON.stringify({ confirmed: (info?.confirmations ?? 0) > 0 });
  }
  if ((x = m(/^\/address\/([^/]+)\/txs$/))) {
    const tip = Number(await cli('getblockcount'));
    for (; scannedTo <= tip; scannedTo++) {
      const block = JSON.parse(await cli('getblock', await cli('getblockhash', String(scannedTo)), '2'));
      for (const t of block.tx) {
        const { entry, addresses } = await esploraEntry(t);
        for (const a of addresses) txsByAddress.set(a, [...(txsByAddress.get(a) ?? []), entry]);
      }
    }
    // And, as Esplora lists them, those still in the mempool, first.
    const pool = [];
    for (const txid of JSON.parse(await cli('getrawmempool'))) {
      const entry = await esploraEntry(JSON.parse(await cli('getrawtransaction', txid, '1')));
      if (entry.addresses.has(x[1])) pool.push(entry.entry);
    }
    return JSON.stringify([...pool, ...(txsByAddress.get(x[1]) ?? [])]);
  }
  // As Esplora answers it: whether an output is spent, and by which transaction, from the blocks and the mempool.
  if ((x = m(/^\/tx\/([0-9a-f]{64})\/outspend\/(\d+)$/))) {
    const spends = (t) => t.vin?.some((i) => i.txid === x[1] && i.vout === Number(x[2]));
    for (const txid of JSON.parse(await cli('getrawmempool'))) {
      if (spends(JSON.parse(await cli('getrawtransaction', txid, '1')))) return JSON.stringify({ spent: true, txid });
    }
    const tip = Number(await cli('getblockcount'));
    for (let h = tip; h >= 0; h--) {
      const block = JSON.parse(await cli('getblock', await cli('getblockhash', String(h)), '2'));
      const t = block.tx.find(spends);
      if (t) return JSON.stringify({ spent: true, txid: t.txid });
    }
    return JSON.stringify({ spent: false });
  }
  if (pathname === '/tx' && method === 'POST') return cli('sendrawtransaction', body);
  throw new Error(`no such path ${pathname}`);
}

function serve(handler) {
  return new Promise((resolve) => {
    const server = createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

let loseBroadcastReply = false;
const txsByAddress = new Map();
// Every output the scan has passed, by "txid:vout": an input's spent output, without asking the node for its parent.
const outputsSeen = new Map();
let scannedTo = 0;
const shim = await serve(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  res.setHeader('access-control-allow-origin', '*');
  try {
    const reply = await esplora(new URL(req.url, 'http://x').pathname.replace(/^\/[ab]/, ''), req.method, body);
    // The transaction went out, and the page never hears so.
    if (req.method === 'POST' && loseBroadcastReply) {
      loseBroadcastReply = false;
      req.socket.destroy();
      return;
    }
    res.end(reply);
  } catch (e) {
    res.statusCode = 400;
    res.end(String(e.stderr ?? e.message));
  }
});

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.svg': 'image/svg+xml' };
// ---- Polygon: anvil, and a second endpoint in front of it, as a second provider would be ----
const RPC = env.POLYGON_RPC;
async function polygonRpc(method, params = []) {
  const res = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const body = await res.json();
  if (body.error) throw Object.assign(new Error(body.error.message), { code: body.error.code, data: body.error.data });
  return body.result;
}
const second = await serve(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  res.setHeader('access-control-allow-origin', '*');
  res.setHeader('access-control-allow-headers', 'content-type');
  if (req.method === 'OPTIONS') return res.end();
  const reply = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
  res.setHeader('content-type', 'application/json');
  res.end(await reply.text());
});
const SECOND_RPC = `http://127.0.0.1:${second.port}/`;
const CHAIN_ID = Number(await polygonRpc('eth_chainId'));

const config = {
  name: env.NETWORK_NAME, regtest: true, genesis: await cli('getblockhash', '0'), usdt: env.USDT, lbtc: env.LBTC,
  esplora: [`http://127.0.0.1:${shim.port}/a`, `http://127.0.0.1:${shim.port}/b`], relays: [env.RELAY_URL],
  // One endpoint, so the claim's consent box shows. Settings adds the second, which the claim then waits on.
  polygon: [RPC],
  // Only the local chain: a fallback would reach a real network.
  polygonFallbacks: [],
  chainId: CHAIN_ID,
  chainParams: { chainId: `0x${CHAIN_ID.toString(16)}`, chainName: 'Anvil', nativeCurrency: { name: 'POL', symbol: 'POL', decimals: 18 }, rpcUrls: [RPC], blockExplorerUrls: ['https://example.invalid'] },
  walletConnectChain: `eip155:${CHAIN_ID}`,
  escrow: env.ESCROW,
  token: env.TOKEN,
  pollMs: 1000,
  // The suite's maker locks for 90 s on Polygon, and asks a taker's lock to leave 120 s, so that failures play out in minutes.
  claimCutoffSecs: 20,
  p2lLockMarginSecs: 300,
  rules: { l2p_min_blocks: 420, l2p_max_blocks: 540, p2l_min_blocks: 50, p2l_max_blocks: 150, l2p_min_window_secs: 30, l2p_max_window_secs: 120, p2l_max_window_secs: 1000 },
};
// The makers this page treats as vetted. The suite's maker has a new key each run, so the list is set once it's known.
let vetted = [];
const site = await serve((req, res) => {
  const pathname = new URL(req.url, 'http://x').pathname;
  if (pathname.startsWith('/stamped/')) {
    const file = path.join(STAMPED, pathname.slice('/stamped'.length).replace(/^\/$/, '/index.html'));
    if (!file.startsWith(STAMPED) || !existsSync(file)) {
      res.statusCode = 404;
      res.end();
      return;
    }
    res.setHeader('content-type', TYPES[path.extname(file)] ?? 'application/octet-stream');
    res.end(readFileSync(file));
    return;
  }
  const rel = pathname.replace(/^\/$/, '/index.html');
  const file = path.join(SITE, rel);
  if (!file.startsWith(SITE) || !existsSync(file)) {
    res.statusCode = 404;
    res.end();
    return;
  }
  let data = readFileSync(file);
  if (rel === '/js/config.js') data = `${data}\nObject.assign(NETWORK, ${JSON.stringify(config)});\n`;
  if (rel === '/js/vetted.js') data = `${data}\nVETTED_MAKERS[${JSON.stringify(env.NETWORK_NAME)}] = ${JSON.stringify(vetted.map((key) => ({ key, name: 'test' })))};\n`;
  // The real page allows https and wss only. These endpoints are local, so only this test relaxes it.
  if (rel === '/index.html') data = String(data).replace("connect-src 'self' https: wss:;", 'connect-src * ws: http:;');
  res.setHeader('content-type', TYPES[path.extname(file)] ?? 'application/octet-stream');
  res.end(data);
});

// ---- The test wallet ----
const ownerAddress = env.TAKER_POLYGON;

// A new address that has never sent anything, given test POL or not. Anvil sends for it once told to act as it.
async function freshWallet(pol = true) {
  const address = `0x${randomBytes(20).toString('hex')}`;
  await polygonRpc('anvil_impersonateAccount', [address]);
  if (pol) await polygonRpc('anvil_setBalance', [address, '0xde0b6b3a7640000']);
  return { address };
}

const executable = env.CHROME
  ?? String(execSync(`ls ${path.join(homedir(), '.cache/ms-playwright')}/chromium_headless_shell-*/*/chrome-headless-shell | head -1`)).trim();

const browser = await chromium.launch({ executablePath: executable, args: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--no-proxy-server'] });
const shots = mkdtempSync(path.join(env.SHOTS_DIR ?? tmpdir(), 'client-'));
console.log(`    screenshots in ${shots}`);

async function newPage(viewport = { width: 1200, height: 1000 }, beforeLoad = null, phone = false, who = { address: ownerAddress }) {
  const { deviceScaleFactor, ...size } = viewport;
  const context = await browser.newContext({ acceptDownloads: true, viewport: size, ...(deviceScaleFactor ? { deviceScaleFactor } : {}), permissions: ['clipboard-read', 'clipboard-write'], ...(phone ? { hasTouch: true, isMobile: true } : {}) });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('console', (m) => { if (m.type() === 'warning') console.log(`    page: ${m.text().slice(0, 300)}`); });
  page.errors = errors;
  // What the wallet sends goes to anvil from this address. Anything else it is asked goes to anvil as it is.
  await page.exposeFunction('testWalletRequest', async (method, params) => {
    try {
      return { result: await polygonRpc(method, params) };
    } catch (e) {
      return { error: { message: e.message, code: e.code } };
    }
  });
  if (!phone) await page.addInitScript(({ address, chainId }) => {
    const chain = `0x${chainId.toString(16)}`;
    const provider = {
      request: async ({ method, params }) => {
        if (method === 'eth_accounts') {
          window.testWalletSilent = true;
          return localStorage.getItem('test.refuseSilent') ? [] : [address];
        }
        if (method === 'eth_requestAccounts') {
          window.testWalletSilent = false;
          const refuse = localStorage.getItem('test.refuseConnect');
          if (refuse === 'person') throw Object.assign(new Error('User rejected the request'), { code: 4001 });
          if (refuse === 'broken') throw new Error('Unexpected wallet failure');
          return [address];
        }
        if (method === 'eth_chainId') return chain;
        if (method === 'wallet_switchEthereumChain' || method === 'wallet_addEthereumChain') return null;
        if (method === 'eth_sendTransaction') {
          // A person takes a moment to approve.
          await new Promise((r) => setTimeout(r, Number(localStorage.getItem('test.signDelay') ?? 0)));
          if (params[0].from.toLowerCase() !== address.toLowerCase()) throw new Error("not this wallet's account");
        }
        const { result, error } = await window.testWalletRequest(method, params);
        if (error) throw Object.assign(new Error(error.message), { code: error.code });
        return result;
      },
    };
    const announce = () => window.dispatchEvent(new CustomEvent('eip6963:announceProvider', {
      detail: Object.freeze({ info: { uuid: 'test-wallet', name: 'Test Wallet', icon: 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"/>', rdns: 'test.wallet' }, provider }),
    }));
    window.addEventListener('eip6963:requestProvider', announce);
    announce();
  }, { address: who.address, chainId: CHAIN_ID });
  // Only test networks exist until the escrow is on mainnet. A test can still store a choice, which the page must ignore.
  await page.addInitScript(() => { if (localStorage.getItem('liq2any.network') === null) localStorage.setItem('liq2any.network', 'testnet'); });
  if (beforeLoad) await beforeLoad(page);
  await page.goto(`http://127.0.0.1:${site.port}/`, { waitUntil: 'commit' });
  return page;
}

const step = (t) => console.log(`    ${t}`);
// A tab on a phone, behind the burger. The page may still be starting, before its menu answers a tap: tapped until it opens.
async function phoneTab(page, tab) {
  const link = page.locator(`.tab[data-tab="${tab}"]`);
  for (let i = 0; i < 20 && !(await link.isVisible()); i++) {
    await page.locator('#burger').click();
    await link.waitFor({ timeout: 500 }).catch(() => {});
  }
  await link.click();
}
async function connectTestWallet(page) {
  const go = page.locator('#go', { hasText: 'Connect a Polygon wallet' });
  await go.waitFor({ timeout: 15000 });
  // With a wallet in this browser, a phone wallet is one more button away.
  await page.locator('#view .walletconnect-qr').waitFor({ timeout: 15000 });
  await go.click();
  await page.getByRole('link', { name: 'disconnect' }).waitFor({ timeout: 5000 });
  await page.locator('#view .walletconnect-qr').waitFor({ state: 'hidden', timeout: 5000 });
  // Once connected, the wallet's tUSDT0 and POL show beside it.
  await page.locator('.wallet-balances', { hasText: /^ · [\d,.]+ tUSDT0 · \d+\.\d{4} POL$/ }).first().waitFor({ timeout: 30000 });
}
const state = (page) => page.locator('.swap-card').first().getAttribute('data-state');
const waitState = (page, want, ms = 240000) => page.locator(`.swap-card[data-state="${want}"]`).first().waitFor({ timeout: ms });

// Logs get pasted into chats. After a real swap, none of its secrets may be in them, in any form the page knows.
async function checkLogs(page) {
  const { text, swaps } = await page.evaluate(() => ({
    text: localStorage.getItem('liq2any.logs') ?? '',
    swaps: Object.values(JSON.parse(localStorage.getItem('liq2any.swaps') ?? '{}')),
  }));
  if (!text.includes('->')) throw new Error('the log has no swap states in it');
  for (const s of swaps) {
    for (const v of [s.secrets.lock_secret, s.secrets.taker_sk, s.secrets.blinding_key, s.nostr.secret, s.claim_tx]) {
      if (v && text.includes(v)) throw new Error('a secret reached the log');
    }
  }
}

// Settings opens from the gear on the swap form or on a swap's card.
async function openSettings(page) {
  await page.locator('.gear:visible').first().click();
}

async function checkSettingsLogs(page) {
  await openSettings(page);
  await page.locator('#logs-download').waitFor();
  const [file] = await Promise.all([page.waitForEvent('download'), page.locator('#logs-download').click()]);
  const saved = readFileSync(await file.path(), 'utf8');
  if (!saved.includes('started, build')) throw new Error(`the downloaded log is wrong: ${saved.slice(0, 200)}`);
  await page.screenshot({ path: path.join(shots, 'settings.png') });
  await page.locator('#logs-delete').click();
  if (!(await page.locator('#logs-note').innerText()).includes('deleted')) throw new Error('the logs were not deleted');
  await page.getByRole('button', { name: 'Cancel' }).click();
}

// The Liquid sources are chosen from a list, or typed in: what is saved is what is shown next time, and the defaults come back.
async function settingsSources() {
  const page = await newPage();
  await openSettings(page);
  const hosts = await page.locator('#s-e2 option').allInnerTexts();
  if (hosts.length !== 3 || hosts.at(-1) !== 'Other…') throw new Error(`the second source's choices: ${hosts.join(', ')}`);
  if (!(await page.locator('#s-e2-other').isHidden())) throw new Error('the box for another source shows before Other is chosen');
  await page.locator('#s-e2').selectOption('other');
  await page.locator('#s-e2-other').fill('https://example.invalid/api');
  await page.getByRole('button', { name: 'Save' }).click();
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('liq2any.settings') ?? '{}').esplora);
  if (saved?.[1] !== 'https://example.invalid/api' || saved.length !== 3) throw new Error(`saved ${JSON.stringify(saved)}`);
  await openSettings(page);
  if ((await page.locator('#s-e2').inputValue()) !== 'other' || (await page.locator('#s-e2-other').inputValue()) !== 'https://example.invalid/api') throw new Error('the typed source wasn\'t shown again');
  await page.locator('#s-e2').selectOption({ index: 1 });
  await page.getByRole('button', { name: 'Save' }).click();
  if (await page.evaluate(() => JSON.parse(localStorage.getItem('liq2any.settings') ?? '{}').esplora)) throw new Error('choosing the defaults again kept a custom list');
  step('the Liquid sources are picked from a list or typed in, kept, and back to the defaults when chosen again');
  // Closed by a click outside, as Cancel, but not by a drag from a field that ends outside.
  await openSettings(page);
  await page.locator('#s-relays').fill('wss://changed.invalid');
  const field = await page.locator('#s-relays').boundingBox();
  await page.mouse.move(field.x + 10, field.y + field.height / 2);
  await page.mouse.down();
  await page.mouse.move(5, 5);
  await page.mouse.up();
  await new Promise((r) => setTimeout(r, 300));
  if (!(await page.locator('dialog[open]').count())) throw new Error('a drag from a field that ended outside closed the settings');
  await page.mouse.click(5, 5);
  await page.locator('dialog').waitFor({ state: 'detached', timeout: 5000 });
  if (await page.evaluate(() => JSON.parse(localStorage.getItem('liq2any.settings') ?? '{}').relays)) throw new Error('closing by a click outside saved the settings');
  step('a click outside closes the settings without saving, and a drag that ends outside does not');
  await page.context().close();
}

async function checkNoErrors(page) {
  const real = page.errors.filter((e) => !/Failed to load resource|WebSocket/.test(e));
  if (real.length) throw new Error(`the page logged errors: ${real.join(' | ').slice(0, 500)}`);
}

async function upToRecovery(page, flip, to) {
  await connectTestWallet(page);
  if (flip) await page.locator('.flip').click();
  await page.locator('tbody tr').first().waitFor({ timeout: 30000 });
  await page.screenshot({ path: path.join(shots, `book-${flip ? 'p2l' : 'l2p'}.png`) });
  await page.locator('#amount').fill(env.AMOUNT);
  if (to) {
    // A real Liquid testnet address, while these chains are regtest: it would pay a script only that network's wallet can spend.
    await page.locator('#to').fill('tlq1pqvd5qf9vjghhl6cd5v2t5yp6rxj9r7e8q3lxttjtt9zfvmykjk8tskcf060v44lx2gzrmpu9zad8ad400ncvuq58st3s7anpuqvpugyaaj8fe0wqwa26');
    await page.locator('#go:disabled', { hasText: 'This address is for another network' }).waitFor({ timeout: 10000 });
    await page.locator('#to').fill(to);
  }
  await page.locator('#go:not(:disabled)').click();
  await page.locator('#accept').waitFor({ timeout: 30000 });
  await page.screenshot({ path: path.join(shots, `quote-${flip ? 'p2l' : 'l2p'}.png`) });
  await page.locator('#accept').click();
  await page.locator('#download').waitFor({ timeout: 30000 });
  step('quote accepted and terms checked');
}

async function startSwap(page, flip, to) {
  await upToRecovery(page, flip, to);
  if (await page.locator('.pay-address').count() || await page.locator('.lock').count()) throw new Error('the next step showed before the recovery file');
  const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#download').click()]);
  const file = path.join(shots, `recovery-${Date.now()}.json`);
  await download.saveAs(file);
  await page.locator('#recovery-file').setInputFiles({ name: 'other.json', mimeType: 'application/json', buffer: Buffer.from('{"format":"nope"}') });
  await page.locator('#banner:not([hidden])').waitFor({ timeout: 5000 });
  if (await page.locator('.pay-address').count() || await page.locator('.lock').count()) throw new Error('a bad recovery file unlocked the next step');
  await page.locator('#recovery-file').focus();
  await page.locator('#recovery-file').setInputFiles(file);
  step('a bad file is refused, and the funding step only appears after the real one is read back');
  // The step just done shows how long it took, the current one counts up, and every address links to its explorer.
  await page.locator('.steps li.done .step-time').first().waitFor({ timeout: 30000 });
  const live = page.locator('.steps li.now .step-time.live');
  const first = await live.innerText();
  await page.waitForFunction((t) => document.querySelector('.steps li.now .step-time.live')?.textContent !== t, first, { timeout: 5000 });
  const links = await page.locator('.facts.addresses a').evaluateAll((as) => as.map((a) => a.href));
  if (!links.some((h) => /\/address\//.test(h)) || links.length < 3) throw new Error(`addresses without explorer links: ${links}`);
  step('each step shows its time, the current one counting up, and every address links to its explorer');
  return file;
}

const pay = (address, sats, label) => {
  const amount = `${Math.floor(sats / 1e8)}.${String(sats % 1e8).padStart(8, '0')}`;
  return walletCli('sendtoaddress', address, amount, '', '', 'false', 'false', '1', 'UNSET', 'false', label);
};
const amountSats = (t) => Math.round(Number(t) * 1e6) * 100;
// What the node's own wallet reads at this address, of the swap's asset, in base units.
async function receivedAt(address) {
  const coins = JSON.parse(await walletCli('listunspent', '0', '9999999', JSON.stringify([address])));
  return coins.filter((c) => c.asset === env.USDT).reduce((sum, c) => sum + Math.round(c.amount * 1e8), 0);
}

async function reportSwaps(page) {
  const points = await page.evaluate(() => Object.values(JSON.parse(localStorage.getItem('liq2any.swaps'))).map((s) => s.secrets.lock_point));
  for (const point of points) console.log(`SWAP ${point}`);
}

// More than one offer can take: the maker's per-swap limit splits it into two real swaps, with one recovery file.
async function split() {
  const page = await newPage();
  await page.locator('tbody tr').first().waitFor({ timeout: 30000 });
  await page.locator('#amount').fill(env.SPLIT_AMOUNT);
  await connectTestWallet(page);
  await page.locator('#go:not(:disabled)').click();
  await page.locator('#not-atomic').waitFor({ timeout: 30000 });
  await page.screenshot({ path: path.join(shots, 'split-quote.png') });
  const review = await page.locator('.card .facts').innerText();
  // 120 units goes to the first maker's dearer step, at 150 bps, and the 50 left to the dearer second maker, at 180.
  if (!review.includes('0.00012 → 0.000118') || !review.includes('0.00005 → 0.000049')) throw new Error(`wrong prices in the review: ${review}`);
  if (new Set((await page.locator('.card .facts dt.mono').allInnerTexts())).size !== 2) throw new Error(`one maker twice: ${review}`);
  step('each fill has the price for its size, from a different maker');
  step('the review says these are separate swaps, and that some may refund');
  await page.locator('#accept').click();
  const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#download').click()]);
  await page.locator('#recovery-file').focus();
  await page.locator('#recovery-file').setInputFiles(await download.path());
  await page.locator('.pay-address').nth(1).waitFor({ timeout: 10000 });
  await page.screenshot({ path: path.join(shots, 'split-pay.png'), fullPage: true });
  const count = await page.locator('.pay-address').count();
  if (count !== 2) throw new Error(`${count} addresses for a split order`);
  const addresses = await page.locator('.pay-address').allInnerTexts();
  const amounts = await page.locator('.pay-amount').allInnerTexts();
  if (addresses[0] === addresses[1]) throw new Error('both swaps share an address');
  const sum = amounts.reduce((s, a) => s + Math.round(parseFloat(a) * 1e8), 0);
  if (sum !== amountSats(env.SPLIT_AMOUNT)) throw new Error(`the payments add up to ${sum}`);
  for (let i = 0; i < 2; i++) {
    await pay(addresses[i], Math.round(parseFloat(amounts[i]) * 1e8), env.USDT);
    await walletCli('generatetoaddress', '1', await walletCli('getnewaddress'));
  }
  step('one recovery file covers both, and two exact payments to two addresses add up to the order');
  await page.locator('.one-endpoint').first().waitFor({ timeout: 240000 });
  await page.locator('.one-endpoint').first().check();
  // Each swap's claim key claims by itself once its lock checks out, with no press.
  await page.locator('.swap-card[data-state="done"]').nth(1).waitFor({ timeout: 360000 });
  await page.screenshot({ path: path.join(shots, 'split-done.png'), fullPage: true });
  step('both swaps claimed by themselves');
  await reportSwaps(page);
  await checkNoErrors(page);
  await page.context().close();
}

// The history shows what the swap really cost and who it was with, from the agreed terms.
async function checkHistory(page) {
  const swap = await page.evaluate(() => Object.values(JSON.parse(localStorage.getItem('liq2any.swaps')))[0]);
  const liquid = Number(swap.terms.liquid_amount);
  const other = Number(swap.terms.polygon_amount) * 100;
  const want = (swap.direction === 'L2P' ? liquid / other : other / liquid).toFixed(4);
  await page.locator('.tab[data-tab="history"]').click();
  const row = page.locator('.history-item').first();
  await page.locator('.history-head span').first().waitFor({ timeout: 10000 });
  const titles = (await page.locator('.history-head span').allInnerTexts()).map((t) => t.toLowerCase()).join();
  if (titles !== 'swap,status,date') throw new Error(`the history's titles: ${titles}`);
  if (await row.locator('.history-price').isVisible()) throw new Error('details should start hidden');
  await row.locator('.history-row').click();
  await row.locator('.history-price').waitFor({ timeout: 2000 });
  await new Promise((r) => setTimeout(r, 5500));
  if (!(await row.locator('.history-price').isVisible())) throw new Error('the page refreshing closed the details');
  await page.setViewportSize({ width: 360, height: 800 });
  if (await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)) throw new Error('the history scrolls sideways on a phone');
  await page.setViewportSize({ width: 1200, height: 1000 });
  await row.waitFor({ timeout: 5000 });
  const price = await row.locator('.history-price').innerText();
  if (price !== want) throw new Error(`the history says ${price}, but the terms come to ${want}`);
  if ((await row.locator('.history-maker').getAttribute('title')) !== swap.maker) throw new Error('the history has the wrong maker');
  if (!(await row.locator('.history-maker .vetted').count())) throw new Error('a vetted maker without its mark in the history');
  const coinLink = await row.locator('.explorer-coin').getAttribute('href', { timeout: 10000 });
  const blinded = /\/tx\/([0-9a-f]{64})#blinded=(\d+),([0-9a-f]{64}),([0-9a-f]{64}),([0-9a-f]{64})$/.exec(coinLink);
  if (!blinded || blinded[1] !== swap.coin.txid || blinded[2] !== String(swap.terms.liquid_amount) || blinded[3] !== env.USDT) throw new Error(`the explorer link: ${coinLink}`);
  if (!(await row.locator('.explorer-polygon', { hasText: 'Polygon claim' }).getAttribute('href')).endsWith(`/tx/${swap.claim_hash}`)) throw new Error('the Polygon link');
  if (!(await page.evaluate(() => localStorage.getItem('liq2any.logs'))).includes('blinded=') === false) throw new Error('blinders reached the log');
  await page.locator('.tab[data-tab="swap"]').click();
  step('the history fits a phone, and a row opens to show the price, the maker, and explorer links with the right amount and asset');
}

// A browser with only the file, on a swap that is over. It must never offer to pay or lock, whatever the chains are slow to say.
async function restoredPage(file, beforeLoad = null) {
  const page = await newPage(undefined, beforeLoad);
  await page.goto(`http://127.0.0.1:${site.port}/#rescue`);
  await page.locator('#rescue-file').focus();
  await page.locator('#rescue-file').setInputFiles(file);
  await page.locator('.swap-card').waitFor({ timeout: 10000 });
  return page;
}

const noSpendStep = async (page) => {
  if (await page.locator('.pay-address').count() || await page.locator('.lock').count()) throw new Error('a finished swap offered to pay or lock again');
};

async function checkFinishedRestore(file) {
  const page = await restoredPage(file);
  await page.locator('.swap-card[data-state="done"]').waitFor({ timeout: 90000 });
  await noSpendStep(page);
  await page.context().close();
}

// A restored page that can't read Polygon offers nothing, rather than a step that could pay or lock again.
async function checkUnreadable(file) {
  // Only the reads of the lock fail: the chain id, read at the start, still answers, so the page runs.
  const down = (p) => p.route((url) => url.href.startsWith(RPC), (route) => {
    const body = route.request().postDataJSON();
    if (body?.method !== 'eth_call') return route.fallback();
    return route.fulfill({ status: 500, body: 'down' });
  });
  const blind = await restoredPage(file, down);
  await blind.locator('.swap-card[data-state="restored"] .status', { hasText: "Can't read" }).waitFor({ timeout: 30000 });
  await noSpendStep(blind);
  await blind.context().close();
  step('a restored page that can\'t read Polygon offers nothing, and says why');
}

async function l2p() {
  const page = await newPage();
  const file = await startSwap(page, false);
  await page.locator('.pay-address').waitFor();
  await page.screenshot({ path: path.join(shots, 'pay.png') });
  const address = await page.locator('.pay-address').innerText();
  if ((await page.locator('.pay-address').evaluate((e) => e.textContent)) !== address.replace(/\s/g, '')) throw new Error('the address shows altered');
  // A redraw can swap the element out while it is measured, which leaves nothing to measure, so look again.
  let lastLine = null;
  for (let i = 0; i < 10 && lastLine === null; i++) {
    lastLine = await page.locator('.pay-address').evaluate((e) => {
      const r = document.createRange();
      r.selectNodeContents(e);
      const rects = [...r.getClientRects()];
      return rects.length ? rects.at(-1).width / rects[0].width : null;
    });
  }
  if (lastLine < 0.1) throw new Error('a lone character on the address\'s last line');
  for (const [cls, name] of [['.pay-amount', 'Amount'], ['.pay-address', 'Address']]) {
    await page.locator(cls).click();
    await page.locator('#toast', { hasText: `${name} copied` }).waitFor({ timeout: 2000 });
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    const shown = await page.locator(cls).innerText();
    if (cls === '.pay-address' ? copied !== shown : !(shown.startsWith(`${copied} `) && /^\d+\.\d{8}$/.test(copied))) throw new Error(`${shown} copied ${copied}`);
  }
  step('clicking the amount or the address copies it, with a notification');
  // Tapped, a QR code fills the screen as its own layer, so the 15 s redraw underneath leaves it be; a tap closes it.
  await page.locator('.qr[data-enlarge]').first().click();
  await page.locator('.qr-full > svg').waitFor({ timeout: 5000 });
  await page.evaluate(() => window.dispatchEvent(new HashChangeEvent('hashchange')));
  await new Promise((r) => setTimeout(r, 1000));
  if (!(await page.locator('.qr-full').isVisible())) throw new Error('a redraw closed the enlarged code');
  await page.locator('.qr-full').click();
  await page.locator('.qr-full').waitFor({ state: 'detached', timeout: 5000 });
  step('the payment QR code fills the screen when tapped, and a tap closes it');
  await pay(address, amountSats(env.AMOUNT), env.USDT);
  step(`paid ${env.AMOUNT} from the node's wallet to the address the page derived`);
  await page.locator('.confirmations', { hasText: /Your payment is seen\. Waiting for the maker|Your payment has [0-2]\/[12] confirmations?/ }).waitFor({ timeout: 60000 });
  step('while the maker waits, the page counts the payment\'s confirmations');
  await waitState(page, 'ready_claim');
  await page.screenshot({ path: path.join(shots, 'claim.png') });
  step('the page signed the maker’s claim, and sees its lock');
  // With one endpoint and no consent, the page's own claim key waits too: the secret stays hidden, ticks or not.
  await new Promise((r) => setTimeout(r, 8000));
  if (await page.locator('.claim').count()) throw new Error('a Claim button, though the claim key claims by itself');
  if (await state(page) !== 'ready_claim' || (await storedSwap(page)).claim_hash) throw new Error('claimed with one endpoint and no consent');
  step('with one Polygon endpoint and the box unticked, nothing is claimed, by press or by itself, and the secret stays hidden');
  await openSettings(page);
  await page.locator('#s-p2').fill(SECOND_RPC);
  await page.locator('dialog .btn', { hasText: 'Save' }).click();
  await page.locator('.one-endpoint').waitFor({ state: 'detached', timeout: 5000 });
  step('Settings opens from the gear on the claim page, and a second endpoint set there takes effect at once');
  await waitState(page, 'done');
  step('with two endpoints agreeing, the page claimed by itself with the claim key, with no press and no wallet prompt');
  await page.screenshot({ path: path.join(shots, 'done.png') });
  const claimed = await storedSwap(page);
  const gas = BigInt(await polygonRpc('eth_getBalance', [ownerAddress, 'latest']));
  if (!claimed.claim_hash || gas === 0n) throw new Error('no claim was sent, or the wallet has no POL left');
  const claimTx = await polygonRpc('eth_getTransactionByHash', [claimed.claim_hash]);
  if (!claimed.secrets.claim_address || claimTx.from.toLowerCase() !== claimed.secrets.claim_address.toLowerCase()) throw new Error(`the claim came from ${claimTx.from}, not the claim key`);
  if (!claimed.claim_swept) throw new Error('what was left of the gas drop was not sent on to the wallet');
  step('claimed on Polygon by the swap\'s claim key, with a wallet connected and no prompt, and the rest of the drop sent on to the wallet');
  const l2pSteps = await page.locator('.swap-card[data-state="done"] .steps li').allInnerTexts();
  const paid = l2pSteps.findIndex((t) => t.startsWith('Pay the swap address'));
  if (!l2pSteps[paid + 1]?.startsWith('Your payment confirms') || !l2pSteps[paid + 2]?.startsWith('The maker locks on Polygon')) throw new Error(`the steps were ${l2pSteps.join(' | ')}`);
  step('waiting for the payment\'s confirmations is a step of its own, between paying and the maker\'s lock');
  // A finished swap's button says OK, and it brings the form back, as the logo does from a swap's page.
  await page.locator('#order-back', { hasText: 'OK' }).click();
  await page.locator('#amount').waitFor({ timeout: 5000 });
  if ((await page.locator('#amount').inputValue()) !== '') throw new Error('the amount was kept after a finished swap');
  await page.locator('.tab[data-tab="history"]').click();
  await page.locator('.history-item .history-row').first().click();
  await page.locator('.history-item').first().getByRole('button', { name: 'Open' }).click();
  await page.locator('.swap-card[data-state="done"]').waitFor({ timeout: 5000 });
  await page.locator('a.logo').click();
  await page.locator('#amount').waitFor({ timeout: 5000 });
  if (await page.locator('.swap-card').count()) throw new Error('the logo left the swap on the page');
  // Folded again, as the History checks below expect to find it.
  await page.locator('.tab[data-tab="history"]').click();
  await page.locator('.history-item .history-row').first().click();
  await page.locator('.tab[data-tab="swap"]').click();
  step('OK on a finished swap, and the logo from any swap, bring back a working swap form');
  await checkLogs(page);
  step('the log has the swap’s steps, and none of its secrets');
  await reportSwaps(page);
  await checkHistory(page);
  await checkFinishedRestore(file);
  step('restoring a finished swap from its file shows it finished, and never offers to pay again');
  await checkNoErrors(page);
  await page.context().close();
}

// L→P with no wallet at all (docs/design.md section 3.2.1): only a Polygon address is given, and the page claims with the swap's own
// claim key, paid from the maker's gas drop. The USDT0 reaches the address typed in, which never signs anything.
async function walletless() {
  const page = await newPage();
  await page.locator('tbody tr').first().waitFor({ timeout: 30000 });
  await page.locator('#amount').fill(env.AMOUNT);
  await page.locator('#go:not(:disabled)', { hasText: 'Connect a Polygon wallet' }).waitFor({ timeout: 10000 });
  await page.locator('#polygon-to').fill('0x1234');
  await page.locator('#go:disabled').waitFor({ timeout: 10000 });
  step('without a wallet, the form asks for a wallet or a Polygon address, and refuses a malformed one');
  const to = `0x${randomBytes(20).toString('hex')}`;
  await page.locator('#polygon-to').fill(to);
  await page.locator('#go:not(:disabled)', { hasText: /firm quote/ }).click();
  await page.locator('#accept').waitFor({ timeout: 30000 });
  await page.locator('#accept').click();
  await page.locator('#download').waitFor({ timeout: 30000 });
  const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#download').click()]);
  const file = path.join(shots, `recovery-walletless-${Date.now()}.json`);
  await download.saveAs(file);
  await page.locator('#recovery-file').setInputFiles(file);
  const swap = await storedSwap(page);
  if (!swap.secrets.claim_key || !swap.secrets.claim_address || swap.polygon_owner.toLowerCase() !== to) throw new Error('no claim key, or the swap pays another address');
  if (!JSON.parse(readFileSync(file, 'utf8')).swaps[0].secrets.claim_key) throw new Error('the recovery file lacks the claim key');
  step('the swap pays the address typed in, and its claim key is in the recovery file');
  await page.locator('.pay-address').waitFor();
  await pay(await page.locator('.pay-address').innerText(), amountSats(env.AMOUNT), env.USDT);
  await waitState(page, 'ready_claim');
  const drop = BigInt(await polygonRpc('eth_getBalance', [swap.secrets.claim_address, 'latest']));
  if (drop === 0n) throw new Error('the gas drop did not reach the claim key');
  step('the maker locked, and its gas drop went to the claim key');
  const before = await tokenBalance(to);
  // As if gas had risen past the drop: the claim key keeps almost nothing. Once the box allows one endpoint, the page tries to claim
  // by itself, and the card asks for POL at the claim address instead; once it is there, the page claims, with no press at all.
  await polygonRpc('anvil_setBalance', [swap.secrets.claim_address, '0x3e8']);
  if (await page.locator('.one-endpoint').count()) await page.locator('.one-endpoint').check();
  await page.locator('#claim-topup').waitFor({ timeout: 30000 });
  const shortfall = await page.locator('#claim-shortfall').innerText();
  if (!/claim key holds .* short\. This page tries again every 5 seconds/.test(shortfall)) throw new Error(`the shortfall reads ${shortfall}`);
  await page.locator('.swap-card').first().screenshot({ path: path.join(shots, 'claim-topup.png') });
  if (!(await page.locator('.claim-address').innerText()).toLowerCase().includes(swap.secrets.claim_address.toLowerCase().slice(2, 12))) throw new Error('the card does not show the claim address');
  if ((await storedSwap(page)).claim_hash) throw new Error('a claim was sent that the key could not pay for');
  step('with too little POL left for the claim and no wallet, the card asks for some at the claim address, and sends nothing');
  await polygonRpc('anvil_setBalance', [swap.secrets.claim_address, `0x${drop.toString(16)}`]);
  await waitState(page, 'done');
  step('once POL arrives at the claim address, the page claims by itself');
  const got = await tokenBalance(to) - before;
  if (got !== BigInt(swap.terms.polygon_amount)) throw new Error(`the address received ${got}, not ${swap.terms.polygon_amount}`);
  const claimed = await storedSwap(page);
  const tx = await polygonRpc('eth_getTransactionByHash', [claimed.claim_hash]);
  if (tx.from.toLowerCase() !== swap.secrets.claim_address.toLowerCase()) throw new Error(`the claim came from ${tx.from}`);
  step('the page sent the claim from the claim key, with no wallet, and the address typed in received the USDT0');
  await page.screenshot({ path: path.join(shots, 'walletless-done.png') });
  await checkLogs(page);
  await checkNoErrors(page);
  await page.context().close();
}

// L→P paid too late: the page says by when to pay, and once a payment could no longer reach the maker in time, it stops offering
// the address and calls the swap expired, rather than waiting hours for the lock height.
async function late() {
  const page = await newPage();
  await startSwap(page, false);
  await page.locator('.pay-address').waitFor();
  const swap = await storedSwap(page);
  const text = await page.locator('.pay-by').innerText();
  if (!/Pay within about \d+ minutes, by Liquid block/.test(text)) throw new Error(`the card says ${text}`);
  step('the payment card says by which block to pay');
  if (!Number.isInteger(swap.taker_lock_window)) throw new Error('the quote\'s window was not kept with the swap');
  const by = Number(/by Liquid block ([\d,]+)/.exec(text)[1].replaceAll(',', ''));
  if (by >= swap.terms.h_accept + swap.taker_lock_window) throw new Error(`block ${by} leaves no time for the payment to confirm`);
  const tip = Number(await cli('getblockcount'));
  await walletCli('generatetoaddress', String(Math.max(1, by - tip + 1)), await walletCli('getnewaddress'));
  await waitState(page, 'expired', 60000);
  if (await page.locator('.pay-address').count()) throw new Error('the address is still offered');
  step('past it, the address is no longer offered, and the swap expires');
  await checkNoErrors(page);
  await page.context().close();
}

async function p2l() {
  const page = await newPage();
  const to = await walletCli('getnewaddress');
  const file = await startSwap(page, true, to);
  await page.locator('.lock').waitFor();
  if (!/asks up to twice\. First, approve: .* moves nothing\. Then, lock:/.test(await page.locator('.lock-explained').innerText())) throw new Error('the page should say what each wallet prompt does');
  await page.screenshot({ path: path.join(shots, 'lock.png') });
  const before = await tokenBalance(ownerAddress);
  // The second Liquid source can't be reached, as liquid.network once couldn't from a taker's network: the claim waits, says why,
  // and goes on only once the taker accepts one source.
  const secondSource = new RegExp(`127\\.0\\.0\\.1:${shim.port}/b/`);
  await page.route(secondSource, (route) => route.abort('connectionreset'));
  // A wallet slow to answer, so each prompt's line can be seen while it waits.
  await page.evaluate(() => localStorage.setItem('test.signDelay', '3000'));
  await page.locator('.lock').click();
  const status = page.locator('.lock-status');
  await status.filter({ hasText: /^Step 1 of 2, in Test Wallet: approve\. It lets the escrow take [\d.]+ tUSDT0 from this wallet when you lock\. Nothing moves yet\.$/ }).waitFor({ timeout: 30000 });
  await page.locator('#wallet-wait strong', { hasText: 'Step 1 of 2: approve, in Test Wallet' }).waitFor({ timeout: 10000 });
  await page.screenshot({ path: path.join(shots, 'lock-approve.png') });
  await status.filter({ hasText: /^Step 2 of 2, in Test Wallet: lock\. It moves [\d.]+ tUSDT0 into the escrow for this swap\./ }).waitFor({ timeout: 30000 });
  await page.locator('#wallet-wait strong', { hasText: 'Step 2 of 2: lock, in Test Wallet' }).waitFor({ timeout: 10000 });
  await page.screenshot({ path: path.join(shots, 'lock-lock.png') });
  if (await page.locator('.status', { hasText: 'Checking before the lock' }).count()) throw new Error('the checking line still shows while the wallet asks');
  await page.evaluate(() => localStorage.removeItem('test.signDelay'));
  await page.locator('.confirmations', { hasText: /Locked\. Waiting for the maker|The maker locked on Liquid\./ }).waitFor({ timeout: 60000 });
  step('approved the escrow, then locked on Polygon, with one line saying what each prompt does');
  await page.locator('.early-status.warn', { hasText: 'No second Liquid source can be reached' }).waitFor({ timeout: 60000 });
  await new Promise((r) => setTimeout(r, 3000));
  if ((await state(page)) !== 'await_maker') throw new Error(`with no second source, the swap went on to ${await state(page)}`);
  await page.screenshot({ path: path.join(shots, 'p2l-one-source.png') });
  step('with the second Liquid source unreachable, the claim waits, and the page says why and what to do');
  loseBroadcastReply = true;
  await page.locator('.one-liquid').check();
  await waitState(page, 'done');
  if (loseBroadcastReply) throw new Error('the claim was never published through the page');
  await page.screenshot({ path: path.join(shots, 'p2l-done.png') });
  step('the page signed with the maker, and its claim confirmed on Liquid, even with the reply to its broadcast lost, checked with one source as the taker chose');
  await page.unroute(secondSource);
  const p2lSteps = await page.locator('.swap-card[data-state="done"] .steps li').allInnerTexts();
  const makerLocked = p2lSteps.findIndex((t) => t.startsWith('The maker locks on Liquid'));
  if (!p2lSteps[makerLocked + 1]?.startsWith('The maker\'s lock confirms') || !p2lSteps[makerLocked + 2]?.startsWith('Sign the claim together')) throw new Error(`the steps were ${p2lSteps.join(' | ')}`);
  step('waiting for the maker\'s lock to confirm is a step of its own, before signing the claim');
  const swap = await page.evaluate(() => Object.values(JSON.parse(localStorage.getItem('liq2any.swaps')))[0]);
  // A small swap on a test network needs no confirmation (config.js), so only that the lock was seen.
  if (!(swap.maker_confirmations >= 0)) throw new Error(`the maker's lock was counted at ${swap.maker_confirmations} confirmations`);
  const tx = JSON.parse(await cli('getrawtransaction', swap.claim_txid, '1'));
  const coinInput = tx.vin[0].txinwitness;
  if (coinInput.length !== 1) throw new Error(`a claim's witness has ${coinInput.length} items`);
  if (tx.vout.some((o) => o.scriptPubKey?.type !== 'fee' && o.value !== undefined)) throw new Error('an output is visible');
  step('on-chain it is one signature, and everything but the fee is hidden');
  await checkLogs(page);
  const got = await receivedAt(to);
  if (got !== Number(swap.terms.liquid_amount)) throw new Error(`received ${got} units, expected ${swap.terms.liquid_amount}`);
  step('the wallet unblinded exactly the agreed amount at the address it gave');
  const spent = before - (await tokenBalance(ownerAddress));
  if (spent !== BigInt(swap.terms.polygon_amount)) throw new Error(`the lock took ${spent} units, expected ${swap.terms.polygon_amount}`);
  step('the lock took exactly the agreed tUSDT0 from the wallet');
  await checkFinishedRestore(file);
  step('restoring a finished swap from its file shows it finished, and never offers to lock again');
  await checkUnreadable(file);
  await reportSwaps(page);
  await checkNoErrors(page);
  await page.context().close();
}

// A taker who pays, sees the maker lock, and never claims. The maker refunds, and this browser loses everything but the file.
async function rescue() {
  const page = await newPage();
  const file = await startSwap(page, false);
  await page.locator('.pay-address').waitFor();
  await pay(await page.locator('.pay-address').innerText(), amountSats(env.AMOUNT), env.USDT);
  await waitState(page, 'ready_claim');
  step('the maker locked, and this taker never claims');
  await page.context().close();

  const fresh = await newPage();
  await fresh.goto(`http://127.0.0.1:${site.port}/#rescue`);
  await fresh.locator('#rescue-file').focus();
  await fresh.locator('#rescue-file').setInputFiles(file);
  await fresh.locator('.swap-card').waitFor({ timeout: 10000 });
  step('a browser with no stored data picked the swap up from the recovery file');
  await fresh.locator('.swap-card[data-state="refund_wait"], .swap-card[data-state="refund"]').waitFor({ timeout: 240000 });
  step('the maker refunded on Polygon, so the page moved to a refund');
  const swap = await fresh.evaluate(() => Object.values(JSON.parse(localStorage.getItem('liq2any.swaps')))[0]);
  await walletCli('generatetoaddress', String(Math.max(0, swap.terms.lock_height - Number(await cli('getblockcount')) + 1)), await walletCli('getnewaddress'));
  await waitState(fresh, 'refund');
  await fresh.screenshot({ path: path.join(shots, 'refund.png') });
  await pay(await fresh.locator('.fee-address').innerText(), 30, env.LBTC);
  await walletCli('generatetoaddress', '1', await walletCli('getnewaddress'));
  await new Promise((r) => setTimeout(r, 3000));
  const back = await walletCli('getnewaddress');
  await fresh.locator('.refund-to').fill(back);
  loseBroadcastReply = true;
  await fresh.locator('.refund').click();
  await fresh.locator('.swap-card[data-state="refunding"], .swap-card[data-state="refunded"]').waitFor({ timeout: 30000 });
  if (loseBroadcastReply) throw new Error('the refund was never published through the page');
  step('a refund still goes through with the reply to its broadcast lost');
  await waitState(fresh, 'refunded');
  const got = await receivedAt(back);
  if (got !== Number(swap.terms.liquid_amount)) throw new Error(`the refund paid ${got} units`);
  step('the refund went through the Simplicity leaf and paid the exact amount back');
  await checkNoErrors(fresh);
  await fresh.context().close();
}

// Runs first: it finds the suite's maker, and every other scenario then trades with that maker as a vetted one.
async function vetting() {
  // Nobody is listed yet: no switch, since it would hide everyone, and a warning beside every maker.
  const page = await newPage();
  const row = page.locator('tbody tr').first();
  await row.waitFor({ timeout: 30000 });
  if (await page.locator('#only-vetted').count()) throw new Error('a vetted-only switch with nobody vetted');
  await page.locator('#unvetted-warning').waitFor({ timeout: 3000 });
  if (await page.locator('.vetted').count()) throw new Error('a checkmark on a maker that isn\'t listed');
  const key = await row.locator('td.mono').getAttribute('title');
  if (!/^[0-9a-f]{64}$/.test(key)) throw new Error(`the row's key: ${key}`);
  await checkNoErrors(page);
  await page.context().close();
  step('with nobody vetted, every maker shows, with a warning and no switch');

  // Same start and end, so the same on screen. Listed, it turns the switch on, which hides the real maker.
  vetted = [`${key.slice(0, 30)}${key[30] === '0' ? '1' : '0'}${key.slice(31)}`];
  const lookalike = await newPage();
  await lookalike.locator('.empty', { hasText: 'hidden by the switches' }).waitFor({ timeout: 30000 });
  if (!(await lookalike.locator('#only-vetted').isChecked())) throw new Error('"only vetted" should start on once someone is listed');
  if (await lookalike.locator('#unvetted-warning').isVisible()) throw new Error('a warning with the switch on');
  await connectTestWallet(lookalike);
  await lookalike.locator('#amount').fill(env.AMOUNT);
  if (await lookalike.locator('#go:not(:disabled)').count()) throw new Error('an order could go to a hidden maker');
  if (await lookalike.locator('#send-max').isVisible()) throw new Error('send limits from makers that are hidden');
  step('a listed key that only looks like the maker\'s doesn\'t count, and a hidden maker can\'t be traded with');
  await lookalike.locator('#only-vetted').uncheck();
  await lookalike.locator('tbody tr').first().waitFor({ timeout: 3000 });
  await lookalike.locator('#unvetted-warning').waitFor({ timeout: 3000 });
  await lookalike.reload();
  await lookalike.locator('tbody tr').first().waitFor({ timeout: 30000 });
  if (await lookalike.locator('#only-vetted').isChecked()) throw new Error('turning it off did not survive a reload');
  await lookalike.locator('#only-vetted').check();
  await lookalike.context().close();
  step('with the switch off, the maker shows with a warning, and that survives a reload');

  // Now both makers, which the later scenarios split orders across.
  const everyone = await newPage();
  await everyone.locator('#only-vetted').uncheck({ timeout: 30000 });
  await everyone.locator('tbody tr').nth(1).waitFor({ timeout: 30000 });
  const keys = await everyone.locator('tbody td.mono').evaluateAll((all) => all.map((td) => td.title));
  if (!keys.includes(key) || keys.length !== 2) throw new Error(`the makers: ${keys}`);
  await everyone.context().close();
  vetted = keys;
  const listed = await newPage();
  await listed.locator('tbody tr .vetted').nth(1).waitFor({ timeout: 30000 });
  await listed.context().close();
  step('once listed, the maker has its checkmark with the switch on');
}

// The library is held back here, so this shows the dialog doesn't wait for it, and needs no relay.
async function walletConnectWait() {
  const page = await newPage();
  let release;
  const held = new Promise((r) => { release = r; });
  await page.route('**/vendor/walletconnect.js', async (route) => { await held; await route.abort(); });
  await page.evaluate(() => localStorage.setItem('test.refuseConnect', 'broken'));
  await page.locator('#go', { hasText: 'Connect a Polygon wallet' }).click();
  await page.locator('dialog .spinner').waitFor({ timeout: 2000 });
  const turning = await page.locator('dialog .spinner').evaluate((e) => getComputedStyle(e).animationName);
  if (turning !== 'spin') throw new Error(`the spinner isn't animated: ${turning}`);
  // Closing it ends the attempt, without a message, and Connect works again, with no reload.
  await page.locator('dialog .btn', { hasText: 'Close' }).click();
  await page.locator('dialog').waitFor({ state: 'detached', timeout: 5000 });
  if (await page.locator('#banner:not([hidden])').count()) throw new Error('closing the dialog showed an error');
  await page.locator('#go', { hasText: 'Connect a Polygon wallet' }).click();
  await page.locator('dialog .spinner').waitFor({ timeout: 2000 });
  step('closing the WalletConnect dialog stops it quietly, and Connect works again at once');
  release();
  await page.locator('dialog').waitFor({ state: 'detached', timeout: 10000 });
  await page.locator('#banner').waitFor({ timeout: 5000 });
  await page.context().close();
  step('a wallet that fails falls back to WalletConnect, whose spinner shows at once, and a failure closes it with a message');
}

// Nothing is rebuilt: marks put on the elements must outlast typing, a flip, new offers and the page's own timers.
async function liveBook() {
  const page = await newPage();
  const row = page.locator('tbody tr').first();
  await row.waitFor({ timeout: 30000 });
  const headers = async () => (await page.locator('thead th').allInnerTexts()).map((t) => t.toLowerCase());
  const cells = async () => row.locator('td').allInnerTexts();
  if ((await headers()).join() !== 'maker,price,size') throw new Error(`columns: ${await headers()}`);
  const quoted = await cells();
  const steps = quoted[1].split('\n');
  if (!/^≥[\d,.]+\n≤[\d,.]+$/.test(quoted[2]) || steps.length < 2 || !steps.every((t, i) => (i ? /^>[\d,.]+: \d\.\d{4}$/ : /^≤[\d,.]+: \d\.\d{4}$/).test(t))) throw new Error(`before an order: ${quoted}`);
  const mark = () => page.evaluate(() => {
    for (const s of ['.card', '.book', 'tbody tr', 'tbody tr td:nth-child(2)', '#amount', '#go']) document.querySelector(s).dataset.mark = '1';
  });
  const marked = () => page.evaluate(() => ['.card', '.book', 'tbody tr', 'tbody tr td:nth-child(2)', '#amount', '#go'].filter((s) => !document.querySelector(s).dataset.mark));
  await mark();

  await page.locator('#amount').pressSequentially(env.AMOUNT);
  if ((await page.locator('#amount').inputValue()) !== env.AMOUNT) throw new Error('typing was lost');
  if (!(await page.locator('#amount').evaluate((e) => e === document.activeElement))) throw new Error('typing lost focus');
  if ((await headers()).join() !== 'maker,price,your fill') throw new Error(`columns with an order: ${await headers()}`);
  const ordered = await cells();
  const average = await page.locator('.facts dd').nth(1).innerText();
  if (ordered[1] !== average) throw new Error(`the row's price ${ordered[1]} isn't the order's ${average}`);
  if (!/^\d+\.\d{2}$/.test(ordered[2]) || ordered[2] === '0.00') throw new Error(`the fill: ${ordered[2]}`);

  await new Promise((r) => setTimeout(r, 6000));
  await page.locator('.flip').click();
  await page.locator('.flip').click();
  let lost = await marked();
  if (lost.length) throw new Error(`rebuilt: ${lost}`);

  await page.locator('#amount').fill('');
  if ((await headers())[2] !== 'size') throw new Error('the caption did not come back');
  if ((await cells())[1] !== quoted[1]) throw new Error('the quoted price did not come back');
  lost = await marked();
  if (lost.length) throw new Error(`rebuilt: ${lost}`);

  for (const [link, name] of [['#send-min', 'Send min'], ['#send-max', 'Send max']]) {
    const shown = await page.locator(link).innerText();
    await page.locator(link).click();
    const amount = await page.locator('#amount').inputValue();
    if (!shown || Number(shown.replaceAll(',', '')) !== Number(amount)) throw new Error(`${name} shows ${shown} but put ${amount} in the form`);
    if (await page.locator('#unfilled').isVisible()) throw new Error(`${name} left part of the order unfilled`);
    if (!(await page.locator('.facts').isVisible())) throw new Error(`no maker takes ${name}`);
    if ((await headers())[2] !== 'your fill') throw new Error(`${name} did not count as an order`);
  }
  if (!(await page.locator('#clear-amount').isVisible())) throw new Error('nothing to clear the amount with');
  await page.locator('#clear-amount').click();
  if ((await page.locator('#amount').inputValue()) !== '') throw new Error('the amount was not cleared');
  if ((await headers())[2] !== 'size') throw new Error('clearing the amount did not count as no order');
  if (await page.locator('#clear-amount').isVisible()) throw new Error('a clear button with nothing to clear');
  lost = await marked();
  if (lost.length) throw new Error(`rebuilt: ${lost}`);
  await checkNoErrors(page);
  await page.context().close();
  step('send min and max put an order in the form that the book fills completely');
  step('the book updates in place, and shows an order\'s own price and size under "your fill"');
}

// The WebAssembly is the slow part of loading, so it is held back here.
async function pageLoading() {
  let release;
  const held = new Promise((r) => { release = r; });
  const page = await newPage(undefined, (p) => p.route('**/*.wasm', async (route) => { await held; await route.fallback(); }));
  await page.locator('.page-loading .spinner').waitFor({ timeout: 5000 });
  if ((await page.locator('.page-loading .spinner').evaluate((e) => getComputedStyle(e).animationName)) !== 'spin') throw new Error('the spinner isn\'t animated');
  if (await page.locator('#amount').count()) throw new Error('the form appeared before it could work');
  const link = page.locator('#build');
  if ((await link.getAttribute('target')) !== '_blank') throw new Error('the build link stays in this tab');
  // A deploy stamps the commit. This copy isn't stamped, so it should say so, and link to the repo.
  const label = await link.innerText();
  const href = await link.getAttribute('href');
  if (!(label === 'local' ? href === 'https://github.com/SwapMarket/liq2any' : href.endsWith(`/commit/${label}`))) throw new Error(`the build link: ${label} ${href}`);
  release();
  await page.locator('#amount').waitFor({ timeout: 15000 });
  if (await page.locator('.page-loading').count()) throw new Error('the placeholder stayed');
  await page.context().close();

  const broken = await newPage(undefined, (p) => p.route('**/*.wasm', (route) => route.abort()));
  await broken.locator('#banner').waitFor({ timeout: 15000 });
  await broken.locator('.page-loading').waitFor({ state: 'detached', timeout: 5000 });
  await broken.context().close();
  step('a spinner shows while the page loads, and goes away if loading fails');
}

// Reloading mid-swap shouldn't mean connecting again, or a prompt, and disconnecting has to stick.
async function walletStays() {
  const page = await newPage();
  const connected = page.getByRole('link', { name: 'disconnect' });
  const button = page.locator('#go', { hasText: 'Connect a Polygon wallet' });
  await button.waitFor({ timeout: 15000 });
  if (await button.isDisabled()) throw new Error('the connect button should be clickable before any amount');
  await button.click();
  await connected.waitFor({ timeout: 5000 });
  await page.reload();
  await connected.waitFor({ timeout: 15000 });
  if (!(await page.evaluate(() => window.testWalletSilent))) throw new Error('the reconnect could have shown the wallet\'s prompt');

  await page.evaluate(() => localStorage.setItem('test.refuseSilent', '1'));
  await page.reload();
  await button.waitFor({ timeout: 15000 });
  await new Promise((r) => setTimeout(r, 1000));
  if (await connected.isVisible()) throw new Error('connected though the wallet refused');
  if (await page.locator('#banner').isVisible()) throw new Error('a refused reconnect should be quiet');
  await page.evaluate(() => localStorage.removeItem('test.refuseSilent'));

  await button.click();
  await connected.click();
  await page.reload();
  await button.waitFor({ timeout: 15000 });
  await new Promise((r) => setTimeout(r, 4000));
  if (await connected.isVisible()) throw new Error('disconnecting did not stick');
  await page.context().close();
  step('the wallet reconnects silently after a reload, unless refused or disconnected');
}

// The amount typed survives a reload of the tab, and an emptied one stays empty.
async function amountStays() {
  const page = await newPage();
  const amount = page.locator('#amount');
  await amount.waitFor({ timeout: 15000 });
  await amount.fill('12.5');
  await page.reload();
  await amount.waitFor({ timeout: 15000 });
  if ((await amount.inputValue()) !== '12.5') throw new Error(`the amount after a reload: ${await amount.inputValue()}`);
  await page.locator('#clear-amount').click();
  await page.reload();
  await amount.waitFor({ timeout: 15000 });
  if ((await amount.inputValue()) !== '') throw new Error('an emptied amount came back after a reload');
  await page.context().close();
  step('the amount survives a reload, and an emptied one stays empty');
}

// The wallet comes up short, as the Polygon endpoint reports it, so no quote should even be asked for.
async function p2lBalance() {
  const zero = `0x${'0'.repeat(64)}`;
  for (const [short, want, early] of [
    // Short of the token, the form itself won't start it: its button says what the wallet holds.
    [(b) => b?.method === 'eth_call' && b.params[0].data.startsWith(BALANCE_OF), /This wallet holds 0/i, true],
    [(b) => b?.method === 'eth_getBalance', /needs a little POL to pay for each lock/],
  ]) {
    const page = await newPage();
    await page.route((url) => url.href.startsWith(RPC), async (route) => {
      const body = route.request().postDataJSON();
      if (!short(body)) return route.fallback();
      return route.fulfill({ json: { jsonrpc: '2.0', id: body.id, result: body.method === 'eth_call' ? zero : '0x0' } });
    });
    await connectTestWallet(page);
    await page.locator('.flip').click();
    await page.locator('tbody tr').first().waitFor({ timeout: 30000 });
    await page.locator('#amount').fill(env.AMOUNT);
    await page.locator('#to').fill(await walletCli('getnewaddress'));
    if (early) {
      await page.locator('#go:disabled', { hasText: want }).waitFor({ timeout: 10000 });
    } else {
      await page.locator('#go:not(:disabled)').click();
      await page.locator('#banner:not([hidden])', { hasText: want }).waitFor({ timeout: 10000 });
      await page.locator('#go').waitFor({ timeout: 3000 });
    }
    if (await page.locator('#accept').count()) throw new Error('quoted an order the wallet can\'t pay');
    await page.context().close();
  }
  step('P to L stops before a quote when the wallet is short of tUSDT0 or POL');
}

async function phoneWallets() {
  // The library is held back until the dialog is seen, then refused: refused at once, it could fail before the dialog showed,
  // and a failure closes it (a flaky run on 2026-12-19).
  let release;
  const held = new Promise((r) => { release = r; });
  const page = await newPage({ width: 400, height: 800 }, (p) => p.route('**/vendor/walletconnect.js', async (route) => { await held; await route.abort(); }), true);
  await page.locator('.connect-wallet, #go', { hasText: 'Connect a Polygon wallet' }).first().click();
  await page.locator('dialog', { hasText: 'WalletConnect' }).waitFor({ timeout: 15000 });
  await page.screenshot({ path: path.join(shots, 'phone-wallets.png') });
  release();
  await page.locator('dialog .btn', { hasText: 'Close' }).click().catch(() => {});
  await page.locator('dialog').waitFor({ state: 'detached', timeout: 15000 });

  const history = page.locator('.tab[data-tab="history"]');
  if (await history.isVisible()) throw new Error('the menu should start collapsed on a phone');
  await page.locator('#burger').click();
  await history.waitFor({ timeout: 2000 });
  if ((await page.locator('#burger').getAttribute('aria-expanded')) !== 'true') throw new Error('the burger should say it is open');
  await page.screenshot({ path: path.join(shots, 'phone-menu.png') });
  await history.click();
  await history.waitFor({ state: 'hidden', timeout: 2000 });
  if (!page.url().endsWith('#history')) throw new Error(`the menu went to ${page.url()}`);
  if (await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)) throw new Error('the phone page scrolls sideways');
  await page.context().close();

  const wide = await newPage();
  await wide.locator('.tab[data-tab="history"]').waitFor({ timeout: 15000 });
  if (await wide.locator('#burger').isVisible()) throw new Error('a burger on a wide screen');
  await wide.context().close();
  step('on a phone the menu collapses to a burger, and a link closes it');
  step('a phone with no wallet in its browser goes to WalletConnect');
}

// The wallets are tried in the order they announce themselves, and a person saying no to one stops there.
async function connectOrder() {
  const page = await newPage(undefined, (p) => p.addInitScript(() => {
    const provider = { request: async () => { throw new Error('the second wallet should never be asked'); } };
    const announce = () => window.dispatchEvent(new CustomEvent('eip6963:announceProvider', {
      detail: Object.freeze({ info: { uuid: 'other', name: 'Other Wallet', icon: 'data:image/svg+xml,<svg xmlns="http://www.w3.org/2000/svg"/>', rdns: 'other.wallet' }, provider }),
    }));
    window.addEventListener('eip6963:requestProvider', announce);
    announce();
  }));
  const go = page.locator('#go', { hasText: 'Connect a Polygon wallet' });
  await page.evaluate(() => localStorage.setItem('test.refuseConnect', 'person'));
  await go.click();
  await page.locator('#banner:not([hidden])', { hasText: 'Test Wallet declined' }).waitFor({ timeout: 5000 });
  if (await page.getByRole('link', { name: 'disconnect' }).count()) throw new Error('moved on to another wallet after a person said no');
  await page.evaluate(() => localStorage.removeItem('test.refuseConnect'));
  await go.click();
  await page.locator('.note', { hasText: 'Polygon: Test Wallet' }).waitFor({ timeout: 5000 });
  await checkNoErrors(page);
  await page.context().close();
  step('the first wallet is tried, and saying no to it stops there');
}

// Nothing goes wrong by cancelling, and nothing that has really started can be cancelled. The refusals answer from fake chain
// data, so no funds are needed, and the rest is real.
async function cancelling() {
  const confirm = async (page) => {
    await page.locator('#cancel-order').click();
    await page.locator('#cancel-confirm').click();
  };
  const refused = async (page, text, state_) => {
    await page.locator('#banner:not([hidden])', { hasText: text }).waitFor({ timeout: 10000 });
    await page.locator(`.swap-card[data-state="${state_}"]`).waitFor({ timeout: 5000 });
  };

  const page = await newPage();
  await upToRecovery(page, false);
  if (!(await page.locator('#cancel-order').isVisible())) throw new Error('no cancel while saving the recovery file');
  if (await page.getByRole('button', { name: 'Back', exact: true }).count()) throw new Error('back beside cancel');

  // A wallet's browser: no file to save, and maybe no clipboard either.
  await page.evaluate(() => { navigator.clipboard.writeText = () => Promise.reject(new Error('blocked')); });
  await page.locator('#copy-recovery').click();
  const text = await page.locator('#recovery-text').inputValue();
  if (!(await page.locator('#recovery-text').isVisible()) || JSON.parse(text).format !== 'liq2any-recovery') throw new Error('the text to copy by hand');
  // Flip the first digit to one it isn't, or one time in sixteen the text is unchanged and the step passes.
  await page.locator('#recovery-paste').fill(text.replace(/"lock_secret": "(.)/, (_, c) => `"lock_secret": "${c === '0' ? '1' : '0'}`));
  await page.locator('#recovery-paste-go').click();
  await page.locator('#banner:not([hidden])', { hasText: 'damaged' }).waitFor({ timeout: 5000 });
  if (await page.locator('.pay-address').count()) throw new Error('altered text unlocked the next step');
  await page.locator('#recovery-paste').fill(text);
  await page.locator('#recovery-paste-go').click();
  await page.locator('.pay-address').waitFor({ timeout: 10000 });
  step('with no download or clipboard, the text can be copied by hand, and altered text is refused');

  // Nothing changes while the swap waits for a payment, so a check redraws nothing: the card on screen stays the same element.
  await page.evaluate(() => { window.cardBefore = document.querySelector('.swap-card'); });
  await new Promise((r) => setTimeout(r, 16000));
  if (!(await page.evaluate(() => window.cardBefore === document.querySelector('.swap-card') && window.cardBefore.isConnected))) throw new Error('a check with nothing new drew the card again');
  step('a check with nothing new leaves the swap card as it is, so the page doesn\'t blink');

  await page.locator('#cancel-order').click();
  await page.locator('#cancel-keep').click();
  await page.locator('.swap-card[data-state="fund"]').waitFor({ timeout: 2000 });

  await page.route('**/address/*/txs', (route) => route.fulfill({ json: [{ txid: 'seen' }], headers: { 'access-control-allow-origin': '*' } }));
  await confirm(page);
  await refused(page, 'already reached', 'fund');
  await page.unroute('**/address/*/txs');
  await page.route('**/address/*/txs', (route) => route.abort());
  await confirm(page);
  await page.locator('.swap-card[data-state="fund"]').waitFor({ timeout: 5000 });
  await new Promise((r) => setTimeout(r, 1000));
  if ((await state(page)) !== 'fund') throw new Error('cancelled without being able to check the chain');
  await page.unroute('**/address/*/txs');
  step('a swap the chain shows as paid can\'t be cancelled, nor one the page can\'t check');

  // A request already in flight can still meet the failure the test just lifted, so try again as a person would.
  for (let i = 0; i < 8 && await page.locator('.swap-card[data-state="fund"]').count(); i++) {
    await new Promise((r) => setTimeout(r, 2500));
    await confirm(page);
    await page.locator('.swap-card[data-state="fund"]').waitFor({ state: 'detached', timeout: 10000 }).catch(() => {});
  }
  await page.locator('.swap-card[data-state="fund"]').waitFor({ state: 'detached', timeout: 1000 });
  await page.locator('.tab[data-tab="history"]').click();
  const row = page.locator('.history-item', { hasText: 'cancelled' });
  await row.waitFor({ timeout: 5000 });

  // A payment could still arrive, so the recovery text picks a cancelled swap back up, by asking the chains.
  await page.locator('.tab[data-tab="rescue"]').click();
  await page.locator('#rescue-paste').fill(text);
  await page.locator('#rescue-paste-go').click();
  await page.locator('.swap-card[data-state="fund"]').waitFor({ timeout: 30000 });
  step('a cancelled swap can be rescued with pasted text');

  await confirm(page);
  await page.locator('.swap-card[data-state="fund"]').waitFor({ state: 'detached', timeout: 10000 });
  await page.locator('.tab[data-tab="history"]').click();
  await row.locator('.history-row').click();
  await row.getByRole('button', { name: 'Forget' }).click();
  await row.waitFor({ state: 'detached', timeout: 5000 });
  await checkNoErrors(page);
  await page.context().close();
  step('once cancelled, a swap can be forgotten');

  const early = await newPage();
  await upToRecovery(early, false);
  if (await early.locator('#show-codes').count()) throw new Error('QR codes offered on a computer');
  await early.locator('#cancel-order').click();
  await early.locator('#cancel-order').waitFor({ state: 'detached', timeout: 10000 });
  if (await early.locator('#cancel-confirm').count()) throw new Error('asked to confirm a cancel before the address was shown');
  await early.locator('.tab[data-tab="history"]').click();
  await early.locator('.history-item', { hasText: 'cancelled' }).waitFor({ timeout: 5000 });
  await checkNoErrors(early);
  await early.context().close();
  step('a swap cancelled before its recovery file is checked goes without a warning');

  // A phone whose browser offers only the camera and photos: the recovery goes out as QR codes, and a screenshot of one reads back,
  // both to unlock the next step and in Rescue, on a browser that has never seen the swap.
  // A coarse pointer, while test.coarse is set: the test wallet connects as on a computer first.
  const asPhone = (page) => page.addInitScript(() => {
    const real = window.matchMedia.bind(window);
    window.matchMedia = (q) => real(q === '(pointer: coarse)' && localStorage.getItem('test.coarse') ? 'all' : q);
  });
  // A phone screen's pixel density, so the screenshot is as sharp as a real one.
  const phoneScreen = { width: 400, height: 860, deviceScaleFactor: 3 };
  const phoneish = await newPage(phoneScreen, asPhone);
  await upToRecovery(phoneish, false);
  await phoneish.evaluate(() => localStorage.setItem('test.coarse', '1'));
  await phoneish.reload();
  await phoneish.locator('#show-codes').click({ timeout: 30000 });
  // It opens full screen at once, which is what a person screenshots.
  const code = phoneish.locator('.qr-full > img');
  await code.waitFor({ timeout: 10000 });
  // Above the code, what the swap is, so a screenshot can be told apart from others later.
  const details = await phoneish.locator('.qr-full-details').innerText();
  if (!/L-USDt → tUSDT0 · You send .+ L-USDt, you receive .+ tUSDT0/.test(details) || !/Recovery for swap \w{8} · /.test(details)) throw new Error(`the details read: ${details}`);
  await phoneish.screenshot({ path: path.join(shots, 'recovery-code-full.png') });
  const shot = path.join(shots, `recovery-code-${Date.now()}.png`);
  await code.screenshot({ path: shot });
  await phoneish.keyboard.press('Escape');
  await phoneish.locator('.qr-full').waitFor({ state: 'detached', timeout: 5000 });
  await phoneish.locator('.recovery-code canvas').waitFor({ timeout: 5000 });
  await phoneish.screenshot({ path: path.join(shots, 'recovery-codes-phone.png'), fullPage: true });
  if (await phoneish.locator('.pay-address').count()) throw new Error('showing the codes unlocked the next step');
  await phoneish.locator('#recovery-file').setInputFiles(shot);
  await phoneish.locator('.pay-address').waitFor({ timeout: 15000 });
  step('on a phone, the recovery shows as a QR code, and its screenshot unlocks the next step');
  const elsewhere = await newPage(phoneScreen, (p) => asPhone(p).then(() => p.addInitScript(() => localStorage.setItem('test.coarse', '1'))));
  await phoneTab(elsewhere, 'rescue');
  await elsewhere.locator('#rescue-file').setInputFiles(shot);
  await elsewhere.locator('.swap-card[data-state="fund"]').waitFor({ timeout: 30000 });
  const [here, there] = await Promise.all([phoneish, elsewhere].map((p) => p.locator('.pay-address').innerText()));
  if (here !== there) throw new Error(`the screenshot restored another address: ${there} for ${here}`);
  await phoneTab(elsewhere, 'rescue');
  await elsewhere.locator('#rescue-file').setInputFiles({ name: 'cat.png', mimeType: 'image/png', buffer: Buffer.from(await phoneish.screenshot({ clip: { x: 0, y: 0, width: 200, height: 120 } })) });
  await elsewhere.locator('#banner:not([hidden])', { hasText: 'No QR code could be read' }).waitFor({ timeout: 10000 });
  await checkNoErrors(phoneish);
  await Promise.all([phoneish, elsewhere].map((p) => p.context().close()));
  step('Rescue takes the screenshot on a browser that never saw the swap, derives the same address, and refuses a picture without a code');

  const lock = await newPage();
  await startSwap(lock, true, await walletCli('getnewaddress'));
  await lock.locator('.lock').waitFor({ timeout: 10000 });
  await lock.route((url) => url.href.startsWith(RPC), async (route) => {
    const body = route.request().postDataJSON();
    if (!(body?.method === 'eth_call' && body.params[0].data.startsWith(LOCKS))) return route.fallback();
    return route.fulfill({ json: { jsonrpc: '2.0', id: body.id, result: openLock } });
  });
  await confirm(lock);
  await refused(lock, 'already been locked', 'lock');
  await lock.unrouteAll();
  await confirm(lock);
  await lock.locator('.swap-card[data-state="lock"]').waitFor({ state: 'detached', timeout: 10000 });
  await lock.context().close();
  step('P to L cancels too, unless its lock exists');
}

// The maker locks as soon as it has the page's signature, so the page's messages are held back until it asks for its refund.
// A maker that signed never locks, and the coin goes back on the key path, looking like any claim.
async function early() {
  let holding = false;
  const page = await newPage(undefined, (p) => p.routeWebSocket(/.*/, (ws) => {
    const relay = ws.connectToServer();
    ws.onMessage((m) => { if (!(holding && String(m).startsWith('["EVENT"'))) relay.send(m); });
    relay.onMessage((m) => ws.send(m));
  }));
  const file = await startSwap(page, false);
  await page.locator('.pay-address').waitFor();
  holding = true;
  await pay(await page.locator('.pay-address').innerText(), amountSats(env.AMOUNT), env.USDT);
  await page.locator('.early-refund').waitFor({ timeout: 120000 });
  // The page's answer to the claim offer never reached the maker, so it can't lock. The cancel goes out at once.
  holding = false;
  await page.locator('.early-refund').click();
  await page.locator('.swap-card[data-state="early_form"] .maker-cancelled').waitFor({ timeout: 60000 });
  step('the maker cancelled at once, before any fee coin or address');
  // The same swap restored from its file in another browser, which knows nothing of the cancel: it waits for the maker, says why,
  // and asking again gets the same answer.
  const elsewhere = await restoredPage(file);
  await elsewhere.locator('.restored-ask').waitFor({ timeout: 60000 });
  await elsewhere.locator('.early-refund').click();
  await elsewhere.locator('.swap-card[data-state="early_form"] .maker-cancelled').waitFor({ timeout: 60000 });
  step('restored in another browser, the swap says a refund asked for elsewhere can be asked again, and the maker answers the same');
  if (!(await page.locator('.early-go').isDisabled())) throw new Error('the refund can be asked for with no fee coin');
  const fee = await page.locator('.fee-address').innerText();
  await pay(fee, 30, env.LBTC);
  await walletCli('generatetoaddress', '1', await walletCli('getnewaddress'));
  const to = await walletCli('getnewaddress');
  await page.locator('.refund-to').fill(to);
  await page.locator('.fee-address').click();
  await page.locator('#toast', { hasText: 'Address copied' }).waitFor({ timeout: 2000 });
  if ((await page.evaluate(() => navigator.clipboard.readText())) !== fee) throw new Error('the fee address copied wrong');
  await page.locator('.fee-status', { hasText: 'Ready' }).waitFor({ timeout: 60000 });
  await page.locator('body').click({ position: { x: 5, y: 5 } });
  await new Promise((r) => setTimeout(r, 2500));
  if ((await page.locator('.refund-to').inputValue()) !== to) throw new Error('the refund address was lost when the page redrew');
  step('the refund form keeps the address through redraws, copies the fee address, and turns on once the fee coin is confirmed');
  await page.locator('.early-go:not([disabled])').click({ timeout: 10000 });
  step('asked for a refund before the maker locked');
  await page.locator('.swap-card[data-state="refunded"]').waitFor({ timeout: 120000 });
  const swap = await page.evaluate(() => Object.values(JSON.parse(localStorage.getItem('liq2any.swaps')))[0]);
  const refundLink = page.locator('.swap-card .refund-links a.explorer-spend', { hasText: 'Liquid refund' });
  await refundLink.waitFor({ timeout: 30000 });
  if (!(await refundLink.getAttribute('href')).includes(`/tx/${swap.refund_txid}`)) throw new Error('the refunded card links to another transaction');
  const tx = JSON.parse(await cli('getrawtransaction', swap.refund_txid, '1'));
  if (tx.vin[0].txinwitness.length !== 1) throw new Error(`the refund's witness has ${tx.vin[0].txinwitness.length} items, so it shows it was a refund`);
  const got = await receivedAt(to);
  if (got !== Number(swap.terms.liquid_amount)) throw new Error(`refunded ${got} units, expected ${swap.terms.liquid_amount}`);
  step('the maker agreed, and the refund paid it all back, as one signature, long before the lock height');
  // The other browser, still at the refund form, sees the coin go and says it came back, rather than asking for a fee coin again.
  await elsewhere.locator('.swap-card[data-state="refunded"]').waitFor({ timeout: 120000 });
  if ((await storedSwap(elsewhere)).refund_txid !== swap.refund_txid) throw new Error('the other browser links another refund');
  await elsewhere.context().close();
  step('the other browser, still at its refund form, sees the refund sent from the first, and stops asking for a fee coin');
  await checkNoErrors(page);
  await page.context().close();
}

// The page's view of Polygon's head, made to run behind by `offset.secs`, a block a second, so it locks with deadlines too near for
// the maker's gate.
async function headBehind(page, offset) {
  await page.route((url) => url.href.startsWith(RPC), async (route) => {
    const body = route.request().postDataJSON();
    if (body?.method !== 'eth_getBlockByNumber' || body.params[0] !== 'latest' || !offset.secs) return route.fallback();
    const json = await (await route.fetch()).json();
    const back = (hex) => `0x${(BigInt(hex) - BigInt(offset.secs)).toString(16)}`;
    return route.fulfill({ json: { ...json, result: { ...json.result, number: back(json.result.number), timestamp: back(json.result.timestamp) } } });
  });
}

const storedSwap = (page) => page.evaluate(() => Object.values(JSON.parse(localStorage.getItem('liq2any.swaps')))[0]);

// P→L before the maker locks. The maker won't lock with these deadlines, so only the page's request hands the lock back.
// First, Send max stops at what the wallet holds.
async function release() {
  const poor = await newPage();
  const holds = BigInt(Math.round(Number(env.AMOUNT) * 1e6));
  await poor.route((url) => url.href.startsWith(RPC), async (route) => {
    const body = route.request().postDataJSON();
    if (!(body?.method === 'eth_call' && body.params[0].data.startsWith(BALANCE_OF))) return route.fallback();
    return route.fulfill({ json: { jsonrpc: '2.0', id: body.id, result: `0x${holds.toString(16).padStart(64, '0')}` } });
  });
  await connectTestWallet(poor);
  await poor.locator('.flip').click();
  await poor.locator('tbody tr').first().waitFor({ timeout: 30000 });
  const max = poor.locator('#send-max');
  await poor.locator('#send-max[title^="All the tUSDT0 this wallet holds"]').waitFor({ timeout: 30000 });
  if (Number((await max.innerText()).replace(/[^0-9.]/g, '')) !== Number(env.AMOUNT)) throw new Error(`Send max shows ${await max.innerText()}`);
  await poor.locator('.flip').click();
  if ((await max.getAttribute('title')).startsWith('All the tUSDT0')) throw new Error('L to P is capped by the Polygon wallet');
  await checkNoErrors(poor);
  await poor.context().close();
  step('P to L\'s Send max stops at the wallet\'s tUSDT0, and L to P\'s doesn\'t');

  const offset = { secs: 0 };
  const page = await newPage();
  await headBehind(page, offset);
  await startSwap(page, true, await walletCli('getnewaddress'));
  await page.locator('.lock').waitFor({ timeout: 10000 });
  // The page adds the maker's minimum and 300 s to the head it reads, so the real deadlines land 60 s out.
  offset.secs = Number((await storedSwap(page)).terms.polygon_window_secs) + 300 - 60;
  await page.locator('.lock').click();
  await page.locator('.swap-card[data-state="await_maker"] .early-refund').waitFor({ timeout: 30000 });
  step('while the maker hasn\'t locked on Liquid, P to L offers to ask for a refund');
  // The maker reads the lock only once it is final, and says no before that, as it should.
  // The banner may still show the bad recovery file from the start.
  const earlier = await page.locator('#banner').innerText().catch(() => '');
  for (let i = 0; i < 20 && (await state(page)) !== 'refunded'; i++) {
    if (await page.locator('.swap-card[data-state="await_maker"] .early-refund').count()) await page.locator('.early-refund').click();
    await waitState(page, 'refunded', 5000).catch(() => {});
    // A maker turning it down only changes the status line. A banner means the request itself went wrong.
    const banner = page.locator('#banner:not([hidden])');
    if (await banner.count() && (await banner.innerText()) !== earlier) throw new Error(`asking for the release failed: ${await banner.innerText()}`);
  }
  await waitState(page, 'refunded', 5000);
  const lockLink = page.locator('.swap-card .refund-links a.explorer-polygon', { hasText: 'Polygon lock' });
  await lockLink.waitFor({ timeout: 5000 });
  if (!(await lockLink.getAttribute('href')).endsWith(`/tx/${(await storedSwap(page)).lock_hash}`)) throw new Error('the refunded card links somewhere else');
  step('the maker agreed, and the lock came back on Polygon, with the lock linked on the card');
  await checkNoErrors(page);
  await page.context().close();
}

// A coin of the wrong amount is still the taker's. Past the lock height it comes back by refund, and the swap never expires,
// even for a swap an older page had already marked expired.
async function wrong() {
  const page = await newPage();
  await startSwap(page, false);
  await page.locator('.pay-address').waitFor();
  const paid = amountSats(env.AMOUNT) - 100;
  await pay(await page.locator('.pay-address').innerText(), paid, env.USDT);
  await walletCli('generatetoaddress', '1', await walletCli('getnewaddress'));
  await page.locator('.swap-card[data-state="fund"] .warn', { hasText: 'wrong asset or amount' }).waitFor({ timeout: 60000 });
  const swap = await storedSwap(page);
  await walletCli('generatetoaddress', String(Math.max(0, swap.terms.lock_height - Number(await cli('getblockcount')) + 1)), await walletCli('getnewaddress'));
  await waitState(page, 'refund', 60000);
  step('past the lock height, a swap holding the wrong coin goes to a refund, not to expired');

  await page.evaluate((id) => {
    const all = JSON.parse(localStorage.getItem('liq2any.swaps'));
    all[id].state = 'expired';
    localStorage.setItem('liq2any.swaps', JSON.stringify(all));
  }, swap.id);
  await page.reload();
  for (let i = 0; i < 60 && (await storedSwap(page)).state !== 'refund'; i++) await new Promise((r) => setTimeout(r, 500));
  if ((await storedSwap(page)).state !== 'refund') throw new Error(`an expired swap holding a coin stayed ${(await storedSwap(page)).state}`);
  step('a swap an older page marked expired, with a coin at its address, goes back to a refund');

  await page.locator('.tab[data-tab="history"]').click();
  await page.locator('.history-item').first().locator('.history-row').click();
  await page.getByRole('button', { name: 'Open' }).first().click();
  await waitState(page, 'refund', 10000);
  const note = await page.locator('.refund-asset:not([hidden])').innerText({ timeout: 15000 });
  if (!note.includes(`${(paid / 1e8).toFixed(8).replace(/\.?0+$/, '')} USDt`) || !note.includes('not the swap')) throw new Error(`the refund says: ${note}`);
  step('the refund says it sends back the coin that arrived, not the swap\'s amount');
  if (!(await page.locator('.refund').isDisabled())) throw new Error('Refund is on with no fee coin');
  await pay(await page.locator('.fee-address').innerText(), 30, env.LBTC);
  // The suite mines every 3 seconds and its stand-in Esplora sees only confirmed coins, so an unconfirmed fee coin can't be caught here.
  await walletCli('generatetoaddress', '1', await walletCli('getnewaddress'));
  const back = await walletCli('getnewaddress');
  await page.locator('.fee-status', { hasText: 'Ready' }).waitFor({ timeout: 60000 });
  await page.locator('.refund:not([disabled])').waitFor({ timeout: 10000 });
  step('Refund is off with no fee coin, and on once it is confirmed');
  await page.locator('.refund-to').fill(back);
  await page.locator('.refund').click();
  await waitState(page, 'refunded', 120000);
  const got = await receivedAt(back);
  if (got !== paid) throw new Error(`the refund paid ${got} units, expected ${paid}`);
  step('the wrong coin came back in full');
  await checkNoErrors(page);
  await page.context().close();
}

// A coin of the wrong amount comes back early too: the maker cancels at once, and signs its refund.
async function wrongEarly() {
  const page = await newPage();
  await startSwap(page, false);
  await page.locator('.pay-address').waitFor();
  const paid = amountSats(env.AMOUNT) - 100;
  await pay(await page.locator('.pay-address').innerText(), paid, env.USDT);
  await walletCli('generatetoaddress', '1', await walletCli('getnewaddress'));
  await page.locator('.swap-card[data-state="fund"] .early-refund').click({ timeout: 60000 });
  await page.locator('.swap-card[data-state="early_form"] .maker-cancelled').waitFor({ timeout: 60000 });
  step('with only a wrong coin paid, the page offers an early refund, and the maker cancels');
  const note = await page.locator('.refund-asset:not([hidden])').innerText({ timeout: 15000 });
  if (!note.includes('not the swap')) throw new Error(`the refund says: ${note}`);
  await pay(await page.locator('.fee-address').innerText(), 30, env.LBTC);
  await walletCli('generatetoaddress', '1', await walletCli('getnewaddress'));
  const back = await walletCli('getnewaddress');
  await page.locator('.refund-to').fill(back);
  await page.locator('.early-go:not([disabled])').click({ timeout: 60000 });
  await waitState(page, 'refunded', 120000);
  const got = await receivedAt(back);
  if (got !== paid) throw new Error(`the refund paid ${got} units, expected ${paid}`);
  const swap = await storedSwap(page);
  if (Number(await cli('getblockcount')) >= swap.terms.lock_height) throw new Error('the refund waited for the lock height');
  step('the wrong coin came back in full, long before the lock height');
  await checkNoErrors(page);
  await page.context().close();
}

const LOCKS = '0xed5e8437';
const BALANCE_OF = '0x70a08231';
const word = (hex) => hex.replace(/^0x/, '').padStart(64, '0');
// What `locks(id)` returns for an open lock: eleven words, the third its state.
const openLock = `0x${word('1')}${word('ffffffff')}${word('1')}${'0'.repeat(64 * 8)}`;

const tokenBalance = async (who) => BigInt(await polygonRpc('eth_call', [{ to: env.TOKEN, data: `${BALANCE_OF}${word(who)}` }, 'latest']));


// The stand-in token's own faucet, with a wallet that has never used it.
async function faucet() {
  const broke = await freshWallet(false);
  const noPol = await newPage(undefined, null, false, broke);
  await noPol.goto(`http://127.0.0.1:${site.port}/#faucet`);
  await noPol.locator('#sideswap-note', { hasText: 'SideSwap' }).waitFor({ timeout: 15000 });
  if (!(await noPol.locator('.card.faucet .addr').innerText()).includes(env.USDT)) throw new Error('the page should name the Liquid asset');
  await noPol.locator('#faucet-connect').click();
  await noPol.locator('#drip').click();
  await noPol.locator('#banner:not([hidden])', { hasText: 'test POL first' }).waitFor({ timeout: 10000 });
  await noPol.context().close();

  const who = await freshWallet();
  const page = await newPage(undefined, null, false, who);
  await page.goto(`http://127.0.0.1:${site.port}/#faucet`);
  await page.locator('#faucet-connect').click();
  // A wallet that never answers: Stop waiting frees the page.
  await page.evaluate(() => localStorage.setItem('test.signDelay', '600000'));
  await page.locator('#drip').click();
  await page.locator('#wallet-stop').click({ timeout: 15000 });
  await page.locator('#banner:not([hidden])', { hasText: 'Stopped waiting for Test Wallet' }).waitFor({ timeout: 5000 });
  await page.locator('#wallet-wait').waitFor({ state: 'detached', timeout: 5000 });
  step('a wallet that never answers can be given up on, and the page says approving later still sends it');
  await page.reload();
  await page.locator('#faucet-connect, #drip').first().waitFor({ timeout: 15000 });
  if (await page.locator('#faucet-connect').count()) await page.locator('#faucet-connect').click();
  await page.evaluate(() => localStorage.setItem('test.signDelay', '2000'));
  await page.locator('#drip').click();
  const waiting = page.locator('#wallet-wait', { hasText: 'Approve in Test Wallet' });
  await waiting.waitFor({ timeout: 15000 });
  if (!/in its own window/.test(await waiting.innerText())) throw new Error('the approval note doesn\'t say where to look');
  await waiting.waitFor({ state: 'detached', timeout: 15000 });
  await page.evaluate(() => localStorage.removeItem('test.signDelay'));
  step('while the wallet has a transaction to approve, the page says so, and the note goes once it is sent');
  await page.locator('#faucet-balance', { hasText: '100 tUSDT0' }).waitFor({ timeout: 60000 });
  if ((await tokenBalance(who.address)) !== 100000000n) throw new Error('the faucet gave another amount');
  step('a new wallet gets its test tUSDT0 from the stand-in token, and one with no POL is told so');

  // Sending it on, for a wallet that doesn't list the stand-in token: mistakes are refused before the wallet is asked.
  const to = `0x${randomBytes(20).toString('hex')}`;
  const sendTo = async (address, amount, refusal) => {
    await page.locator('#send-to').fill(address);
    await page.locator('#send-amount').fill(amount);
    await page.locator('#send').click();
    if (refusal) {
      await page.locator('#banner:not([hidden])', { hasText: refusal }).waitFor({ timeout: 10000 });
    }
  };
  if (!(await page.locator('#token-address').innerText()).includes(env.TOKEN)) throw new Error('the page should name the token contract');
  await sendTo('0x1234', '5', "isn't a Polygon address");
  await sendTo(env.TOKEN, '5', 'contract');
  await sendTo(who.address, '5', 'own address');
  await sendTo(to, '100.5', 'holds only 100');
  await sendTo(to, 'lots', 'Enter an amount');
  if ((await tokenBalance(who.address)) !== 100000000n) throw new Error('a refused send moved tokens');
  await sendTo(to, '25.5', null);
  await page.locator('#faucet-balance', { hasText: '74.5 tUSDT0' }).waitFor({ timeout: 60000 });
  await page.locator('.wallet-balances', { hasText: '74.5 tUSDT0' }).first().waitFor({ timeout: 10000 });
  if ((await tokenBalance(to)) !== 25500000n) throw new Error('the send delivered another amount');
  await page.locator('.faucet-send').scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(shots, 'faucet-send.png'), fullPage: true });
  await checkNoErrors(page);
  await page.context().close();
  step('it sends tUSDT0 on to another address, and refuses a bad address, a contract, itself, too much, or no amount');
}

// A maker that stops publishing has to drop off a page that's already open. Moving the page's clock past every offer's
// expiry looks the same as all of them going quiet.
async function deadMakers() {
  const page = await newPage(undefined, (p) => p.clock.install());
  await page.locator('tbody tr').first().waitFor({ timeout: 30000 });
  await page.clock.fastForward(5 * 60 * 1000);
  await page.locator('tbody tr').first().waitFor({ state: 'detached', timeout: 15000 });
  await page.context().close();
  step('a maker that stops publishing drops off a page that is already open');
}

// A quote counts down, and once its price lapses the page offers a new one instead of an accept the maker would refuse.
// The suite's maker holds a price for 4 s.
async function quoteExpiry() {
  const page = await newPage();
  await connectTestWallet(page);
  await page.locator('tbody tr').first().waitFor({ timeout: 30000 });
  await page.locator('#amount').fill(env.AMOUNT);
  await page.locator('#go:not(:disabled)').click();
  await page.locator('#accept').waitFor({ timeout: 30000 });
  const first = await page.locator('#quote-left').textContent();
  await page.waitForFunction((was) => document.getElementById('quote-left')?.textContent !== was, first, { timeout: 3000 });
  await page.locator('#requote').waitFor({ timeout: 10000 });
  if (await page.locator('#accept').count() || (await page.locator('#quote-left').textContent()) !== 'Expired') throw new Error('an expired price can still be accepted');
  await page.locator('#requote').click();
  await page.locator('#accept').waitFor({ timeout: 30000 });
  await page.locator('.btn.quiet', { hasText: 'Cancel' }).click();
  await checkNoErrors(page);
  await page.context().close();
  step('a quote counts down, and an expired price offers a new one instead of Accept');
}

// The network switch. The suite's chains aren't mainnet, so a page switched to mainnet must refuse to run, which is the guard
// that matters: mainnet's name never goes with other chains. Mainnet has no program yet, so one page is told it has.
// The published page pins every file by hash. It runs as published, and refuses a changed script or WebAssembly.
async function pinnedFiles() {
  const open = async (tamper) => {
    const context = await browser.newContext();
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
    const requests = [];
    page.on('request', (r) => requests.push(r.url()));
    if (tamper) await page.route(tamper.url, async (route) => {
      const body = Buffer.from(await (await route.fetch()).body());
      await route.fulfill({ body: tamper.change(body), contentType: tamper.type });
    });
    await page.goto(`http://127.0.0.1:${site.port}/stamped/`);
    return { page, context, errors, requests };
  };
  const plain = await open(null);
  await plain.page.locator('html[data-network]').waitFor({ state: 'attached', timeout: 30000 });
  if (plain.errors.some((e) => /integrity|digest|WebAssembly/i.test(e))) throw new Error(`the stamped page reported: ${plain.errors}`);
  // Every file is asked for at an address carrying its hash, so no copy cached from an earlier build can be paired with this one.
  const unversioned = plain.requests.filter((u) => /\/stamped\/.*\.(js|css|wasm)(\?|$)/.test(u) && !/\?v=[0-9a-f]{16}$/.test(u));
  if (unversioned.length) throw new Error(`files asked for without their version: ${unversioned}`);
  await plain.context.close();

  const script = await open({ url: '**/stamped/js/plan.js?v=*', type: 'text/javascript', change: (b) => Buffer.concat([b, Buffer.from('\n// changed\n')]) });
  await new Promise((r) => setTimeout(r, 3000));
  if (await script.page.locator('html[data-network]').count()) throw new Error('the page ran with a changed script');
  if (!script.errors.some((e) => /integrity/i.test(e))) throw new Error(`no integrity error for a changed script: ${script.errors}`);
  await script.context.close();

  const wasm = await open({ url: '**/stamped/wasm/*.wasm?v=*', type: 'application/wasm', change: (b) => Buffer.concat([b, Buffer.from([0, 0])]) });
  await wasm.page.locator('#banner:not([hidden])', { hasText: "doesn't match its build" }).waitFor({ timeout: 30000 });
  if (await wasm.page.locator('html[data-network]').count()) throw new Error('the page ran with changed WebAssembly');
  await wasm.context.close();
  step('the published page runs as stamped, and refuses a changed script or WebAssembly');
}

// On mainnet, the menu's link to BTC Swaps opens in this tab, except while a swap is unfinished, when they open a new one
// so this tab keeps the swap going.
async function sisterLinks() {
  for (const state of [null, 'fund', 'done']) {
    const page = await newPage({ width: 1200, height: 1000 }, async (p) => {
      await mainnetConfig(p);
      await p.context().route('https://swapmarket.github.io/', (r) => r.fulfill({ body: '<title>BTC Swaps</title>', contentType: 'text/html' }));
      await p.addInitScript((swaps) => {
        if (!sessionStorage.getItem('seen')) {
          sessionStorage.setItem('seen', '1');
          localStorage.setItem('liq2any.network', 'mainnet');
          if (swaps) localStorage.setItem('liq2any.swaps.mainnet', swaps);
        }
      }, state && JSON.stringify({ x: { id: 'x', state } }));
    });
    await page.locator('html[data-network="mainnet"]').waitFor({ state: 'attached', timeout: 30000 });
    const opened = page.context().waitForEvent('page', { timeout: 5000 }).catch(() => null);
    await page.locator('a.tab', { hasText: 'Bitcoin' }).click();
    const other = await opened;
    const unfinished = state === 'fund';
    if (unfinished && (!other || await page.title() !== 'liq2any')) throw new Error('with a swap unfinished, BTC Swaps did not open in a new tab');
    if (!unfinished) {
      await page.waitForURL('https://swapmarket.github.io/', { timeout: 10000 });
      if (other) throw new Error(`with ${state ?? 'no'} swap, BTC Swaps opened a new tab too`);
    }
    await page.context().close();
  }
  step('BTC Swaps opens in this tab, or in a new one while a swap is unfinished');
}

// Framed by another site, the page runs nothing and only offers itself in its own tab, so an overlay can't steer clicks on it.
async function refusesFrames() {
  const other = await serve((req, res) => {
    res.setHeader('content-type', 'text/html');
    res.end(`<!doctype html><iframe src="http://127.0.0.1:${site.port}/" width="800" height="600"></iframe>`);
  });
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.goto(`http://127.0.0.1:${other.port}/`);
  const frame = page.frameLocator('iframe');
  await frame.locator('a', { hasText: 'Open it in its own tab' }).waitFor({ timeout: 30000 });
  await new Promise((r) => setTimeout(r, 2000));
  if (await frame.locator('html[data-network]').count() || await frame.locator('#amount').count()) throw new Error('the page ran inside a frame');
  if (await frame.locator('a', { hasText: 'Open it in its own tab' }).getAttribute('target') !== '_blank') throw new Error('the link opens inside the frame');
  await context.close();
  other.server.close();
  step('inside another site\'s frame, the page runs nothing and offers itself in its own tab');
}

// The test config fills in these chains' endpoints over whichever network was chosen. On mainnet it keeps mainnet's name, so the
// page holds these test chains to mainnet, and refuses them. It never reaches a real endpoint: the overlay replaces them all.
const mainnetConfig = (p) => p.route('**/js/config.js', async (route) => {
  const body = (await (await route.fetch()).text()).replace(/\nObject\.assign\(NETWORK, /, '\nconst wasMainnet = NETWORK === NETWORKS.mainnet;$&')
    + "\nif (wasMainnet) Object.assign(NETWORK, { name: 'mainnet', regtest: false, faucet: null, label: 'Liquid + Polygon mainnet' });\n";
  await route.fulfill({ body, contentType: 'text/javascript' });
});

async function networkSwitch() {
  const page = await newPage();
  await page.locator('tbody tr').first().waitFor({ timeout: 30000 });
  await page.context().close();
  // A first visit, with nothing stored, opens on mainnet. These chains aren't mainnet, so it refuses to run, and says so.
  const first = await newPage({ width: 1200, height: 1000 }, async (p) => {
    await mainnetConfig(p);
    await p.addInitScript(() => {
      if (!sessionStorage.getItem('seen')) {
        sessionStorage.setItem('seen', '1');
        localStorage.removeItem('liq2any.network');
      }
    });
  });
  await first.locator('html[data-network="mainnet"]').waitFor({ state: 'attached', timeout: 30000 });
  if (await first.locator('#net').isVisible()) throw new Error('mainnet shows a network badge');
  await first.locator('#banner:not([hidden])', { hasText: 'an endpoint is on another network' }).waitFor({ timeout: 30000 });
  if (await first.evaluate(() => localStorage.getItem('liq2any.network')) !== null) throw new Error('a first visit stored a choice');
  await first.context().close();
  step('a first visit opens on mainnet');

  const real = await newPage({ width: 1200, height: 1000 }, mainnetConfig);
  await real.locator('tbody tr').first().waitFor({ timeout: 30000 });
  await real.locator('.star').first().click();
  await real.locator('.star.on').first().waitFor({ timeout: 3000 });
  const testSettings = await real.evaluate(() => localStorage.getItem('liq2any.settings'));
  await openSettings(real);
  if (!/real funds/.test(await real.locator('#network-note').innerText())) throw new Error('no warning before switching to mainnet');
  await real.locator('#switch-network').click();
  await real.locator('html[data-network="mainnet"]').waitFor({ state: 'attached', timeout: 30000 });
  await real.locator('#banner:not([hidden])', { hasText: 'set to mainnet, and an endpoint is on another network' }).waitFor({ timeout: 30000 });
  if (await real.locator('.tab[data-tab="faucet"]').isVisible()) throw new Error('the faucet shows on mainnet');
  for (const name of ['']) {
    const link = real.locator(`a.tab[href="https://swapmarket.github.io/${name}"]`);
    if (!(await link.isVisible()) || (await link.getAttribute('target')) !== '_blank') throw new Error(`no link to swapmarket.github.io/${name} on mainnet`);
  }
  if (await real.locator('tbody tr').count()) throw new Error('offers show on a page that refused to run');
  const kept = await real.evaluate(() => [localStorage.getItem('liq2any.settings'), localStorage.getItem('liq2any.settings.mainnet'), localStorage.getItem('liq2any.swaps.mainnet')]);
  if (kept[0] !== testSettings || (kept[1] ?? '').includes('favorites') || kept[2]) throw new Error(`mainnet shares storage with the test network: ${kept}`);
  step('switched to mainnet, the page shows it, hides the faucet, keeps its own storage, and refuses chains that aren\'t mainnet');

  await openSettings(real);
  await real.locator('#switch-network', { hasText: 'Switch to test networks' }).click();
  await real.locator('.star.on').first().waitFor({ timeout: 30000 });
  if (await real.locator('html[data-network="mainnet"]').count() || !(await real.locator('#net').isVisible())) throw new Error('still on mainnet after switching back, or no test badge');
  if (await real.locator('.mainnet-only:visible').count()) throw new Error('the sister sites\' links show on a test network');
  step('switching back brings the test network back as it was');
  await real.context().close();
}

async function look() {
  await deadMakers();
  await quoteExpiry();
  await phoneWallets();
  await connectOrder();
  await p2lBalance();
  await walletStays();
  await amountStays();
  await pageLoading();
  await networkSwitch();
  await pinnedFiles();
  await refusesFrames();
  await sisterLinks();
  await walletConnectWait();
  await settingsSources();
  await liveBook();
  const phone = await newPage({ width: 400, height: 800 });
  await phone.locator('tbody tr').first().waitFor({ timeout: 30000 });
  await phone.locator('#amount').fill(env.AMOUNT);
  await checkSettingsLogs(phone);
  await phone.locator('.star').first().click();
  await phone.locator('.star.on').first().waitFor({ timeout: 3000 });
  await phone.locator('#only-favorites').check();
  await phone.locator('.star.on').first().waitFor({ timeout: 3000 });
  await phone.reload();
  await phone.locator('.star.on').first().waitFor({ timeout: 30000 });
  if (!(await phone.locator('#only-favorites').isChecked())) throw new Error('"only favorites" did not survive a reload');
  await phone.locator('.star.on').first().click();
  await phone.locator('tbody tr').waitFor({ state: 'detached', timeout: 3000 });
  await phone.locator('#only-favorites').uncheck();
  await phone.locator('tbody tr').first().waitFor({ timeout: 3000 });
  step('a favorite and the switch survive a reload, and the switch hides everyone else');
  step('Settings can download and delete the logs');
  await phone.screenshot({ path: path.join(shots, 'phone.png'), fullPage: true });
  const wide = await phone.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  if (wide) throw new Error('the page scrolls sideways on a phone');
  await checkNoErrors(phone);
  await phone.context().close();
}

// ---- Trades, L-BTC against L-USDt (docs/lbtc.md), against the suite's trading maker and Bitfinex's live book ----

const tradeOf = (page) => page.evaluate((key) => JSON.parse(localStorage.getItem(key)), `liq2any.trade.${env.NETWORK_NAME}`);
// What the node's wallet holds at this address, by asset, in base units, mempool included.
async function heldAt(address) {
  const coins = JSON.parse(await walletCli('listunspent', '0', '9999999', JSON.stringify([address])));
  const sum = (asset) => coins.filter((c) => c.asset === asset).reduce((s, c) => s + BigInt(Math.round(c.amount * 1e8)), 0n);
  return { usdt: sum(env.USDT), lbtc: sum(env.LBTC) };
}
const mineOne = async () => walletCli('generatetoaddress', '1', await walletCli('getnewaddress'));

// Up to the coins at the one-time address, confirmed: the page offers a maker's firm offer next.
// Whether some run saw the mempool screen: checked at the end, so one race with the miner doesn't hide it for good.
let seenOnce = false;
async function tradeFunded(side, typed, beforeConfirm = async () => {}, extra = 0) {
  const { page, to, file, t } = await tradeStarted(side, typed);
  await pay(t.key.address, Number(t.give) + extra, side === 'buy' ? env.USDT : 'bitcoin');
  // Seen in the mempool: the price screen already, its Swap off until the coins confirm. The suite's miner may confirm them
  // before the page looks, so this is checked whenever it shows.
  const seen = page.locator('#trade-seen', { hasText: 'waiting for 1 confirmation' });
  await Promise.race([seen.waitFor({ timeout: 30000 }), page.waitForFunction((key) => JSON.parse(localStorage.getItem(key))?.state !== 'deposit', `liq2any.trade.${env.NETWORK_NAME}`, { timeout: 30000 })]);
  if (await seen.isVisible()) {
    // The button, read at once with the message: off. The suite's miner may confirm the coins any moment after, which is fine.
    if (!(await page.locator('#trade-accept', { hasText: 'waiting for 1 confirmation' }).isDisabled())) throw new Error('Accept could be pressed with the coins unconfirmed');
    seenOnce = true;
  }
  await beforeConfirm();
  await mineOne();
  // Once the coins are in, the page asks the maker for its firm offer by itself: no press.
  await page.waitForFunction((key) => JSON.parse(localStorage.getItem(key))?.state !== 'deposit', `liq2any.trade.${env.NETWORK_NAME}`, { timeout: 30000 });
  step(`${side}: the one-time address got the coins`);
  return { page, to, give: BigInt(t.give), file };
}

// Up to the one-time address shown, nothing paid to it yet.
async function tradeStarted(side, typed) {
  const page = await newPage();
  // L-BTC from the swap form's menus: chosen on one side, the other becomes L-USDt.
  await page.locator(side === 'buy' ? '#pick-target' : '#pick-source').click();
  await page.locator(side === 'buy' ? '[data-target=lbtc]' : '[data-source=lbtc]').click();
  const pair = [await page.locator('#pick-source').innerText(), await page.locator('#pick-target').innerText()].map((t) => t.replace(/[^\w-]/g, ''));
  if (pair.join() !== (side === 'buy' ? 'L-USDt,L-BTC' : 'L-BTC,L-USDt')) throw new Error(`the pair shown is ${pair}`);
  const to = await walletCli('getnewaddress');
  await page.locator('#amount').fill(typed);
  await page.locator('#to').fill(to);
  // The maker's offer arrives once its signer's own view of the book is live; then the price shows, and the button.
  await page.locator('#go:not(:disabled)', { hasText: 'Start swap' }).waitFor({ timeout: 60000 });
  if (!(await page.locator('.row.to .amount').inputValue()).startsWith('≈ ')) throw new Error('no live price in the receive box');
  await page.screenshot({ path: path.join(shots, `trade-${side}-form.png`) });
  await page.locator('#go').click();
  // The recovery file first, saved and read back; only then the address.
  const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#download').click()]);
  const file = path.join(shots, `trade-recovery-${Date.now()}.json`);
  await download.saveAs(file);
  if (await page.locator('.pay-address').count()) throw new Error('the one-time address showed before the recovery file was read back');
  await page.locator('#recovery-file').setInputFiles(file);
  // The one-time address, to copy or scan; with L-USDt, nothing else is asked for.
  await page.locator('.pay-address').waitFor({ timeout: 10000 });
  await page.locator('#trade .qr').waitFor({ timeout: 10000 });
  // A reload in the middle loses nothing: the trade comes back where it was, the WebAssembly loaded first.
  await page.reload();
  await page.locator('.pay-address').waitFor({ timeout: 30000 });
  return { page, to, file, t: await tradeOf(page) };
}

async function tradeOffered(page, side) {
  await page.locator('#trade-accept:not(:disabled)').waitFor({ timeout: 30000 });
  await page.screenshot({ path: path.join(shots, `trade-${side}-offer.png`) });
  step(`${side}: the maker's firm offer arrived, priced live`);
}

async function trades() {
  // The sale overpays by 5,000 sats: said on the card, and back with the trade.
  for (const [side, typed, extra] of [['buy', '20', 0], ['sell', '0.0003', 5_000]]) {
    const { page, to, give, file } = await tradeFunded(side, typed, async () => {}, extra);
    if (extra) await page.locator('#trade-extra', { hasText: 'comes back to your address with the trade' }).waitFor({ timeout: 30000 });
    await tradeOffered(page, side);
    // Read and pressed at once, in the page: the card is drawn again each second, with the price then.
    const label = await page.locator('#trade-accept').evaluate((b) => { const text = document.getElementById('trade-get').innerText; b.click(); return text; });
    await page.locator('#trade-done').waitFor({ timeout: 30000 });
    await page.screenshot({ path: path.join(shots, `trade-${side}-done.png`) });
    const t = await tradeOf(page);
    // Exactly what was signed, at the taker's own address.
    const held = await heldAt(to);
    const want = side === 'buy' ? { usdt: 0n, lbtc: BigInt(t.signed.get) } : { usdt: BigInt(t.signed.get), lbtc: BigInt(extra) };
    if (held.usdt !== want.usdt || held.lbtc !== want.lbtc) throw new Error(`${side}: the taker holds ${held.usdt} L-USDt and ${held.lbtc} sats, not ${want.usdt} and ${want.lbtc}`);
    step(`${side}: done, and the taker's address holds exactly what it signed for`);
    // What was signed is what the button said when pressed: L-BTC to 8 places, L-USDt to cents, rounded down.
    const got = BigInt(t.signed.get);
    const shown = side === 'buy' ? `${got / 100000000n}.${(got % 100000000n).toString().padStart(8, '0')}` : `${got / 100000000n}.${((got % 100000000n) / 1000000n).toString().padStart(2, '0')}`;
    if (!label.toUpperCase().includes(shown)) throw new Error(`signed ${shown}, but the review said "${label}"`);
    step(`${side}: signed exactly the amount the review showed`);
    // The explorer's link shows the taker's outputs in the clear: the amount it got among them.
    const href = await page.locator('.explorer-trade').getAttribute('href');
    if (!href.includes(`/tx/${t.signed.txid}#blinded=${t.signed.get},`) && !href.includes(`,${t.signed.get},`)) throw new Error(`the explorer link doesn't unblind ${t.signed.get}: ${href}`);
    step(`${side}: the explorer link unblinds what the taker got`);
    console.log(`TRADE ${side} ${give} ${t.signed.get} ${t.signed.txid}`);
    // Ended, it stays in History, as swaps do: what was given and got, and the explorer link unblinding it.
    await page.locator('.tab[data-tab="history"]').click();
    const row = page.locator('.trade-record', { hasText: 'done' });
    await row.locator('.history-row').click();
    const recorded = await row.locator('a').getAttribute('href');
    if (!recorded.includes(`/tx/${t.signed.txid}#blinded=`)) throw new Error(`History's link: ${recorded}`);
    if ((await page.evaluate((k) => localStorage.getItem(k), `liq2any.trade-history.${env.NETWORK_NAME}`)).includes(t.key.secret)) throw new Error('History kept the one-time key');
    step(`${side}: in History, with its explorer link, and without the one-time key`);
    await checkNoErrors(page);
    await page.context().close();
    // Its recovery file, restored once the trade is done: the used address is looked up, and never offered to be paid again.
    const later = await newPage();
    await later.locator('.tab[data-tab="rescue"]').click();
    await later.locator('#rescue-file').setInputFiles(file);
    // The suite's stand-in for Esplora reads an address's history by scanning every block the first time: slow on a long chain.
    // Read from the chain: the transaction spending the address paid the taker's address, with the maker's coins, so a trade.
    await later.locator('#trade-spent', { hasText: 'The trade went through' }).waitFor({ timeout: 120000 }).catch(async (e) => {
      throw new Error(`${e.message.split('\n')[0]}; the card said: ${await later.locator('#trade').innerText().catch(() => 'nothing')}; stored: ${await later.evaluate((k) => localStorage.getItem(k), `liq2any.trade.${env.NETWORK_NAME}`)}`);
    });
    if (await later.locator('.pay-address').count()) throw new Error('a used one-time address was shown to be paid again');
    const link = await later.locator('#trade a').first().getAttribute('href');
    if (!link.includes(`/tx/${t.signed.txid}`)) throw new Error(`the restored trade links ${link}, not its transaction`);
    step(`${side}: restored after it went through, it reads as a trade that went through, from the chain, with its transaction`);
    await later.context().close();
  }

  // The maker doesn't answer: after a minute the page offers the refund, and all of it comes back, less the refund's fee.
  {
    const pid = Number(env.TRADE_DAEMON_PID);
    let page, to, give;
    try {
      ({ page, to, give } = await tradeFunded('sell', '0.0002', async () => process.kill(pid, 'SIGSTOP')));
      await page.locator('#trade-asking').waitFor({ timeout: 10000 });
      await page.locator('#trade-no-offer').waitFor({ timeout: 75000 });
      await page.screenshot({ path: path.join(shots, 'trade-no-offer.png') });
    } finally {
      process.kill(pid, 'SIGCONT');
    }
    step('the maker gave no firm offer within a minute: the page says so and offers the refund');
    await page.locator('#trade-return').click();
    await page.locator('#trade-cancelled').waitFor({ timeout: 30000 });
    const held = await heldAt(to);
    if (held.lbtc >= give || held.lbtc < give - 200n) throw new Error(`returned ${held.lbtc} of ${give} sats`);
    step(`refunded: ${held.lbtc} of ${give} sats back, a fee of ${give - held.lbtc}, from the L-BTC itself`);
    await checkNoErrors(page);
    await page.context().close();
  }

  // The browser loses its data with coins at the one-time address: the recovery file, in another browser's Rescue, gets them back.
  {
    const { page: lost, to, give, file } = await tradeFunded('sell', '0.0002');
    await lost.context().close();
    const page = await newPage();
    await page.locator('.tab[data-tab="rescue"]').click();
    await page.locator('#rescue-file').setInputFiles(file);
    await page.locator('#trade-return').waitFor({ timeout: 60000 });
    step('restored in a new browser from the recovery file alone, the trade goes on from its coins');
    await page.locator('#trade-return').click();
    await page.locator('#trade-cancelled').waitFor({ timeout: 30000 });
    const held = await heldAt(to);
    if (held.lbtc >= give || held.lbtc < give - 200n) throw new Error(`returned ${held.lbtc} of ${give} sats`);
    step(`and sends them back: ${held.lbtc} of ${give} sats`);
    await checkNoErrors(page);
    await page.context().close();
  }

  // The wrong coins: selling L-BTC, the taker sends L-USDt and too little L-BTC. The page says what arrived and why it doesn't
  // start the trade, won't drop it while coins are there, and returns all of them, whatever their asset.
  {
    const { page, to, t } = await tradeStarted('sell', '0.0002');
    await pay(t.key.address, 5_00000000, env.USDT);
    await pay(t.key.address, 10_000, 'bitcoin');
    await mineOne();
    const arrived = page.locator('#trade-arrived');
    await arrived.filter({ hasText: 'less than' }).waitFor({ timeout: 30000 });
    if (!(await arrived.innerText()).includes('L-USDt')) throw new Error(`what arrived: ${await arrived.innerText()}`);
    if (await page.locator('#trade-drop').count()) throw new Error('the trade could be dropped with coins at its address');
    await page.screenshot({ path: path.join(shots, 'trade-wrong-coins.png') });
    step('the wrong coins: the page says what arrived and why it is not the trade, and offers no way to leave them behind');
    await page.locator('#trade-return').click();
    await page.locator('#trade-cancelled').waitFor({ timeout: 30000 });
    const held = await heldAt(to);
    if (held.usdt !== 5_00000000n || held.lbtc >= 10_000n || held.lbtc < 9_900n) throw new Error(`returned ${held.usdt} L-USDt and ${held.lbtc} sats`);
    step(`and returns all of them: 5 L-USDt and ${held.lbtc} of 10,000 sats, a fee of ${10_000n - held.lbtc}`);
    await checkNoErrors(page);
    await page.context().close();
  }

  if (!seenOnce) throw new Error('no deposit was ever seen in the mempool before it confirmed');
  step('a deposit in the mempool showed the review, its Accept off until it confirmed');

  // A taker who never accepts: one offer, 30 seconds counted down on the review, then only the refund.
  {
    const { page, to, give } = await tradeFunded('sell', '0.0002');
    await page.locator('#trade-accept', { hasText: /^Accept \(\d+ s left\)$/i }).waitFor({ timeout: 30000 });
    // The countdown changes in place: the same button throughout, so a press spanning a redraw isn't lost.
    const before = await page.evaluate(() => { window.acceptBefore = document.getElementById('trade-accept'); return window.acceptBefore.innerText; });
    await page.waitForFunction((was) => document.getElementById('trade-accept')?.innerText !== was, before, { timeout: 5000 });
    if (!(await page.evaluate(() => window.acceptBefore === document.getElementById('trade-accept')))) throw new Error('Accept was drawn anew with its countdown');
    step('Accept counts down its seconds in place, the same button throughout');
    await page.locator('#trade-no-offer', { hasText: "wasn't confirmed in time" }).waitFor({ timeout: 120000 });
    const t = await tradeOf(page);
    if (t.asks !== 1) throw new Error(`${t.asks} offers asked for`);
    if (await page.locator('#trade-again').count()) throw new Error('"Ask again" after the last offer');
    await page.screenshot({ path: path.join(shots, 'trade-unconfirmed.png') });
    step('an offer not confirmed within 30 seconds leaves only a refund, with no asking again');
    await page.locator('#trade-return').click();
    await page.locator('#trade-cancelled').waitFor({ timeout: 30000 });
    const held = await heldAt(to);
    if (held.lbtc >= give || held.lbtc < give - 200n) throw new Error(`returned ${held.lbtc} of ${give} sats`);
    await checkNoErrors(page);
    await page.context().close();
  }

  // The maker stops answering once it has made its offer: the page signs, waits 30 seconds, and cancels.
  {
    const { page, to, give } = await tradeFunded('buy', '10');
    await tradeOffered(page, 'abandoned');
    const pid = Number(env.TRADE_DAEMON_PID);
    process.kill(pid, 'SIGSTOP');
    let t;
    try {
      await page.locator('#trade-accept').click();
      // The wait for the maker counts down on the card.
      const waiting = page.locator('#trade-waiting', { hasText: 's left' });
      const first = await waiting.innerText({ timeout: 10000 });
      await page.waitForFunction((t) => document.querySelector('#trade-waiting')?.textContent !== t, first, { timeout: 5000 });
      step('while the maker has the signed trade, the card counts down its 30 seconds');
      // L-USDt alone can't pay the refund's fee: the page asks for a little L-BTC, and sends everything back once it's there.
      await page.locator('#trade-fee').waitFor({ timeout: 60000 });
      await page.screenshot({ path: path.join(shots, 'trade-refund-fee.png') });
      t = await tradeOf(page);
      // Exactly what it asks: the refund's own fee at 0.1 sat per discount vbyte, measured on the refund.
      if (!(Number(t.need) > 0 && Number(t.need) < 100)) throw new Error(`the page asks for ${t.need} sats`);
      await pay(t.key.address, Number(t.need), 'bitcoin');
      await mineOne();
      // Sent, the cancel races the maker's trade until one confirms: only then is it final, and only then is the maker noted.
      await page.locator('#trade-cancelled', { hasText: 'on their way back to your address' }).waitFor({ timeout: 40000 });
      if (!(await page.locator('#trade-why', { hasText: "didn't complete the trade within 30 seconds" }).count())) throw new Error('the card doesn\'t say why the coins are coming back');
      if (await page.getByRole('button', { name: 'New trade' }).count()) throw new Error('a new trade was offered before the cancel confirmed');
      if (await page.evaluate((k) => Object.keys(JSON.parse(localStorage.getItem(k) ?? '{}')).length, `liq2any.trade-abandoned.${env.NETWORK_NAME}`)) throw new Error('the maker was noted before the cancel confirmed');
      step('the cancel, sent, waits to confirm before the maker is noted: its trade could still get there first');
      await mineOne();
      await page.locator('#trade-cancelled', { hasText: 'notes it beside this maker' }).waitFor({ timeout: 40000 });
      t = await tradeOf(page);
      await page.screenshot({ path: path.join(shots, 'trade-abandoned.png') });
    } finally {
      process.kill(pid, 'SIGCONT');
    }
    const held = await heldAt(to);
    if (held.usdt !== give || held.lbtc !== 0n) throw new Error(`after the cancel the taker holds ${held.usdt} L-USDt and ${held.lbtc} sats`);
    step(`abandoned: after 30 seconds the page asked for ${t.need} sats for the refund's fee, then sent back all ${held.usdt} L-USDt`);
    const refundHref = await page.locator('.explorer-trade').getAttribute('href');
    if (!refundHref.includes(`#blinded=${give},`)) throw new Error(`the refund's explorer link doesn't unblind the L-USDt: ${refundHref}`);
    // Woken, the maker gets the signed trade late: its signer refuses it, and the cancel holds the coins anyway.
    await new Promise((r) => setTimeout(r, 8000));
    await mineOne();
    if (await cli('getrawtransaction', t.signed.txid).then(() => true, () => false)) throw new Error('the abandoned trade went out after the cancel');
    console.log(`ABANDONED ${t.signed.txid}`);
    await page.getByRole('button', { name: 'New trade' }).click();
    await page.locator('#amount').fill('10');
    // Not skipped: still offered, with what it did noted beside it in the book. The taker decides, with its favorites.
    await page.locator('#go', { hasText: 'Start swap' }).waitFor({ timeout: 10000 });
    await page.locator('#trade-makers .abandoned-note').hover();
    await page.locator('.balloon', { hasText: "Didn't complete a trade of yours" }).waitFor({ timeout: 5000 });
    await page.locator('#trade-only-favorites').check();
    await page.locator('#go:disabled', { hasText: 'hidden by the switches' }).waitFor({ timeout: 5000 });
    await page.locator('#trade-makers .empty', { hasText: 'hidden by the switches' }).waitFor({ timeout: 5000 });
    await page.locator('#trade-only-favorites').uncheck();
    await page.locator('#trade-makers .star').click();
    await page.locator('#trade-only-favorites').check();
    await page.locator('#go', { hasText: 'Start swap' }).waitFor({ timeout: 5000 });
    step('a maker that left a trade incomplete is still offered, noted in the book; only favorites hides others, and a star shows it again');
    step('the abandoned trade never went out');
    await checkNoErrors(page);
    await page.context().close();
  }
}

let code = 0;
try {
  const names = env.TRADE_DAEMON_PID ? ['trades'] : ['vetting', ...(env.BROWSER_SCENARIOS ?? 'look,cancelling,faucet,l2p,walletless,late,p2l,split,rescue,early,release,wrong,wrongEarly').split(',')];
  for (const name of names) {
    console.log(`  == browser: ${name}`);
    await { vetting, look, cancelling, faucet, l2p, walletless, late, p2l, rescue, split, early, release, wrong, wrongEarly, trades }[name]();
  }
  console.log('BROWSER OK');
} catch (e) {
  console.log(`BROWSER FAILED: ${e.message}`);
  for (const context of browser.contexts()) {
    for (const page of context.pages()) {
      await page.screenshot({ path: path.join(shots, 'failed.png') }).catch(() => {});
      const seen = await page.locator('#banner').innerText({ timeout: 1000 }).catch(() => '');
      const card = await page.locator('.swap-card').first().getAttribute('data-state', { timeout: 1000 }).catch(() => '');
      console.log(`    the page shows state "${card}" and message "${seen.slice(0, 300)}"`);
      const swaps = await page.evaluate(() => Object.values(JSON.parse(localStorage.getItem('liq2any.swaps') ?? '{}'))).catch(() => []);
      // The page's own log, its last lines: what it did and saw, in order.
      const logged = await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('liq2any.logs')).map((k) => localStorage.getItem(k)).join('')).catch(() => '');
      for (const line of String(logged).split(/\n|(?<=\})\s*,?\s*(?=\{)/).slice(-15)) console.log(`      log: ${line.slice(0, 250)}`);
      for (const x of swaps) {
        console.log(`    swap ${x.secrets.lock_point.slice(0, 12)}: state ${x.state}, status "${x.status}", tip ${x.tip}, lock height ${x.terms.lock_height}, accepted at ${x.terms.h_accept}, coin ${JSON.stringify(x.coin ?? null)}, signed ${!!x.signed}, lock ${x.lock_id}, maker cancelled ${!!x.maker_cancelled}, restored ${!!x.restored}, answered ${!!x.answered}`);
      }
    }
  }
  code = 1;
} finally {
  await browser.close();
  shim.server.close();
  site.server.close();
}
process.exit(code);
