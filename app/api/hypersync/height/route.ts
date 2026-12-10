import { NextRequest, NextResponse } from 'next/server';
import { CHAINS } from '@/app/types/chains';
import { clientIp, rateLimit } from '@/app/lib/rate-limit';

// Every visitor polls this every 500 ms per chain. Share one upstream check
// per chain per instance for a short window, and let the CDN serve the same
// answer to everyone for a second.
const HEIGHT_CACHE_MS = 500;
const CDN_CACHE_CONTROL = 'public, max-age=0, s-maxage=1, stale-while-revalidate=1';

const heights = new Map<number, { height: number; fetchedAt: number }>();
const inFlight = new Map<number, Promise<number>>();

async function fetchHeight(chainId: number, hypersyncUrl: string): Promise<number> {
  const cached = heights.get(chainId);
  if (cached && Date.now() - cached.fetchedAt < HEIGHT_CACHE_MS) {
    return cached.height;
  }

  let pending = inFlight.get(chainId);
  if (!pending) {
    pending = fetch(`${hypersyncUrl}/height`, { method: 'GET' })
      .then(async (response) => {
        if (!response.ok) {
          throw new Error(`Height check failed: ${response.status} ${await response.text()}`);
        }
        const data = await response.json();
        if (typeof data.height !== 'number') {
          throw new Error('Height check returned no height');
        }
        heights.set(chainId, { height: data.height, fetchedAt: Date.now() });
        return data.height as number;
      })
      .finally(() => inFlight.delete(chainId));
    inFlight.set(chainId, pending);
  }
  return pending;
}

/**
 * Lightweight endpoint to check current block height
 * GET /api/hypersync/height?chainId=1
 */
export async function GET(request: NextRequest) {
  const retryAfter = rateLimit(`${clientIp(request.headers)}:height`);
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

  try {
    const height = await fetchHeight(chain.chainId, chain.hypersyncUrl);
    return NextResponse.json(
      {
        chain: chain.name,
        chainId: chain.chainId,
        height,
      },
      { headers: { 'Cache-Control': CDN_CACHE_CONTROL } }
    );
  } catch (error) {
    console.error(`[${chain.name}] Height error:`, error);
    return NextResponse.json(
      { error: 'Upstream unavailable', chain: chain.name },
      { status: 502 }
    );
  }
}
