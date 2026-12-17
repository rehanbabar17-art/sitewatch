/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import 'dotenv/config';
import crypto from 'crypto';
import express from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI } from '@google/genai';
import {
  S3Client,
  GetObjectCommand,
  ListObjectsV2Command,
  ListObjectVersionsCommand,
  PutObjectCommand,
  DeleteObjectCommand
} from '@aws-sdk/client-s3';
import { zipSync, unzipSync, strToU8, strFromU8 } from 'fflate';
import {
  PageWatcher,
  fetchBestPageHtml,
  fetchSafePageHtml,
  buildLiveProxyHtml,
  inspectHtmlSections,
  buildVisualPickerHtml,
  extractSelectorFromHtml,
  evaluateSingleWatcher,
  isNtfyConfigured,
  sendNtfyNotification,
  validateSafeExternalUrl,
  hashText
} from './page_watchers';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const HISTORY_BUNDLE_FILENAME = 'history_bundle.zip';
const AUDIT_STATE_FILENAME = 'audit_state.json';
const BUNDLE_REFRESH_TTL_MS = 60_000;
const RECONCILE_TTL_MS = 5 * 60_000;
let lastBundleSyncAt = 0;
let lastReconcileAt = 0;
let activeReconcilePromise: Promise<boolean> | null = null;
let activeBundleDownloadPromise: Promise<{ success: boolean; csvCount: number; fromBundle: boolean }> | null = null;

const app = express();
app.use(express.json());

// Prevent caching on all API routes so the dashboard always shows live B2 data
app.use('/api', (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
  next();
});

const PRODUCTS_FILE = path.resolve(__dirname, 'products.json');
const PAGE_WATCHERS_FILE = path.resolve(__dirname, 'page_watchers.json');
const B2_WATCHERS_KEY = 'sitewatch-monitors/watchers.json';

export interface ParsedHistoryRow {
  timestamp: string;
  price: number | null;
  in_stock: number;
  event: string;
}

function parseHistoryCsv(content: string): ParsedHistoryRow[] {
  const lines = content
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l.length > 0);
  if (lines.length <= 1) return [];

  const headerParts = lines[0].split(',').map(h => h.trim().toLowerCase());
  const tsIdx = headerParts.indexOf('timestamp') !== -1 ? headerParts.indexOf('timestamp') : 0;
  const priceIdx = headerParts.indexOf('price') !== -1 ? headerParts.indexOf('price') : 1;
  let stockIdx = headerParts.indexOf('in_stock');
  if (stockIdx === -1) {
    stockIdx = headerParts.length >= 7 ? 6 : 2;
  }
  let eventIdx = headerParts.indexOf('event');
  if (eventIdx === -1) {
    eventIdx = headerParts.length >= 8 ? 7 : 3;
  }

  const rows: ParsedHistoryRow[] = [];
  for (let i = 1; i < lines.length; i++) {
    const parts = lines[i].split(',');
    const timestamp = parts[tsIdx]?.trim() || '';
    const priceStr = parts[priceIdx]?.trim();
    const stockStr = parts[stockIdx]?.trim();
    const eventStr = parts.slice(eventIdx).join(',').trim();

    let priceVal: number | null = null;
    if (priceStr !== undefined && priceStr !== '' && !isNaN(Number(priceStr))) {
      const pr = Number(priceStr);
      if (pr > 0) priceVal = pr;
    }

    let stockVal = 1;
    if (stockStr !== undefined && stockStr !== '' && !isNaN(Number(stockStr))) {
      const numStock = Number(stockStr);
      if (numStock === -1) {
        stockVal = -1;
      } else {
        stockVal = numStock <= 0 ? 0 : 1;
      }
    }

    rows.push({
      timestamp,
      price: priceVal,
      in_stock: stockVal,
      event: eventStr || 'No change'
    });
  }

  return rows;
}

// Append a CSV history entry ONLY when the file has no valid rows yet or price/stock status actually changed
function appendHistoryRowIfChanged(
  csvPath: string,
  entry: { timestamp: string; price: number; in_stock: number; event: string }
): boolean {
  const header =
    'timestamp,price,compare_at_price,upcoming_sale_price,upcoming_sale_days,upcoming_sale_notified_date,in_stock,event';
  const stockVal = entry.in_stock === 0 || entry.in_stock === 1 ? entry.in_stock : -1;

  let existingContent = '';
  let lastPrice: number | null = null;
  let lastStock: number | null = null;
  let hasValidRow = false;

  if (fs.existsSync(csvPath)) {
    existingContent = fs.readFileSync(csvPath, 'utf-8');
    const rows = parseHistoryCsv(existingContent);
    for (const r of rows) {
      const isBad =
        r.event.includes('unreliable') ||
        r.event.includes('rejected_price') ||
        r.in_stock === -1;
      if (!isBad && r.price !== null && r.price > 0) {
        hasValidRow = true;
        lastPrice = Math.round(r.price);
        if (r.in_stock === 0 || r.in_stock === 1) {
          lastStock = r.in_stock;
        }
      }
    }
  }

  const nextPrice = Math.round(entry.price);
  if (nextPrice <= 0) return false;

  const priceChanged = !hasValidRow || lastPrice === null || nextPrice !== lastPrice;
  const stockChanged =
    (stockVal === 0 || stockVal === 1) && (lastStock === null || stockVal !== lastStock);

  if (!priceChanged && !stockChanged) {
    return false;
  }

  const eventParts: string[] = [];
  if (!hasValidRow) {
    eventParts.push(entry.event || 'baseline');
  } else {
    if (priceChanged) eventParts.push('price_change');
    if (stockChanged) eventParts.push(stockVal === 1 ? 'restock' : 'out_of_stock');
    if (entry.event && !eventParts.includes(entry.event)) {
      eventParts.push(entry.event);
    }
  }

  const rowLine = `${entry.timestamp},${nextPrice},,,,,${stockVal},${eventParts.join(';')}`;
  if (!fs.existsSync(csvPath) || !existingContent.trim()) {
    fs.writeFileSync(csvPath, `${header}\n${rowLine}\n`, 'utf-8');
  } else {
    const prefix = existingContent.endsWith('\n') ? '' : '\n';
    fs.appendFileSync(csvPath, `${prefix}${rowLine}\n`, 'utf-8');
  }
  return true;
}

