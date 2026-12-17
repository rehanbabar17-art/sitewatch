/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useMemo, useState } from 'react';
import {
  Bell,
  BellRing,
  CheckCircle2,
  ChevronDown,
  Crosshair,
  ExternalLink,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  AlertCircle,
  AlertTriangle,
  X,
  Check
} from 'lucide-react';
import { PageWatcher } from '../types/watchers';
import { fetchJsonWithRetry } from '../utils/api';

interface PageWatchersViewProps {
  watchers: PageWatcher[];
  loading: boolean;
  ntfyConfigured: boolean;
  onUpdateWatchers: (next: PageWatcher[]) => void;
  onOpenAddModal: () => void;
}

type WatcherFilter = 'all' | 'changed' | 'active' | 'paused' | 'errors';

function getHostname(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

export default function PageWatchersView({
  watchers,
  loading,
  ntfyConfigured,
  onUpdateWatchers,
  onOpenAddModal
}: PageWatchersViewProps) {
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [searchTerm, setSearchTerm] = useState('');
  const [filterMode, setFilterMode] = useState<WatcherFilter>('all');
  const [checkingAll, setCheckingAll] = useState(false);
  const [checkingId, setCheckingId] = useState<string | null>(null);
  const [testingPush, setTestingPush] = useState(false);
  const [actionNotice, setActionNotice] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [watcherToDelete, setWatcherToDelete] = useState<PageWatcher | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [browserAlertsEnabled, setBrowserAlertsEnabled] = useState<boolean>(() => {
    if (typeof window === 'undefined' || !('Notification' in window)) return false;
    return window.Notification.permission === 'granted';
  });

  const unreadCount = watchers.filter(w => w.has_unread_change).length;
  const activeCount = watchers.filter(w => w.enabled).length;
  const totalChanges = watchers.reduce((sum, w) => sum + (w.change_count || 0), 0);

  const filteredWatchers = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return watchers.filter(w => {
      const matchesQuery =
        !q ||
        w.name.toLowerCase().includes(q) ||
        w.url.toLowerCase().includes(q) ||
        w.selector.toLowerCase().includes(q) ||
        w.last_text.toLowerCase().includes(q);
      if (!matchesQuery) return false;
      if (filterMode === 'changed') return w.has_unread_change || w.last_status === 'changed';
      if (filterMode === 'active') return w.enabled;
      if (filterMode === 'paused') return !w.enabled;
      if (filterMode === 'errors') return w.last_status === 'error' || w.last_status === 'selector_missing';
      return true;
    });
  }, [watchers, searchTerm, filterMode]);

  const fireBrowserAlert = (title: string, body: string) => {
    if (
      browserAlertsEnabled &&
      typeof window !== 'undefined' &&
      'Notification' in window &&
      window.Notification.permission === 'granted'
    ) {
      try {
        new window.Notification(title, { body });
      } catch {}
    }
  };

  const handleEnableBrowserAlerts = async () => {
    if (typeof window === 'undefined' || !('Notification' in window)) {
      setActionNotice({
        type: 'err',
        text: 'Browser desktop notifications are not supported in this browser.'
      });
      return;
    }
    const perm = await window.Notification.requestPermission();
    if (perm === 'granted') {
      setBrowserAlertsEnabled(true);
      setActionNotice({ type: 'ok', text: 'Browser notifications enabled for detected section changes.' });
      try {
        new window.Notification('Sitewatch Alerts Enabled', {
          body: 'You will be notified when any watched website section updates.'
        });
      } catch {}
    } else {
      setBrowserAlertsEnabled(false);
      setActionNotice({
        type: 'err',
        text: 'Browser notification permission was blocked. Enable it in browser site settings or configure NTFY_TOPIC.'
      });
    }
  };

  const handleTestNtfy = async () => {
    setTestingPush(true);
    setActionNotice(null);
    try {
      const res = await fetchJsonWithRetry<any>('/api/watchers/test-notification', { method: 'POST' }, 1);
      if (res.ok && res.data?.success) {
        setActionNotice({ type: 'ok', text: 'Test ntfy push notification sent.' });
      } else {
        setActionNotice({ type: 'err', text: res.data?.error || 'Could not send ntfy test.' });
      }
    } finally {
      setTestingPush(false);
    }
  };

  const handleCheckAll = async () => {
    setCheckingAll(true);
    setActionNotice(null);
    try {
      const res = await fetchJsonWithRetry<any>('/api/watchers/check-all', { method: 'POST' }, 1);
      if (res.ok && res.data?.success) {
        if (Array.isArray(res.data.watchers)) {
          onUpdateWatchers(res.data.watchers);
        }
        const changed = Number(res.data.changedCount || 0);
        const checked = Number(res.data.checkedCount || 0);
        if (changed > 0) {
          fireBrowserAlert(
            `Sitewatch: ${changed} section update${changed === 1 ? '' : 's'} detected`,
            'Open Page Sections to view the exact added and removed lines.'
          );
          setActionNotice({
            type: 'ok',
            text: `Checked ${checked} section(s): ${changed} change${changed === 1 ? '' : 's'} detected!`
          });
        } else {
          setActionNotice({
            type: 'ok',
            text: `Checked ${checked} active section(s). No content changes yet.`
          });
        }
      } else {
        setActionNotice({ type: 'err', text: res.data?.error || 'Failed to check sections.' });
      }
    } finally {
      setCheckingAll(false);
    }
  };

  const handleCheckSingle = async (w: PageWatcher) => {
    setCheckingId(w.id);
    setActionNotice(null);
    try {
      const res = await fetchJsonWithRetry<any>(`/api/watchers/${encodeURIComponent(w.id)}/check`, {
        method: 'POST'
      }, 1);
      if (res.ok && res.data?.success) {
        if (Array.isArray(res.data.watchers)) {
          onUpdateWatchers(res.data.watchers);
        }
        if (res.data.changed) {
          setExpandedId(w.id);
          fireBrowserAlert(`Change detected: ${w.name}`, `Tracked section "${w.selector}" updated.`);
          setActionNotice({ type: 'ok', text: `Change detected on "${w.name}"!` });
        } else if (res.data.error) {
          setActionNotice({
            type: res.data.error.includes('GitHub Actions') ? 'ok' : 'err',
            text: res.data.error
          });
        } else {
          setActionNotice({ type: 'ok', text: `"${w.name}" is unchanged.` });
        }
      } else {
        setActionNotice({ type: 'err', text: res.data?.error || 'Check failed.' });
      }
    } finally {
      setCheckingId(null);
    }
  };

  const handleToggleEnabled = async (w: PageWatcher) => {
    const res = await fetchJsonWithRetry<any>(
      `/api/watchers/${encodeURIComponent(w.id)}/update`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: !w.enabled })
      },
      1
    );
    if (res.ok && res.data?.watchers) {
      onUpdateWatchers(res.data.watchers);
    }
  };

  const handleMarkRead = async (w: PageWatcher) => {
    const res = await fetchJsonWithRetry<any>(
      `/api/watchers/${encodeURIComponent(w.id)}/mark-read`,
      { method: 'POST' },
      1
    );
    if (res.ok && res.data?.watchers) {
      onUpdateWatchers(res.data.watchers);
    }
  };

  const handleConfirmDelete = async () => {
    if (!watcherToDelete) return;
    setDeleting(true);
    try {
      const res = await fetchJsonWithRetry<any>(
        `/api/watchers/${encodeURIComponent(watcherToDelete.id)}/delete`,
        { method: 'POST' },
        1
      );
      if (res.ok && Array.isArray(res.data?.watchers)) {
        onUpdateWatchers(res.data.watchers);
        if (expandedId === watcherToDelete.id) setExpandedId(null);
        setWatcherToDelete(null);
      }
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Section Header & Actions */}
      <section className="flex flex-col lg:flex-row lg:items-end justify-between gap-4">
        <div className="space-y-1">
          <h1 className="text-xl sm:text-2xl font-bold tracking-tight text-white [text-wrap:balance]">
            Website Portion Watchers
          </h1>
          <p className="text-sm text-slate-400">
            Track a specific CSS section of any webpage and receive push or browser alerts whenever that text changes.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={handleEnableBrowserAlerts}
            className={`inline-flex items-center gap-1.5 rounded-lg border px-3 py-2 text-xs font-medium transition whitespace-nowrap shrink-0 ${
              browserAlertsEnabled
                ? 'border-emerald-500/40 bg-emerald-600/15 text-emerald-300'
                : 'border-slate-700/80 bg-[#111827] text-slate-200 hover:bg-slate-800'
            }`}
          >
            <Bell className="w-3.5 h-3.5" />
            {browserAlertsEnabled ? 'Browser Alerts Active' : 'Enable Browser Alerts'}
          </button>

          {ntfyConfigured && (
            <button
              type="button"
              onClick={handleTestNtfy}
              disabled={testingPush}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700/80 bg-[#111827] px-3 py-2 text-xs font-medium text-slate-200 hover:bg-slate-800 transition whitespace-nowrap shrink-0 disabled:opacity-50"
            >
              <BellRing className="w-3.5 h-3.5 text-sky-400" />
              {testingPush ? 'Sending...' : 'Test ntfy Push'}
            </button>
          )}

          <button
            type="button"
            onClick={handleCheckAll}
            disabled={checkingAll || activeCount === 0}
            className="inline-flex items-center gap-1.5 rounded-lg border border-blue-500/40 bg-blue-600/15 px-3.5 py-2 text-xs font-semibold text-blue-300 hover:bg-blue-600/25 hover:text-white transition whitespace-nowrap shrink-0 disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${checkingAll ? 'animate-spin' : ''}`} />
            {checkingAll ? 'Checking Sections...' : 'Check All Sections'}
          </button>
        </div>
      </section>

      {/* Notification Channel Info / Action Banner */}
      {!ntfyConfigured && (
        <div className="rounded-xl border border-slate-800 bg-[#111827] px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
          <span className="text-slate-300">
            <strong className="text-white">Shared ntfy alerts:</strong> Scheduled GitHub Actions runs check these watched sections using your repository&apos;s <code className="font-mono text-blue-300">NTFY_TOPIC</code> secret and Backblaze B2 storage. Enable Browser Alerts above for live desktop notifications while browsing.
          </span>
        </div>
      )}

      {actionNotice && (
        <div
          className={`rounded-xl border px-4 py-2.5 flex items-center justify-between gap-3 text-xs ${
            actionNotice.type === 'ok'
              ? 'border-emerald-500/40 bg-emerald-950/20 text-emerald-300'
              : 'border-rose-500/40 bg-rose-950/20 text-rose-300'
          }`}
        >
          <span className="flex items-center gap-2">
            {actionNotice.type === 'ok' ? (
              <CheckCircle2 className="w-4 h-4 shrink-0" />
            ) : (
              <AlertTriangle className="w-4 h-4 shrink-0" />
            )}
            {actionNotice.text}
          </span>
          <button
            type="button"
            onClick={() => setActionNotice(null)}
            className="text-slate-400 hover:text-white"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* KPI Strip */}
      <section className="rounded-xl border border-slate-800/90 bg-[#111827] grid grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 lg:divide-x divide-slate-800/80">
        <div className="px-5 py-4 flex items-baseline justify-between gap-2">
          <span className="text-xs font-medium text-slate-400">Watched Sections</span>
          <span className="text-2xl font-bold font-mono tabular-nums text-white">{watchers.length}</span>
        </div>
        <div className="px-5 py-4 flex items-baseline justify-between gap-2 border-l border-slate-800/80 lg:border-l-0">
          <span className="text-xs font-medium text-slate-400">Active Monitors</span>
          <span className="text-2xl font-bold font-mono tabular-nums text-emerald-400">{activeCount}</span>
        </div>
        <div className="px-5 py-4 flex items-baseline justify-between gap-2">
          <span className="text-xs font-medium text-slate-400">Unread Changes</span>
          <span
            className={`text-2xl font-bold font-mono tabular-nums ${
              unreadCount > 0 ? 'text-amber-400' : 'text-slate-300'
            }`}
          >
            {unreadCount}
          </span>
        </div>
        <div className="px-5 py-4 flex items-baseline justify-between gap-2 border-l border-slate-800/80 lg:border-l-0">
          <span className="text-xs font-medium text-slate-400">Total Changes Logged</span>
          <span className="text-2xl font-bold font-mono tabular-nums text-blue-400">{totalChanges}</span>
        </div>
      </section>

      {/* Search & Status Filters */}
      <section className="flex flex-col md:flex-row md:items-center justify-between gap-3">
        <div className="relative flex-1 max-w-md">
          <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 w-4 h-4 text-slate-500" />
          <input
            type="text"
            placeholder="Search watchers, selectors, or tracked text..."
            value={searchTerm}
            onChange={e => setSearchTerm(e.target.value)}
            className="w-full bg-[#111827] border border-slate-800 rounded-lg pl-10 pr-9 py-2 text-sm text-slate-100 placeholder-slate-500 focus:outline-none focus:border-blue-500 transition"
          />
          {searchTerm && (
            <button
              type="button"
              onClick={() => setSearchTerm('')}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-slate-500 hover:text-slate-200"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>

        <div className="inline-flex items-center bg-[#111827] border border-slate-800 rounded-lg p-1 overflow-x-auto">
          {(
            [
              ['all', `All (${watchers.length})`],
              ['changed', `Changed (${unreadCount})`],
              ['active', `Active (${activeCount})`],
              ['paused', `Paused (${watchers.length - activeCount})`],
              ['errors', 'Issues']
            ] as [WatcherFilter, string][]
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => setFilterMode(key)}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition whitespace-nowrap shrink-0 ${
                filterMode === key
                  ? 'bg-slate-800 text-white'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </section>

      {/* Watchers List */}
      <section className="space-y-3">
        {loading ? (
          <div className="space-y-3">
            {[0, 1].map(idx => (
              <div
                key={idx}
                className="h-24 rounded-xl border border-slate-800/80 bg-[#111827] animate-pulse"
              />
            ))}
          </div>
        ) : filteredWatchers.length === 0 ? (
          <div className="text-center py-16 bg-[#111827] rounded-xl border border-slate-800/90 p-8 space-y-3">
            <Crosshair className="w-10 h-10 text-slate-600 mx-auto" />
            <div className="space-y-1">
              <h2 className="text-sm font-semibold text-slate-200">
                {watchers.length === 0
                  ? 'No website portions watched yet'
                  : 'No watchers match your filter'}
              </h2>
              <p className="text-xs text-slate-400 max-w-md mx-auto">
                Pick any section of any website (such as an announcement box, admission notice, status badge, or schedule table) to get notified the moment its content updates.
              </p>
            </div>
            {watchers.length === 0 ? (
              <button
                type="button"
                onClick={onOpenAddModal}
                className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-500 transition"
              >
                <Plus className="w-3.5 h-3.5" />
                Watch First Website Section
              </button>
            ) : (
              <button
                type="button"
                onClick={() => {
                  setSearchTerm('');
                  setFilterMode('all');
                }}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 transition"
              >
                Reset Filters
              </button>
            )}
          </div>
        ) : (
          <div className="space-y-2.5">
            {filteredWatchers.map(w => {
              const isExpanded = expandedId === w.id;
              const isChanged = w.has_unread_change || w.last_status === 'changed';
              const hasError = w.last_status === 'error' || w.last_status === 'selector_missing';
              const host = getHostname(w.url);
              const latestChangeEvent = w.history.find(h => h.event === 'changed');

              return (
                <article
                  key={w.id}
                  data-watcher-id={w.id}
                  data-expanded={isExpanded ? 'true' : 'false'}
                  className={`rounded-xl border transition-colors overflow-hidden ${
                    isExpanded
                      ? 'border-blue-500/60 bg-[#111827]'
                      : isChanged
                      ? 'border-amber-500/45 bg-amber-950/10 hover:border-amber-500/70'
                      : hasError
                      ? 'border-rose-500/40 bg-rose-950/10'
                      : 'border-slate-800/90 bg-[#111827] hover:border-slate-700'
                  }`}
                >
                  {/* Clickable Watcher Box */}
                  <div
                    role="button"
                    tabIndex={0}
                    aria-expanded={isExpanded}
                    onClick={() => setExpandedId(prev => (prev === w.id ? null : w.id))}
                    onKeyDown={e => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        setExpandedId(prev => (prev === w.id ? null : w.id));
                      }
                    }}
                    className="p-4 sm:px-5 sm:py-4 cursor-pointer select-none focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/70"
                  >
                    <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
                      <div className="min-w-0 flex-1 space-y-1.5">
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-slate-400">
                          {host && <span className="font-mono text-slate-300">{host}</span>}
                          <span aria-hidden="true">&middot;</span>
                          <span className="font-mono text-[11px] text-blue-400 truncate max-w-xs">
                            {w.selector}
                          </span>
                          <span aria-hidden="true">&middot;</span>
                          <span className="font-mono tabular-nums">
                            Checked {w.last_checked_at || 'never'}
                          </span>
                        </div>

                        <h3 className="text-sm sm:text-[15px] font-semibold text-white leading-snug break-words">
                          {w.name}
                        </h3>

                        <p className="text-xs text-slate-400 line-clamp-1 font-mono">
                          {w.last_error ? w.last_error : w.last_text || '(empty section)'}
                        </p>
                      </div>

                      <div className="flex flex-wrap items-center justify-between lg:justify-end gap-3 shrink-0">
                        {/* Status text */}
                        <div className="text-xs mr-1">
                          {!w.enabled ? (
                            <span className="text-slate-400 font-medium">Paused</span>
                          ) : hasError ? (
                            <span className="inline-flex items-center gap-1 font-semibold text-rose-400">
                              <AlertCircle className="w-3.5 h-3.5" />
                              {w.last_status === 'selector_missing' ? 'Section Missing' : 'Check Error'}
                            </span>
                          ) : isChanged ? (
                            <span className="inline-flex items-center gap-1 font-semibold text-amber-400">
                              <BellRing className="w-3.5 h-3.5" />
                              Changed
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 font-medium text-emerald-400">
                              <CheckCircle2 className="w-3.5 h-3.5" />
                              Unchanged
                            </span>
                          )}
                        </div>

                        {/* Actions (stopPropagation so they don't toggle accordion) */}
                        <div className="flex items-center gap-1.5">
                          {w.has_unread_change && (
                            <button
                              type="button"
                              onClick={e => {
                                e.stopPropagation();
                                handleMarkRead(w);
                              }}
                              className="inline-flex items-center gap-1 rounded-lg border border-amber-500/40 bg-amber-500/15 px-2.5 py-1.5 text-xs font-medium text-amber-300 hover:bg-amber-500/25 transition whitespace-nowrap"
                              title="Mark change as read"
                            >
                              <Check className="w-3.5 h-3.5" />
                              Mark Read
                            </button>
                          )}

                          <button
                            type="button"
                            onClick={e => {
                              e.stopPropagation();
                              handleCheckSingle(w);
                            }}
                            disabled={checkingId === w.id}
                            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700/80 bg-slate-800/80 px-2.5 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700 hover:text-white transition whitespace-nowrap disabled:opacity-50"
                            title="Check this section now"
                          >
                            <RefreshCw
                              className={`w-3.5 h-3.5 ${checkingId === w.id ? 'animate-spin text-blue-400' : ''}`}
                            />
                            Check
                          </button>

                          <a
                            href={w.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            onClick={e => e.stopPropagation()}
                            data-open-link="true"
                            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700/90 bg-slate-800/80 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700 hover:text-white transition whitespace-nowrap shrink-0"
                            title="Open page in a new tab"
                          >
                            <ExternalLink className="w-3.5 h-3.5 text-blue-400" />
                            Open Link
                          </a>

                          <button
                            type="button"
                            onClick={e => {
                              e.stopPropagation();
                              handleToggleEnabled(w);
                            }}
                            className="p-2 text-slate-400 hover:text-white hover:bg-slate-800 rounded-lg transition"
                            title={w.enabled ? 'Pause watcher' : 'Resume watcher'}
                          >
                            {w.enabled ? <Pause className="w-4 h-4" /> : <Play className="w-4 h-4" />}
                          </button>

                          <button
                            type="button"
                            onClick={e => {
                              e.stopPropagation();
                              setWatcherToDelete(w);
                            }}
                            className="p-2 text-slate-400 hover:text-rose-400 hover:bg-slate-800 rounded-lg transition"
                            title="Delete watcher"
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

                  {/* Inline Diff & History Panel directly beneath clicked watcher */}
                  {isExpanded && (
                    <div
                      data-inline-diff="true"
                      className="border-t border-slate-800/90 bg-[#0D131F] p-4 sm:p-5 space-y-5"
                    >
                      {w.last_error && (
                        <div className="p-3 rounded-lg border border-rose-500/40 bg-rose-950/25 text-xs text-rose-300 flex items-center gap-2">
                          <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
                          <span>{w.last_error}</span>
                        </div>
                      )}

                      {latestChangeEvent && (
                        <div className="space-y-2">
                          <div className="flex items-center justify-between text-xs">
                            <span className="font-semibold uppercase tracking-wider text-amber-400">
                              Latest Detected Change &middot; {latestChangeEvent.timestamp}
                            </span>
                            <span className="text-[11px] text-slate-400">
                              {latestChangeEvent.notified ? 'Push notification sent' : 'Recorded in dashboard'}
                            </span>
                          </div>
                          <div className="rounded-lg border border-slate-800 bg-[#0B0F17] p-3.5 space-y-2 text-xs font-mono max-h-60 overflow-y-auto subtle-scrollbar">
                            {latestChangeEvent.removed_lines.map((line, i) => (
                              <div
                                key={`rem-${i}`}
                                className="text-rose-300 bg-rose-950/35 px-2 py-1 rounded break-words"
                              >
                                - {line}
                              </div>
                            ))}
                            {latestChangeEvent.added_lines.map((line, i) => (
                              <div
                                key={`add-${i}`}
                                className="text-emerald-300 bg-emerald-950/35 px-2 py-1 rounded break-words"
                              >
                                + {line}
                              </div>
                            ))}
                            {latestChangeEvent.removed_lines.length === 0 &&
                              latestChangeEvent.added_lines.length === 0 && (
                                <div className="text-slate-400">
                                  Content updated (whitespace or minor text edit).
                                </div>
                              )}
                          </div>
                        </div>
                      )}

                      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
                        {/* Current Snapshot */}
                        <div className="lg:col-span-7 space-y-2">
                          <div className="flex items-center justify-between text-xs">
                            <span className="font-semibold uppercase tracking-wider text-slate-400">
                              Current Tracked Portion Snapshot
                            </span>
                            <span className="text-[11px] text-slate-500 font-mono tabular-nums">
                              {w.matched_count} matched &middot; {w.last_text.length} chars
                            </span>
                          </div>
                          <pre className="rounded-lg border border-slate-800 bg-[#0B0F17] p-3.5 text-xs font-mono text-slate-200 whitespace-pre-wrap break-words max-h-60 overflow-y-auto subtle-scrollbar">
                            {w.last_text || '(No text extracted)'}
                          </pre>
                        </div>

                        {/* Change Timeline */}
                        <div className="lg:col-span-5 border-t lg:border-t-0 lg:border-l border-slate-800/80 pt-4 lg:pt-0 lg:pl-5 space-y-2">
                          <div className="flex items-center justify-between text-xs">
                            <span className="font-semibold uppercase tracking-wider text-slate-400">
                              Change History
                            </span>
                            <span className="text-[11px] text-slate-500 font-mono tabular-nums">
                              {w.change_count} change{w.change_count === 1 ? '' : 's'}
                            </span>
                          </div>
                          <div className="max-h-60 overflow-y-auto subtle-scrollbar divide-y divide-slate-800/70 pr-1">
                            {w.history.map(ev => (
                              <div key={ev.id} className="py-2 first:pt-0 text-xs space-y-0.5">
                                <div className="flex items-center justify-between gap-2">
                                  <span className="font-mono text-[11px] text-slate-400">
                                    {ev.timestamp}
                                  </span>
                                  <span
                                    className={`text-[11px] font-medium ${
                                      ev.event === 'changed' ? 'text-amber-400' : 'text-slate-400'
                                    }`}
                                  >
                                    {ev.event === 'changed'
                                      ? ev.notified
                                        ? 'Changed · Notified'
                                        : 'Changed'
                                      : 'Baseline captured'}
                                  </span>
                                </div>
                                {ev.event === 'changed' && (
                                  <p className="text-[11px] text-slate-300 font-mono truncate">
                                    {ev.added_lines[0]
                                      ? `+ ${ev.added_lines[0]}`
                                      : ev.removed_lines[0]
                                      ? `- ${ev.removed_lines[0]}`
                                      : 'Text updated'}
                                  </p>
                                )}
                              </div>
                            ))}
                          </div>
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

      {/* Delete Confirmation Modal */}
      {watcherToDelete && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 backdrop-blur-sm p-4">
          <div className="bg-[#111827] border border-slate-800 rounded-2xl w-full max-w-md p-6 space-y-5 shadow-2xl">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-3">
                <div className="p-2.5 rounded-xl bg-rose-950/60 border border-rose-800/50 text-rose-400">
                  <Trash2 className="w-5 h-5" />
                </div>
                <div>
                  <h3 className="text-base font-bold text-white">Delete Section Watcher?</h3>
                  <p className="text-xs text-slate-400">Stops change monitoring for this portion</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => !deleting && setWatcherToDelete(null)}
                className="text-slate-400 hover:text-white p-1"
                disabled={deleting}
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="bg-[#0B0F17] p-3.5 rounded-xl border border-slate-800 space-y-1 text-xs">
              <p className="text-sm font-semibold text-white">{watcherToDelete.name}</p>
              <p className="text-[11px] font-mono text-blue-400 truncate">{watcherToDelete.selector}</p>
              <p className="text-[11px] font-mono text-slate-500 truncate">{watcherToDelete.url}</p>
            </div>

            <div className="flex items-center justify-end gap-2.5">
              <button
                type="button"
                onClick={() => setWatcherToDelete(null)}
                disabled={deleting}
                className="px-4 py-2 bg-slate-800 hover:bg-slate-700 text-xs font-medium text-slate-300 rounded-lg transition disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConfirmDelete}
                disabled={deleting}
                className="inline-flex items-center gap-1.5 px-4 py-2 bg-rose-600 hover:bg-rose-500 text-xs font-semibold text-white rounded-lg transition disabled:opacity-50"
              >
                {deleting ? 'Deleting...' : 'Delete Watcher'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
