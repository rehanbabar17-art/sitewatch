/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useMemo } from 'react';
import {
  Activity,
  Plus,
  Trash2,
  Edit3,
  RefreshCw,
  CheckCircle2,
  AlertCircle,
  TrendingDown,
  TrendingUp,
  Package,
  Sparkles,
  ExternalLink,
  Search,
  BarChart2,
  Smartphone,
  X,
  AlertTriangle,
  Cloud,
  Link2,
  ChevronDown
} from 'lucide-react';
import {
  ResponsiveContainer,
  AreaChart,
  Area,
  XAxis,
  YAxis,
  Tooltip,
  CartesianGrid
} from 'recharts';
import { PageWatcher } from './types/watchers';
import { fetchJsonWithRetry } from './utils/api';
import PageWatchersView from './components/PageWatchersView';
import AddWatcherModal from './components/AddWatcherModal';

interface Product {
  name: string;
  url: string;
  variant_id?: string;
  variant_url?: string;
  resolved_url?: string;
  history_file: string;
  baseline_price: number;
  current_price: number;
  lowest_price: number;
  in_stock: number; // 1 = in stock, 0 = out of stock
  delisted?: boolean;
  status?: string;
  shopify?: boolean;
  category: string;
}

interface HistoryPoint {
  timestamp: string;
  price: number | null;
  in_stock: number;
  event: string;
}

type FilterMode = 'all' | 'in' | 'out' | 'lowest';
type SortMode = 'default' | 'discount' | 'price_asc' | 'price_desc' | 'name';

function getProductKey(prod: Product): string {
  return prod.history_file || prod.variant_url || prod.url;
}

function getValidProductHref(prod: Product): string | null {
  for (const candidate of [prod.variant_url, prod.resolved_url, prod.url]) {
    const raw = String(candidate || '').trim();
    if (!raw) continue;
    try {
      const parsed = new URL(raw);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
      const host = parsed.hostname.toLowerCase();
      if (host.includes('backblaze') || host.includes('b2.') || host.includes('.b2.')) continue;
      return raw;
    } catch {
      continue;
    }
  }
  return null;
}