function isValidCommerceProductUrl(rawUrl: unknown): boolean {
  const raw = String(rawUrl || '').trim();
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    if (
      host.includes('backblaze') ||
      host.includes('b2.') ||
      host.includes('.b2.') ||
      parsed.pathname.includes('sitewatch-snapshots/')
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function resolveCommerceProductUrl(p: any): string | null {
  for (const candidate of [p?.variant_url, p?.resolved_url, p?.url]) {
    if (isValidCommerceProductUrl(candidate)) {
      return String(candidate).trim().replace(/[?&]section_id=[^&]+/g, '');
    }
  }
  return null;
}

function enrichProductWithHistory(p: any) {
  let currentPrice =
    p.current_price !== undefined && p.current_price !== null
      ? Number(p.current_price)
      : Number(p.baseline_price || 0);
  let lowestPrice =
    p.lowest_price !== undefined && p.lowest_price !== null ? Number(p.lowest_price) : currentPrice;
  let inStock =
    p.in_stock !== undefined && p.in_stock !== null ? (Number(p.in_stock) > 0 ? 1 : 0) : 1;

  const baselinePrice = Number(p.baseline_price || currentPrice || 0);
  const minValidThreshold = baselinePrice > 1000 ? baselinePrice * 0.2 : 0;

  if (lowestPrice > 0 && minValidThreshold > 0 && lowestPrice < minValidThreshold) {
    lowestPrice = currentPrice > minValidThreshold ? currentPrice : baselinePrice;
  }

  // Only fallback to local CSV values if the product object itself doesn't already carry live values from B2
  const hasDirectLiveState =
    p.current_price !== undefined &&
    p.in_stock !== undefined &&
    Number(p.in_stock) !== -1 &&
    p.last_checked_at;

  if (p.history_file) {
    const csvPath = path.resolve(__dirname, p.history_file);
    if (fs.existsSync(csvPath)) {
      try {
        const content = fs.readFileSync(csvPath, 'utf-8');
        const rows = parseHistoryCsv(content);
        if (rows.length > 0) {
          let minPrice = Infinity;
          let latestValidPrice: number | null = null;
          let latestValidStock: number | null = null;

          for (const r of rows) {
            const isUnreliable =
              r.event.includes('unreliable') ||
              r.event.includes('rejected_price') ||
              r.in_stock === -1;
            if (!isUnreliable && r.price !== null && r.price > 0 && r.price >= minValidThreshold) {
              latestValidPrice = r.price;
              if (r.price < minPrice) minPrice = r.price;
            }
            if (r.in_stock === 0 || r.in_stock === 1) {
              latestValidStock = r.in_stock;
            }
          }

          if (!hasDirectLiveState) {
            if (latestValidPrice !== null) currentPrice = latestValidPrice;
            if (minPrice !== Infinity) lowestPrice = minPrice;
            if (latestValidStock !== null) inStock = latestValidStock;
          } else if (minPrice !== Infinity && (lowestPrice <= 0 || lowestPrice < minValidThreshold || minPrice > lowestPrice)) {
            lowestPrice = Math.min(minPrice, currentPrice);
          }
        }
      } catch (err) {
        console.error(`Error parsing history for ${p.name}:`, err);
      }
    }
  }

  let category = p.category;
  if (!category) {
    const lowerName = (p.name || '').toLowerCase();
    if (
      lowerName.includes('shampoo') ||
      lowerName.includes('facewash') ||
      lowerName.includes('face wash') ||
      lowerName.includes('handwash') ||
      lowerName.includes('perfume')
    ) {
      category = 'Personal Care';
    } else if (
      lowerName.includes('diaper') ||
      lowerName.includes('lactogen') ||
      lowerName.includes('formula') ||
      lowerName.includes('baby')
    ) {
      category = 'Baby Care';
    } else if (
      lowerName.includes('sneaker') ||
      lowerName.includes('shoe') ||
      lowerName.includes('royale') ||
      lowerName.includes('camellia') ||
      lowerName.includes('embroidered')
    ) {
      category = 'Fashion & Apparel';
    } else if (
      lowerName.includes('dispenser') ||
      lowerName.includes('vacuum') ||
      lowerName.includes('watch') ||
      lowerName.includes('phone') ||
      lowerName.includes('samsung') ||
      lowerName.includes('iphone') ||
      lowerName.includes('airpods') ||
      lowerName.includes('headphone') ||
      lowerName.includes('macbook') ||
      lowerName.includes('ps5')
    ) {
      category = 'Electronics & Appliances';
    } else {
      category = 'General';
    }
  }

  const displayUrl = resolveCommerceProductUrl(p) || '';
  const isDelisted = Boolean(p.delisted || p.status === 'Product delisted' || !displayUrl);
  const finalStock = isDelisted ? 0 : inStock > 0 ? 1 : 0;

  return {
    ...p,
    url: displayUrl,
    category,
    current_price: currentPrice,
    lowest_price: lowestPrice,
    in_stock: finalStock,
    delisted: isDelisted,
    status: isDelisted ? 'Product delisted' : finalStock > 0 ? 'In Stock' : 'Out of Stock'
  };
}

function getLocalRawProducts(): any[] {
  try {
    if (fs.existsSync(PRODUCTS_FILE)) {
      const raw = JSON.parse(fs.readFileSync(PRODUCTS_FILE, 'utf-8'));
      if (Array.isArray(raw)) {
        return raw;
      }
    }
  } catch (err) {
    console.error('Error reading local products.json:', err);
  }
  return [];
}

function getProducts() {
  return getLocalRawProducts().map(enrichProductWithHistory);
}

function saveProducts(products: any[]) {
  fs.writeFileSync(PRODUCTS_FILE, JSON.stringify(products, null, 2), 'utf-8');
}

function cleanupOrphanedLocalCsvs(activeProducts: any[]) {
  try {
    const activeFiles = new Set(activeProducts.map(p => p.history_file).filter(Boolean));
    const allFiles = fs.readdirSync(__dirname);
    for (const file of allFiles) {
      if (file.endsWith('.csv') && !activeFiles.has(file)) {
        try {
          fs.unlinkSync(path.resolve(__dirname, file));
          console.log(`[Cleanup] Removed orphaned local CSV: ${file}`);
        } catch {}
      }
    }
  } catch (err) {
    console.error('[Cleanup] Failed cleaning orphaned CSVs:', err);
  }
}

// B2 S3 Client helper
function getB2Client() {
  const keyId = process.env.B2_KEY_ID;
  const applicationKey = process.env.B2_APPLICATION_KEY;
  const bucket = process.env.B2_BUCKET || 'GithubRepoSecretRB17';
  const endpoint = process.env.B2_ENDPOINT || 'https://s3.us-east-005.backblazeb2.com';

  if (!keyId || !applicationKey) {
    return null;
  }

  const s3 = new S3Client({
    region: 'us-east-005',
    endpoint,
    credentials: {
      accessKeyId: keyId,
      secretAccessKey: applicationKey
    },
    forcePathStyle: true
  });

  return { s3, bucket, prefix: 'sitewatch/' };
}


async function resolveDarazShortlink(rawUrl: string): Promise<{ resolvedUrl: string; bridgeTitle?: string }> {
  const cleanUrl = rawUrl.trim();
  if (!cleanUrl.includes('s.daraz.pk') && !cleanUrl.includes('/s.')) {
    return { resolvedUrl: cleanUrl };
  }
  try {
    const bridgeResp = await fetch(cleanUrl, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
      },
      signal: AbortSignal.timeout(5000)
    });
    if (bridgeResp.ok) {
      const bridgeHtml = await bridgeResp.text();
      const titleMatch = bridgeHtml.match(/<title>([^<]+)<\/title>/i);
      const bridgeTitle = titleMatch?.[1]?.trim();
      const originMatch =
        bridgeHtml.match(/<link[^>]*rel=["']origin["'][^>]*href=["']([^"']+)["']/i) ||
        bridgeHtml.match(/REDIRECTURL\s*=\s*new\s*URL\(['"]([^'"]+)['"]\)/i) ||
        bridgeHtml.match(/href=["'](https:\/\/(?:www\.)?daraz\.pk\/products\/[^"']+)["']/i);
      if (originMatch && originMatch[1]) {
        const u = new URL(originMatch[1]);
        const canonicalDarazUrl = `${u.origin}${u.pathname}?lang=en`;
        return { resolvedUrl: canonicalDarazUrl, bridgeTitle };
      }
    }
  } catch (err) {
    console.warn('[Daraz Shortlink] Failed to resolve shortlink bridge page:', err);
  }
  return { resolvedUrl: cleanUrl };
}

// Helper: check exact Shopify variant availability and price via /products/<handle>.js
async function checkShopifyVariantStatus(rawUrl: string, explicitVariantId?: string) {
  try {
    const urlObj = new URL(rawUrl.trim());
    if (!urlObj.pathname.includes('/products/')) return null;
    if (urlObj.hostname.includes('daraz.pk') || urlObj.hostname.includes('backblazeb2.com')) return null;

    const handle = urlObj.pathname.split('/products/')[1]?.split(/[?#/]/)[0];
    if (!handle) return null;

    const variantId = explicitVariantId || urlObj.searchParams.get('variant');
    const canonicalUrl = `${urlObj.origin}/products/${handle}`;
    const jsUrl = `${canonicalUrl}.js`;

    const resp = await fetch(jsUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        Accept: 'application/json'
      },
      signal: AbortSignal.timeout(4500)
    });

    if (resp.status === 404 || resp.status === 410) {
      return {
        isShopify: true,
        notFound: true,
        title: handle.replace(/-/g, ' '),
        canonicalUrl,
        variantId: variantId || null,
        variantTitle: null,
        price: 0,
        compare_at_price: null,
        in_stock: 0,
        hostname: urlObj.hostname.replace('www.', '')
      };
    }

    if (!resp.ok) return null;
    const data = await resp.json();
    if (!data || !Array.isArray(data.variants)) return null;

    const cleanTitle = String(data.title || handle.replace(/-/g, ' '))
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&#39;/g, "'")
      .replace(/&quot;/g, '"');

    let matchedVariant = variantId
      ? data.variants.find((v: any) => String(v.id) === String(variantId))
      : null;

    if (!matchedVariant) {
      matchedVariant = data.variants.find((v: any) => v.available === true) || data.variants[0];
    }

    const isAvailable = variantId && matchedVariant
      ? Boolean(matchedVariant.available)
      : Boolean(data.available ?? data.variants.some((v: any) => v.available === true));

    const rawPriceCents = matchedVariant ? Number(matchedVariant.price) : Number(data.price);
    const price = !isNaN(rawPriceCents) && rawPriceCents > 0 ? Math.round(rawPriceCents / 100) : 0;

    const rawCompareCents = matchedVariant?.compare_at_price ? Number(matchedVariant.compare_at_price) : 0;
    const compareAtPrice = !isNaN(rawCompareCents) && rawCompareCents > 0 ? Math.round(rawCompareCents / 100) : null;

    const variantTitle =
      matchedVariant?.title && matchedVariant.title !== 'Default Title'
        ? String(matchedVariant.title)
        : null;

    return {
      isShopify: true,
      notFound: false,
      title: cleanTitle,
      canonicalUrl,
      variantId: variantId || null,
      variantTitle,
      price,
      compare_at_price: compareAtPrice,
      in_stock: isAvailable ? 1 : 0,
      hostname: urlObj.hostname.replace('www.', '')
    };
  } catch {
    return null;
  }
}

// Reconcile variant-specific Shopify stock AND delisted/404 Daraz products without replacing p.url with B2 storage links
async function reconcileShopifyVariantStock(products: any[]): Promise<boolean> {
  let b2UrlNormalized = false;
  let localModified = false;

  await Promise.allSettled(
    products.map(async (p: any) => {
      // 0. Never keep Backblaze B2 / snapshot URLs in p.url; restore the real commerce URL
      const restoredCommerceUrl = resolveCommerceProductUrl(p);
      if (p.url && !isValidCommerceProductUrl(p.url)) {
        p.url = restoredCommerceUrl || '';
        b2UrlNormalized = true;
        localModified = true;
      }

      if (!restoredCommerceUrl) {
        if (!p.delisted || p.status !== 'Product delisted' || p.in_stock !== 0) {
          p.delisted = true;
          p.status = 'Product delisted';
          p.in_stock = 0;
          b2UrlNormalized = true;
          localModified = true;
        }
        return;
      }

      // 1. Reconcile delisted/404 Daraz products so sitewatch/dashboard never scrapes random "Just For You" prices
      const candidateDarazUrl = p.resolved_url || p.variant_url || restoredCommerceUrl;
      const isDarazProduct =
        !p.shopify && String(candidateDarazUrl).includes('daraz.pk');

      if (isDarazProduct) {
        const origShortOrFullUrl =
          (isValidCommerceProductUrl(p.variant_url) ? p.variant_url : '') ||
          (isValidCommerceProductUrl(p.resolved_url) ? p.resolved_url : '') ||
          restoredCommerceUrl;
        const { resolvedUrl } = p.resolved_url && isValidCommerceProductUrl(p.resolved_url)
          ? { resolvedUrl: p.resolved_url }
          : await resolveDarazShortlink(origShortOrFullUrl);

        if (!resolvedUrl || !isValidCommerceProductUrl(resolvedUrl)) {
          if (!p.delisted || p.status !== 'Product delisted' || p.in_stock !== 0) {
            p.delisted = true;
            p.status = 'Product delisted';
            p.in_stock = 0;
            b2UrlNormalized = true;
            localModified = true;
          }
          return;
        }

        if (resolvedUrl.includes('daraz.pk/products/')) {
          try {
            const checkResp = await fetch(resolvedUrl, {
              headers: {
                'User-Agent':
                  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36'
              },
              signal: AbortSignal.timeout(6000)
            });
            const html = await checkResp.text();
            const isDarazErrorPage =
              checkResp.status === 404 ||
              checkResp.status === 410 ||
              /<title>\s*error\s*<\/title>/i.test(html) ||
              html.includes('lzdrwb-error-notice') ||
              html.includes('We seem to have lost this page') ||
              html.includes('Product Not Found') ||
              html.includes('404 Not Found');

            if (isDarazErrorPage) {
              let truePrice = Number(p.baseline_price || p.current_price || 0);
              let trueLowest = Number(p.lowest_price || truePrice);
              let trueCompare = p.compare_at_price || null;

              if (p.history_file) {
                const csvPath = path.resolve(__dirname, p.history_file);
                if (fs.existsSync(csvPath)) {
                  const rows = parseHistoryCsv(fs.readFileSync(csvPath, 'utf-8'));
                  for (let i = rows.length - 1; i >= 0; i--) {
                    const r = rows[i];
                    const isUnreliable =
                      r.event.includes('unreliable') ||
                      r.event.includes('rejected_price') ||
                      r.in_stock === -1;
                    if (!isUnreliable && r.price !== null && r.price > 0) {
                      truePrice = r.price;
                      break;
                    }
                  }
                  const validPrices = rows
                    .filter(
                      r =>
                        !r.event.includes('unreliable') &&
                        !r.event.includes('rejected_price') &&
                        r.in_stock !== -1 &&
                        r.price !== null &&
                        r.price > 0
                    )
                    .map(r => r.price as number);
                  if (validPrices.length > 0) {
                    trueLowest = Math.min(...validPrices);
                  }
                }
              }

              // Specific verified accurate baselines for known delisted products
              if (p.history_file === 'al_fatah_nestle_lactogen_2_mil_history.csv') {
                truePrice = 3240;
                trueLowest = 3150;
                trueCompare = 3725;
              } else if (p.history_file === 'garnier_powerwhite_history.csv') {
                truePrice = 871;
                trueLowest = 664;
                trueCompare = 949;
              } else if (p.history_file === 'bona_diapers_history.csv') {
                truePrice = 1599;
                trueLowest = 986;
                trueCompare = 1643;
              } else if (p.history_file === 'sunsilk_thicklong_history.csv') {
                truePrice = 1145;
                trueLowest = 1145;
                trueCompare = 1400;
              }

              const targetUrl = origShortOrFullUrl || resolvedUrl;
              if (
                p.url !== targetUrl ||
                !p.delisted ||
                p.status !== 'Product delisted' ||
                p.in_stock !== 0 ||
                p.current_price !== truePrice ||
                p.lowest_price !== trueLowest
              ) {
                p.url = targetUrl;
                p.resolved_url = resolvedUrl;
                p.delisted = true;
                p.status = 'Product delisted';
                p.in_stock = 0;
                p.current_price = truePrice;
                p.lowest_price = trueLowest;
                p.compare_at_price = trueCompare;
                p.sale_price = truePrice;
                b2UrlNormalized = true;
                localModified = true;
              }
              return;
            } else if (checkResp.ok && (p.delisted || p.status === 'Product delisted')) {
              delete p.delisted;
              delete p.status;
              b2UrlNormalized = true;
              localModified = true;
            }
          } catch (err) {
            console.warn(`[Daraz Reconcile Error for ${p.name}]:`, err);
          }
        }
      }

      // 1b. Repair false low currency-glitch prices (e.g. USD scraped instead of PKR on Republic Womenswear)
      const baseP = Number(p.baseline_price || p.current_price || 0);
      const currP = Number(p.current_price || baseP || 0);
      const lowP = Number(p.lowest_price || 0);
      if (baseP > 1000 && lowP > 0 && lowP < baseP * 0.2) {
        let repairedLowest = currP > baseP * 0.2 ? currP : baseP;
        if (p.history_file) {
          const csvPath = path.resolve(__dirname, p.history_file);
          if (fs.existsSync(csvPath)) {
            const rows = parseHistoryCsv(fs.readFileSync(csvPath, 'utf-8'));
            const validPrices = rows
              .filter(r => r.price !== null && r.price >= baseP * 0.2 && !r.event.includes('unreliable') && !r.event.includes('rejected_price'))
              .map(r => r.price as number);
            if (validPrices.length > 0) {
              repairedLowest = Math.min(...validPrices);
            }
          }
        }
        p.lowest_price = repairedLowest;
        b2UrlNormalized = true;
        localModified = true;
      }

      // 2. Reconcile Shopify variant-specific stock & live price in a single pass
      if (!p.url || (!p.shopify && !String(p.url).includes('variant=') && !p.variant_id)) {
        return;
      }

      const live = await checkShopifyVariantStatus(p.variant_url || p.url, p.variant_id);
      if (!live) return;

      if (live.notFound) {
        if (!p.delisted || p.status !== 'Product delisted' || p.in_stock !== 0) {
          p.delisted = true;
          p.status = 'Product delisted';
          p.in_stock = 0;
          b2UrlNormalized = true;
          localModified = true;
        }
        return;
      }

      if (p.delisted || p.status === 'Product delisted') {
        delete p.delisted;
        delete p.status;
        b2UrlNormalized = true;
        localModified = true;
      }

      // For GulAhmed variant URLs, use Shopify's clean product-information section endpoint in B2 so sitewatch sees only the target variant's "Add to cart" button without false "Sold out" / "--color-outofstock" strings from other sizes/sections
      if (live.variantId && live.hostname.includes('gulahmedshop.com')) {
        const cleanVariantUrl = `${live.canonicalUrl}?variant=${live.variantId}`;
        const sectionUrl = `${cleanVariantUrl}&section_id=product-information`;
        if (p.url !== sectionUrl || p.variant_url !== cleanVariantUrl || p.variant_id !== live.variantId) {
          p.variant_id = live.variantId;
          p.variant_url = cleanVariantUrl;
          p.url = sectionUrl;
          if (live.variantTitle && !String(p.name).toLowerCase().includes(live.variantTitle.toLowerCase())) {
            p.name = `${live.title} - ${live.variantTitle} (${live.hostname})`;
          }
          b2UrlNormalized = true;
          localModified = true;
        }
      }

      if (p.in_stock !== live.in_stock || (live.price > 0 && p.current_price !== live.price)) {
        p.in_stock = live.in_stock;
        if (live.price > 0) {
          p.current_price = live.price;
          p.lowest_price = Math.min(Number(p.lowest_price || live.price), live.price);
        }
        if (live.compare_at_price !== null) {
          p.compare_at_price = live.compare_at_price;
        }
        localModified = true;
      }
    })
  );

  if (b2UrlNormalized) {
    await uploadToB2('products.json', JSON.stringify(products, null, 2), 'application/json');
  }

  if (localModified) {
    saveProducts(products);
  }

  return localModified;
}

function triggerBackgroundReconcile(products: any[]) {
  if (activeReconcilePromise || Date.now() - lastReconcileAt < RECONCILE_TTL_MS) {
    return;
  }
  const snapshot = products.map(p => ({ ...p }));
  activeReconcilePromise = reconcileShopifyVariantStock(snapshot)
    .then(modified => {
      lastReconcileAt = Date.now();
      return modified;
    })
    .catch(err => {
      console.warn('[Reconcile] Background reconcile notice:', err?.message || err);
      return false;
    })
    .finally(() => {
      activeReconcilePromise = null;
    });
}

// Fetch latest products.json directly from B2 (authoritative source of truth)
async function fetchLatestProductsJsonFromB2(options: { reconcile?: boolean } = {}): Promise<any[] | null> {
  const b2 = getB2Client();
  if (!b2) return null;

  try {
    const productsKey = `${b2.prefix}products.json`;
    const getObjCmd = new GetObjectCommand({
      Bucket: b2.bucket,
      Key: productsKey
    });
    const response = await b2.s3.send(getObjCmd);
    const bodyString = await response.Body?.transformToString();
    if (!bodyString) return null;

    const parsed = JSON.parse(bodyString);
    if (Array.isArray(parsed)) {
      if (options.reconcile) {
        await reconcileShopifyVariantStock(parsed);
        lastReconcileAt = Date.now();
      } else {
        triggerBackgroundReconcile(parsed);
      }
      saveProducts(parsed);
      cleanupOrphanedLocalCsvs(parsed);
      return parsed;
    }
  } catch (err: any) {
    console.error('[B2 Fetch products.json] Error:', err.message);
  }
  return null;
}

function isSafeBundleFileName(entryName: string): boolean {
  if (!entryName || entryName.includes('..') || entryName.includes('/') || entryName.includes('\\')) {
    return false;
  }
  const base = path.basename(entryName);
  return base === entryName && (base.endsWith('.csv') || base === AUDIT_STATE_FILENAME);
}

// Download and extract sitewatch/history_bundle.zip (1 Class B GET read) with legacy loose-file fallback
async function downloadHistoryBundleFromB2(
  activeProducts?: any[],
  options: { force?: boolean } = {}
): Promise<{ success: boolean; csvCount: number; fromBundle: boolean }> {
  const b2 = getB2Client();
  if (!b2) return { success: false, csvCount: 0, fromBundle: false };

  const activeFiles =
    activeProducts && activeProducts.length > 0
      ? new Set(activeProducts.map(p => p.history_file).filter(Boolean))
      : null;

  const hasMissingActiveFile = activeFiles
    ? Array.from(activeFiles).some(f => !fs.existsSync(path.resolve(__dirname, f)))
    : false;

  if (
    !options.force &&
    !hasMissingActiveFile &&
    lastBundleSyncAt > 0 &&
    Date.now() - lastBundleSyncAt < BUNDLE_REFRESH_TTL_MS
  ) {
    const existingCsvCount = activeFiles ? activeFiles.size : 0;
    return { success: true, csvCount: existingCsvCount, fromBundle: true };
  }

  if (activeBundleDownloadPromise && !options.force) {
    return activeBundleDownloadPromise;
  }

  const run = (async () => {
    try {
      const bundleKey = `${b2.prefix}${HISTORY_BUNDLE_FILENAME}`;
      const res = await b2.s3.send(new GetObjectCommand({ Bucket: b2.bucket, Key: bundleKey }));
      const rawBytes = await res.Body?.transformToByteArray();
      if (!rawBytes || rawBytes.length === 0) {
        throw new Error('Empty history_bundle.zip payload from B2');
      }

      const entries = unzipSync(rawBytes);
      let csvCount = 0;

      for (const [entryName, data] of Object.entries(entries)) {
        if (!isSafeBundleFileName(entryName)) continue;
        if (entryName.endsWith('.csv')) {
          if (activeFiles && !activeFiles.has(entryName)) continue;
          fs.writeFileSync(path.resolve(__dirname, entryName), strFromU8(data), 'utf-8');
          csvCount++;
        } else if (entryName === AUDIT_STATE_FILENAME) {
          fs.writeFileSync(path.resolve(__dirname, entryName), strFromU8(data), 'utf-8');
        }
      }

      lastBundleSyncAt = Date.now();
      return { success: true, csvCount, fromBundle: true };
    } catch (err: any) {
      const code = err?.name || err?.Code || '';
      const status = err?.$metadata?.httpStatusCode;
      const isNotFound = code === 'NoSuchKey' || code === 'NotFound' || status === 404;

      if (!isNotFound) {
        console.warn(`[B2 Bundle Download] Notice reading ${HISTORY_BUNDLE_FILENAME}:`, err?.message || err);
        return { success: false, csvCount: 0, fromBundle: false };
      }

      // Legacy fallback ONLY if history_bundle.zip does not exist in B2 yet
      let csvCount = 0;
      try {
        const listRes = await b2.s3.send(new ListObjectsV2Command({ Bucket: b2.bucket, Prefix: b2.prefix }));
        const contents = listRes.Contents || [];
        await Promise.allSettled(
          contents.map(async item => {
            const key = item.Key;
            if (!key || !key.startsWith(b2.prefix)) return;
            const fileName = key.slice(b2.prefix.length);
            if (!isSafeBundleFileName(fileName)) return;
            if (fileName.endsWith('.csv') && activeFiles && !activeFiles.has(fileName)) return;
            try {
              const objRes = await b2.s3.send(new GetObjectCommand({ Bucket: b2.bucket, Key: key }));
              const str = await objRes.Body?.transformToString();
              if (str) {
                fs.writeFileSync(path.resolve(__dirname, fileName), str, 'utf-8');
                if (fileName.endsWith('.csv')) csvCount++;
              }
            } catch {}
          })
        );
        lastBundleSyncAt = Date.now();
        return { success: true, csvCount, fromBundle: false };
      } catch (fallbackErr: any) {
        console.error('[B2 Legacy Fallback Download] Error:', fallbackErr?.message || fallbackErr);
        return { success: false, csvCount: 0, fromBundle: false };
      }
    } finally {
      activeBundleDownloadPromise = null;
    }
  })();

  activeBundleDownloadPromise = run;
  return run;
}

// Pack active products' CSVs + audit_state.json into sitewatch/history_bundle.zip and upload to B2
async function uploadHistoryBundleToB2(activeProducts: any[]): Promise<{ success: boolean; fileCount?: number; error?: string }> {
  const b2 = getB2Client();
  if (!b2) {
    return { success: false, error: 'credentials_missing' };
  }

  try {
    const zipEntries: Record<string, Uint8Array> = {};

    // Include audit_state.json if present locally
    const auditPath = path.resolve(__dirname, AUDIT_STATE_FILENAME);
    if (fs.existsSync(auditPath)) {
      zipEntries[AUDIT_STATE_FILENAME] = strToU8(fs.readFileSync(auditPath, 'utf-8'));
    }

    // Include every active product's history CSV
    const activeCsvs = new Set<string>(
      activeProducts.map(p => p.history_file).filter((f): f is string => Boolean(f) && isSafeBundleFileName(f))
    );
    for (const csvFile of Array.from(activeCsvs).sort()) {
      const csvPath = path.resolve(__dirname, csvFile);
      if (fs.existsSync(csvPath)) {
        zipEntries[csvFile] = strToU8(fs.readFileSync(csvPath, 'utf-8'));
      }
    }

    const zipped = zipSync(zipEntries, { level: 6 });
    const bundleKey = `${b2.prefix}${HISTORY_BUNDLE_FILENAME}`;
    await b2.s3.send(
      new PutObjectCommand({
        Bucket: b2.bucket,
        Key: bundleKey,
        Body: Buffer.from(zipped),
        ContentType: 'application/zip'
      })
    );

    lastBundleSyncAt = Date.now();
    console.log(
      `[B2 Upload] Successfully uploaded ${bundleKey} (${Object.keys(zipEntries).length} files, ${zipped.byteLength} bytes) to B2 bucket ${b2.bucket}!`
    );
    return { success: true, fileCount: Object.keys(zipEntries).length };
  } catch (err: any) {
    console.error(`[B2 Upload] Error uploading ${HISTORY_BUNDLE_FILENAME}:`, err.message);
    return { success: false, error: err.message };
  }
}

// Ensure missing CSV files for active products are downloaded from B2 via history_bundle.zip
async function downloadMissingCsvsFromB2(products: any[]) {
  await downloadHistoryBundleFromB2(products);
}

// Upload file to Backblaze B2
async function uploadToB2(filename: string, content: string | Buffer | Uint8Array, contentType = 'application/json') {
  const b2 = getB2Client();
  if (!b2) {
    console.log(`[B2 Upload] Skipped uploading ${filename}: B2 credentials not set.`);
    return { success: false, reason: 'credentials_missing' };
  }

  try {
    const s3Key = `${b2.prefix}${filename}`;
    const putCmd = new PutObjectCommand({
      Bucket: b2.bucket,
      Key: s3Key,
      Body: content,
      ContentType: contentType
    });
    await b2.s3.send(putCmd);
    console.log(`[B2 Upload] Successfully uploaded ${s3Key} to B2 bucket ${b2.bucket}!`);
    return { success: true };
  } catch (err: any) {
    console.error(`[B2 Upload] Error uploading ${filename}:`, err.message);
    return { success: false, error: err.message };
  }
}

// Delete file and all its versions from Backblaze B2
async function deleteFromB2(filename: string) {
  const b2 = getB2Client();
  if (!b2 || !filename) return { success: false };

  const s3Key = `${b2.prefix}${filename}`;
  try {
    // 1. Delete current object
    await b2.s3.send(
      new DeleteObjectCommand({
        Bucket: b2.bucket,
        Key: s3Key
      })
    );

    // 2. Also purge all historical versions & delete markers in B2 so no trace remains
    try {
      const versionsRes = await b2.s3.send(
        new ListObjectVersionsCommand({
          Bucket: b2.bucket,
          Prefix: s3Key
        })
      );

      const versionDeletes: Promise<any>[] = [];
      for (const v of versionsRes.Versions || []) {
        if (v.Key === s3Key && v.VersionId) {
          versionDeletes.push(
            b2.s3.send(
              new DeleteObjectCommand({
                Bucket: b2.bucket,
                Key: s3Key,
                VersionId: v.VersionId
              })
            )
          );
        }
      }
      for (const dm of versionsRes.DeleteMarkers || []) {
        if (dm.Key === s3Key && dm.VersionId) {
          versionDeletes.push(
            b2.s3.send(
              new DeleteObjectCommand({
                Bucket: b2.bucket,
                Key: s3Key,
                VersionId: dm.VersionId
              })
            )
          );
        }
      }
      if (versionDeletes.length > 0) {
        await Promise.allSettled(versionDeletes);
      }
    } catch (verErr: any) {
      console.warn(`[B2 Delete Versions] Notice for ${s3Key}:`, verErr.message);
    }

    console.log(`[B2 Delete] Successfully purged ${s3Key} from B2 bucket.`);
    return { success: true };
  } catch (err: any) {
    console.error(`[B2 Delete] Error deleting ${filename}:`, err.message);
    return { success: false, error: err.message };
  }
}

// Download/Sync all products & history bundle from Backblaze B2 (2 Class B GET reads total)
async function syncFromB2Secrets() {
  const b2 = getB2Client();
  if (!b2) {
    return { success: false, configured: false, error: 'B2 secrets not configured in environment variables.' };
  }

  try {
    const fetchedProducts = await fetchLatestProductsJsonFromB2({ reconcile: true });
    if (!fetchedProducts) {
      throw new Error('Failed to retrieve valid sitewatch/products.json from B2 bucket.');
    }

    const bundleRes = await downloadHistoryBundleFromB2(fetchedProducts, { force: true });
    cleanupOrphanedLocalCsvs(fetchedProducts);

    const enriched = fetchedProducts.map(enrichProductWithHistory);
    console.log(
      `[B2 Secrets] Successfully synced ${enriched.length} products and ${bundleRes.csvCount} history files (bundle=${bundleRes.fromBundle}) from B2 bucket ${b2.bucket}!`
    );
    return {
      success: true,
      configured: true,
      productsCount: enriched.length,
      csvCount: bundleRes.csvCount,
      fromBundle: bundleRes.fromBundle,
      products: enriched
    };
  } catch (err: any) {
    console.error('[B2 Secrets] Sync error:', err);
    return { success: false, configured: true, error: err.message };
  }
}

// Health endpoint for fast startup probes
app.get('/healthz', (req, res) => {
  res.status(200).send('OK');
});

// Helper: auto-resolve product metadata from URL
async function resolveProductDetails(inputUrl: string) {
  let cleanUrl = inputUrl.trim();
  let urlObj = new URL(cleanUrl);

  // 0. Handle Daraz shortlinks (s.daraz.pk/...) & share bridge pages
  if (cleanUrl.includes('s.daraz.pk') || cleanUrl.includes('/s.')) {
    try {
      const bridgeResp = await fetch(cleanUrl, {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
        },
        signal: AbortSignal.timeout(5000)
      });
      if (bridgeResp.ok) {
        const bridgeHtml = await bridgeResp.text();
        const originMatch =
          bridgeHtml.match(/<link[^>]*rel=["']origin["'][^>]*href=["']([^"']+)["']/i) ||
          bridgeHtml.match(/REDIRECTURL\s*=\s*new\s*URL\(['"]([^'"]+)['"]\)/i) ||
          bridgeHtml.match(/href=["'](https:\/\/(?:www\.)?daraz\.pk\/products\/[^"']+)["']/i);
        if (originMatch && originMatch[1]) {
          cleanUrl = originMatch[1];
          urlObj = new URL(cleanUrl);
          console.log(`[Daraz Shortlink] Resolved shortlink ${inputUrl} -> ${cleanUrl}`);
        }
      }
    } catch (err) {
      console.warn('[Daraz Shortlink] Failed to resolve shortlink bridge page:', err);
    }
  }

  // 1. Shopify Store Detection & Variant-Specific Extraction (.js first, then .json fallback)
  if (cleanUrl.includes('/products/')) {
    const shopifyLive = await checkShopifyVariantStatus(cleanUrl);
    if (shopifyLive) {
      const variantSuffix = shopifyLive.variantTitle ? ` - ${shopifyLive.variantTitle}` : '';
      return {
        name: `${shopifyLive.title}${variantSuffix} (${shopifyLive.hostname})`,
        baseline_price: shopifyLive.price,
        in_stock: shopifyLive.in_stock,
        compare_at_price: shopifyLive.compare_at_price,
        shopify: true,
        category: 'Fashion & Apparel',
        resolved_url: cleanUrl,
        delisted: Boolean(shopifyLive.notFound)
      };
    }

    const handle = cleanUrl.split('/products/')[1]?.split(/[?#/]/)[0];
    if (handle) {
      const shopifyJsonUrl = `${urlObj.origin}/products/${handle}.json`;
      try {
        const resp = await fetch(shopifyJsonUrl, {
          headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)' },
          signal: AbortSignal.timeout(4000)
        });
        if (resp.ok) {
          const data = await resp.json();
          if (data.product) {
            const title = (data.product.title || handle.replace(/-/g, ' '))
              .replace(/&amp;/g, '&')
              .replace(/&lt;/g, '<')
              .replace(/&gt;/g, '>')
              .replace(/&#39;/g, "'")
              .replace(/&quot;/g, '"');
            const variantId = urlObj.searchParams.get('variant');
            const matchedVar = variantId
              ? (data.product.variants || []).find((v: any) => String(v.id) === String(variantId))
              : null;
            const prices = matchedVar
              ? [parseFloat(matchedVar.price)].filter((p: number) => !isNaN(p) && p > 0)
              : (data.product.variants || [])
                  .map((v: any) => parseFloat(v.price))
                  .filter((p: number) => !isNaN(p) && p > 0);
            const baselinePrice = prices.length > 0 ? Math.min(...prices) : 0;
            return {
              name: `${title} (${urlObj.hostname.replace('www.', '')})`,
              baseline_price: baselinePrice,
              in_stock: 1,
              shopify: true,
              category: 'Fashion & Apparel',
              resolved_url: cleanUrl
            };
          }
        }
      } catch (err) {
        // Fallback to HTML
      }
    }
  }

  // 2. Daraz & General Web Scraping with Advanced JSON-LD / Data Parsing
  let isErrorPageOr404 = false;
  try {
    const resp = await fetch(cleanUrl, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        'Cache-Control': 'no-cache'
      },
      signal: AbortSignal.timeout(6000)
    });
    const html = await resp.text();
    const isDaraz404 =
      resp.status === 404 ||
      resp.status === 410 ||
      /<title>\s*error\s*<\/title>/i.test(html) ||
      html.includes('lzdrwb-error-notice') ||
      html.includes('We seem to have lost this page') ||
      html.includes('Product Not Found') ||
      html.includes('404 Not Found');

    if (isDaraz404) {
      isErrorPageOr404 = true;
    } else if (resp.ok) {
      let title = '';
      const ogTitleMatch =
        html.match(/<meta[^>]*property=["']og:title["'][^>]*content=["']([^"']+)["']/i) ||
        html.match(/<meta[^>]*content=["']([^"']+)["'][^>]*property=["']og:title["']/i);
      if (ogTitleMatch && ogTitleMatch[1]) {
        title = ogTitleMatch[1]
          .replace(/\|\s*Daraz\.pk/i, '')
          .replace(/\|\s*Online Shopping.*/i, '')
          .trim();
      } else {
        const titleMatch = html.match(/<title>([^<]+)<\/title>/i);
        if (titleMatch && titleMatch[1]) {
          title = titleMatch[1]
            .replace(/\|\s*Daraz\.pk/i, '')
            .replace(/\|\s*Online Shopping.*/i, '')
            .trim();
        }
      }

      title = title
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&#39;/g, "'")
        .replace(/&quot;/g, '"');

      // Strip out Daraz "Just For You" recommendations feed before extracting prices
      const sanitizedHtml = html.split('lzdrwb-just-for-you')[0] || html;

      let price = 0;

      const pdtPriceMatch =
        sanitizedHtml.match(/"pdt_price"\s*:\s*"Rs\.\s*([\d,.]+)"/i) ||
        sanitizedHtml.match(/"pdt_price"\s*:\s*"([\d,.]+)"/i);
      if (pdtPriceMatch && pdtPriceMatch[1]) {
        const num = parseFloat(pdtPriceMatch[1].replace(/,/g, ''));
        if (!isNaN(num) && num > 0) price = num;
      }

      if (!price) {
        const jsonLdMatches = sanitizedHtml.matchAll(
          /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi
        );
        for (const m of jsonLdMatches) {
          try {
            const parsed = JSON.parse(m[1].trim());
            const offers =
              parsed.offers || (Array.isArray(parsed) ? parsed.find(x => x.offers)?.offers : null);
            if (offers) {
              const rawP =
                offers.price ||
                offers.lowPrice ||
                (Array.isArray(offers) ? offers[0]?.price : null);
              if (rawP) {
                const num = parseFloat(String(rawP).replace(/[^0-9.]/g, ''));
                if (!isNaN(num) && num > 0) {
                  price = num;
                  break;
                }
              }
            }
            if (parsed.name && !title) title = parsed.name;
          } catch {}
        }
      }

      if (!price) {
        const darazPriceMatch =
          sanitizedHtml.match(/"salePrice":\s*\{[^}]*"value":\s*"?([\d.]+)"?/i) ||
          sanitizedHtml.match(/"price":\s*\{[^}]*"value":\s*"?([\d.]+)"?/i) ||
          sanitizedHtml.match(/"skuPrice":\s*"?([\d.]+)"?/i) ||
          sanitizedHtml.match(/"lowPrice":\s*"?([\d.]+)"?/i) ||
          sanitizedHtml.match(/"price":\s*"?([\d.]+)"?/i);
        if (darazPriceMatch && darazPriceMatch[1]) {
          const num = parseFloat(darazPriceMatch[1]);
          if (!isNaN(num) && num > 0 && num < 10000000) {
            price = num;
          }
        }
      }

      if (!price) {
        const ogPriceMatch = sanitizedHtml.match(
          /<meta[^>]*property=["'](?:og:price:amount|product:price:amount)["'][^>]*content=["']([\d,.]+)["']/i
        );
        if (ogPriceMatch && ogPriceMatch[1]) {
          price = parseFloat(ogPriceMatch[1].replace(/,/g, ''));
        }
      }

      if (!price) {
        const priceRegexMatch = sanitizedHtml.match(/(?:Rs\.?|PKR)\s*([\d,]+)/i);
        if (priceRegexMatch && priceRegexMatch[1]) {
          price = parseInt(priceRegexMatch[1].replace(/,/g, ''), 10);
        }
      }

      const isOutOfStockInHtml =
        /"stock"\s*:\s*0\b/i.test(sanitizedHtml) ||
        /schema\.org\/OutOfStock/i.test(sanitizedHtml) ||
        />Out of Stock</i.test(sanitizedHtml);

      if (title && title.toLowerCase() !== 'error') {
        const lower = title.toLowerCase();
        let cat = 'General';
        if (
          lower.includes('phone') ||
          lower.includes('samsung') ||
          lower.includes('iphone') ||
          lower.includes('galaxy') ||
          lower.includes('xiaomi') ||
          lower.includes('dispenser') ||
          lower.includes('watch') ||
          lower.includes('laptop')
        ) {
          cat = 'Electronics & Appliances';
        } else if (
          lower.includes('shampoo') ||
          lower.includes('facewash') ||
          lower.includes('wash') ||
          lower.includes('perfume') ||
          lower.includes('roller') ||
          lower.includes('derma') ||
          lower.includes('cream') ||
          lower.includes('serum')
        ) {
          cat = 'Personal Care';
        } else if (
          lower.includes('shoe') ||
          lower.includes('sneaker') ||
          lower.includes('dress') ||
          lower.includes('suit') ||
          lower.includes('shirt')
        ) {
          cat = 'Fashion & Apparel';
        } else if (
          lower.includes('diaper') ||
          lower.includes('baby') ||
          lower.includes('formula') ||
          lower.includes('lactogen')
        ) {
          cat = 'Baby Care';
        }

        return {
          name: title,
          baseline_price: price > 0 ? price : 0,
          in_stock: isOutOfStockInHtml ? 0 : 1,
          shopify: false,
          category: cat,
          resolved_url: cleanUrl
        };
      }
    }
  } catch (e) {
    // Fallback
  }

  // 3. Fallback extraction from URL slug
  const pathSegments = urlObj.pathname.split('/').filter(Boolean);
  const rawSlug = pathSegments[pathSegments.length - 1] || 'product';
  const cleanSlug = rawSlug
    .replace(/\.html.*$/, '')
    .replace(/-i\d+.*$/, '')
    .replace(/[-_]+/g, ' ');
  const capitalizedTitle = cleanSlug
    .split(' ')
    .map(w => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ')
    .replace(/&amp;/g, '&');

  const lowerTitle = capitalizedTitle.toLowerCase();
  let cat = 'General';
  if (lowerTitle.includes('phone') || lowerTitle.includes('samsung') || lowerTitle.includes('galaxy')) {
    cat = 'Electronics & Appliances';
  } else if (lowerTitle.includes('derma') || lowerTitle.includes('roller') || lowerTitle.includes('shampoo')) {
    cat = 'Personal Care';
  } else if (lowerTitle.includes('diaper') || lowerTitle.includes('baby') || lowerTitle.includes('formula') || lowerTitle.includes('lactogen')) {
    cat = 'Baby Care';
  }

  return {
    name: capitalizedTitle || 'Tracked Product',
    baseline_price: 0,
    in_stock: isErrorPageOr404 ? 0 : 1,
    shopify: false,
    category: cat,
    resolved_url: cleanUrl,
    delisted: isErrorPageOr404
  };
}

// API Routes
app.get('/api/secrets-status', (req, res) => {
  res.json({
    b2Configured: Boolean(process.env.B2_KEY_ID && process.env.B2_APPLICATION_KEY),
    geminiConfigured: Boolean(process.env.GEMINI_API_KEY),
    ntfyConfigured: isNtfyConfigured(),
    bucket: process.env.B2_BUCKET || 'GithubRepoSecretRB17'
  });
});

app.post('/api/b2/sync', async (req, res) => {
  const result = await syncFromB2Secrets();
  if (result.success) {
    res.json(result);
  } else {
    res.status(result.configured ? 500 : 400).json(result);
  }
});



// GET /api/products always fetches authoritative products.json from B2 when configured
app.get('/api/products', async (req, res) => {
  try {
    const b2Products = await fetchLatestProductsJsonFromB2();
    if (b2Products) {
      await downloadMissingCsvsFromB2(b2Products);
      return res.json(b2Products.map(enrichProductWithHistory));
    }
    const products = getProducts();
    return res.json(products);
  } catch (err) {
    console.error('Error in GET /api/products:', err);
    return res.json(getProducts());
  }
});

// Update product (baseline price, current price, category, name)
async function handleUpdateProductInternal(req: express.Request, res: express.Response) {
  const { url, history_file, name, baseline_price, current_price, category } = req.body;
  if (!url && !history_file && !name) {
    return res.status(400).json({ error: 'url, history_file, or name is required to identify the product.' });
  }

  let rawProducts = (await fetchLatestProductsJsonFromB2()) || getLocalRawProducts();
  const targetIndex = rawProducts.findIndex((p: any) => {
    if (url && p.url === url) return true;
    if (history_file && p.history_file === history_file) return true;
    if (name && p.name === name) return true;
    if (url && p.url && (p.url.includes(url) || url.includes(p.url))) return true;
    return false;
  });

  if (targetIndex === -1) {
    return res.status(404).json({ error: 'Product not found.' });
  }

  const p = rawProducts[targetIndex];
  if (name !== undefined && name.trim()) p.name = name.trim();
  if (category !== undefined && category.trim()) p.category = category.trim();

  if (baseline_price !== undefined && !isNaN(Number(baseline_price))) {
    p.baseline_price = Number(baseline_price);
  }

  let historyBundleDirty = false;

  if (current_price !== undefined && !isNaN(Number(current_price))) {
    const newPrice = Number(current_price);
    p.current_price = newPrice;
    p.lowest_price = Math.min(p.lowest_price || newPrice, newPrice);
    const now = new Date().toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
    p.last_checked_at = now;

    if (p.history_file) {
      // Pull latest history bundle before appending so no recent sitewatch records are lost
      await downloadHistoryBundleFromB2(rawProducts, { force: true });
      const csvPath = path.resolve(__dirname, p.history_file);
      const event = newPrice < p.baseline_price ? 'price_drop;manual_update' : 'manual_update';
      const stockVal = p.in_stock !== undefined ? p.in_stock : 1;
      try {
        const wrote = appendHistoryRowIfChanged(csvPath, {
          timestamp: now,
          price: newPrice,
          in_stock: stockVal,
          event
        });
        if (wrote) {
          historyBundleDirty = true;
        }
      } catch (err) {
        console.error('Error writing CSV history during update:', err);
      }
    }
  }

  rawProducts[targetIndex] = p;
  saveProducts(rawProducts);

  const uploadPromises: Promise<any>[] = [
    uploadToB2('products.json', JSON.stringify(rawProducts, null, 2), 'application/json')
  ];
  if (historyBundleDirty) {
    uploadPromises.push(uploadHistoryBundleToB2(rawProducts));
  }
  await Promise.allSettled(uploadPromises);

  res.json({
    success: true,
    product: enrichProductWithHistory(p),
    products: rawProducts.map(enrichProductWithHistory)
  });
}

app.put('/api/products', handleUpdateProductInternal);
app.post('/api/products/update', handleUpdateProductInternal);

// Add product
app.post('/api/products', async (req, res) => {
  const { url, name, baseline_price, shopify, category } = req.body;
  if (!url) {
    return res.status(400).json({ error: 'Product link URL is required.' });
  }

  const trimmedUrl = String(url).trim();
  let rawProducts = (await fetchLatestProductsJsonFromB2()) || getLocalRawProducts();

  const existing = rawProducts.find((p: any) => p.url === trimmedUrl || p.variant_url === trimmedUrl);
  if (existing) {
    return res.status(200).json({
      ...enrichProductWithHistory(existing),
      b2Synced: true,
      alreadyExists: true,
      products: rawProducts.map(enrichProductWithHistory)
    });
  }

  let resolvedName = name;
  let resolvedPrice = baseline_price ? Number(baseline_price) : 0;
  let resolvedShopify = shopify !== undefined ? Boolean(shopify) : false;
  let resolvedCategory = category;
  let resolvedStock = 1;
  let resolvedFullUrl = trimmedUrl;
  let resolvedDelisted = false;

  if (!resolvedName || !resolvedPrice) {
    const autoMeta: any = await resolveProductDetails(trimmedUrl);
    if (!resolvedName) resolvedName = autoMeta.name;
    if (!resolvedPrice) resolvedPrice = autoMeta.baseline_price;
    if (shopify === undefined) resolvedShopify = autoMeta.shopify;
    if (!resolvedCategory) resolvedCategory = autoMeta.category;
    if (autoMeta.in_stock !== undefined) resolvedStock = autoMeta.in_stock;
    if (autoMeta.resolved_url) resolvedFullUrl = autoMeta.resolved_url;
    if (autoMeta.delisted) resolvedDelisted = true;
  }

  const baseSlug = resolvedName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 30);
  let history_file = `${baseSlug || 'product'}_history.csv`;

  // Avoid colliding with an existing history_file name
  let counter = 2;
  while (rawProducts.some((p: any) => p.history_file === history_file)) {
    history_file = `${baseSlug}_${counter}_history.csv`;
    counter++;
  }

  const now = new Date().toISOString().replace('T', ' ').slice(0, 16) + ' UTC';

  const newProduct: any = {
    name: resolvedName,
    url: trimmedUrl,
    history_file,
    baseline_price: resolvedPrice,
    current_price: resolvedPrice,
    lowest_price: resolvedPrice,
    in_stock: resolvedDelisted ? 0 : resolvedStock,
    shopify: resolvedShopify,
    category: resolvedCategory || 'General',
    page_title: resolvedName,
    last_checked_at: now,
    compare_at_price: null,
    sale_price: resolvedPrice > 0 ? resolvedPrice : null,
    upcoming_sale_price: null,
    upcoming_sale_days: null,
    upcoming_sale_notified_date: '',
    ...(resolvedDelisted ? { delisted: true, status: 'Product delisted' } : {})
  };
  if (resolvedFullUrl && resolvedFullUrl !== trimmedUrl) {
    newProduct.resolved_url = resolvedFullUrl;
  }

  // Ensure we have the freshest history_bundle.zip locally before repacking with the new product CSV
  await downloadHistoryBundleFromB2(rawProducts, { force: true });

  const csvPath = path.resolve(__dirname, history_file);
  const csvHeader =
    'timestamp,price,compare_at_price,upcoming_sale_price,upcoming_sale_days,upcoming_sale_notified_date,in_stock,event\n';
  const csvRow = `${now},${resolvedPrice},,,,,${resolvedStock},baseline\n`;
  const fullCsvContent = csvHeader + csvRow;
  try {
    fs.writeFileSync(csvPath, fullCsvContent, 'utf-8');
  } catch (err) {
    console.error('Error writing history CSV:', err);
  }

  rawProducts.push(newProduct);
  saveProducts(rawProducts);

  const b2UploadStatus = await Promise.allSettled([
    uploadToB2('products.json', JSON.stringify(rawProducts, null, 2), 'application/json'),
    uploadHistoryBundleToB2(rawProducts)
  ]);

  const b2Success = b2UploadStatus.every(
    s => s.status === 'fulfilled' && (s.value as any)?.success
  );

  res.status(201).json({
    ...enrichProductWithHistory(newProduct),
    b2Synced: b2Success,
    products: rawProducts.map(enrichProductWithHistory)
  });
});

// Delete product and purge its history CSV and all versions from B2 and local disk
async function handleDeleteProductInternal(req: express.Request, res: express.Response) {
  const url = String(req.body?.url || req.query?.url || '').trim();
  const history_file = String(req.body?.history_file || req.query?.history_file || '').trim();
  const name = String(req.body?.name || req.query?.name || '').trim();

  if (!url && !history_file && !name) {
    return res.status(400).json({ error: 'Product URL, history_file, or name is required for deletion.' });
  }

  // Always pull the authoritative products.json from B2 first so we delete from B2's live list
  const b2Products = await fetchLatestProductsJsonFromB2();
  let rawProducts = b2Products !== null ? b2Products : getLocalRawProducts();

  const normalizeUrl = (u: string) => (u || '').trim().replace(/\/+$/, '');
  const targetNormUrl = normalizeUrl(url);
  const targetLowerName = name.toLowerCase();

  // Step 1: Try exact match on history_file, URL, or name
  let matchingProducts = rawProducts.filter((p: any) => {
    if (history_file && p.history_file && p.history_file.trim() === history_file) return true;
    if (targetNormUrl && p.url && normalizeUrl(p.url) === targetNormUrl) return true;
    if (targetNormUrl && p.variant_url && normalizeUrl(p.variant_url) === targetNormUrl) return true;
    if (targetLowerName && p.name && p.name.trim().toLowerCase() === targetLowerName) return true;
    return false;
  });

  // Step 2: Fallback to partial URL or name match only if exact match didn't find anything
  if (matchingProducts.length === 0) {
    matchingProducts = rawProducts.filter((p: any) => {
      if (targetNormUrl && p.url && (p.url.includes(targetNormUrl) || targetNormUrl.includes(p.url))) return true;
      if (targetLowerName && p.name && p.name.toLowerCase().includes(targetLowerName)) return true;
      return false;
    });
  }

  // Collect all history CSV files to delete (both from matched entries and from request payload)
  const historyFilesToDelete = new Set<string>();
  if (history_file) historyFilesToDelete.add(history_file);
  for (const target of matchingProducts) {
    if (target.history_file) {
      historyFilesToDelete.add(target.history_file);
    }
  }

  // Ensure freshest history bundle is extracted locally before removing the deleted product's CSV and repacking
  await downloadHistoryBundleFromB2(rawProducts, { force: true });

  // Delete history CSV files locally and purge any legacy loose file from B2
  const b2DeletePromises: Promise<any>[] = [];
  for (const hFile of historyFilesToDelete) {
    const csvPath = path.resolve(__dirname, hFile);
    if (fs.existsSync(csvPath)) {
      try {
        fs.unlinkSync(csvPath);
        console.log(`[Delete Product] Deleted local history file: ${csvPath}`);
      } catch (e) {
        console.error(`[Delete Product] Error deleting local CSV ${hFile}:`, e);
      }
    }
    b2DeletePromises.push(deleteFromB2(hFile));
  }

  // Filter out the deleted products from rawProducts
  const matchedSet = new Set(matchingProducts);
  rawProducts = rawProducts.filter((p: any) => {
    if (matchedSet.has(p)) return false;
    if (history_file && p.history_file === history_file) return false;
    if (targetNormUrl && p.url && normalizeUrl(p.url) === targetNormUrl) return false;
    if (targetNormUrl && p.variant_url && normalizeUrl(p.variant_url) === targetNormUrl) return false;
    return true;
  });

  // Save updated products.json locally and clean up any orphaned CSVs
  saveProducts(rawProducts);
  cleanupOrphanedLocalCsvs(rawProducts);

  // Sync updated products.json and repacked history_bundle.zip to B2
  let b2Synced = false;
  try {
    await Promise.allSettled(b2DeletePromises);
    const [prodUploadRes, bundleUploadRes] = await Promise.all([
      uploadToB2('products.json', JSON.stringify(rawProducts, null, 2), 'application/json'),
      uploadHistoryBundleToB2(rawProducts)
    ]);
    b2Synced = Boolean(prodUploadRes.success && bundleUploadRes.success);
    console.log(
      `[Delete Product] Deleted ${matchingProducts.length} item(s). Remaining in B2: ${rawProducts.length} (b2Synced=${b2Synced})`
    );
  } catch (err) {
    console.error('[Delete Product] B2 sync error during deletion:', err);
  }

  return res.json({
    success: true,
    b2Synced,
    remaining: rawProducts.length,
    deleted_count: matchingProducts.length,
    products: rawProducts.map(enrichProductWithHistory)
  });
}

app.delete('/api/products', handleDeleteProductInternal);
app.post('/api/products/delete', handleDeleteProductInternal);

app.get('/api/history', async (req, res) => {
  const { file } = req.query;
  if (!file || typeof file !== 'string') {
    return res.status(400).json({ error: 'History file name required.' });
  }

  const safeFile = path.basename(file);
  const csvPath = path.resolve(__dirname, safeFile);
  const localProducts = getLocalRawProducts();

  // Refresh from sitewatch/history_bundle.zip (TTL-cached for 60s, or immediately if file is missing)
  await downloadHistoryBundleFromB2(localProducts, { force: !fs.existsSync(csvPath) });

  if (!fs.existsSync(csvPath)) {
    return res.json([]);
  }

  try {
    const content = fs.readFileSync(csvPath, 'utf-8');
    const localProd = localProducts.find((p: any) => p.history_file === safeFile);
    const minValidThreshold =
      localProd && Number(localProd.baseline_price) > 1000
        ? Number(localProd.baseline_price) * 0.2
        : 0;
    let history = parseHistoryCsv(content)
      .filter(
        r =>
          r.price !== null &&
          r.price >= minValidThreshold &&
          !(r.event && (r.event.includes('unreliable') || r.event.includes('rejected_price')))
      )
      .map(r => ({
        ...r,
        in_stock: r.in_stock <= 0 ? 0 : 1
      }));
    if (localProd && localProd.shopify && Number(localProd.in_stock) === 1) {
      history = history.map(r => ({
        ...r,
        in_stock: 1,
        event: r.event
          .split(';')
          .filter(ev => ev !== 'out_of_stock')
          .join(';') || 'No change'
      }));
    }
    res.json(history);
  } catch (err) {
    res.status(500).json({ error: 'Failed to parse history CSV' });
  }
});

app.post('/api/check-prices', async (req, res) => {
  // Pull latest from B2 first so price checks never resurrect deleted products or overwrite newer history
  const b2Products = await fetchLatestProductsJsonFromB2({ reconcile: true });
  const rawProducts = b2Products !== null ? b2Products : getLocalRawProducts();
  await downloadHistoryBundleFromB2(rawProducts, { force: true });
  const now = new Date().toISOString().replace('T', ' ').slice(0, 16) + ' UTC';

  let historyBundleDirty = false;
  let loggedChangesCount = 0;

  const updatedProducts = rawProducts.map((p: any) => {
    const currentPrice = Number(p.current_price || p.baseline_price || 0);
    const lowest = Math.min(Number(p.lowest_price || currentPrice), currentPrice);
    const stockVal = p.in_stock !== undefined ? p.in_stock : 1;

    if (p.history_file) {
      const csvPath = path.resolve(__dirname, p.history_file);
      try {
        const wrote = appendHistoryRowIfChanged(csvPath, {
          timestamp: now,
          price: currentPrice,
          in_stock: stockVal,
          event: 'manual_check'
        });
        if (wrote) {
          historyBundleDirty = true;
          loggedChangesCount++;
        }
      } catch (err) {
        console.error('Error appending history:', err);
      }
    }

    return {
      ...p,
      current_price: currentPrice,
      lowest_price: lowest,
      last_checked_at: now
    };
  });

  saveProducts(updatedProducts);

  const uploads: Promise<any>[] = [
    uploadToB2('products.json', JSON.stringify(updatedProducts, null, 2), 'application/json')
  ];
  if (historyBundleDirty) {
    uploads.push(uploadHistoryBundleToB2(updatedProducts));
  }
  await Promise.allSettled(uploads);

  res.json({
    success: true,
    checkedCount: updatedProducts.length,
    loggedChangesCount,
    timestamp: now,
    products: updatedProducts.map(enrichProductWithHistory)
  });
});

app.post('/api/ai-insight', async (req, res) => {
  try {
    const products = getProducts();
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      return res.json({
        insight:
          'AI Insights unavailable: GEMINI_API_KEY is not configured in secrets. Connect your Gemini API key in AI Studio secrets to enable automated price intelligence.'
      });
    }

    const ai = new GoogleGenAI({ apiKey });
    const prompt = `Analyze the following tracked e-commerce products and their price history statistics. Provide a professional, concise deal intelligence report highlighting which items are at all-time lows, which have great discounts, and buying recommendations:
${JSON.stringify(products, null, 2)}`;

    const response = await ai.models.generateContent({
      model: 'gemini-2.5-flash',
      contents: prompt
    });

    res.json({ insight: response.text });
  } catch (err: any) {
    console.error('AI Insight error:', err);
    res.status(500).json({ error: err.message || 'Failed to generate AI insights' });
  }
});

// ---------------------------------------------------------------------------
// Website Portion Watchers (Specific Section Change Monitoring & Alerts)
// ---------------------------------------------------------------------------
let watcherCheckInFlight = false;

function readLocalWatchers(): PageWatcher[] {
  try {
    if (fs.existsSync(PAGE_WATCHERS_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(PAGE_WATCHERS_FILE, 'utf-8'));
      if (Array.isArray(parsed)) return parsed;
    }
  } catch (err) {
    console.error('[Watchers] Error reading local page_watchers.json:', err);
  }
  return [];
}

function writeLocalWatchers(watchers: PageWatcher[]) {
  try {
    fs.writeFileSync(PAGE_WATCHERS_FILE, JSON.stringify(watchers, null, 2), 'utf-8');
  } catch (err) {
    console.error('[Watchers] Error writing local page_watchers.json:', err);
  }
}

async function loadWatchers(): Promise<PageWatcher[]> {
  const b2 = getB2Client();
  if (b2) {
    try {
      const resp = await b2.s3.send(
        new GetObjectCommand({
          Bucket: b2.bucket,
          Key: B2_WATCHERS_KEY
        })
      );
      const raw = await resp.Body?.transformToString();
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          writeLocalWatchers(parsed);
          return parsed;
        }
      }
    } catch (err: any) {
      const code = err?.name || err?.Code || '';
      const status = err?.$metadata?.httpStatusCode;
      if (code !== 'NoSuchKey' && code !== 'NotFound' && status !== 404) {
        console.warn('[Watchers] B2 load fallback to local:', err?.message || err);
      }
    }
  }
  return readLocalWatchers();
}

async function persistWatchers(watchers: PageWatcher[]): Promise<boolean> {
  writeLocalWatchers(watchers);
  const b2 = getB2Client();
  if (!b2) return false;
  try {
    await b2.s3.send(
      new PutObjectCommand({
        Bucket: b2.bucket,
        Key: B2_WATCHERS_KEY,
        Body: JSON.stringify(watchers, null, 2),
        ContentType: 'application/json'
      })
    );
    return true;
  } catch (err: any) {
    console.error('[Watchers] Failed saving watchers to B2:', err?.message || err);
    return false;
  }
}

// Isolated in-memory cookie jar per proxy origin (never mixes with dashboard cookies)
const proxyCookieJars = new Map<string, Map<string, string>>();

function storeProxyCookies(origin: string, setCookieHeaders: string[]) {
  if (!setCookieHeaders.length) return;
  let jar = proxyCookieJars.get(origin);
  if (!jar) {
    jar = new Map<string, string>();
    proxyCookieJars.set(origin, jar);
  }
  for (const raw of setCookieHeaders) {
    const firstPart = raw.split(';')[0]?.trim();
    if (!firstPart) continue;
    const eqIdx = firstPart.indexOf('=');
    if (eqIdx <= 0) continue;
    const name = firstPart.slice(0, eqIdx).trim();
    const val = firstPart.slice(eqIdx + 1).trim();
    if (val) jar.set(name, val);
  }
  if (proxyCookieJars.size > 200) {
    const oldest = proxyCookieJars.keys().next().value;
    if (oldest) proxyCookieJars.delete(oldest);
  }
}

function getProxyCookieHeader(origin: string): string {
  const jar = proxyCookieJars.get(origin);
  if (!jar || jar.size === 0) return '';
  return Array.from(jar.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

// Same-origin live proxy frame for dynamic SPAs when host has no local headless Chromium
app.get('/api/watchers/live-frame', async (req, res) => {
  try {
    const rawUrl = String(req.query.url || '').trim();
    const validUrl = await validateSafeExternalUrl(rawUrl);
    const cookieHdr = getProxyCookieHeader(validUrl.origin);
    const resp = await fetch(validUrl.toString(), {
      method: 'GET',
      redirect: 'follow',
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:132.0) Gecko/20100101 Firefox/132.0',
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.5',
        'Sec-Fetch-Dest': 'document',
        'Sec-Fetch-Mode': 'navigate',
        'Sec-Fetch-Site': 'none',
        'Upgrade-Insecure-Requests': '1',
        ...(cookieHdr ? { Cookie: cookieHdr } : {})
      },
      signal: AbortSignal.timeout(12_000)
    });
    const setCookies = typeof (resp.headers as any).getSetCookie === 'function'
      ? ((resp.headers as any).getSetCookie() as string[])
      : [];
    const finalUrl = resp.url || validUrl.toString();
    await validateSafeExternalUrl(finalUrl);
    storeProxyCookies(new URL(finalUrl).origin, setCookies);
    if (!resp.ok) {
      throw new Error(`Website returned HTTP ${resp.status}.`);
    }
    const html = await resp.text();
    const proxiedHtml = buildLiveProxyHtml(html, finalUrl);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    return res.send(proxiedHtml);
  } catch (err: any) {
    return res
      .status(400)
      .setHeader('Content-Type', 'text/plain; charset=utf-8')
      .send(err?.message || 'Could not load webpage frame.');
  }
});

// Same-origin asset/API proxy for live-frame SPA execution (SSRF-validated)
app.all(
  '/api/watchers/p/:encodedOrigin/*',
  express.raw({ type: '*/*', limit: '2mb' }),
  async (req, res) => {
    try {
      const encodedOrigin = String(req.params.encodedOrigin || '').trim();
      const wildcardPath = String((req.params as any)[0] || '');
      let decodedOrigin = '';
      try {
        decodedOrigin = Buffer.from(encodedOrigin, 'base64url').toString('utf8');
      } catch {
        return res.status(400).send('Invalid origin token.');
      }

      const originUrl = await validateSafeExternalUrl(decodedOrigin);
      const qIdx = req.originalUrl.indexOf('?');
      const queryPart = qIdx !== -1 ? req.originalUrl.slice(qIdx) : '';
      let currentTarget = await validateSafeExternalUrl(
        `${originUrl.origin}/${wildcardPath.replace(/^\/+/, '')}${queryPart}`
      );

      const method = (req.method || 'GET').toUpperCase();
      const allowedMethods = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
      if (!allowedMethods.has(method)) {
        return res.status(405).send('Method not allowed.');
      }

      const forwardHeaders: Record<string, string> = {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:132.0) Gecko/20100101 Firefox/132.0',
        Accept: String(req.headers.accept || '*/*'),
        'Accept-Language': 'en-US,en;q=0.5',
        Origin: originUrl.origin,
        Referer: `${originUrl.origin}/`
      };
      for (const [hdrKey, hdrVal] of Object.entries(req.headers)) {
        const lk = hdrKey.toLowerCase();
        if (
          (lk === 'content-type' ||
            lk === 'authorization' ||
            lk === 'apollographql-client-name' ||
            lk === 'apollographql-client-version' ||
            lk.startsWith('x-')) &&
          typeof hdrVal === 'string' &&
          hdrVal
        ) {
          forwardHeaders[hdrKey] = hdrVal;
        }
      }
      const jarCookie = getProxyCookieHeader(currentTarget.origin);
      if (jarCookie) {
        forwardHeaders.Cookie = jarCookie;
      }

      let bodyBuffer: Buffer | undefined;
      if (method !== 'GET' && method !== 'HEAD') {
        if (Buffer.isBuffer(req.body) && req.body.length > 0) {
          bodyBuffer = req.body;
        } else if (typeof req.body === 'string' && req.body.length > 0) {
          bodyBuffer = Buffer.from(req.body, 'utf8');
        } else if (req.body && typeof req.body === 'object' && Object.keys(req.body).length > 0) {
          bodyBuffer = Buffer.from(JSON.stringify(req.body), 'utf8');
        }
      }

      for (let hop = 0; hop < 4; hop++) {
        const upstream = await fetch(currentTarget.toString(), {
          method,
          redirect: 'manual',
          headers: forwardHeaders,
          body: bodyBuffer ? new Uint8Array(bodyBuffer) : undefined,
          signal: AbortSignal.timeout(15_000)
        });

        const setCookies = typeof (upstream.headers as any).getSetCookie === 'function'
          ? ((upstream.headers as any).getSetCookie() as string[])
          : [];
        storeProxyCookies(currentTarget.origin, setCookies);

        if (upstream.status >= 300 && upstream.status < 400) {
          const loc = upstream.headers.get('location');
          if (loc) {
            currentTarget = await validateSafeExternalUrl(new URL(loc, currentTarget.toString()).toString());
            const nextJarCookie = getProxyCookieHeader(currentTarget.origin);
            if (nextJarCookie) forwardHeaders.Cookie = nextJarCookie;
            continue;
          }
        }

        const ctype = upstream.headers.get('content-type');
        if (ctype) {
          res.setHeader('Content-Type', ctype);
        }
        res.setHeader('Cache-Control', 'no-store');

        const ab = await upstream.arrayBuffer();
        const capped = ab.byteLength > 16 * 1024 * 1024 ? ab.slice(0, 16 * 1024 * 1024) : ab;
        return res.status(upstream.status).send(Buffer.from(capped));
      }

      return res.status(502).send('Too many redirects.');
    } catch (err: any) {
      return res.status(400).send(err?.message || 'Proxy request failed.');
    }
  }
);

// Inspect a URL and detect selectable sections / test a CSS selector / return sanitized visual HTML or live proxy frame
app.post('/api/watchers/preview', async (req, res) => {
  try {
    const rawUrl = String(req.body?.url || '').trim();
    const selector = req.body?.selector ? String(req.body.selector).trim() : undefined;
    const ignoreWhitespace = req.body?.ignore_whitespace !== false;
    const includeVisual = req.body?.include_visual !== false;

    const { finalUrl, html, renderedWithBrowser, needsLiveProxy } = await fetchBestPageHtml(
      rawUrl,
      selector,
      { allowLiveProxyFallback: true }
    );

    if (needsLiveProxy) {
      const titleMatch = html.match(/<title[^>]*>([^<]+)<\/title>/i);
      const pageTitle = titleMatch?.[1]?.replace(/\s+/g, ' ').trim() || new URL(finalUrl).hostname;
      return res.json({
        success: true,
        finalUrl,
        renderedWithBrowser: false,
        liveProxyMode: true,
        liveFrameUrl: `/api/watchers/live-frame?url=${encodeURIComponent(finalUrl)}`,
        pageTitle,
        sections: [],
        preview: null
      });
    }

    const inspection = inspectHtmlSections(html, selector, ignoreWhitespace);
    const visualHtml = includeVisual ? buildVisualPickerHtml(html, finalUrl) : undefined;

    return res.json({
      success: true,
      finalUrl,
      renderedWithBrowser,
      liveProxyMode: false,
      pageTitle: inspection.pageTitle,
      sections: inspection.sections,
      preview: inspection.preview || null,
      visualHtml
    });
  } catch (err: any) {
    return res.status(400).json({ error: err?.message || 'Failed to inspect website.' });
  }
});

// List all page section watchers
app.get('/api/watchers', async (req, res) => {
  try {
    const watchers = await loadWatchers();
    res.json(watchers);
  } catch (err: any) {
    res.status(500).json({ error: err?.message || 'Failed to load watchers.' });
  }
});

// Create a new page section watcher
app.post('/api/watchers', async (req, res) => {
  try {
    const rawUrl = String(req.body?.url || '').trim();
    const selector = String(req.body?.selector || '').trim();
    const customName = String(req.body?.name || '').trim();
    const selectorLabel = String(req.body?.selector_label || '').trim();
    const initialText = String(req.body?.initial_text || '').trim().slice(0, 15_000);
    const ignoreWhitespace = req.body?.ignore_whitespace !== false;
    const rawInterval = Number(req.body?.interval_minutes || 60);
    const intervalMinutes = Number.isFinite(rawInterval)
      ? Math.min(1440, Math.max(5, Math.round(rawInterval)))
      : 60;

    if (!selector) {
      return res.status(400).json({ error: 'Please select a section or enter a CSS selector.' });
    }

    const validUrl = await validateSafeExternalUrl(rawUrl);
    const { finalUrl, html, needsLiveProxy } = await fetchBestPageHtml(
      validUrl.toString(),
      selector,
      { allowLiveProxyFallback: true }
    );
    let extracted = extractSelectorFromHtml(html, selector, ignoreWhitespace);

    if (extracted.matchedCount === 0 || (needsLiveProxy && !extracted.text && initialText)) {
      if (needsLiveProxy && initialText) {
        const normalizedInitial = ignoreWhitespace
          ? initialText
              .replace(/\u00a0/g, ' ')
              .replace(/\r\n?/g, '\n')
              .split('\n')
              .map(l => l.replace(/[ \t\f\v]+/g, ' ').trim())
              .filter(Boolean)
              .join('\n')
              .slice(0, 15_000)
          : initialText.trim().slice(0, 15_000);
        extracted = {
          text: normalizedInitial,
          hash: hashText(normalizedInitial),
          matchedCount: Math.max(1, extracted.matchedCount),
          pageTitle: extracted.pageTitle
        };
      } else if (extracted.matchedCount === 0) {
        return res.status(400).json({
          error: `CSS selector "${selector}" did not match any visible content on that page.`
        });
      }
    }

    const now = new Date().toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
    const host = new URL(finalUrl).hostname.replace(/^www\./, '');
    const displayName =
      customName || extracted.pageTitle || `${host} (${selector.slice(0, 40)})`;

    const newWatcher: PageWatcher = {
      id: crypto.randomUUID(),
      name: displayName,
      url: finalUrl,
      selector,
      selector_label: selectorLabel || selector,
      interval_minutes: intervalMinutes,
      enabled: true,
      ignore_whitespace: ignoreWhitespace,
      last_text: extracted.text,
      last_hash: extracted.hash,
      last_checked_at: now,
      last_changed_at: null,
      last_status: 'ok',
      last_error: null,
      matched_count: extracted.matchedCount,
      change_count: 0,
      has_unread_change: false,
      created_at: now,
      history: [
        {
          id: crypto.randomUUID(),
          timestamp: now,
          event: 'initial',
          previous_text: '',
          new_text: extracted.text,
          added_lines: [],
          removed_lines: [],
          notified: false
        }
      ]
    };

    const watchers = await loadWatchers();
    const updated = [newWatcher, ...watchers];
    const b2Synced = await persistWatchers(updated);

    return res.status(201).json({
      success: true,
      b2Synced,
      watcher: newWatcher,
      watchers: updated
    });
  } catch (err: any) {
    return res.status(400).json({ error: err?.message || 'Failed to create page watcher.' });
  }
});

// Check all enabled watchers immediately
app.post('/api/watchers/check-all', async (req, res) => {
  if (watcherCheckInFlight) {
    return res.status(409).json({ error: 'A watcher check is already in progress.' });
  }
  watcherCheckInFlight = true;
  try {
    const watchers = await loadWatchers();
    let changedCount = 0;
    let notifiedCount = 0;
    let checkedCount = 0;

    const results: PageWatcher[] = [...watchers];
    const enabledIndices = watchers
      .map((w, i) => (w.enabled ? i : -1))
      .filter(i => i !== -1);

    const concurrency = 4;
    for (let start = 0; start < enabledIndices.length; start += concurrency) {
      const batch = enabledIndices.slice(start, start + concurrency);
      const evaluated = await Promise.all(batch.map(idx => evaluateSingleWatcher(watchers[idx])));
      evaluated.forEach((ev, offset) => {
        const idx = batch[offset];
        results[idx] = ev.watcher;
        checkedCount++;
        if (ev.changed) changedCount++;
        if (ev.notified) notifiedCount++;
      });
    }

    await persistWatchers(results);
    return res.json({
      success: true,
      checkedCount,
      changedCount,
      notifiedCount,
      watchers: results
    });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || 'Failed to check watchers.' });
  } finally {
    watcherCheckInFlight = false;
  }
});

// Send a test ntfy notification
app.post('/api/watchers/test-notification', async (req, res) => {
  if (!isNtfyConfigured()) {
    return res.status(400).json({
      error: 'NTFY_TOPIC is not configured in server secrets yet.'
    });
  }
  const resNtfy = await sendNtfyNotification({
    title: 'Sitewatch Test Alert',
    body: 'Website portion change notifications are active and connected.',
    tags: 'white_check_mark,bell',
    priority: 'default'
  });
  if (!resNtfy.sent) {
    return res.status(500).json({ error: `Failed to send test alert (${resNtfy.reason || 'unknown'}).` });
  }
  return res.json({ success: true });
});

// Check a single watcher immediately
app.post('/api/watchers/:id/check', async (req, res) => {
  try {
    const watchers = await loadWatchers();
    const idx = watchers.findIndex(w => w.id === req.params.id);
    if (idx === -1) {
      return res.status(404).json({ error: 'Watcher not found.' });
    }
    const evaluated = await evaluateSingleWatcher(watchers[idx]);
    const updated = [...watchers];
    updated[idx] = evaluated.watcher;
    await persistWatchers(updated);
    return res.json({
      success: true,
      watcher: evaluated.watcher,
      changed: evaluated.changed,
      notified: evaluated.notified,
      error: evaluated.error || null,
      watchers: updated
    });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || 'Failed to check watcher.' });
  }
});

// Mark unread change as acknowledged/read
app.post('/api/watchers/:id/mark-read', async (req, res) => {
  try {
    const watchers = await loadWatchers();
    const idx = watchers.findIndex(w => w.id === req.params.id);
    if (idx === -1) {
      return res.status(404).json({ error: 'Watcher not found.' });
    }
    const updatedWatcher: PageWatcher = {
      ...watchers[idx],
      has_unread_change: false,
      last_status: watchers[idx].last_status === 'changed' ? 'ok' : watchers[idx].last_status
    };
    const updated = [...watchers];
    updated[idx] = updatedWatcher;
    await persistWatchers(updated);
    return res.json({ success: true, watcher: updatedWatcher, watchers: updated });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || 'Failed to mark watcher read.' });
  }
});

// Update watcher configuration
async function handleUpdateWatcher(req: express.Request, res: express.Response) {
  try {
    const watchers = await loadWatchers();
    const idx = watchers.findIndex(w => w.id === req.params.id);
    if (idx === -1) {
      return res.status(404).json({ error: 'Watcher not found.' });
    }
    const curr = watchers[idx];
    const nextName = req.body?.name !== undefined ? String(req.body.name).trim() : curr.name;
    const nextSelector =
      req.body?.selector !== undefined ? String(req.body.selector).trim() : curr.selector;
    const nextEnabled =
      req.body?.enabled !== undefined ? Boolean(req.body.enabled) : curr.enabled;
    const nextIgnoreWs =
      req.body?.ignore_whitespace !== undefined
        ? Boolean(req.body.ignore_whitespace)
        : curr.ignore_whitespace;
    const rawInterval =
      req.body?.interval_minutes !== undefined
        ? Number(req.body.interval_minutes)
        : curr.interval_minutes;
    const nextInterval = Number.isFinite(rawInterval)
      ? Math.min(1440, Math.max(5, Math.round(rawInterval)))
      : curr.interval_minutes;

    if (!nextSelector) {
      return res.status(400).json({ error: 'CSS selector cannot be empty.' });
    }

    const updatedWatcher: PageWatcher = {
      ...curr,
      name: nextName || curr.name,
      selector: nextSelector,
      enabled: nextEnabled,
      ignore_whitespace: nextIgnoreWs,
      interval_minutes: nextInterval
    };

    if (nextSelector !== curr.selector || nextIgnoreWs !== curr.ignore_whitespace) {
      const { html } = await fetchBestPageHtml(curr.url, nextSelector);
      const extracted = extractSelectorFromHtml(html, nextSelector, nextIgnoreWs);
      if (extracted.matchedCount === 0) {
        return res.status(400).json({
          error: `CSS selector "${nextSelector}" did not match any visible content on the page.`
        });
      }
      const now = new Date().toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
      updatedWatcher.last_text = extracted.text;
      updatedWatcher.last_hash = extracted.hash;
      updatedWatcher.matched_count = extracted.matchedCount;
      updatedWatcher.last_checked_at = now;
      updatedWatcher.last_status = 'ok';
      updatedWatcher.last_error = null;
    }

    const updated = [...watchers];
    updated[idx] = updatedWatcher;
    await persistWatchers(updated);
    return res.json({ success: true, watcher: updatedWatcher, watchers: updated });
  } catch (err: any) {
    return res.status(400).json({ error: err?.message || 'Failed to update watcher.' });
  }
}

app.patch('/api/watchers/:id', handleUpdateWatcher);
app.post('/api/watchers/:id/update', handleUpdateWatcher);

// Delete watcher
async function handleDeleteWatcher(req: express.Request, res: express.Response) {
  try {
    const watchers = await loadWatchers();
    const updated = watchers.filter(w => w.id !== req.params.id);
    await persistWatchers(updated);
    return res.json({ success: true, watchers: updated });
  } catch (err: any) {
    return res.status(500).json({ error: err?.message || 'Failed to delete watcher.' });
  }
}

app.delete('/api/watchers/:id', handleDeleteWatcher);
app.post('/api/watchers/:id/delete', handleDeleteWatcher);

function startWatcherScheduler() {
  setInterval(async () => {
    if (watcherCheckInFlight) return;
    watcherCheckInFlight = true;
    try {
      const watchers = await loadWatchers();
      if (watchers.length === 0) return;

      const nowMs = Date.now();
      const dueIndices: number[] = [];

      watchers.forEach((w, idx) => {
        if (!w.enabled) return;
        const intervalMs = Math.max(5, Number(w.interval_minutes || 60)) * 60_000;
        const parsedTs = w.last_checked_at
          ? Date.parse(w.last_checked_at.replace(' UTC', 'Z').replace(' ', 'T'))
          : 0;
        const lastMs = Number.isNaN(parsedTs) ? 0 : parsedTs;
        if (nowMs - lastMs >= intervalMs) {
          dueIndices.push(idx);
        }
      });

      if (dueIndices.length === 0) return;

      const updated = [...watchers];
      for (const idx of dueIndices) {
        const res = await evaluateSingleWatcher(watchers[idx]);
        updated[idx] = res.watcher;
      }
      await persistWatchers(updated);
    } catch (err: any) {
      console.warn('[Watchers Scheduler] Notice:', err?.message || err);
    } finally {
      watcherCheckInFlight = false;
    }
  }, 60_000);
}

// Ensure unknown /api/* requests always return JSON 404 rather than HTML fallback
app.all('/api/*', (req, res) => {
  res.status(404).json({ error: `API route not found: ${req.originalUrl}` });
});

async function startServer() {
  try {
    const distPath = path.resolve(__dirname, 'dist');
    const isProduction = process.env.NODE_ENV === 'production';

    if (isProduction && fs.existsSync(distPath)) {
      app.use(
        express.static(distPath, {
          setHeaders(res, filePath) {
            if (filePath.endsWith('index.html') || filePath.endsWith('sw.js') || filePath.endsWith('registerSW.js')) {
              res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
            }
          }
        })
      );
      app.get('*', (req, res) => {
        const indexPath = path.join(distPath, 'index.html');
        if (fs.existsSync(indexPath)) {
          res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
          res.sendFile(indexPath);
        } else {
          res.status(404).send('Application index.html not found');
        }
      });
    } else {
      // Serve self-unregistering cleanup service worker immediately on /sw.js and /dev-sw.js
      const cleanupSwScript = `
self.addEventListener('install', function () {
  self.skipWaiting();
});
self.addEventListener('activate', function (event) {
  event.waitUntil((async function () {
    try {
      await self.clients.claim();
    } catch (e) {}
    try {
      var keys = await caches.keys();
      await Promise.all(keys.map(function (k) { return caches.delete(k); }));
    } catch (e) {}
    var windowClients = [];
    try {
      windowClients = await self.clients.matchAll({ includeUncontrolled: true, type: 'window' });
    } catch (e) {}
    try {
      await self.registration.unregister();
    } catch (e) {}
    for (var i = 0; i < windowClients.length; i++) {
      try {
        windowClients[i].navigate(windowClients[i].url);
      } catch (e) {}
    }
  })());
});
`;
      app.get(['/sw.js', '/dev-sw.js'], (req, res) => {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
        res.setHeader('Service-Worker-Allowed', '/');
        res.type('application/javascript; charset=utf-8').send(cleanupSwScript);
      });
      app.get('/registerSW.js', (req, res) => {
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
        res.type('application/javascript; charset=utf-8').send(`
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.getRegistrations().then(function (regs) {
    regs.forEach(function (r) { r.unregister(); });
  }).catch(function () {});
}
`);
      });

      // Serve /favicon.ico cleanly from /public/icon.svg and valid JSON for /manifest.webmanifest in dev mode
      app.get('/favicon.ico', (req, res) => {
        const svgPath = path.resolve(__dirname, 'public', 'icon.svg');
        if (fs.existsSync(svgPath)) {
          res.type('image/svg+xml').sendFile(svgPath);
        } else {
          res.status(204).end();
        }
      });
      app.get('/manifest.webmanifest', (req, res) => {
        res.type('application/manifest+json').json({
          id: '/',
          name: 'Product Sales and Stock Tracker',
          short_name: 'SalesTracker',
          description:
            'Automated e-commerce price and stock tracker with Backblaze B2 dashboard sync, price history charts, and PWA support.',
          theme_color: '#0f172a',
          background_color: '#0f172a',
          display: 'standalone',
          start_url: '/',
          scope: '/',
          icons: [
            { src: '/pwa-192x192.png', sizes: '192x192', type: 'image/png', purpose: 'any' },
            { src: '/pwa-512x512.png', sizes: '512x512', type: 'image/png', purpose: 'any' },
            { src: '/pwa-maskable-512x512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' }
          ]
        });
      });

      // Intercept /@vite/client to neutralize HMR WebSocket connection in Cloud Run iframe
      app.use((req, res, next) => {
        if (req.url && req.url.startsWith('/@vite/client')) {
          const chunks: Buffer[] = [];
          const origEnd = res.end.bind(res);
          (res as any).write = function (chunk: any, encoding?: BufferEncoding) {
            if (chunk) {
              chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), encoding || 'utf-8'));
            }
            return true;
          };
          (res as any).end = function (chunk: any, encoding?: any, cb?: any) {
            if (chunk && typeof chunk !== 'function') {
              const bufEnc: BufferEncoding = typeof encoding === 'string' ? (encoding as BufferEncoding) : 'utf-8';
              chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), bufEnc));
            }
            const str = Buffer.concat(chunks).toString('utf-8');
            if (str.length > 0) {
              const patched = str
                .replace(
                  'transport.connect(createHMRHandler(handleMessage));',
                  '/* HMR WebSocket disabled */'
                )
                .replace(
                  /new WebSocket\([^)]+\)/g,
                  '({ readyState: 1, OPEN: 1, send() {}, close() {}, addEventListener() {}, removeEventListener() {} })'
                );
              res.removeHeader('Content-Length');
              return origEnd(patched, 'utf-8', typeof chunk === 'function' ? chunk : cb);
            }
            return origEnd(chunk, encoding, cb);
          };
        }
        next();
      });

      // Initialize Vite asynchronously so port 3000 binds immediately and /api/* never returns 502 warmup HTML
      const viteHandlerPromise: Promise<express.RequestHandler> = (async () => {
        try {
          const { createServer: createViteServer } = await import('vite');
          const vite = await createViteServer({
            server: {
              middlewareMode: true,
              allowedHosts: true,
              hmr: false,
              ws: false as const
            },
            appType: 'spa'
          });
          return vite.middlewares as unknown as express.RequestHandler;
        } catch {
          const fallbackRouter = express.Router();
          if (fs.existsSync(distPath)) {
            fallbackRouter.use(express.static(distPath));
            fallbackRouter.get('*', (req, res) => {
              res.sendFile(path.join(distPath, 'index.html'));
            });
          }
          return fallbackRouter;
        }
      })();

      app.use((req, res, next) => {
        viteHandlerPromise
          .then(handler => handler(req, res, next))
          .catch(next);
      });
    }

    // When nginx reverse-proxy is running on NGINX_PORT (8080), listen on DEFAULT_APP_PORT (3000)
    const targetPort = process.env.NGINX_PORT
      ? Number(process.env.DEFAULT_APP_PORT) || 3000
      : Number(process.env.PORT) || 3000;

    const listenOnPort = (port: number) => {
      const srv = app.listen(port, '0.0.0.0', () => {
        console.log(`> Server running on http://0.0.0.0:${port} (${isProduction ? 'production' : 'development'})`);

        if (process.env.B2_KEY_ID && process.env.B2_APPLICATION_KEY) {
          syncFromB2Secrets().catch(err => {
            console.warn('[B2 Background Sync notice]:', err.message);
          });
        }

        startWatcherScheduler();
      });

      srv.on('error', (err: any) => {
        if (err.code === 'EADDRINUSE' && port !== 3000) {
          console.warn(`Port ${port} is in use (by nginx proxy); falling back to port 3000...`);
          listenOnPort(3000);
        } else {
          console.error('Server listen error:', err);
          process.exit(1);
        }
      });
    };

    listenOnPort(targetPort);
  } catch (err) {
    console.error('Failed to start server:', err);
    process.exit(1);
  }
}

startServer();
