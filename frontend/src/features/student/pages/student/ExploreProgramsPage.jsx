import React, { useEffect, useState, useMemo } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { courseService } from '../../services/courseService';
import { applicationService } from '../../services/cycleServices';
import { aiAssessmentService } from '../../services/aiAssessmentService';
import { useAuth } from '../../context/AuthContext.jsx';
import { LoadingState, ErrorState, EmptyState, PageHeader } from '../../components/StateComponents.jsx';
import ApplyModal from '../../components/student/ApplyModal.jsx';
import { resolveProgramCardState } from '../../utils/programStatus';
import { useI18n } from '../../../../shared/i18n/I18nContext.jsx';
import './ExploreProgramsPage.css';

const TRACK_LABELS_AR = {
  'All Tracks': 'جميع المسارات',
  'Physical Conditioning & Human Spaceflight': 'التأهيل البدني والرحلات المأهولة',
  'Space Technologies': 'تكنولوجيا الفضاء',
  'Advanced Technologies': 'التقنيات المتقدمة',
  'Cybersecurity': 'الأمن السيبراني',
  'Remote Sensing & Geospatial Analytics': 'الاستشعار عن بُعد والتحليل الجيومكاني',
  'Electronics & Technology Manufacturing': 'الإلكترونيات والتصنيع التكنولوجي',
  'Environment & Space Weather': 'البيئة والطقس الفضائي',
  'Robotics & Autonomous Systems': 'الروبوتات والأنظمة الذاتية',
  'Technology Entrepreneurship': 'ريادة الأعمال التكنولوجية',
  'Project & Program Management': 'إدارة المشاريع والبرامج',
};

const TRACK_CATEGORIES = Object.keys(TRACK_LABELS_AR);

