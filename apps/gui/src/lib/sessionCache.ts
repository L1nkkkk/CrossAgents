import type { Event as HubEvent } from "@bindings/Event";
import type { Transcript } from "@bindings/Transcript";
import { TranscriptSync } from "../../../shared/transcriptSync.ts";
import { applyEvent } from "./sessionEvents.ts";

export const HISTORY_PAGE = 50;
const REMOTE_FIRST_PAGE = 12;
const PREVIEW_TURNS = 4;
const DETAIL_DELAY_MS = 350;
const RECENT_SESSIONS = 4;
const REVALIDATE_MS = 30_000;

type ReadPage = (key: string, limit: number, before?: string) => Promise<Transcript>;
type Snapshot = { transcript?: Transcript; error?: string; loadingEarlier?: boolean; preview?: boolean };
type Entry = {
  sync: TranscriptSync<Transcript, HubEvent>;
  snapshot: Snapshot;
  readAt: number;
  loading?: "latest" | "earlier";
  wantEarlier?: boolean;
  refresh?: boolean;
  preview?: boolean;
  timer?: ReturnType<typeof setTimeout>;
};

function emptyEntry(): Entry {
  return { sync: new TranscriptSync(applyEvent), snapshot: {}, readAt: 0 };
}

/** One live journal and at most one in-flight read per conversation, shared by chat and Changes. */
export class SessionCache {
  private read: ReadPage;
  private readPreview?: ReadPage;
  private firstPage = 0;
  private entries = new Map<string, Entry>();
  private listeners = new Map<string, Set<() => void>>();
  private recent = new Set<string>();

  constructor(read: ReadPage, readPreview?: ReadPage) {
    this.read = read;
    this.readPreview = readPreview;
  }

  /** Only a version-checked connection may read. Replacing entries fences off late responses. */
  connect(mode?: "local" | "remote") {
    for (const entry of this.entries.values()) clearTimeout(entry.timer);
    this.firstPage = mode === "remote" ? REMOTE_FIRST_PAGE : mode === "local" ? HISTORY_PAGE : 0;
    this.entries.clear();
    this.recent.clear();
    for (const [key, listeners] of this.listeners) {
      if (mode) this.reload(key);
      listeners.forEach((notify) => notify());
    }
  }

  snapshot(key: string) {
    return this.entries.get(key)?.snapshot;
  }

  subscribe(key: string, notify: () => void) {
    const listeners = this.listeners.get(key) ?? new Set();
    this.listeners.set(key, listeners);
    listeners.add(notify);
    this.recent.delete(key);
    const entry = this.entries.get(key);
    const stale = !entry || entry.snapshot.error || Date.now() - entry.readAt >= REVALIDATE_MS;
    if (listeners.size === 1 && !entry?.loading) {
      if (entry?.preview && !entry.snapshot.error) this.scheduleDetails(key, entry);
      else if (stale) this.reload(key);
    }
    return () => {
      listeners.delete(notify);
      if (listeners.size) return;
      this.listeners.delete(key);
      const current = this.entries.get(key);
      if (!current) return;
      clearTimeout(current.timer);
      this.recent.add(key);
      this.trim(key, current);
      if (this.recent.size > RECENT_SESSIONS) this.drop(this.recent.values().next().value!);
    };
  }

  private drop(key: string) {
    clearTimeout(this.entries.get(key)?.timer);
    this.entries.delete(key);
    this.recent.delete(key);
  }

  // Names can be reassigned. Keep only stable ids and discard failed reads.
  private trim(key: string, entry: Entry) {
    if (!this.recent.has(key)) return;
    const t = entry.sync.current;
    if (entry.snapshot.error || (t && t.agent.id !== key)) return this.drop(key);
    if (!t || t.turns.length <= HISTORY_PAGE) return;
    // A long scrollback can be many megabytes. Retain just the first page on return,
    // unless it would detach a running turn from its queued inputs.
    const start = t.turns.length - this.firstPage;
    if (t.turns.some((turn, i) => i < start && turn.started_at && !turn.completed_at)) return this.drop(key);
    const transcript = entry.sync.patch((value) => value.turns.length <= this.firstPage ? value : {
      ...value, turns: value.turns.slice(-this.firstPage), has_more: true,
    });
    entry.snapshot = { ...entry.snapshot, transcript };
  }

  private publish(key: string, entry: Entry, error?: string) {
    entry.snapshot = {
      transcript: entry.sync.current,
      error,
      loadingEarlier: entry.loading === "earlier" || (!!entry.preview && entry.loading === "latest"),
      preview: entry.preview,
    };
    this.trim(key, entry);
    this.listeners.get(key)?.forEach((notify) => notify());
  }

