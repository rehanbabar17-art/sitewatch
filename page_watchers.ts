/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { spawn } from 'child_process';
import crypto from 'crypto';
import dns from 'dns';
import fs from 'fs';
import net from 'net';
import path from 'path';
import * as cheerio from 'cheerio';

export interface WatcherChangeEvent {
  id: string;
  timestamp: string;
  event: 'initial' | 'changed' | 'error';
  previous_text: string;
  new_text: string;
  added_lines: string[];
  removed_lines: string[];
  notified: boolean;
  error?: string;
}

export interface PageWatcher {
  id: string;
  name: string;
  url: string;
  selector: string;
  selector_label: string;
  interval_minutes: number;
  enabled: boolean;
  ignore_whitespace: boolean;
  last_text: string;
  last_hash: string;
  last_checked_at: string;
  last_changed_at: string | null;
  last_status: 'ok' | 'changed' | 'selector_missing' | 'error';
  last_error: string | null;
  matched_count: number;
  change_count: number;
  has_unread_change: boolean;
  created_at: string;
  history: WatcherChangeEvent[];
}

export interface DetectedSection {
  selector: string;
  tag: string;
  label: string;
  textPreview: string;
  fullText: string;
  textLength: number;
  matchCount: number;
}

const MAX_HTML_BYTES = 2 * 1024 * 1024; // 2 MB
const FETCH_TIMEOUT_MS = 10_000;
const MAX_STORED_TEXT_CHARS = 15_000;
const MAX_HISTORY_ENTRIES = 40;

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let num = 0;
  for (const part of parts) {
    const octet = Number(part);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return null;
    num = (num << 8) + octet;
  }
  return num >>> 0;
}

function isPrivateOrReservedIpv4(ip: string): boolean {
  const n = ipv4ToInt(ip);
  if (n === null) return true;
  const inRange = (start: string, prefixLen: number) => {
    const s = ipv4ToInt(start)!;
    const mask = prefixLen === 0 ? 0 : (~0 << (32 - prefixLen)) >>> 0;
    return (n & mask) === (s & mask);
  };
  return (
    inRange('0.0.0.0', 8) ||
    inRange('10.0.0.0', 8) ||
    inRange('100.64.0.0', 10) ||
    inRange('127.0.0.0', 8) ||
    inRange('169.254.0.0', 16) ||
    inRange('172.16.0.0', 12) ||
    inRange('192.0.0.0', 24) ||
    inRange('192.0.2.0', 24) ||
    inRange('192.168.0.0', 16) ||
    inRange('198.18.0.0', 15) ||
    inRange('198.51.100.0', 24) ||
    inRange('203.0.113.0', 24) ||
    inRange('224.0.0.0', 4) ||
    inRange('240.0.0.0', 4)
  );
}

export function isPrivateOrReservedIp(ip: string): boolean {
  const clean = ip.replace(/^\[|\]$/g, '').split('%')[0].toLowerCase();
  const ipVer = net.isIP(clean);
  if (ipVer === 4) {
    return isPrivateOrReservedIpv4(clean);
  }
  if (ipVer === 6) {
    if (clean === '::' || clean === '::1') return true;
    if (clean.startsWith('::ffff:')) {
      const mappedV4 = clean.slice('::ffff:'.length);
      if (net.isIP(mappedV4) === 4) {
        return isPrivateOrReservedIpv4(mappedV4);
      }
    }
    // fc00::/7 (unique local) and fe80::/10 (link local) and ff00::/8 (multicast)
    if (clean.startsWith('fc') || clean.startsWith('fd')) return true;
    if (clean.startsWith('fe8') || clean.startsWith('fe9') || clean.startsWith('fea') || clean.startsWith('feb')) {
      return true;
    }
    if (clean.startsWith('ff')) return true;
    return false;
  }
  return true;
}

export async function validateSafeExternalUrl(rawUrl: string): Promise<URL> {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) {
    throw new Error('Website URL is required.');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Please enter a valid http:// or https:// URL.');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only http:// and https:// URLs are supported.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('URLs with embedded credentials are not allowed.');
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'metadata.google.internal'
  ) {
    throw new Error('Local or internal hostnames cannot be monitored.');
  }

  if (net.isIP(host) !== 0) {
    if (isPrivateOrReservedIp(host)) {
      throw new Error('Private or reserved IP addresses cannot be monitored.');
    }
    return parsed;
  }

  let resolved: dns.LookupAddress[];
  try {
    resolved = await dns.promises.lookup(host, { all: true });
  } catch {
    throw new Error(`Could not resolve hostname "${host}".`);
  }

  if (!resolved || resolved.length === 0) {
    throw new Error(`No DNS records found for "${host}".`);
  }

  for (const addr of resolved) {
    if (isPrivateOrReservedIp(addr.address)) {
      throw new Error('Target domain resolves to a private or reserved network address.');
    }
  }

  return parsed;
}

export async function fetchSafePageHtml(rawUrl: string): Promise<{ finalUrl: string; html: string }> {
  let currentUrl = await validateSafeExternalUrl(rawUrl);

  for (let hop = 0; hop < 5; hop++) {
    const resp = await fetch(currentUrl.toString(), {
      method: 'GET',
      redirect: 'manual',
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:132.0) Gecko/20100101 Firefox/132.0',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.5',
        'Sec-Fetch-Dest': 'document',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'none',
        'Upgrade-Insecure-Requests': '1',
        'Cache-Control': 'no-cache'
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
    });

    if (resp.status >= 300 && resp.status < 400) {
      const loc = resp.headers.get('location');
      if (!loc) {
        throw new Error(`Redirect (${resp.status}) missing location header.`);
      }
      const nextUrl = new URL(loc, currentUrl.toString());
      currentUrl = await validateSafeExternalUrl(nextUrl.toString());
      continue;
    }

    if (!resp.ok) {
      throw new Error(`Website returned HTTP ${resp.status}.`);
    }

    const contentType = (resp.headers.get('content-type') || '').toLowerCase();
    if (
      contentType &&
      !contentType.includes('text/') &&
      !contentType.includes('html') &&
      !contentType.includes('xml') &&
      !contentType.includes('json')
    ) {
      throw new Error(`Unsupported content type (${contentType}). Only web pages are supported.`);
    }

    const reader = resp.body?.getReader();
    if (!reader) {
      const text = (await resp.text()).slice(0, MAX_HTML_BYTES);
      return { finalUrl: currentUrl.toString(), html: text };
    }

    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > MAX_HTML_BYTES) {
          const allowed = MAX_HTML_BYTES - (totalBytes - value.byteLength);
          if (allowed > 0) chunks.push(value.subarray(0, allowed));
          await reader.cancel().catch(() => {});
          break;
        }
        chunks.push(value);
      }
    }

    const html = Buffer.concat(chunks.map(c => Buffer.from(c))).toString('utf-8');
    return { finalUrl: currentUrl.toString(), html };
  }

  throw new Error('Too many redirects while loading page.');
}

