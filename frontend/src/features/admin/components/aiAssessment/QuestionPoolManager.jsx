import { useState } from 'react';
import StatusBadge from '../common/StatusBadge';
import ConfirmModal from '../common/ConfirmModal';
import QuestionEditModal, { formatDifficultyLabel } from './QuestionEditModal';

const STATUS_FILTER_OPTIONS = [
  { value: '', labelEn: 'All Statuses', labelAr: 'كل الحالات' },
  { value: 'DRAFT_AUTO', labelEn: 'DRAFT_AUTO (Needs Review)', labelAr: 'مسودة للمراجعة' },
  { value: 'ADMIN_VERIFIED', labelEn: 'ADMIN_VERIFIED (Reviewed)', labelAr: 'مراجَع ومعتمد إدارياً' },
  { value: 'APPROVED', labelEn: 'APPROVED (Legacy Reviewed)', labelAr: 'معتمد (سابق)' },
  { value: 'DRAFT_AI', labelEn: 'DRAFT_AI (Legacy Draft)', labelAr: 'مسودة سابقة' },
  { value: 'REJECTED', labelEn: 'REJECTED', labelAr: 'مرفوض' },
  { value: 'ARCHIVED', labelEn: 'ARCHIVED', labelAr: 'مؤرشف' },
];

function isDraftQuestionStatus(status) {
  return status === 'DRAFT_AUTO' || status === 'DRAFT_AI';
}

function isVerifiedQuestionStatus(status) {
  return status === 'ADMIN_VERIFIED' || status === 'APPROVED';
}

function getCompetencyLabel(competencyKey, competencies = []) {
  const found = (competencies || []).find((c) => c.key === competencyKey);
  return found ? found.name : competencyKey;
}

export function formatDeficitMessage(deficit, competencies = [], tx = (en) => en) {
  if (!deficit) return tx('Pool coverage gap detected.', 'يوجد نقص في تغطية بنك الأسئلة.');
  if (typeof deficit === 'string') return deficit;
  if (typeof deficit !== 'object') return String(deficit);

  const missing = Number.isFinite(Number(deficit.missing)) ? Number(deficit.missing) : null;
  const dimension = String(deficit.dimension || '').trim().toLowerCase();
  const key = deficit.key != null ? String(deficit.key).trim() : '';

  if (dimension === 'competency') {
    const label = key ? getCompetencyLabel(key, competencies) : tx('Competency', 'كفاءة');
    return missing !== null
      ? tx(
          `Competency "${label}": needs ${missing} more ADMIN_VERIFIED question(s).`,
          `الكفاءة "${label}": ينقصها ${missing} سؤال مراجَع إدارياً.`
        )
      : tx(`Competency "${label}": needs more ADMIN_VERIFIED questions.`, `الكفاءة "${label}": تحتاج أسئلة إضافية.`);
  }
  if (dimension === 'difficulty') {
    const diffLabel = formatDifficultyLabel(key, tx);
    return missing !== null
      ? tx(
          `Difficulty "${diffLabel}": needs ${missing} more ADMIN_VERIFIED question(s).`,
          `مستوى الصعوبة "${diffLabel}": ينقصه ${missing} سؤال مراجَع إدارياً.`
        )
      : tx(`Difficulty "${diffLabel}": needs more ADMIN_VERIFIED questions.`, `مستوى الصعوبة "${diffLabel}": يحتاج أسئلة إضافية.`);
  }
  if (dimension === 'type') {
    return missing !== null
      ? tx(
          `Question Type "${key || 'Objective'}": needs ${missing} more ADMIN_VERIFIED question(s).`,
          `نوع السؤال "${key || 'موضوعي'}": ينقصه ${missing} سؤال مراجَع إدارياً.`
        )
      : tx(`Question Type "${key || 'Objective'}": needs more ADMIN_VERIFIED questions.`, `نوع السؤال "${key || 'موضوعي'}": يحتاج أسئلة إضافية.`);
  }

  return missing !== null
    ? tx(
        `${key || deficit.dimension || 'Coverage'}: missing ${missing} ADMIN_VERIFIED question(s).`,
        `${key || deficit.dimension || 'التغطية'}: ناقص ${missing} سؤال.`
      )
    : tx(String(key || deficit.dimension || 'Pool coverage deficit.'), String(key || deficit.dimension || 'نقص في البنك.'));
}