  push(event: HubEvent) {
    if (!("data" in event) || !event.type.startsWith("agent.")) return;
    const data = event.data as { id?: string; agent?: { id: string } };
    const id = data.id ?? data.agent?.id;
    for (const [key, entry] of this.entries) {
      const { sync } = entry;
      if (sync.current && id !== sync.current.agent.id) continue;
      if (event.type === "agent.removed" && (sync.current || key === id)) {
        clearTimeout(entry.timer);
        const removed = emptyEntry();
        this.entries.set(key, removed);
        this.publish(key, removed, "agent not found");
        continue;
      }
      const next = sync.push(event);
      if (sync.takeRefresh()) {
        if (this.recent.has(key)) this.drop(key);
        else this.reload(key);
      } else if (next) this.publish(key, entry, entry.snapshot.error);
    }
  }

  reload(key: string) {
    if (!this.firstPage || !this.listeners.has(key)) return;
    let entry = this.entries.get(key);
    if (!entry) {
      entry = emptyEntry();
      this.entries.set(key, entry);
    }
    if (entry.loading) entry.refresh = true;
    else void this.load(key, entry);
  }

  earlier(key: string) {
    const entry = this.entries.get(key);
    const t = entry?.sync.current;
    if (!entry || !t?.has_more || !t.turns.length || !this.listeners.has(key)) return;
    // The full page already extends the preview. Never paginate against its temporary cursor.
    if (entry.preview) {
      if (!entry.loading) this.reload(key);
    } else if (entry.loading === "latest") entry.wantEarlier = true;
    else if (!entry.loading) void this.load(key, entry, t.turns[0].message_id);
  }

  // Don't start a multi-megabyte transfer for every chat passed through while switching.
  private scheduleDetails(key: string, entry: Entry) {
    clearTimeout(entry.timer);
    if (!this.listeners.has(key)) return;
    entry.timer = setTimeout(() => {
      if (this.entries.get(key) === entry && entry.preview && !entry.loading) this.reload(key);
    }, DETAIL_DELAY_MS);
  }

  private async load(key: string, entry: Entry, before?: string, skipPreview = false): Promise<void> {
    clearTimeout(entry.timer);
    const { sync } = entry;
    const preview = !skipPreview && !sync.current && !before && this.firstPage === REMOTE_FIRST_PAGE
      ? this.readPreview : undefined;
    entry.loading = before ? "earlier" : "latest";
    const token = sync.begin();
    const count = sync.current?.turns.length ?? 0;
    const olderLimit = count < HISTORY_PAGE ? HISTORY_PAGE - count : HISTORY_PAGE;
    const limit = before ? olderLimit : Math.max(this.firstPage, count);
    if (before || entry.preview) this.publish(key, entry);
    let error: string | undefined;
    try {
      const page = preview ? await preview(key, PREVIEW_TURNS) : await this.read(key, limit, before);
      if (this.entries.get(key) !== entry) return;
      if (before) {
        // A historical page must never advance the live cursor or replace newer output.
        sync.finish(token);
        sync.patch((t) => {
          if (t.turns[0]?.message_id !== before) return t;
          const seen = new Set(t.turns.map((turn) => turn.message_id));
          const older = page.turns.filter((turn) => !seen.has(turn.message_id));
          return {
            ...t,
            turns: [...older, ...t.turns],
            has_more: !!older.length && page.has_more,
            total_turns: page.total_turns ?? t.total_turns,
          };
        });
      } else {
        // Slim responses omit tool bodies and only count the lead's own spend.
        sync.finish(token, preview ? { ...page, conversation_cost_usd: undefined } : page);
        entry.preview = !!preview;
        if (!preview) entry.readAt = Date.now();
      }
    } catch (err) {
      if (this.entries.get(key) !== entry) return;
      sync.finish(token);
      if (preview && this.listeners.has(key)) {
        // A hub that rejects the preview can still serve the normal transcript.
        entry.refresh = false;
        return this.load(key, entry, undefined, true);
      }
      error = err instanceof Error ? err.message : String(err);
    }
    entry.loading = undefined;
    this.publish(key, entry, error);
    if (this.entries.get(key) !== entry) return;
    if (sync.takeRefresh() || entry.refresh) {
      entry.refresh = false;
      if (this.recent.has(key)) this.drop(key);
      else this.reload(key);
    } else if (preview && !error) {
      this.scheduleDetails(key, entry);
    } else if (entry.wantEarlier) {
      entry.wantEarlier = false;
      this.earlier(key);
    }
  }
}
