/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  X,
  Globe,
  RefreshCw,
  Search,
  CheckCircle2,
  AlertTriangle,
  Crosshair,
  Plus,
  MousePointerClick,
  ArrowUpRight,
  Layers
} from 'lucide-react';
import { DetectedSection, PageWatcher } from '../types/watchers';
import { fetchJsonWithRetry } from '../utils/api';

interface AddWatcherModalProps {
  onClose: () => void;
  onCreated: (watcher: PageWatcher, allWatchers: PageWatcher[]) => void;
}

type PickerTab = 'visual' | 'blocks' | 'selector';

function normalizePreviewText(raw: string, ignoreWhitespace: boolean): string {
  const cleaned = raw.replace(/\u00a0/g, ' ').replace(/\r\n?/g, '\n');
  if (!ignoreWhitespace) return cleaned.trim().slice(0, 15000);
  return cleaned
    .split('\n')
    .map(l => l.replace(/[ \t\f\v]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
    .slice(0, 15000);
}

export default function AddWatcherModal({ onClose, onCreated }: AddWatcherModalProps) {
  const [url, setUrl] = useState('');
  const [name, setName] = useState('');
  const [selector, setSelector] = useState('');
  const [selectorLabel, setSelectorLabel] = useState('');
  const [intervalMinutes] = useState(30);
  const [ignoreWhitespace, setIgnoreWhitespace] = useState(true);

  const [inspecting, setInspecting] = useState(false);
  const [testingSelector, setTestingSelector] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  const [inspectedUrl, setInspectedUrl] = useState('');
  const [visualHtml, setVisualHtml] = useState('');
  const [liveFrameUrl, setLiveFrameUrl] = useState('');
  const [sections, setSections] = useState<DetectedSection[]>([]);
  const [sectionSearch, setSectionSearch] = useState('');
  const [previewText, setPreviewText] = useState('');
  const [matchedCount, setMatchedCount] = useState<number | null>(null);
  const [pickerTab, setPickerTab] = useState<PickerTab>('visual');

  const [hoverInfo, setHoverInfo] = useState<{ selector: string; excerpt: string } | null>(null);
  const [canExpandParent, setCanExpandParent] = useState(false);

  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const hoveredElRef = useRef<Element | null>(null);
  const selectedElRef = useRef<Element | null>(null);
  const ignoreWhitespaceRef = useRef(ignoreWhitespace);
  ignoreWhitespaceRef.current = ignoreWhitespace;
  const observerCleanupRef = useRef<(() => void) | null>(null);

  const filteredSections = useMemo(() => {
    const q = sectionSearch.trim().toLowerCase();
    if (!q) return sections;
    return sections.filter(
      s =>
        s.textPreview.toLowerCase().includes(q) ||
        s.selector.toLowerCase().includes(q) ||
        s.label.toLowerCase().includes(q)
    );
  }, [sections, sectionSearch]);

  const isLikelyDynamicTokenClient = (token: string): boolean => {
    if (!token || token.length > 40) return true;
    if (/^[a-f0-9]{6,}$/i.test(token)) return true;
    if (/^css-[a-z0-9]+$/i.test(token)) return true;
    if (/^sc-[a-z0-9]+$/i.test(token)) return true;
    if (/^_[a-z0-9]{5,}$/i.test(token)) return true;
    if (/[0-9]{4,}/.test(token)) return true;
    return false;
  };

  const escapeCssIdent = (ident: string): string => ident.replace(/([^\w-])/g, '\\$1');

  const computeUniqueSelectorClient = (doc: Document, el: Element): string => {
    const existing = el.getAttribute('data-sw-selector');
    if (existing) return existing;

    const parts: string[] = [];
    let current: Element | null = el;
    while (current && current.tagName.toLowerCase() !== 'html') {
      const tag = current.tagName.toLowerCase();
      const idAttr = current.getAttribute('id')?.trim();
      if (idAttr && /^[a-zA-Z][\w-]*$/.test(idAttr) && !isLikelyDynamicTokenClient(idAttr)) {
        const idSel = `#${escapeCssIdent(idAttr)}`;
        try {
          if (doc.querySelectorAll(idSel).length === 1) {
            parts.unshift(idSel);
            return parts.join(' > ');
          }
        } catch {}
      }
      if (tag === 'body') {
        parts.unshift('body');
        break;
      }
      const parent: Element | null = current.parentElement;
      if (!parent) break;
      const sameTag = Array.from(parent.children).filter(c => c.tagName.toLowerCase() === tag);
      let step = tag;
      const clsList = (current.getAttribute('class') || '')
        .trim()
        .split(/\s+/)
        .filter(c => /^[a-zA-Z][\w-]*$/.test(c) && !isLikelyDynamicTokenClient(c) && !c.includes(':'));
      if (clsList.length > 0) {
        const firstClassSel = `${tag}.${escapeCssIdent(clsList[0])}`;
        try {
          const matchingSiblings = Array.from(parent.children).filter(c => c.matches(firstClassSel));
          if (matchingSiblings.length === 1) {
            step = firstClassSel;
          } else if (sameTag.length > 1) {
            step = `${tag}:nth-of-type(${sameTag.indexOf(current) + 1})`;
          }
        } catch {
          if (sameTag.length > 1) {
            step = `${tag}:nth-of-type(${sameTag.indexOf(current) + 1})`;
          }
        }
      } else if (sameTag.length > 1) {
        step = `${tag}:nth-of-type(${sameTag.indexOf(current) + 1})`;
      }
      parts.unshift(step);
      current = parent;
      const candidate = parts.join(' > ');
      try {
        if (doc.querySelectorAll(candidate).length === 1) {
          return candidate;
        }
      } catch {}
    }
    return parts.join(' > ') || 'body';
  };

  const findSelectableAncestor = (startEl: Element | null, doc?: Document | null): Element | null => {
    let curr: Element | null = startEl;
    while (curr && curr.tagName.toLowerCase() !== 'html') {
      if (curr.hasAttribute('data-sw-selector')) {
        return curr;
      }
      if (doc && curr.tagName.toLowerCase() !== 'body') {
        const txt = ((curr as HTMLElement).innerText || curr.textContent || '').trim();
        if (txt.length > 0) {
          return curr;
        }
      }
      curr = curr.parentElement;
    }
    return null;
  };

  const applySelectionInFrame = (el: Element | null) => {
    const doc = iframeRef.current?.contentDocument;
    if (selectedElRef.current) {
      selectedElRef.current.removeAttribute('data-sw-selected');
    }
    selectedElRef.current = el;

    if (!el || !doc) {
      setCanExpandParent(false);
      return;
    }

    el.setAttribute('data-sw-selected', 'true');
    const sel = el.getAttribute('data-sw-selector') || computeUniqueSelectorClient(doc, el);
    el.setAttribute('data-sw-selector', sel);
    const text = normalizePreviewText(
      (el as HTMLElement).innerText || el.textContent || '',
      ignoreWhitespaceRef.current
    );

    let matches = 1;
    try {
      if (sel) matches = doc.querySelectorAll(sel).length || 1;
    } catch {
      matches = 1;
    }

    setSelector(sel);
    setSelectorLabel(`<${el.tagName.toLowerCase()}>`);
    setPreviewText(text);
    setMatchedCount(matches);
    setError('');

    const parentWithSel = findSelectableAncestor(el.parentElement, doc);
    setCanExpandParent(Boolean(parentWithSel && parentWithSel.tagName.toLowerCase() !== 'body'));
  };

  const handleExpandToParent = () => {
    const doc = iframeRef.current?.contentDocument;
    if (!selectedElRef.current) return;
    const parentEl = findSelectableAncestor(selectedElRef.current.parentElement, doc);
    if (parentEl) {
      applySelectionInFrame(parentEl);
      parentEl.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  };

  const refreshLiveSectionsFromDoc = (doc: Document) => {
    try {
      const candidates = doc.querySelectorAll(
        'h1, h2, h3, main, section, article, aside, header, footer, table, ul, ol, blockquote, div[id], div[class], p, span[id], span[class]'
      );
      const seenText = new Set<string>();
      const detected: DetectedSection[] = [];
      candidates.forEach(el => {
        if (detected.length >= 60) return;
        const text = normalizePreviewText((el as HTMLElement).innerText || el.textContent || '', true);
        if (text.length < 3 || text.length > 2500 || seenText.has(text)) return;
        seenText.add(text);
        const sel = computeUniqueSelectorClient(doc, el);
        el.setAttribute('data-sw-selector', sel);
        detected.push({
          selector: sel,
          tag: el.tagName.toLowerCase(),
          label: `<${el.tagName.toLowerCase()}>`,
          textPreview: text.length > 220 ? text.slice(0, 220) + '…' : text,
          fullText: text,
          textLength: text.length,
          matchCount: 1
        });
      });
      if (detected.length > 0) {
        setSections(detected);
      }
    } catch {}
  };

  const attachPickerListeners = () => {
    const doc = iframeRef.current?.contentDocument;
    if (!doc || !doc.documentElement) return;
    if (liveFrameUrl && (!doc.URL || doc.URL === 'about:blank')) return;
    if (doc.documentElement.getAttribute('data-sw-listeners') === '1') return;
    doc.documentElement.setAttribute('data-sw-listeners', '1');

    if (observerCleanupRef.current) {
      observerCleanupRef.current();
      observerCleanupRef.current = null;
    }

    const handleMouseOver = (e: Event) => {
      const target = findSelectableAncestor(e.target as Element | null, doc);
      if (hoveredElRef.current && hoveredElRef.current !== target) {
        hoveredElRef.current.removeAttribute('data-sw-hover');
      }
      if (!target || target.tagName.toLowerCase() === 'body') {
        hoveredElRef.current = null;
        setHoverInfo(null);
        return;
      }
      hoveredElRef.current = target;
      target.setAttribute('data-sw-hover', 'true');
      const sel = target.getAttribute('data-sw-selector') || computeUniqueSelectorClient(doc, target);
      target.setAttribute('data-sw-selector', sel);
      const rawText = ((target as HTMLElement).innerText || target.textContent || '')
        .replace(/\s+/g, ' ')
        .trim();
      setHoverInfo({
        selector: sel,
        excerpt: rawText.length > 75 ? rawText.slice(0, 75) + '…' : rawText
      });
    };

    const handleMouseOut = () => {
      if (hoveredElRef.current) {
        hoveredElRef.current.removeAttribute('data-sw-hover');
        hoveredElRef.current = null;
      }
      setHoverInfo(null);
    };

    const handleClick = (e: Event) => {
      e.preventDefault();
      e.stopPropagation();
      const target = findSelectableAncestor(e.target as Element | null, doc);
      if (target) {
        applySelectionInFrame(target);
      }
    };

    doc.addEventListener('mouseover', handleMouseOver, true);
    doc.addEventListener('mouseout', handleMouseOut, true);
    doc.addEventListener('click', handleClick, true);

    if (liveFrameUrl && doc.body) {
      refreshLiveSectionsFromDoc(doc);
      let debounceId: number | null = null;
      const obs = new MutationObserver(() => {
        if (debounceId) window.clearTimeout(debounceId);
        debounceId = window.setTimeout(() => refreshLiveSectionsFromDoc(doc), 400);
      });
      obs.observe(doc.body, { childList: true, subtree: true, characterData: true });
      const initialTimer = window.setTimeout(() => refreshLiveSectionsFromDoc(doc), 1000);
      const secondaryTimer = window.setTimeout(() => refreshLiveSectionsFromDoc(doc), 2500);
      observerCleanupRef.current = () => {
        obs.disconnect();
        if (debounceId) window.clearTimeout(debounceId);
        window.clearTimeout(initialTimer);
        window.clearTimeout(secondaryTimer);
      };
    }
  };

  useEffect(() => {
    if (!visualHtml && !liveFrameUrl) return;
    const timer = window.setTimeout(() => {
      attachPickerListeners();
    }, 100);
    return () => {
      window.clearTimeout(timer);
      if (observerCleanupRef.current) {
        observerCleanupRef.current();
        observerCleanupRef.current = null;
      }
    };
  }, [visualHtml, liveFrameUrl]);

  const normalizeInputUrl = (raw: string): string => {
    const trimmed = raw.trim();
    if (!trimmed) return '';
    if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
      return `https://${trimmed}`;
    }
    return trimmed;
  };

  const handleOpenWebpage = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const targetUrl = normalizeInputUrl(url);
    if (!targetUrl) {
      setError('Please enter a valid website URL first.');
      return;
    }
    if (targetUrl !== url) setUrl(targetUrl);
    setInspecting(true);
    setError('');
    setVisualHtml('');
    setLiveFrameUrl('');
    setSections([]);
    setSelector('');
    setSelectorLabel('');
    setPreviewText('');
    setMatchedCount(null);
    hoveredElRef.current = null;
    selectedElRef.current = null;
    setHoverInfo(null);
    setCanExpandParent(false);

    try {
      const res = await fetchJsonWithRetry<any>(
        '/api/watchers/preview',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            url: targetUrl,
            selector: selector.trim() || undefined,
            ignore_whitespace: ignoreWhitespace,
            include_visual: true
          })
        },
        1
      );
      if (res.ok && res.data?.success) {
        setInspectedUrl(res.data.finalUrl || targetUrl);
        setVisualHtml(res.data.visualHtml || '');
        setLiveFrameUrl(res.data.liveFrameUrl || '');
        setSections(Array.isArray(res.data.sections) ? res.data.sections : []);
        if (!name.trim() && res.data.pageTitle) {
          setName(res.data.pageTitle);
        }
        if (res.data.preview) {
          setPreviewText(res.data.preview.text || '');
          setMatchedCount(res.data.preview.matchedCount ?? 0);
        } else {
          setPreviewText('');
          setMatchedCount(null);
        }
      } else {
        setVisualHtml('');
        setLiveFrameUrl('');
        setSections([]);
        setError(res.data?.error || 'Could not load this webpage. Please check the URL and try again.');
      }
    } catch (err: any) {
      setVisualHtml('');
      setLiveFrameUrl('');
      setSections([]);
      setError(err?.message || 'Network error while loading webpage.');
    } finally {
      setInspecting(false);
    }
  };

  const handleMonitorEntirePage = async () => {
    const targetUrl = inspectedUrl || normalizeInputUrl(url);
    if (!targetUrl) {
      setError('Please enter a website URL first.');
      return;
    }
    setSelector('body');
    setSelectorLabel('Entire Page (body)');
    setMatchedCount(1);
    setError('');

    const doc = iframeRef.current?.contentDocument;
    if (doc?.body) {
      if (selectedElRef.current) {
        selectedElRef.current.removeAttribute('data-sw-selected');
      }
      selectedElRef.current = doc.body;
      doc.body.setAttribute('data-sw-selected', 'true');
      const fullText = normalizePreviewText(
        doc.body.innerText || doc.body.textContent || '',
        ignoreWhitespaceRef.current
      );
      if (fullText) {
        setPreviewText(fullText);
        return;
      }
    }

    setTestingSelector(true);
    try {
      const res = await fetchJsonWithRetry<any>(
        '/api/watchers/preview',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            url: targetUrl,
            selector: 'body',
            ignore_whitespace: ignoreWhitespace,
            include_visual: false
          })
        },
        1
      );
      if (res.ok && res.data?.success && res.data.preview) {
        setPreviewText(res.data.preview.text || '');
        setMatchedCount(res.data.preview.matchedCount ?? 1);
      }
    } catch {} finally {
      setTestingSelector(false);
    }
  };

  const handleTestSelector = async () => {
    const targetUrl = inspectedUrl || url.trim();
    if (!targetUrl || !selector.trim()) {
      setError('Enter both a website URL and a CSS selector to test.');
      return;
    }

    const doc = iframeRef.current?.contentDocument;
    if (liveFrameUrl && doc) {
      try {
        const matched = doc.querySelectorAll(selector.trim());
        if (matched.length > 0) {
          const parts: string[] = [];
          matched.forEach(el => {
            const t = normalizePreviewText(
              (el as HTMLElement).innerText || el.textContent || '',
              ignoreWhitespaceRef.current
            );
            if (t) parts.push(t);
          });
          setPreviewText(parts.join('\n---\n').slice(0, 15000));
          setMatchedCount(matched.length);
          setSelectorLabel(selector.trim());
          setError('');

          if (selectedElRef.current) {
            selectedElRef.current.removeAttribute('data-sw-selected');
          }
          selectedElRef.current = matched[0];
          matched[0].setAttribute('data-sw-selected', 'true');
          matched[0].scrollIntoView({ block: 'center', behavior: 'smooth' });
          setCanExpandParent(Boolean(findSelectableAncestor(matched[0].parentElement, doc)));
          return;
        }
      } catch {}
    }

    setTestingSelector(true);
    setError('');
    try {
      const res = await fetchJsonWithRetry<any>(
        '/api/watchers/preview',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            url: targetUrl,
            selector: selector.trim(),
            ignore_whitespace: ignoreWhitespace,
            include_visual: false
          })
        },
        1
      );
      if (res.ok && res.data?.success && res.data.preview) {
        setPreviewText(res.data.preview.text || '');
        setMatchedCount(res.data.preview.matchedCount ?? 0);
        setSelectorLabel(selector.trim());

        if (doc) {
          try {
            const matchedEl = doc.querySelector(selector.trim());
            if (matchedEl) {
              if (selectedElRef.current) {
                selectedElRef.current.removeAttribute('data-sw-selected');
              }
              selectedElRef.current = matchedEl;
              matchedEl.setAttribute('data-sw-selected', 'true');
              matchedEl.scrollIntoView({ block: 'center', behavior: 'smooth' });
              setCanExpandParent(Boolean(findSelectableAncestor(matchedEl.parentElement, doc)));
            }
          } catch {}
        }

        if (res.data.preview.matchedCount === 0) {
          setError(`Selector "${selector.trim()}" matched 0 elements on this page.`);
        }
      } else {
        setError(res.data?.error || 'Selector test failed.');
      }
    } finally {
      setTestingSelector(false);
    }
  };

  const handleSelectBlock = (sec: DetectedSection) => {
    setSelector(sec.selector);
    setSelectorLabel(sec.label);
    setPreviewText(sec.fullText);
    setMatchedCount(sec.matchCount);
    setError('');

    const doc = iframeRef.current?.contentDocument;
    if (doc) {
      try {
        const el = doc.querySelector(sec.selector);
        if (el) {
          if (selectedElRef.current) {
            selectedElRef.current.removeAttribute('data-sw-selected');
          }
          selectedElRef.current = el;
          el.setAttribute('data-sw-selected', 'true');
          el.scrollIntoView({ block: 'center', behavior: 'smooth' });
          setCanExpandParent(Boolean(findSelectableAncestor(el.parentElement, doc)));
        }
      } catch {}
    }
  };

  const handleCreateWatcher = async () => {
    const targetUrl = inspectedUrl || url.trim();
    if (!targetUrl) {
      setError('Website URL is required.');
      return;
    }
    if (!selector.trim()) {
      setError('Open the webpage and click the portion you want to track (or enter a CSS selector).');
      return;
    }

    setSubmitting(true);
    setError('');
    try {
      const res = await fetchJsonWithRetry<any>(
        '/api/watchers',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            url: targetUrl,
            selector: selector.trim(),
            selector_label: selectorLabel || selector.trim(),
            name: name.trim(),
            initial_text: previewText.trim(),
            interval_minutes: intervalMinutes,
            ignore_whitespace: ignoreWhitespace
          })
        },
        1
      );
      if (res.ok && res.data?.success && res.data.watcher) {
        onCreated(res.data.watcher, res.data.watchers || []);
      } else {
        setError(res.data?.error || 'Failed to save section watcher.');
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 backdrop-blur-sm p-2 sm:p-4">
      <div className="bg-[#111827] border border-slate-800 rounded-2xl w-full max-w-6xl h-[92vh] flex flex-col shadow-2xl overflow-hidden">
        {/* Top Header + URL Address Bar */}
        <div className="px-4 sm:px-6 py-3.5 border-b border-slate-800 space-y-3 shrink-0 bg-[#0D131F]">
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="p-2 rounded-lg bg-blue-600/15 border border-blue-500/30 text-blue-400 shrink-0">
                <Crosshair className="w-4 h-4" />
              </div>
              <div className="min-w-0">
                <h3 className="text-sm sm:text-base font-bold text-white leading-tight truncate">
                  Visual Webpage Portion Selector
                </h3>
                <p className="text-xs text-slate-400 truncate">
                  Open any webpage inside the app and click directly on the part you want tracked.
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={onClose}
              disabled={submitting}
              className="text-slate-400 hover:text-white p-1.5 rounded-lg hover:bg-slate-800 shrink-0"
              aria-label="Close modal"
            >
              <X className="w-5 h-5" />
            </button>
          </div>

          <form onSubmit={handleOpenWebpage} className="flex flex-col sm:flex-row gap-2">
            <div className="relative flex-1">
              <Globe className="w-4 h-4 text-slate-500 absolute left-3.5 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                required
                placeholder="Paste website address (e.g. https://tracker.tradeunleashed.com/...)"
                value={url}
                onChange={e => setUrl(e.target.value)}
                disabled={inspecting || submitting}
                className="w-full bg-[#0B0F17] border border-slate-700/90 rounded-lg pl-10 pr-3.5 py-2 text-sm text-white placeholder-slate-500 focus:outline-none focus:border-blue-500 disabled:opacity-50"
                autoFocus
              />
            </div>
            <button
              type="submit"
              disabled={inspecting || !url.trim() || submitting}
              className="inline-flex items-center justify-center gap-1.5 rounded-lg bg-blue-600 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-500 transition whitespace-nowrap shrink-0 disabled:opacity-50"
            >
              {inspecting ? (
                <>
                  <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                  Loading Webpage...
                </>
              ) : (
                <>
                  <Globe className="w-3.5 h-3.5" />
                  Open Webpage
                </>
              )}
            </button>
          </form>
        </div>

        {/* Main Split Body: Visual Webpage Canvas (Left) + Selection Config (Right) */}
        <div className="flex-1 min-h-0 grid grid-cols-1 lg:grid-cols-12">
          {/* Left: Embedded Interactive Webpage Viewport */}
          <div className="lg:col-span-8 flex flex-col min-h-[300px] lg:min-h-0 border-b lg:border-b-0 lg:border-r border-slate-800 bg-[#0B0F17]">
            {(visualHtml || liveFrameUrl) ? (
              <>
                <div className="px-3.5 py-2 border-b border-slate-800/80 bg-[#0D131F] flex items-center justify-between gap-3 text-xs shrink-0">
                  <div className="flex items-center gap-2 min-w-0">
                    <MousePointerClick className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                    {hoverInfo ? (
                      <span className="truncate text-slate-300">
                        <span className="font-mono text-blue-400">{hoverInfo.selector}</span>
                        {hoverInfo.excerpt ? ` · "${hoverInfo.excerpt}"` : ''}
                      </span>
                    ) : (
                      <span className="text-slate-400 truncate">
                        Move over the page and click any text, price, table, or notice box to select it.
                      </span>
                    )}
                  </div>

                  {canExpandParent && (
                    <button
                      type="button"
                      onClick={handleExpandToParent}
                      className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-800 px-2.5 py-1 text-[11px] font-medium text-slate-200 hover:bg-slate-700 hover:text-white whitespace-nowrap shrink-0"
                      title="Expand selection to enclosing parent box"
                    >
                      <ArrowUpRight className="w-3 h-3 text-emerald-400" />
                      Select Outer Box
                    </button>
                  )}
                </div>

                <div className="flex-1 min-h-0 relative bg-white">
                  {liveFrameUrl ? (
                    <iframe
                      key={`live::${liveFrameUrl}`}
                      ref={iframeRef}
                      title="Interactive Webpage Selector"
                      src={liveFrameUrl}
                      sandbox="allow-same-origin allow-scripts"
                      onLoad={attachPickerListeners}
                      className="w-full h-full border-0 bg-white"
                    />
                  ) : (
                    <iframe
                      key={`static::${inspectedUrl}::${visualHtml.length}`}
                      ref={iframeRef}
                      title="Interactive Webpage Selector"
                      srcDoc={visualHtml}
                      sandbox="allow-same-origin"
                      onLoad={attachPickerListeners}
                      className="w-full h-full border-0 bg-white"
                    />
                  )}
                </div>
              </>
            ) : inspecting ? (
              <div className="flex-1 flex flex-col items-center justify-center p-8 text-center space-y-3">
                <div className="h-12 w-12 rounded-xl bg-slate-900 border border-slate-800 flex items-center justify-center text-blue-400">
                  <RefreshCw className="w-6 h-6 animate-spin" />
                </div>
                <div className="space-y-1 max-w-md">
                  <h4 className="text-sm font-semibold text-slate-200">
                    Rendering live webpage...
                  </h4>
                  <p className="text-xs text-slate-400 leading-relaxed">
                    Loading dynamic scripts and layout so you can click and select any section.
                  </p>
                </div>
              </div>
            ) : (
              <div className="flex-1 flex flex-col items-center justify-center p-8 text-center space-y-3">
                <div className="h-12 w-12 rounded-xl bg-slate-900 border border-slate-800 flex items-center justify-center text-blue-400">
                  <MousePointerClick className="w-6 h-6" />
                </div>
                <div className="space-y-1 max-w-md">
                  <h4 className="text-sm font-semibold text-slate-200">
                    Webpage opens right here
                  </h4>
                  <p className="text-xs text-slate-400 leading-relaxed">
                    Enter a website URL above and click <strong className="text-slate-200">Open Webpage</strong>. The page renders inside this window so you can simply point and click the exact section you want to monitor.
                  </p>
                </div>
              </div>
            )}
          </div>

          {/* Right: Selected Portion Config, Detected Blocks & Save */}
          <div className="lg:col-span-4 flex flex-col min-h-0 bg-[#111827]">
            {/* Sub-tabs */}
            <div className="px-4 py-2.5 border-b border-slate-800 flex items-center gap-1.5 shrink-0">
              {(
                [
                  ['visual', 'Selection'],
                  ['blocks', `Blocks (${sections.length})`],
                  ['selector', 'CSS Selector']
                ] as [PickerTab, string][]
              ).map(([tabKey, tabLabel]) => (
                <button
                  key={tabKey}
                  type="button"
                  onClick={() => setPickerTab(tabKey)}
                  className={`px-2.5 py-1.5 rounded-md text-xs font-medium transition whitespace-nowrap ${
                    pickerTab === tabKey
                      ? 'bg-slate-800 text-white'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  {tabLabel}
                </button>
              ))}
            </div>

            <div className="flex-1 overflow-y-auto subtle-scrollbar p-4 space-y-4">
              {pickerTab === 'blocks' && (
                <div className="space-y-2.5">
                  <div className="relative">
                    <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-1/2 -translate-y-1/2" />
                    <input
                      type="text"
                      placeholder="Filter detected sections..."
                      value={sectionSearch}
                      onChange={e => setSectionSearch(e.target.value)}
                      className="w-full bg-[#0B0F17] border border-slate-800 rounded-lg pl-8 pr-3 py-1.5 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-blue-500"
                    />
                  </div>
                  <div className="max-h-64 overflow-y-auto subtle-scrollbar border border-slate-800 rounded-xl bg-[#0B0F17] divide-y divide-slate-800/80">
                    {filteredSections.length === 0 ? (
                      <div className="p-4 text-center text-xs text-slate-500">
                        Open a webpage first to list its detected blocks.
                      </div>
                    ) : (
                      filteredSections.map((sec, idx) => (
                        <button
                          key={`${sec.selector}-${idx}`}
                          type="button"
                          onClick={() => handleSelectBlock(sec)}
                          className={`w-full text-left px-3 py-2.5 transition-colors space-y-1 ${
                            selector === sec.selector ? 'bg-blue-600/15' : 'hover:bg-slate-900/80'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2 text-[11px]">
                            <span className="font-mono text-blue-400 truncate">{sec.selector}</span>
                            <span className="text-slate-500 font-mono tabular-nums shrink-0">
                              {sec.textLength}c
                            </span>
                          </div>
                          <p className="text-xs text-slate-200 line-clamp-2 break-words">
                            {sec.textPreview}
                          </p>
                        </button>
                      ))
                    )}
                  </div>
                </div>
              )}

              {pickerTab === 'selector' && (
                <div className="space-y-2">
                  <label className="block text-xs font-medium text-slate-300">
                    CSS Selector
                  </label>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      placeholder="e.g. #status-banner, main > p"
                      value={selector}
                      onChange={e => setSelector(e.target.value)}
                      className="flex-1 bg-[#0B0F17] border border-slate-800 rounded-lg px-3 py-2 text-xs font-mono text-white placeholder-slate-600 focus:outline-none focus:border-blue-500"
                    />
                    <button
                      type="button"
                      onClick={handleTestSelector}
                      disabled={testingSelector || !url.trim() || !selector.trim()}
                      className="px-3 py-2 rounded-lg border border-slate-700 bg-slate-800 hover:bg-slate-700 text-xs font-medium text-slate-200 transition whitespace-nowrap disabled:opacity-50"
                    >
                      {testingSelector ? '...' : 'Test'}
                    </button>
                  </div>
                </div>
              )}

              {/* Selected Snapshot Box (visible across tabs) */}
              <div className="space-y-2">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-medium text-slate-300 flex items-center gap-1.5">
                    <Layers className="w-3.5 h-3.5 text-blue-400" />
                    Selected Portion
                  </span>
                  {matchedCount !== null && (
                    <span
                      className={`text-[11px] font-medium flex items-center gap-1 ${
                        matchedCount > 0 ? 'text-emerald-400' : 'text-rose-400'
                      }`}
                    >
                      {matchedCount > 0 ? (
                        <>
                          <CheckCircle2 className="w-3 h-3" />
                          {matchedCount} match{matchedCount === 1 ? '' : 'es'}
                        </>
                      ) : (
                        '0 matches'
                      )}
                    </span>
                  )}
                </div>

                {selector ? (
                  <div className="rounded-lg border border-slate-800 bg-[#0B0F17] p-2.5 space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <code className="text-[11px] font-mono text-emerald-400 break-all">
                        {selector}
                      </code>
                    </div>
                    <pre className="text-xs font-mono text-slate-200 whitespace-pre-wrap break-words max-h-40 overflow-y-auto subtle-scrollbar border-t border-slate-800/80 pt-2">
                      {previewText || '(No text extracted for this selection)'}
                    </pre>
                  </div>
                ) : (
                  <div className="rounded-lg border border-dashed border-slate-800 bg-[#0B0F17]/60 p-3 text-xs text-slate-500">
                    Nothing selected yet. Open a webpage on the left and click any portion to lock it in.
                  </div>
                )}
              </div>

              {/* Watcher Name & Frequency */}
              <div className="space-y-3 pt-1">
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1">
                    Watcher Label
                  </label>
                  <input
                    type="text"
                    placeholder="Auto-filled from page title"
                    value={name}
                    onChange={e => setName(e.target.value)}
                    disabled={submitting}
                    className="w-full bg-[#0B0F17] border border-slate-800 rounded-lg px-3 py-2 text-xs text-white placeholder-slate-600 focus:outline-none focus:border-blue-500"
                  />
                </div>

                <div className="pt-1">
                  <button
                    type="button"
                    onClick={handleMonitorEntirePage}
                    disabled={testingSelector || inspecting || submitting || !url.trim()}
                    className={`w-full py-2 rounded-lg border text-xs font-semibold transition disabled:opacity-50 ${
                      selector === 'body'
                        ? 'border-emerald-500/60 bg-emerald-600/20 text-emerald-300'
                        : 'border-blue-500/40 bg-blue-600/15 text-blue-300 hover:bg-blue-600/25'
                    }`}
                  >
                    {selector === 'body' ? 'Monitoring Entire Page (body)' : 'Monitor Entire Page (body)'}
                  </button>
                </div>

                <label className="inline-flex items-center gap-2 text-xs text-slate-300 cursor-pointer select-none pt-1">
                  <input
                    type="checkbox"
                    checked={ignoreWhitespace}
                    onChange={e => setIgnoreWhitespace(e.target.checked)}
                    className="rounded border-slate-700 bg-[#0B0F17] text-blue-600 focus:ring-blue-500"
                  />
                  Ignore spacing / blank-line noise
                </label>
              </div>

              {error && (
                <div className="p-2.5 bg-rose-950/40 border border-rose-800/60 rounded-lg text-xs text-rose-300 flex items-center gap-2">
                  <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
                  <span>{error}</span>
                </div>
              )}
            </div>

            {/* Footer Save CTA */}
            <div className="px-4 py-3 border-t border-slate-800 flex items-center justify-end gap-2.5 shrink-0 bg-[#0D131F]">
              <button
                type="button"
                onClick={onClose}
                disabled={submitting}
                className="px-3.5 py-2 text-xs font-medium text-slate-400 hover:text-white disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleCreateWatcher}
                disabled={submitting || !url.trim() || !selector.trim()}
                className="inline-flex items-center gap-1.5 px-4 py-2 bg-blue-600 text-xs font-semibold text-white rounded-lg hover:bg-blue-500 transition disabled:opacity-50"
              >
                {submitting ? (
                  <>
                    <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                    Saving...
                  </>
                ) : (
                  <>
                    <Plus className="w-3.5 h-3.5" />
                    Start Watching
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
