/**
 * Secondary-sale pricing, read straight from the chain.
 *
 * 🪤 WHY THIS EXISTS. Until 2026-11-27 the bot priced every non-mint sale by
 * asking OpenSea for its record of the sale. That missed two whole kinds of sale:
 *   - Anything sold on Manifold's own marketplace (a listing on a Manifold sales
 *     page). OpenSea keeps no `sale` record for those, so the bot decided "a
 *     wallet-to-wallet transfer" and stayed silent. SR Meeings sold for 1 ETH
 *     (2026-07-02) and The Origins #28 for 2 ETH (2026-11-27) this way.
 *   - Everything, whenever the OpenSea key stopped working (it answered 401
 *     "Invalid API key" from at least 2026-11-26).
 * The sale transaction itself says who paid what, on every marketplace, with no
 * key and no indexing delay. So the chain is asked first; OpenSea is only a
 * last resort for a marketplace this file does not understand.
 *
 * Understood today:
 *   Manifold Marketplace — PurchaseEvent(listingId, referrer, buyer, count, amount)
 *   OpenSea (Seaport)    — OrderFulfilled(orderHash, offerer, zone, recipient, offer[], consideration[])
 * Recognised as NOT a sale (so nothing is tweeted, and nothing asks OpenSea):
 *   the token going INTO the Manifold marketplace (you listed it), and coming
 *   back OUT of it with no purchase (you cancelled the listing).
 */

const { fetchTransaction, fetchTransactionReceipt, ethCall } = require('./chainService');

const MANIFOLD_MARKETPLACE = '0x3a3548e060be10c2614d0a4cb0c03cc9093fd799';
// PurchaseEvent(uint40 indexed listingId, address referrer, address buyer, uint24 count, uint256 amount)
// (checked on-chain: The Origins #28, 2026-11-27 — amount 2 ETH = the tx value; SR Meeings, 2026-07-02, 1 ETH.)
const MANIFOLD_PURCHASE = '0x0e0d473f43a9d8727e62653cce4cd80d0c870ffb83dc4c93c9db4cb8ffe7053e';

// Seaport (every version) emits the same OrderFulfilled event.
const SEAPORT_ORDER_FULFILLED = '0x9d9af8e38d66c62e2c12f0225249fd9d721c54b83f48d9352c97c6cacdcb6f31';

// WETH per chain — priced and labelled like ETH ("WETH"), 18 decimals.
const WETH = {
  ETH_MAINNET: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',
};

const ZERO = '0x0000000000000000000000000000000000000000';

/**
 * Work out whether a transfer was a sale, and for how much.
 *
 * @returns {Promise<
 *   { kind: 'sale', ethPrice: number, currency: string, quantity: number, marketplace: string } |
 *   { kind: 'not-a-sale', reason: string } |
 *   { kind: 'unknown', reason: string }
 * >}
 *   'unknown' = the chain could not answer (no RPC, or a marketplace this file
 *   does not read) — the caller may still try OpenSea.
 */
async function resolveSecondarySale({ txHash, contractAddress, tokenId, network, fromAddress, toAddress }) {
  const [tx, receipt] = await Promise.all([
    fetchTransaction(txHash, network),
    fetchTransactionReceipt(txHash, network),
  ]);
  if (!tx || !receipt) return { kind: 'unknown', reason: 'could not read the transaction from the chain' };
  if (receipt.status !== '0x1') return { kind: 'not-a-sale', reason: 'the transaction failed' };

  const contract = contractAddress.toLowerCase();
  const id = BigInt(tokenId);
  const logs = receipt.logs ?? [];

  // ── Manifold Marketplace ──────────────────────────────────────────────────
  const purchase = logs.find(l => l.address?.toLowerCase() === MANIFOLD_MARKETPLACE && l.topics?.[0] === MANIFOLD_PURCHASE);
  if (purchase) {
    const count = Number(word(purchase.data, 2)) || 1;
    const amount = word(purchase.data, 3);
    const currency = await paidCurrency({ tx, logs, amount, buyer: '0x' + word(purchase.data, 1).toString(16).padStart(40, '0'), network });
    if (amount === 0n) return { kind: 'not-a-sale', reason: 'Manifold purchase of 0' };
    return { kind: 'sale', ...(await toPrice(amount, currency, network)), quantity: count, marketplace: 'Manifold' };
  }
  const from = fromAddress?.toLowerCase();
  const to = toAddress?.toLowerCase();
  if (to === MANIFOLD_MARKETPLACE) {
    return { kind: 'not-a-sale', reason: 'the token went into the Manifold marketplace — a new listing, not a sale' };
  }
  if (from === MANIFOLD_MARKETPLACE) {
    // Out of the marketplace with no purchase: a cancelled listing (back to the
    // seller) or a finished auction. Auctions are not priced here yet — say so
    // loudly, rather than letting it pass as "not a sale".
    const sel = tx.input?.slice(0, 10);
    if (sel === '0x45fb880d') return { kind: 'not-a-sale', reason: 'a Manifold listing was cancelled (cancel)' };
    return { kind: 'unknown', reason: `token left the Manifold marketplace without a PurchaseEvent (call ${sel}) — an auction ending? Not priced yet.` };
  }

  // ── OpenSea / Seaport ─────────────────────────────────────────────────────
  for (const log of logs) {
    if (log.topics?.[0] !== SEAPORT_ORDER_FULFILLED) continue;
    const order = decodeOrderFulfilled(log.data);
    if (!order) continue;
    const isOurs = item => item.itemType >= 2 && item.token === contract && (item.identifier === id || item.itemType >= 4);
    const nftOffered = order.offer.some(isOurs);            // a listing was bought
    const nftWanted = order.consideration.some(isOurs);     // an offer was accepted
    if (!nftOffered && !nftWanted) continue;

    // The money is on the side the NFT is not: everything the buyer pays,
    // fees and royalties included — the price the buyer saw.
    const moneySide = nftOffered ? order.consideration : order.offer;
    const money = moneySide.filter(i => i.itemType === 0 || i.itemType === 1);
    const tokens = new Set(money.map(i => (i.itemType === 0 ? ZERO : i.token)));
    if (money.length === 0 || tokens.size !== 1) {
      return { kind: 'unknown', reason: 'Seaport order paid in an unusual way (no single currency)' };
    }
    const amount = money.reduce((s, i) => s + i.amount, 0n);
    const quantity = Number((nftOffered ? order.offer : order.consideration).filter(isOurs).reduce((s, i) => s + i.amount, 0n)) || 1;
    return { kind: 'sale', ...(await toPrice(amount, [...tokens][0], network)), quantity, marketplace: 'OpenSea' };
  }

  // ── Nothing we read: a plain transfer, or a marketplace we don't know ─────
  if (BigInt(tx.value ?? '0x0') === 0n && !logs.some(l => l.topics?.[0] === TRANSFER && l.topics.length === 3)) {
    return { kind: 'not-a-sale', reason: 'no money moved in this transaction — a plain transfer' };
  }
  return { kind: 'unknown', reason: `money moved, but through a contract this bot does not read (${tx.to})` };
}

