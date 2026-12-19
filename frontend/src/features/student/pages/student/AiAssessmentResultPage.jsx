import React, { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { aiAssessmentService, formatAiAssessmentError } from '../../services/aiAssessmentService';
import { LoadingState, PageHeader, ProgressBar, StatusBadge } from '../../components/StateComponents.jsx';
import ApplyModal from '../../components/student/ApplyModal.jsx';
import { useI18n } from '../../../../shared/i18n/I18nContext.jsx';

const READINESS_LABELS = {
  STRONGLY_PREPARED: { en: 'Strongly Prepared', ar: 'جاهز بدرجة عالية', badge: 'ready' },
  PREPARED: { en: 'Prepared', ar: 'جاهز', badge: 'ready' },
  NEEDS_IMPROVEMENT: { en: 'Needs Improvement', ar: 'يحتاج إلى تحسين', badge: 'gold' },
  FOUNDATION_RECOMMENDED: { en: 'Foundation Recommended', ar: 'يُوصى بالمسار التأسيسي', badge: 'gold' },
};

function resolveOverallExplanationStatus(attempt, evaluation) {
  if (
    evaluation?.explanationStatus === 'PENDING' ||
    evaluation?.explanationStatus === 'COMPLETED' ||
    evaluation?.explanationStatus === 'FALLBACK'
  ) {
    return evaluation.explanationStatus;
  }
  if (String(evaluation?.explanation || '').trim()) return 'COMPLETED';
  return 'MISSING';
}

function formatStudentAnswerSummary(q, ans, tx) {
  if (!ans) return tx('No answer submitted', 'لم يتم إرسال إجابة');
  const options = Array.isArray(q?.options) ? q.options : [];
  if (q?.type === 'MCQ') {
    if (Number.isInteger(ans.selectedIndex) && options[ans.selectedIndex] !== undefined) {
      return options[ans.selectedIndex];
    }
    return tx('No option selected', 'لم يتم اختيار إجابة');
  }
  if (q?.type === 'MULTI_SELECT') {
    const picked = Array.isArray(ans.selectedIndices)
      ? ans.selectedIndices.map((idx) => options[idx]).filter((val) => val !== undefined)
      : [];
    return picked.length > 0 ? picked.join(', ') : tx('No options selected', 'لم يتم تحديد خيارات');
  }
  if (q?.type === 'TRUE_FALSE') {
    if (ans.booleanAnswer === true) return tx('True', 'صحيح');
    if (ans.booleanAnswer === false) return tx('False', 'خطأ');
    return tx('No answer selected', 'لم يتم اختيار إجابة');
  }
  return String(ans.textAnswer || '').trim() || tx('No response submitted', 'لم يتم إرسال إجابة');
}

export function AiAssessmentResultView({ attempt, onApplyCourse, tx, fmtDate, fmtNumber }) {
  const isSubmittedResult = !attempt?.status || attempt.status === 'SUBMITTED';
  const evaluation = isSubmittedResult ? attempt?.evaluation || {} : {};
  const course = attempt?.course || {};
  const isPrepared = evaluation.isPrepared === true;
  const readinessInfo = READINESS_LABELS[evaluation.readinessLevel] || {
    en: (evaluation.readinessLevel || 'Evaluated').replace(/_/g, ' '),
    ar: 'تم التقييم',
    badge: isPrepared ? 'ready' : 'gold',
  };
  const recommendations = isSubmittedResult ? attempt?.recommendations || [] : [];
  const skillBreakdown = isSubmittedResult && Array.isArray(evaluation.skillBreakdown) ? evaluation.skillBreakdown : [];
  const overallExpStatus = resolveOverallExplanationStatus(attempt, evaluation);
  const questions = isSubmittedResult && Array.isArray(attempt?.questions) ? attempt.questions : [];
  const answersByQId = new Map(
    (isSubmittedResult && Array.isArray(attempt?.answers) ? attempt.answers : []).map((a) => [String(a.questionId), a])
  );
  const hasCompetencyEvidence =
    skillBreakdown.length > 0 ||
    (Array.isArray(evaluation.missingCompetencies) && evaluation.missingCompetencies.length > 0);

  return (
    <div className="row justify-content-center">
      <div className="col-lg-10">
        {/* Main Readiness / Learning Gap Banner */}
        <div
          className={`egsa-card p-4 p-md-5 mb-4 border-start border-4 ${
            isPrepared ? 'border-success' : 'border-warning'
          }`}
        >
          <div className="d-flex flex-column flex-md-row justify-content-between align-items-md-center gap-3">
            <div>
              <div className="mb-2 d-flex flex-wrap align-items-center gap-2">
                <StatusBadge status={readinessInfo.en} />
                <span className="badge bg-light text-dark border">
                  {tx(`Attempt #${attempt.attemptNumber || 1}`, `المحاولة رقم ${attempt.attemptNumber || 1}`)}
                </span>
                {attempt.submittedAt && (
                  <span className="text-muted small">
                    <i className="fa-regular fa-calendar me-1"></i>
                    {fmtDate(attempt.submittedAt)}
                  </span>
                )}
              </div>

              <h3 className="fw-bold text-dark mb-2">
                {isPrepared
                  ? tx('Readiness Assessment Summary', 'ملخص تقييم الجاهزية')
                  : tx('Learning Gap Analysis', 'تحليل الفجوات المعرفية')}
              </h3>

              <p className="text-dark mb-0" style={{ maxWidth: '640px' }}>
                {isPrepared
                  ? tx(
                      'Great! Your assessment indicates that you have the required foundational knowledge for this course.',
                      'رائع! يشير تقييمك إلى امتلاكك المعرفة الأساسية المطلوبة لهذا البرنامج.'
                    )
                  : tx(
                      'Your assessment identified some knowledge gaps. We recommend strengthening the following skills before starting this course.',
                      'حدد التقييم بعض الفجوات المعرفية. نوصي بتقوية المهارات التالية قبل بدء هذا البرنامج.'
                    )}
              </p>
            </div>

            <div className="text-md-end">
              <div className="small text-muted text-uppercase fw-semibold">
                {tx('Assessment Score', 'نتيجة التقييم')}
              </div>
              <div className="display-4 fw-bold text-primary-egsa mb-0">{evaluation.percentage ?? 0}%</div>
              <div className="small text-muted">
                {tx(
                  `${evaluation.totalScore ?? 0} / ${evaluation.maxScore ?? 0} pts · Threshold ${attempt.passingThreshold ?? 70}%`,
                  `${evaluation.totalScore ?? 0} / ${evaluation.maxScore ?? 0} نقطة · الحد ${attempt.passingThreshold ?? 70}%`
                )}
              </div>
            </div>
          </div>

          <hr className="my-4" />

          {/* Student Choice: Apply to Original Course Anyway ALWAYS available */}
          <div className="d-flex flex-wrap align-items-center justify-content-between gap-2">
            <div className="small text-muted">
              <i className="fa-solid fa-compass me-1 text-primary-egsa"></i>
              {tx(
                'AI Self-Assessment provides academic guidance only and never blocks your right to apply.',
                'يوفر التقييم الذاتي إرشاداً أكاديمياً فقط ولا يمنع حقك في التقديم للبرنامج.'
              )}
            </div>
            <div className="d-flex flex-wrap gap-2">
              <button
                type="button"
                className="btn btn-primary fw-bold"
                onClick={() => onApplyCourse(course)}
              >
                <i className="fa-solid fa-paper-plane me-2"></i>
                {isPrepared
                  ? tx('Apply to Course', 'التقديم للبرنامج')
                  : tx('Apply to Original Course Anyway', 'التقديم للبرنامج الأصلي على أي حال')}
              </button>
              <Link to={`/student/ai-assessment/course/${course._id || course}`} className="btn btn-outline-secondary">
                <i className="fa-solid fa-rotate me-1"></i>
                {tx('Retake Assessment', 'إعادة التقييم')}
              </Link>
            </div>
          </div>
        </div>

        {/* AI Explanation & Detailed Gap Analysis */}
        <div className="egsa-card p-4 mb-4">
          <div className="d-flex flex-wrap align-items-center justify-content-between gap-2 mb-2">
            <h5 className="fw-bold text-dark mb-0">
              <i className="fa-solid fa-wand-magic-sparkles text-primary-egsa me-2"></i>
              {tx('AI Academic Advisor Explanation', 'تفسير المستشار الأكاديمي الذكي')}
            </h5>
            {overallExpStatus === 'COMPLETED' && (
              <span className="badge bg-primary-subtle text-primary border border-primary-subtle">
                {tx('AI-Generated Explanation', 'تفسير مولد بالذكاء الاصطناعي')}
              </span>
            )}
            {overallExpStatus === 'FALLBACK' && (
              <span className="badge bg-warning-subtle text-dark border border-warning-subtle">
                {tx('Fallback Guidance (Deterministic)', 'إرشاد احتياطي (مبني على النتائج المعتمدة)')}
              </span>
            )}
            {overallExpStatus === 'PENDING' && (
              <span className="badge bg-info-subtle text-dark border border-info-subtle">
                {tx('Explanation Pending', 'التفسير قيد التجهيز')}
              </span>
            )}
            {overallExpStatus === 'MISSING' && (
              <span className="badge bg-light text-muted border">
                {tx('No Narrative Recorded', 'لا يوجد تفسير نصي مسجل')}
              </span>
            )}
          </div>
          {evaluation.explanation ? (
            <p className="text-dark mb-2">{evaluation.explanation}</p>
          ) : (
            <p className="text-muted small mb-2">
              {tx(
                'Automated narrative feedback was not available for this attempt. Your deterministic score and competency breakdown above remain authoritative.',
                'لم يتوفر التفسير النصي لهذه المحاولة. تظل درجتك المحسوبة وتفصيل الكفاءات أعلاه معتمدة.'
              )}
            </p>
          )}
          {evaluation.detailedGapAnalysis && (
            <p className="text-muted small mb-0">{evaluation.detailedGapAnalysis}</p>
          )}
          {Array.isArray(evaluation.qualityNotices) && evaluation.qualityNotices.length > 0 && (
            <div className="alert alert-light border small text-muted mt-3 mb-0 py-2 px-3">
              <i className="fa-solid fa-circle-info text-primary-egsa me-2"></i>
              {tx(
                'One or more assessment items were flagged for academic review and were separated from confirmed knowledge gaps.',
                'تم تمييز عنصر أو أكثر للمراجعة الأكاديمية وفصله عن الفجوات المعرفية المؤكدة.'
              )}
            </div>
          )}
        </div>

        {/* Skill-by-Skill Breakdown */}
        {skillBreakdown.length > 0 && (
          <div className="egsa-card p-4 mb-4">
            <h5 className="fw-bold text-dark mb-3">
              <i className="fa-solid fa-chart-bar text-secondary-egsa me-2"></i>
              {tx('Skill-by-Skill Performance Breakdown', 'تفصيل الأداء حسب المهارة')}
            </h5>
            <div className="d-flex flex-column gap-3">
              {skillBreakdown.map((skill) => {
                const barColor =
                  skill.status === 'STRONG'
                    ? 'var(--color-secondary)'
                    : skill.status === 'ADEQUATE'
                    ? 'var(--color-primary)'
                    : 'var(--color-warning)';
                return (
                  <div key={skill.competencyKey}>
                    <div className="d-flex justify-content-between align-items-center mb-1">
                      <span className="fw-semibold text-dark small">{skill.competencyName}</span>
                      <div className="d-flex align-items-center gap-2">
                        <span className="small text-muted">
                          {skill.earnedPoints}/{skill.maxPoints} ({skill.percentage}%)
                        </span>
                        <StatusBadge
                          status={
                            skill.status === 'STRONG'
                              ? 'Strong'
                              : skill.status === 'ADEQUATE'
                              ? 'Adequate'
                              : 'Needs Review'
                          }
                        />
                      </div>
                    </div>
                    <ProgressBar percent={skill.percentage} height={8} color={barColor} />
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Strengths & Missing Competencies / Areas to Improve */}
        {(hasCompetencyEvidence || evaluation.strengths?.length > 0 || evaluation.weaknesses?.length > 0) && (
          <div className="row g-4 mb-4">
            <div className="col-md-6">
              <div className="egsa-card p-4 h-100 border-top border-3 border-success">
                <h6 className="fw-bold text-dark mb-3">
                  <i className="fa-solid fa-circle-check text-success me-2"></i>
                  {tx('Strengths', 'نقاط القوة')}
                </h6>
                {evaluation.strengths?.length > 0 ? (
                  <ul className="small text-muted mb-0 ps-3">
                    {evaluation.strengths.map((s, idx) => (
                      <li key={idx} className="mb-1">{s}</li>
                    ))}
                  </ul>
                ) : (
                  <p className="small text-muted mb-0">
                    {tx('Deterministic assessment score recorded.', 'تم تسجيل نتيجة التقييم المحسوبة.')}
                  </p>
                )}
              </div>
            </div>

            <div className="col-md-6">
              <div className="egsa-card p-4 h-100 border-top border-3 border-warning">
                <h6 className="fw-bold text-dark mb-3">
                  <i className="fa-solid fa-lightbulb text-warning me-2"></i>
                  {isPrepared
                    ? tx('Areas to Improve', 'مجالات للتحسين')
                    : tx('Missing Competencies & Focus Areas', 'الكفاءات الناقصة ومجالات التركيز')}
                </h6>
                {evaluation.missingCompetencies?.length > 0 && (
                  <div className="d-flex flex-wrap gap-1 mb-2">
                    {evaluation.missingCompetencies.map((comp, idx) => (
                      <span key={idx} className="badge bg-warning-subtle text-dark border border-warning-subtle">
                        {comp}
                      </span>
                    ))}
                  </div>
                )}
                {evaluation.weaknesses?.length > 0 ? (
                  <ul className="small text-muted mb-0 ps-3">
                    {evaluation.weaknesses.map((w, idx) => (
                      <li key={idx} className="mb-1">{w}</li>
                    ))}
                  </ul>
                ) : (
                  <p className="small text-muted mb-0">
                    {hasCompetencyEvidence
                      ? tx('No major foundational gaps detected.', 'لم يتم رصد فجوات أساسية كبيرة.')
                      : tx('No competency breakdown recorded for this attempt.', 'لم يتم تسجيل تفصيل للكفاءات لهذه المحاولة.')}
                  </p>
                )}
              </div>
            </div>
          </div>
        )}

        {/* Per-Question Explanations & Review (Post-Submission Only) */}
        {isSubmittedResult && questions.length > 0 && (
          <div className="egsa-card p-4 mb-4">
            <h5 className="fw-bold text-dark mb-1">
              <i className="fa-solid fa-list-check text-primary-egsa me-2"></i>
              {tx('Question Review & Explanations', 'مراجعة الأسئلة والتفسيرات')}
            </h5>
            <p className="text-muted small mb-3">
              {tx(
                'Review your submitted responses alongside verified explanations and learning objectives.',
                'استعرض إجاباتك المرسلة مع التفسيرات المعتمدة والأهداف التعليمية.'
              )}
            </p>
            <div className="d-flex flex-column gap-3">
              {questions.map((q, idx) => {
                const ans = answersByQId.get(String(q.questionId));
                const qExpText = String(q.explanation || '').trim();
                const qExpStatus = q.explanationStatus || (qExpText ? 'COMPLETED' : 'MISSING');
                const earned = ans?.earnedPoints ?? 0;
                const maxPts = ans?.maxPoints ?? q.maxPoints ?? 1;
                const isCorrect = ans?.isCorrect === true;
                return (
                  <div key={String(q.questionId || idx)} className="p-3 rounded border bg-light-subtle">
                    <div className="d-flex flex-wrap align-items-center justify-content-between gap-2 mb-2">
                      <div className="d-flex flex-wrap align-items-center gap-2">
                        <span className="badge bg-dark-subtle text-dark">{tx(`Q${idx + 1}`, `س${idx + 1}`)}</span>
                        {q.competencyName && (
                          <span className="badge bg-light text-dark border">{q.competencyName}</span>
                        )}
                        {q.difficulty && (
                          <span className="badge bg-light text-muted border">{q.difficulty}</span>
                        )}
                      </div>
                      <div className="d-flex align-items-center gap-2">
                        <span className="small text-muted">
                          {earned}/{maxPts} {tx('pts', 'نقطة')}
                        </span>
                        <span
                          className={`badge ${
                            isCorrect
                              ? 'bg-success-subtle text-success border border-success-subtle'
                              : 'bg-warning-subtle text-dark border border-warning-subtle'
                          }`}
                        >
                          {isCorrect ? tx('Correct', 'صحيح') : tx('Review', 'للمراجعة')}
                        </span>
                      </div>
                    </div>

                    <p className="fw-semibold text-dark small mb-2">{q.prompt}</p>

                    <div className="small text-muted mb-2">
                      <strong>{tx('Your Answer:', 'إجابتك:')}</strong> {formatStudentAnswerSummary(q, ans, tx)}
                    </div>

                    {q.learningObjective && (
                      <div className="small text-muted mb-2">
                        <i className="fa-solid fa-bullseye text-secondary-egsa me-1"></i>
                        <strong>{tx('Learning Objective:', 'الهدف التعليمي:')}</strong> {q.learningObjective}
                      </div>
                    )}

                    <div className="p-2 rounded bg-white border small">
                      <div className="d-flex align-items-center justify-content-between gap-2 mb-1">
                        <strong className="text-dark">{tx('Explanation', 'التفسير')}</strong>
                        {qExpStatus === 'COMPLETED' && qExpText && (
                          <span className="badge bg-primary-subtle text-primary border border-primary-subtle">
                            {tx('AI Explanation', 'تفسير ذكي')}
                          </span>
                        )}
                        {qExpStatus === 'FALLBACK' && (
                          <span className="badge bg-warning-subtle text-dark border border-warning-subtle">
                            {tx('Learning-Objective Fallback', 'تفسير احتياطي بالهدف التعليمي')}
                          </span>
                        )}
                        {qExpStatus === 'MISSING' && (
                          <span className="badge bg-light text-muted border">
                            {tx('Feedback Only', 'ملاحظة أساسية')}
                          </span>
                        )}
                      </div>
                      <div className="text-muted">
                        {qExpText ||
                          ans?.evaluatorFeedback ||
                          tx('No explanation recorded for this question.', 'لا يوجد تفسير مسجل لهذا السؤال.')}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Recommended Preparatory Courses */}
        {recommendations.length > 0 && (
          <div className="egsa-card p-4 mb-4">
            <h5 className="fw-bold text-dark mb-1">
              <i className="fa-solid fa-route text-primary-egsa me-2"></i>
              {tx('Recommended Preparatory Courses', 'البرامج التمهيدية الموصى بها')}
            </h5>
            <p className="text-muted small mb-3">
              {tx(
                'Selected directly from the official EGSA catalog to bridge the identified skill gaps.',
                'مختارة مباشرة من دليل وكالة الفضاء المصرية لسد الفجوات المعرفية المحددة.'
              )}
            </p>

            <div className="row g-3">
              {recommendations.map((rec, idx) => {
                const recCourse =
                  typeof rec.course === 'object' && rec.course !== null
                    ? { ...rec, ...rec.course }
                    : { ...rec, _id: rec.course };
                const recId = recCourse._id || rec.course;
                return (
                  <div className="col-md-6" key={String(recId || idx)}>
                    <div className="p-3 border rounded h-100 d-flex flex-column justify-content-between bg-light-subtle">
                      <div>
                        <div className="d-flex flex-wrap gap-1 mb-2">
                          <span className="badge bg-primary-egsa">{rec.level || recCourse.level}</span>
                          {rec.category && <span className="badge bg-light text-dark border">{rec.category}</span>}
                        </div>
                        <h6 className="fw-bold text-dark mb-1">{rec.title || recCourse.title}</h6>
                        <p className="text-muted small mb-2">{rec.reason}</p>
                        <div className="d-flex flex-wrap gap-3 small text-muted mb-3">
                          <span>
                            <i className="fa-regular fa-clock me-1"></i>
                            {rec.duration != null
                              ? `${rec.duration} ${rec.durationUnit || 'Days'}`
                              : tx('Duration TBA', 'المدة لاحقاً')}
                          </span>
                          <span>
                            <i className="fa-solid fa-tag me-1"></i>
                            {rec.price != null
                              ? `${fmtNumber(rec.price)} ${rec.currency || 'EGP'}`
                              : tx('Pricing TBA', 'الرسوم لاحقاً')}
                          </span>
                        </div>
                      </div>

                      <div className="d-flex flex-wrap gap-2">
                        <Link to={`/student/courses/${recId}`} className="btn btn-outline-primary btn-sm">
                          {tx('View Course', 'عرض البرنامج')}
                        </Link>
                        {rec.isEligible !== false && (
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            onClick={() => onApplyCourse(recCourse)}
                          >
                            {tx('Apply to Recommended Course', 'التقديم للبرنامج الموصى به')}
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Prominent Apply Anyway Footer */}
        <div className="egsa-card p-4 bg-light d-flex flex-column flex-md-row justify-content-between align-items-md-center gap-3 mb-4">
          <div>
            <h6 className="fw-bold text-dark mb-1">
              {tx('Proceed With Your Application', 'متابعة التقديم')}
            </h6>
            <p className="text-muted small mb-0">
              {tx(
                'You can apply directly to the original course at any time, or review your assessment history.',
                'يمكنك التقديم مباشرة للبرنامج الأصلي في أي وقت أو استعراض سجل تقييماتك.'
              )}
            </p>
          </div>
          <div className="d-flex flex-wrap gap-2">
            <Link to="/student/ai-assessment/history" className="btn btn-outline-secondary">
              {tx('View Assessment History', 'سجل التقييمات')}
            </Link>
            <button type="button" className="btn btn-primary fw-bold" onClick={() => onApplyCourse(course)}>
              <i className="fa-solid fa-paper-plane me-2"></i>
              {tx('Apply to Original Course Anyway', 'التقديم للبرنامج الأصلي على أي حال')}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

export default function AiAssessmentResultPage() {
  const { attemptId } = useParams();
  const { tx, fmtDate, fmtNumber } = useI18n();

  const [attempt, setAttempt] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [applyCourse, setApplyCourse] = useState(null);

  useEffect(() => {
    let mounted = true;
    setLoading(true);
    setError('');
    aiAssessmentService
      .getResult(attemptId)
      .then((res) => {
        if (mounted) setAttempt(res.data);
      })
      .catch((err) => {
        if (mounted) setError(formatAiAssessmentError(err, tx));
      })
      .finally(() => {
        if (mounted) setLoading(false);
      });
    return () => {
      mounted = false;
    };
  }, [attemptId]); // eslint-disable-line react-hooks/exhaustive-deps

  if (loading) {
    return <LoadingState label={tx('Loading your AI assessment report…', 'جارٍ تحميل تقرير التقييم الذكي…')} />;
  }

  if (error || !attempt) {
    return (
      <div className="egsa-card p-5 text-center my-4">
        <i className="fa-solid fa-triangle-exclamation fa-2x text-warning mb-3"></i>
        <h5 className="fw-bold text-dark mb-2">{tx('Assessment Result Unavailable', 'تعذر عرض نتيجة التقييم')}</h5>
        <p className="text-muted small mb-4">{error}</p>
        <Link to="/student/programs" className="btn btn-primary btn-sm">
          {tx('Explore Programs', 'استكشاف البرامج')}
        </Link>
      </div>
    );
  }

  return (
    <div>
      <PageHeader
        title={tx('AI Self-Assessment Report', 'تقرير التقييم الذاتي بالذكاء الاصطناعي')}
        subtitle={attempt.course?.title}
        breadcrumbs={[
          { label: tx('Portal', 'البوابة'), to: '/student/dashboard' },
          { label: tx('Explore Programs', 'استكشاف البرامج'), to: '/student/programs' },
          { label: tx('Assessment Report', 'تقرير التقييم') },
        ]}
      />

      <AiAssessmentResultView
        attempt={attempt}
        onApplyCourse={(c) => setApplyCourse(c)}
        tx={tx}
        fmtDate={fmtDate}
        fmtNumber={fmtNumber}
      />

      <ApplyModal
        isOpen={!!applyCourse}
        course={applyCourse}
        onClose={() => setApplyCourse(null)}
      />
    </div>
  );
}
