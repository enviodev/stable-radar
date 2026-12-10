import { NextRequest, NextResponse } from 'next/server';
import { decodeEventLog } from 'viem';
import { CHAINS, ChainConfig, HypersyncResponse, TransactionData } from '@/app/types/chains';
import { clientIp, rateLimit } from '@/app/lib/rate-limit';

// ERC20 Transfer event ABI
const TRANSFER_EVENT_ABI = {
  type: 'event',
  name: 'Transfer',
  inputs: [
    { name: 'from', type: 'address', indexed: true },
    { name: 'to', type: 'address', indexed: true },
    { name: 'value', type: 'uint256', indexed: false },
  ],
} as const;

// One shared feed per chain, polled on behalf of every visitor. Visitors read
// from it with a block cursor, so the number of visitors no longer multiplies
// HyperSync queries, and concurrent visitors no longer take transfers from
// each other through a shared "last seen" block.
// At most one HyperSync query per chain per second per instance, however many
// visitors there are (previously each visitor polled up to twice a second).
const MIN_POLL_INTERVAL_MS = 2000;
// When a visitor has already seen a newer block than the feed covers, poll
// sooner so new transfers still appear promptly.
const BEHIND_POLL_INTERVAL_MS = 1000;
// After a failed poll (for example a HyperSync 429), wait before retrying and
// keep serving what the feed already has.
const BACKOFF_BASE_MS = 2000;
const BACKOFF_MAX_MS = 30000;
const MAX_BUFFERED_TRANSFERS = 500;
const MAX_SEEN_HASHES = 10000;

interface Feed {
  /** Next block to query; everything below it has been fetched. 0 = not started. */
  cursor: number;
  /** Recent transfers, oldest first. */
  transfers: TransactionData[];
  total: number;
  seen: Set<string>;
  polledAt: number;
  polling: Promise<void> | null;
  failures: number;
  retryAt: number;
}

const feeds = new Map<number, Feed>();

function feedFor(chainId: number): Feed {
  let feed = feeds.get(chainId);
  if (!feed) {
    feed = {
      cursor: 0,
      transfers: [],
      total: 0,
      seen: new Set(),
      polledAt: 0,
      polling: null,
      failures: 0,
      retryAt: 0,
    };
    feeds.set(chainId, feed);
  }
  return feed;
}

function hypersyncHeaders(): Record<string, string> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  // HyperSync requires an API token. It is only ever sent server-side.
  const apiKey = process.env.HYPERSYNC_API_KEY;
  if (apiKey) {
    headers['Authorization'] = `Bearer ${apiKey}`;
  }
  return headers;
}

async function poll(chain: ChainConfig, feed: Feed): Promise<void> {
  if (!feed.cursor) {
    // Start just behind the current height so the radar shows live activity.
    const heightResponse = await fetch(`${chain.hypersyncUrl}/height`, {
      method: 'GET',
      headers: hypersyncHeaders(),
    });
    if (!heightResponse.ok) {
      throw new Error(`Height query failed: ${heightResponse.status}`);
    }
    const heightData = await heightResponse.json();
    if (!heightData.height) {
      throw new Error('Height query returned no height');
    }
    feed.cursor = Math.max(1, heightData.height - 10);
  }

  const queryPayload = {
    from_block: feed.cursor,
    to_block: feed.cursor + 10000, // Limit range
    logs: [
      {
        address: [chain.usdcAddress.toLowerCase()],
        topics: [['0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef']],
      },
    ],
    field_selection: {
      block: ['timestamp'],
      transaction: ['block_hash', 'from', 'to', 'value', 'status', 'chain_id'],
      log: ['address', 'topic0', 'topic1', 'topic2', 'topic3', 'transaction_hash', 'block_number', 'data'],
    },
  };

  const response = await fetch(`${chain.hypersyncUrl}/query`, {
    method: 'POST',
    headers: hypersyncHeaders(),
    body: JSON.stringify(queryPayload),
  });
  if (!response.ok) {
    throw new Error(`Hypersync query failed: ${response.status} - ${await response.text()}`);
  }

  const data: HypersyncResponse = await response.json();

  for (const item of data.data) {
    for (const log of item.logs) {
      // One blip per transaction, as before.
      if (feed.seen.has(log.transaction_hash)) {
        continue;
      }

      try {
        // The value is in the data field (non-indexed parameter)
        const decoded = decodeEventLog({
          abi: [TRANSFER_EVENT_ABI],
          data: (log.data || '0x') as `0x${string}`,
          topics: [log.topic0, log.topic1, log.topic2, log.topic3].filter(Boolean) as [
            `0x${string}`,
            ...`0x${string}`[],
          ],
        });

        // Block timestamp, with the current time as fallback
        const timestamp = item.blocks?.[0]?.timestamp;

        feed.transfers.push({
          transactionHash: log.transaction_hash,
          blockNumber: log.block_number,
          from: decoded.args.from,
          to: decoded.args.to,
          value: decoded.args.value.toString(), // BigInt is not JSON-serialisable
          timestamp: typeof timestamp === 'number' ? timestamp * 1000 : Date.now(),
          chainId: chain.chainId,
        });
        feed.seen.add(log.transaction_hash);
        feed.total += 1;
      } catch (error) {
        console.error(`[${chain.name}] Error decoding log:`, error);
      }
    }
  }

  if (feed.transfers.length > MAX_BUFFERED_TRANSFERS) {
    feed.transfers = feed.transfers.slice(-MAX_BUFFERED_TRANSFERS);
  }
  if (feed.seen.size > MAX_SEEN_HASHES) {
    feed.seen = new Set(Array.from(feed.seen).slice(-MAX_SEEN_HASHES / 2));
  }
  if (data.next_block && data.next_block > feed.cursor) {
    feed.cursor = data.next_block;
  }
}

