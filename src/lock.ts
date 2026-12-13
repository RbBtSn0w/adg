import { existsSync, readFileSync, writeFileSync, renameSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import type { Span } from "@opentelemetry/api";
import { recordTelemetryEvent } from "./telemetry.ts";
import { LOCK_VERSION, type LockEntry, type PluginLock } from "./types.ts";

/** Compatibility reads are upgraded in memory; record the transition on first successful persistence. */
const pendingLockMigrations = new WeakMap<PluginLock, number>();

export function emptyLock(): PluginLock {
  return { version: LOCK_VERSION, plugins: {} };
}

export class UnsupportedPluginLock extends Error {}

export function readLock(file: string, telemetrySpan?: Pick<Span, "addEvent">): PluginLock {
  if (!existsSync(file)) return emptyLock();
  return parseLock(file, JSON.parse(readFileSync(file, "utf8")), telemetrySpan);
}

export function parseLock(file: string, raw: unknown, telemetrySpan?: Pick<Span, "addEvent">): PluginLock {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`${file} is not a valid .plugin-lock.json`);
  }
  const parsed = raw as PluginLock;
  if (typeof parsed.version === "number") {
    const observed = parsed.version === 2 || parsed.version === 3 || parsed.version === 4 || parsed.version === 5 || parsed.version === LOCK_VERSION ? parsed.version : -1;
    recordTelemetryEvent("adg.lock.read", { "format.version": observed }, telemetrySpan);
  }
  if (typeof parsed.version !== "number" || typeof parsed.plugins !== "object" || parsed.plugins === null || Array.isArray(parsed.plugins)) {
    throw new Error(`${file} is not a valid .plugin-lock.json`);
  }
  if ([3, 4, 5].includes(parsed.version)) {
    // Read compatibility for the retained v3–v5 formats keeps runtime
    // adapters working before the user runs the explicit migration command.
    const upgraded = { ...parsed, version: LOCK_VERSION };
    pendingLockMigrations.set(upgraded, parsed.version);
    return upgraded;
  }
  if (parsed.version !== LOCK_VERSION) {
    throw new UnsupportedPluginLock(
      `${file} uses unsupported lock version ${parsed.version}; expected ${LOCK_VERSION}. ` +
        "Run `adg plugins migrate` with the same scope flag to upgrade it.",
    );
  }
  return parsed;
}

export function writeLock(file: string, lock: PluginLock, telemetrySpan?: Pick<Span, "addEvent">): void {
  const temporary = file + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(temporary, JSON.stringify(lock, null, 2) + "\n", { mode: 0o600 });
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
  const fromVersion = pendingLockMigrations.get(lock);
  if (fromVersion !== undefined) {
    pendingLockMigrations.delete(lock);
    recordTelemetryEvent(
      "adg.lock.migrate",
      { "from.version": fromVersion, "to.version": LOCK_VERSION },
      telemetrySpan,
    );
  }
}

/**
 * Remove a plugin entry from the lock. Drops it from `lastSelected` too.
 * Returns true if an entry was actually removed.
 */
export function removeEntry(lock: PluginLock, name: string): boolean {
  if (!(name in lock.plugins)) return false;
  delete lock.plugins[name];
  if (lock.lastSelected) {
    lock.lastSelected = lock.lastSelected.filter((n) => n !== name);
    if (lock.lastSelected.length === 0) delete lock.lastSelected;
  }
  return true;
}

/**
 * Insert or update a plugin entry. Preserves the original installedAt on update
 * and always refreshes updatedAt. `lastSelected` is set to the touched plugin.
 */
export function upsertEntry(
  lock: PluginLock,
  name: string,
  entry: Omit<LockEntry, "installedAt" | "updatedAt">,
  now: string = new Date().toISOString(),
): PluginLock {
  const prev = lock.plugins[name];
  lock.plugins[name] = {
    ...entry,
    installedAt: prev?.installedAt ?? now,
    updatedAt: now,
  };
  lock.lastSelected = [name];
  return lock;
}
