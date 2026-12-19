import React, { useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { aiAssessmentService, formatAiAssessmentError } from '../../services/aiAssessmentService';
import { EmptyState, ErrorState, LoadingState, PageHeader, StatusBadge } from '../../components/StateComponents.jsx';
import { useI18n } from '../../../../shared/i18n/I18nContext.jsx';

const READINESS_STATUS_KEYS = {
  STRONGLY_PREPARED: 'Strongly Prepared',
  PREPARED: 'Prepared',
  NEEDS_IMPROVEMENT: 'Needs Improvement',
  FOUNDATION_RECOMMENDED: 'Foundation Recommended',
};

export function AiAssessmentHistoryView({ filteredAttempts = [], tx, fmtDate }) {
  return (
    <div className="d-flex flex-column gap-3">
      {filteredAttempts.map((item) => {
        const cId = item.course?._id || item.course;
        const evalData = item.evaluation || {};
        const delta = item.scoreDeltaFromPrevious;
        const skillBreakdown = Array.isArray(evalData.skillBreakdown) ? evalData.skillBreakdown : [];
        const expStatus = evalData.explanationStatus || null;
        return (
          <div key={item.attemptId} className="egsa-card p-4">
            <div className="d-flex flex-column flex-md-row justify-content-between align-items-md-center gap-3">
              <div>
                <div className="d-flex flex-wrap align-items-center gap-2 mb-1">
                  <span className="badge bg-light text-dark border">
                    {tx(`Attempt #${item.attemptNumber || 1}`, `المحاولة #${item.attemptNumber || 1}`)}
                  </span>
                  <StatusBadge
                    status={
                      READINESS_STATUS_KEYS[evalData.readinessLevel] ||
                      (evalData.readinessLevel || 'Evaluated').replace(/_/g, ' ')
                    }
                  />
                  {expStatus === 'FALLBACK' && (
                    <span className="badge bg-light text-muted border">
                      {tx('Fallback Summary', 'ملخص احتياطي')}
                    </span>
                  )}
                  {typeof delta === 'number' && delta !== 0 && (
                    <span
                      className={`badge ${
                        delta > 0 ? 'bg-success-subtle text-success' : 'bg-warning-subtle text-dark'
                      }`}
                    >
                      {delta > 0 ? `+${delta}%` : `${delta}%`} {tx('vs prior attempt', 'عن المحاولة السابقة')}
                    </span>
                  )}
                </div>
                <h5 className="fw-bold text-dark mb-1">{item.course?.title || tx('Program', 'برنامج')}</h5>
                <div className="small text-muted">
                  <i className="fa-regular fa-calendar me-1"></i>
                  {item.submittedAt ? fmtDate(item.submittedAt) : tx('Date unavailable', 'التاريخ غير متاح')}
                  {item.recommendations?.length > 0 && (
                    <span className="ms-3">
                      <i className="fa-solid fa-route me-1"></i>
                      {tx(
                        `${item.recommendations.length} recommended course(s)`,
                        `${item.recommendations.length} برنامج موصى به`
                      )}
                    </span>
                  )}
                </div>
                {skillBreakdown.length > 0 && (
                  <div className="d-flex flex-wrap gap-1 mt-2">
                    {skillBreakdown.slice(0, 5).map((skill, idx) => {
                      const cls =
                        skill.status === 'STRONG'
                          ? 'bg-success-subtle text-success border border-success-subtle'
                          : skill.status === 'ADEQUATE'
                          ? 'bg-primary-subtle text-primary border border-primary-subtle'
                          : 'bg-warning-subtle text-dark border border-warning-subtle';
                      return (
                        <span key={skill.competencyKey || idx} className={`badge ${cls}`}>
                          {skill.competencyName}: {skill.percentage}%
                        </span>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="d-flex align-items-center gap-3">
                <div className="text-md-end">
                  <div className="h4 fw-bold text-primary-egsa mb-0">{evalData.percentage ?? 0}%</div>
                  <small className="text-muted">{tx('Score', 'الدرجة')}</small>
                </div>
                <div className="d-flex flex-wrap gap-2">
                  <Link to={`/student/ai-assessment/result/${item.attemptId}`} className="btn btn-primary btn-sm">
                    {tx('View Report', 'عرض التقرير')}
                  </Link>
                  <Link to={`/student/ai-assessment/course/${cId}`} className="btn btn-outline-secondary btn-sm">
                    {tx('Retake', 'إعادة')}
                  </Link>
                </div>
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

export default function AiAssessmentHistoryPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const initialCourseId = searchParams.get('courseId') || '';
  const { tx, fmtDate } = useI18n();

  const [attempts, setAttempts] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [filterCourseId, setFilterCourseId] = useState(initialCourseId);

  const load = () => {
    setLoading(true);
    setError('');
    aiAssessmentService
      .history()
      .then((res) => setAttempts(res.data || []))
      .catch((err) => setError(formatAiAssessmentError(err, tx)))
      .finally(() => setLoading(false));
  };

  useEffect(load, []); // eslint-disable-line react-hooks/exhaustive-deps

  const uniqueCourses = useMemo(() => {
    const map = new Map();
    for (const a of attempts) {
      if (a.course?._id && !map.has(String(a.course._id))) {
        map.set(String(a.course._id), a.course.title);
      }
    }
    return Array.from(map.entries());
  }, [attempts]);

  const filteredAttempts = useMemo(() => {
    if (!filterCourseId) return attempts;
    return attempts.filter((a) => String(a.course?._id || a.course) === String(filterCourseId));
  }, [attempts, filterCourseId]);

  const handleFilterChange = (val) => {
    setFilterCourseId(val);
    if (val) setSearchParams({ courseId: val });
    else setSearchParams({});
  };

  return (
    <div>
      <PageHeader
        title={tx('AI Self-Assessment History', 'سجل التقييمات الذاتية')}
        subtitle={tx(
          'Review your past self-assessments, skill progression across attempts, and course recommendations.',
          'استعرض تقييماتك السابقة وتطور مهاراتك عبر المحاولات والتوصيات المقترحة.'
        )}
        breadcrumbs={[
          { label: tx('Portal', 'البوابة'), to: '/student/dashboard' },
          { label: tx('Explore Programs', 'استكشاف البرامج'), to: '/student/programs' },
          { label: tx('Assessment History', 'سجل التقييمات') },
        ]}
      />

      {!loading && !error && uniqueCourses.length > 1 && (
        <div className="egsa-card p-3 mb-4 d-flex flex-wrap align-items-center justify-content-between gap-2">
          <span className="small fw-semibold text-muted">{tx('Filter by Program:', 'تصفية حسب البرنامج:')}</span>
          <select
            className="form-select form-select-sm"
            style={{ maxWidth: '340px' }}
            value={filterCourseId}
            onChange={(e) => handleFilterChange(e.target.value)}
          >
            <option value="">{tx('All Assessed Programs', 'جميع البرامج المقيّمة')}</option>
            {uniqueCourses.map(([id, title]) => (
              <option key={id} value={id}>{title}</option>
            ))}
          </select>
        </div>
      )}

      {loading && <LoadingState label={tx('Loading your assessment history…', 'جارٍ تحميل سجل التقييمات…')} />}
      {!loading && error && <ErrorState message={error} onRetry={load} />}
      {!loading && !error && filteredAttempts.length === 0 && (
        <EmptyState
          icon="fa-wand-magic-sparkles"
          title={tx('No AI Self-Assessments Yet', 'لا توجد تقييمات ذاتية بعد')}
          message={tx(
            'Explore Space Academy programs and take an optional AI Self-Assessment to evaluate your foundational readiness.',
            'استكشف برامج الأكاديمية وخض التقييم الذاتي الاختياري لقياس جاهزيتك الأساسية.'
          )}
          actionLabel={tx('Explore Programs', 'استكشاف البرامج')}
          actionLink="/student/programs"
        />
      )}

      {!loading && !error && filteredAttempts.length > 0 && (
        <AiAssessmentHistoryView filteredAttempts={filteredAttempts} tx={tx} fmtDate={fmtDate} />
      )}
    </div>
  );
}