/**
 * Polls HyperSync for this chain unless the feed is fresh; concurrent callers
 * share one poll. Throws only if the feed has never loaded; otherwise a failed
 * poll backs off and callers get the transfers already buffered.
 */
async function refresh(chain: ChainConfig, seenHeight: number | null): Promise<Feed> {
  const feed = feedFor(chain.chainId);
  const behind = seenHeight !== null && feed.cursor > 0 && seenHeight >= feed.cursor;
  const interval = behind ? BEHIND_POLL_INTERVAL_MS : MIN_POLL_INTERVAL_MS;
  const now = Date.now();

  if (!feed.polling && now >= feed.retryAt && now - feed.polledAt >= interval) {
    feed.polling = poll(chain, feed)
      .then(
        () => {
          feed.failures = 0;
        },
        (error: unknown) => {
          feed.failures += 1;
          feed.retryAt =
            Date.now() + Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** (feed.failures - 1));
          console.error(`[${chain.name}] Hypersync poll failed (attempt ${feed.failures}):`, error);
          throw error;
        }
      )
      .finally(() => {
        feed.polledAt = Date.now();
        feed.polling = null;
      });
  }
  if (feed.polling) {
    try {
      await feed.polling;
    } catch (error) {
      if (!feed.cursor) throw error;
    }
  }
  if (!feed.cursor) {
    throw new Error('Feed not loaded yet');
  }
  return feed;
}

function parseBlock(value: string | null): number | null {
  if (value === null || !/^\d{1,12}$/.test(value)) return null;
  return Number(value);
}

/**
 * GET /api/hypersync?chainId=1[&after=<cursor>][&height=<seen height>]
 * Returns transfers at or after `after` (the cursor from the previous
 * response); without it, the last few blocks' transfers.
 */
export async function GET(request: NextRequest) {
  const retryAfter = rateLimit(`${clientIp(request.headers)}:transfers`);
  if (retryAfter > 0) {
    return NextResponse.json(
      { error: 'Too many requests' },
      { status: 429, headers: { 'Retry-After': String(retryAfter) } }
    );
  }

  const searchParams = request.nextUrl.searchParams;
  const chainId = searchParams.get('chainId');

  if (!chainId) {
    return NextResponse.json({ error: 'Chain ID required' }, { status: 400 });
  }

  const chain = Object.values(CHAINS).find((c) => c.chainId === parseInt(chainId));

  if (!chain) {
    return NextResponse.json({ error: 'Invalid chain ID' }, { status: 400 });
  }

  const after = parseBlock(searchParams.get('after'));
  const seenHeight = parseBlock(searchParams.get('height'));

  let feed: Feed;
  try {
    feed = await refresh(chain, seenHeight);
  } catch {
    // Already logged once per failed poll in refresh().
    return NextResponse.json(
      { error: 'Upstream unavailable', chain: chain.name, chainId: chain.chainId },
      { status: 502 }
    );
  }

  const from = after ?? Math.max(0, feed.cursor - 10);
  const transactions = feed.transfers.filter((t) => t.blockNumber >= from);

  return NextResponse.json(
    {
      chain: chain.name,
      chainId: chain.chainId,
      transactions,
      count: transactions.length,
      totalTransactions: feed.total,
      cursor: feed.cursor,
    },
    { headers: { 'Cache-Control': 'no-store' } }
  );
}