function isSsrfOrValidationError(err: any): boolean {
  const msg = String(err?.message || '');
  return (
    msg.includes('Website URL is required') ||
    msg.includes('valid http:// or https:// URL') ||
    msg.includes('Only http:// and https:// URLs') ||
    msg.includes('embedded credentials') ||
    msg.includes('Local or internal hostnames') ||
    msg.includes('Private or reserved IP') ||
    msg.includes('private or reserved network address') ||
    msg.includes('Could not resolve hostname') ||
    msg.includes('No DNS records found')
  );
}

function findChromiumBinary(): string | null {
  if (process.env.DISABLE_LOCAL_CHROMIUM === '1') return null;
  const envPath = process.env.CHROMIUM_PATH?.trim();
  if (envPath && fs.existsSync(envPath)) return envPath;

  const directCandidates = [
    '/ms-playwright/chrome-headless-shell-linux64/chrome-headless-shell',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome'
  ];
  for (const p of directCandidates) {
    if (fs.existsSync(p)) return p;
  }

  try {
    if (fs.existsSync('/ms-playwright')) {
      const dirs = fs.readdirSync('/ms-playwright').sort().reverse();
      for (const d of dirs) {
        const shellPath = path.join('/ms-playwright', d, 'chrome-headless-shell-linux64', 'chrome-headless-shell');
        if (fs.existsSync(shellPath)) return shellPath;
        const chromePath = path.join('/ms-playwright', d, 'chrome-linux', 'chrome');
        if (fs.existsSync(chromePath)) return chromePath;
      }
    }
  } catch {}

  return null;
}

function isLikelyDynamicOrBlockedHtml(html: string, targetSelector?: string): boolean {
  const $ = cheerio.load(html);
  $('script, style, noscript, template, iframe').remove();
  const bodyText = ($('body').text() || '').replace(/\s+/g, ' ').trim();
  const lowerHtml = html.toLowerCase();

  // Check if a requested CSS selector fails in static HTML
  if (targetSelector && targetSelector.trim() && targetSelector.trim().toLowerCase() !== 'body') {
    try {
      if ($(targetSelector.trim()).length === 0) {
        return true;
      }
    } catch {}
  }

  // Known SPA root shells or hydration markers with minimal SSR content
  if (
    bodyText.length < 250 &&
    (lowerHtml.includes('<tu-root') ||
      lowerHtml.includes('<app-root') ||
      lowerHtml.includes('id="root"') ||
      lowerHtml.includes('id="app"') ||
      lowerHtml.includes('id="__next"') ||
      lowerHtml.includes('ng-version') ||
      lowerHtml.includes('data-reactroot'))
  ) {
    return true;
  }

  // Cloudflare / anti-bot / JS required interstitials
  if (
    bodyText.length < 500 &&
    (lowerHtml.includes('enable javascript') ||
      lowerHtml.includes('javascript is required') ||
      lowerHtml.includes('just a moment...') ||
      lowerHtml.includes('checking your browser') ||
      lowerHtml.includes('cf-browser-verification'))
  ) {
    return true;
  }

  return bodyText.length < 40;
}