export function QuestionCard({
  question,
  competencies = [],
  canManage = false,
  selected = false,
  actionBusy = false,
  onToggleSelect = () => {},
  onEdit = () => {},
  onApprove = () => {},
  onRegenerate = () => {},
  onDelete = () => {},
  tx = (en) => en,
}) {
  const isDraft = isDraftQuestionStatus(question.status);
  const isVerified = isVerifiedQuestionStatus(question.status);
  const compLabel = getCompetencyLabel(question.competencyKey, competencies);

  return (
    <div
      className={`card mb-2 border ${
        isVerified ? 'border-success-subtle' : isDraft ? 'border-warning-subtle' : 'border-secondary-subtle'
      }`}
    >
      <div className="card-body py-3 px-3">
        <div className="d-flex justify-content-between align-items-start gap-2 flex-wrap mb-2">
          <div className="d-flex align-items-center gap-2 flex-wrap">
            {canManage && question.status !== 'ARCHIVED' && (
              <input
                type="checkbox"
                className="form-check-input mt-0"
                checked={selected}
                disabled={actionBusy}
                onChange={() => onToggleSelect(question._id)}
                aria-label={`Select question ${question._id}`}
              />
            )}
            <StatusBadge status={question.status} />
            <span className="badge text-bg-light border text-dark">{question.type}</span>
            <span className="badge text-bg-info bg-opacity-25 text-dark">
              {formatDifficultyLabel(question.difficulty, tx)}
            </span>
            {compLabel && (
              <span className="badge text-bg-secondary bg-opacity-10 text-dark border">
                <i className="fa-solid fa-layer-group me-1" aria-hidden="true"></i>
                {compLabel}
              </span>
            )}
            {question.topic && (
              <span className="small text-muted">
                <i className="fa-solid fa-tag me-1" aria-hidden="true"></i>
                {question.topic}
              </span>
            )}
          </div>

          {canManage && question.status !== 'ARCHIVED' && (
            <div className="d-flex gap-1 flex-wrap">
              <button
                type="button"
                className="btn btn-outline-primary btn-sm py-0 px-2"
                disabled={actionBusy}
                onClick={() => onEdit(question)}
                title={tx('Edit question', 'تعديل السؤال')}
              >
                <i className="fa-solid fa-pen-to-square me-1" aria-hidden="true"></i>
                {tx('Edit', 'تعديل')}
              </button>
              {!isVerified && (
                <button
                  type="button"
                  className="btn btn-success btn-sm py-0 px-2"
                  disabled={actionBusy}
                  onClick={() => onApprove([question._id])}
                  title={tx('Approve question for student use', 'اعتماد السؤال للطلاب')}
                >
                  <i className="fa-solid fa-check me-1" aria-hidden="true"></i>
                  {tx('Approve', 'اعتماد')}
                </button>
              )}
              <button
                type="button"
                className="btn btn-outline-warning btn-sm py-0 px-2 text-dark"
                disabled={actionBusy}
                onClick={() => onRegenerate([question._id])}
                title={tx('Regenerate via Ollama (saved as DRAFT_AUTO)', 'إعادة توليد عبر Ollama')}
              >
                <i className="fa-solid fa-rotate me-1" aria-hidden="true"></i>
                {tx('Regenerate', 'إعادة توليد')}
              </button>
              <button
                type="button"
                className="btn btn-outline-danger btn-sm py-0 px-2"
                disabled={actionBusy}
                onClick={() => onDelete(question)}
                title={tx('Archive / delete invalid question', 'حذف / أرشفة السؤال')}
              >
                <i className="fa-solid fa-trash-can me-1" aria-hidden="true"></i>
                {tx('Delete', 'حذف')}
              </button>
            </div>
          )}
        </div>

        <p className="fw-semibold mb-2" style={{ whiteSpace: 'pre-wrap' }}>
          {question.prompt}
        </p>

        {Array.isArray(question.options) && question.options.length > 0 && (
          <div className="d-flex flex-column gap-1 mb-2 ps-1">
            {question.options.map((opt, idx) => {
              const isCorrect =
                question.type === 'MULTI_SELECT'
                  ? Array.isArray(question.correctOptionIndices) &&
                    question.correctOptionIndices.includes(idx)
                  : Number(question.correctOptionIndex) === idx;

              return (
                <div
                  key={idx}
                  className={`small px-2 py-1 rounded d-flex align-items-center gap-2 ${
                    isCorrect
                      ? 'bg-success bg-opacity-10 border border-success-subtle text-success fw-semibold'
                      : 'bg-light border border-light-subtle text-dark'
                  }`}
                >
                  <span className="fw-bold">{String.fromCharCode(65 + idx)}.</span>
                  <span className="flex-grow-1">{opt}</span>
                  {isCorrect && (
                    <span className="badge text-bg-success">
                      <i className="fa-solid fa-check me-1" aria-hidden="true"></i>
                      {tx('Correct Answer', 'الإجابة الصحيحة')}
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {question.type === 'TRUE_FALSE' && (
          <div className="small mb-2">
            <span className="text-muted me-2">{tx('Correct Answer:', 'الإجابة الصحيحة:')}</span>
            <span className="badge text-bg-success">
              {question.correctBoolean ? tx('True', 'صح') : tx('False', 'خطأ')}
            </span>
          </div>
        )}

        {question.explanation && (
          <div className="small bg-light border rounded p-2 text-muted">
            <strong className="text-dark">{tx('Explanation:', 'الشرح:')}</strong> {question.explanation}
          </div>
        )}
      </div>
    </div>
  );
}

export default function QuestionPoolManager({
  questions = [],
  pagination = { page: 1, limit: 15, total: 0, totalPages: 1 },
  poolSummary = null,
  poolGeneration = null,
  competencies = [],
  filters = { status: '', difficulty: '', competencyKey: '', search: '' },
  loading = false,
  actionBusy = false,
  canManage = false,
  feedback = null,
  onClearFeedback = () => {},
  onChangeFilter = () => {},
  onPageChange = () => {},
  onEditSave = async () => {},
  onDeleteQuestion = async () => {},
  onApproveQuestions = async () => {},
  onApproveAllDrafts = async () => {},
  onRegenerateQuestions = async () => {},
  tx = (en) => en,
}) {
  const [selectedIds, setSelectedIds] = useState([]);
  const [editingQuestion, setEditingQuestion] = useState(null);
  const [editError, setEditError] = useState('');
  const [confirmState, setConfirmState] = useState(null);
  // confirmState: { type: 'delete' | 'regenerate' | 'approveAll', ids?, question?, title, message }

  const visibleSelectableIds = questions
    .filter((q) => q.status !== 'ARCHIVED')
    .map((q) => String(q._id));

  const validSelectedIds = selectedIds.filter((id) => visibleSelectableIds.includes(String(id)));
  const selectedDraftIds = questions
    .filter((q) => validSelectedIds.includes(String(q._id)) && isDraftQuestionStatus(q.status))
    .map((q) => String(q._id));
  const allVisibleSelected =
    visibleSelectableIds.length > 0 && validSelectedIds.length === visibleSelectableIds.length;

  const toggleSelect = (id) => {
    const sid = String(id);
    setSelectedIds((prev) =>
      prev.includes(sid) ? prev.filter((item) => item !== sid) : [...prev, sid]
    );
  };

  const toggleSelectAllVisible = () => {
    if (allVisibleSelected) {
      setSelectedIds([]);
    } else {
      setSelectedIds(visibleSelectableIds);
    }
  };

  const handleSaveEdit = async (questionId, payload) => {
    setEditError('');
    try {
      await onEditSave(questionId, payload);
      setEditingQuestion(null);
    } catch (err) {
      setEditError(err?.response?.data?.message || err?.message || 'Failed to update question.');
    }
  };

  const handleConfirmAction = async () => {
    if (!confirmState) return;
    const current = confirmState;
    setConfirmState(null);
    if (current.type === 'delete' && current.question) {
      await onDeleteQuestion(current.question._id);
      setSelectedIds((prev) => prev.filter((id) => id !== String(current.question._id)));
    } else if (current.type === 'regenerate' && Array.isArray(current.ids)) {
      await onRegenerateQuestions(current.ids);
      setSelectedIds([]);
    } else if (current.type === 'approveAll') {
      await onApproveAllDrafts();
      setSelectedIds([]);
    }
  };

  const totalGenerated = poolGeneration?.totalGenerated ?? poolSummary?.totalPoolCount ?? 0;
  const draftCount = poolSummary?.draftCount ?? 0;
  const verifiedCount = poolSummary?.verifiedCount ?? poolSummary?.acceptedCount ?? 0;
  const targetPoolSize = poolSummary?.targetPoolSize ?? 0;
  const deficits = Array.isArray(poolSummary?.deficits) ? poolSummary.deficits : [];

  return (
    <div>
      {/* Pool Status Overview Bar */}
      <div className="row g-2 mb-3">
        <div className="col-6 col-md-3">
          <div className="border rounded p-2 bg-white h-100">
            <div className="small text-muted">{tx('Total Generated', 'إجمالي المولدة')}</div>
            <div className="fs-5 fw-bold text-primary">{totalGenerated}</div>
          </div>
        </div>
        <div className="col-6 col-md-3">
          <div className="border rounded p-2 bg-white h-100 border-warning-subtle">
            <div className="small text-muted">{tx('DRAFT_AUTO (Pending)', 'مسودة للمراجعة')}</div>
            <div className="fs-5 fw-bold text-warning">{draftCount}</div>
          </div>
        </div>
        <div className="col-6 col-md-3">
          <div className="border rounded p-2 bg-white h-100 border-success-subtle">
            <div className="small text-muted">{tx('ADMIN_VERIFIED (Reviewed)', 'مراجَع ومعتمد إدارياً')}</div>
            <div className="fs-5 fw-bold text-success">
              {verifiedCount}
              {targetPoolSize > 0 ? <span className="fs-6 text-muted fw-normal"> / {targetPoolSize}</span> : null}
            </div>
          </div>
        </div>
        <div className="col-6 col-md-3">
          <div className="border rounded p-2 bg-white h-100">
            <div className="small text-muted">{tx('Snapshot Pool Readiness', 'جاهزية النشر للطلاب')}</div>
            <div className="mt-1">
              <StatusBadge
                status={
                  poolSummary?.canAssembleValidSet
                    ? 'READY'
                    : poolSummary?.poolReadiness || 'INSUFFICIENT'
                }
              />
            </div>
          </div>
        </div>
      </div>

      <div className="alert alert-secondary py-2 px-3 small mb-3">
        <i className="fa-solid fa-circle-info me-2" aria-hidden="true"></i>
        {tx(
          'ADMIN_VERIFIED marks a question as reviewed by an admin, not yet live to students. Questions only enter the active student assessment snapshot after you click Publish Assessment.',
          'حالة ADMIN_VERIFIED تعني أن السؤال تمت مراجعته إدارياً فقط، ولا يدخل التقييم النشط للطلاب إلا بعد نجاح نشر التقييم (Publish Assessment) وتحديث الـ Snapshot.'
        )}
      </div>

      {draftCount > 0 && verifiedCount < targetPoolSize && (
        <div className="alert alert-warning py-2 px-3 small mb-3">
          <i className="fa-solid fa-clipboard-check me-2" aria-hidden="true"></i>
          {tx(
            `${draftCount} DRAFT_AUTO question(s) are waiting for admin verification before they can be included in a published snapshot.`,
            `يوجد ${draftCount} سؤال مسودة بانتظار المراجعة والاعتماد الإداري قبل إدراجه في نسخة الطلاب المنشورة.`
          )}
        </div>
      )}

      {deficits.length > 0 && (
        <div className="alert alert-info py-2 px-3 small mb-3">
          <div className="fw-semibold mb-1">
            {tx('Verified pool coverage deficits before publishing:', 'نواقص التغطية المعتمدة قبل النشر:')}
          </div>
          <ul className="mb-0 ps-3">
            {deficits.map((d, i) => (
              <li key={i}>{formatDeficitMessage(d, competencies, tx)}</li>
            ))}
          </ul>
        </div>
      )}

      {feedback && (
        <div
          className={`alert alert-${feedback.type === 'error' ? 'danger' : 'success'} py-2 px-3 small d-flex justify-content-between align-items-center mb-3`}
          role="alert"
        >
          <span>{feedback.message}</span>
          <button
            type="button"
            className="btn-close btn-sm"
            aria-label="Close"
            onClick={onClearFeedback}
          ></button>
        </div>
      )}

      {/* Search & Filters */}
      <div className="card border mb-3">
        <div className="card-body p-2">
          <div className="row g-2 align-items-center">
            <div className="col-md-4">
              <input
                type="search"
                className="form-control form-control-sm"
                value={filters.search || ''}
                onChange={(e) => onChangeFilter({ search: e.target.value })}
                placeholder={tx('Search prompt, topic, explanation...', 'ابحث في نص السؤال أو الموضوع...')}
                aria-label="Search pool questions"
              />
            </div>
            <div className="col-6 col-md-3">
              <select
                className="form-select form-select-sm"
                value={filters.status || ''}
                onChange={(e) => onChangeFilter({ status: e.target.value })}
                aria-label="Filter by status"
              >
                {STATUS_FILTER_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {tx(opt.labelEn, opt.labelAr)}
                  </option>
                ))}
              </select>
            </div>
            <div className="col-6 col-md-2">
              <select
                className="form-select form-select-sm"
                value={filters.difficulty || ''}
                onChange={(e) => onChangeFilter({ difficulty: e.target.value })}
                aria-label="Filter by difficulty"
              >
                <option value="">{tx('All Difficulties', 'كل المستويات')}</option>
                <option value="Easy">{tx('Beginner (Easy)', 'مبتدئ')}</option>
                <option value="Medium">{tx('Intermediate (Medium)', 'متوسط')}</option>
                <option value="Hard">{tx('Advanced (Hard)', 'متقدم')}</option>
              </select>
            </div>
            <div className="col-md-3">
              <select
                className="form-select form-select-sm"
                value={filters.competencyKey || ''}
                onChange={(e) => onChangeFilter({ competencyKey: e.target.value })}
                aria-label="Filter by competency"
              >
                <option value="">{tx('All Competencies', 'كل الكفاءات')}</option>
                {competencies.map((c) => (
                  <option key={c.key} value={c.key}>
                    {c.name}
                  </option>
                ))}
              </select>
            </div>
          </div>
        </div>
      </div>

      {/* Batch Toolbar */}
      {canManage && (
        <div className="d-flex justify-content-between align-items-center flex-wrap gap-2 mb-3 p-2 bg-light border rounded">
          <div className="d-flex align-items-center gap-2">
            <label className="form-check-label d-flex align-items-center gap-2 small fw-semibold">
              <input
                type="checkbox"
                className="form-check-input mt-0"
                checked={allVisibleSelected}
                disabled={visibleSelectableIds.length === 0 || actionBusy}
                onChange={toggleSelectAllVisible}
              />
              <span>
                {tx(
                  `Select page (${validSelectedIds.length} selected)`,
                  `تحديد الصفحة (${validSelectedIds.length})`
                )}
              </span>
            </label>
          </div>

          <div className="d-flex gap-2 flex-wrap">
            <button
              type="button"
              className="btn btn-success btn-sm fw-semibold"
              disabled={selectedDraftIds.length === 0 || actionBusy}
              onClick={async () => {
                await onApproveQuestions(selectedDraftIds);
                setSelectedIds([]);
              }}
            >
              <i className="fa-solid fa-check-double me-1" aria-hidden="true"></i>
              {tx(`Approve Selected (${selectedDraftIds.length})`, `اعتماد المحدد (${selectedDraftIds.length})`)}
            </button>

            <button
              type="button"
              className="btn btn-outline-warning btn-sm fw-semibold text-dark"
              disabled={validSelectedIds.length === 0 || validSelectedIds.length > 10 || actionBusy}
              onClick={() =>
                setConfirmState({
                  type: 'regenerate',
                  ids: validSelectedIds,
                  title: tx('Regenerate Selected Questions?', 'إعادة توليد الأسئلة المحددة؟'),
                  message: tx(
                    `Replace ${validSelectedIds.length} selected question(s) using local Ollama? Replacement questions will be saved as DRAFT_AUTO for review.`,
                    `استبدال ${validSelectedIds.length} سؤال عبر Ollama؟ ستُحفظ الأسئلة الجديدة كمسودة DRAFT_AUTO.`
                  ),
                })
              }
            >
              <i className="fa-solid fa-rotate me-1" aria-hidden="true"></i>
              {tx(
                validSelectedIds.length > 10
                  ? 'Regenerate (max 10)'
                  : `Regenerate Selected (${validSelectedIds.length})`,
                `إعادة توليد المحدد (${validSelectedIds.length})`
              )}
            </button>

            <button
              type="button"
              className="btn btn-outline-success btn-sm fw-semibold"
              disabled={draftCount === 0 || actionBusy}
              onClick={() =>
                setConfirmState({
                  type: 'approveAll',
                  title: tx('Approve Entire Valid Draft Pool?', 'اعتماد جميع المسودات الصالحة؟'),
                  message: tx(
                    `This will validate and mark all ${draftCount} DRAFT_AUTO / DRAFT_AI question(s) as ADMIN_VERIFIED so students can receive them.`,
                    `سيتم التحقق من ${draftCount} مسودة واعتمادها كـ ADMIN_VERIFIED لتصبح متاحة للطلاب.`
                  ),
                })
              }
            >
              <i className="fa-solid fa-shield-check me-1" aria-hidden="true"></i>
              {tx(`Approve All Valid Drafts (${draftCount})`, `اعتماد كل المسودات (${draftCount})`)}
            </button>
          </div>
        </div>
      )}

      {/* Question List */}
      {loading ? (
        <div className="text-center py-4 text-muted small">
          <div className="spinner-border spinner-border-sm me-2" role="status" aria-hidden="true"></div>
          {tx('Loading question pool...', 'جارٍ تحميل بنك الأسئلة...')}
        </div>
      ) : questions.length === 0 ? (
        <div className="border rounded p-4 text-center text-muted bg-light">
          <i className="fa-solid fa-circle-question fs-3 mb-2 d-block opacity-50" aria-hidden="true"></i>
          <div className="fw-semibold">
            {tx('No questions match the current filters.', 'لا توجد أسئلة مطابقة للتصفية الحالية.')}
          </div>
          <div className="small mt-1">
            {tx(
              'Save the course configuration and click Generate Question Pool to create DRAFT_AUTO questions.',
              'احفظ إعدادات التقييم واضغط توليد بنك الأسئلة لإنشاء أسئلة للمراجعة.'
            )}
          </div>
        </div>
      ) : (
        <div>
          {questions.map((q) => (
            <QuestionCard
              key={q._id}
              question={q}
              competencies={competencies}
              canManage={canManage}
              selected={validSelectedIds.includes(String(q._id))}
              actionBusy={actionBusy}
              onToggleSelect={toggleSelect}
              onEdit={(item) => {
                setEditError('');
                setEditingQuestion(item);
              }}
              onApprove={async (ids) => {
                await onApproveQuestions(ids);
              }}
              onRegenerate={(ids) =>
                setConfirmState({
                  type: 'regenerate',
                  ids,
                  title: tx('Regenerate Question via Ollama?', 'إعادة توليد السؤال؟'),
                  message: tx(
                    'This archives the current question and generates a fresh DRAFT_AUTO replacement for review.',
                    'سيتم أرشفة السؤال الحالي وتوليد سؤال بديل كمسودة DRAFT_AUTO للمراجعة.'
                  ),
                })
              }
              onDelete={(item) =>
                setConfirmState({
                  type: 'delete',
                  question: item,
                  title: tx('Delete Invalid Question?', 'حذف السؤال؟'),
                  message: tx(
                    'This safely archives the selected question and removes it from future student attempts.',
                    'سيتم أرشفة السؤال وإزالته من اختبارات الطلاب القادمة.'
                  ),
                })
              }
              tx={tx}
            />
          ))}
        </div>
      )}

      {/* Pagination */}
      {pagination && pagination.total > 0 && (
        <div className="d-flex justify-content-between align-items-center flex-wrap gap-2 mt-3 pt-2 border-top">
          <div className="small text-muted">
            {tx(
              `Showing page ${pagination.page} of ${pagination.totalPages} (${pagination.total} total question(s))`,
              `صفحة ${pagination.page} من ${pagination.totalPages} (إجمالي ${pagination.total})`
            )}
          </div>
          <div className="btn-group btn-group-sm" role="group" aria-label="Pool pagination">
            <button
              type="button"
              className="btn btn-outline-secondary"
              disabled={pagination.page <= 1 || loading || actionBusy}
              onClick={() => onPageChange(pagination.page - 1)}
            >
              {tx('Previous', 'السابق')}
            </button>
            <button type="button" className="btn btn-outline-secondary disabled">
              {pagination.page} / {Math.max(1, pagination.totalPages)}
            </button>
            <button
              type="button"
              className="btn btn-outline-secondary"
              disabled={pagination.page >= pagination.totalPages || loading || actionBusy}
              onClick={() => onPageChange(pagination.page + 1)}
            >
              {tx('Next', 'التالي')}
            </button>
          </div>
        </div>
      )}

      {/* Edit Question Modal */}
      <QuestionEditModal
        isOpen={Boolean(editingQuestion)}
        question={editingQuestion}
        competencies={competencies}
        saving={actionBusy}
        error={editError}
        onClose={() => setEditingQuestion(null)}
        onSave={handleSaveEdit}
        tx={tx}
      />

      {/* Confirmation Modal */}
      <ConfirmModal
        isOpen={Boolean(confirmState)}
        onClose={() => setConfirmState(null)}
        onConfirm={handleConfirmAction}
        title={confirmState?.title || ''}
        message={confirmState?.message || ''}
        confirmTone={confirmState?.type === 'approveAll' ? 'success' : 'danger'}
        confirmText={
          confirmState?.type === 'delete'
            ? tx('Delete Question', 'حذف السؤال')
            : confirmState?.type === 'regenerate'
            ? tx('Regenerate', 'إعادة توليد')
            : tx('Approve All', 'اعتماد الكل')
        }
        loading={actionBusy}
      />
    </div>
  );
}
