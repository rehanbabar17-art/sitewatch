/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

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
