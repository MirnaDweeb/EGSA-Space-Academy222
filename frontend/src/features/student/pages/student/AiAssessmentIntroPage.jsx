import React, { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { aiAssessmentService, formatAiAssessmentError } from '../../services/aiAssessmentService';
import { courseService } from '../../services/courseService';
import { LoadingState, PageHeader, StatusBadge } from '../../components/StateComponents.jsx';
import ApplyModal from '../../components/student/ApplyModal.jsx';
import { useI18n } from '../../../../shared/i18n/I18nContext.jsx';

export const MAX_EXPANSION_AUTO_RETRIES = 5;
export const MAX_JOB_POLL_ATTEMPTS = 120;
export const JOB_POLL_INTERVAL_MS = 2000;

export function GenerationJobStatusBanner({
  jobState,
  starting = false,
  cancelling = false,
  onRetry = () => {},
  onCancel = () => {},
  onApplyDirectly = null,
  tx = (en) => en,
}) {
  if (!jobState || !jobState.status) return null;

  const { status, isQueued, message } = jobState;

  if (status === 'GENERATING') {
    return (
      <div className="alert alert-info small mb-3" role="status" aria-live="polite">
        <div className="d-flex align-items-center gap-2 mb-1">
          <span className="spinner-border spinner-border-sm text-primary" role="status" aria-hidden="true"></span>
          <strong className="text-dark">
            {tx('Preparing your personalized assessment...', 'جارٍ تجهيز تقييمك الشخصي...')}
          </strong>
        </div>
        <div className="text-muted mb-2">
          {isQueued
            ? tx(
                'Your request is queued and will begin momentarily. You will be redirected automatically once ready.',
                'طلبك في قائمة الانتظار وسيبدأ خلال لحظات. سيتم توجيهك تلقائياً فور الجاهزية.'
              )
            : tx(
                'We are tailoring a fresh set of questions matched to your course competencies. Please keep this page open.',
                'نقوم الآن بتجهيز مجموعة أسئلة جديدة متوافقة مع كفاءات البرنامج. يرجى إبقاء هذه الصفحة مفتوحة.'
              )}
        </div>
        <div className="d-flex flex-wrap gap-2">
          <button
            type="button"
            className="btn btn-outline-secondary btn-sm"
            disabled={cancelling}
            onClick={onCancel}
          >
            {cancelling ? tx('Cancelling...', 'جارٍ الإلغاء...') : tx('Cancel Preparation', 'إلغاء التجهيز')}
          </button>
          {typeof onApplyDirectly === 'function' && (
            <button type="button" className="btn btn-outline-primary btn-sm" onClick={onApplyDirectly}>
              {tx('Skip & Apply Anyway', 'تخطي والتقديم مباشرة')}
            </button>
          )}
        </div>
      </div>
    );
  }

  if (status === 'READY') {
    return (
      <div className="alert alert-success small mb-3" role="status">
        <i className="fa-solid fa-circle-check me-2"></i>
        <strong>{tx('Your personalized assessment is ready.', 'تقييمك الشخصي جاهز الآن.')}</strong>
      </div>
    );
  }

  if (status === 'FAILED' || status === 'TIMEOUT' || status === 'CANCELLED') {
    const alertClass = status === 'CANCELLED' ? 'alert-secondary' : 'alert-warning';
    const title =
      status === 'TIMEOUT'
        ? tx('Preparation Timed Out', 'انتهت مهلة التجهيز')
        : status === 'CANCELLED'
          ? tx('Preparation Cancelled', 'تم إلغاء التجهيز')
          : tx('Unable to Prepare Assessment', 'تعذر تجهيز التقييم');
    const fallbackMsg =
      status === 'TIMEOUT'
        ? tx(
            'Preparing your assessment took longer than expected. You can retry or skip and apply directly.',
            'استغرق تجهيز التقييم وقتاً أطول من المتوقع. يمكنك إعادة المحاولة أو التخطي والتقديم مباشرة.'
          )
        : status === 'CANCELLED'
          ? tx(
              'Assessment preparation was cancelled. Start again anytime or apply directly to the course.',
              'تم إلغاء تجهيز التقييم. يمكنك البدء مجدداً أو التقديم مباشرة للبرنامج.'
            )
          : tx(
              'We could not prepare a new question set right now. You can retry or skip and apply directly.',
              'تعذر تجهيز مجموعة أسئلة جديدة حالياً. يمكنك إعادة المحاولة أو التخطي والتقديم مباشرة.'
            );

    return (
      <div className={`alert ${alertClass} small mb-3`} role="alert">
        <strong className="d-block text-dark mb-1">
          <i className="fa-solid fa-triangle-exclamation me-1"></i>
          {title}
        </strong>
        <div className="text-muted mb-2">{message || fallbackMsg}</div>
        <div className="d-flex flex-wrap gap-2">
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={starting}
            onClick={onRetry}
          >
            {tx('Try Again', 'إعادة المحاولة')}
          </button>
          {typeof onApplyDirectly === 'function' && (
            <button type="button" className="btn btn-outline-dark btn-sm" onClick={onApplyDirectly}>
              {tx('Skip & Apply Anyway', 'تخطي والتقديم مباشرة')}
            </button>
          )}
        </div>
      </div>
    );
  }

  return null;
}

export default function AiAssessmentIntroPage({ initialJobState = null } = {}) {
  const { courseId } = useParams();
  const navigate = useNavigate();
  const { tx } = useI18n();

  const [loading, setLoading] = useState(true);
  const [starting, setStarting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [course, setCourse] = useState(null);
  const [blueprintData, setBlueprintData] = useState(null);
  const [studentStatus, setStudentStatus] = useState(null);
  const [error, setError] = useState('');
  const [startError, setStartError] = useState('');
  const [jobState, setJobState] = useState(initialJobState);
  const [expandingState, setExpandingState] = useState(null);
  const [showApplyModal, setShowApplyModal] = useState(false);
  const retryTimerRef = useRef(null);
  const pollTimerRef = useRef(null);
  const startLockRef = useRef(false);
  const unmountedRef = useRef(false);

  const clearTimers = () => {
    if (retryTimerRef.current) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
    if (pollTimerRef.current) {
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  };

  const pollGenerationJob = (jobId, retake = false, pollCount = 0) => {
    clearTimers();
    if (!jobId || unmountedRef.current) return;

    if (pollCount >= MAX_JOB_POLL_ATTEMPTS) {
      setJobState({
        status: 'TIMEOUT',
        jobId,
        retake,
        message: tx(
          'Preparing your assessment took longer than expected. You can retry or skip and apply directly.',
          'استغرق تجهيز التقييم وقتاً أطول من المتوقع. يمكنك إعادة المحاولة أو التخطي والتقديم مباشرة.'
        ),
      });
      return;
    }

    pollTimerRef.current = setTimeout(async () => {
      if (unmountedRef.current) return;
      try {
        const res = await aiAssessmentService.getJobStatus(jobId);
        if (unmountedRef.current) return;
        const payload = res?.data || {};
        const nextStatus = String(payload.status || 'GENERATING').toUpperCase();

        if (nextStatus === 'READY' && payload.attemptId) {
          setJobState({
            status: 'READY',
            jobId,
            attemptId: payload.attemptId,
            retake,
            message: payload.message || '',
          });
          navigate(`/student/ai-assessment/attempt/${payload.attemptId}`);
          return;
        }

        if (['FAILED', 'TIMEOUT', 'CANCELLED'].includes(nextStatus)) {
          setJobState({
            status: nextStatus,
            jobId,
            retake,
            message: payload.message || '',
          });
          return;
        }

        setJobState({
          status: 'GENERATING',
          jobId,
          isQueued: Boolean(payload.isQueued),
          retake,
          message: payload.message || '',
        });
        pollGenerationJob(jobId, retake, pollCount + 1);
      } catch (err) {
        if (unmountedRef.current) return;
        setJobState({
          status: 'FAILED',
          jobId,
          retake,
          message: formatAiAssessmentError(err, tx),
        });
      }
    }, JOB_POLL_INTERVAL_MS);
  };

  const load = async () => {
    setLoading(true);
    setError('');
    setStartError('');
    try {
      const [bpRes, courseRes] = await Promise.all([
        aiAssessmentService.getBlueprint(courseId).catch((err) => ({ __err: err })),
        courseService.get(courseId).catch(() => null),
      ]);

      if (courseRes?.data) {
        setCourse(courseRes.data);
      }

      if (bpRes?.__err) {
        setError(formatAiAssessmentError(bpRes.__err, tx));
        setBlueprintData(null);
      } else if (bpRes?.data) {
        setBlueprintData(bpRes.data.blueprint);
        setStudentStatus(bpRes.data.studentStatus);
        if (!courseRes?.data && bpRes.data.course) {
          setCourse(bpRes.data.course);
        }
        const activeJob = bpRes.data.studentStatus?.activeGenerationJob;
        if (activeJob?.jobId && activeJob.status === 'GENERATING') {
          setJobState({
            status: 'GENERATING',
            jobId: activeJob.jobId,
            isQueued: Boolean(activeJob.isQueued),
            retake: Boolean(activeJob.retake),
          });
          pollGenerationJob(activeJob.jobId, Boolean(activeJob.retake), 0);
        }
      }
    } catch (err) {
      setError(formatAiAssessmentError(err, tx));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    unmountedRef.current = false;
    load();
    return () => {
      unmountedRef.current = true;
      clearTimers();
    };
  }, [courseId]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleStart = async (retake = false, autoRetryAttempt = 0) => {
    if (startLockRef.current || starting || jobState?.status === 'GENERATING') return;
    startLockRef.current = true;
    clearTimers();
    setStarting(true);
    setStartError('');
    setExpandingState(null);
    try {
      const res = await aiAssessmentService.start(courseId, { retake });
      if (res?.data?.jobId && res?.data?.status === 'GENERATING') {
        setJobState({
          status: 'GENERATING',
          jobId: res.data.jobId,
          isQueued: Boolean(res.data.isQueued),
          retake,
          message: res.data.message || '',
        });
        pollGenerationJob(res.data.jobId, retake, 0);
        return;
      }

      if (res?.code === 'POOL_EXPANSION_IN_PROGRESS' || (res?.success === false && !res?.data?.attemptId)) {
        const nextRetry = autoRetryAttempt + 1;
        const retrySec = Math.min(10, Math.max(2, Number(res?.data?.retryAfterSeconds) || 4));
        if (nextRetry <= MAX_EXPANSION_AUTO_RETRIES) {
          setExpandingState({
            retake,
            attempt: nextRetry,
            retryAfterSeconds: retrySec,
            exhausted: false,
          });
          retryTimerRef.current = setTimeout(() => {
            startLockRef.current = false;
            handleStart(retake, nextRetry);
          }, retrySec * 1000);
        } else {
          setExpandingState({
            retake,
            attempt: nextRetry,
            retryAfterSeconds: retrySec,
            exhausted: true,
          });
        }
        return;
      }

      setExpandingState(null);
      const attemptId = res?.data?.attemptId;
      if (attemptId) {
        setJobState({ status: 'READY', attemptId, retake });
        navigate(`/student/ai-assessment/attempt/${attemptId}`);
      }
    } catch (err) {
      setExpandingState(null);
      setJobState(null);
      setStartError(formatAiAssessmentError(err, tx));
    } finally {
      startLockRef.current = false;
      setStarting(false);
    }
  };

  const handleCancelJob = async () => {
    const activeJobId = jobState?.jobId;
    if (!activeJobId || cancelling) return;
    setCancelling(true);
    clearTimers();
    try {
      const res = await aiAssessmentService.cancelJob(activeJobId);
      const payload = res?.data || {};
      setJobState({
        status: payload.status || 'CANCELLED',
        jobId: activeJobId,
        retake: Boolean(jobState?.retake),
        message: payload.message || '',
      });
    } catch (err) {
      setJobState({
        status: 'CANCELLED',
        jobId: activeJobId,
        retake: Boolean(jobState?.retake),
        message: formatAiAssessmentError(err, tx),
      });
    } finally {
      setCancelling(false);
    }
  };

  if (loading) {
    return <LoadingState label={tx('Loading AI Self-Assessment blueprint…', 'جارٍ تحميل مخطط التقييم الذاتي بالذكاء الاصطناعي…')} />;
  }

  return (
    <div>
      <PageHeader
        title={tx('AI Self-Assessment', 'التقييم الذاتي بالذكاء الاصطناعي')}
        subtitle={course?.title || tx('Personalized Foundational Readiness Check', 'تقييم شخصي للجاهزية الأساسية')}
        breadcrumbs={[
          { label: tx('Portal', 'البوابة'), to: '/student/dashboard' },
          { label: tx('Explore Programs', 'استكشاف البرامج'), to: '/student/programs' },
          ...(course ? [{ label: course.title, to: `/student/courses/${courseId}` }] : []),
          { label: tx('AI Self-Assessment', 'التقييم الذاتي') },
        ]}
        actions={
          <div className="d-flex flex-wrap gap-2">
            <Link to={`/student/ai-assessment/history?courseId=${courseId}`} className="btn btn-outline-secondary btn-sm">
              <i className="fa-solid fa-clock-rotate-left me-1"></i>
              {tx('Assessment History', 'سجل التقييمات')}
            </Link>
            {course && (
              <button
                type="button"
                className="btn btn-outline-primary btn-sm"
                onClick={() => setShowApplyModal(true)}
              >
                <i className="fa-solid fa-paper-plane me-1"></i>
                {tx('Skip & Apply to Course', 'تخطي والتقديم للبرنامج')}
              </button>
            )}
          </div>
        }
      />

      {/* Optional Assessment Notice */}
      <div className="alert alert-info border-info-subtle d-flex align-items-start gap-3 mb-4 shadow-sm">
        <i className="fa-solid fa-circle-info fa-lg text-primary-egsa mt-1"></i>
        <div className="small">
          <strong className="d-block text-dark mb-1">
            {tx('Optional Personalized Guidance — Never Blocks Applications', 'تقييم إرشادي اختياري — لا يمنع التقديم أبداً')}
          </strong>
          {tx(
            'This approved self-assessment evaluates your foundational readiness for this specific program and suggests preparatory courses if gaps appear. You remain free to apply to the original course regardless of your score.',
            'يقيس هذا التقييم الذاتي المعتمد جاهزيتك الأساسية لهذا البرنامج ويقترح مسارات تمهيدية عند وجود فجوات معرفية. يمكنك دائماً التقديم للبرنامج الأصلي بغض النظر عن نتيجتك.'
          )}
        </div>
      </div>

      {/* Unavailable / Unverified Blueprint State */}
      {error && (
        <div className="egsa-card p-4 mb-4 border-start border-4 border-warning shadow-sm">
          <div className="d-flex flex-column flex-md-row align-items-md-center justify-content-between gap-3">
            <div>
              <h5 className="fw-bold text-dark mb-1">
                <i className="fa-solid fa-wand-magic-sparkles text-warning me-2"></i>
                {tx('AI Self-Assessment Unavailable', 'التقييم الذاتي غير متاح حالياً')}
              </h5>
              <p className="text-muted small mb-0">{error}</p>
            </div>
            <div className="d-flex flex-wrap gap-2">
              {course && (
                <button type="button" className="btn btn-primary btn-sm" onClick={() => setShowApplyModal(true)}>
                  <i className="fa-solid fa-paper-plane me-1"></i>
                  {tx('Apply to Course Directly', 'التقديم للبرنامج مباشرة')}
                </button>
              )}
              <Link to="/student/programs" className="btn btn-outline-secondary btn-sm">
                {tx('Back to Programs', 'العودة للبرامج')}
              </Link>
            </div>
          </div>
        </div>
      )}

      {blueprintData && (
        <div className="row g-4">
          <div className="col-lg-8">
            <div className="egsa-card p-4 mb-4">
              <div className="d-flex flex-wrap align-items-center justify-content-between gap-2 mb-3">
                <div>
                  <span className="badge bg-primary-egsa me-2">{course?.category}</span>
                  <span className="badge bg-light text-dark border">{course?.level}</span>
                  {blueprintData.targetDifficulty && (
                    <span className="badge bg-light text-dark border ms-2">{blueprintData.targetDifficulty}</span>
                  )}
                </div>
                <span className="badge bg-success-subtle text-success border border-success-subtle">
                  <i className="fa-solid fa-shield-check me-1"></i>
                  {tx(`Verified Blueprint v${blueprintData.version}`, `مخطط معتمد v${blueprintData.version}`)}
                </span>
              </div>

              <h4 className="fw-bold text-dark mb-2">{blueprintData.assessmentTopic || course?.title}</h4>
              {blueprintData.purpose && <p className="text-dark small mb-2">{blueprintData.purpose}</p>}
              {course?.overview && <p className="text-muted small mb-3">{course.overview}</p>}
              {blueprintData.instructions && (
                <div className="p-3 rounded border bg-light-subtle small text-muted mb-4">
                  <strong className="text-dark d-block mb-1">
                    {tx('Assessment Instructions', 'تعليمات التقييم')}
                  </strong>
                  {blueprintData.instructions}
                </div>
              )}

              {/* Assessment Parameters */}
              <div className="row g-3 mb-4">
                <div className="col-6 col-md-3">
                  <div className="p-3 rounded border bg-light text-center h-100">
                    <div className="small text-muted">{tx('Questions', 'الأسئلة')}</div>
                    <div className="h5 fw-bold text-primary-egsa mb-0">{blueprintData.questionCount}</div>
                  </div>
                </div>
                <div className="col-6 col-md-3">
                  <div className="p-3 rounded border bg-light text-center h-100">
                    <div className="small text-muted">{tx('Time Limit', 'المدة الزمنية')}</div>
                    <div className="h5 fw-bold text-primary-egsa mb-0">
                      {blueprintData.timeLimitMinutes} {tx('min', 'د')}
                    </div>
                  </div>
                </div>
                <div className="col-6 col-md-3">
                  <div className="p-3 rounded border bg-light text-center h-100">
                    <div className="small text-muted">{tx('Prepared Bar', 'حد الجاهزية')}</div>
                    <div className="h5 fw-bold text-secondary-egsa mb-0">{blueprintData.passingThreshold}%</div>
                  </div>
                </div>
                <div className="col-6 col-md-3">
                  <div className="p-3 rounded border bg-light text-center h-100">
                    <div className="small text-muted">{tx('Formats', 'الأنماط')}</div>
                    <div className="small fw-semibold text-dark mt-1">
                      {[
                        blueprintData.typeDistribution?.mcq > 0 ? tx('MCQ', 'اختيار') : null,
                        blueprintData.typeDistribution?.multiSelect > 0 ? tx('Multi', 'متعدد') : null,
                        blueprintData.typeDistribution?.trueFalse > 0 ? tx('T/F', 'صح/خطأ') : null,
                      ]
                        .filter(Boolean)
                        .join(' · ') || tx('MCQ · Multi · T/F', 'اختيار · متعدد · صح/خطأ')}
                    </div>
                  </div>
                </div>
              </div>

              {/* Required Competencies */}
              {blueprintData.requiredCompetencies?.length > 0 && (
                <div className="mb-4">
                  <h6 className="fw-bold text-dark mb-3">
                    <i className="fa-solid fa-layer-group text-primary-egsa me-2"></i>
                    {tx('Competencies Assessed', 'الكفاءات التي يتم تقييمها')}
                  </h6>
                  <div className="row g-2">
                    {blueprintData.requiredCompetencies.map((comp) => (
                      <div key={comp.key} className="col-md-6">
                        <div className="p-3 border rounded bg-light-subtle h-100">
                          <div className="fw-semibold text-dark small mb-1">{comp.name}</div>
                          {comp.description && <div className="text-muted" style={{ fontSize: '0.8rem' }}>{comp.description}</div>}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Topics Covered & Verified Learning Objectives */}
              {blueprintData.topicConfigs?.length > 0 ? (
                <div className="mb-2">
                  <h6 className="fw-bold text-dark mb-2">
                    <i className="fa-solid fa-bullseye text-secondary-egsa me-2"></i>
                    {tx('Assessment Topics & Learning Objectives', 'موضوعات التقييم والأهداف التعليمية')}
                  </h6>
                  <div className="d-flex flex-column gap-2">
                    {blueprintData.topicConfigs.map((tc, idx) => (
                      <div key={idx} className="p-2 border rounded bg-light-subtle small">
                        <div className="fw-semibold text-dark mb-1">{tc.topicName}</div>
                        {tc.learningObjectives?.length > 0 && (
                          <ul className="text-muted mb-0 ps-3">
                            {tc.learningObjectives.map((obj, oIdx) => (
                              <li key={oIdx}>{obj}</li>
                            ))}
                          </ul>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              ) : (
                blueprintData.learningObjectives?.length > 0 && (
                  <div className="mb-2">
                    <h6 className="fw-bold text-dark mb-2">
                      <i className="fa-solid fa-bullseye text-secondary-egsa me-2"></i>
                      {tx('Verified Learning Objectives', 'الأهداف التعليمية المعتمدة')}
                    </h6>
                    <ul className="small text-muted mb-0">
                      {blueprintData.learningObjectives.map((obj, idx) => (
                        <li key={idx} className="mb-1">{obj}</li>
                      ))}
                    </ul>
                  </div>
                )
              )}
            </div>
          </div>

          {/* Right Action Panel */}
          <div className="col-lg-4">
            <div className="egsa-card p-4 mb-4">
              <h6 className="fw-bold text-dark mb-1">
                <i className="fa-solid fa-wand-magic-sparkles text-primary-egsa me-2"></i>
                {tx('Ready to Begin?', 'هل أنت مستعد للبدء؟')}
              </h6>
              <p className="text-success small fw-semibold mb-3">
                <i className="fa-solid fa-circle-check me-1"></i>
                {tx('Approved assessment is ready — begin immediately.', 'التقييم المعتمد جاهز — يمكنك البدء فوراً.')}
              </p>

              {jobState && (
                <GenerationJobStatusBanner
                  jobState={jobState}
                  starting={starting}
                  cancelling={cancelling}
                  onRetry={() => handleStart(Boolean(jobState?.retake), 0)}
                  onCancel={handleCancelJob}
                  onApplyDirectly={course ? () => setShowApplyModal(true) : null}
                  tx={tx}
                />
              )}

              {expandingState && (
                <div className="alert alert-info small mb-3" role="status">
                  <div className="d-flex align-items-center gap-2 mb-1">
                    {!expandingState.exhausted && (
                      <span className="spinner-border spinner-border-sm text-primary" role="status" aria-hidden="true"></span>
                    )}
                    <strong className="text-dark">
                      {tx('Preparing Fresh Question Set', 'جارٍ تجهيز مجموعة أسئلة جديدة')}
                    </strong>
                  </div>
                  <div className="text-muted mb-2">
                    {expandingState.exhausted
                      ? tx(
                          'Preparing a fresh question set is taking longer than expected. Click Try Starting Again or Skip Assessment & Apply Anyway.',
                          'يستغرق تجهيز مجموعة الأسئلة الجديدة وقتاً أطول من المتوقع. يمكنك إعادة المحاولة أو التقديم مباشرة.'
                        )
                      : tx(
                          `Preparing a fresh set of verified questions for you (check ${expandingState.attempt}/${MAX_EXPANSION_AUTO_RETRIES})…`,
                          `جارٍ تجهيز مجموعة أسئلة معتمدة ومختلفة لك (محاولة ${expandingState.attempt}/${MAX_EXPANSION_AUTO_RETRIES})…`
                        )}
                  </div>
                  <button
                    type="button"
                    className="btn btn-outline-primary btn-sm"
                    disabled={starting}
                    onClick={() => handleStart(expandingState.retake, 0)}
                  >
                    {tx('Try Starting Again', 'إعادة المحاولة الآن')}
                  </button>
                </div>
              )}

              {startError && (
                <div className="alert alert-warning small mb-3" role="alert">
                  <i className="fa-solid fa-triangle-exclamation me-1"></i>
                  {startError}
                </div>
              )}

              {studentStatus?.inProgressAttemptId ? (
                <div className="d-flex flex-column gap-2">
                  <div className="alert alert-info py-2 px-3 small mb-1">
                    {tx('You have an active assessment session in progress.', 'لديك جلسة تقييم نشطة قيد التنفيذ.')}
                  </div>
                  <Link
                    to={`/student/ai-assessment/attempt/${studentStatus.inProgressAttemptId}`}
                    className="btn btn-primary fw-bold w-100"
                  >
                    <i className="fa-solid fa-play me-2"></i>
                    {tx('Resume Assessment', 'استكمال التقييم')}
                  </Link>
                  <button
                    type="button"
                    className="btn btn-outline-primary w-100"
                    disabled={starting || jobState?.status === 'GENERATING'}
                    onClick={() => handleStart(true)}
                  >
                    {starting || jobState?.status === 'GENERATING' ? (
                      <>
                        <span className="spinner-border spinner-border-sm me-2" role="status"></span>
                        {tx('Preparing your assessment…', 'جارٍ تجهيز التقييم…')}
                      </>
                    ) : (
                      <>
                        <i className="fa-solid fa-rotate me-2"></i>
                        {tx('Start Fresh Attempt', 'بدء محاولة جديدة')}
                      </>
                    )}
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  className="btn btn-primary fw-bold w-100 py-2"
                  disabled={starting || jobState?.status === 'GENERATING'}
                  onClick={() => handleStart(false)}
                >
                  {starting || jobState?.status === 'GENERATING' ? (
                    <>
                      <span className="spinner-border spinner-border-sm me-2" role="status"></span>
                      {tx('Preparing your assessment…', 'جارٍ تجهيز التقييم…')}
                    </>
                  ) : (
                    <>
                      <i className="fa-solid fa-wand-magic-sparkles me-2"></i>
                      {tx('Start AI Self-Assessment', 'بدء التقييم الذاتي بالذكاء الاصطناعي')}
                    </>
                  )}
                </button>
              )}

              <hr className="my-3" />

              {studentStatus?.latestSubmittedAttemptId && (
                <div className="p-3 rounded border bg-light mb-3">
                  <div className="d-flex justify-content-between align-items-center mb-1">
                    <span className="small text-muted">{tx('Latest Result', 'آخر نتيجة')}</span>
                    <strong className="text-primary-egsa">{studentStatus.latestPercentage}%</strong>
                  </div>
                  <div className="mb-2">
                    <StatusBadge status={(studentStatus.latestReadinessLevel || '').replace(/_/g, ' ')} />
                  </div>
                  <Link
                    to={`/student/ai-assessment/result/${studentStatus.latestSubmittedAttemptId}`}
                    className="btn btn-outline-secondary btn-sm w-100"
                  >
                    {tx('View Latest Gap Analysis', 'عرض آخر تحليل للفجوات')}
                  </Link>
                </div>
              )}

              {course && (
                <button
                  type="button"
                  className="btn btn-outline-dark w-100"
                  onClick={() => setShowApplyModal(true)}
                >
                  <i className="fa-solid fa-paper-plane me-2"></i>
                  {tx('Skip Assessment & Apply Anyway', 'تخطي التقييم والتقديم للبرنامج')}
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      <ApplyModal
        isOpen={showApplyModal}
        course={course}
        onClose={() => setShowApplyModal(false)}
      />
    </div>
  );
}