export async function fetchRenderedPageHtmlWithBrowser(
  rawUrl: string
): Promise<{ finalUrl: string; html: string }> {
  const validatedUrl = await validateSafeExternalUrl(rawUrl);
  const binPath = findChromiumBinary();
  if (!binPath) {
    throw new Error('Headless browser is not available on this host.');
  }

  const proc = spawn(
    binPath,
    [
      '--headless',
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--disable-blink-features=AutomationControlled',
      '--window-size=1280,900',
      '--remote-debugging-port=0',
      '--user-agent=Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      'about:blank'
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] }
  );

  let ws: WebSocket | null = null;

  try {
    const devToolsWsUrl = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Browser startup timed out.')), 8000);
      let stderrBuf = '';
      proc.stderr.on('data', (chunk: Buffer) => {
        stderrBuf += chunk.toString();
        const match = stderrBuf.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (match) {
          clearTimeout(timer);
          resolve(match[1]);
        }
      });
      proc.on('exit', code => {
        clearTimeout(timer);
        reject(new Error(`Headless browser exited prematurely (${code}).`));
      });
    });

    const httpBase = devToolsWsUrl.replace('ws://', 'http://').split('/devtools')[0];
    const targetsResp = await fetch(`${httpBase}/json/list`, {
      signal: AbortSignal.timeout(4000)
    });
    const targets = (await targetsResp.json()) as Array<{ webSocketDebuggerUrl?: string; type?: string }>;
    const pageTarget = targets.find(t => t.type === 'page' && t.webSocketDebuggerUrl) || targets[0];
    if (!pageTarget?.webSocketDebuggerUrl) {
      throw new Error('Could not connect to browser page target.');
    }

    const activeWs = new WebSocket(pageTarget.webSocketDebuggerUrl);
    ws = activeWs;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Browser DevTools socket timed out.')), 5000);
      activeWs.addEventListener(
        'open',
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true }
      );
      activeWs.addEventListener(
        'error',
        () => {
          clearTimeout(timer);
          reject(new Error('Browser DevTools socket error.'));
        },
        { once: true }
      );
    });

    let nextCmdId = 1;
    const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();

    const sendCdp = (method: string, params: Record<string, any> = {}): Promise<any> =>
      new Promise((resolve, reject) => {
        const id = nextCmdId++;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`CDP timeout on ${method}`));
        }, 12000);
        pending.set(id, {
          resolve: val => {
            clearTimeout(timer);
            resolve(val);
          },
          reject: err => {
            clearTimeout(timer);
            reject(err);
          }
        });
        activeWs.send(JSON.stringify({ id, method, params }));
      });

    const hostValidationCache = new Map<string, boolean>();
    const isUrlAllowedForSubresource = async (candidateUrl: string): Promise<boolean> => {
      try {
        const u = new URL(candidateUrl);
        if (u.protocol === 'data:' || u.protocol === 'blob:' || u.protocol === 'about:') return true;
        if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
        const host = u.hostname.toLowerCase();
        if (hostValidationCache.has(host)) return hostValidationCache.get(host)!;
        await validateSafeExternalUrl(candidateUrl);
        hostValidationCache.set(host, true);
        return true;
      } catch {
        return false;
      }
    };

    activeWs.addEventListener('message', async event => {
      try {
        const msg = JSON.parse(String(event.data));
        if (msg.id && pending.has(msg.id)) {
          const entry = pending.get(msg.id)!;
          pending.delete(msg.id);
          if (msg.error) {
            entry.reject(new Error(msg.error.message || 'CDP command failed'));
          } else {
            entry.resolve(msg.result);
          }
          return;
        }
        if (msg.method === 'Fetch.requestPaused' && msg.params?.requestId) {
          const reqId = msg.params.requestId;
          const reqUrl = msg.params.request?.url || '';
          const allowed = await isUrlAllowedForSubresource(reqUrl);
          if (allowed) {
            activeWs.send(
              JSON.stringify({ id: nextCmdId++, method: 'Fetch.continueRequest', params: { requestId: reqId } })
            );
          } else {
            activeWs.send(
              JSON.stringify({
                id: nextCmdId++,
                method: 'Fetch.failRequest',
                params: { requestId: reqId, errorReason: 'AccessDenied' }
              })
            );
          }
        }
      } catch {}
    });

    await sendCdp('Page.enable');
    await sendCdp('Network.enable');
    await sendCdp('Network.setExtraHTTPHeaders', {
      headers: { 'Accept-Language': 'en-US,en;q=0.9' }
    });
    await sendCdp('Fetch.enable', {
      patterns: [{ urlPattern: '*', requestStage: 'Request' }]
    });

    await sendCdp('Page.navigate', { url: validatedUrl.toString() });

    // Poll until DOM has finished hydrating and text stabilizes (up to 9.6s)
    const startTime = Date.now();
    let lastLen = -1;
    let stableTicks = 0;

    while (Date.now() - startTime < 9600) {
      await new Promise(r => setTimeout(r, 450));
      try {
        const probe = await sendCdp('Runtime.evaluate', {
          expression: `(() => {
            const txt = (document.body?.innerText || '').trim();
            return { ready: document.readyState, len: txt.length };
          })()`,
          returnByValue: true
        });
        const info = probe?.result?.value || { ready: 'loading', len: 0 };
        const elapsed = Date.now() - startTime;
        if (info.ready === 'complete' && info.len > 150) {
          if (info.len === lastLen) {
            stableTicks++;
          } else {
            stableTicks = 0;
          }
          // Wait at least 2s total and 2 consecutive identical measurements (~900ms stability)
          if (elapsed >= 2000 && stableTicks >= 2) {
            break;
          }
        }
        lastLen = info.len;
      } catch {}
    }

    const domRes = await sendCdp('Runtime.evaluate', {
      expression: `(() => {
        const sheetsCss = [];
        try {
          for (const sheet of (document.adoptedStyleSheets || [])) {
            try {
              const rules = Array.from(sheet.cssRules || []).map(r => r.cssText).join('\\n');
              if (rules) sheetsCss.push(rules);
            } catch {}
          }
        } catch {}
        return {
          finalUrl: location.href,
          html: document.documentElement ? document.documentElement.outerHTML : '',
          adoptedCss: sheetsCss.join('\\n')
        };
      })()`,
      returnByValue: true
    });

    const payload = domRes?.result?.value;
    if (!payload?.html) {
      throw new Error('Webpage rendered empty HTML content.');
    }

    const finalValidated = await validateSafeExternalUrl(payload.finalUrl || validatedUrl.toString());
    let renderedHtml = `<!DOCTYPE html>${payload.html}`;
    if (payload.adoptedCss) {
      renderedHtml = renderedHtml.replace(
        '</head>',
        `<style data-sw-adopted="true">${payload.adoptedCss}</style></head>`
      );
    }

    return {
      finalUrl: finalValidated.toString(),
      html: renderedHtml.slice(0, MAX_HTML_BYTES)
    };
  } finally {
    try {
      ws?.close();
    } catch {}
    try {
      proc.kill('SIGKILL');
    } catch {}
  }
}

export function hasLocalChromium(): boolean {
  return findChromiumBinary() !== null;
}

export async function fetchBestPageHtml(
  rawUrl: string,
  targetSelector?: string,
  options: { allowLiveProxyFallback?: boolean } = {}
): Promise<{
  finalUrl: string;
  html: string;
  renderedWithBrowser: boolean;
  needsLiveProxy?: boolean;
}> {
  await validateSafeExternalUrl(rawUrl);

  let fastResult: { finalUrl: string; html: string } | null = null;
  let fastErr: any = null;

  try {
    fastResult = await fetchSafePageHtml(rawUrl);
    if (!isLikelyDynamicOrBlockedHtml(fastResult.html, targetSelector)) {
      return { ...fastResult, renderedWithBrowser: false, needsLiveProxy: false };
    }
  } catch (err: any) {
    if (isSsrfOrValidationError(err)) {
      throw err;
    }
    fastErr = err;
  }

  if (findChromiumBinary()) {
    try {
      const rendered = await fetchRenderedPageHtmlWithBrowser(rawUrl);
      return { ...rendered, renderedWithBrowser: true, needsLiveProxy: false };
    } catch (browserErr: any) {
      if (isSsrfOrValidationError(browserErr)) {
        throw browserErr;
      }
      if (options.allowLiveProxyFallback && fastResult) {
        return { ...fastResult, renderedWithBrowser: false, needsLiveProxy: true };
      }
      throw browserErr;
    }
  }

  if (options.allowLiveProxyFallback) {
    if (fastResult) {
      return { ...fastResult, renderedWithBrowser: false, needsLiveProxy: true };
    }
    throw fastErr || new Error('Could not fetch this website.');
  }

  throw new Error(
    'This page uses dynamic JavaScript rendering and is monitored automatically on schedule by GitHub Actions (Playwright).'
  );
}