// ERC-20 Transfer(from, to, value) — 3 topics (an ERC-721 Transfer has 4).
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

/**
 * What a Manifold purchase was paid in: ETH when the transaction carried it,
 * otherwise the ERC-20 the buyer sent (an ERC-20 listing).
 */
async function paidCurrency({ tx, logs, amount, buyer }) {
  if (BigInt(tx.value ?? '0x0') >= amount) return ZERO;
  const erc20 = logs.find(l => l.topics?.[0] === TRANSFER && l.topics.length === 3 &&
    ('0x' + l.topics[1].slice(26)).toLowerCase() === buyer.toLowerCase());
  return erc20 ? erc20.address.toLowerCase() : ZERO;
}

/** Amount in a currency's smallest unit → { ethPrice, currency }. */
async function toPrice(amount, tokenAddress, network) {
  const token = tokenAddress.toLowerCase();
  if (token === ZERO) return { ethPrice: Number(amount) / 1e18, currency: 'ETH' };
  if (token === WETH[network]) return { ethPrice: Number(amount) / 1e18, currency: 'WETH' };
  const [symRaw, decRaw] = await Promise.all([
    ethCall(token, '0x95d89b41', network), // symbol()
    ethCall(token, '0x313ce567', network), // decimals()
  ]);
  const decimals = decRaw ? Number(BigInt(decRaw)) : 18;
  return { ethPrice: Number(amount) / 10 ** decimals, currency: decodeSymbol(symRaw) || 'tokens' };
}

/**
 * Decode Seaport's OrderFulfilled data:
 *   bytes32 orderHash, address recipient, SpentItem[] offer, ReceivedItem[] consideration
 *   SpentItem    = (uint8 itemType, address token, uint256 identifier, uint256 amount)          — 4 words
 *   ReceivedItem = (uint8 itemType, address token, uint256 identifier, uint256 amount, address) — 5 words
 * Every offset and length is bounded by the data actually present.
 */
function decodeOrderFulfilled(data) {
  const words = Math.floor(((data ?? '0x').length - 2) / 64);
  const readArray = (offsetWordIndex, width) => {
    const offBytes = word(data, offsetWordIndex);
    if (offBytes % 32n !== 0n) return null;
    const at = Number(offBytes / 32n);
    if (at >= words) return null;
    const len = Number(word(data, at));
    if (!Number.isSafeInteger(len) || at + 1 + len * width > words) return null;
    const items = [];
    for (let i = 0; i < len; i++) {
      const base = at + 1 + i * width;
      items.push({
        itemType:   Number(word(data, base)),
        token:      '0x' + word(data, base + 1).toString(16).padStart(40, '0'),
        identifier: word(data, base + 2),
        amount:     word(data, base + 3),
      });
    }
    return items;
  };
  if (words < 4) return null;
  const offer = readArray(2, 4);
  const consideration = readArray(3, 5);
  return offer && consideration ? { offer, consideration } : null;
}

/** The nth 32-byte word of ABI data as a BigInt (0n past the end). */
function word(data, index) {
  const raw = (data ?? '0x').slice(2);
  const w = raw.slice(index * 64, (index + 1) * 64);
  return w.length === 64 ? BigInt('0x' + w) : 0n;
}

function decodeSymbol(hex) {
  if (!hex || hex.length < 66) return '';
  const raw = hex.slice(2);
  if (raw.length >= 192) {
    const len = parseInt(raw.slice(64, 128), 16);
    if (Number.isSafeInteger(len) && len > 0 && len < 64) return Buffer.from(raw.slice(128, 128 + len * 2), 'hex').toString('utf8');
  }
  return Buffer.from(raw.slice(0, 64), 'hex').toString('utf8').replace(/\0+$/, ''); // bytes32 symbols
}

module.exports = { resolveSecondarySale, decodeOrderFulfilled, MANIFOLD_MARKETPLACE };
