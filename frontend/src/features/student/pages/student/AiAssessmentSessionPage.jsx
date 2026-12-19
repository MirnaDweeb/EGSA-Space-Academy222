import React, { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { aiAssessmentService, formatAiAssessmentError } from '../../services/aiAssessmentService';
import { ConfirmModal, LoadingState, PageHeader, ProgressBar } from '../../components/StateComponents.jsx';
import { useI18n } from '../../../../shared/i18n/I18nContext.jsx';

export const DEFAULT_EXPIRY_GRACE_MS = 15000;

export function getDraftStorageKey(attemptId) {
  return `egsa_ai_assessment_draft_${attemptId}`;
}

export function loadSessionDraft(attemptId, storage = typeof window !== 'undefined' ? window.sessionStorage : null) {
  if (!attemptId || !storage) return { answersMap: {}, currentIdx: 0, baseRevision: null, dirty: false };
  try {
    const raw = storage.getItem(getDraftStorageKey(attemptId));
    if (!raw) return { answersMap: {}, currentIdx: 0, baseRevision: null, dirty: false };
    const parsed = JSON.parse(raw);
    const answersMap =
      parsed && typeof parsed.answersMap === 'object' && parsed.answersMap !== null ? parsed.answersMap : {};
    const currentIdx = Number.isInteger(parsed?.currentIdx) && parsed.currentIdx >= 0 ? parsed.currentIdx : 0;
    const baseRevision = Number.isInteger(parsed?.baseRevision) && parsed.baseRevision >= 0 ? parsed.baseRevision : null;
    const dirty = parsed?.dirty === true;
    return { answersMap, currentIdx, baseRevision, dirty };
  } catch {
    return { answersMap: {}, currentIdx: 0, baseRevision: null, dirty: false };
  }
}

export function saveSessionDraft(
  attemptId,
  answersMap,
  currentIdx,
  storageOrMeta = typeof window !== 'undefined' ? window.sessionStorage : null,
  maybeMeta = {}
) {
  const isStorageObj =
    storageOrMeta &&
    (typeof storageOrMeta.setItem === 'function' || storageOrMeta === null);
  const storage = isStorageObj
    ? storageOrMeta
    : typeof window !== 'undefined'
    ? window.sessionStorage
    : null;
  const meta = isStorageObj ? maybeMeta || {} : storageOrMeta || {};
  if (!attemptId || !storage) return;
  try {
    storage.setItem(
      getDraftStorageKey(attemptId),
      JSON.stringify({
        answersMap: answersMap || {},
        currentIdx: currentIdx || 0,
        baseRevision: Number.isInteger(meta.baseRevision) ? meta.baseRevision : null,
        dirty: meta.dirty === true,
        savedAt: Date.now(),
      })
    );
  } catch {
    // Ignore quota or disabled storage errors
  }
}

export function buildAnswersMapFromArray(answers = []) {
  const map = {};
  for (const a of answers || []) {
    if (!a || !a.questionId) continue;
    map[a.questionId] = {
      questionId: a.questionId,
      ...(Number.isInteger(a.selectedIndex) ? { selectedIndex: a.selectedIndex } : {}),
      ...(Array.isArray(a.selectedIndices) && a.selectedIndices.length > 0
        ? { selectedIndices: [...a.selectedIndices] }
        : {}),
      ...(typeof a.booleanAnswer === 'boolean' ? { booleanAnswer: a.booleanAnswer } : {}),
      ...(a.textAnswer ? { textAnswer: a.textAnswer } : {}),
    };
  }
  return map;
}

/**
 * Backend-authoritative recovery rule:
 * - Always starts from backend answers and answerRevision.
 * - Uses local secondary recovery buffer ONLY when local.dirty === true and its
 *   baseRevision matches serverRevision (i.e. newer unsaved offline buffer on top of same revision).
 * - Never lets a stale local buffer overwrite a newer backend revision.
 */
export function reconcileAttemptDraft({ serverAnswers = [], serverRevision = 0, localDraft = null } = {}) {
  const serverMap = buildAnswersMapFromArray(serverAnswers);
  const rev = Number.isInteger(serverRevision) && serverRevision >= 0 ? serverRevision : 0;

  const hasValidLocalOverlay =
    localDraft &&
    localDraft.dirty === true &&
    localDraft.baseRevision === rev &&
    localDraft.answersMap &&
    Object.keys(localDraft.answersMap).length > 0;

  if (!hasValidLocalOverlay) {
    return {
      answersMap: serverMap,
      effectiveRevision: rev,
      unsyncedQuestionIds: [],
      discardedStaleLocal: Boolean(
        localDraft &&
          localDraft.answersMap &&
          Object.keys(localDraft.answersMap).length > 0 &&
          localDraft.baseRevision !== null &&
          rev > localDraft.baseRevision
      ),
    };
  }

  const merged = { ...serverMap, ...localDraft.answersMap };
  const unsyncedQuestionIds = Object.keys(localDraft.answersMap);
  return {
    answersMap: merged,
    effectiveRevision: rev,
    unsyncedQuestionIds,
    discardedStaleLocal: false,
  };
}

/**
 * Reconciles 409 DRAFT_REVISION_CONFLICT without silently discarding either version:
 * adopts all newer server answers and preserves only locally dirty question edits
 * made in this tab before re-syncing against the new server revision.
 */
export function reconcileConflictResponse({
  currentAnswersMap = {},
  dirtyQuestionIds = [],
  conflictData = {},
} = {}) {
  const serverMap = buildAnswersMapFromArray(conflictData?.answers || []);
  const reconciled = { ...serverMap };
  const preservedDirtyIds = [];

  for (const qId of dirtyQuestionIds || []) {
    if (Object.prototype.hasOwnProperty.call(currentAnswersMap, qId)) {
      reconciled[qId] = currentAnswersMap[qId];
      preservedDirtyIds.push(qId);
    }
  }

  return {
    answersMap: reconciled,
    serverRevision: Number.isInteger(conflictData?.answerRevision) ? conflictData.answerRevision : 0,
    preservedDirtyIds,
  };
}

export function clearSessionDraft(attemptId, storage = typeof window !== 'undefined' ? window.sessionStorage : null) {
  if (!attemptId || !storage) return;
  try {
    storage.removeItem(getDraftStorageKey(attemptId));
  } catch {
    // Ignore storage removal errors
  }
}

export function computeClockOffsetMs(serverNow, clientNow = Date.now()) {
  if (!serverNow) return 0;
  const parsed = new Date(serverNow).getTime();
  if (!Number.isFinite(parsed)) return 0;
  return parsed - clientNow;
}

export function computeRemainingTiming(
  expiresAt,
  clockOffsetMs = 0,
  graceMs = DEFAULT_EXPIRY_GRACE_MS,
  clientNow = Date.now()
) {
  if (!expiresAt) {
    return { remainingMs: null, graceRemainingMs: null, inGraceWindow: false, isGraceExpired: false };
  }
  const expiresAtMs = new Date(expiresAt).getTime();
  if (!Number.isFinite(expiresAtMs)) {
    return { remainingMs: null, graceRemainingMs: null, inGraceWindow: false, isGraceExpired: false };
  }
  const approxServerNow = clientNow + clockOffsetMs;
  const rawDiff = expiresAtMs - approxServerNow;
  const effectiveGrace = Number.isFinite(Number(graceMs)) && Number(graceMs) >= 0 ? Number(graceMs) : DEFAULT_EXPIRY_GRACE_MS;
  const graceDiff = expiresAtMs + effectiveGrace - approxServerNow;
  return {
    remainingMs: Math.max(0, rawDiff),
    graceRemainingMs: Math.max(0, graceDiff),
    inGraceWindow: rawDiff <= 0 && graceDiff > 0,
    isGraceExpired: graceDiff <= 0,
  };
}

function formatRemainingTime(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export default function AiAssessmentSessionPage() {
  const { attemptId } = useParams();
  const navigate = useNavigate();
  const { tx } = useI18n();

  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(null);
  const [currentIdx, setCurrentIdx] = useState(0);
  const [answersMap, setAnswersMap] = useState({});
  const [timing, setTiming] = useState({
    remainingMs: null,
    graceRemainingMs: null,
    inGraceWindow: false,
    isGraceExpired: false,
  });
  const [loadError, setLoadError] = useState('');
  const [submitError, setSubmitError] = useState('');
  const [saveState, setSaveState] = useState('idle'); // 'idle' | 'saving' | 'saved' | 'error' | 'conflict'
  const [syncNotice, setSyncNotice] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [showConfirm, setShowConfirm] = useState(false);

  const clockOffsetMsRef = useRef(0);
  const draftLoadedAttemptRef = useRef(null);
  const serverRevisionRef = useRef(0);
  const latestAnswersMapRef = useRef({});
  const dirtyQuestionIdsRef = useRef(new Set());
  const saveTimerRef = useRef(null);
  const isSavingRef = useRef(false);
  const resyncQueuedRef = useRef(false);
  const submitInFlightRef = useRef(false);
  const mountedRef = useRef(true);

  const buildPayloadEntriesForIds = (qList, sourceMap, idsFilter = null) => {
    const allowedSet = idsFilter ? new Set(idsFilter) : null;
    const out = [];
    for (const q of qList || []) {
      if (allowedSet && !allowedSet.has(q.questionId)) continue;
      const entry = sourceMap[q.questionId] || { questionId: q.questionId };
      out.push({
        questionId: q.questionId,
        ...(q.type === 'MCQ'
          ? { selectedIndex: Number.isInteger(entry.selectedIndex) ? entry.selectedIndex : null }
          : {}),
        ...(q.type === 'MULTI_SELECT'
          ? { selectedIndices: Array.isArray(entry.selectedIndices) ? entry.selectedIndices : [] }
          : {}),
        ...(q.type === 'TRUE_FALSE'
          ? { booleanAnswer: typeof entry.booleanAnswer === 'boolean' ? entry.booleanAnswer : null }
          : {}),
        ...(q.type === 'SHORT_ANSWER' ? { textAnswer: entry.textAnswer || '' } : {}),
      });
    }
    return out;
  };

  const flushPendingSave = async (attemptObj = attempt) => {
    if (!attemptObj || attemptObj.status !== 'IN_PROGRESS') return;
    if (dirtyQuestionIdsRef.current.size === 0) return;

    if (isSavingRef.current) {
      resyncQueuedRef.current = true;
      return;
    }

    isSavingRef.current = true;
    resyncQueuedRef.current = false;
    if (mountedRef.current) setSaveState('saving');

    const sentIds = Array.from(dirtyQuestionIdsRef.current);
    const snapshotSentEntries = {};
    for (const qId of sentIds) {
      snapshotSentEntries[qId] = latestAnswersMapRef.current[qId];
    }

    const patchAnswers = buildPayloadEntriesForIds(
      attemptObj.questions || [],
      latestAnswersMapRef.current,
      sentIds
    );

    if (patchAnswers.length === 0) {
      isSavingRef.current = false;
      return;
    }

    try {
      const res = await aiAssessmentService.saveAnswers(attemptId, {
        expectedRevision: serverRevisionRef.current,
        answers: patchAnswers,
      });
      const nextRev = Number.isInteger(res?.data?.answerRevision)
        ? res.data.answerRevision
        : serverRevisionRef.current + 1;
      serverRevisionRef.current = nextRev;

      for (const qId of sentIds) {
        if (latestAnswersMapRef.current[qId] === snapshotSentEntries[qId]) {
          dirtyQuestionIdsRef.current.delete(qId);
        } else {
          resyncQueuedRef.current = true;
        }
      }

      saveSessionDraft(attemptId, latestAnswersMapRef.current, currentIdx, {
        baseRevision: nextRev,
        dirty: dirtyQuestionIdsRef.current.size > 0,
      });

      if (mountedRef.current) {
        setSaveState(dirtyQuestionIdsRef.current.size > 0 ? 'saving' : 'saved');
        setSyncNotice('');
      }
    } catch (err) {
      const errCode = err?.response?.data?.code;
      if (errCode === 'ASSESSMENT_ALREADY_SUBMITTED') {
        clearSessionDraft(attemptId);
        if (mountedRef.current) {
          navigate(`/student/ai-assessment/result/${attemptId}`, { replace: true });
        }
        return;
      }
      if (errCode === 'ASSESSMENT_EXPIRED') {
        clearSessionDraft(attemptId);
        if (mountedRef.current) {
          setAttempt((prev) => (prev ? { ...prev, status: 'EXPIRED' } : prev));
        }
        return;
      }
      if (errCode === 'DRAFT_REVISION_CONFLICT') {
        const conflictData = err?.response?.data?.data || {};
        const reconciled = reconcileConflictResponse({
          currentAnswersMap: latestAnswersMapRef.current,
          dirtyQuestionIds: Array.from(dirtyQuestionIdsRef.current),
          conflictData,
        });
        serverRevisionRef.current = reconciled.serverRevision;
        latestAnswersMapRef.current = reconciled.answersMap;
        dirtyQuestionIdsRef.current = new Set(reconciled.preservedDirtyIds);
        saveSessionDraft(attemptId, reconciled.answersMap, currentIdx, {
          baseRevision: reconciled.serverRevision,
          dirty: reconciled.preservedDirtyIds.length > 0,
        });
        if (mountedRef.current) {
          setAnswersMap(reconciled.answersMap);
          setSaveState('conflict');
          setSyncNotice(
            tx(
              'Synced newer answers saved from another tab/session.',
              'تمت مزامنة إجابات أحدث محفوظة من تبويب أو جلسة أخرى.'
            )
          );
        }
        if (reconciled.preservedDirtyIds.length > 0) {
          resyncQueuedRef.current = true;
        }
        return;
      }

      if (mountedRef.current) {
        setSaveState('error');
      }
    } finally {
      isSavingRef.current = false;
      if (resyncQueuedRef.current && mountedRef.current) {
        resyncQueuedRef.current = false;
        flushPendingSave(attemptObj);
      }
    }
  };

  const scheduleBackendSave = (attemptObj = attempt) => {
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(() => {
      flushPendingSave(attemptObj);
    }, 450);
  };

  useEffect(() => {
    mountedRef.current = true;
    draftLoadedAttemptRef.current = null;
    dirtyQuestionIdsRef.current = new Set();
    submitInFlightRef.current = false;
    setLoading(true);
    setLoadError('');
    setSaveState('idle');
    setSyncNotice('');

    aiAssessmentService
      .getAttempt(attemptId)
      .then((res) => {
        if (!mountedRef.current) return;
        const data = res.data;
        if (data?.status === 'SUBMITTED') {
          clearSessionDraft(attemptId);
          navigate(`/student/ai-assessment/result/${attemptId}`, { replace: true });
          return;
        }
        const serverRev = Number.isInteger(data?.answerRevision) ? data.answerRevision : 0;
        serverRevisionRef.current = serverRev;

        if (data?.status === 'EXPIRED') {
          clearSessionDraft(attemptId);
        } else {
          const localDraft = loadSessionDraft(attemptId);
          const reconciled = reconcileAttemptDraft({
            serverAnswers: data?.answers || [],
            serverRevision: serverRev,
            localDraft,
          });
          const qLen = (data?.questions || []).length;
          const clampedIdx = qLen > 0 ? Math.min(localDraft.currentIdx, qLen - 1) : 0;

          latestAnswersMapRef.current = reconciled.answersMap;
          dirtyQuestionIdsRef.current = new Set(reconciled.unsyncedQuestionIds);
          setAnswersMap(reconciled.answersMap);
          setCurrentIdx(clampedIdx);
          draftLoadedAttemptRef.current = attemptId;

          if (reconciled.discardedStaleLocal) {
            saveSessionDraft(attemptId, reconciled.answersMap, clampedIdx, {
              baseRevision: serverRev,
              dirty: false,
            });
            setSaveState('saved');
          } else if (reconciled.unsyncedQuestionIds.length > 0) {
            setTimeout(() => flushPendingSave(data), 50);
          } else if ((data?.answers || []).length > 0) {
            setSaveState('saved');
          }
        }

        const offsetMs = computeClockOffsetMs(data?.serverNow);
        clockOffsetMsRef.current = offsetMs;
        const graceMs = data?.expiryGraceMs ?? DEFAULT_EXPIRY_GRACE_MS;
        setTiming(computeRemainingTiming(data?.expiresAt, offsetMs, graceMs));
        setAttempt(data);
      })
      .catch((err) => {
        if (!mountedRef.current) return;
        setLoadError(formatAiAssessmentError(err, tx));
      })
      .finally(() => {
        if (mountedRef.current) setLoading(false);
      });

    return () => {
      mountedRef.current = false;
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    };
  }, [attemptId, navigate]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!attempt?.expiresAt || attempt?.status !== 'IN_PROGRESS') return;
    const graceMs = attempt?.expiryGraceMs ?? DEFAULT_EXPIRY_GRACE_MS;
    const tick = () => {
      const next = computeRemainingTiming(attempt.expiresAt, clockOffsetMsRef.current, graceMs);
      setTiming(next);
      if (next.isGraceExpired) {
        clearSessionDraft(attemptId);
      }
    };
    tick();
    const interval = setInterval(tick, 1000);
    return () => clearInterval(interval);
  }, [attempt?.expiresAt, attempt?.status, attempt?.expiryGraceMs, attemptId]);

  useEffect(() => {
    if (draftLoadedAttemptRef.current !== attemptId) return;
    if (attempt?.status !== 'IN_PROGRESS') return;
    if (timing.isGraceExpired) return;
    saveSessionDraft(attemptId, answersMap, currentIdx, {
      baseRevision: serverRevisionRef.current,
      dirty: dirtyQuestionIdsRef.current.size > 0,
    });
  }, [attemptId, attempt?.status, answersMap, currentIdx, timing.isGraceExpired]);

  if (loading) {
    return <LoadingState label={tx('Loading your personalized assessment…', 'جارٍ تحميل تقييمك المخصص…')} />;
  }

  if (loadError || !attempt) {
    return (
      <div className="egsa-card p-5 text-center my-4">
        <i className="fa-solid fa-triangle-exclamation fa-2x text-warning mb-3"></i>
        <h5 className="fw-bold text-dark mb-2">{tx('Assessment Session Notice', 'تنبيه جلسة التقييم')}</h5>
        <p className="text-muted small mx-auto mb-4" style={{ maxWidth: '480px' }}>
          {loadError || tx('Assessment session not found.', 'تعذر العثور على جلسة التقييم.')}
        </p>
        <Link to="/student/programs" className="btn btn-primary btn-sm">
          {tx('Explore Programs', 'استكشاف البرامج')}
        </Link>
      </div>
    );
  }

  const courseId = attempt.course?._id || attempt.course;
  const isExpired = attempt.status === 'EXPIRED' || timing.isGraceExpired;

  if (isExpired) {
    return (
      <div className="egsa-card p-5 text-center my-4">
        <i className="fa-solid fa-hourglass-end fa-2x text-warning mb-3"></i>
        <h5 className="fw-bold text-dark mb-2">{tx('Assessment Time Expired', 'انتهى وقت التقييم')}</h5>
        <p className="text-muted small mx-auto mb-4" style={{ maxWidth: '500px' }}>
          {tx(
            'Your assessment timer has ended. You can start a fresh assessment attempt or proceed directly to your course application.',
            'انتهى الوقت المحدد لهذه المحاولة. يمكنك بدء محاولة جديدة أو التقديم للبرنامج مباشرة.'
          )}
        </p>
        <div className="d-flex justify-content-center gap-2 flex-wrap">
          <Link to={`/student/ai-assessment/course/${courseId}`} className="btn btn-primary btn-sm">
            {tx('Start New Attempt', 'بدء محاولة جديدة')}
          </Link>
          <Link to={`/student/courses/${courseId}`} className="btn btn-outline-secondary btn-sm">
            {tx('Return to Course', 'العودة إلى البرنامج')}
          </Link>
        </div>
      </div>
    );
  }

  const questions = attempt.questions || [];
  const currentQ = questions[currentIdx];

  const isAnswered = (q) => {
    const a = answersMap[q.questionId];
    if (!a) return false;
    if (q.type === 'MCQ') return Number.isInteger(a.selectedIndex);
    if (q.type === 'MULTI_SELECT') return Array.isArray(a.selectedIndices) && a.selectedIndices.length > 0;
    if (q.type === 'TRUE_FALSE') return typeof a.booleanAnswer === 'boolean';
    if (q.type === 'SHORT_ANSWER') return Boolean(a.textAnswer && a.textAnswer.trim().length > 0);
    return false;
  };

  const answeredCount = questions.filter(isAnswered).length;
  const progressPct = questions.length > 0 ? Math.round((answeredCount / questions.length) * 100) : 0;

  const updateAnswerAndSync = (qId, updaterFn) => {
    setAnswersMap((prev) => {
      const next = updaterFn(prev);
      latestAnswersMapRef.current = next;
      dirtyQuestionIdsRef.current.add(qId);
      return next;
    });
    scheduleBackendSave();
  };

  const setMcqAnswer = (qId, idx) => {
    updateAnswerAndSync(qId, (prev) => ({ ...prev, [qId]: { questionId: qId, selectedIndex: idx } }));
  };

  const toggleMultiSelect = (qId, idx) => {
    updateAnswerAndSync(qId, (prev) => {
      const existing = Array.isArray(prev[qId]?.selectedIndices) ? prev[qId].selectedIndices : [];
      const next = existing.includes(idx) ? existing.filter((x) => x !== idx) : [...existing, idx];
      return { ...prev, [qId]: { questionId: qId, selectedIndices: next } };
    });
  };

  const setBooleanAnswer = (qId, val) => {
    updateAnswerAndSync(qId, (prev) => ({ ...prev, [qId]: { questionId: qId, booleanAnswer: val } }));
  };

  const setTextAnswer = (qId, text) => {
    updateAnswerAndSync(qId, (prev) => ({ ...prev, [qId]: { questionId: qId, textAnswer: text } }));
  };

  const handleSubmitConfirmed = async () => {
    if (submitInFlightRef.current) return;
    submitInFlightRef.current = true;
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    setShowConfirm(false);
    setSubmitting(true);
    setSubmitError('');

    const currentMap = latestAnswersMapRef.current;
    const payload = questions.map((q) => {
      const entry = currentMap[q.questionId] || { questionId: q.questionId };
      return {
        questionId: q.questionId,
        ...(q.type === 'MCQ' && Number.isInteger(entry.selectedIndex) ? { selectedIndex: entry.selectedIndex } : {}),
        ...(q.type === 'MULTI_SELECT' && Array.isArray(entry.selectedIndices)
          ? { selectedIndices: entry.selectedIndices }
          : {}),
        ...(q.type === 'TRUE_FALSE' && typeof entry.booleanAnswer === 'boolean'
          ? { booleanAnswer: entry.booleanAnswer }
          : {}),
        ...(q.type === 'SHORT_ANSWER' ? { textAnswer: entry.textAnswer || '' } : {}),
      };
    });

    try {
      await aiAssessmentService.submit(attemptId, payload);
      clearSessionDraft(attemptId);
      navigate(`/student/ai-assessment/result/${attemptId}`, { replace: true });
    } catch (err) {
      submitInFlightRef.current = false;
      if (err?.response?.data?.code === 'ASSESSMENT_ALREADY_SUBMITTED') {
        clearSessionDraft(attemptId);
        navigate(`/student/ai-assessment/result/${attemptId}`, { replace: true });
        return;
      }
      if (err?.response?.data?.code === 'ASSESSMENT_EXPIRED') {
        clearSessionDraft(attemptId);
        setAttempt((prev) => (prev ? { ...prev, status: 'EXPIRED' } : prev));
        return;
      }
      setSubmitError(formatAiAssessmentError(err, tx));
    } finally {
      setSubmitting(false);
    }
  };

  const curAnswer = currentQ ? answersMap[currentQ.questionId] || {} : {};

  return (
    <div>
      <PageHeader
        title={attempt.course?.title || tx('AI Self-Assessment', 'التقييم الذاتي')}
        subtitle={tx(
          `Attempt #${attempt.attemptNumber || 1} · Optional Foundational Check`,
          `المحاولة رقم ${attempt.attemptNumber || 1} · تقييم أساسي اختياري`
        )}
        actions={
          <div className="d-flex align-items-center gap-2">
            {timing.remainingMs !== null && (
              <span
                className={`badge px-3 py-2 fs-6 ${
                  timing.inGraceWindow || timing.remainingMs < 180000
                    ? 'bg-danger-subtle text-danger border border-danger-subtle'
                    : 'bg-light text-dark border'
                }`}
              >
                <i className="fa-regular fa-clock me-1"></i>
                {timing.inGraceWindow
                  ? tx(
                      `Grace ${Math.ceil((timing.graceRemainingMs || 0) / 1000)}s`,
                      `مهلة ${Math.ceil((timing.graceRemainingMs || 0) / 1000)}ث`
                    )
                  : formatRemainingTime(timing.remainingMs)}
              </span>
            )}
            <Link to={`/student/courses/${courseId}`} className="btn btn-outline-secondary btn-sm">
              {tx('Exit to Course', 'العودة للبرنامج')}
            </Link>
          </div>
        }
      />

      {timing.inGraceWindow && (
        <div className="alert alert-danger d-flex flex-column flex-md-row align-items-md-center justify-content-between gap-2 mb-3">
          <div className="small fw-semibold">
            <i className="fa-solid fa-hourglass-half me-2"></i>
            {tx(
              `The assessment timer has ended. Submit now within the ${Math.ceil(
                (timing.graceRemainingMs || 0) / 1000
              )}-second grace period.`,
              `انتهى وقت التقييم. يرجى الإرسال الآن خلال فترة السماح المتبقية (${Math.ceil(
                (timing.graceRemainingMs || 0) / 1000
              )} ثانية).`
            )}
          </div>
          <button
            type="button"
            className="btn btn-danger btn-sm fw-bold"
            disabled={submitting}
            onClick={handleSubmitConfirmed}
          >
            {tx('Submit Now', 'إرسال الآن')}
          </button>
        </div>
      )}

      {submitError && (
        <div className="alert alert-warning d-flex flex-column flex-md-row align-items-md-center justify-content-between gap-2 mb-3">
          <div className="small">
            <i className="fa-solid fa-triangle-exclamation me-2"></i>
            {submitError}
          </div>
          <Link to={`/student/courses/${courseId}`} className="btn btn-sm btn-outline-dark">
            {tx('Go to Course & Apply Anyway', 'الانتقال للبرنامج والتقديم')}
          </Link>
        </div>
      )}

      {syncNotice && (
        <div className="alert alert-info py-2 px-3 small mb-3">
          <i className="fa-solid fa-rotate me-2"></i>
          {syncNotice}
        </div>
      )}

      {/* Progress & Question Navigator */}
      <div className="egsa-card p-3 mb-4">
        <div className="d-flex flex-wrap justify-content-between align-items-center small text-muted gap-2 mb-2">
          <span>
            {tx(
              `Question ${currentIdx + 1} of ${questions.length}`,
              `السؤال ${currentIdx + 1} من ${questions.length}`
            )}
          </span>
          <div className="d-flex align-items-center gap-2">
            {saveState === 'saving' && (
              <span className="badge bg-light text-secondary border">
                <i className="fa-solid fa-spinner fa-spin me-1"></i>
                {tx('Saving…', 'جارٍ الحفظ…')}
              </span>
            )}
            {saveState === 'saved' && (
              <span className="badge bg-success-subtle text-success border border-success-subtle">
                <i className="fa-solid fa-cloud-check me-1"></i>
                {tx('Saved', 'تم الحفظ')}
              </span>
            )}
            {saveState === 'error' && (
              <button
                type="button"
                className="btn btn-outline-warning btn-sm py-0 px-2"
                onClick={() => flushPendingSave()}
              >
                <i className="fa-solid fa-triangle-exclamation me-1"></i>
                {tx('Save failed · Retry', 'فشل الحفظ · إعادة المحاولة')}
              </button>
            )}
            <span>
              {tx(`${answeredCount} of ${questions.length} answered`, `تمت الإجابة على ${answeredCount} من ${questions.length}`)}
            </span>
          </div>
        </div>
        <ProgressBar percent={progressPct} height={8} />

        <div className="d-flex flex-wrap gap-1 mt-3">
          {questions.map((q, idx) => {
            const active = idx === currentIdx;
            const done = isAnswered(q);
            return (
              <button
                key={q.questionId}
                type="button"
                onClick={() => setCurrentIdx(idx)}
                className={`btn btn-sm ${
                  active ? 'btn-primary' : done ? 'btn-outline-success' : 'btn-outline-secondary'
                }`}
                style={{ minWidth: '38px' }}
              >
                {idx + 1}
              </button>
            );
          })}
        </div>
      </div>

      {/* Question Card */}
      {currentQ && (
        <div className="egsa-card p-4 mb-4">
          <div className="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-3">
            <div className="d-flex flex-wrap gap-2">
              <span className="badge bg-primary-egsa">{currentQ.competencyName}</span>
              <span className="badge bg-light text-dark border">{currentQ.topic}</span>
            </div>
            <div className="d-flex gap-2">
              <span className="badge bg-secondary-subtle text-dark">{currentQ.type.replace('_', ' ')}</span>
              <span className="badge bg-light text-muted border">{currentQ.difficulty}</span>
            </div>
          </div>

          <h5 className="fw-bold text-dark mb-4">{currentQ.prompt}</h5>

          {/* MCQ */}
          {currentQ.type === 'MCQ' && (
            <div className="d-flex flex-column gap-2">
              {(currentQ.options || []).map((opt, idx) => {
                const selected = curAnswer.selectedIndex === idx;
                return (
                  <label
                    key={idx}
                    className={`p-3 border rounded d-flex align-items-center gap-3 ${
                      selected ? 'border-primary bg-primary-subtle' : 'bg-white'
                    }`}
                    style={{ cursor: 'pointer' }}
                  >
                    <input
                      type="radio"
                      className="form-check-input mt-0"
                      name={`q-${currentQ.questionId}`}
                      checked={selected}
                      onChange={() => setMcqAnswer(currentQ.questionId, idx)}
                    />
                    <span className="text-dark">{opt}</span>
                  </label>
                );
              })}
            </div>
          )}

          {/* MULTI_SELECT */}
          {currentQ.type === 'MULTI_SELECT' && (
            <div>
              <p className="text-muted small mb-2">
                {tx('Select all options that apply.', 'اختر جميع الإجابات الصحيحة.')}
              </p>
              <div className="d-flex flex-column gap-2">
                {(currentQ.options || []).map((opt, idx) => {
                  const selected =
                    Array.isArray(curAnswer.selectedIndices) && curAnswer.selectedIndices.includes(idx);
                  return (
                    <label
                      key={idx}
                      className={`p-3 border rounded d-flex align-items-center gap-3 ${
                        selected ? 'border-primary bg-primary-subtle' : 'bg-white'
                      }`}
                      style={{ cursor: 'pointer' }}
                    >
                      <input
                        type="checkbox"
                        className="form-check-input mt-0"
                        checked={selected}
                        onChange={() => toggleMultiSelect(currentQ.questionId, idx)}
                      />
                      <span className="text-dark">{opt}</span>
                    </label>
                  );
                })}
              </div>
            </div>
          )}

          {/* TRUE_FALSE */}
          {currentQ.type === 'TRUE_FALSE' && (
            <div className="row g-3">
              {[
                { val: true, label: tx('True', 'صواب') },
                { val: false, label: tx('False', 'خطأ') },
              ].map((item) => {
                const selected = curAnswer.booleanAnswer === item.val;
                return (
                  <div className="col-sm-6" key={String(item.val)}>
                    <label
                      className={`p-3 border rounded d-flex align-items-center gap-3 w-100 ${
                        selected ? 'border-primary bg-primary-subtle' : 'bg-white'
                      }`}
                      style={{ cursor: 'pointer' }}
                    >
                      <input
                        type="radio"
                        className="form-check-input mt-0"
                        name={`q-${currentQ.questionId}`}
                        checked={selected}
                        onChange={() => setBooleanAnswer(currentQ.questionId, item.val)}
                      />
                      <span className="fw-semibold text-dark">{item.label}</span>
                    </label>
                  </div>
                );
              })}
            </div>
          )}

          {/* SHORT_ANSWER */}
          {currentQ.type === 'SHORT_ANSWER' && (
            <div>
              <textarea
                className="form-control"
                rows={4}
                maxLength={2000}
                placeholder={tx('Write a concise, clear technical response…', 'اكتب إجابة تقنية موجزة وواضحة…')}
                value={curAnswer.textAnswer || ''}
                onChange={(e) => setTextAnswer(currentQ.questionId, e.target.value)}
              />
              <div className="d-flex justify-content-end mt-1">
                <small className="text-muted">{(curAnswer.textAnswer || '').length} / 2000</small>
              </div>
            </div>
          )}

          {/* Navigation Controls */}
          <div className="d-flex justify-content-between align-items-center mt-4 pt-3 border-top">
            <button
              type="button"
              className="btn btn-outline-secondary"
              disabled={currentIdx === 0 || submitting}
              onClick={() => setCurrentIdx((i) => Math.max(0, i - 1))}
            >
              <i className="fa-solid fa-arrow-left me-1"></i>
              {tx('Previous', 'السابق')}
            </button>

            <div className="d-flex gap-2">
              {currentIdx < questions.length - 1 ? (
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={submitting}
                  onClick={() => setCurrentIdx((i) => Math.min(questions.length - 1, i + 1))}
                >
                  {tx('Next', 'التالي')}
                  <i className="fa-solid fa-arrow-right ms-1"></i>
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn-success fw-bold"
                  disabled={submitting}
                  onClick={() => setShowConfirm(true)}
                >
                  {submitting ? (
                    <>
                      <span className="spinner-border spinner-border-sm me-2" role="status"></span>
                      {tx('Evaluating…', 'جارٍ التقييم…')}
                    </>
                  ) : (
                    <>
                      <i className="fa-solid fa-check-double me-2"></i>
                      {tx('Submit Assessment', 'إرسال التقييم')}
                    </>
                  )}
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      {currentIdx < questions.length - 1 && (
        <div className="text-end">
          <button
            type="button"
            className="btn btn-outline-success btn-sm"
            disabled={submitting}
            onClick={() => setShowConfirm(true)}
          >
            {tx('Finish & Submit Assessment', 'إنهاء وإرسال التقييم')}
          </button>
        </div>
      )}

      <ConfirmModal
        show={showConfirm}
        title={tx('Submit AI Self-Assessment?', 'إرسال التقييم الذاتي؟')}
        message={tx(
          `You have answered ${answeredCount} of ${questions.length} questions. Once submitted, your responses will be evaluated by the AI advisor.`,
          `لقد أجبت على ${answeredCount} من أصل ${questions.length} أسئلة. بعد الإرسال سيتم تقييم إجاباتك وتحليل جاهزيتك.`
        )}
        confirmText={tx('Submit Now', 'إرسال الآن')}
        confirmVariant="success"
        onConfirm={handleSubmitConfirmed}
        onCancel={() => setShowConfirm(false)}
      />
    </div>
  );
}