export default function ExploreProgramsPage() {
  const navigate = useNavigate();
  const { isAuthenticated } = useAuth();
  const { tx, fmtDate, fmtNumber } = useI18n();
  const [courses, setCourses] = useState([]);
  const [myApplications, setMyApplications] = useState([]);
  const [aiEligibleCourseIds, setAiEligibleCourseIds] = useState(() => new Set());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  // Selected quick details modal course
  const [selectedCourse, setSelectedCourse] = useState(null);

  // Filters
  const [selectedTrack, setSelectedTrack] = useState('All Tracks');
  const [selectedLevel, setSelectedLevel] = useState('');
  const [selectedMode, setSelectedMode] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [sortBy, setSortBy] = useState('');

  const loadCourses = () => {
    setLoading(true);
    setError('');

    const params = {};
    if (selectedTrack !== 'All Tracks') params.category = selectedTrack;
    if (selectedLevel) params.level = selectedLevel;
    if (selectedMode) params.deliveryMode = selectedMode;
    if (searchQuery.trim()) params.q = searchQuery.trim();
    if (sortBy) params.sort = sortBy;

    const coursePromise = courseService.list(params);
    const appPromise = isAuthenticated
      ? applicationService.my().catch(() => ({ data: [] }))
      : Promise.resolve({ data: [] });
    const aiEligiblePromise = isAuthenticated
      ? aiAssessmentService.listEligibleCourses().catch(() => ({ data: [] }))
      : Promise.resolve({ data: [] });

    Promise.all([coursePromise, appPromise, aiEligiblePromise])
      .then(([courseRes, appRes, aiRes]) => {
        setCourses(courseRes.data || []);
        setMyApplications(appRes.data || []);
        setAiEligibleCourseIds(
          new Set((aiRes.data || []).map((item) => String(item.courseId)))
        );
      })
      .catch((err) => setError(err.response?.data?.message || tx('Failed to load courses.', 'تعذر تحميل البرامج التدريبية.')))
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    loadCourses();
  }, [selectedTrack, selectedLevel, selectedMode, sortBy]);

  const handleSearchSubmit = (e) => {
    e.preventDefault();
    loadCourses();
  };

  const handleResetFilters = () => {
    setSelectedTrack('All Tracks');
    setSelectedLevel('');
    setSelectedMode('');
    setSearchQuery('');
    setSortBy('');
  };

  const appMap = useMemo(() => {
    const map = {};
    (myApplications || []).forEach((app) => {
      const cId = (app.course?._id || app.course)?.toString();
      if (cId) map[cId] = app;
    });
    return map;
  }, [myApplications]);

  const [applyModalCourse, setApplyModalCourse] = useState(null);

  const handleOpenApplyModal = (course) => {
    if (!isAuthenticated) {
      navigate('/student/login?redirect=/student/programs');
      return;
    }
    setApplyModalCourse(course);
  };

  const renderActionForCourse = (course, isFullBtn = false) => {
    const app = appMap[course._id?.toString()];
    const cardState = resolveProgramCardState(course, app);

    const renderButton = () => {
      if (cardState.actionType === 'apply') {
        return (
          <button
            type="button"
            className="btn egsa-btn-primary w-100"
            onClick={() => handleOpenApplyModal(course)}
            title={cardState.tooltip}
          >
            <i className={`fa-solid ${cardState.actionIcon || 'fa-paper-plane'} me-1.5`}></i>{' '}
            {cardState.actionLabel}
          </button>
        );
      }

      if (cardState.actionType === 'link') {
        const btnClass =
          cardState.key === 'ENROLLED'
            ? 'egsa-btn-enrolled'
            : cardState.key === 'PAYMENT_REQUIRED'
            ? 'btn egsa-btn-pay-primary w-100'
            : cardState.badgeClass === 'pending'
            ? 'egsa-btn-status-pending'
            : 'egsa-btn-status-info';

        return (
          <Link
            to={cardState.actionUrl}
            className={btnClass}
            title={cardState.tooltip}
          >
            <i className={`fa-solid ${cardState.actionIcon} me-1`}></i>{' '}
            {cardState.actionLabel}
          </Link>
        );
      }

      // Disabled state (e.g. course closed)
      return (
        <button
          type="button"
          disabled
          className="btn btn-secondary w-100 disabled"
          title={cardState.tooltip}
        >
          <i className={`fa-solid ${cardState.actionIcon || 'fa-lock'} me-1.5`}></i>{' '}
          {cardState.actionLabel}
        </button>
      );
    };

    const isAiEligible = aiEligibleCourseIds.has(String(course._id));

    if (isFullBtn) {
      return (
        <div className="egsa-actions-container">
          <div className="w-100">{renderButton()}</div>
          {isAiEligible && (
            <Link
              to={`/student/ai-assessment/course/${course._id}`}
              className="btn btn-outline-primary btn-sm w-100 fw-semibold"
              title={tx('Optional AI Self-Assessment before applying', 'تقييم ذاتي اختياري بالذكاء الاصطناعي قبل التقديم')}
            >
              <i className="fa-solid fa-wand-magic-sparkles me-1"></i> {tx('AI Self-Assessment', 'التقييم الذاتي بالذكاء الاصطناعي')}
            </Link>
          )}
          <div className="egsa-subtle-links-row">
            <Link
              to={`/student/courses/${course._id}/fit`}
              className="egsa-subtle-link"
              title={tx('Evaluate prerequisite alignment', 'تقييم مدى ملاءمة المتطلبات المسبقة')}
            >
              <i className="fa-solid fa-magnifying-glass-chart egsa-subtle-icon"></i> {tx('Course Fit', 'ملاءمة البرنامج')}
            </Link>
          </div>
        </div>
      );
    }

    return (
      <div className="egsa-actions-container">
        <div className="w-100">{renderButton()}</div>
        {isAiEligible && (
          <Link
            to={`/student/ai-assessment/course/${course._id}`}
            className="btn btn-outline-primary btn-sm w-100 fw-semibold"
            title={tx('Optional AI Self-Assessment before applying', 'تقييم ذاتي اختياري بالذكاء الاصطناعي قبل التقديم')}
          >
            <i className="fa-solid fa-wand-magic-sparkles me-1"></i> {tx('AI Self-Assessment', 'التقييم الذاتي بالذكاء الاصطناعي')}
          </Link>
        )}
        <div className="egsa-subtle-links-row">
          <Link
            to={`/student/courses/${course._id}/fit`}
            className="egsa-subtle-link"
            title={tx('Evaluate prerequisite alignment', 'تقييم مدى ملاءمة المتطلبات المسبقة')}
          >
            <i className="fa-solid fa-magnifying-glass-chart egsa-subtle-icon"></i> {tx('Course Fit', 'ملاءمة البرنامج')}
          </Link>
        </div>
        <div className="egsa-card-footer">
          <span className="egsa-footer-accreditation">
            {course.price == null ? (
              <span className="text-secondary"><i className="fa-solid fa-circle-info me-1"></i>{tx('Tuition TBA', 'الرسوم لاحقاً')}</span>
            ) : (
              <><i className="fa-regular fa-circle-check text-success me-1"></i>{tx('Accredited EGSA Program', 'برنامج معتمد من الوكالة')}</>
            )}
          </span>
          <Link
            to={`/student/courses/${course._id}`}
            className="egsa-footer-details-link"
          >
            {tx('View Details', 'عرض التفاصيل')} <i className="fa-solid fa-arrow-right egsa-footer-arrow"></i>
          </Link>
        </div>
      </div>
    );
  };

  return (
    <div>
      <PageHeader
        title={tx('Explore Space Programs & Courses', 'استكشاف البرامج والدورات الفضائية')}
        subtitle={tx('Discover accredited training tracks across Space Systems, Satellite Engineering, AI, and Mission Operations.', 'اكتشف المسارات التدريبية المعتمدة في أنظمة الفضاء وهندسة الأقمار الصناعية والذكاء الاصطناعي وتشغيل المهام.')}
        breadcrumbs={[
          { label: tx('Portal', 'البوابة'), to: '/student/dashboard' },
          { label: tx('Explore Programs', 'استكشاف البرامج') },
        ]}
      />

      {/* Track Selector Pills */}
      <div className="mb-4 overflow-auto pb-2" style={{ whiteSpace: 'nowrap' }}>
        <div className="d-inline-flex gap-2">
          {TRACK_CATEGORIES.map((track) => (
            <button
              key={track}
              type="button"
              className={`btn btn-sm rounded-pill px-3 ${
                selectedTrack === track ? 'btn-primary' : 'btn-outline-secondary'
              }`}
              onClick={() => setSelectedTrack(track)}
            >
              {tx(track, TRACK_LABELS_AR[track] || track)}
            </button>
          ))}
        </div>
      </div>

      {/* Filter and Search Bar */}
      <div className="egsa-card mb-4 p-3">
        <form onSubmit={handleSearchSubmit} className="d-flex flex-wrap gap-2 align-items-center">
          <div className="flex-grow-1" style={{ minWidth: '240px' }}>
            <div className="input-group">
              <span className="input-group-text bg-white border-end-0 text-muted">
                <i className="fa-solid fa-magnifying-glass"></i>
              </span>
              <input
                type="text"
                className="form-control border-start-0 ps-0"
                placeholder={tx('Search by title, topic or keyword…', 'ابحث بالعنوان أو الموضوع أو الكلمات المفتاحية…')}
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
            </div>
          </div>

          <div style={{ minWidth: '180px', flex: '1 1 180px' }}>
            <select
              className="form-select"
              value={selectedLevel}
              onChange={(e) => setSelectedLevel(e.target.value)}
            >
              <option value="">{tx('All Level Tiers', 'جميع المستويات')}</option>
              <option value="Awareness / Fundamentals">{tx('Level 1: Awareness & Fundamentals', 'المستوى 1: التوعية والأساسيات')}</option>
              <option value="Core Skills">{tx('Level 2: Core Engineering Skills', 'المستوى 2: المهارات الهندسية الأساسية')}</option>
              <option value="Specialization/Integration/Applications">{tx('Level 3: Specialization & Integration', 'المستوى 3: التخصص والتكامل')}</option>
              <option value="Professional/Industry">{tx('Level 4: Professional & Industry', 'المستوى 4: المستوى الاحترافي')}</option>
            </select>
          </div>

          <div style={{ minWidth: '160px', flex: '1 1 160px' }}>
            <select
              className="form-select"
              value={selectedMode}
              onChange={(e) => setSelectedMode(e.target.value)}
            >
              <option value="">{tx('All Delivery Modes', 'جميع أنظمة الدراسة')}</option>
              <option value="Onsite">{tx('Onsite (EGSA Labs)', 'حضوري (معامل الوكالة)')}</option>
              <option value="Online">{tx('Online', 'عن بُعد (أونلاين)')}</option>
              <option value="Hybrid">{tx('Hybrid', 'نظام هجين')}</option>
            </select>
          </div>

          <div style={{ minWidth: '150px', flex: '1 1 150px' }}>
            <select
              className="form-select"
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value)}
            >
              <option value="">{tx('Sort By', 'الترتيب حسب')}</option>
              <option value="price_asc">{tx('Price: Low to High', 'الرسوم: من الأقل للأعلى')}</option>
              <option value="price_desc">{tx('Price: High to Low', 'الرسوم: من الأعلى للأقل')}</option>
              <option value="newest">{tx('Recently Added', 'المضاف حديثاً')}</option>
            </select>
          </div>

          <div className="d-flex gap-1" style={{ minWidth: '100px' }}>
            <button type="submit" className="btn btn-primary px-3" title={tx('Search', 'بحث')}>
              <i className="fa-solid fa-filter me-1"></i> {tx('Apply', 'تطبيق')}
            </button>
            <button
              type="button"
              className="btn btn-outline-secondary px-3"
              onClick={handleResetFilters}
              title={tx('Reset Filters', 'إعادة ضبط الفلاتر')}
            >
              <i className="fa-solid fa-rotate-left"></i>
            </button>
          </div>
        </form>
      </div>

      {/* Results Header */}
      {!loading && !error && (
        <div className="d-flex justify-content-between align-items-center mb-3">
          <p className="text-muted small mb-0">
            {tx('Showing', 'عرض')} <strong className="text-dark">{courses.length}</strong> {tx('accredited programs', 'برامج معتمدة')}
            {selectedTrack !== 'All Tracks' && ` ${tx('in', 'في')} ${tx(selectedTrack, TRACK_LABELS_AR[selectedTrack] || selectedTrack)}`}
          </p>
        </div>
      )}

      {/* State Renderers */}
      {loading && <LoadingState label={tx('Loading Space Academy catalog…', 'جارٍ تحميل دليل برامج الأكاديمية…')} />}
      {!loading && error && <ErrorState message={error} onRetry={loadCourses} />}
      {!loading && !error && courses.length === 0 && (
        <EmptyState
          icon="fa-satellite"
          title={tx('No programs match your filters', 'لا توجد برامج تطابق معايير البحث')}
          message={tx('Try selecting another track or broadening your search criteria.', 'جرب اختيار مسار آخر أو توسيع نطاق البحث.')}
          actionLabel={tx('Clear All Filters', 'مسح جميع الفلاتر')}
          onAction={handleResetFilters}
        />
      )}

      {/* Courses Grid */}
      {!loading && !error && courses.length > 0 && (
        <div className="egsa-grid-cards mb-4">
          {courses.map((course) => (
            <div key={course._id} className="h-100">
              <div className="egsa-program-card h-100 d-flex flex-column justify-content-between position-relative">
                {/* Header: Track & Level */}
                <div>
                  <div className="egsa-badges-row">
                    <div className="d-flex align-items-center gap-1 flex-wrap">
                      <span className="egsa-badge-category">
                        {course.category}
                      </span>
                      <span className="egsa-badge-level">{course.level}</span>
                    </div>
                    {appMap[course._id] && (() => {
                      const cardState = resolveProgramCardState(course, appMap[course._id]);
                      const badgeColorClass =
                        cardState.badgeClass === 'ready'
                          ? 'bg-success-subtle text-success-emphasis border border-success-subtle'
                          : cardState.badgeClass === 'pending'
                          ? 'bg-warning-subtle text-warning-emphasis border border-warning-subtle'
                          : cardState.badgeClass === 'error'
                          ? 'bg-danger-subtle text-danger-emphasis border border-danger-subtle'
                          : cardState.badgeClass === 'gold'
                          ? 'bg-warning-subtle text-dark border border-warning'
                          : 'bg-info-subtle text-info-emphasis border border-info-subtle';
                      return (
                        <span
                          className={`egsa-badge-status ${badgeColorClass}`}
                          title={cardState.tooltip}
                        >
                          <i className={`fa-solid ${cardState.badgeIcon} me-1`}></i>
                          {cardState.badgeLabel}
                        </span>
                      );
                    })()}
                  </div>

                  <h5 className="egsa-program-title" title={course.title}>
                    {course.title}
                  </h5>
                  {course.tagline && (
                    <p className="egsa-program-tagline" title={course.tagline}>
                      {course.tagline}
                    </p>
                  )}

                  <p className="egsa-program-desc">
                    {course.shortDescription ||
                      course.overview ||
                      'Comprehensive practical curriculum designed by Egyptian Space Agency engineers.'}
                  </p>

                  {/* Attributes List */}
                  <ul className="egsa-program-meta">
                    <li className="egsa-program-meta-item">
                      <i className="fa-regular fa-clock egsa-meta-icon"></i>
                      <span>
                        {course.duration != null
                          ? `${course.duration} ${course.durationUnit || 'Days'}`
                          : 'Duration TBA'}
                        {course.hoursPerDay ? ` · ${course.hoursPerDay}` : ''}
                      </span>
                    </li>
                    <li className="egsa-program-meta-item">
                      <i className="fa-solid fa-location-dot egsa-meta-icon"></i>
                      <span>{course.deliveryMode} — {course.location || 'EGSA Cairo'}</span>
                    </li>
                    {course.startDate && (
                      <li className="egsa-program-meta-item">
                        <i className="fa-regular fa-calendar egsa-meta-icon"></i>
                        <span>{tx('Starts', 'يبدأ في')} {fmtDate(course.startDate)}</span>
                      </li>
                    )}
                    <li className="egsa-program-meta-item">
                      <i className="fa-solid fa-users egsa-meta-icon"></i>
                      <span>
                        {course.capacity != null
                          ? tx(`${course.availableSeats ?? course.capacity} seats available`, `${course.availableSeats ?? course.capacity} مقعداً متاحاً`)
                          : tx('Capacity: Open', 'السعة: مفتوحة')}
                      </span>
                    </li>
                    {course.instructor && course.instructor !== 'TBD' && (
                      <li className="egsa-program-meta-item" data-testid={`course-instructor-${course._id}`}>
                        <i className="fa-solid fa-chalkboard-user egsa-meta-icon"></i>
                        <span>{tx('Instructor:', 'المدرب:')} {course.instructor}</span>
                      </li>
                    )}
                  </ul>
                </div>

                {/* Bottom Actions and Pricing */}
                <div className="egsa-card-actions-wrapper">
                  <div className="egsa-program-pricing-block">
                    <span className="egsa-tuition-label">{tx('Tuition', 'الرسوم')}</span>
                    <div className="egsa-price-value">
                      {course.price != null ? (
                        <>{fmtNumber(course.price)} <span className="egsa-currency">{tx(course.currency || 'EGP', course.currency === 'EGP' || !course.currency ? 'ج.م' : course.currency)}</span></>
                      ) : (
                        tx('Pricing TBA', 'الرسوم لاحقاً')
                      )}
                    </div>
                  </div>

                  <div className="w-100">
                    {renderActionForCourse(course)}
                  </div>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Quick View Details Modal */}
      {selectedCourse && (
        <div
          className="modal fade show d-block"
          tabIndex="-1"
          style={{ backgroundColor: 'rgba(0,0,0,0.5)', zIndex: 1060 }}
          role="dialog"
        >
          <div className="modal-dialog modal-lg modal-dialog-centered modal-dialog-scrollable">
            <div className="modal-content shadow border-0" style={{ borderRadius: 'var(--radius-md)' }}>
              <div className="modal-header bg-light">
                <div>
                  <div className="d-flex align-items-center gap-2 mb-1">
                    <span className="badge bg-primary-egsa">{selectedCourse.category}</span>
                    {selectedCourse.titleAr && (
                      <span className="badge bg-light text-dark border">{selectedCourse.titleAr}</span>
                    )}
                  </div>
                  <h5 className="modal-title fw-bold text-dark">{selectedCourse.title}</h5>
                  {selectedCourse.tagline && (
                    <small className="text-secondary-egsa fw-semibold d-block mt-1">
                      {selectedCourse.tagline}
                    </small>
                  )}
                </div>
                <button
                  type="button"
                  className="btn-close"
                  onClick={() => setSelectedCourse(null)}
                  aria-label="Close"
                ></button>
              </div>

              <div className="modal-body p-4">
                <div className="row g-3 mb-4">
                  <div className="col-sm-6 col-md-3">
                    <div className="p-2 border rounded text-center bg-light">
                      <small className="text-muted d-block">{tx('Level Tier', 'المستوى')}</small>
                      <strong className="text-dark small">{selectedCourse.level}</strong>
                    </div>
                  </div>
                  <div className="col-sm-6 col-md-3">
                    <div className="p-2 border rounded text-center bg-light">
                      <small className="text-muted d-block">{tx('Duration', 'المدة')}</small>
                      <strong className="text-dark small">
                        {selectedCourse.duration ? `${selectedCourse.duration} ${selectedCourse.durationUnit}` : tx('TBA', 'لاحقاً')}
                        {selectedCourse.hoursPerDay ? ` (${selectedCourse.hoursPerDay})` : ''}
                      </strong>
                    </div>
                  </div>
                  <div className="col-sm-6 col-md-3">
                    <div className="p-2 border rounded text-center bg-light">
                      <small className="text-muted d-block">{tx('Delivery Mode', 'نظام الدراسة')}</small>
                      <strong className="text-dark small">{selectedCourse.deliveryMode}</strong>
                    </div>
                  </div>
                  <div className="col-sm-6 col-md-3">
                    <div className="p-2 border rounded text-center bg-light">
                      <small className="text-muted d-block">{tx('Tuition', 'الرسوم')}</small>
                      <strong className="text-accent-egsa small">
                        {selectedCourse.price != null ? `${fmtNumber(selectedCourse.price)} ${tx('EGP', 'ج.م')}` : tx('Pricing TBA', 'الرسوم لاحقاً')}
                      </strong>
                    </div>
                  </div>
                </div>

                <h6 className="fw-bold text-secondary-egsa mb-2">{tx('Program Overview', 'نظرة عامة على البرنامج')}</h6>
                <p className="text-muted small mb-3">
                  {selectedCourse.overview || selectedCourse.shortDescription || tx('No overview provided.', 'لا يوجد وصف متاح.')}
                </p>

                {selectedCourse.whyThisCourse && (
                  <>
                    <h6 className="fw-bold text-secondary-egsa mb-2">{tx('Purpose & What You Will Achieve', 'الهدف وما ستكتسبه')}</h6>
                    <p className="text-muted small mb-3">{selectedCourse.whyThisCourse}</p>
                  </>
                )}

                {selectedCourse.whoIsItFor && (
                  <>
                    <h6 className="fw-bold text-secondary-egsa mb-2">{tx('Target Audience & Prerequisites', 'الفئة المستهدفة والمتطلبات')}</h6>
                    <p className="text-muted small mb-3">{selectedCourse.whoIsItFor}</p>
                  </>
                )}

                {selectedCourse.learningObjectives?.length > 0 && (
                  <>
                    <h6 className="fw-bold text-secondary-egsa mb-2">{tx('Learning Objectives', 'الأهداف التعليمية')}</h6>
                    <ul className="small text-muted mb-3">
                      {selectedCourse.learningObjectives.map((item, idx) => (
                        <li key={idx}>{item}</li>
                      ))}
                    </ul>
                  </>
                )}

                {selectedCourse.modules?.length > 0 ? (
                  <>
                    <h6 className="fw-bold text-secondary-egsa mb-2">
                      {tx(`Course Structure (${selectedCourse.modules.length} Days)`, `هيكل البرنامج (${selectedCourse.modules.length} أيام)`)}
                    </h6>
                    <div className="d-flex flex-column gap-2 mb-3">
                      {selectedCourse.modules.map((m, idx) => (
                        <div key={idx} className="p-2 border rounded bg-light-subtle small">
                          <div className="d-flex justify-content-between align-items-center">
                            <strong className="text-dark">{m.title || `${tx('Day', 'اليوم')} ${m.day}`}</strong>
                            {m.focus && <span className="badge bg-secondary-egsa">{m.focus}</span>}
                          </div>
                          {m.activities?.length > 0 && (
                            <div className="text-muted ps-2 mt-1 border-start border-2 border-primary-subtle">
                              {m.activities.join(' · ')}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  </>
                ) : selectedCourse.syllabus?.length > 0 ? (
                  <>
                    <h6 className="fw-bold text-secondary-egsa mb-2">{tx('Syllabus & Core Modules', 'المحتوى العلمي والوحدات')}</h6>
                    <ul className="small text-muted mb-3">
                      {selectedCourse.syllabus.map((s, idx) => (
                        <li key={idx}>{s}</li>
                      ))}
                    </ul>
                  </>
                ) : null}

                {selectedCourse.handsOnTools?.softwareTools?.length > 0 && (
                  <div className="mb-3">
                    <h6 className="fw-bold text-secondary-egsa mb-2">{tx('Software Tools & Platforms', 'البرمجيات والأدوات المستخدمة')}</h6>
                    <div className="d-flex flex-wrap gap-1">
                      {selectedCourse.handsOnTools.softwareTools.map((t, idx) => (
                        <span key={idx} className="badge bg-light text-dark border">{t}</span>
                      ))}
                    </div>
                  </div>
                )}

                {selectedCourse.certificationDetails?.certificateType && (
                  <div className="p-2 border rounded bg-success-subtle text-success-emphasis small">
                    <i className="fa-solid fa-certificate me-1"></i>
                    {tx('Awarded:', 'الشهادة الممنوحة:')} <strong>{selectedCourse.certificationDetails.certificateType}</strong>
                  </div>
                )}
              </div>

              <div className="modal-footer bg-light flex-column align-items-stretch">
                <div className="d-flex justify-content-between align-items-center w-100 mb-2">
                  <button
                    type="button"
                    className="btn btn-outline-secondary btn-sm"
                    onClick={() => setSelectedCourse(null)}
                  >
                    {tx('Close', 'إغلاق')}
                  </button>
                  <Link
                    to={`/student/courses/${selectedCourse._id}`}
                    className="btn btn-outline-primary btn-sm"
                  >
                    {tx('Full Details Page', 'صفحة التفاصيل الكاملة')}
                  </Link>
                </div>
                {renderActionForCourse(selectedCourse, true)}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Apply Modal */}
      <ApplyModal
        isOpen={!!applyModalCourse}
        course={applyModalCourse}
        onClose={() => setApplyModalCourse(null)}
        onSuccess={() => loadCourses()}
      />
    </div>
  );
}