export function buildLiveProxyHtml(html: string, finalUrl: string): string {
  const $ = cheerio.load(html);
  const targetObj = new URL(finalUrl);
  const targetOrigin = targetObj.origin;
  const encodedOrigin = Buffer.from(targetOrigin, 'utf8').toString('base64url');
  const targetPathAndQuery = `${targetObj.pathname}${targetObj.search}${targetObj.hash}`;

  const origBaseHref = $('base[href]').first().attr('href')?.trim();
  let assetBaseUrl = finalUrl;
  if (origBaseHref) {
    try {
      assetBaseUrl = new URL(origBaseHref, finalUrl).toString();
    } catch {}
  }

  const toProxyPath = (rawVal: string): string => {
    const val = String(rawVal || '').trim();
    if (!val) return '';
    const lower = val.toLowerCase();
    if (
      lower.startsWith('data:') ||
      lower.startsWith('blob:') ||
      lower.startsWith('javascript:') ||
      lower.startsWith('vbscript:') ||
      val.startsWith('#') ||
      val.startsWith('/api/watchers/p/')
    ) {
      return val;
    }
    try {
      const abs = new URL(val, assetBaseUrl);
      if (abs.protocol !== 'http:' && abs.protocol !== 'https:') return '';
      const b64 = Buffer.from(abs.origin, 'utf8').toString('base64url');
      return `/api/watchers/p/${b64}${abs.pathname}${abs.search}`;
    } catch {
      return '';
    }
  };

  $('base').remove();
  $('meta').each((_, el) => {
    const equiv = ($(el).attr('http-equiv') || '').trim().toLowerCase();
    if (equiv === 'content-security-policy' || equiv === 'refresh') {
      $(el).remove();
    }
  });

  $('script[src]').each((_, el) => {
    const proxied = toProxyPath($(el).attr('src') || '');
    if (proxied) {
      $(el).attr('src', proxied);
      $(el).removeAttr('integrity');
      $(el).removeAttr('crossorigin');
    }
  });

  $('link[href]').each((_, el) => {
    const proxied = toProxyPath($(el).attr('href') || '');
    if (proxied) {
      $(el).attr('href', proxied);
      $(el).removeAttr('integrity');
      $(el).removeAttr('crossorigin');
    }
  });

  $('img, source, video, audio').each((_, el) => {
    const src = $(el).attr('src');
    if (src) {
      const proxied = toProxyPath(src);
      if (proxied) $(el).attr('src', proxied);
    }
    const srcset = $(el).attr('srcset');
    if (srcset) {
      const nextSet = srcset
        .split(',')
        .map(part => {
          const t = part.trim();
          if (!t) return '';
          const pieces = t.split(/\s+/);
          const p = toProxyPath(pieces[0]);
          return p ? [p, ...pieces.slice(1)].join(' ') : '';
        })
        .filter(Boolean)
        .join(', ');
      if (nextSet) $(el).attr('srcset', nextSet);
    }
  });

  const bootstrap = `<base href="/" />
<style id="sitewatch-visual-picker-style">
  html, body, body * { cursor: crosshair !important; }
  [data-sw-hover="true"] {
    outline: 2px dashed #2563eb !important;
    outline-offset: 2px !important;
    background-color: rgba(37, 99, 235, 0.14) !important;
  }
  [data-sw-selected="true"] {
    outline: 3px solid #10b981 !important;
    outline-offset: 2px !important;
    background-color: rgba(16, 185, 129, 0.16) !important;
  }
</style>
<script id="sitewatch-live-proxy-bootstrap">
(function() {
  var targetOrigin = ${JSON.stringify(targetOrigin)};
  var targetPathAndQuery = ${JSON.stringify(targetPathAndQuery)};
  try {
    history.replaceState(null, '', targetPathAndQuery);
  } catch (e) {}

  function toProxyUrl(raw) {
    if (typeof raw !== 'string') return raw;
    var t = raw.trim();
    if (
      !t ||
      t.indexOf('/api/watchers/p/') === 0 ||
      t.indexOf('data:') === 0 ||
      t.indexOf('blob:') === 0 ||
      t.indexOf('about:') === 0 ||
      t.indexOf('javascript:') === 0
    ) {
      return raw;
    }
    try {
      var resolved = new URL(t, document.baseURI || window.location.href);
      if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return raw;
      var effectiveOrigin = resolved.origin === window.location.origin ? targetOrigin : resolved.origin;
      var b64 = btoa(effectiveOrigin).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
      return '/api/watchers/p/' + b64 + resolved.pathname + resolved.search;
    } catch (e) {
      return raw;
    }
  }

  function rewriteUrlVal(val) {
    if (typeof val === 'string') return toProxyUrl(val);
    if (val && typeof val === 'object' && typeof val.toString === 'function') {
      return toProxyUrl(String(val));
    }
    return val;
  }

  try {
    if (window.trustedTypes && typeof window.trustedTypes.createPolicy === 'function') {
      var origCreatePolicy = window.trustedTypes.createPolicy.bind(window.trustedTypes);
      window.trustedTypes.createPolicy = function(policyName, rules) {
        if (rules && typeof rules.createScriptURL === 'function') {
          var origCreateScriptURL = rules.createScriptURL;
          var nextRules = Object.assign({}, rules, {
            createScriptURL: function(input) {
              var rewritten = toProxyUrl(String(input || ''));
              return origCreateScriptURL.call(this, rewritten);
            }
          });
          return origCreatePolicy(policyName, nextRules);
        }
        return origCreatePolicy(policyName, rules);
      };
    }
  } catch (e) {}

  try {
    if (navigator && navigator.serviceWorker && typeof navigator.serviceWorker.register === 'function') {
      navigator.serviceWorker.register = function() {
        return Promise.resolve({
          scope: '/',
          unregister: function() { return Promise.resolve(true); }
        });
      };
    }
  } catch (e) {}

  if (typeof window.fetch === 'function') {
    var origFetch = window.fetch.bind(window);
    window.fetch = function(input, init) {
      try {
        if (typeof input === 'string') {
          input = toProxyUrl(input);
        } else if (input && typeof input.url === 'string') {
          var nextUrl = toProxyUrl(input.url);
          if (nextUrl !== input.url) {
            input = new Request(nextUrl, input);
          }
        }
      } catch (e) {}
      return origFetch(input, init);
    };
  }

  if (window.XMLHttpRequest && window.XMLHttpRequest.prototype) {
    var origOpen = window.XMLHttpRequest.prototype.open;
    window.XMLHttpRequest.prototype.open = function(method, url) {
      try {
        if (typeof url === 'string') {
          arguments[1] = toProxyUrl(url);
        }
      } catch (e) {}
      return origOpen.apply(this, arguments);
    };
  }

  function wrapProp(Proto, prop) {
    try {
      var desc = Object.getOwnPropertyDescriptor(Proto, prop);
      if (!desc || !desc.set) return;
      Object.defineProperty(Proto, prop, {
        configurable: true,
        enumerable: desc.enumerable,
        get: desc.get,
        set: function(val) {
          return desc.set.call(this, rewriteUrlVal(val));
        }
      });
    } catch (e) {}
  }

  if (window.HTMLScriptElement) wrapProp(window.HTMLScriptElement.prototype, 'src');
  if (window.HTMLLinkElement) wrapProp(window.HTMLLinkElement.prototype, 'href');
  if (window.HTMLImageElement) wrapProp(window.HTMLImageElement.prototype, 'src');
  if (window.HTMLSourceElement) wrapProp(window.HTMLSourceElement.prototype, 'src');

  if (window.Element && window.Element.prototype && window.Element.prototype.setAttribute) {
    var origSetAttr = window.Element.prototype.setAttribute;
    window.Element.prototype.setAttribute = function(attrName, attrVal) {
      try {
        var ln = String(attrName || '').toLowerCase();
        var tag = (this.tagName || '').toUpperCase();
        if (
          (ln === 'src' && (tag === 'SCRIPT' || tag === 'IMG' || tag === 'SOURCE' || tag === 'VIDEO' || tag === 'AUDIO')) ||
          (ln === 'href' && tag === 'LINK')
        ) {
          attrVal = rewriteUrlVal(attrVal);
        } else if (ln === 'integrity' && (tag === 'SCRIPT' || tag === 'LINK')) {
          return;
        }
      } catch (e) {}
      return origSetAttr.call(this, attrName, attrVal);
    };
  }
})();
</script>`;

  if ($('head').length > 0) {
    $('head').prepend(bootstrap);
  } else {
    $.root().prepend(`<head>${bootstrap}</head>`);
  }

  return $.html();
}

