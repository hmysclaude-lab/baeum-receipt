import { useCallback, useEffect, useRef, useState } from 'react';
import type { HStepsStage, StudentCase } from '../types/domain.ts';
import { deleteCaseRecord, fetchShortTermPhoto, loadCases, saveCaseRecord } from '../lib/api.ts';
import { hasAppliedAiJob, applyJobToSavedCase, reconcileAiCase } from '../lib/aiJobCase.ts';
import type { AiJobDetail, AiJobSummary } from '../lib/aiJobsTypes.ts';
import { deleteCaseAiJobs } from '../lib/aiJobClient.ts';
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
  const synced = useRef(new Map<string, StudentCase>());
  const saveErrors = useRef(new Map<string, Error>());
  const authGeneration = useRef(0);
  const deletedIdsRef = useRef<Set<string>>(new Set());

  activeRef.current = activeCase;
  casesRef.current = cases;

  /** The last restore started (case + photo ids), so a render does not start it twice. */
  const restoringRef = useRef('');
  const clearPhotos = useCallback(() => {
    restoringRef.current = ''; // the same case opened again restores again
    setScanPhoto(null);
    setExpressPhoto(null);
    setExpressPhotoExpiresAt(null);
  }, []);

  const executeSave = useCallback(
    (record: StudentCase, seq: number) => {
      const id = record.id;
      const generation = authGeneration.current;
      const prevChain = inFlightRef.current.get(id) ?? Promise.resolve();
      const nextChain = prevChain.then(async () => {
        if (generation !== authGeneration.current || deletedIdsRef.current.has(id)) return;
        const currentLatestSeq = latestSeqRef.current.get(id) ?? 0;
        if (seq < currentLatestSeq) return; // superseded by newer edit
        try {
          const base = synced.current.get(id);
          const saved = await saveCaseRecord(record, () => authGeneration.current === generation && !deletedIdsRef.current.has(id), base);
          if (generation !== authGeneration.current) return;
          saveErrors.current.delete(id);
          if (deletedIdsRef.current.has(id) || deletedIdsRef.current.has(saved.id)) return;
          if ((latestSeqRef.current.get(id) ?? 0) > seq) {
            // A new row has now been created. Later queued edits must use conditional UPDATE even if
            // they were made before this first INSERT returned.
            if (!base) synced.current.set(id,saved);
            return;
          }
          synced.current.set(saved.id,saved);
          if (activeRef.current.id === id) {
            const visible = {...saved,currentStage:activeRef.current.currentStage};
            activeRef.current = visible;
            setActiveCaseState(visible);
          }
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
          if (generation !== authGeneration.current) return;
          saveErrors.current.set(id, err instanceof Error ? err : new Error('사례 저장 중 오류가 발생했습니다.'));
          onToast(saveErrors.current.get(id)!.message);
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
    const generation = authGeneration.current;
    try {
      const seqs = new Map(latestSeqRef.current);
      const list = await loadCases(remote => {
        if (generation !== authGeneration.current) return;
        for (const c of remote) {
          if (seqs.get(c.id) !== latestSeqRef.current.get(c.id) || pendingRef.current.has(c.id)) continue;
          if (c.id !== activeRef.current.id || !synced.current.has(c.id)) synced.current.set(c.id,c);
        }
      }, onToast);
      if (generation !== authGeneration.current) return;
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

  /**
   * Writes a photo's number into its case, whichever case is open by now (null takes it out, only if it is still
   * `was`). False when there is no such case any more.
   */
  const setCasePhoto = useCallback(
    async (id: string, slot: 'scan' | 'express', photoId: string | null, was?: string): Promise<boolean> => {
      // A case left right after the crop may still be on its way to being saved for the first time.
      if (activeRef.current.id !== id) await inFlightRef.current.get(id);
      const target = latestLocal(id) ?? synced.current.get(id);
      if (!target || deletedIdsRef.current.has(id)) return false;
      if (was !== undefined && target[slot].photoId !== was) return true;
      const next = { ...target, [slot]: { ...target[slot], photoId } } as StudentCase;
      if (activeRef.current.id === id) {
        activeRef.current = next;
        setActiveCaseState(next);
      }
      setCases((prev) => prev.map((c) => (c.id === id ? next : c)));
      schedulePersist(next, activeRef.current.id !== id);
      return true;
    },
    [schedulePersist],
  );

  function latestLocal(id: string) {
    return activeRef.current.id === id ? activeRef.current : casesRef.current.find(c => c.id === id);
  }

  // Synchronously enqueue the ordinary pending save so a result can never overtake an older full-case write.
  const flushForAi = useCallback((id: string) => {
    if (deletedIdsRef.current.has(id)) throw new Error('이미 삭제된 사례입니다.');
    const pending = pendingRef.current.get(id);
    if (pending) {
      if (pending.timer) clearTimeout(pending.timer);
      pendingRef.current.delete(id);
      void executeSave(pending.latest,pending.seq);
    } else {
      const local = latestLocal(id);
      if (local && (saveErrors.current.has(id) || (!inFlightRef.current.has(id) && !casesRef.current.some(c => c.id === id)))) {
        schedulePersist(local,true);
      }
    }
  }, [executeSave,schedulePersist]);

  const prepareCaseForAi = useCallback(async (id: string) => {
    const generation = authGeneration.current;
    do {
      flushForAi(id);
      const waiting = inFlightRef.current.get(id);
      await waiting;
      if (authGeneration.current !== generation || deletedIdsRef.current.has(id)) throw new Error('이 사례를 더 이상 열 수 없습니다.');
      const failure = saveErrors.current.get(id);
      if (failure) throw failure;
      if (waiting === inFlightRef.current.get(id) && !pendingRef.current.has(id)) break;
    } while (true);
  }, [flushForAi]);

  const runAiCaseChange = useCallback(<T,>(id: string, operation: () => Promise<T>): Promise<T> => {
    const generation = authGeneration.current;
    function enqueue(): Promise<T> {
      if (generation !== authGeneration.current) return Promise.reject(new Error('로그인 계정이 변경되었습니다.'));
      flushForAi(id);
      const seq = latestSeqRef.current.get(id);
      const previous = inFlightRef.current.get(id) ?? Promise.resolve();
      const result = previous.then(async () => {
        if (authGeneration.current !== generation || deletedIdsRef.current.has(id)) throw new Error('이 사례를 더 이상 열 수 없습니다.');
        // A newer user edit may have superseded the save that was ahead of us. Release this turn and
        // take a fresh place behind that save rather than reading the previous remote snapshot.
        if (seq !== latestSeqRef.current.get(id)) return { retry: true as const };
        const failure = saveErrors.current.get(id);
        if (failure) throw failure;
        return { retry: false as const, value: await operation() };
      });
      inFlightRef.current.set(id,result.then(() => undefined, () => undefined));
      return result.then(out => out.retry ? enqueue() : out.value);
    }
    return enqueue();
  }, [flushForAi]);

  const receiveAiCase = useCallback((record: StudentCase, initial: StudentCase | undefined,
    applied?: {job:AiJobSummary;before?:StudentCase}) => {
    if (deletedIdsRef.current.has(record.id)) throw new Error('이미 삭제된 사례입니다.');
    const local = latestLocal(record.id);
    synced.current.set(record.id,record);
    const merged = {...reconcileAiCase(record,initial,local,applied)};
    if (activeRef.current.id === merged.id) {
      if (local) merged.currentStage = local.currentStage;
      activeRef.current = merged;
      setActiveCaseState(merged);
    }
    casesRef.current = [merged,...casesRef.current.filter(c => c.id !== merged.id)];
    setCases(casesRef.current);
    // This new sequence supersedes a pre-merge snapshot, even if its debounce timer already put it into the queue.
    if (local && initial && local !== initial) schedulePersist(merged,true);
    return merged;
  }, [schedulePersist]);

  const commitReviewedRevision = useCallback((detail: AiJobDetail, owner: string, key: string) => {
    const generation = authGeneration.current;
    return runAiCaseChange(detail.job.caseId, async () => {
      const initial = latestLocal(detail.job.caseId);
      const saved = await applyJobToSavedCase(detail, owner, undefined, key);
      if (generation !== authGeneration.current) throw new Error('로그인 계정이 변경되었습니다.');
      if (!saved.record) return 'missing' as const;
      const merged = receiveAiCase(saved.record, initial, {
        job: detail.job, before: saved.state === 'applied' ? saved.before : undefined,
      });
      if (detail.job.applied || hasAppliedAiJob(merged, detail.job)) return 'applied' as const;
      return saved.state === 'unavailable' ? 'missing' as const : 'changed' as const;
    });
  }, [runAiCaseChange,receiveAiCase]);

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
      const generation = authGeneration.current;
      const pending = pendingRef.current.get(id);
      if (pending?.timer) clearTimeout(pending.timer);
      pendingRef.current.delete(id);
      const target = casesRef.current.find((x) => x.id === id);
      const base = synced.current.get(id);
      deletedIdsRef.current.add(id);
      synced.current.delete(id);

      setCases((prev) => prev.filter((x) => x.id !== id));
      if (activeRef.current.id === id) {
        const blank = createBlankCase(activeRef.current.unitId);
        activeRef.current = blank;
        setActiveCaseState(blank);
        clearPhotos();
      }
      let recordGone = false;
      try {
        await inFlightRef.current.get(id);
        if (generation !== authGeneration.current) return;
        await deleteCaseRecord(id);
        recordGone = true;
        if (generation !== authGeneration.current) return;
        await deleteCaseAiJobs(id);
        onToast('사례를 삭제했습니다.');
      } catch (err) {
        if (generation === authGeneration.current && target && !recordGone) {
          // It is still there: back into the list, so it can be deleted again.
          deletedIdsRef.current.delete(id);
          if (base) synced.current.set(id, base);
          setCases((prev) => (prev.some((x) => x.id === id) ? prev : [target, ...prev]));
        }
        onToast(err instanceof Error ? err.message : '사례 삭제 중 오류가 발생했습니다.');
      }
    },
    [clearPhotos, onToast],
  );

  const resetOnSignOut = useCallback(() => {
    for (const entry of pendingRef.current.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    authGeneration.current++;
    saveErrors.current.clear();
    synced.current.clear();
    inFlightRef.current.clear();
    pendingRef.current.clear();
    latestSeqRef.current.clear();
    deletedIdsRef.current.clear();
    const blank = createBlankCase();
    activeRef.current = blank;
    casesRef.current = [];
    setActiveCaseState(blank);
    setCases([]);
    clearPhotos();
  }, [clearPhotos]);

  /*
   * Photos come back when a case is opened again. The browser only ever held them in memory, so a reload, another
   * case in between, or the home screen made every stage after S lose the problem photo and the teacher had to
   * upload it again. The server keeps it for the teacher's retention days (`photoId` in the case); here it is
   * fetched back for the open case. A photo that is gone (deleted or expired) is dropped from the case once, with a
   * note: what AI read from it stays in the case (src/lib/coreProblem.ts).
   */
  const scanPhotoId = activeCase.scan.photoId || null;
  const expressPhotoId = activeCase.express.photoId || null;
  const caseId = activeCase.id;
  const haveScanPhoto = Boolean(scanPhoto);
  const haveExpressPhoto = Boolean(expressPhoto);
  useEffect(() => {
    const wanted = [
      ['scan', !haveScanPhoto ? scanPhotoId : null],
      ['express', !haveExpressPhoto ? expressPhotoId : null],
    ].filter((entry): entry is ['scan' | 'express', string] => Boolean(entry[1]));
    if (!wanted.length) return;
    const key = `${caseId}|${wanted.map(([slot, id]) => `${slot}:${id}`).join('|')}`;
    if (restoringRef.current === key) return;
    restoringRef.current = key;
    let gone = 0;
    void (async () => {
      for (const [slot, photoId] of wanted) {
        try {
          const photo = await fetchShortTermPhoto(photoId);
          if (activeRef.current.id !== caseId || activeRef.current[slot].photoId !== photoId) return;
          if (photo) {
            if (photo.mimeType !== 'image/jpeg') continue; // crops are always JPEG; anything else is left alone
            const restored: CroppedImageResult = { url: photo.dataUrl, base64: photo.base64, mimeType: 'image/jpeg', originalUrl: photo.dataUrl };
            if (slot === 'scan') setScanPhoto((cur) => cur ?? restored);
            else {
              setExpressPhoto((cur) => cur ?? restored);
              setExpressPhotoExpiresAt(photo.expiresAt);
            }
          } else {
            gone += 1;
            const prev = activeRef.current;
            const next = { ...prev, [slot]: { ...prev[slot], photoId: null } } as StudentCase;
            activeRef.current = next;
            setActiveCaseState(next);
            setCases((list) => list.map((x) => (x.id === next.id ? next : x)));
            schedulePersist(next, false);
          }
        } catch {
          // Offline or signed out: keep the photoId and try again next time the case is opened.
          restoringRef.current = '';
        }
      }
      if (gone) onToast('보관 기간이 지난 사진은 다시 올려야 해요. 사진에서 읽어 둔 문제는 그대로 남아 있어요.');
    })();
  }, [caseId, scanPhotoId, expressPhotoId, haveScanPhoto, haveExpressPhoto, onToast, schedulePersist]);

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
    setCasePhoto,
    openCase,
    startNewCase,
    deleteCase,
    resetOnSignOut,
    persistImmediate: (c: StudentCase) => schedulePersist(c, true),
    flushPendingSaves,
    prepareCaseForAi, runAiCaseChange, receiveAiCase, commitReviewedRevision, casesRef,
  };
}
