"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import type { EnterpriseMe } from "./enterpriseShared";

/** Browser side of the enterprise datasets: API calls and the resumable upload. */

export type ApiResult<T> = { ok: true; data: T } | { ok: false; status: number; error: string; code?: string };

export async function enterpriseApi<T>(url: string, method = "GET", body?: unknown): Promise<ApiResult<T>> {
  try {
    const res = await fetch(url, {
      method,
      cache: "no-store",
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const json = await res.json().catch(() => ({}));
    if (res.ok) return { ok: true, data: json as T };
    return { ok: false, status: res.status, error: json.error || `Request failed (HTTP ${res.status}).`, code: json.code };
  } catch {
    return { ok: false, status: 0, error: "Network error. Check your connection and try again." };
  }
}

/** The account's Enterprise plan, admin rights and limits; null while loading or when the server can't say. */
export function useEnterpriseMe(): EnterpriseMe | null {
  const [me, setMe] = useState<EnterpriseMe | null>(null);
  useEffect(() => {
    let live = true;
    enterpriseApi<EnterpriseMe>("/api/enterprise/me").then((r) => {
      if (live) setMe(r.ok ? r.data : null);
    });
    return () => {
      live = false;
    };
  }, []);
  return me;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Sends `file` from `offset` in pieces of `chunkBytes`. Network drops are retried;
 * when the server's position differs (another tab, a lost answer) it continues
 * from the server's position. Resolves once the server has the whole file.
 */
export async function uploadInPieces(
  id: string,
  file: File,
  opts: { offset: number; chunkBytes: number; signal?: AbortSignal; onProgress?: (sent: number) => void },
): Promise<void> {
  let offset = opts.offset;
  let failures = 0;
  while (offset < file.size) {
    if (opts.signal?.aborted) throw new DOMException("Upload stopped", "AbortError");
    const piece = file.slice(offset, Math.min(file.size, offset + opts.chunkBytes));
    let res: Response;
    try {
      res = await fetch(`/api/enterprise/datasets/${id}/upload?offset=${offset}`, {
        method: "PUT",
        headers: { "Content-Type": "application/octet-stream" },
        body: piece,
        signal: opts.signal,
      });
    } catch (e) {
      if (opts.signal?.aborted) throw e;
      if (++failures > 6) throw new Error("The connection keeps dropping. Choose the same file again to continue where it stopped.");
      await sleep(1000 * failures);
      continue;
    }
    const json = await res.json().catch(() => ({}));
    if (res.ok) {
      offset = json.receivedBytes;
      failures = 0;
      opts.onProgress?.(offset);
      continue;
    }
    if (res.status === 409 && json.code === "offset_mismatch") {
      const d = await enterpriseApi<{ receivedBytes: number }>(`/api/enterprise/datasets/${id}`);
      if (!d.ok) throw new Error(d.error);
      offset = d.data.receivedBytes;
      opts.onProgress?.(offset);
      continue;
    }
    if (res.status >= 500 && ++failures <= 6) {
      await sleep(1000 * failures);
      continue;
    }
    throw new Error(json.error || `Upload failed (HTTP ${res.status}).`);
  }
}

/* -------------------------------------------------------------------------- */
/*  Uploads that outlive the page                                             */
/* -------------------------------------------------------------------------- */

export type UploadState = {
  id: string;
  fileName: string;
  sent: number;
  total: number;
  state: "uploading" | "done" | "error" | "stopped";
  error?: string;
};

type Running = { state: UploadState; controller: AbortController };

const running = new Map<string, Running>();
const listeners = new Set<() => void>();
const NONE: UploadState[] = [];
let snapshot: UploadState[] = NONE;

function emit() {
  snapshot = [...running.values()].map((u) => u.state);
  for (const listener of listeners) listener();
}

// Leaving the site stops an upload; the browser asks first.
function warnOnLeave(event: BeforeUnloadEvent) {
  if ([...running.values()].some((u) => u.state.state === "uploading")) event.preventDefault();
}

/**
 * Uploads keep running while the user moves between workspace pages. A reload or
 * closed tab stops them; choosing the same file again continues where it stopped.
 */
export const uploads = {
  start(id: string, file: File, offset: number, chunkBytes: number) {
    if (running.get(id)?.state.state === "uploading") return;
    const controller = new AbortController();
    const entry: Running = { state: { id, fileName: file.name, sent: offset, total: file.size, state: "uploading" }, controller };
    running.set(id, entry);
    if (typeof window !== "undefined") window.addEventListener("beforeunload", warnOnLeave);
    emit();
    const update = (patch: Partial<UploadState>) => {
      entry.state = { ...entry.state, ...patch };
      emit();
    };
    uploadInPieces(id, file, { offset, chunkBytes, signal: controller.signal, onProgress: (sent) => update({ sent }) }).then(
      () => update({ sent: file.size, state: "done" }),
      (e) => update(controller.signal.aborted ? { state: "stopped" } : { state: "error", error: (e as Error).message }),
    );
  },
  stop(id: string) {
    running.get(id)?.controller.abort();
  },
  /** Forget a finished, failed or stopped upload. */
  clear(id: string) {
    if (running.get(id)?.state.state === "uploading") return;
    if (running.delete(id)) emit();
  },
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  snapshot: () => snapshot,
};

export function useUploads(): UploadState[] {
  return useSyncExternalStore(uploads.subscribe, uploads.snapshot, () => NONE);
}