function getHostname(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

export default function App() {
  const [activeTab, setActiveTab] = useState<'products' | 'watchers'>('products');
  const [products, setProducts] = useState<Product[]>([]);
  const [loading, setLoading] = useState(true);
  const [watchers, setWatchers] = useState<PageWatcher[]>([]);
  const [watchersLoading, setWatchersLoading] = useState(true);
  const [showAddWatcherModal, setShowAddWatcherModal] = useState(false);
  const [checking, setChecking] = useState(false);
  const [b2Syncing, setB2Syncing] = useState(false);
  const [addingProduct, setAddingProduct] = useState(false);
  const [secretsStatus, setSecretsStatus] = useState({
    b2Configured: false,
    geminiConfigured: false,
    ntfyConfigured: false
  });
  const [searchTerm, setSearchTerm] = useState('');
  const [stockFilter, setStockFilter] = useState<FilterMode>('all');
  const [sortMode, setSortMode] = useState<SortMode>('default');
  const [selectedProduct, setSelectedProduct] = useState<Product | null>(null);
  const [historyData, setHistoryData] = useState<HistoryPoint[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);

  // Modals & Confirmation States
  const [showAddModal, setShowAddModal] = useState(false);
  const [showAIModal, setShowAIModal] = useState(false);
  const [aiInsight, setAiInsight] = useState('');
  const [aiLoading, setAiLoading] = useState(false);
  const [productToDelete, setProductToDelete] = useState<Product | null>(null);
  const [isDeleting, setIsDeleting] = useState(false);

  // Edit Product State
  const [editingProduct, setEditingProduct] = useState<Product | null>(null);
  const [editName, setEditName] = useState('');
  const [editBaselinePrice, setEditBaselinePrice] = useState('');
  const [editCurrentPrice, setEditCurrentPrice] = useState('');
  const [editCategory, setEditCategory] = useState('');
  const [isSavingEdit, setIsSavingEdit] = useState(false);
  const [editError, setEditError] = useState('');

  // Single URL Input State for Add Product
  const [newProdUrl, setNewProdUrl] = useState('');
  const [newProdBaselinePrice, setNewProdBaselinePrice] = useState('');
  const [addError, setAddError] = useState('');

  // PWA Install Prompt State
  const [deferredPrompt, setDeferredPrompt] = useState<any>(null);
  const [isInstalled, setIsInstalled] = useState(false);
  const [isIOS, setIsIOS] = useState(false);
  const [showIOSModal, setShowIOSModal] = useState(false);
  const [showInstallGuideModal, setShowInstallGuideModal] = useState(false);

  useEffect(() => {
    fetchProducts();
    fetchWatchers(true);
    fetchSecretsStatus();

    const pollTimer = setInterval(() => {
      fetchWatchers(false);
    }, 60_000);

    const isStandalone =
      window.matchMedia('(display-mode: standalone)').matches ||
      (window.navigator as any).standalone === true;
    setIsInstalled(isStandalone);

    const isIOSDevice = /iphone|ipad|ipod/.test(window.navigator.userAgent.toLowerCase());
    setIsIOS(isIOSDevice);

    const handleBeforeInstall = (e: Event) => {
      e.preventDefault();
      setDeferredPrompt(e);
    };

    window.addEventListener('beforeinstallprompt', handleBeforeInstall);
    window.addEventListener('appinstalled', () => {
      setIsInstalled(true);
      setDeferredPrompt(null);
    });

    return () => {
      clearInterval(pollTimer);
      window.removeEventListener('beforeinstallprompt', handleBeforeInstall);
    };
  }, []);

  const fetchSecretsStatus = async () => {
    const res = await fetchJsonWithRetry<{
      b2Configured: boolean;
      geminiConfigured: boolean;
      ntfyConfigured?: boolean;
    }>('/api/secrets-status');
    if (res.ok && res.data) {
      setSecretsStatus({
        b2Configured: Boolean(res.data.b2Configured),
        geminiConfigured: Boolean(res.data.geminiConfigured),
        ntfyConfigured: Boolean(res.data.ntfyConfigured)
      });
    }
  };

  const fetchWatchers = async (showSpinner = false) => {
    if (showSpinner) setWatchersLoading(true);
    try {
      const res = await fetchJsonWithRetry<PageWatcher[]>('/api/watchers');
      if (res.ok && Array.isArray(res.data)) {
        const nextList = res.data;
        setWatchers(prev => {
          const prevUnread = new Set(prev.filter(w => w.has_unread_change).map(w => w.id));
          const newlyChanged = nextList.filter(w => w.has_unread_change && !prevUnread.has(w.id));
          if (
            !showSpinner &&
            newlyChanged.length > 0 &&
            typeof window !== 'undefined' &&
            'Notification' in window &&
            window.Notification.permission === 'granted'
          ) {
            try {
              new window.Notification(
                `Page Change: ${newlyChanged[0].name}`,
                {
                  body:
                    newlyChanged.length === 1
                      ? `Watched section "${newlyChanged[0].selector}" updated.`
                      : `${newlyChanged.length} watched website sections updated.`
                }
              );
            } catch {}
          }
          return nextList;
        });
      }
    } finally {
      if (showSpinner) setWatchersLoading(false);
    }
  };

  const fetchProducts = async () => {
    try {
      setLoading(true);
      const res = await fetchJsonWithRetry<Product[]>('/api/products');
      if (res.ok && Array.isArray(res.data)) {
        setProducts(res.data);
      }
    } finally {
      setLoading(false);
    }
  };

  const selectProduct = async (prod: Product) => {
    setSelectedProduct(prod);
    setHistoryLoading(true);
    try {
      const res = await fetchJsonWithRetry<HistoryPoint[]>(
        `/api/history?file=${encodeURIComponent(prod.history_file)}`,
        undefined,
        3
      );
      setHistoryData(res.ok && Array.isArray(res.data) ? res.data : []);
    } finally {
      setHistoryLoading(false);
    }
  };

  const handleToggleProduct = (prod: Product) => {
    if (selectedProduct && getProductKey(selectedProduct) === getProductKey(prod)) {
      setSelectedProduct(null);
      setHistoryData([]);
      return;
    }
    selectProduct(prod);
  };

  const handleSyncB2 = async () => {
    setB2Syncing(true);
    try {
      const res = await fetchJsonWithRetry<any>('/api/b2/sync', { method: 'POST' }, 2);
      if (res.ok && res.data?.success) {
        if (res.data.products && Array.isArray(res.data.products)) {
          setProducts(res.data.products);
          if (selectedProduct) {
            const matching = res.data.products.find(
              (p: Product) => getProductKey(p) === getProductKey(selectedProduct)
            );
            if (matching) {
              selectProduct(matching);
            } else {
              setSelectedProduct(null);
              setHistoryData([]);
            }
          }
        }
      }
    } finally {
      setB2Syncing(false);
    }
  };

  const handleAddProduct = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newProdUrl.trim()) return;

    setAddingProduct(true);
    setAddError('');
    try {
      const res = await fetchJsonWithRetry<any>(
        '/api/products',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            url: newProdUrl.trim(),
            baseline_price: newProdBaselinePrice.trim() ? Number(newProdBaselinePrice.trim()) : undefined
          })
        },
        2
      );
      if (res.ok && res.data) {
        const created = res.data;
        if (created.products && Array.isArray(created.products)) {
          setProducts(created.products);
        } else {
          const exists = products.find(p => p.url === created.url);
          if (!exists) {
            setProducts([created, ...products]);
          }
        }
        const target = created.product || created;
        if (target?.history_file) {
          selectProduct(target);
        }
        setShowAddModal(false);
        setNewProdUrl('');
        setNewProdBaselinePrice('');
      } else {
        setAddError(res.data?.error || 'Failed to resolve product from link. Please try again.');
      }
    } finally {
      setAddingProduct(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!productToDelete) return;
    const target = productToDelete;
    setIsDeleting(true);

    try {
      const res = await fetchJsonWithRetry<any>(
        '/api/products/delete',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            url: target.url,
            history_file: target.history_file,
            name: target.name
          })
        },
        2
      );

      if (res.ok) {
        const data = res.data;
        const updated: Product[] =
          data?.products && Array.isArray(data.products)
            ? data.products
            : products.filter(p => p.url !== target.url && p.history_file !== target.history_file);
        setProducts(updated);

        if (
          selectedProduct &&
          (selectedProduct.url === target.url || selectedProduct.history_file === target.history_file)
        ) {
          setSelectedProduct(null);
          setHistoryData([]);
        }

        setProductToDelete(null);
      }
    } finally {
      setIsDeleting(false);
    }
  };

  const openEditModal = (p: Product) => {
    setEditingProduct(p);
    setEditName(p.name);
    setEditBaselinePrice(String(p.baseline_price || ''));
    setEditCurrentPrice(String(p.current_price || ''));
    setEditCategory(p.category || 'General');
    setEditError('');
  };

  const handleSaveEditProduct = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingProduct) return;

    setIsSavingEdit(true);
    setEditError('');

    try {
      const res = await fetchJsonWithRetry<any>(
        '/api/products/update',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            url: editingProduct.url,
            history_file: editingProduct.history_file,
            name: editName.trim() || editingProduct.name,
            baseline_price: editBaselinePrice ? Number(editBaselinePrice) : editingProduct.baseline_price,
            current_price: editCurrentPrice ? Number(editCurrentPrice) : editingProduct.current_price,
            category: editCategory.trim() || editingProduct.category
          })
        },
        2
      );

      if (res.ok && res.data) {
        const data = res.data;
        if (data.products) {
          setProducts(data.products);
          if (data.product) {
            selectProduct(data.product);
          }
        }
        setEditingProduct(null);
      } else {
        setEditError(res.data?.error || 'Failed to update product details');
      }
    } finally {
      setIsSavingEdit(false);
    }
  };

  const handleCheckPrices = async () => {
    setChecking(true);
    try {
      const res = await fetchJsonWithRetry<any>('/api/check-prices', { method: 'POST' }, 2);
      if (res.ok && res.data?.success) {
        setProducts(res.data.products);
        if (selectedProduct) {
          const updatedSelected = res.data.products.find(
            (p: Product) => getProductKey(p) === getProductKey(selectedProduct)
          );
          if (updatedSelected) selectProduct(updatedSelected);
        }
      }
    } finally {
      setChecking(false);
    }
  };

  const handleGetAIInsight = async () => {
    setShowAIModal(true);
    setAiLoading(true);
    try {
      const res = await fetchJsonWithRetry<{ insight?: string; error?: string }>('/api/ai-insight', { method: 'POST' }, 2);
      if (res.ok && res.data?.insight) {
        setAiInsight(res.data.insight);
      } else {
        setAiInsight(res.data?.error || 'Failed to generate AI insights.');
      }
    } finally {
      setAiLoading(false);
    }
  };

  const handleInstallApp = async () => {
    if (deferredPrompt) {
      deferredPrompt.prompt();
      const { outcome } = await deferredPrompt.userChoice;
      if (outcome === 'accepted') {
        setIsInstalled(true);
        setDeferredPrompt(null);
      }
    } else if (isIOS) {
      setShowIOSModal(true);
    } else {
      setShowInstallGuideModal(true);
    }
  };

  const filteredProducts = useMemo(() => {
    const query = searchTerm.trim().toLowerCase();
    const filtered = products.filter(p => {
      const matchesSearch =
        !query ||
        p.name.toLowerCase().includes(query) ||
        p.category.toLowerCase().includes(query) ||
        getHostname(p.url).toLowerCase().includes(query);

      if (!matchesSearch) return false;
      if (stockFilter === 'in') return p.in_stock > 0;
      if (stockFilter === 'out') return p.in_stock <= 0;
      if (stockFilter === 'lowest') return p.in_stock > 0 && p.current_price <= p.lowest_price;
      return true;
    });

    if (sortMode === 'default') return filtered;

    return [...filtered].sort((a, b) => {
      if (sortMode === 'discount') {
        const pctA = a.baseline_price > 0 ? (a.current_price - a.baseline_price) / a.baseline_price : 0;
        const pctB = b.baseline_price > 0 ? (b.current_price - b.baseline_price) / b.baseline_price : 0;
        return pctA - pctB;
      }
      if (sortMode === 'price_asc') return (a.current_price || 0) - (b.current_price || 0);
      if (sortMode === 'price_desc') return (b.current_price || 0) - (a.current_price || 0);
      if (sortMode === 'name') return a.name.localeCompare(b.name);
      return 0;
    });
  }, [products, searchTerm, stockFilter, sortMode]);

  const totalTracked = products.length;
  const inStockCount = products.filter(p => p.in_stock > 0).length;
  const outStockCount = products.filter(p => p.in_stock <= 0).length;
  const allTimeLows = products.filter(p => p.in_stock > 0 && p.current_price <= p.lowest_price).length;

  const chartData = useMemo(() => {
    if (historyData.length <= 240) return historyData;
    const step = Math.max(1, Math.floor(historyData.length / 200));
    const result: HistoryPoint[] = [];
    for (let i = 0; i < historyData.length; i++) {
      const curr = historyData[i];
      const prev = i > 0 ? historyData[i - 1] : null;
      const isEndpoint = i === 0 || i === historyData.length - 1;
      const isPriceChange = prev !== null && curr.price !== prev.price;
      const isStockChange = prev !== null && curr.in_stock !== prev.in_stock;
      const hasNotableEvent =
        Boolean(curr.event) &&
        curr.event !== 'No change' &&
        curr.event !== 'manual_check';
      if (isEndpoint || isPriceChange || isStockChange || hasNotableEvent || i % step === 0) {
        result.push(curr);
      }
    }
    return result;
  }, [historyData]);

  const eventLogRows = useMemo(() => {
    const notable: HistoryPoint[] = [];
    for (let i = 0; i < historyData.length; i++) {
      const curr = historyData[i];
      const prev = i > 0 ? historyData[i - 1] : null;
      const isPriceChange = prev !== null && curr.price !== prev.price;
      const isStockChange = prev !== null && curr.in_stock !== prev.in_stock;
      const hasEvent = Boolean(curr.event) && curr.event !== 'No change';
      if (i === 0 || i >= historyData.length - 40 || isPriceChange || isStockChange || hasEvent) {
        notable.push(curr);
      }
    }
    return notable.slice().reverse().slice(0, 150);
  }, [historyData]);

  const unreadWatcherCount = watchers.filter(w => w.has_unread_change).length;

  return (
    <div className="min-h-screen bg-[#0B0F17] text-slate-100 flex flex-col">
      {/* Strict 1-Row 3-Zone Top Bar */}
      <header className="sticky top-0 z-30 h-16 border-b border-slate-800/80 bg-[#0B0F17]/90 backdrop-blur-md">
        <div className="max-w-6xl mx-auto h-full px-4 sm:px-6 flex items-center justify-between gap-8">
          <div className="flex items-center gap-2.5 shrink-0">
            <div className="h-8 w-8 rounded-lg bg-blue-600/15 border border-blue-500/30 flex items-center justify-center text-blue-400">
              <Activity className="w-4 h-4" />
            </div>
            <span className="text-base font-bold tracking-tight text-white whitespace-nowrap">
              Sitewatch
            </span>
          </div>

          <nav className="hidden md:flex items-center gap-7 text-sm font-medium">
            <button
              type="button"
              onClick={() => setActiveTab('products')}
              className={`whitespace-nowrap shrink-0 transition-colors ${
                activeTab === 'products' ? 'text-white font-semibold' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Product Tracker ({totalTracked})
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('watchers')}
              className={`whitespace-nowrap shrink-0 transition-colors ${
                activeTab === 'watchers' ? 'text-white font-semibold' : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Page Sections ({watchers.length})
              {unreadWatcherCount > 0 && (
                <span className="ml-1.5 text-amber-400 font-mono text-xs">
                  &middot; {unreadWatcherCount} new
                </span>
              )}
            </button>
          </nav>

          {activeTab === 'products' ? (
            <button
              type="button"
              onClick={() => setShowAddModal(true)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-blue-500 transition whitespace-nowrap shrink-0"
            >
              <Plus className="w-4 h-4" />
              Track Product
            </button>
          ) : (
            <button
              type="button"
              onClick={() => setShowAddWatcherModal(true)}
              className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-blue-500 transition whitespace-nowrap shrink-0"
            >
              <Plus className="w-4 h-4" />
              Watch Section
            </button>
          )}
        </div>
      </header>

      {/* Mobile Workspace Switcher */}
      <div className="md:hidden border-b border-slate-800/80 bg-[#0D131F] px-4 py-2 flex items-center gap-2">
        <button
          type="button"
          onClick={() => setActiveTab('products')}
          className={`flex-1 py-1.5 text-xs font-medium rounded-lg transition whitespace-nowrap ${
            activeTab === 'products'
              ? 'bg-slate-800 text-white'
              : 'text-slate-400 hover:text-slate-200'
          }`}
        >
          Product Tracker ({totalTracked})
        </button>
        <button
          type="button"
          onClick={() => setActiveTab('watchers')}
          className={`flex-1 py-1.5 text-xs font-medium rounded-lg transition whitespace-nowrap ${
            activeTab === 'watchers'
              ? 'bg-slate-800 text-white'
              : 'text-slate-400 hover:text-slate-200'
          }`}
        >
          Page Sections ({watchers.length})
          {unreadWatcherCount > 0 ? ` · ${unreadWatcherCount} new` : ''}
        </button>
      </div>

      {/* Main Content */}
      <main className="flex-1 max-w-6xl w-full mx-auto px-4 sm:px-6 py-7 space-y-6">
        {activeTab === 'watchers' ? (
          <PageWatchersView
            watchers={watchers}
            loading={watchersLoading}
            ntfyConfigured={secretsStatus.ntfyConfigured}
            onUpdateWatchers={setWatchers}
            onOpenAddModal={() => setShowAddWatcherModal(true)}
          />
        ) : (
          <>
        {/* Workspace Hero & Operations Toolbar */}
        <section className="flex flex-col lg:flex-row lg:items-end justify-between gap-4">
          <div className="space-y-1">
            <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-white [text-wrap:balance]">
              Product Sales and Stock Tracker
            </h1>
            <p className="text-sm text-slate-400">
              Click any product row to expand its live price chart and change history directly below it.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {secretsStatus.b2Configured && (
              <button
                type="button"
                onClick={handleSyncB2}
                disabled={b2Syncing}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700/80 bg-[#111827] px-3 py-2 text-xs font-medium text-slate-200 hover:bg-slate-800 hover:text-white transition whitespace-nowrap shrink-0 disabled:opacity-50"
              >
                <Cloud className={`w-3.5 h-3.5 text-sky-400 ${b2Syncing ? 'animate-spin' : ''}`} />
                {b2Syncing ? 'Syncing B2...' : 'Sync B2'}
              </button>
            )}
            <button
              type="button"
              onClick={handleGetAIInsight}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700/80 bg-[#111827] px-3 py-2 text-xs font-medium text-slate-200 hover:bg-slate-800 hover:text-white transition whitespace-nowrap shrink-0"
            >
              <Sparkles className="w-3.5 h-3.5 text-emerald-400" />
              AI Insights
            </button>
            {!isInstalled && (
              <button
                type="button"
                onClick={handleInstallApp}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700/80 bg-[#111827] px-3 py-2 text-xs font-medium text-slate-200 hover:bg-slate-800 hover:text-white transition whitespace-nowrap shrink-0"
              >
                <Smartphone className="w-3.5 h-3.5 text-slate-400" />
                Install App
              </button>
            )}
            <button
              type="button"
              onClick={handleCheckPrices}
              disabled={checking}
              className="inline-flex items-center gap-1.5 rounded-lg border border-blue-500/40 bg-blue-600/15 px-3.5 py-2 text-xs font-semibold text-blue-300 hover:bg-blue-600/25 hover:text-white transition whitespace-nowrap shrink-0 disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${checking ? 'animate-spin' : ''}`} />
              {checking ? 'Checking...' : 'Run Price Check'}
            </button>
          </div>
        </section>

        {/* Single-Elevation KPI Metric Strip */}
        <section
          aria-label="Inventory Summary"
          className="rounded-xl border border-slate-800/90 bg-[#111827] grid grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 lg:divide-x divide-slate-800/80"
        >
          <div className="px-5 py-4 flex items-baseline justify-between gap-2">
            <span className="text-xs font-medium text-slate-400">Tracked Items</span>
            <span className="text-2xl font-bold font-mono tabular-nums text-white">{totalTracked}</span>
          </div>
          <div className="px-5 py-4 flex items-baseline justify-between gap-2 border-l border-slate-800/80 lg:border-l-0">
            <span className="text-xs font-medium text-slate-400">In Stock</span>
            <span className="text-2xl font-bold font-mono tabular-nums text-emerald-400">{inStockCount}</span>
          </div>
          <div className="px-5 py-4 flex items-baseline justify-between gap-2">
            <span className="text-xs font-medium text-slate-400">Out of Stock</span>
            <span
              className={`text-2xl font-bold font-mono tabular-nums ${
                outStockCount > 0 ? 'text-rose-400' : 'text-slate-300'
              }`}
            >
              {outStockCount}
            </span>
          </div>
          <div className="px-5 py-4 flex items-baseline justify-between gap-2 border-l border-slate-800/80 lg:border-l-0">
            <span className="text-xs font-medium text-slate-400">At All-Time Low</span>
            <span className="text-2xl font-bold font-mono tabular-nums text-blue-400">{allTimeLows}</span>
          </div>
        </section>

        {/* Search, Filter & Sort Controls */}
        <section className="flex flex-col md:flex-row md:items-center justify-between gap-3">
          <div className="relative flex-1 max-w-md">
            <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-500" />
            <input
              type="text"
              placeholder="Search products, categories, or stores..."
              value={searchTerm}
              onChange={e => setSearchTerm(e.target.value)}
              className="w-full bg-[#111827] border border-slate-800 rounded-lg pl-10 pr-9 py-2 text-sm text-slate-100 placeholder-slate-500 focus:outline-none focus:border-blue-500 transition"
            />
            {searchTerm && (
              <button
                type="button"
                onClick={() => setSearchTerm('')}
                aria-label="Clear search"
                className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-slate-500 hover:text-slate-200"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <div className="inline-flex items-center bg-[#111827] border border-slate-800 rounded-lg p-1">
              <button
                type="button"
                onClick={() => setStockFilter('all')}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition whitespace-nowrap shrink-0 ${
                  stockFilter === 'all' ? 'bg-slate-800 text-white' : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                All ({totalTracked})
              </button>
              <button
                type="button"
                onClick={() => setStockFilter('in')}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition whitespace-nowrap shrink-0 ${
                  stockFilter === 'in' ? 'bg-emerald-600/20 text-emerald-300' : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                In Stock ({inStockCount})
              </button>
              <button
                type="button"
                onClick={() => setStockFilter('out')}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition whitespace-nowrap shrink-0 ${
                  stockFilter === 'out' ? 'bg-rose-600/20 text-rose-300' : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                Out ({outStockCount})
              </button>
              <button
                type="button"
                onClick={() => setStockFilter('lowest')}
                className={`px-3 py-1.5 text-xs font-medium rounded-md transition whitespace-nowrap shrink-0 ${
                  stockFilter === 'lowest' ? 'bg-blue-600/20 text-blue-300' : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                Lowest ({allTimeLows})
              </button>
            </div>

            <select
              aria-label="Sort products"
              value={sortMode}
              onChange={e => setSortMode(e.target.value as SortMode)}
              className="bg-[#111827] border border-slate-800 rounded-lg px-3 py-2 text-xs font-medium text-slate-300 focus:outline-none focus:border-blue-500 transition"
            >
              <option value="default">Sort: Default</option>
              <option value="discount">Sort: Biggest Drop</option>
              <option value="price_asc">Sort: Price Low to High</option>
              <option value="price_desc">Sort: Price High to Low</option>
              <option value="name">Sort: Name A-Z</option>
            </select>
          </div>
        </section>

        {/* Product List with Inline Expandable Graph Right Below Clicked Product */}
        <section className="space-y-3" aria-label="Tracked Products">
          <div className="flex items-center justify-between text-xs text-slate-400 px-0.5">
            <span className="font-medium uppercase tracking-wider text-slate-400">
              Tracked Inventory
            </span>
            <span className="font-mono tabular-nums">
              Showing {filteredProducts.length} of {totalTracked}
            </span>
          </div>

          {loading ? (
            <div className="space-y-3">
              {[0, 1, 2, 3].map(idx => (
                <div
                  key={idx}
                  className="h-24 rounded-xl border border-slate-800/80 bg-[#111827] animate-pulse"
                />
              ))}
            </div>
          ) : filteredProducts.length === 0 ? (
            <div className="text-center py-16 bg-[#111827] rounded-xl border border-slate-800/90 p-8 space-y-3">
              <Package className="w-10 h-10 text-slate-600 mx-auto" />
              <div className="space-y-1">
                <h2 className="text-sm font-semibold text-slate-200">No tracked products found</h2>
                <p className="text-xs text-slate-400">
                  {products.length === 0
                    ? 'Add a product URL or sync B2 storage to populate your inventory.'
                    : 'Try clearing your search or switching the stock filter.'}
                </p>
              </div>
              {products.length === 0 ? (
                <button
                  type="button"
                  onClick={() => setShowAddModal(true)}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-500 transition"
                >
                  <Plus className="w-3.5 h-3.5" />
                  Track First Product
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    setSearchTerm('');
                    setStockFilter('all');
                  }}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 transition"
                >
                  Reset Filters
                </button>
              )}
            </div>
          ) : (
            <div className="space-y-2.5">
              {filteredProducts.map((p, idx) => {
                const productKey = getProductKey(p);
                const isExpanded =
                  selectedProduct !== null && getProductKey(selectedProduct) === productKey;
                const externalHref = getValidProductHref(p);
                const isDelisted = Boolean(
                  p.delisted || p.status === 'Product delisted' || !externalHref
                );
                const isOutOfStock = p.in_stock <= 0 || isDelisted;
                const diff = p.current_price - p.baseline_price;
                const pct =
                  p.baseline_price > 0 ? Math.round((diff / p.baseline_price) * 100) : 0;
                const isAllTimeLow = !isDelisted && p.in_stock > 0 && p.current_price <= p.lowest_price;
                const storeHost = externalHref ? getHostname(externalHref) : '';

                return (
                  <article
                    key={productKey || idx}
                    data-product-key={productKey}
                    data-expanded={isExpanded ? 'true' : 'false'}
                    className={`rounded-xl border transition-colors overflow-hidden ${
                      isExpanded
                        ? 'border-blue-500/60 bg-[#111827]'
                        : isOutOfStock
                        ? 'border-rose-500/35 bg-rose-950/15 hover:border-rose-500/55'
                        : 'border-slate-800/90 bg-[#111827] hover:border-slate-700'
                    }`}
                  >
                    {/* Clickable Product Box: opens/closes the graph right below, NEVER opens external link */}
                    <div
                      role="button"
                      tabIndex={0}
                      aria-expanded={isExpanded}
                      onClick={() => handleToggleProduct(p)}
                      onKeyDown={e => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault();
                          handleToggleProduct(p);
                        }
                      }}
                      className="p-4 sm:px-5 sm:py-4 cursor-pointer select-none focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/70"
                    >
                      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
                        {/* Left: Metadata & Product Title (Plain text, NOT a link) */}
                        <div className="min-w-0 flex-1 space-y-1.5">
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-400">
                            <span className="font-medium text-slate-300">{p.category}</span>
                            {storeHost && (
                              <>
                                <span aria-hidden="true">&middot;</span>
                                <span className="font-mono text-[11px] text-slate-400">{storeHost}</span>
                              </>
                            )}
                            {p.shopify && (
                              <>
                                <span aria-hidden="true">&middot;</span>
                                <span className="text-sky-400">Shopify</span>
                              </>
                            )}
                            {isAllTimeLow && (
                              <>
                                <span aria-hidden="true">&middot;</span>
                                <span className="text-emerald-400 font-medium inline-flex items-center gap-1">
                                  <TrendingDown className="w-3 h-3" />
                                  Lowest Ever
                                </span>
                              </>
                            )}
                          </div>

                          <h3 className="text-sm sm:text-[15px] font-semibold text-white leading-snug break-words">
                            {p.name}
                          </h3>
                        </div>

                        {/* Middle/Right: Status, Tabular Prices & Action Cluster */}
                        <div className="flex flex-col sm:flex-row sm:items-center justify-between lg:justify-end gap-4 sm:gap-6 shrink-0">
                          {/* Price Columns */}
                          <div className="grid grid-cols-4 sm:flex sm:items-center gap-3 sm:gap-5 text-xs">
                            <div className="sm:min-w-[96px]">
                              <span className="text-[11px] text-slate-400 block">Status</span>
                              {isDelisted ? (
                                <span className="inline-flex items-center gap-1 font-semibold text-amber-400 mt-0.5 whitespace-nowrap">
                                  <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                                  Product delisted
                                </span>
                              ) : isOutOfStock ? (
                                <span className="inline-flex items-center gap-1 font-semibold text-rose-400 mt-0.5 whitespace-nowrap">
                                  <AlertCircle className="w-3.5 h-3.5 shrink-0" />
                                  Out of Stock
                                </span>
                              ) : (
                                <span className="inline-flex items-center gap-1 font-medium text-emerald-400 mt-0.5 whitespace-nowrap">
                                  <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                                  In Stock
                                </span>
                              )}
                            </div>

                            <div className="sm:text-right sm:min-w-[88px]">
                              <span className="text-[11px] text-slate-400 block">Current</span>
                              <span
                                className={`text-sm font-bold font-mono tabular-nums mt-0.5 block ${
                                  isOutOfStock ? 'text-rose-300' : 'text-white'
                                }`}
                              >
                                Rs. {p.current_price?.toLocaleString()}
                              </span>
                            </div>

                            <div className="sm:text-right sm:min-w-[84px]">
                              <span className="text-[11px] text-slate-400 block">Lowest</span>
                              <span className="text-sm font-semibold font-mono tabular-nums text-emerald-400 mt-0.5 block">
                                Rs. {p.lowest_price?.toLocaleString()}
                              </span>
                            </div>

                            <div className="sm:text-right sm:min-w-[82px]">
                              <span className="text-[11px] text-slate-400 block">Baseline</span>
                              <div className="flex sm:justify-end items-baseline gap-1.5 mt-0.5">
                                <span className="text-xs font-mono tabular-nums text-slate-400">
                                  Rs. {p.baseline_price?.toLocaleString()}
                                </span>
                                {diff !== 0 && (
                                  <span
                                    className={`text-[11px] font-semibold font-mono tabular-nums inline-flex items-center ${
                                      diff < 0 ? 'text-emerald-400' : 'text-rose-400'
                                    }`}
                                  >
                                    {diff > 0 ? `+${pct}%` : `${pct}%`}
                                  </span>
                                )}
                              </div>
                            </div>
                          </div>

                          {/* Separate Action Cluster: Open Link Button, Edit, Delete, Expand Chevron */}
                          <div className="flex items-center justify-end gap-1.5 pt-2 sm:pt-0 border-t sm:border-t-0 border-slate-800/70">
                            {externalHref ? (
                              <a
                                href={externalHref}
                                target="_blank"
                                rel="noopener noreferrer"
                                onClick={e => e.stopPropagation()}
                                data-open-link="true"
                                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700/90 bg-slate-800/80 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700 hover:border-slate-600 hover:text-white transition whitespace-nowrap shrink-0"
                                title="Open store link in a new tab"
                              >
                                <ExternalLink className="w-3.5 h-3.5 text-blue-400" />
                                Open Link
                              </a>
                            ) : (
                              <span
                                className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-xs font-medium text-amber-300 whitespace-nowrap shrink-0"
                                title="Product link unavailable"
                              >
                                <AlertCircle className="w-3.5 h-3.5 text-amber-400" />
                                Product delisted
                              </span>
                            )}
                            <button
                              type="button"
                              onClick={e => {
                                e.stopPropagation();
                                openEditModal(p);
                              }}
                              className="p-2 text-slate-400 hover:text-blue-400 hover:bg-slate-800 rounded-lg transition"
                              title="Edit price & baseline"
                              aria-label={`Edit ${p.name}`}
                            >
                              <Edit3 className="w-4 h-4" />
                            </button>
                            <button
                              type="button"
                              onClick={e => {
                                e.stopPropagation();
                                setProductToDelete(p);
                              }}
                              className="p-2 text-slate-400 hover:text-rose-400 hover:bg-slate-800 rounded-lg transition"
                              title="Delete tracker"
                              aria-label={`Delete ${p.name}`}
                            >
                              <Trash2 className="w-4 h-4" />
                            </button>
                            <span
                              aria-hidden="true"
                              className={`p-1.5 text-slate-400 transition-transform duration-200 ${
                                isExpanded ? 'rotate-180 text-blue-400' : ''
                              }`}
                            >
                              <ChevronDown className="w-4 h-4" />
                            </span>
                          </div>
                        </div>
                      </div>
                    </div>

                    {/* Inline Graph & Recorded Changes Drawer Directly Below This Product */}
                    {isExpanded && (
                      <div
                        data-inline-graph="true"
                        className="border-t border-slate-800/90 bg-[#0D131F] p-4 sm:p-5 space-y-4"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <BarChart2 className="w-4 h-4 text-blue-400" />
                            <h4 className="text-xs font-semibold uppercase tracking-wider text-slate-200">
                              Price History Trend
                            </h4>
                            <span className="text-xs text-slate-500 font-mono tabular-nums">
                              &middot; {historyData.length} logged points
                            </span>
                          </div>

                          <div className="flex items-center gap-4 text-xs font-mono tabular-nums text-slate-400">
                            {diff < 0 ? (
                              <span className="text-emerald-400 inline-flex items-center gap-1">
                                <TrendingDown className="w-3.5 h-3.5" />
                                Saving Rs. {Math.abs(diff).toLocaleString()} vs baseline
                              </span>
                            ) : diff > 0 ? (
                              <span className="text-rose-400 inline-flex items-center gap-1">
                                <TrendingUp className="w-3.5 h-3.5" />
                                +Rs. {diff.toLocaleString()} above baseline
                              </span>
                            ) : (
                              <span>At baseline price</span>
                            )}
                          </div>
                        </div>

                        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-stretch">
                          {/* Chart Area */}
                          <div className="lg:col-span-8 h-64 sm:h-72 w-full">
                            {historyLoading ? (
                              <div className="h-full flex items-center justify-center gap-2 text-slate-400 text-xs">
                                <RefreshCw className="w-4 h-4 animate-spin text-blue-400" />
                                Loading price history...
                              </div>
                            ) : historyData.length === 0 ? (
                              <div className="h-full flex items-center justify-center text-slate-500 text-xs border border-dashed border-slate-800 rounded-lg">
                                No history records available yet.
                              </div>
                            ) : (
                              <ResponsiveContainer width="100%" height="100%" minWidth={0} minHeight={220}>
                                <AreaChart
                                  data={chartData}
                                  margin={{ top: 8, right: 12, left: 0, bottom: 0 }}
                                >
                                  <defs>
                                    <linearGradient
                                      id={`priceGradient-${idx}`}
                                      x1="0"
                                      y1="0"
                                      x2="0"
                                      y2="1"
                                    >
                                      <stop offset="5%" stopColor="#3B82F6" stopOpacity={0.28} />
                                      <stop offset="95%" stopColor="#3B82F6" stopOpacity={0.0} />
                                    </linearGradient>
                                  </defs>
                                  <CartesianGrid
                                    strokeDasharray="3 3"
                                    stroke="#1E293B"
                                    vertical={false}
                                  />
                                  <XAxis
                                    dataKey="timestamp"
                                    stroke="#64748B"
                                    fontSize={11}
                                    tickLine={false}
                                    axisLine={{ stroke: '#1E293B' }}
                                    tickFormatter={v => String(v).slice(5, 16)}
                                    minTickGap={28}
                                  />
                                  <YAxis
                                    stroke="#64748B"
                                    fontSize={11}
                                    tickLine={false}
                                    axisLine={false}
                                    domain={['auto', 'auto']}
                                    width={56}
                                    tickFormatter={v => `Rs.${Number(v).toLocaleString()}`}
                                  />
                                  <Tooltip
                                    contentStyle={{
                                      backgroundColor: '#0B0F17',
                                      borderColor: '#334155',
                                      borderRadius: '8px',
                                      fontSize: '12px',
                                      color: '#F1F5F9'
                                    }}
                                    labelStyle={{
                                      color: '#94A3B8',
                                      fontFamily: 'var(--font-mono)',
                                      fontSize: '11px',
                                      marginBottom: '4px'
                                    }}
                                    formatter={(val: any) => [
                                      `Rs. ${Number(val).toLocaleString()}`,
                                      'Price'
                                    ]}
                                  />
                                  <Area
                                    type="stepAfter"
                                    dataKey="price"
                                    stroke="#3B82F6"
                                    strokeWidth={2}
                                    fillOpacity={1}
                                    fill={`url(#priceGradient-${idx})`}
                                    dot={chartData.length <= 80 ? { r: 3, fill: '#3B82F6', strokeWidth: 0 } : false}
                                    activeDot={{ r: 5, fill: '#60A5FA', stroke: '#0B0F17', strokeWidth: 2 }}
                                    isAnimationActive={false}
                                  />
                                </AreaChart>
                              </ResponsiveContainer>
                            )}
                          </div>

                          {/* Recorded Events Log */}
                          <div className="lg:col-span-4 border-t lg:border-t-0 lg:border-l border-slate-800/80 pt-4 lg:pt-0 lg:pl-5 flex flex-col">
                            <div className="flex items-center justify-between mb-2.5">
                              <span className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                                Recorded Changes
                              </span>
                              <span className="text-[11px] text-slate-500">Latest first</span>
                            </div>

                            {historyLoading ? (
                              <div className="flex-1 flex items-center justify-center text-xs text-slate-500">
                                Loading events...
                              </div>
                            ) : eventLogRows.length === 0 ? (
                              <div className="flex-1 flex items-center justify-center text-xs text-slate-500">
                                No recorded events yet.
                              </div>
                            ) : (
                              <div className="max-h-60 sm:max-h-64 overflow-y-auto subtle-scrollbar divide-y divide-slate-800/70 pr-1">
                                {eventLogRows.map((h, logIdx) => (
                                  <div
                                    key={`${h.timestamp}-${logIdx}`}
                                    className="py-2 first:pt-0 flex items-start justify-between gap-3 text-xs"
                                  >
                                    <div className="min-w-0">
                                      <span className="font-mono text-[11px] text-slate-400 block">
                                        {h.timestamp}
                                      </span>
                                      <span className="text-slate-200 break-words">
                                        {h.event || 'Initial snapshot'}
                                      </span>
                                    </div>
                                    <div className="text-right shrink-0">
                                      <span className="font-semibold font-mono tabular-nums text-white block">
                                        {h.price !== null
                                          ? `Rs. ${h.price.toLocaleString()}`
                                          : 'N/A'}
                                      </span>
                                      <span
                                        className={`text-[11px] ${
                                          h.in_stock > 0 ? 'text-emerald-400' : 'text-rose-400'
                                        }`}
                                      >
                                        {h.in_stock > 0 ? 'In stock' : 'Out of stock'}
                                      </span>
                                    </div>
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        </div>
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          )}
        </section>
          </>
        )}
      </main>

      {/* Footer */}
      <footer className="border-t border-slate-800/80 py-5 text-center text-xs text-slate-500">
        Product Sales and Stock Tracker &middot; Automated Store Price &amp; Availability Monitor
      </footer>

      {/* Add Product Modal (URL Input Only) */}
      {showAddModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-4">
          <div className="bg-[#111827] border border-slate-800 rounded-2xl w-full max-w-md p-6 space-y-5 shadow-2xl">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <div className="p-2 rounded-lg bg-blue-600/15 border border-blue-500/30">
                  <Link2 className="w-4 h-4 text-blue-400" />
                </div>
                <div>
                  <h3 className="text-base font-bold text-white leading-tight">Track New Product</h3>
                  <p className="text-xs text-slate-400">Paste store URL to auto-detect name &amp; price</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowAddModal(false)}
                className="text-slate-400 hover:text-white p-1"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleAddProduct} className="space-y-4">
              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1.5">
                  Product URL <span className="text-rose-400">*</span>
                </label>
                <input
                  type="url"
                  required
                  placeholder="https://www.daraz.pk/products/... or https://store.com/products/..."
                  value={newProdUrl}
                  onChange={e => setNewProdUrl(e.target.value)}
                  disabled={addingProduct}
                  className="w-full bg-[#0B0F17] border border-slate-800 rounded-lg px-3.5 py-2.5 text-sm text-white placeholder-slate-600 focus:outline-none focus:border-blue-500 disabled:opacity-50"
                  autoFocus
                />
                <p className="text-[11px] text-slate-400 mt-1.5 leading-relaxed">
                  Supports Daraz, Shopify, and direct store product URLs.
                </p>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1.5">
                  Baseline Price (Rs.){' '}
                  <span className="text-slate-500 font-normal">(Optional)</span>
                </label>
                <input
                  type="number"
                  min="1"
                  step="1"
                  placeholder="Leave empty to use detected price"
                  value={newProdBaselinePrice}
                  onChange={e => setNewProdBaselinePrice(e.target.value)}
                  disabled={addingProduct}
                  className="w-full bg-[#0B0F17] border border-slate-800 rounded-lg px-3.5 py-2.5 text-sm text-white placeholder-slate-600 font-mono tabular-nums focus:outline-none focus:border-blue-500 disabled:opacity-50"
                />
              </div>

              {addError && (
                <div className="p-3 bg-rose-950/40 border border-rose-800/60 rounded-lg text-xs text-rose-300 flex items-center gap-2">
                  <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
                  <span>{addError}</span>
                </div>
              )}

              {addingProduct && (
                <div className="p-3 bg-blue-950/30 border border-blue-800/50 rounded-lg flex items-center gap-2.5 text-xs text-blue-300">
                  <RefreshCw className="w-4 h-4 animate-spin text-blue-400" />
                  <span>Resolving product details from store link...</span>
                </div>
              )}

              <div className="flex items-center justify-end gap-2.5 pt-3 border-t border-slate-800">
                <button
                  type="button"
                  onClick={() => setShowAddModal(false)}
                  disabled={addingProduct}
                  className="px-4 py-2 text-xs font-medium text-slate-400 hover:text-white disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={addingProduct || !newProdUrl.trim()}
                  className="inline-flex items-center gap-1.5 px-4 py-2 bg-blue-600 text-xs font-semibold text-white rounded-lg hover:bg-blue-500 transition disabled:opacity-50"
                >
                  {addingProduct ? (
                    <>
                      <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                      Resolving...
                    </>
                  ) : (
                    <>
                      <Plus className="w-3.5 h-3.5" />
                      Add Tracker
                    </>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* AI Deal Intelligence Modal */}
      {showAIModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-4">
          <div className="bg-[#111827] border border-slate-800 rounded-2xl w-full max-w-lg p-6 space-y-5 shadow-2xl">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <Sparkles className="w-5 h-5 text-emerald-400" />
                <h3 className="text-base font-bold text-white">AI Deal Intelligence Report</h3>
              </div>
              <button
                type="button"
                onClick={() => setShowAIModal(false)}
                className="text-slate-400 hover:text-white p-1"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="bg-[#0B0F17] p-4 rounded-xl border border-slate-800 text-sm text-slate-300 leading-relaxed max-h-96 overflow-y-auto subtle-scrollbar whitespace-pre-line">
              {aiLoading ? (
                <div className="flex items-center justify-center py-12 gap-2 text-slate-400">
                  <RefreshCw className="w-4 h-4 animate-spin text-emerald-400" />
                  Analyzing price history &amp; deal trends...
                </div>
              ) : (
                aiInsight
              )}
            </div>

            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => setShowAIModal(false)}
                className="px-4 py-2 bg-slate-800 text-xs font-medium text-white rounded-lg hover:bg-slate-700 transition"
              >
                Close Report
              </button>
            </div>
          </div>
        </div>
      )}

      {/* iOS Installation Guide Modal */}
      {showIOSModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-4">
          <div className="bg-[#111827] border border-slate-800 rounded-2xl w-full max-w-sm p-6 space-y-4 shadow-2xl">
            <h3 className="text-base font-bold text-white">Install on iPhone / iPad</h3>
            <p className="text-sm text-slate-300 leading-relaxed">
              1. Tap the <strong>Share</strong> button in your Safari browser toolbar.
              <br />
              2. Scroll down and tap <strong>Add to Home Screen</strong>.
            </p>
            <button
              type="button"
              onClick={() => setShowIOSModal(false)}
              className="w-full py-2 bg-blue-600 text-xs font-semibold text-white rounded-lg hover:bg-blue-500 transition"
            >
              Got it
            </button>
          </div>
        </div>
      )}

      {/* Chrome & Android Installation Guide Modal */}
      {showInstallGuideModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-4">
          <div className="bg-[#111827] border border-slate-800 rounded-2xl w-full max-w-sm p-6 space-y-4 shadow-2xl">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Smartphone className="w-5 h-5 text-emerald-400" />
                <h3 className="text-base font-bold text-white">Install App on Chrome</h3>
              </div>
              <button
                type="button"
                onClick={() => setShowInstallGuideModal(false)}
                className="text-slate-400 hover:text-white"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="space-y-3 text-sm text-slate-300 leading-relaxed">
              <p>
                <strong>On Chrome Mobile / Android:</strong>
                <br />
                Tap the menu <strong>(&#8942;)</strong> in Chrome and select{' '}
                <strong>&quot;Install app&quot;</strong>.
              </p>
              <p>
                <strong>On Desktop Chrome / Edge:</strong>
                <br />
                Click the <strong>Install</strong> icon in the address bar.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setShowInstallGuideModal(false)}
              className="w-full py-2 bg-emerald-600 text-xs font-semibold text-white rounded-lg hover:bg-emerald-500 transition"
            >
              Close
            </button>
          </div>
        </div>
      )}

      {/* Delete Product Confirmation Modal */}
      {productToDelete && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-4">
          <div className="bg-[#111827] border border-slate-800 rounded-2xl w-full max-w-md p-6 space-y-5 shadow-2xl">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-3">
                <div className="p-2.5 rounded-xl bg-rose-950/60 border border-rose-800/50 text-rose-400">
                  <Trash2 className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-base font-bold text-white">Delete Product Tracker?</h3>
                  <p className="text-xs text-slate-400">Stops tracking and removes stored history</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => !isDeleting && setProductToDelete(null)}
                className="text-slate-400 hover:text-white p-1 rounded-lg"
                disabled={isDeleting}
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="bg-[#0B0F17] p-3.5 rounded-xl border border-slate-800 space-y-1 text-xs">
              <span className="text-slate-400 block font-medium">Product to remove:</span>
              <p className="text-sm font-semibold text-white">{productToDelete.name}</p>
              <p className="text-[11px] font-mono text-slate-500 truncate">{productToDelete.url}</p>
            </div>

            <div className="flex items-center justify-end gap-2.5 pt-1">
              <button
                type="button"
                onClick={() => setProductToDelete(null)}
                disabled={isDeleting}
                className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-xs font-medium text-slate-300 rounded-lg transition disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmDelete}
                disabled={isDeleting}
                className="inline-flex items-center gap-1.5 px-4 py-2 bg-rose-600 hover:bg-rose-500 text-xs font-semibold text-white rounded-lg transition disabled:opacity-50"
              >
                {isDeleting ? (
                  <>
                    <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                    Deleting...
                  </>
                ) : (
                  <>
                    <Trash2 className="w-3.5 h-3.5" />
                    Delete Tracker
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Edit Product Modal */}
      {editingProduct && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-4">
          <div className="bg-[#111827] border border-slate-800 rounded-2xl w-full max-w-md p-6 space-y-5 shadow-2xl">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-3">
                <div className="p-2.5 rounded-xl bg-blue-600/15 border border-blue-500/30 text-blue-400">
                  <Edit3 className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-base font-bold text-white">Edit Product &amp; Prices</h3>
                  <p className="text-xs text-slate-400">Update baseline, current price, or category</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => !isSavingEdit && setEditingProduct(null)}
                className="text-slate-400 hover:text-white p-1 rounded-lg"
                disabled={isSavingEdit}
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleSaveEditProduct} className="space-y-4">
              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1">
                  Product Name
                </label>
                <input
                  type="text"
                  required
                  value={editName}
                  onChange={e => setEditName(e.target.value)}
                  disabled={isSavingEdit}
                  className="w-full bg-[#0B0F17] border border-slate-800 rounded-lg px-3.5 py-2 text-sm text-white placeholder-slate-600 focus:outline-none focus:border-blue-500"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">
                    Baseline Price (Rs.)
                  </label>
                  <input
                    type="number"
                    min="1"
                    step="1"
                    required
                    value={editBaselinePrice}
                    onChange={e => setEditBaselinePrice(e.target.value)}
                    disabled={isSavingEdit}
                    className="w-full bg-[#0B0F17] border border-slate-800 rounded-lg px-3.5 py-2 text-sm font-mono tabular-nums text-white placeholder-slate-600 focus:outline-none focus:border-blue-500"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">
                    Current Price (Rs.)
                  </label>
                  <input
                    type="number"
                    min="1"
                    step="1"
                    required
                    value={editCurrentPrice}
                    onChange={e => setEditCurrentPrice(e.target.value)}
                    disabled={isSavingEdit}
                    className="w-full bg-[#0B0F17] border border-slate-800 rounded-lg px-3.5 py-2 text-sm font-mono tabular-nums text-white placeholder-slate-600 focus:outline-none focus:border-blue-500"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1">
                  Category
                </label>
                <input
                  type="text"
                  value={editCategory}
                  onChange={e => setEditCategory(e.target.value)}
                  disabled={isSavingEdit}
                  placeholder="e.g. Personal Care, Electronics, Fashion"
                  className="w-full bg-[#0B0F17] border border-slate-800 rounded-lg px-3.5 py-2 text-sm text-white placeholder-slate-600 focus:outline-none focus:border-blue-500"
                />
              </div>

              {editError && (
                <div className="p-3 bg-rose-950/40 border border-rose-800/60 rounded-lg text-xs text-rose-300 flex items-center gap-2">
                  <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
                  <span>{editError}</span>
                </div>
              )}

              <div className="flex items-center justify-end gap-2.5 pt-2">
                <button
                  type="button"
                  onClick={() => setEditingProduct(null)}
                  disabled={isSavingEdit}
                  className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-xs font-medium text-slate-300 rounded-lg transition disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSavingEdit}
                  className="inline-flex items-center gap-1.5 px-4 py-2 bg-blue-600 hover:bg-blue-500 text-xs font-semibold text-white rounded-lg transition disabled:opacity-50"
                >
                  {isSavingEdit ? (
                    <>
                      <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                      Saving...
                    </>
                  ) : (
                    <>
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      Save Changes
                    </>
                  )}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Watch Website Portion Modal */}
      {showAddWatcherModal && (
        <AddWatcherModal
          onClose={() => setShowAddWatcherModal(false)}
          onCreated={(_watcher, allWatchers) => {
            setWatchers(allWatchers);
            setShowAddWatcherModal(false);
            setActiveTab('watchers');
          }}
        />
      )}
    </div>
  );
}
