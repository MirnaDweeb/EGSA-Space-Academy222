import { useEffect, useState } from 'react';
import Modal from '../common/Modal';
import StatusBadge from '../common/StatusBadge';

export const DIFFICULTY_OPTIONS = [
  { value: 'Easy', labelEn: 'Beginner (Easy)', labelAr: 'مبتدئ (سهل)' },
  { value: 'Medium', labelEn: 'Intermediate (Medium)', labelAr: 'متوسط' },
  { value: 'Hard', labelEn: 'Advanced (Hard)', labelAr: 'متقدم (صعب)' },
];

export function formatDifficultyLabel(diff, tx = (en) => en) {
  const norm = String(diff || '').trim().toLowerCase();
  if (norm === 'easy' || norm === 'beginner') return tx('Beginner', 'مبتدئ');
  if (norm === 'medium' || norm === 'intermediate') return tx('Intermediate', 'متوسط');
  if (norm === 'hard' || norm === 'advanced') return tx('Advanced', 'متقدم');
  return diff || '—';
}

export function normalizeDifficultyValue(diff) {
  const norm = String(diff || '').trim().toLowerCase();
  if (norm === 'beginner' || norm === 'easy') return 'Easy';
  if (norm === 'intermediate' || norm === 'medium') return 'Medium';
  if (norm === 'advanced' || norm === 'hard') return 'Hard';
  return 'Easy';
}

export function validateQuestionEditForm(form) {
  const prompt = String(form?.prompt || '').trim();
  if (prompt.length < 20 || prompt.length > 600) {
    return 'Question text must be between 20 and 600 characters.';
  }

  const explanation = String(form?.explanation || '').trim();
  if (explanation.length < 15 || explanation.length > 2000) {
    return 'Explanation must be between 15 and 2000 characters.';
  }

  if (!String(form?.competencyKey || '').trim()) {
    return 'Please select a target competency.';
  }

  const qType = form?.type || 'MCQ';
  if (qType === 'MCQ' || qType === 'MULTI_SELECT') {
    const cleanedOptions = (form.options || []).map((o) => String(o || '').trim()).filter(Boolean);
    if (qType === 'MCQ' && cleanedOptions.length !== 4) {
      return 'Single-choice MCQ questions require exactly 4 non-empty options.';
    }
    if (qType === 'MULTI_SELECT' && (cleanedOptions.length < 4 || cleanedOptions.length > 6)) {
      return 'Multi-select questions require 4 to 6 non-empty options.';
    }
    const lowerSet = new Set(cleanedOptions.map((o) => o.toLowerCase()));
    if (lowerSet.size !== cleanedOptions.length) {
      return 'Answer options must be distinct (no duplicate options).';
    }
    if (qType === 'MCQ') {
      const idx = Number(form.correctOptionIndex);
      if (!Number.isInteger(idx) || idx < 0 || idx >= cleanedOptions.length) {
        return 'Please select the single correct option.';
      }
    } else {
      const indices = Array.isArray(form.correctOptionIndices) ? form.correctOptionIndices : [];
      if (indices.length < 2) {
        return 'Multi-select questions require at least 2 correct options.';
      }
    }
  } else if (qType === 'TRUE_FALSE') {
    if (typeof form.correctBoolean !== 'boolean') {
      return 'Please select True or False as the correct answer.';
    }
  }

  return '';
}

function buildInitialQuestionForm(question) {
  if (!question) {
    return {
      type: 'MCQ',
      prompt: '',
      options: ['', '', '', ''],
      correctOptionIndex: 0,
      correctOptionIndices: [0, 1],
      correctBoolean: true,
      explanation: '',
      competencyKey: '',
      difficulty: 'Easy',
      topic: '',
      learningObjective: '',
      status: 'DRAFT_AUTO',
    };
  }
  const type = question.type || 'MCQ';
  const rawOptions = Array.isArray(question.options) ? [...question.options] : [];
  while (type === 'MCQ' && rawOptions.length < 4) rawOptions.push('');
  while (type === 'MULTI_SELECT' && rawOptions.length < 4) rawOptions.push('');

  return {
    type,
    prompt: question.prompt || '',
    options: rawOptions,
    correctOptionIndex: Number.isInteger(question.correctOptionIndex) ? question.correctOptionIndex : 0,
    correctOptionIndices: Array.isArray(question.correctOptionIndices)
      ? [...question.correctOptionIndices]
      : [],
    correctBoolean: typeof question.correctBoolean === 'boolean' ? question.correctBoolean : true,
    explanation: question.explanation || '',
    competencyKey: question.competencyKey || '',
    difficulty: normalizeDifficultyValue(question.difficulty),
    topic: question.topic || '',
    learningObjective: question.learningObjective || '',
    status: question.status || 'DRAFT_AUTO',
  };
}

