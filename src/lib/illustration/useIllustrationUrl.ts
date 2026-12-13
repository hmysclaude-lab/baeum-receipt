import { useEffect, useState } from 'react';
import { getAccessToken } from '../supabase.ts';
import {
  illustrationApiPath,
  isStoredIllustrationUuid,
  type ItemIllustration,
  type PublicItemIllustration,
} from './types.ts';
import { useReceiptToken } from './ReceiptTokenContext.tsx';

/** Module-level cache of authenticated illustration blob URLs (`illustration.id -> blob:...`). */
const blobUrlCache = new Map<string, string>();
const inflightFetches = new Map<string, Promise<string | null>>();

export function clearIllustrationUrlCache(): void {
  if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
    for (const url of blobUrlCache.values()) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // ignore revoke errors
      }
    }
  }
  blobUrlCache.clear();
  inflightFetches.clear();
}

async function fetchAuthenticatedIllustrationUrl(id: string): Promise<string | null> {
  const cached = blobUrlCache.get(id);
  if (cached) return cached;
  const existing = inflightFetches.get(id);
  if (existing) return existing;

  const task = (async (): Promise<string | null> => {
    const path = illustrationApiPath({ id });
    if (!path) return null;
    try {
      const token = await getAccessToken();
      const headers = new Headers();
      if (token) headers.set('Authorization', `Bearer ${token}`);
      const res = await fetch(path, { headers, credentials: 'same-origin' });
      if (!res.ok) return null;
      const blob = await res.blob();
      if (!blob.size) return null;
      if (blob.type && !blob.type.startsWith('image/')) return null;
      const objectUrl = URL.createObjectURL(blob);
      blobUrlCache.set(id, objectUrl);
      return objectUrl;
    } catch {
      return null;
    } finally {
      inflightFetches.delete(id);
    }
  })();

  inflightFetches.set(id, task);
  return task;
}

export interface IllustrationUrlState {
  url: string | null;
  loading: boolean;
  error: boolean;
}

/**
 * Resolves a renderable image URL for a stored or inline illustration:
 * 1. Inline `dataUrl` (offline/test fixtures) → returned synchronously.
 * 2. Public student receipt (`receiptToken` prop or `ReceiptTokenProvider`) → same-origin
 *    `/api/public/receipts/:token/illustrations/:id` returned synchronously (no auth header).
 * 3. Teacher workspace → fetched with `Authorization: Bearer <token>` from `/api/illustrations/:id`,
 *    converted to a same-origin `blob:` URL (CSP & html2canvas friendly), and cached by id.
 */
export function useIllustrationUrl(
  illustration: Pick<ItemIllustration | PublicItemIllustration, 'id' | 'dataUrl'> | null | undefined,
  opts?: { receiptToken?: string | null },
): IllustrationUrlState {
  const ctxToken = useReceiptToken();
  const receiptToken = (opts?.receiptToken ?? ctxToken ?? '').trim() || null;

  const id = illustration?.id ?? '';
  const dataUrl = illustration?.dataUrl;

  // Synchronous paths: inline data URL, public receipt route, or already-cached teacher blob URL.
  const directUrl: string | null = (() => {
    if (!illustration) return null;
    if (dataUrl) return illustrationApiPath({ id, dataUrl });
    if (receiptToken) return illustrationApiPath({ id }, { receiptToken });
    if (isStoredIllustrationUuid(id)) return blobUrlCache.get(id) ?? null;
    return null;
  })();

  const needsAuthFetch = Boolean(illustration && !directUrl && !dataUrl && !receiptToken && isStoredIllustrationUuid(id));

  const [fetched, setFetched] = useState<{ id: string; url: string | null; failed: boolean } | null>(null);

  useEffect(() => {
    if (!needsAuthFetch) return undefined;
    let alive = true;
    fetchAuthenticatedIllustrationUrl(id).then((resolved) => {
      if (!alive) return;
      setFetched({ id, url: resolved, failed: !resolved });
    });
    return () => {
      alive = false;
    };
  }, [needsAuthFetch, id]);

  if (!illustration) return { url: null, loading: false, error: false };
  if (directUrl) return { url: directUrl, loading: false, error: false };
  if (!needsAuthFetch) return { url: null, loading: false, error: true };

  if (fetched && fetched.id === id) {
    return { url: fetched.url, loading: false, error: fetched.failed };
  }
  return { url: null, loading: true, error: false };
}
