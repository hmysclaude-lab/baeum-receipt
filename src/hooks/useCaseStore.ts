import { useCallback, useEffect, useRef, useState } from 'react';
import type { HStepsStage, StudentCase } from '../types/domain.ts';
import { deleteCaseRecord, loadCases, saveCaseRecord } from '../lib/api.ts';
import { createBlankCase } from '../lib/offlineHsteps.ts';
import type { CroppedImageResult } from '../components/ImageCropModal.tsx';

const DEBOUNCE_SAVE_MS = 600;

interface PendingSave {
  timer: ReturnType<typeof setTimeout> | null;
  latest: StudentCase;
  seq: number;
}

/**
 * Centralizes `cases`, `activeCase`, and transient student photo state with:
 * - Pure state updaters (no side-effects inside React setState callbacks)
 * - Optional `forCaseId` scoping so late async AI/photo results never bleed into another student's case
 * - Per-case debounced + serialized persistence with monotonic sequence guard & flush on switch/pagehide
 * - Automatic photo reset on every case switch / new case / active-case deletion / sign-out
 */
export function useCaseStore(onToast: (msg: string) => void) {
  const [cases, setCases] = useState<StudentCase[]>([]);
  const [activeCase, setActiveCaseState] = useState<StudentCase>(() => createBlankCase());
  const [scanPhoto, setScanPhoto] = useState<CroppedImageResult | null>(null);
  const [expressPhoto, setExpressPhoto] = useState<CroppedImageResult | null>(null);
  const [expressPhotoExpiresAt, setExpressPhotoExpiresAt] = useState<string | null>(null);

  const activeRef = useRef<StudentCase>(activeCase);
  const casesRef = useRef<StudentCase[]>(cases);
  const pendingRef = useRef<Map<string, PendingSave>>(new Map());
  const inFlightRef = useRef<Map<string, Promise<void>>>(new Map());
  const latestSeqRef = useRef<Map<string, number>>(new Map());
  const deletedIdsRef = useRef<Set<string>>(new Set());

  activeRef.current = activeCase;
  casesRef.current = cases;

  const clearPhotos = useCallback(() => {
    setScanPhoto(null);
    setExpressPhoto(null);
    setExpressPhotoExpiresAt(null);
  }, []);

  const executeSave = useCallback(
    (record: StudentCase, seq: number) => {
      const id = record.id;
      const prevChain = inFlightRef.current.get(id) ?? Promise.resolve();
      const nextChain = prevChain.then(async () => {
        if (deletedIdsRef.current.has(id)) return;
        const currentLatestSeq = latestSeqRef.current.get(id) ?? 0;
        if (seq < currentLatestSeq) return; // superseded by newer edit
        try {
          const saved = await saveCaseRecord(record);
          if (deletedIdsRef.current.has(id) || deletedIdsRef.current.has(saved.id)) return;
          if ((latestSeqRef.current.get(id) ?? 0) > seq) return; // stale response; newer edit already queued
          setCases((prev) => {
            const idx = prev.findIndex((x) => x.id === saved.id || x.id === id);
            if (idx >= 0) {
              const copy = [...prev];
              copy[idx] = saved;
              return copy;
            }
            return [saved, ...prev];
          });
        } catch (err) {
          onToast(err instanceof Error ? err.message : '사례 저장 중 오류가 발생했습니다.');
        }
      });
      inFlightRef.current.set(id, nextChain);
      return nextChain;
    },
    [onToast],
  );

  const schedulePersist = useCallback(
    (record: StudentCase, immediate = false) => {
      const id = record.id;
      deletedIdsRef.current.delete(id);
      const seq = (latestSeqRef.current.get(id) ?? 0) + 1;
      latestSeqRef.current.set(id, seq);

      const existing = pendingRef.current.get(id);
      if (existing?.timer) {
        clearTimeout(existing.timer);
      }

      if (immediate) {
        pendingRef.current.delete(id);
        void executeSave(record, seq);
        return;
      }

      const timer = setTimeout(() => {
        const entry = pendingRef.current.get(id);
        pendingRef.current.delete(id);
        if (entry) {
          void executeSave(entry.latest, entry.seq);
        }
      }, DEBOUNCE_SAVE_MS);

      pendingRef.current.set(id, { timer, latest: record, seq });
    },
    [executeSave],
  );

  const flushPendingSaves = useCallback(() => {
    for (const [id, entry] of pendingRef.current.entries()) {
      if (entry.timer) clearTimeout(entry.timer);
      pendingRef.current.delete(id);
      void executeSave(entry.latest, entry.seq);
    }
  }, [executeSave]);

  useEffect(() => {
    const onPageHide = () => flushPendingSaves();
    window.addEventListener('pagehide', onPageHide);
    return () => {
      window.removeEventListener('pagehide', onPageHide);
      flushPendingSaves();
    };
  }, [flushPendingSaves]);

  const reloadCases = useCallback(async () => {
    try {
      const list = await loadCases();
      // Preserve any locally-pending unsaved edits over older remote snapshots
      const merged = list.map((rc) => pendingRef.current.get(rc.id)?.latest ?? rc);
      for (const [id, entry] of pendingRef.current.entries()) {
        if (!merged.some((x) => x.id === id)) merged.unshift(entry.latest);
      }
      setCases(merged);
    } catch {
      onToast('저장된 사례 목록을 불러오지 못했습니다.');
    }
  }, [onToast]);

  const updateActiveCase = useCallback(
    (updater: (prev: StudentCase) => StudentCase, forCaseId?: string) => {
      const prev = activeRef.current;
      if (forCaseId && prev.id !== forCaseId) return; // drop late async results from another case
      const next = updater(prev);
      if (next === prev) return;
      activeRef.current = next;
      setActiveCaseState(next);
      setCases((list) => {
        const idx = list.findIndex((x) => x.id === next.id);
        if (idx < 0) return list;
        const copy = [...list];
        copy[idx] = next;
        return copy;
      });
      schedulePersist(next, false);
    },
    [schedulePersist],
  );

  const updateCaseById = useCallback(
    (id: string, updater: (prev: StudentCase) => StudentCase) => {
      const target = casesRef.current.find((c) => c.id === id);
      if (!target) return;
      const next = updater(target);
      if (next === target) return;
      setCases((prev) => prev.map((c) => (c.id === id ? next : c)));
      if (activeRef.current.id === id) {
        activeRef.current = next;
        setActiveCaseState(next);
      }
      schedulePersist(next, true);
    },
    [schedulePersist],
  );

  const openCase = useCallback(
    (target: StudentCase, stage?: HStepsStage) => {
      flushPendingSaves();
      const next = stage ? { ...target, currentStage: stage } : target;
      activeRef.current = next;
      setActiveCaseState(next);
      clearPhotos();
    },
    [clearPhotos, flushPendingSaves],
  );

  const startNewCase = useCallback(
    (nextCase: StudentCase, opts?: { persistNow?: boolean }) => {
      flushPendingSaves();
      activeRef.current = nextCase;
      setActiveCaseState(nextCase);
      clearPhotos();
      if (opts?.persistNow) {
        setCases((prev) => [nextCase, ...prev.filter((x) => x.id !== nextCase.id)]);
        schedulePersist(nextCase, true);
      }
    },
    [clearPhotos, flushPendingSaves, schedulePersist],
  );

  const deleteCase = useCallback(
    async (id: string) => {
      const pending = pendingRef.current.get(id);
      if (pending?.timer) clearTimeout(pending.timer);
      pendingRef.current.delete(id);
      deletedIdsRef.current.add(id);

      setCases((prev) => prev.filter((x) => x.id !== id));
      if (activeRef.current.id === id) {
        const blank = createBlankCase(activeRef.current.unitId);
        activeRef.current = blank;
        setActiveCaseState(blank);
        clearPhotos();
      }
      try {
        await deleteCaseRecord(id);
        onToast('사례를 삭제했습니다.');
      } catch (err) {
        onToast(err instanceof Error ? err.message : '사례 삭제 중 오류가 발생했습니다.');
      }
    },
    [clearPhotos, onToast],
  );

  const resetOnSignOut = useCallback(() => {
    for (const entry of pendingRef.current.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    pendingRef.current.clear();
    latestSeqRef.current.clear();
    deletedIdsRef.current.clear();
    const blank = createBlankCase();
    activeRef.current = blank;
    setActiveCaseState(blank);
    setCases([]);
    clearPhotos();
  }, [clearPhotos]);

  return {
    cases,
    activeCase,
    activeRef,
    scanPhoto,
    expressPhoto,
    expressPhotoExpiresAt,
    setScanPhoto,
    setExpressPhoto,
    setExpressPhotoExpiresAt,
    reloadCases,
    updateActiveCase,
    updateCaseById,
    openCase,
    startNewCase,
    deleteCase,
    resetOnSignOut,
    persistImmediate: (c: StudentCase) => schedulePersist(c, true),
    flushPendingSaves,
  };
}