function normalizeSectionText(raw: string, ignoreWhitespace: boolean): string {
  const cleaned = raw
    .replace(/\u00a0/g, ' ')
    .replace(/\r\n?/g, '\n');

  if (!ignoreWhitespace) {
    return cleaned.trim().slice(0, MAX_STORED_TEXT_CHARS);
  }

  const lines = cleaned
    .split('\n')
    .map(line => line.replace(/[ \t\f\v]+/g, ' ').trim())
    .filter(line => line.length > 0);

  return lines.join('\n').slice(0, MAX_STORED_TEXT_CHARS);
}

export function hashText(text: string): string {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function escapeCssIdentifier(ident: string): string {
  return ident.replace(/([^\w-])/g, '\\$1');
}

function isLikelyDynamicToken(token: string): boolean {
  if (!token || token.length > 40) return true;
  if (/^[a-f0-9]{6,}$/i.test(token)) return true;
  if (/^css-[a-z0-9]+$/i.test(token)) return true;
  if (/^sc-[a-z0-9]+$/i.test(token)) return true;
  if (/^_[a-z0-9]{5,}$/i.test(token)) return true;
  if (/[0-9]{4,}/.test(token)) return true;
  return false;
}

function buildUniqueSelector($: cheerio.CheerioAPI, el: any): string {
  const parts: string[] = [];
  let current: any = el;

  while (current && current.type === 'tag') {
    const tag = String(current.tagName || '').toLowerCase();
    if (!tag || tag === 'html') break;

    const idAttr = $(current).attr('id')?.trim();
    if (idAttr && /^[a-zA-Z][\w-]*$/.test(idAttr) && !isLikelyDynamicToken(idAttr)) {
      const idSel = `#${escapeCssIdentifier(idAttr)}`;
      try {
        if ($(idSel).length === 1) {
          parts.unshift(idSel);
          return parts.join(' > ');
        }
      } catch {}
    }

    if (tag === 'body') {
      parts.unshift('body');
      break;
    }

    const parent = $(current).parent();
    const siblingsSameTag = parent.children(tag);
    let step = tag;

    const classList = ($(current).attr('class') || '')
      .trim()
      .split(/\s+/)
      .filter(c => /^[a-zA-Z][\w-]*$/.test(c) && !isLikelyDynamicToken(c) && !c.includes(':'));

    if (classList.length > 0) {
      const firstClassSel = `${tag}.${escapeCssIdentifier(classList[0])}`;
      try {
        if (parent.children(firstClassSel).length === 1) {
          step = firstClassSel;
        } else if (siblingsSameTag.length > 1) {
          const index = siblingsSameTag.index(current) + 1;
          step = `${tag}:nth-of-type(${index})`;
        }
      } catch {
        if (siblingsSameTag.length > 1) {
          const index = siblingsSameTag.index(current) + 1;
          step = `${tag}:nth-of-type(${index})`;
        }
      }
    } else if (siblingsSameTag.length > 1) {
      const index = siblingsSameTag.index(current) + 1;
      step = `${tag}:nth-of-type(${index})`;
    }

    parts.unshift(step);
    current = parent[0];

    const candidate = parts.join(' > ');
    try {
      if ($(candidate).length === 1) {
        return candidate;
      }
    } catch {}
  }

  return parts.join(' > ') || 'body';
}

function loadSanitizedDom(html: string): { $: cheerio.CheerioAPI; pageTitle: string } {
  const $ = cheerio.load(html);
  const pageTitle = $('title').first().text().replace(/\s+/g, ' ').trim();
  $('script, style, noscript, template, iframe').remove();
  return { $, pageTitle };
}

export function extractSelectorFromHtml(
  html: string,
  selector: string,
  ignoreWhitespace = true
): { text: string; hash: string; matchedCount: number; pageTitle: string } {
  const cleanSelector = String(selector || '').trim();
  if (!cleanSelector) {
    throw new Error('CSS selector is required.');
  }
  if (cleanSelector.length > 300) {
    throw new Error('CSS selector is too long (max 300 characters).');
  }
  let depth = 0;
  let maxDepth = 0;
  for (const ch of cleanSelector) {
    if (ch === '(') {
      depth++;
      if (depth > maxDepth) maxDepth = depth;
    } else if (ch === ')') {
      depth--;
      if (depth < 0) throw new Error('Invalid CSS selector parentheses.');
    }
  }
  if (depth !== 0 || maxDepth > 3) {
    throw new Error('CSS selector nesting is invalid or too deep.');
  }
  if (cleanSelector.split(/[\s>+~]+/).filter(Boolean).length > 16) {
    throw new Error('CSS selector has too many segments.');
  }

  const { $, pageTitle } = loadSanitizedDom(html);

  let matched: cheerio.Cheerio<any>;
  try {
    matched = $(cleanSelector);
  } catch {
    throw new Error(`Invalid CSS selector syntax: "${cleanSelector}"`);
  }

  const matchedCount = matched.length;
  if (matchedCount === 0) {
    return { text: '', hash: '', matchedCount: 0, pageTitle };
  }

  const parts: string[] = [];
  matched.each((_, el) => {
    const raw = $(el).text();
    const norm = normalizeSectionText(raw, ignoreWhitespace);
    if (norm) parts.push(norm);
  });

  const combined = parts.join('\n---\n').slice(0, MAX_STORED_TEXT_CHARS);
  return {
    text: combined,
    hash: combined ? hashText(combined) : '',
    matchedCount,
    pageTitle
  };
}

export function inspectHtmlSections(
  html: string,
  customSelector?: string,
  ignoreWhitespace = true
): {
  pageTitle: string;
  sections: DetectedSection[];
  preview?: { selector: string; matchedCount: number; text: string; hash: string };
} {
  const { $, pageTitle } = loadSanitizedDom(html);

  const candidatesSelector =
    'h1, h2, h3, main, section, article, aside, header, footer, table, ul, ol, blockquote, div[id], div[class], p, span[id], span[class]';

  const seenText = new Set<string>();
  const seenSelectors = new Set<string>();
  const rawSections: (DetectedSection & { score: number })[] = [];

  $(candidatesSelector).each((_, el) => {
    if (rawSections.length >= 300) return;
    const tag = String((el as any).tagName || '').toLowerCase();
    const text = normalizeSectionText($(el).text(), true);

    if (text.length < 4 || text.length > 2500) return;
    if (seenText.has(text)) return;

    // Skip broad outer wrappers if a direct single child holds virtually identical text
    const children = $(el).children();
    if (children.length === 1) {
      const childText = normalizeSectionText(children.first().text(), true);
      if (childText === text && !$(el).attr('id')) return;
    }

    const selector = buildUniqueSelector($, el);
    if (!selector || seenSelectors.has(selector)) return;

    let matchCount = 0;
    try {
      matchCount = $(selector).length;
    } catch {
      return;
    }
    if (matchCount === 0) return;

    seenText.add(text);
    seenSelectors.add(selector);

    const idAttr = $(el).attr('id')?.trim();
    const ariaLabel = $(el).attr('aria-label')?.trim();
    const clsAttr = ($(el).attr('class') || '')
      .trim()
      .split(/\s+/)
      .filter(c => c && !isLikelyDynamicToken(c))
      .slice(0, 2)
      .join('.');

    let label = `<${tag}>`;
    if (ariaLabel) {
      label = `${ariaLabel} (<${tag}>)`;
    } else if (idAttr && !isLikelyDynamicToken(idAttr)) {
      label = `#${idAttr} (<${tag}>)`;
    } else if (clsAttr) {
      label = `${tag}.${clsAttr}`;
    }

    let score = 10;
    if (/^h[1-3]$/.test(tag)) score += 30;
    if (idAttr && !isLikelyDynamicToken(idAttr)) score += 25;
    if (/price|status|stock|notice|alert|banner|announce|update|date|deadline|schedule|result|news/i.test(selector + ' ' + label)) {
      score += 35;
    }
    if (tag === 'section' || tag === 'article' || tag === 'main' || tag === 'table') score += 15;
    if (text.length >= 12 && text.length <= 320) score += 20;
    if (matchCount === 1) score += 15;

    rawSections.push({
      selector,
      tag,
      label,
      textPreview: text.length > 220 ? text.slice(0, 220) + '…' : text,
      fullText: text,
      textLength: text.length,
      matchCount,
      score
    });
  });

  rawSections.sort((a, b) => b.score - a.score);
  const sections: DetectedSection[] = rawSections.slice(0, 60).map(({ score: _score, ...rest }) => rest);

  let preview: { selector: string; matchedCount: number; text: string; hash: string } | undefined;
  if (customSelector && customSelector.trim()) {
    const extracted = extractSelectorFromHtml(html, customSelector.trim(), ignoreWhitespace);
    preview = {
      selector: customSelector.trim(),
      matchedCount: extracted.matchedCount,
      text: extracted.text,
      hash: extracted.hash
    };
  }

  return { pageTitle, sections, preview };
}

function sanitizeAttributeUrl(rawVal: string, baseUrl: string, allowDataImage = false): string {
  const val = rawVal.trim();
  if (!val) return '';
  const lower = val.toLowerCase().replace(/[\s\u0000-\u001f]+/g, '');
  if (lower.startsWith('javascript:') || lower.startsWith('vbscript:')) {
    return '';
  }
  if (lower.startsWith('data:')) {
    if (allowDataImage && /^data:image\/(png|jpeg|jpg|gif|webp|svg\+xml);/i.test(lower)) {
      return val;
    }
    return '';
  }
  try {
    return new URL(val, baseUrl).toString();
  } catch {
    return '';
  }
}

export function buildVisualPickerHtml(html: string, finalUrl: string): string {
  const $ = cheerio.load(html);

  // Strip active/executable elements and restrictive CSP/refresh meta tags
  $(
    'script, noscript, iframe, object, embed, frame, frameset, base, meta[http-equiv="refresh"], meta[http-equiv="Content-Security-Policy"]'
  ).remove();

  // Stamp unique selectors onto visible elements before sanitizing/decorating
  const selectorTargets =
    'h1, h2, h3, h4, h5, h6, p, span, a, li, ul, ol, td, th, tr, table, section, article, aside, main, header, footer, blockquote, figure, figcaption, label, strong, em, div, code, pre';
  let stamped = 0;
  $(selectorTargets).each((_, el) => {
    if (stamped >= 3500) return;
    const text = normalizeSectionText($(el).text(), true);
    if (!text) return;
    const sel = buildUniqueSelector($, el);
    if (sel) {
      $(el).attr('data-sw-selector', sel);
      stamped++;
    }
  });

  // Strip event handlers & unsafe URLs across all elements, resolve relative asset URLs
  $('*').each((_, el) => {
    const attribs = (el as any).attribs || {};
    for (const attrName of Object.keys(attribs)) {
      const lowerName = attrName.toLowerCase();
      if (lowerName.startsWith('on') || lowerName === 'srcdoc') {
        $(el).removeAttr(attrName);
        continue;
      }
      if (lowerName === 'style') {
        const styleVal = String(attribs[attrName] || '');
        if (/expression\s*\(|javascript:|vbscript:|behavior\s*:/i.test(styleVal)) {
          $(el).removeAttr('style');
        }
        continue;
      }
      if (lowerName === 'href') {
        const tag = String((el as any).tagName || '').toLowerCase();
        const resolved = sanitizeAttributeUrl(attribs[attrName], finalUrl, false);
        if (tag === 'a') {
          $(el).removeAttr('target');
          $(el).attr('href', resolved || '#');
        } else if (resolved) {
          $(el).attr('href', resolved);
        } else {
          $(el).removeAttr('href');
        }
      } else if (lowerName === 'src' || lowerName === 'poster') {
        const resolved = sanitizeAttributeUrl(attribs[attrName], finalUrl, true);
        if (resolved) {
          $(el).attr(attrName, resolved);
        } else {
          $(el).removeAttr(attrName);
        }
      } else if (lowerName === 'srcset') {
        const resolvedSet = String(attribs[attrName] || '')
          .split(',')
          .map(part => {
            const trimmed = part.trim();
            if (!trimmed) return '';
            const pieces = trimmed.split(/\s+/);
            const abs = sanitizeAttributeUrl(pieces[0], finalUrl, true);
            return abs ? [abs, ...pieces.slice(1)].join(' ') : '';
          })
          .filter(Boolean)
          .join(', ');
        if (resolvedSet) {
          $(el).attr('srcset', resolvedSet);
        } else {
          $(el).removeAttr('srcset');
        }
      } else if (lowerName === 'action' || lowerName === 'formaction') {
        $(el).removeAttr(attrName);
      }
    }
  });

  const absoluteBaseUrl = new URL('./', finalUrl).toString();
  const safeBase = absoluteBaseUrl.replace(/"/g, '&quot;');
  const pickerStyle = `<base href="${safeBase}" />
<style id="sitewatch-visual-picker-style">
  html, body, body * { cursor: crosshair !important; }
  [data-sw-hover="true"] {
    outline: 2px dashed #2563eb !important;
    outline-offset: 2px !important;
    background-color: rgba(37, 99, 235, 0.14) !important;
  }
  [data-sw-selected="true"] {
    outline: 3px solid #10b981 !important;
    outline-offset: 2px !important;
    background-color: rgba(16, 185, 129, 0.16) !important;
  }
</style>`;

  if ($('head').length > 0) {
    $('head').prepend(pickerStyle);
  } else {
    $.root().prepend(`<head>${pickerStyle}</head>`);
  }

  return $.html();
}

export function computeLineDiff(
  previousText: string,
  newText: string
): { addedLines: string[]; removedLines: string[] } {
  const prevLines = previousText
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean);
  const nextLines = newText
    .split('\n')
    .map(l => l.trim())
    .filter(Boolean);

  const prevCounts = new Map<string, number>();
  for (const l of prevLines) prevCounts.set(l, (prevCounts.get(l) || 0) + 1);

  const nextCounts = new Map<string, number>();
  for (const l of nextLines) nextCounts.set(l, (nextCounts.get(l) || 0) + 1);

  const removedLines: string[] = [];
  const tempNextCounts = new Map(nextCounts);
  for (const l of prevLines) {
    const remaining = tempNextCounts.get(l) || 0;
    if (remaining > 0) {
      tempNextCounts.set(l, remaining - 1);
    } else {
      removedLines.push(l);
    }
  }

  const addedLines: string[] = [];
  const tempPrevCounts = new Map(prevCounts);
  for (const l of nextLines) {
    const remaining = tempPrevCounts.get(l) || 0;
    if (remaining > 0) {
      tempPrevCounts.set(l, remaining - 1);
    } else {
      addedLines.push(l);
    }
  }

  return {
    addedLines: addedLines.slice(0, 15),
    removedLines: removedLines.slice(0, 15)
  };
}

export function isNtfyConfigured(): boolean {
  return Boolean(process.env.NTFY_TOPIC && process.env.NTFY_TOPIC.trim());
}

export async function sendNtfyNotification(params: {
  title: string;
  body: string;
  clickUrl?: string;
  tags?: string;
  priority?: 'min' | 'low' | 'default' | 'high' | 'urgent';
}): Promise<{ sent: boolean; reason?: string }> {
  const rawTopic = (process.env.NTFY_TOPIC || '').trim();
  if (!rawTopic) {
    return { sent: false, reason: 'ntfy_topic_not_configured' };
  }
  const cleanTopic = rawTopic.replace(/^\/+/, '');
  if (!/^[a-zA-Z0-9._-]+$/.test(cleanTopic)) {
    return { sent: false, reason: 'invalid_ntfy_topic' };
  }

  let serverBase = (process.env.NTFY_SERVER || 'https://ntfy.sh').trim().replace(/\/+$/, '');
  try {
    const u = new URL(serverBase);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') {
      serverBase = 'https://ntfy.sh';
    }
  } catch {
    serverBase = 'https://ntfy.sh';
  }

  const endpoint = `${serverBase}/${encodeURIComponent(cleanTopic)}`;
  const safeTitle = params.title.replace(/[\r\n]+/g, ' ').slice(0, 140);

  const headers: Record<string, string> = {
    Title: safeTitle,
    Priority: params.priority || 'high',
    Tags: params.tags || 'bell,eyes'
  };
  if (params.clickUrl) {
    headers.Click = params.clickUrl;
  }

  try {
    const resp = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: params.body.slice(0, 3500),
      signal: AbortSignal.timeout(6000)
    });
    if (!resp.ok) {
      return { sent: false, reason: `http_${resp.status}` };
    }
    return { sent: true };
  } catch (err: any) {
    return { sent: false, reason: err?.message || 'network_error' };
  }
}

