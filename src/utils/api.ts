/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

export async function fetchJsonWithRetry<T = any>(
  url: string,
  init?: RequestInit,
  maxAttempts = 4
): Promise<{ ok: boolean; status: number; data: T | null; isHtmlWarmup: boolean }> {
  const retryDelays = [700, 1400, 2500, 4000];
  let lastStatus = 0;
  let sawHtmlWarmup = false;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const res = await fetch(url, {
        credentials: 'include',
        cache: 'no-store',
        ...init,
        headers: {
          Accept: 'application/json',
          ...(init?.headers || {})
        }
      });
      lastStatus = res.status;
      const contentType = (res.headers.get('content-type') || '').toLowerCase();
      const isJson = contentType.includes('application/json');

      if (!isJson || res.status === 502 || res.status === 503 || res.status === 504) {
        sawHtmlWarmup = true;
        if (attempt < maxAttempts - 1) {
          await new Promise(resolve => setTimeout(resolve, retryDelays[attempt] || 2000));
          continue;
        }
        return { ok: false, status: lastStatus, data: null, isHtmlWarmup: true };
      }

      const text = await res.text();
      if (!text.trim()) {
        return { ok: res.ok, status: res.status, data: null, isHtmlWarmup: false };
      }
      const parsed = JSON.parse(text) as T;
      return { ok: res.ok, status: res.status, data: parsed, isHtmlWarmup: false };
    } catch {
      sawHtmlWarmup = true;
      if (attempt < maxAttempts - 1) {
        await new Promise(resolve => setTimeout(resolve, retryDelays[attempt] || 2000));
        continue;
      }
    }
  }

  return { ok: false, status: lastStatus, data: null, isHtmlWarmup: sawHtmlWarmup };
}
