import { parse, stringify } from "superjson";
import type { ConsolidationState } from "~/lib/types";

// The records of past runs, kept in localStorage under one key and shared with other tabs.
// Nothing is remembered from an earlier read: every read and every write starts from what is stored
// at that moment. Changes that couldn't be written wait in `unsaved` until a write works.

const STORAGE_KEY = "octocash:consolidations";

type Records = Record<string, ConsolidationState>;
type Stored = { ok: true; records: Records } | { ok: false };

const NONE: Records = Object.freeze({}) as Records;

// Changes of this tab that couldn't be written: the record, or a removal that remembers the updatedAt of
// the record it removed (a newer stored record, written by another tab since, is not removed).
type Removal = { removed: true; updatedAt: number };
const unsaved = new Map<string, ConsolidationState | Removal>();
let unsavedVersion = 0;

const listeners = new Set<() => void>();
const notify = () => {
  for (const listener of [...listeners]) listener();
};

/** The record with this id. Ids come from the address bar, so "constructor" has to be no record. */
export function findRecord(records: Records, id: string): ConsolidationState | undefined {
  return Object.hasOwn(records, id) ? records[id] : undefined;
}

function readRaw(): string | null | undefined {
  try {
    return localStorage.getItem(STORAGE_KEY);
  } catch {
    return undefined;
  }
}

// Parses the raw value. A missing key is no records; a value that can't be parsed (or storage that
// throws) is not ok, and nothing may be written over it.
function parseStored(raw: string | null | undefined): Stored {
  if (raw === undefined) return { ok: false };
  if (raw === null) return { ok: true, records: NONE };
  try {
    const records = parse<Records>(raw);
    if (records === null || typeof records !== "object" || Array.isArray(records)) return { ok: false };
    return { ok: true, records };
  } catch {
    return { ok: false };
  }
}

function readStored(): Stored {
  return parseStored(readRaw());
}

// What is shown: the stored records with the unsaved changes on top. An unsaved record gives way only
// to a stored one that is newer.
function withUnsaved(records: Records): Records {
  if (unsaved.size === 0) return records;
  const merged = { ...records };
  for (const [id, change] of unsaved) {
    const current = findRecord(merged, id);
    if (current && current.updatedAt > change.updatedAt) {
      // A newer record was stored since: this change is outdated for good, even if that record goes later.
      // The version goes up too, or a snapshot cached before would show it again.
      unsaved.delete(id);
      unsavedVersion++;
      continue;
    }
    if ("removed" in change) delete merged[id];
    else merged[id] = change;
  }
  return merged;
}

// Applies a change to the given ids on top of what is stored now. When it is written, everything unsaved
// goes with it. If that doesn't fit, the change is tried alone, so a large record kept in memory can't
// block a small write; the unsaved changes for these ids are dropped then, the rest stays.
function write(ids: string[], change: (records: Records) => void): boolean {
  const stored = readStored();
  if (!stored.ok) return false;
  const attempt = (records: Records) => {
    change(records);
    try {
      localStorage.setItem(STORAGE_KEY, stringify(records));
      return true;
    } catch {
      return false;
    }
  };
  if (attempt(withUnsaved({ ...stored.records }))) {
    unsaved.clear();
  } else if (unsaved.size > 0 && attempt({ ...stored.records })) {
    for (const id of ids) unsaved.delete(id);
  } else {
    return false;
  }
  unsavedVersion++;
  notify();
  return true;
}

function keep(id: string, change: ConsolidationState | Removal) {
  unsaved.set(id, change);
  unsavedVersion++;
  notify();
}

// Whether the stored records can be read. When they can't, nothing can be written either, and storage isn't full.
export function canReadRecords(): boolean {
  return readStored().ok;
}

// The record as it is stored, so as it is after a reload.
export function storedRecord(id: string): ConsolidationState | undefined {
  const stored = readStored();
  return stored.ok ? findRecord(stored.records, id) : undefined;
}

// Since when no record was removed. A run that is gone can have sent something that nothing else tells of any more.
// Written before the first record is saved and before every removal, so it is never later than what it covers. When it
// can't be written it goes, and then it tells nothing.
const KEPT_KEY = "octocash:runs-kept-since";

export function keptSince(): number | undefined {
  try {
    const at = Number(localStorage.getItem(KEPT_KEY) ?? Number.NaN);
    return Number.isFinite(at) ? at : undefined;
  } catch {
    return undefined;
  }
}

function noteKept(): void {
  try {
    localStorage.setItem(KEPT_KEY, String(Date.now()));
  } catch {
    try {
      localStorage.removeItem(KEPT_KEY);
    } catch {
      // Then it can't be read either.
    }
  }
}