export async function evaluateSingleWatcher(watcher: PageWatcher): Promise<{
  watcher: PageWatcher;
  changed: boolean;
  notified: boolean;
  error?: string;
}> {
  const now = new Date().toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  const next: PageWatcher = {
    ...watcher,
    history: Array.isArray(watcher.history) ? [...watcher.history] : []
  };

  try {
    const { html } = await fetchBestPageHtml(watcher.url, watcher.selector);
    const extracted = extractSelectorFromHtml(html, watcher.selector, watcher.ignore_whitespace);

    next.last_checked_at = now;
    next.matched_count = extracted.matchedCount;

    if (extracted.matchedCount === 0) {
      next.last_status = 'selector_missing';
      next.last_error = `Selector "${watcher.selector}" did not match any element on the page.`;
      return { watcher: next, changed: false, notified: false, error: next.last_error };
    }

    next.last_error = null;

    if (!watcher.last_hash) {
      next.last_text = extracted.text;
      next.last_hash = extracted.hash;
      next.last_status = 'ok';
      if (next.history.length === 0) {
        next.history.unshift({
          id: crypto.randomUUID(),
          timestamp: now,
          event: 'initial',
          previous_text: '',
          new_text: extracted.text,
          added_lines: [],
          removed_lines: [],
          notified: false
        });
      }
      return { watcher: next, changed: false, notified: false };
    }

    if (extracted.hash !== watcher.last_hash) {
      const diff = computeLineDiff(watcher.last_text, extracted.text);
      const removedSummary = diff.removedLines.slice(0, 3).map(l => `- ${l}`).join('\n');
      const addedSummary = diff.addedLines.slice(0, 3).map(l => `+ ${l}`).join('\n');
      const bodyParts = [
        `Website section updated: ${watcher.name}`,
        `Selector: ${watcher.selector}`,
        `Checked: ${now}`,
        removedSummary ? `Removed:\n${removedSummary}` : '',
        addedSummary ? `Added:\n${addedSummary}` : '',
        !removedSummary && !addedSummary
          ? `New content:\n${extracted.text.slice(0, 300)}`
          : '',
        `URL: ${watcher.url}`
      ].filter(Boolean);

      const ntfyRes = await sendNtfyNotification({
        title: `Change Detected: ${watcher.name}`,
        body: bodyParts.join('\n\n'),
        clickUrl: watcher.url,
        tags: 'bell,rotating_light',
        priority: 'high'
      });

      const eventEntry: WatcherChangeEvent = {
        id: crypto.randomUUID(),
        timestamp: now,
        event: 'changed',
        previous_text: watcher.last_text,
        new_text: extracted.text,
        added_lines: diff.addedLines,
        removed_lines: diff.removedLines,
        notified: ntfyRes.sent
      };

      next.last_text = extracted.text;
      next.last_hash = extracted.hash;
      next.last_changed_at = now;
      next.last_status = 'changed';
      next.change_count = (watcher.change_count || 0) + 1;
      next.has_unread_change = true;
      next.history = [eventEntry, ...next.history].slice(0, MAX_HISTORY_ENTRIES);

      return { watcher: next, changed: true, notified: ntfyRes.sent };
    }

    next.last_status = next.has_unread_change ? 'changed' : 'ok';
    return { watcher: next, changed: false, notified: false };
  } catch (err: any) {
    const errMsg = err?.message || 'Failed to fetch website section.';
    if (errMsg.includes('GitHub Actions (Playwright)') && watcher.last_hash) {
      next.last_status = watcher.has_unread_change ? 'changed' : 'ok';
      next.last_error = null;
      return { watcher: next, changed: false, notified: false, error: errMsg };
    }
    next.last_checked_at = now;
    next.last_status = 'error';
    next.last_error = errMsg;
    return { watcher: next, changed: false, notified: false, error: errMsg };
  }
}