export default function QuestionEditModal({
  isOpen = false,
  question = null,
  competencies = [],
  saving = false,
  error = '',
  onClose = () => {},
  onSave = () => {},
  tx = (en) => en,
}) {
  const [form, setForm] = useState(() => buildInitialQuestionForm(question));
  const [localError, setLocalError] = useState('');

  useEffect(() => {
    if (isOpen && question) {
      setForm(buildInitialQuestionForm(question));
      setLocalError('');
    }
  }, [isOpen, question]);

  if (!isOpen || !question) return null;

  const setOptionAt = (idx, value) => {
    setForm((prev) => {
      const next = [...prev.options];
      next[idx] = value;
      return { ...prev, options: next };
    });
  };

  const toggleMultiCorrect = (idx) => {
    setForm((prev) => {
      const exists = prev.correctOptionIndices.includes(idx);
      const next = exists
        ? prev.correctOptionIndices.filter((i) => i !== idx)
        : [...prev.correctOptionIndices, idx].sort((a, b) => a - b);
      return { ...prev, correctOptionIndices: next };
    });
  };

  const buildPayload = (targetStatus) => {
    const payload = {
      prompt: String(form.prompt || '').trim(),
      explanation: String(form.explanation || '').trim(),
      competencyKey: String(form.competencyKey || '').trim(),
      difficulty: form.difficulty,
      topic: String(form.topic || '').trim(),
      learningObjective: String(form.learningObjective || '').trim(),
    };
    if (form.type === 'MCQ') {
      payload.options = form.options.map((o) => String(o || '').trim());
      payload.correctOptionIndex = Number(form.correctOptionIndex);
    } else if (form.type === 'MULTI_SELECT') {
      payload.options = form.options.map((o) => String(o || '').trim()).filter(Boolean);
      payload.correctOptionIndices = form.correctOptionIndices;
    } else if (form.type === 'TRUE_FALSE') {
      payload.correctBoolean = Boolean(form.correctBoolean);
    }
    if (targetStatus) {
      payload.status = targetStatus;
    }
    return payload;
  };

  const handleSubmit = (targetStatus) => {
    const errMsg = validateQuestionEditForm(form);
    if (errMsg) {
      setLocalError(errMsg);
      return;
    }
    setLocalError('');
    onSave(question._id, buildPayload(targetStatus));
  };

  const activeError = localError || error;

  const footer = (
    <div className="d-flex justify-content-between align-items-center w-100 flex-wrap gap-2">
      <button type="button" className="btn btn-outline-secondary btn-sm" onClick={onClose} disabled={saving}>
        {tx('Cancel', 'إلغاء')}
      </button>
      <div className="d-flex gap-2 flex-wrap">
        <button
          type="button"
          className="btn btn-outline-primary btn-sm fw-semibold"
          disabled={saving}
          onClick={() => handleSubmit('DRAFT_AUTO')}
        >
          {saving ? tx('Saving...', 'جارٍ الحفظ...') : tx('Save Changes (Draft)', 'حفظ التعديلات كمسودة')}
        </button>
        <button
          type="button"
          className="btn btn-success btn-sm fw-semibold"
          disabled={saving}
          onClick={() => handleSubmit('ADMIN_VERIFIED')}
        >
          <i className="fa-solid fa-check me-1" aria-hidden="true"></i>
          {tx('Save & Verify (ADMIN_VERIFIED)', 'حفظ واعتماد')}
        </button>
      </div>
    </div>
  );

  return (
    <Modal
      isOpen={isOpen}
      onClose={saving ? () => {} : onClose}
      size="lg"
      title={tx('Edit Assessment Question', 'تعديل سؤال التقييم')}
      subtitle={
        <span className="d-inline-flex align-items-center gap-2">
          <span>{form.type}</span>
          <StatusBadge status={question.status} />
        </span>
      }
      footer={footer}
    >
      {activeError && (
        <div className="alert alert-danger py-2 px-3 small" role="alert">
          <i className="fa-solid fa-circle-exclamation me-2" aria-hidden="true"></i>
          {activeError}
        </div>
      )}

      <div className="row g-3">
        <div className="col-12">
          <label className="form-label fw-semibold small mb-1">
            {tx('Question Text *', 'نص السؤال *')}
          </label>
          <textarea
            className="form-control form-control-sm"
            rows={3}
            value={form.prompt}
            onChange={(e) => setForm((p) => ({ ...p, prompt: e.target.value }))}
            placeholder={tx('Minimum 20 characters...', '20 حرفاً على الأقل...')}
          />
          <div className="form-text">{String(form.prompt || '').trim().length}/600 chars</div>
        </div>

        <div className="col-md-6">
          <label className="form-label fw-semibold small mb-1">
            {tx('Target Competency *', 'الكفاءة المستهدفة *')}
          </label>
          <select
            className="form-select form-select-sm"
            value={form.competencyKey}
            onChange={(e) => setForm((p) => ({ ...p, competencyKey: e.target.value }))}
          >
            <option value="">{tx('Select competency...', 'اختر الكفاءة...')}</option>
            {competencies.map((c) => (
              <option key={c.key} value={c.key}>
                {c.name} ({c.key})
              </option>
            ))}
            {form.competencyKey &&
              !competencies.some((c) => c.key === form.competencyKey) && (
                <option value={form.competencyKey}>{form.competencyKey}</option>
              )}
          </select>
        </div>

        <div className="col-md-6">
          <label className="form-label fw-semibold small mb-1">
            {tx('Difficulty *', 'مستوى الصعوبة *')}
          </label>
          <select
            className="form-select form-select-sm"
            value={form.difficulty}
            onChange={(e) => setForm((p) => ({ ...p, difficulty: e.target.value }))}
          >
            {DIFFICULTY_OPTIONS.map((d) => (
              <option key={d.value} value={d.value}>
                {tx(d.labelEn, d.labelAr)}
              </option>
            ))}
          </select>
        </div>

        <div className="col-md-6">
          <label className="form-label fw-semibold small mb-1">{tx('Topic', 'الموضوع')}</label>
          <input
            type="text"
            className="form-control form-control-sm"
            value={form.topic}
            onChange={(e) => setForm((p) => ({ ...p, topic: e.target.value }))}
          />
        </div>

        <div className="col-md-6">
          <label className="form-label fw-semibold small mb-1">
            {tx('Learning Objective', 'هدف التعلم')}
          </label>
          <input
            type="text"
            className="form-control form-control-sm"
            value={form.learningObjective}
            onChange={(e) => setForm((p) => ({ ...p, learningObjective: e.target.value }))}
          />
        </div>

        {(form.type === 'MCQ' || form.type === 'MULTI_SELECT') && (
          <div className="col-12">
            <label className="form-label fw-semibold small mb-1">
              {form.type === 'MCQ'
                ? tx('Answer Options & Correct Answer (Select 1) *', 'خيارات الإجابة والإجابة الصحيحة *')
                : tx('Answer Options & Correct Answers (Select 2+) *', 'خيارات الإجابة والإجابات الصحيحة *')}
            </label>
            <div className="d-flex flex-column gap-2">
              {form.options.map((opt, idx) => {
                const isSelected =
                  form.type === 'MCQ'
                    ? Number(form.correctOptionIndex) === idx
                    : form.correctOptionIndices.includes(idx);

                return (
                  <div
                    key={idx}
                    className={`input-group input-group-sm ${
                      isSelected ? 'border border-success rounded' : ''
                    }`}
                  >
                    <span className="input-group-text bg-light">
                      {form.type === 'MCQ' ? (
                        <input
                          type="radio"
                          name="correctOptionRadio"
                          className="form-check-input mt-0"
                          checked={isSelected}
                          onChange={() => setForm((p) => ({ ...p, correctOptionIndex: idx }))}
                          aria-label={`Mark option ${idx + 1} as correct`}
                        />
                      ) : (
                        <input
                          type="checkbox"
                          className="form-check-input mt-0"
                          checked={isSelected}
                          onChange={() => toggleMultiCorrect(idx)}
                          aria-label={`Mark option ${idx + 1} as correct`}
                        />
                      )}
                    </span>
                    <span className="input-group-text fw-bold" style={{ minWidth: 34 }}>
                      {String.fromCharCode(65 + idx)}
                    </span>
                    <input
                      type="text"
                      className="form-control"
                      value={opt}
                      onChange={(e) => setOptionAt(idx, e.target.value)}
                      placeholder={tx(`Option ${String.fromCharCode(65 + idx)}`, `الخيار ${idx + 1}`)}
                    />
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {form.type === 'TRUE_FALSE' && (
          <div className="col-12">
            <label className="form-label fw-semibold small mb-1">
              {tx('Correct Answer *', 'الإجابة الصحيحة *')}
            </label>
            <div className="d-flex gap-3">
              <label className="form-check-label d-flex align-items-center gap-2">
                <input
                  type="radio"
                  name="tfCorrectRadio"
                  className="form-check-input"
                  checked={form.correctBoolean === true}
                  onChange={() => setForm((p) => ({ ...p, correctBoolean: true }))}
                />
                <span>{tx('True', 'صح')}</span>
              </label>
              <label className="form-check-label d-flex align-items-center gap-2">
                <input
                  type="radio"
                  name="tfCorrectRadio"
                  className="form-check-input"
                  checked={form.correctBoolean === false}
                  onChange={() => setForm((p) => ({ ...p, correctBoolean: false }))}
                />
                <span>{tx('False', 'خطأ')}</span>
              </label>
            </div>
          </div>
        )}

        <div className="col-12">
          <label className="form-label fw-semibold small mb-1">
            {tx('Explanation *', 'الشرح التوضيحي *')}
          </label>
          <textarea
            className="form-control form-control-sm"
            rows={3}
            value={form.explanation}
            onChange={(e) => setForm((p) => ({ ...p, explanation: e.target.value }))}
            placeholder={tx('Explain why the correct answer is right (min 15 chars)...', 'اشرح سبب صحة الإجابة...')}
          />
          <div className="form-text">{String(form.explanation || '').trim().length}/2000 chars</div>
        </div>
      </div>
    </Modal>
  );
}