// Writes one record. False when it couldn't be written; what is kept in memory stays as it was,
// the caller decides what to do.
export function storeConsolidation(state: ConsolidationState): boolean {
  if (keptSince() === undefined) noteKept();
  return write([state.id], (records) => {
    records[state.id] = state;
  });
}

// The same, and this tab keeps what couldn't be written.
export function saveConsolidationRecord(state: ConsolidationState): boolean {
  const isStored = storeConsolidation(state);
  if (!isStored) keep(state.id, state);
  return isStored;
}

export function removeConsolidationRecord(id: string) {
  noteKept();
  const stored = readStored();
  const updatedAt = knownUpdatedAt(id, stored);
  if (write([id], (records) => delete records[id])) return;
  keepRemoval(id, updatedAt);
}

// Removes the given records (the ones shown in this tab), except those to keep; one another tab added a moment ago
// stays too.
export function clearConsolidationRecords(all: string[], keepIds: string[]) {
  noteKept();
  const shown = all.filter((id) => !keepIds.includes(id));
  const stored = readStored();
  const updates = shown.map((id) => [id, knownUpdatedAt(id, stored)] as const);
  if (
    write(shown, (records) => {
      for (const id of shown) delete records[id];
    })
  ) {
    return;
  }
  if (!stored.ok) {
    // Nothing readable is stored, so there is nothing to hide; the user asked to delete everything. What is to be kept
    // is only in memory then.
    const kept = Object.entries(withUnsaved(NONE)).filter(([id]) => keepIds.includes(id));
    try {
      localStorage.setItem(STORAGE_KEY, stringify(Object.fromEntries(kept)));
      unsaved.clear();
    } catch {
      for (const id of shown) unsaved.delete(id);
    }
  } else {
    for (const [id, updatedAt] of updates) keepRemoval(id, updatedAt, false);
  }
  unsavedVersion++;
  notify();
}

// Gives what puts the records back as they are now, for when removing some turns out not to be allowed.
export function backUpRecords(): () => void {
  const raw = readRaw();
  const kept = new Map(unsaved);
  return () => {
    unsaved.clear();
    try {
      if (typeof raw === "string") localStorage.setItem(STORAGE_KEY, raw);
    } catch {
      // Another tab took the room: only this tab has them now.
      const stored = parseStored(raw);
      if (stored.ok) for (const [id, state] of Object.entries(stored.records)) keep(id, state);
    }
    for (const [id, change] of kept) unsaved.set(id, change);
    unsavedVersion++;
    notify();
  };
}

// The updatedAt of what this tab shows for the id, from storage and unsaved; undefined if nothing.
function knownUpdatedAt(id: string, stored: Stored): number | undefined {
  const times = [stored.ok ? findRecord(stored.records, id)?.updatedAt : undefined, unsaved.get(id)?.updatedAt];
  const known = times.filter((time): time is number => time !== undefined);
  return known.length > 0 ? Math.max(...known) : undefined;
}

// Remembers a removal that couldn't be written. Nothing to hide when nothing is known for the id.
function keepRemoval(id: string, updatedAt: number | undefined, announce = true) {
  if (updatedAt === undefined) unsaved.delete(id);
  else unsaved.set(id, { removed: true, updatedAt });
  if (announce) {
    unsavedVersion++;
    notify();
  }
}

// For tests: forget what this tab kept in memory.
export function forgetUnsavedConsolidations() {
  unsaved.clear();
  unsavedVersion++;
  notify();
}

// For tests: the other tab. Puts aside what only this one knows, and gives what brings it back.
export function leaveRecordsTab(): () => void {
  const kept = new Map(unsaved);
  forgetUnsavedConsolidations();
  return () => {
    unsaved.clear();
    for (const [id, change] of kept) unsaved.set(id, change);
    unsavedVersion++;
    notify();
  };
}

// useSyncExternalStore: the snapshot is the same object until the raw string or the unsaved changes change.
let cache: { raw: string | null | undefined; version: number; view: Records } | undefined;

export function getSnapshot(): Records {
  const raw = readRaw();
  if (cache && cache.raw === raw && cache.version === unsavedVersion) return cache.view;
  const stored = parseStored(raw);
  const view = withUnsaved(stored.ok ? stored.records : NONE);
  cache = { raw, version: unsavedVersion, view };
  return view;
}

export function getServerSnapshot(): Records {
  return NONE;
}

export function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  // Other tabs: the browser's "storage" event, with key null when storage was cleared.
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === STORAGE_KEY) listener();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}
