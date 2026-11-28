/**
 * Twitter/X posting service.
 * Uploads artwork image and posts a sale tweet.
 */

const { TwitterApi } = require('twitter-api-v2');

// Initialise the client once using credentials from .env
function getClient() {
  const required = [
    'TWITTER_APP_KEY',
    'TWITTER_APP_SECRET',
    'TWITTER_ACCESS_TOKEN',
    'TWITTER_ACCESS_SECRET',
  ];
  for (const key of required) {
    if (!process.env[key]) throw new Error(`Missing env var: ${key}`);
  }

  return new TwitterApi({
    appKey:        process.env.TWITTER_APP_KEY,
    appSecret:     process.env.TWITTER_APP_SECRET,
    accessToken:   process.env.TWITTER_ACCESS_TOKEN,
    accessSecret:  process.env.TWITTER_ACCESS_SECRET,
  });
}

/**
 * The client DMs are sent with.
 *
 * The posting keys (TWITTER_*) are "read-write" only — X refuses DMs from
 * them. The Oversoul site already has DM-capable keys for the bot account
 * (its X_API_KEY / X_API_SECRET / X_ACCESS_TOKEN / X_ACCESS_TOKEN_SECRET), so
 * the same four, under the same names, are used here for DMs only. Posting
 * never touches them. Without all four, DMs fall back to the posting keys.
 */
function getDmClient() {
  const { X_API_KEY, X_API_SECRET, X_ACCESS_TOKEN, X_ACCESS_TOKEN_SECRET } = process.env;
  if (X_API_KEY && X_API_SECRET && X_ACCESS_TOKEN && X_ACCESS_TOKEN_SECRET) {
    return new TwitterApi({
      appKey: X_API_KEY, appSecret: X_API_SECRET,
      accessToken: X_ACCESS_TOKEN, accessSecret: X_ACCESS_TOKEN_SECRET,
    });
  }
  return getClient();
}

/**
 * Post a sale tweet.
 *
 * @param {object} opts
 * @param {string}  opts.tokenName     e.g. "Apocalypse #12"
 * @param {number}  opts.ethPrice      e.g. 0.5
 * @param {number}  opts.usdPrice      e.g. 1234.56
 * @param {string}  opts.currency      e.g. "ETH" or "WETH"
 * @param {string|null} opts.marketplace  e.g. "Manifold"; null omits "on X"
 * @param {string}  opts.saleLink      URL to the sale / token page
 * @param {Buffer|null} opts.imageBuffer  Raw image bytes (or null if unavailable)
 */
async function postSaleTweet({ tokenName, ethPrice, usdPrice, currency = 'ETH', marketplace, saleLink, imageBuffer }) {
  const client = getClient();

  // ── Build tweet text ───────────────────────────────────────────────────────
  // ethPrice may be null for chains not indexed by OpenSea (e.g. Shape)
  const knownUsd = usdPrice != null && Number.isFinite(usdPrice) && usdPrice > 0;
  const priceLines = (ethPrice == null)
    ? []
    : [``, knownUsd
        ? `${formatEth(ethPrice)} ${currency}  ($${formatUsd(usdPrice)})`
        : `${formatEth(ethPrice)} ${currency}`];

  // Fall back to a marketplace-less headline when we couldn't identify it,
  // rather than naming the wrong marketplace.
  const headline = marketplace
    ? `${tokenName} sold on ${marketplace}!`
    : `${tokenName} sold!`;

  const tweetText = [
    headline,
    ...priceLines,
    ``,
    saleLink,
  ].join('\n');

  console.log('Posting tweet:\n' + tweetText);

  // ── Upload image if available ──────────────────────────────────────────────
  let mediaId;
  if (imageBuffer) {
    try {
      mediaId = await client.v2.uploadMedia(imageBuffer, { media_type: 'image/jpeg' });
      console.log('Image uploaded, mediaId:', mediaId);
    } catch (err) {
      console.warn('Image upload failed, posting without image:', err.message);
    }
  }

  // ── Post the tweet ─────────────────────────────────────────────────────────
  const tweetPayload = { text: tweetText };
  if (mediaId) {
    tweetPayload.media = { media_ids: [mediaId] };
  }

  const result = await client.v2.tweet(tweetPayload);
  console.log('Tweet posted! ID:', result.data.id);
  return result;
}

// ── Direct message to the artist ───────────────────────────────────────────────

// Who gets the DMs: the account the Oversoul site DMs too (its X_NOTIFY_HANDLE).
// Override with NOTIFY_HANDLE on Railway. Sent FROM the bot's own account
// (@AP0CALYPSE_BOT) — X does not let an account DM itself.
const DEFAULT_NOTIFY_HANDLE = 'ap0calypse';
let cachedRecipientId = null;

/**
 * DM the artist. Never throws: a notification must not break what it reports
 * on — a failed DM is logged and the sale carries on.
 */
async function sendOwnerDm(text) {
  try {
    if (process.env.SALES_BOT_SUPPRESS_DMS === 'true') {
      console.log('DM suppressed (SALES_BOT_SUPPRESS_DMS):\n' + text);
      return false;
    }
    const client = getDmClient();
    if (!cachedRecipientId) {
      const handle = (process.env.NOTIFY_HANDLE || DEFAULT_NOTIFY_HANDLE).replace(/^@/, '');
      const user = await client.v2.userByUsername(handle);
      if (!user.data?.id) throw new Error(`no X account @${handle}`);
      cachedRecipientId = user.data.id;
    }
    await client.v2.sendDmToParticipant(cachedRecipientId, { text });
    console.log('DM sent to the artist.');
    return true;
  } catch (err) {
    console.warn('Could not DM the artist:', err.data?.detail ?? err.message);
    return false;
  }
}

// ── Formatting helpers ─────────────────────────────────────────────────────────

function formatEth(value) {
  // Show up to 4 decimal places, stripping trailing zeros
  return parseFloat(value.toFixed(4)).toString();
}

function formatUsd(value) {
  // Comma-separated, 2 decimal places
  return value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

module.exports = { postSaleTweet, sendOwnerDm, formatEth, formatUsd };
