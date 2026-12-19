import { useCallback, useEffect, useMemo, useState } from 'react';
import { useParams } from 'react-router-dom';
import PageHeader from '../../components/common/PageHeader';
import StatCard from '../../components/common/StatCard';
import SearchBar from '../../components/common/SearchBar';
import FilterBar from '../../components/common/FilterBar';
import DataTable from '../../components/common/DataTable';
import StatusBadge from '../../components/common/StatusBadge';
import LoadingState from '../../components/common/LoadingState';
import ErrorState from '../../components/common/ErrorState';
import Modal from '../../components/common/Modal';
import ConfirmModal from '../../components/common/ConfirmModal';
import adminAiAssessmentService from '../../services/api/aiAssessmentService';
import { useAuth } from '../../hooks/useAuth';
import { ROLES } from '../../constants/roles';
import { PERMISSIONS } from '../../constants/permissions';
import { useI18n } from '../../../../shared/i18n/I18nContext.jsx';
import QuestionPoolManager from '../../components/aiAssessment/QuestionPoolManager';
import styles from './AiAssessmentReviewPage.module.css';

export function canPublishAssessment({
  profile,
  isDirty = false,
  canManage = false,
  saving = false,
  publishing = false,
  poolGenerationStatus = 'IDLE',
  poolSummary = null,
  draftValidationError = '',
  generationMode = 'PER_ATTEMPT',
}) {
  if (!canManage || saving || publishing) return false;
  if (!profile) return false;
  if (isDirty || Boolean(draftValidationError)) return false;

  if (generationMode === 'POOL') {
    if (poolGenerationStatus === 'QUEUED' || poolGenerationStatus === 'GENERATING') return false;
    if (!poolSummary || poolSummary.canAssembleValidSet !== true || poolSummary.poolReadiness !== 'READY') {
      return false;
    }
    return true;
  }

  return true;
}

export function validateBlueprintDraft(form) {
  if (!form) return 'Missing configuration form data.';
  if (!String(form.assessmentTopic || '').trim()) {
    return 'Assessment title is required.';
  }
  if (!Array.isArray(form.requiredCompetencies) || form.requiredCompetencies.length === 0) {
    return 'At least one required competency must be defined.';
  }
  for (const c of form.requiredCompetencies) {
    if (!String(c?.key || '').trim() || !String(c?.name || '').trim()) {
      return 'Every competency requires both a key and a name.';
    }
  }

  const topicConfigs = Array.isArray(form.topicConfigs) ? form.topicConfigs : [];
  const validTopics = topicConfigs.filter((t) => String(t?.topicName || '').trim());
  const allTopicObjectives = validTopics.flatMap((t) =>
    (t.learningObjectives || []).map((o) => String(o || '').trim()).filter(Boolean)
  );
  const flatObjectives = Array.isArray(form.learningObjectives)
    ? form.learningObjectives.map((o) => String(o || '').trim()).filter(Boolean)
    : [];

  if (validTopics.length === 0 && !String(form.topicsCoveredText || '').trim()) {
    return 'At least one assessment topic must be configured.';
  }
  for (const t of validTopics) {
    const tObjs = (t.learningObjectives || []).map((o) => String(o || '').trim()).filter(Boolean);
    if (tObjs.length === 0) {
      return `Topic "${t.topicName}" must include at least one learning objective.`;
    }
  }
  if (allTopicObjectives.length === 0 && flatObjectives.length === 0) {
    return 'At least one learning objective must be defined.';
  }

  const qCount = Number(form.questionCount);
  const timeMin = Number(form.timeLimitMinutes);
  const passBar = Number(form.passingThreshold);
  if (!Number.isInteger(qCount) || qCount < 5 || qCount > 25) {
    return 'Question count must be a whole number between 5 and 25.';
  }
  if (!Number.isInteger(timeMin) || timeMin < 5 || timeMin > 120) {
    return 'Duration must be a whole number between 5 and 120 minutes.';
  }
  if (!Number.isInteger(passBar) || passBar < 1 || passBar > 100) {
    return 'Passing threshold must be a whole number between 1 and 100.';
  }

  const td = form.typeDistribution || {};
  const dd = form.difficultyDistribution || {};
  const tdVals = [td.mcq, td.multiSelect, td.trueFalse, td.shortAnswer].map((v) => Number(v ?? 0));
  const ddVals = [
    dd.easy ?? dd.beginner ?? 0,
    dd.medium ?? dd.intermediate ?? 0,
    dd.hard ?? dd.advanced ?? 0,
  ].map((v) => Number(v ?? 0));
  if (tdVals.some((n) => !Number.isInteger(n) || n < 0)) {
    return 'Question type distribution counts must be non-negative whole numbers.';
  }
  if (Number(td.shortAnswer || 0) > 0) {
    return 'Only objective question types (MCQ, MULTI_SELECT, TRUE_FALSE) are supported for automated generation.';
  }
  if (ddVals.some((n) => !Number.isInteger(n) || n < 0)) {
    return 'Difficulty distribution counts must be non-negative whole numbers.';
  }

  const typeSum = tdVals.reduce((s, n) => s + n, 0);
  const diffSum = ddVals.reduce((s, n) => s + n, 0);
  if (typeSum !== qCount) {
    return `Question type distribution sum (${typeSum}) must equal question count (${qCount}).`;
  }
  if (diffSum !== qCount) {
    return `Difficulty distribution sum (${diffSum}) must equal question count (${qCount}).`;
  }
  const bands = form.readinessBands || {};
  const strong = Number(bands.stronglyPreparedMin);
  const prepared = Number(bands.preparedMin);
  const needs = Number(bands.needsImprovementMin);
  if (
    !Number.isInteger(strong) ||
    !Number.isInteger(prepared) ||
    !Number.isInteger(needs) ||
    strong > 100 ||
    needs < 1 ||
    strong <= prepared ||
    prepared <= needs
  ) {
    return 'Readiness bands must be whole percentages (1-100) satisfying Strongly Prepared > Prepared > Needs Improvement.';
  }
  return '';
}

function matchTopicCompetencyKeys(topicName, assignedObjectives, rawCompetencies, idx, totalTopics) {
  const validComps = (rawCompetencies || []).filter((c) => c && String(c.key || '').trim());
  if (validComps.length === 0) return [];
  if (totalTopics === 1) {
    return validComps.map((c) => String(c.key).trim());
  }
  if (validComps.length === totalTopics && validComps[idx]) {
    return [String(validComps[idx].key).trim()];
  }
  const stopwords = new Set([
    'basic',
    'basics',
    'introductory',
    'fundamentals',
    'fundamental',
    'concepts',
    'system',
    'systems',
    'space',
    'course',
    'engineering',
    'level',
  ]);
  const tokenize = (text) =>
    String(text || '')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((t) => t.length >= 3 && !stopwords.has(t));
  const topicTokens = new Set(tokenize(`${topicName} ${(assignedObjectives || []).join(' ')}`));
  if (topicTokens.size === 0) return [];
  const matches = validComps
    .map((c) => {
      const compTokens = tokenize(`${c.key} ${c.name} ${c.description || ''}`);
      const overlap = compTokens.filter((t) => topicTokens.has(t)).length;
      return { key: String(c.key).trim(), overlap };
    })
    .filter((m) => m.overlap >= 2)
    .sort((a, b) => b.overlap - a.overlap);
  return matches.length > 0 ? [matches[0].key] : [];
}

export function buildPositionalFallbackTopicConfigs(
  rawTopics = [],
  rawObjectives = [],
  rawCompetencies = [],
  fallbackTopicTitle = 'Core Assessment Topic'
) {
  const topics = Array.isArray(rawTopics) ? rawTopics.map((t) => String(t || '').trim()).filter(Boolean) : [];
  const objectives = Array.isArray(rawObjectives) ? rawObjectives.map((o) => String(o || '').trim()).filter(Boolean) : [];
  const competencies = Array.isArray(rawCompetencies) ? rawCompetencies : [];

  if (topics.length === 0 && objectives.length === 0) {
    return [];
  }
  if (topics.length === 0) {
    return [
      {
        topicName: fallbackTopicTitle || 'Core Assessment Topic',
        learningObjectives: [...objectives],
        competencyKeys: competencies.map((c) => String(c?.key || '').trim()).filter(Boolean),
      },
    ];
  }
  if (topics.length === 1) {
    return [
      {
        topicName: topics[0],
        learningObjectives: objectives.length > 0 ? [...objectives] : [''],
        competencyKeys: competencies.map((c) => String(c?.key || '').trim()).filter(Boolean),
      },
    ];
  }

  return topics.map((tName, idx) => {
    let assignedObjectives = [''];
    if (objectives.length >= topics.length) {
      const start = Math.floor((idx * objectives.length) / topics.length);
      const end = Math.floor(((idx + 1) * objectives.length) / topics.length);
      const slice = objectives.slice(start, end);
      assignedObjectives = slice.length > 0 ? slice : [''];
    } else if (idx < objectives.length) {
      assignedObjectives = [objectives[idx]];
    }
    return {
      topicName: tName,
      learningObjectives: assignedObjectives,
      competencyKeys: matchTopicCompetencyKeys(tName, assignedObjectives, competencies, idx, topics.length),
    };
  });
}

export function buildInitialDraftForm(detail) {
  const profile = detail?.profile || {};
  const blueprint = detail?.blueprint || {};
  const rawTopics = Array.isArray(profile.topicsCovered) ? profile.topicsCovered.filter(Boolean) : [];
  const rawObjectives = Array.isArray(profile.learningObjectives) ? profile.learningObjectives.filter(Boolean) : [];
  const rawCompetencies = Array.isArray(profile.requiredCompetencies) ? profile.requiredCompetencies : [];
  let topicConfigs = Array.isArray(profile.topicConfigs) && profile.topicConfigs.length > 0
    ? profile.topicConfigs.map((t) => ({
        topicName: t.topicName || '',
        learningObjectives: Array.isArray(t.learningObjectives) && t.learningObjectives.length > 0 ? [...t.learningObjectives] : [''],
        competencyKeys: Array.isArray(t.competencyKeys) ? [...t.competencyKeys] : [],
      }))
    : [];

  if (topicConfigs.length === 0 && (rawTopics.length > 0 || rawObjectives.length > 0)) {
    const primaryName = rawTopics[0] || blueprint.assessmentTopic || detail?.course?.title || 'Core Assessment Topic';
    topicConfigs = buildPositionalFallbackTopicConfigs(rawTopics, rawObjectives, rawCompetencies, primaryName);
  }
  if (topicConfigs.length === 0) {
    topicConfigs = [
      {
        topicName: blueprint.assessmentTopic || detail?.course?.title || 'Foundational Topic',
        learningObjectives: [''],
        competencyKeys: [],
      },
    ];
  }

  return {
    assessmentTopic: blueprint.assessmentTopic || detail?.course?.title || '',
    subtopicsText: Array.isArray(blueprint.subtopics) ? blueprint.subtopics.join(', ') : '',
    purpose: blueprint.purpose || '',
    instructions: blueprint.instructions || '',
    targetDifficulty: blueprint.targetDifficulty || '',
    targetPoolMultiplier: blueprint.poolGeneration?.poolMultiplier ?? 2,
    lowPoolThreshold: blueprint.lowPoolThreshold ?? '',
    competencyDistribution: Array.isArray(blueprint.competencyDistribution)
      ? blueprint.competencyDistribution.map((c) => ({
          competencyKey: c.competencyKey || '',
          count: Number(c.count ?? 0),
        }))
      : [],
    requiredCompetencies: (profile.requiredCompetencies || []).map((c) => ({
      key: c.key || '',
      name: c.name || '',
      description: c.description || '',
      weight: c.weight ?? 1,
      minimumMastery: c.minimumMastery ?? 60,
    })),
    topicConfigs,
    learningObjectives: [...rawObjectives],
    topicsCoveredText: rawTopics.join(', '),
    prerequisiteCourses: (profile.prerequisiteCourses || []).map((p) => ({
      course: String(p.course?._id || p.course || ''),
      relationType: p.relationType || 'RECOMMENDED',
      rationale: p.rationale || '',
      source: p.source || 'CATALOG',
    })),
    questionCount: blueprint.questionCount ?? 10,
    timeLimitMinutes: blueprint.timeLimitMinutes ?? 15,
    passingThreshold: blueprint.passingThreshold ?? 70,
    typeDistribution: {
      mcq: blueprint.typeDistribution?.mcq ?? 10,
      multiSelect: blueprint.typeDistribution?.multiSelect ?? 0,
      trueFalse: blueprint.typeDistribution?.trueFalse ?? 0,
      shortAnswer: 0,
    },
    difficultyDistribution: {
      easy: blueprint.difficultyDistribution?.easy ?? 4,
      medium: blueprint.difficultyDistribution?.medium ?? 4,
      hard: blueprint.difficultyDistribution?.hard ?? 2,
    },
    readinessBands: {
      stronglyPreparedMin: blueprint.readinessBands?.stronglyPreparedMin ?? 85,
      preparedMin: blueprint.readinessBands?.preparedMin ?? 70,
      needsImprovementMin: blueprint.readinessBands?.needsImprovementMin ?? 50,
    },
  };
}

export function PerAttemptMonitoringDashboard({
  canManage = false,
  generationMonitoring = null,
  latestSnapshot = null,
  snapshotHistory = [],
  reviewNotes = '',
  onChangeReviewNotes = () => {},
  fmtDateTime = (v) => (v ? new Date(v).toLocaleString() : '—'),
  tx = (en) => en,
}) {
  const stats = generationMonitoring?.stats || {};
  const recentAttemptJobs = Array.isArray(generationMonitoring?.recentAttemptJobs)
    ? generationMonitoring.recentAttemptJobs
    : [];
  const recentFailures = Array.isArray(generationMonitoring?.recentProviderFailures)
    ? generationMonitoring.recentProviderFailures
    : [];

  return (
    <div className={styles.sectionBox}>
      <div className={styles.sectionTitle}>
        <span>5. {tx('Per-Attempt Generation & Failure Monitoring', 'مراقبة التوليد التلقائي والأخطاء لكل محاولة')}</span>
        <span className="badge bg-primary-subtle text-primary border border-primary-subtle">
          {tx('Per-Attempt Dynamic Mode (Local Ollama)', 'توليد مخصص لكل محاولة (Ollama المحلي)')}
        </span>
      </div>

      <div className="small text-muted mb-3">
        {tx(
          'Students receive a newly generated, validated question set on each attempt using your published course topic, competencies, and distributions. No manual shared pool generation is required.',
          'يحصل كل طالب على مجموعة أسئلة جديدة ومعتمدة عند كل محاولة بناءً على الإعدادات المنشورة دون الحاجة لتوليد بنك أسئلة مسبقاً.'
        )}
      </div>

      {latestSnapshot && (
        <div className="d-flex flex-wrap align-items-center justify-content-between gap-2 p-2 rounded border bg-white mb-3">
          <div className="d-flex align-items-center gap-2 flex-wrap small">
            <span className="fw-semibold">{tx('Active Published Snapshot', 'النسخة المنشورة الحالية')}:</span>
            <span className="badge bg-success-subtle text-success border border-success-subtle">
              v{latestSnapshot.version} &middot; {latestSnapshot.generationMode || 'PER_ATTEMPT'}
            </span>
            {latestSnapshot.approvedAt && (
              <span className="text-muted">{fmtDateTime(latestSnapshot.approvedAt)}</span>
            )}
          </div>
          {snapshotHistory.length > 1 && (
            <div className="d-flex flex-wrap gap-1">
              {snapshotHistory.slice(0, 5).map((s) => (
                <span key={s.version} className="badge bg-light text-dark border">
                  v{s.version} ({s.publicationStatus})
                </span>
              ))}
            </div>
          )}
        </div>
      )}

      <div className="row g-2 mb-3">
        <div className="col-6 col-md-3">
          <div className="p-2 border rounded bg-light text-center">
            <div className="small text-muted">{tx('Total Student Jobs', 'إجمالي طلبات التوليد')}</div>
            <div className="fs-5 fw-bold text-dark">{stats.totalAttemptJobs ?? 0}</div>
          </div>
        </div>
        <div className="col-6 col-md-3">
          <div className="p-2 border rounded bg-success-subtle text-center">
            <div className="small text-success">{tx('Ready Sets', 'مجموعات جاهزة')}</div>
            <div className="fs-5 fw-bold text-success">{stats.readyCount ?? 0}</div>
          </div>
        </div>
        <div className="col-6 col-md-3">
          <div className="p-2 border rounded bg-danger-subtle text-center">
            <div className="small text-danger">{tx('Failed / Timeout', 'فشل / انتهاء الوقت')}</div>
            <div className="fs-5 fw-bold text-danger">
              {(stats.failedCount ?? 0) + (stats.timeoutCount ?? 0)}
            </div>
          </div>
        </div>
        <div className="col-6 col-md-3">
          <div className="p-2 border rounded bg-secondary-subtle text-center">
            <div className="small text-secondary">{tx('Avg Generation Time', 'متوسط زمن التوليد')}</div>
            <div className="fs-5 fw-bold text-dark">
              {stats.avgDurationMs ? `${(stats.avgDurationMs / 1000).toFixed(1)}s` : '—'}
            </div>
          </div>
        </div>
      </div>

      {recentAttemptJobs.length > 0 && (
        <div className="mb-3 p-2 border rounded bg-white">
          <div className="d-flex justify-content-between align-items-center mb-2">
            <strong className="small">{tx('Recent Student Generation Jobs', 'أحدث مهام التوليد للطلاب')}</strong>
            <span className="small text-muted">{recentAttemptJobs.length}</span>
          </div>
          <div className="table-responsive">
            <table className="table table-sm align-middle mb-0 small">
              <thead className="table-light">
                <tr>
                  <th>{tx('Job / Version', 'المهمة / الإصدار')}</th>
                  <th>{tx('Status', 'الحالة')}</th>
                  <th>{tx('Questions', 'الأسئلة')}</th>
                  <th>{tx('Duration', 'المدة')}</th>
                  <th>{tx('Error / Notice', 'الملاحظات')}</th>
                </tr>
              </thead>
              <tbody>
                {recentAttemptJobs.slice(0, 8).map((job) => (
                  <tr key={job._id || job.jobId}>
                    <td>
                      <div className="fw-semibold">v{job.snapshotVersion || '—'}</div>
                      <div className="text-muted" style={{ fontSize: '0.72rem' }}>{job.jobId}</div>
                    </td>
                    <td>
                      <StatusBadge status={job.status} />
                    </td>
                    <td>
                      {job.acceptedCount ?? 0}/{job.targetCount ?? 0}
                      {(job.rejectedCount || job.duplicateCount) ? (
                        <span className="text-muted ms-1">
                          ({job.rejectedCount ?? 0} rej, {job.duplicateCount ?? 0} dup)
                        </span>
                      ) : null}
                    </td>
                    <td className="text-muted">
                      {job.durationMs ? `${(job.durationMs / 1000).toFixed(1)}s` : '—'}
                    </td>
                    <td>
                      {job.lastError ? (
                        <span className="text-danger">{job.lastError}</span>
                      ) : (
                        <span className="text-muted">—</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {recentFailures.length > 0 && (
        <div className="alert alert-warning small mb-3">
          <strong className="d-block mb-1">
            {tx('Recent AI Provider Failures', 'أحدث إخفاقات مزود التوليد')}
          </strong>
          <ul className="mb-0 ps-3">
            {recentFailures.slice(0, 4).map((f, idx) => (
              <li key={idx}>
                <code>{f.errorCode || 'ERROR'}</code>: {f.errorMessage} ({fmtDateTime(f.createdAt)})
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="mt-2">
        <label className="form-label small fw-semibold mb-1">
          {tx('Publish Audit Notes (optional)', 'ملاحظات النشر التدقيقية (اختياري)')}
        </label>
        <textarea
          className="form-control form-control-sm"
          rows={2}
          maxLength={1000}
          disabled={!canManage}
          value={reviewNotes}
          onChange={(e) => onChangeReviewNotes(e.target.value)}
          placeholder={tx('Optional publish remarks...', 'ملاحظات اختيارية حول النشر...')}
        />
      </div>
    </div>
  );
}

export function AutomatedPoolDashboard({
  canManage = false,
  isDirty = false,
  saving = false,
  startingPoolJob = false,
  isPoolGenerating = false,
  draftValidationError = '',
  draftForm = {},
  poolGeneration = null,
  poolSummary = null,
  recentJobs = [],
  reviewNotes = '',
  onChangeReviewNotes = () => {},
  onGeneratePool = () => {},
  onOpenQuestionReview = () => {},
  fmtDateTime = (v) => (v ? new Date(v).toLocaleString() : '—'),
  tx = (en) => en,
}) {
  const acceptedPoolCount = poolSummary?.verifiedCount ?? poolSummary?.acceptedCount ?? 0;
  const draftPoolCount = poolSummary?.draftCount ?? 0;
  const totalPoolCount = poolSummary?.totalPoolCount ?? acceptedPoolCount + draftPoolCount;
  const fallbackTarget = (Number(draftForm?.questionCount) || 10) * (Number(draftForm?.targetPoolMultiplier) || 2);
  const lastGenerationDate = poolGeneration?.completedAt || poolGeneration?.startedAt || null;

  return (
    <div className={styles.sectionBox}>
      <div className={styles.sectionTitle}>
        <span>5. {tx('AI Question Pool Generation & Review (Ollama qwen2.5:3b)', 'توليد ومراجعة بنك الأسئلة (Ollama)')}</span>
        <div className="d-flex flex-wrap gap-2">
          {totalPoolCount > 0 && (
            <button
              type="button"
              className="btn btn-outline-primary btn-sm fw-semibold"
              onClick={onOpenQuestionReview}
            >
              <i className="fa-solid fa-list-check me-1" aria-hidden="true"></i>
              {tx(
                `Review Question Pool (${draftPoolCount} DRAFT_AUTO)`,
                `مراجعة بنك الأسئلة (${draftPoolCount} مسودة)`
              )}
            </button>
          )}
          {canManage && (
            <button
              type="button"
              className="btn btn-primary btn-sm fw-semibold"
              disabled={
                isDirty ||
                saving ||
                startingPoolJob ||
                isPoolGenerating ||
                Boolean(draftValidationError)
              }
              onClick={onGeneratePool}
            >
              <i className="fa-solid fa-wand-magic-sparkles me-1" aria-hidden="true"></i>
              {isPoolGenerating
                ? tx('Generating & Validating...', 'جارٍ التوليد والتحقق...')
                : poolGeneration?.status === 'FAILED'
                ? tx('Retry Pool Generation', 'إعادة محاولة التوليد')
                : tx('Generate Question Pool', 'توليد بنك الأسئلة')}
            </button>
          )}
        </div>
      </div>

      <div className="small text-muted mb-3">
        {tx(
          'Questions generated by local Ollama are schema-checked, deduplicated, aligned with your configured topics and competencies, and saved as DRAFT_AUTO. Review, edit, or approve valid DRAFT_AUTO questions to ADMIN_VERIFIED before publishing to students.',
          'يتم توليد الأسئلة عبر Ollama والتحقق من بنيتها وعدم تكرارها وحفظها كمسودة (DRAFT_AUTO). يجب مراجعة الأسئلة واعتمادها (ADMIN_VERIFIED) قبل إتاحتها للطلاب.'
        )}
      </div>

      {/* Generation Status & Readiness Banner */}
      <div className="d-flex flex-wrap align-items-center justify-content-between gap-2 p-2 rounded border bg-white mb-3">
        <div className="d-flex align-items-center gap-2 flex-wrap">
          <span className="small fw-semibold">{tx('Generation Status', 'حالة التوليد')}:</span>
          <span
            className={`badge ${
              poolGeneration?.status === 'READY'
                ? 'bg-success-subtle text-success'
                : poolGeneration?.status === 'FAILED'
                ? 'bg-danger-subtle text-danger'
                : isPoolGenerating
                ? 'bg-info-subtle text-dark'
                : 'bg-secondary-subtle text-secondary'
            }`}
          >
            {poolGeneration?.status || 'IDLE'}
          </span>
          {lastGenerationDate && (
            <span className="small text-muted">
              {tx('Last Generated', 'آخر توليد')}: {fmtDateTime(lastGenerationDate)}
            </span>
          )}
        </div>
        <div className="d-flex align-items-center gap-2 flex-wrap">
          <span className="small fw-semibold">{tx('Student Pool Readiness', 'جاهزية بنك الطلاب')}:</span>
          <span
            className={`badge ${
              poolSummary?.poolReadiness === 'READY' && poolSummary?.canAssembleValidSet
                ? 'bg-success'
                : 'bg-warning text-dark'
            }`}
          >
            {poolSummary?.poolReadiness === 'READY' && poolSummary?.canAssembleValidSet
              ? tx('READY TO PUBLISH', 'جاهز للنشر')
              : tx('NEEDS VERIFIED QUESTIONS', 'بانتظار اعتماد الأسئلة')}
          </span>
          <span className="small text-muted">
            ({acceptedPoolCount} / {poolSummary?.targetPoolSize ?? fallbackTarget} {tx('ADMIN_VERIFIED', 'معتمد')})
          </span>
        </div>
      </div>

      {/* Pool Metrics Grid */}
      <div className="row g-2 mb-3">
        <div className="col-6 col-md-3">
          <div className="p-2 border rounded bg-light text-center">
            <div className="small text-muted">{tx('Total Generated', 'إجمالي المولد')}</div>
            <div className="fs-5 fw-bold text-dark">{poolGeneration?.totalGenerated ?? totalPoolCount}</div>
          </div>
        </div>
        <div className="col-6 col-md-3">
          <div className="p-2 border rounded bg-warning-subtle text-center">
            <div className="small text-dark">{tx('DRAFT_AUTO (Pending Review)', 'مسودة للمراجعة')}</div>
            <div className="fs-5 fw-bold text-warning-emphasis">{draftPoolCount}</div>
          </div>
        </div>
        <div className="col-6 col-md-3">
          <div className="p-2 border rounded bg-success-subtle text-center">
            <div className="small text-success">{tx('ADMIN_VERIFIED (Reviewed)', 'مراجَع إدارياً')}</div>
            <div className="fs-5 fw-bold text-success">{acceptedPoolCount}</div>
          </div>
        </div>
        <div className="col-6 col-md-3">
          <div className="p-2 border rounded bg-secondary-subtle text-center">
            <div className="small text-secondary">{tx('Rejected / Duplicates', 'مرفوض / مكرر')}</div>
            <div className="fs-5 fw-bold text-secondary">
              {(poolGeneration?.rejectedCount ?? 0) + (poolGeneration?.duplicateCount ?? 0)}
            </div>
          </div>
        </div>
      </div>

      {/* Recent Generation Jobs */}
      {Array.isArray(recentJobs) && recentJobs.length > 0 && (
        <div className="mb-3 p-2 border rounded bg-white">
          <div className="d-flex justify-content-between align-items-center mb-2">
            <strong className="small">{tx('Recent Generation Jobs', 'سجل مهام التوليد')}</strong>
            <span className="small text-muted">{recentJobs.length} {tx('recent', 'أحدث')}</span>
          </div>
          <div className="table-responsive">
            <table className="table table-sm align-middle mb-0 small">
              <thead className="table-light">
                <tr>
                  <th>{tx('Job / Trigger', 'المهمة')}</th>
                  <th>{tx('Status', 'الحالة')}</th>
                  <th>{tx('Counts', 'الإحصائيات')}</th>
                  <th>{tx('Updated', 'التاريخ')}</th>
                  <th>{tx('Action / Error', 'الإجراء / الخطأ')}</th>
                </tr>
              </thead>
              <tbody>
                {recentJobs.slice(0, 5).map((job) => (
                  <tr key={job._id || job.jobId}>
                    <td>
                      <div className="fw-semibold">{job.trigger || 'MANUAL'}</div>
                      <div className="text-muted" style={{ fontSize: '0.72rem' }}>{job.jobId}</div>
                    </td>
                    <td>
                      <StatusBadge status={job.status} />
                    </td>
                    <td>
                      +{job.acceptedCount ?? 0} / {job.targetCount ?? 0}
                      {(job.rejectedCount || job.duplicateCount) ? (
                        <span className="text-muted ms-1">
                          ({job.rejectedCount ?? 0} rej, {job.duplicateCount ?? 0} dup)
                        </span>
                      ) : null}
                    </td>
                    <td className="text-muted">{fmtDateTime(job.completedAt || job.startedAt || job.createdAt)}</td>
                    <td>
                      {job.status === 'FAILED' && canManage ? (
                        <div className="d-flex align-items-center gap-2 flex-wrap">
                          <button
                            type="button"
                            className="btn btn-outline-danger btn-sm py-0 px-2"
                            disabled={isDirty || saving || startingPoolJob || isPoolGenerating}
                            onClick={onGeneratePool}
                          >
                            {tx('Retry', 'إعادة')}
                          </button>
                          {job.lastError && <span className="text-danger">{job.lastError}</span>}
                        </div>
                      ) : job.lastError ? (
                        <span className="text-warning-emphasis">{job.lastError}</span>
                      ) : (
                        <span className="text-muted">—</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Distribution Breakdown: Topic, Difficulty & Type */}
      <div className="row g-2 small mb-2">
        <div className="col-md-6">
          <div className="p-2 border rounded bg-white h-100">
            <strong className="d-block mb-1">{tx('Distribution by Topic', 'التوزيع حسب الموضوع')}</strong>
            {Object.keys(poolSummary?.byTopic || {}).length === 0 ? (
              <span className="text-muted">{tx('No accepted questions yet.', 'لا توجد أسئلة مقبولة بعد.')}</span>
            ) : (
              <div className="d-flex flex-wrap gap-1">
                {Object.entries(poolSummary.byTopic).map(([topicName, cnt]) => (
                  <span key={topicName} className="badge bg-light text-dark border">
                    {topicName}: {typeof cnt === 'number' ? cnt : (cnt?.approved ?? 0)}
                  </span>
                ))}
              </div>
            )}
          </div>
        </div>
        <div className="col-md-6">
          <div className="p-2 border rounded bg-white h-100">
            <strong className="d-block mb-1">{tx('Distribution by Difficulty', 'التوزيع حسب الصعوبة')}</strong>
            <div className="d-flex flex-wrap gap-1 mb-2">
              <span className="badge bg-light text-dark border">
                Beginner: {poolSummary?.byDifficultyDisplay?.Beginner?.approved ?? poolSummary?.byDifficulty?.Easy?.approved ?? 0}
              </span>
              <span className="badge bg-light text-dark border">
                Intermediate: {poolSummary?.byDifficultyDisplay?.Intermediate?.approved ?? poolSummary?.byDifficulty?.Medium?.approved ?? 0}
              </span>
              <span className="badge bg-light text-dark border">
                Advanced: {poolSummary?.byDifficultyDisplay?.Advanced?.approved ?? poolSummary?.byDifficulty?.Hard?.approved ?? 0}
              </span>
            </div>
            <strong className="d-block mb-1">{tx('Distribution by Type', 'التوزيع حسب النوع')}</strong>
            <div className="d-flex flex-wrap gap-1">
              <span className="badge bg-light text-dark border">MCQ: {poolSummary?.byType?.MCQ?.approved ?? 0}</span>
              <span className="badge bg-light text-dark border">MULTI_SELECT: {poolSummary?.byType?.MULTI_SELECT?.approved ?? 0}</span>
              <span className="badge bg-light text-dark border">TRUE_FALSE: {poolSummary?.byType?.TRUE_FALSE?.approved ?? 0}</span>
            </div>
          </div>
        </div>
      </div>

      {/* Generation Errors */}
      {(poolGeneration?.lastError || (poolGeneration?.generationErrors || []).length > 0) && (
        <div className="alert alert-warning small mt-2 mb-0">
          <strong className="d-block mb-1">
            {tx('Automated Generation Notices / Errors (Accepted questions preserved)', 'ملاحظات / أخطاء التوليد التلقائي (تم الاحتفاظ بالأسئلة المقبولة)')}
          </strong>
          {poolGeneration?.lastError && <div className="mb-1">{poolGeneration.lastError}</div>}
          {(poolGeneration?.generationErrors || []).length > 0 && (
            <ul className="mb-0 ps-3">
              {poolGeneration.generationErrors.slice(-4).map((errMsg, idx) => (
                <li key={idx}>{errMsg}</li>
              ))}
            </ul>
          )}
        </div>
      )}

      <div className="mt-3">
        <label className="form-label small fw-semibold mb-1">
          {tx('Publish Audit Notes (optional)', 'ملاحظات النشر التدقيقية (اختياري)')}
        </label>
        <textarea
          className="form-control form-control-sm"
          rows={2}
          maxLength={1000}
          disabled={!canManage}
          value={reviewNotes}
          onChange={(e) => onChangeReviewNotes(e.target.value)}
          placeholder={tx('Optional publish remarks...', 'ملاحظات اختيارية حول النشر...')}
        />
      </div>
    </div>
  );
}

export default function AiAssessmentReviewPage({ initialModalState = null } = {}) {
  const { division } = useParams();
  const { user } = useAuth();
  const { tx, fmtDateTime } = useI18n();

  const scopeDivision = division || (user?.role === ROLES.SUPER_ADMIN ? 'all' : user?.division);
  const canManage =
    user?.role === ROLES.SUPER_ADMIN ||
    (Array.isArray(user?.permissions) && user.permissions.includes(PERMISSIONS.ASSESSMENTS_MANAGE));

  const [rows, setRows] = useState(initialModalState?.rows ?? []);
  const [analytics, setAnalytics] = useState(initialModalState?.analytics ?? null);
  const [loading, setLoading] = useState(!initialModalState);
  const [error, setError] = useState('');

  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [reviewOnlyFilter, setReviewOnlyFilter] = useState('');

  // Active configuration modal state
  const [selectedCourseId, setSelectedCourseId] = useState(initialModalState?.selectedCourseId ?? null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState('');
  const [detail, setDetail] = useState(initialModalState?.detail ?? null);
  const [draftForm, setDraftForm] = useState(initialModalState?.draftForm ?? null);
  const [isDirty, setIsDirty] = useState(false);

  const [reviewNotes, setReviewNotes] = useState(initialModalState?.reviewNotes ?? '');
  const [actionError, setActionError] = useState('');
  const [actionSuccess, setActionSuccess] = useState('');
  const [saving, setSaving] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [confirmPublishOpen, setConfirmPublishOpen] = useState(false);

  // Automated Ollama pool generation dashboard & question pool review state
  const [activeModalTab, setActiveModalTab] = useState(initialModalState?.activeModalTab ?? 'config');
  const [poolGeneration, setPoolGeneration] = useState(initialModalState?.poolGeneration ?? null);
  const [poolSummary, setPoolSummary] = useState(initialModalState?.poolSummary ?? null);
  const [recentJobs, setRecentJobs] = useState(initialModalState?.recentJobs ?? []);
  const [startingPoolJob, setStartingPoolJob] = useState(false);

  const [poolQuestions, setPoolQuestions] = useState(initialModalState?.poolQuestions ?? []);
  const [poolPagination, setPoolPagination] = useState(
    initialModalState?.poolPagination ?? { page: 1, limit: 10, total: 0, totalPages: 1 }
  );
  const [poolFilters, setPoolFilters] = useState(
    initialModalState?.poolFilters ?? { status: '', difficulty: '', competencyKey: '', search: '' }
  );
  const [poolLoading, setPoolLoading] = useState(false);
  const [poolActionBusy, setPoolActionBusy] = useState(false);
  const [poolFeedback, setPoolFeedback] = useState(null);

  const loadData = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [bpList, analyticsData] = await Promise.all([
        adminAiAssessmentService.listBlueprints(scopeDivision),
        adminAiAssessmentService.getAnalytics(scopeDivision).catch(() => null),
      ]);
      setRows(bpList || []);
      setAnalytics(analyticsData || null);
    } catch (err) {
      setError(err.message || tx('Failed to load AI assessment configurations.', 'تعذر تحميل إعدادات التقييم الذكي.'));
    } finally {
      setLoading(false);
    }
  }, [scopeDivision, tx]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const loadPoolQuestions = useCallback(
    async (courseId, pageOverride = 1, filtersOverride = null) => {
      if (!courseId) return null;
      const activeFilters = filtersOverride || poolFilters;
      setPoolLoading(true);
      try {
        const params = { page: pageOverride, limit: 10 };
        if (activeFilters.status) params.status = activeFilters.status;
        if (activeFilters.difficulty) params.difficulty = activeFilters.difficulty;
        if (activeFilters.competencyKey) params.competencyKey = activeFilters.competencyKey;
        if (activeFilters.search?.trim()) params.search = activeFilters.search.trim();

        const res = await adminAiAssessmentService.listPoolQuestions(courseId, params, scopeDivision);
        setPoolQuestions(res?.questions || []);
        setPoolPagination(res?.pagination || { page: pageOverride, limit: 10, total: 0, totalPages: 1 });
        if (res?.poolSummary) setPoolSummary(res.poolSummary);
        return res;
      } catch (err) {
        setPoolFeedback({
          type: 'error',
          message: err?.response?.data?.message || err?.message || tx('Failed to load pool questions.', 'تعذر تحميل بنك الأسئلة.'),
        });
        return null;
      } finally {
        setPoolLoading(false);
      }
    },
    [scopeDivision, poolFilters, tx]
  );

  const refreshPoolAndDetail = useCallback(
    async (courseId) => {
      const [refreshed, poolStatusData] = await Promise.all([
        adminAiAssessmentService.getBlueprintDetail(courseId, scopeDivision),
        adminAiAssessmentService.getPoolStatus(courseId, scopeDivision).catch(() => null),
      ]);
      setDetail(refreshed);
      setPoolGeneration(poolStatusData?.poolGeneration || refreshed?.blueprint?.poolGeneration || { status: 'IDLE' });
      setPoolSummary(poolStatusData?.poolSummary || refreshed?.poolSummary || null);
      setRecentJobs(poolStatusData?.recentJobs || []);
      return refreshed;
    },
    [scopeDivision]
  );

  // Poll pool generation status automatically while QUEUED or GENERATING
  useEffect(() => {
    const st = poolGeneration?.status;
    if (!selectedCourseId || (st !== 'QUEUED' && st !== 'GENERATING')) return undefined;
    const timer = setInterval(async () => {
      try {
        const statusData = await adminAiAssessmentService.getPoolStatus(selectedCourseId, scopeDivision);
        setPoolGeneration(statusData?.poolGeneration || { status: 'IDLE' });
        setPoolSummary(statusData?.poolSummary || null);
        if (statusData?.recentJobs) setRecentJobs(statusData.recentJobs);
        if (statusData?.poolGeneration?.status === 'READY' || statusData?.poolGeneration?.status === 'FAILED') {
          await Promise.all([
            refreshPoolAndDetail(selectedCourseId),
            loadPoolQuestions(selectedCourseId, 1),
          ]);
          loadData();
        }
      } catch {
        // Retry next tick
      }
    }, 2500);
    return () => clearInterval(timer);
  }, [selectedCourseId, poolGeneration?.status, scopeDivision, refreshPoolAndDetail, loadPoolQuestions, loadData]);

  const openReviewModal = async (courseId) => {
    setSelectedCourseId(courseId);
    setActiveModalTab('config');
    setDetailLoading(true);
    setDetailError('');
    setActionError('');
    setActionSuccess('');
    setPoolFeedback(null);
    setIsDirty(false);
    const emptyFilters = { status: '', difficulty: '', competencyKey: '', search: '' };
    setPoolFilters(emptyFilters);
    try {
      const [data, poolStatusData] = await Promise.all([
        adminAiAssessmentService.getBlueprintDetail(courseId, scopeDivision),
        adminAiAssessmentService.getPoolStatus(courseId, scopeDivision).catch(() => null),
      ]);
      setDetail(data);
      setPoolGeneration(poolStatusData?.poolGeneration || data?.blueprint?.poolGeneration || { status: 'IDLE' });
      setPoolSummary(poolStatusData?.poolSummary || data?.poolSummary || null);
      setRecentJobs(poolStatusData?.recentJobs || []);
      setDraftForm(buildInitialDraftForm(data));
      setReviewNotes(data?.profile?.reviewNotes || '');
      loadPoolQuestions(courseId, 1, emptyFilters);
    } catch (err) {
      setDetailError(err.message || tx('Failed to load assessment configuration.', 'تعذر تحميل تفاصيل التقييم.'));
    } finally {
      setDetailLoading(false);
    }
  };

  const closeModal = () => {
    setSelectedCourseId(null);
    setActiveModalTab('config');
    setDetail(null);
    setDraftForm(null);
    setPoolGeneration(null);
    setPoolSummary(null);
    setRecentJobs([]);
    setPoolQuestions([]);
    setPoolFeedback(null);
    setConfirmPublishOpen(false);
  };

  const handleSaveDraft = async () => {
    if (!canManage || !selectedCourseId || !draftForm) return;
    setActionError('');
    setActionSuccess('');
    const validationMsg = validateBlueprintDraft(draftForm);
    if (validationMsg) {
      setActionError(validationMsg);
      return;
    }

    setSaving(true);
    try {
      const cleanTopics = (draftForm.topicConfigs || [])
        .filter((tc) => String(tc?.topicName || '').trim())
        .map((tc) => ({
          topicName: String(tc.topicName).trim(),
          learningObjectives: (tc.learningObjectives || []).map((o) => String(o || '').trim()).filter(Boolean),
          competencyKeys: (tc.competencyKeys || []).filter(Boolean),
        }));
      const derivedTopics = cleanTopics.map((t) => t.topicName);
      const derivedObjectives = Array.from(new Set(cleanTopics.flatMap((t) => t.learningObjectives)));

      const payload = {
        profile: {
          requiredCompetencies: draftForm.requiredCompetencies.map((c) => ({
            key: String(c.key).trim(),
            name: String(c.name).trim(),
            description: String(c.description || '').trim(),
            weight: Number(c.weight) || 1,
            minimumMastery: Number(c.minimumMastery) || 60,
          })),
          topicConfigs: cleanTopics,
          topicsCovered:
            derivedTopics.length > 0
              ? derivedTopics
              : String(draftForm.topicsCoveredText || '')
                  .split(',')
                  .map((t) => t.trim())
                  .filter(Boolean),
          learningObjectives:
            derivedObjectives.length > 0
              ? derivedObjectives
              : draftForm.learningObjectives.map((o) => String(o || '').trim()).filter(Boolean),
          prerequisiteCourses: draftForm.prerequisiteCourses
            .filter((p) => p.course)
            .map((p) => ({
              course: p.course,
              relationType: p.relationType || 'RECOMMENDED',
              rationale: String(p.rationale || '').trim(),
            })),
        },
        blueprint: {
          assessmentTopic: String(draftForm.assessmentTopic || '').trim(),
          subtopics: String(draftForm.subtopicsText || '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
          purpose: String(draftForm.purpose || '').trim(),
          instructions: String(draftForm.instructions || '').trim(),
          targetDifficulty: draftForm.targetDifficulty || '',
          targetPoolMultiplier: Number(draftForm.targetPoolMultiplier) || 2,
          lowPoolThreshold:
            draftForm.lowPoolThreshold !== '' && draftForm.lowPoolThreshold != null
              ? Number(draftForm.lowPoolThreshold)
              : null,
          competencyDistribution: (draftForm.competencyDistribution || []).filter((c) => c.competencyKey),
          questionCount: Number(draftForm.questionCount),
          timeLimitMinutes: Number(draftForm.timeLimitMinutes),
          passingThreshold: Number(draftForm.passingThreshold),
          typeDistribution: {
            mcq: Number(draftForm.typeDistribution.mcq) || 0,
            multiSelect: Number(draftForm.typeDistribution.multiSelect) || 0,
            trueFalse: Number(draftForm.typeDistribution.trueFalse) || 0,
            shortAnswer: 0,
          },
          difficultyDistribution: {
            easy: Number(draftForm.difficultyDistribution.easy) || 0,
            medium: Number(draftForm.difficultyDistribution.medium) || 0,
            hard: Number(draftForm.difficultyDistribution.hard) || 0,
          },
          readinessBands: {
            stronglyPreparedMin: Number(draftForm.readinessBands.stronglyPreparedMin),
            preparedMin: Number(draftForm.readinessBands.preparedMin),
            needsImprovementMin: Number(draftForm.readinessBands.needsImprovementMin),
          },
        },
      };

      await adminAiAssessmentService.saveDraftBlueprint(selectedCourseId, payload, scopeDivision);
      const refreshed = await refreshPoolAndDetail(selectedCourseId);
      setDraftForm(buildInitialDraftForm(refreshed));
      setIsDirty(false);
      setActionSuccess(
        tx(
          'Configuration saved permanently. Click "Publish Assessment" when ready to make this configuration live for students.',
          'تم حفظ الإعدادات بشكل دائم. اضغط "نشر التقييم" عند الجاهزية لإتاحته للطلاب.'
        )
      );
      loadData();
    } catch (err) {
      setActionError(err.message || tx('Failed to save assessment configuration.', 'تعذر حفظ الإعدادات.'));
    } finally {
      setSaving(false);
    }
  };

  const handleGeneratePool = async () => {
    if (!canManage || !selectedCourseId || isDirty || startingPoolJob || isPoolGenerating) return;
    setStartingPoolJob(true);
    setActionError('');
    setActionSuccess('');
    try {
      const res = await adminAiAssessmentService.generatePool(
        selectedCourseId,
        { targetMultiplier: Number(draftForm?.targetPoolMultiplier) || 2, batchSize: 4, maxBatches: 10 },
        scopeDivision
      );
      setPoolGeneration(res?.poolGeneration || { status: res?.status || 'QUEUED' });
      await Promise.all([refreshPoolAndDetail(selectedCourseId), loadPoolQuestions(selectedCourseId, 1)]);
      setActionSuccess(
        tx(
          'Question pool generation queued via Ollama (qwen2.5:3b). Generated questions will appear as DRAFT_AUTO for your review.',
          'تمت جدولة توليد بنك الأسئلة عبر Ollama. ستظهر الأسئلة الجديدة كـ DRAFT_AUTO للمراجعة والاعتماد.'
        )
      );
    } catch (err) {
      setActionError(err.message || tx('Failed to start question pool generation.', 'تعذر بدء توليد بنك الأسئلة.'));
    } finally {
      setStartingPoolJob(false);
    }
  };

  const handlePoolFilterChange = (patch) => {
    const nextFilters = { ...poolFilters, ...patch };
    setPoolFilters(nextFilters);
    if (selectedCourseId) {
      loadPoolQuestions(selectedCourseId, 1, nextFilters);
    }
  };

  const handlePoolPageChange = (nextPage) => {
    if (selectedCourseId) {
      loadPoolQuestions(selectedCourseId, nextPage, poolFilters);
    }
  };

  const handlePoolEditSave = async (questionId, payload) => {
    if (!selectedCourseId) return;
    setPoolActionBusy(true);
    setPoolFeedback(null);
    try {
      const res = await adminAiAssessmentService.updatePoolQuestion(selectedCourseId, questionId, payload, scopeDivision);
      if (res?.poolSummary) setPoolSummary(res.poolSummary);
      await Promise.all([
        loadPoolQuestions(selectedCourseId, poolPagination.page, poolFilters),
        refreshPoolAndDetail(selectedCourseId),
      ]);
      const savedStatus = res?.question?.status || payload?.status || '';
      setPoolFeedback({
        type: 'success',
        message: res?.blueprintInvalidated
          ? tx(
              `Question saved (${savedStatus}). Previous published snapshot was invalidated — re-verify any draft edits and click Publish Assessment to update students.`,
              `تم حفظ السؤال (${savedStatus}). تم إيقاف النسخة المنشورة السابقة — يرجى التأكد من الاعتماد وإعادة الضغط على نشر التقييم.`
            )
          : tx(
              `Question updated and saved (${savedStatus || 'updated'}).`,
              `تم تحديث السؤال وحفظه بنجاح (${savedStatus || 'محدّث'}).`
            ),
      });
    } finally {
      setPoolActionBusy(false);
    }
  };

  const handlePoolDeleteQuestion = async (questionId) => {
    if (!selectedCourseId) return;
    setPoolActionBusy(true);
    setPoolFeedback(null);
    try {
      const res = await adminAiAssessmentService.deletePoolQuestion(
        selectedCourseId,
        questionId,
        { reason: 'Removed by admin during question pool review' },
        scopeDivision
      );
      if (res?.poolSummary) setPoolSummary(res.poolSummary);
      await Promise.all([
        loadPoolQuestions(selectedCourseId, poolPagination.page, poolFilters),
        refreshPoolAndDetail(selectedCourseId),
      ]);
      setPoolFeedback({
        type: 'success',
        message: tx('Question archived safely.', 'تم حذف/أرشفة السؤال بنجاح.'),
      });
    } catch (err) {
      setPoolFeedback({
        type: 'error',
        message: err?.response?.data?.message || err?.message || tx('Failed to delete question.', 'تعذر حذف السؤال.'),
      });
    } finally {
      setPoolActionBusy(false);
    }
  };

  const handlePoolApproveQuestions = async (questionIds) => {
    if (!selectedCourseId || !Array.isArray(questionIds) || questionIds.length === 0) return;
    setPoolActionBusy(true);
    setPoolFeedback(null);
    try {
      const res = await adminAiAssessmentService.approvePoolQuestions(
        selectedCourseId,
        { questionIds },
        scopeDivision
      );
      if (res?.poolSummary) setPoolSummary(res.poolSummary);
      await Promise.all([
        loadPoolQuestions(selectedCourseId, poolPagination.page, poolFilters),
        refreshPoolAndDetail(selectedCourseId),
      ]);
      const failedItems = Array.isArray(res?.failed) ? res.failed : [];
      const failDetails = failedItems
        .slice(0, 3)
        .map((f) => f?.message || f?.reason || f?.code || 'Validation failed')
        .join('; ');
      const failNote =
        failedItems.length > 0
          ? ` (${failedItems.length} failed validation: ${failDetails}${failedItems.length > 3 ? '; ...' : ''})`
          : '';
      setPoolFeedback({
        type: (res?.approvedCount ?? 0) > 0 && failedItems.length === 0 ? 'success' : 'error',
        message: tx(
          `Approved ${res?.approvedCount ?? 0} question(s) to ADMIN_VERIFIED.${failNote}`,
          `تم اعتماد ${res?.approvedCount ?? 0} سؤال إلى ADMIN_VERIFIED.${failNote}`
        ),
      });
    } catch (err) {
      setPoolFeedback({
        type: 'error',
        message: err?.response?.data?.message || err?.message || tx('Failed to approve questions.', 'تعذر اعتماد الأسئلة.'),
      });
    } finally {
      setPoolActionBusy(false);
    }
  };

  const handlePoolApproveAllDrafts = async () => {
    if (!selectedCourseId) return;
    setPoolActionBusy(true);
    setPoolFeedback(null);
    try {
      const res = await adminAiAssessmentService.approvePoolQuestions(
        selectedCourseId,
        { approveAllDrafts: true },
        scopeDivision
      );
      if (res?.poolSummary) setPoolSummary(res.poolSummary);
      await Promise.all([
        loadPoolQuestions(selectedCourseId, 1, poolFilters),
        refreshPoolAndDetail(selectedCourseId),
      ]);
      const approvedCount = res?.approvedCount ?? 0;
      const failedItems = Array.isArray(res?.failed) ? res.failed : [];
      const failDetails = failedItems
        .slice(0, 3)
        .map((f) => f?.message || f?.reason || f?.code || 'Validation failed')
        .join('; ');
      setPoolFeedback({
        type: approvedCount > 0 && failedItems.length === 0 ? 'success' : 'error',
        message: failedItems.length > 0
          ? tx(
              `Batch approved ${approvedCount} valid draft(s) to ADMIN_VERIFIED; ${failedItems.length} kept in DRAFT_AUTO/DRAFT_AI (${failDetails}${failedItems.length > 3 ? '; ...' : ''}).`,
              `تم اعتماد ${approvedCount} مسودة صالحة؛ وبقيت ${failedItems.length} مسودة لم تجتز التحقق (${failDetails}).`
            )
          : tx(
              `Batch approved ${approvedCount} valid draft question(s) to ADMIN_VERIFIED. Click Publish Assessment when ready to update the live student snapshot.`,
              `تم اعتماد ${approvedCount} مسودة صالحة إلى ADMIN_VERIFIED. اضغط نشر التقييم عند الجاهزية لتحديث نسخة الطلاب.`
            ),
      });
    } catch (err) {
      setPoolFeedback({
        type: 'error',
        message: err?.response?.data?.message || err?.message || tx('Failed to batch approve drafts.', 'تعذر اعتماد المسودات.'),
      });
    } finally {
      setPoolActionBusy(false);
    }
  };

  const handlePoolRegenerateQuestions = async (questionIds) => {
    if (!selectedCourseId || !Array.isArray(questionIds) || questionIds.length === 0) return;
    setPoolActionBusy(true);
    setPoolFeedback(null);
    try {
      const res = await adminAiAssessmentService.regeneratePoolQuestions(
        selectedCourseId,
        { questionIds, reason: 'Admin requested question regeneration via Ollama' },
        scopeDivision
      );
      if (res?.poolSummary) setPoolSummary(res.poolSummary);
      await Promise.all([
        loadPoolQuestions(selectedCourseId, poolPagination.page, poolFilters),
        refreshPoolAndDetail(selectedCourseId),
      ]);
      const replacedCount = res?.replaced?.length ?? 0;
      const failureItems = Array.isArray(res?.failures) ? res.failures : [];
      const failureSummary = failureItems
        .map((f) => f?.message || f?.code || 'Regeneration failed')
        .join('; ');
      setPoolFeedback({
        type: failureItems.length > 0 ? 'error' : 'success',
        message:
          failureItems.length > 0
            ? tx(
                `Regenerated ${replacedCount} question(s) as DRAFT_AUTO; ${failureItems.length} failed (${failureSummary}).`,
                `تمت إعادة توليد ${replacedCount} سؤال كمسودة DRAFT_AUTO؛ وفشل ${failureItems.length} (${failureSummary}).`
              )
            : tx(
                `Regenerated ${replacedCount} question(s) via Ollama as DRAFT_AUTO for review.`,
                `تم إعادة توليد ${replacedCount} سؤال كمسودة DRAFT_AUTO للمراجعة.`
              ),
      });
    } catch (err) {
      setPoolFeedback({
        type: 'error',
        message: err?.response?.data?.message || err?.message || tx('Failed to regenerate questions.', 'تعذر إعادة توليد الأسئلة.'),
      });
    } finally {
      setPoolActionBusy(false);
    }
  };

  const handleConfirmPublish = async () => {
    if (
      !canPublishAssessment({
        profile: detail?.profile,
        isDirty,
        canManage,
        saving,
        publishing,
        draftValidationError,
        generationMode: 'PER_ATTEMPT',
      })
    ) {
      return;
    }
    setPublishing(true);
    setActionError('');
    setActionSuccess('');
    try {
      await adminAiAssessmentService.publishBlueprint(
        selectedCourseId,
        { reviewNotes, generationMode: 'PER_ATTEMPT' },
        scopeDivision
      );
      setConfirmPublishOpen(false);
      await refreshPoolAndDetail(selectedCourseId);
      setActionSuccess(
        tx(
          'Assessment configuration published! Every student attempt will now generate a unique, validated question set automatically.',
          'تم نشر إعدادات التقييم بنجاح! سيحصل كل طالب على مجموعة أسئلة فريدة ومعتمدة تلقائياً عند كل محاولة.'
        )
      );
      loadData();
    } catch (err) {
      setConfirmPublishOpen(false);
      setActionError(err.message || tx('Failed to publish assessment.', 'تعذر نشر التقييم.'));
    } finally {
      setPublishing(false);
    }
  };

  const statusCounts = useMemo(() => {
    const counts = { DRAFT_AUTO: 0, ADMIN_VERIFIED: 0, NOT_CONFIGURED: 0 };
    for (const r of rows) {
      if (r.blueprintStatus === 'DRAFT_AUTO') counts.DRAFT_AUTO += 1;
      else if (r.blueprintStatus === 'ADMIN_VERIFIED') counts.ADMIN_VERIFIED += 1;
      else counts.NOT_CONFIGURED += 1;
    }
    return counts;
  }, [rows]);

  const filteredRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return rows.filter((r) => {
      if (statusFilter && r.blueprintStatus !== statusFilter) return false;
      if (reviewOnlyFilter === 'true' && !r.needsAdminReview) return false;
      if (q) {
        const title = (r.course?.title || '').toLowerCase();
        const cat = (r.course?.category || '').toLowerCase();
        if (!title.includes(q) && !cat.includes(q)) return false;
      }
      return true;
    });
  }, [rows, search, statusFilter, reviewOnlyFilter]);

  const catalogCoursesForPrereq = useMemo(
    () => rows.filter((r) => String(r.course?._id) !== String(selectedCourseId)).map((r) => r.course),
    [rows, selectedCourseId]
  );

  const columns = [
    {
      key: 'course',
      label: tx('Program / Course', 'البرنامج التدريبي'),
      render: (r) => (
        <div>
          <div className="fw-semibold text-dark">{r.course?.title}</div>
          <small className="text-muted">
            {r.assessmentTopic ? `${r.assessmentTopic} · ` : ''}
            {r.course?.category} &middot; Tier {r.course?.levelTier}
          </small>
        </div>
      ),
    },
    {
      key: 'blueprintStatus',
      label: tx('Publish Status', 'حالة النشر'),
      render: (r) => <StatusBadge status={r.blueprintStatus} />,
    },
    {
      key: 'poolGenerationStatus',
      label: tx('Generation Mode', 'نمط التوليد'),
      render: (r) => {
        const mode = r.generationMode || 'PER_ATTEMPT';
        return (
          <span className={`badge ${mode === 'PER_ATTEMPT' ? 'bg-primary-subtle text-primary border border-primary-subtle' : 'bg-light text-muted border'}`}>
            {mode}
            {r.snapshotVersion ? ` · v${r.snapshotVersion}` : ''}
          </span>
        );
      },
    },
    {
      key: 'competencyCount',
      label: tx('Competencies', 'الكفاءات'),
      render: (r) => (
        <span className="small text-muted">
          {r.competencyCount} {tx('skills', 'مهارة')}
        </span>
      ),
    },
    {
      key: 'blueprint',
      label: tx('Assessment Settings', 'الإعدادات'),
      render: (r) =>
        r.questionCount ? (
          <span className="small text-muted">
            {r.questionCount}Q &middot; {r.timeLimitMinutes}m &middot; &ge;{r.passingThreshold}%
          </span>
        ) : (
          <span className="small text-muted">—</span>
        ),
    },
    {
      key: 'approvedAt',
      label: tx('Published At', 'تاريخ النشر'),
      render: (r) => (
        <span className="small text-muted">{r.approvedAt ? fmtDateTime(r.approvedAt) : '—'}</span>
      ),
    },
    {
      key: 'actions',
      label: tx('Action', 'الإجراء'),
      render: (r) => (
        <button
          type="button"
          className="btn btn-outline-primary btn-sm"
          onClick={() => openReviewModal(r.course._id)}
        >
          <i className="fa-solid fa-sliders me-1" aria-hidden="true"></i>
          {tx('Configure & Publish', 'إعداد ونشر')}
        </button>
      ),
    },
  ];

  const draftValidationError = useMemo(() => (draftForm ? validateBlueprintDraft(draftForm) : ''), [draftForm]);
  const isPoolGenerating = poolGeneration?.status === 'QUEUED' || poolGeneration?.status === 'GENERATING';
  const hasLegacyPool =
    (poolSummary?.totalPoolCount ?? 0) > 0 || detail?.latestSnapshot?.generationMode === 'POOL';

  const publishAllowed = canPublishAssessment({
    profile: detail?.profile,
    isDirty,
    canManage,
    saving,
    publishing,
    draftValidationError,
    generationMode: 'PER_ATTEMPT',
  });

  const failedTelemetryCount = useMemo(() => {
    const breakdown = analytics?.aiTelemetry?.statusBreakdown || [];
    return breakdown.find((b) => b._id === 'FAILED')?.count || 0;
  }, [analytics]);

  const updateDraftField = (updater) => {
    setDraftForm((prev) => updater(prev));
    setIsDirty(true);
    setActionSuccess('');
  };

  return (
    <div>
      <PageHeader
        title={tx('AI Self-Assessment Configuration & Monitoring', 'إعداد ومراقبة التقييم الذاتي بالذكاء الاصطناعي')}
        subtitle={tx(
          'Configure assessment topics, learning objectives, and distributions once per course. Local Ollama (qwen2.5:3b) generates a fresh validated question set for each student attempt automatically.',
          'أدخل موضوع التقييم والأهداف التعليمية والتوزيعات مرة واحدة لكل برنامج. يقوم نموذج Ollama المحلي بتوليد أسئلة جديدة ومعتمدة لكل محاولة طالب تلقائياً.'
        )}
      />

      {/* Top KPIs */}
      <div className={styles.statsGrid}>
        <StatCard
          icon="fa-hourglass-half"
          label={tx('Unpublished Configurations', 'إعدادات غير منشورة')}
          value={statusCounts.DRAFT_AUTO}
          tone={statusCounts.DRAFT_AUTO > 0 ? 'warning' : 'default'}
        />
        <StatCard
          icon="fa-shield-check"
          label={tx('Published Assessments', 'تقييمات منشورة ومعتمدة')}
          value={statusCounts.ADMIN_VERIFIED}
          tone="success"
        />
        <StatCard
          icon="fa-chart-simple"
          label={tx('Submitted AI Assessments', 'التقييمات الذكية المكتملة')}
          value={analytics?.attempts?.submittedCount ?? 0}
          helper={
            analytics?.attempts?.submittedCount
              ? tx(`Avg ${analytics.attempts.avgPercentage}%`, `متوسط ${analytics.attempts.avgPercentage}%`)
              : undefined
          }
        />
        <StatCard
          icon="fa-triangle-exclamation"
          label={tx('AI Generation Failures', 'إخفاقات التوليد الذكي')}
          value={failedTelemetryCount}
          tone={failedTelemetryCount > 0 ? 'danger' : 'default'}
        />
      </div>

      {/* Filters Toolbar */}
      <div className={styles.toolbar}>
        <SearchBar
          value={search}
          onChange={setSearch}
          placeholder={tx('Search course title or track...', 'ابحث بعنوان البرنامج أو المسار...')}
        />
        <FilterBar
          filters={[
            {
              name: 'blueprintStatus',
              value: statusFilter,
              onChange: setStatusFilter,
              options: [
                { value: '', label: tx('All Publish Statuses', 'جميع الحالات') },
                { value: 'DRAFT_AUTO', label: tx('DRAFT_AUTO (Unpublished)', 'مسودة غير منشورة') },
                { value: 'ADMIN_VERIFIED', label: tx('ADMIN_VERIFIED (Published)', 'منشور ومعتمد') },
                { value: 'NOT_CONFIGURED', label: tx('NOT_CONFIGURED', 'غير مهيأ') },
              ],
            },
            {
              name: 'needsAdminReview',
              value: reviewOnlyFilter,
              onChange: setReviewOnlyFilter,
              options: [
                { value: '', label: tx('All Configurations', 'كل الإعدادات') },
                { value: 'true', label: tx('Needs Attention / Publish', 'يتطلب استكمال أو نشر') },
              ],
            },
          ]}
        />
      </div>

      {loading && <LoadingState label={tx('Loading AI assessment configurations...', 'جارٍ تحميل إعدادات التقييم...')} />}
      {!loading && error && <ErrorState message={error} onRetry={loadData} />}
      {!loading && !error && (
        <DataTable
          columns={columns}
          rows={filteredRows}
          emptyTitle={tx('No courses match your filters.', 'لا توجد برامج تطابق معايير البحث.')}
        />
      )}

      {/* Assessment Topic Configuration & Automated Ollama Pool Modal */}
      {selectedCourseId && (
        <Modal
          isOpen={!!selectedCourseId}
          onClose={closeModal}
          size="xl"
          title={detail?.course?.title || tx('Assessment Configuration', 'إعداد التقييم الذكي')}
          subtitle={
            detail?.course
              ? `${detail.course.category} · ${detail.course.level} · Tier ${detail.course.levelTier}`
              : undefined
          }
          footer={
            <div className="d-flex flex-wrap justify-content-between align-items-center w-100 gap-2">
              <button type="button" className="btn btn-outline-secondary btn-sm" onClick={closeModal}>
                {tx('Close', 'إغلاق')}
              </button>
              {canManage && draftForm && (
                <div className="d-flex flex-wrap gap-2">
                  <button
                    type="button"
                    className="btn btn-outline-primary btn-sm"
                    disabled={saving || publishing || Boolean(draftValidationError)}
                    onClick={handleSaveDraft}
                  >
                    {saving ? tx('Saving Configuration...', 'جارٍ الحفظ...') : tx('Save Configuration', 'حفظ الإعدادات')}
                  </button>
                  <button
                    type="button"
                    className="btn btn-success btn-sm fw-bold"
                    disabled={!publishAllowed}
                    onClick={() => setConfirmPublishOpen(true)}
                  >
                    <i className="fa-solid fa-rocket me-1" aria-hidden="true"></i>
                    {tx('Publish Assessment', 'نشر التقييم')}
                  </button>
                </div>
              )}
            </div>
          }
        >
          {detailLoading && <LoadingState label={tx('Loading assessment configuration...', 'جارٍ تحميل التفاصيل...')} />}
          {!detailLoading && detailError && <ErrorState message={detailError} />}

          {!detailLoading && !detailError && detail && draftForm && (
            <div>
              {/* Status & Version Bar */}
              <div className="d-flex flex-wrap align-items-center justify-content-between gap-2 mb-3">
                <div className="d-flex flex-wrap align-items-center gap-2">
                  <StatusBadge status={detail.profile?.blueprintStatus || 'NOT_CONFIGURED'} />
                  {detail.profile?.approvedAt && (
                    <span className="small text-muted">
                      {tx('Published', 'تم النشر')}: {fmtDateTime(detail.profile.approvedAt)}
                    </span>
                  )}
                </div>
                {detail.blueprint?.version && (
                  <span className="badge bg-light text-dark border">v{detail.blueprint.version}</span>
                )}
              </div>

              {actionError && <div className="alert alert-danger small mb-3">{actionError}</div>}
              {actionSuccess && <div className="alert alert-success small mb-3">{actionSuccess}</div>}

              {isDirty && (
                <div className="alert alert-info small mb-3">
                  {tx(
                    'You have unsaved configuration edits. Save Configuration before publishing.',
                    'لديك تعديلات غير محفوظة. احفظ الإعدادات قبل النشر.'
                  )}
                </div>
              )}

              {/* Modal Section Tabs (Legacy pool tab shown only if legacy pool exists) */}
              <ul className="nav nav-tabs mb-3" role="tablist">
                <li className="nav-item" role="presentation">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={activeModalTab === 'config'}
                    className={`nav-link fw-semibold ${activeModalTab === 'config' ? 'active' : ''}`}
                    onClick={() => setActiveModalTab('config')}
                  >
                    <i className="fa-solid fa-sliders me-1" aria-hidden="true"></i>
                    {tx('Assessment Configuration & Monitoring', 'إعدادات التقييم والمراقبة')}
                  </button>
                </li>
                {hasLegacyPool && (
                  <li className="nav-item" role="presentation">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={activeModalTab === 'pool'}
                      className={`nav-link fw-semibold d-inline-flex align-items-center gap-2 ${
                        activeModalTab === 'pool' ? 'active' : ''
                      }`}
                      onClick={() => {
                        setActiveModalTab('pool');
                        if (selectedCourseId && poolQuestions.length === 0) {
                          loadPoolQuestions(selectedCourseId, 1, poolFilters);
                        }
                      }}
                    >
                      <i className="fa-solid fa-list-check" aria-hidden="true"></i>
                      <span>{tx('Legacy Question Pool', 'بنك الأسئلة السابق')}</span>
                      <span className="badge text-bg-secondary rounded-pill">
                        {poolSummary?.totalPoolCount ?? poolPagination.total ?? 0}
                      </span>
                    </button>
                  </li>
                )}
              </ul>

              {activeModalTab === 'pool' && hasLegacyPool ? (
                <QuestionPoolManager
                  questions={poolQuestions}
                  pagination={poolPagination}
                  poolSummary={poolSummary}
                  poolGeneration={poolGeneration}
                  competencies={draftForm.requiredCompetencies || []}
                  filters={poolFilters}
                  loading={poolLoading}
                  actionBusy={poolActionBusy}
                  canManage={canManage}
                  feedback={poolFeedback}
                  onClearFeedback={() => setPoolFeedback(null)}
                  onChangeFilter={handlePoolFilterChange}
                  onPageChange={handlePoolPageChange}
                  onEditSave={handlePoolEditSave}
                  onDeleteQuestion={handlePoolDeleteQuestion}
                  onApproveQuestions={handlePoolApproveQuestions}
                  onApproveAllDrafts={handlePoolApproveAllDrafts}
                  onRegenerateQuestions={handlePoolRegenerateQuestions}
                  tx={tx}
                />
              ) : (
                <>
              {/* 1. Assessment Title, Settings & Distributions */}
              <div className={styles.sectionBox}>
                <div className={styles.sectionTitle}>
                  <span>1. {tx('Assessment Title, Duration & Distributions', 'عنوان التقييم والمدة والتوزيعات')}</span>
                </div>
                <div className="row g-2 mb-3">
                  <div className="col-md-4">
                    <label className="form-label small fw-semibold mb-1">{tx('Assessment Title / Main Topic', 'عنوان التقييم / الموضوع الرئيسي')}</label>
                    <input
                      type="text"
                      maxLength={200}
                      className="form-control form-control-sm"
                      disabled={!canManage}
                      placeholder={tx('e.g., CubeSat Systems Readiness Assessment', 'مثال: تقييم جاهزية أنظمة الأقمار الصغيرة')}
                      value={draftForm.assessmentTopic}
                      onChange={(e) => updateDraftField((p) => ({ ...p, assessmentTopic: e.target.value }))}
                    />
                  </div>
                  <div className="col-md-4">
                    <label className="form-label small fw-semibold mb-1">{tx('Optional Subtopics (comma-separated)', 'الموضوعات الفرعية الاختيارية (مفصولة بفاصلة)')}</label>
                    <input
                      type="text"
                      maxLength={500}
                      className="form-control form-control-sm"
                      disabled={!canManage}
                      placeholder={tx('e.g., Power Budgeting, Thermal Control, ADCS Sensors', 'مثال: توزيع الطاقة، التحكم الحراري')}
                      value={draftForm.subtopicsText || ''}
                      onChange={(e) => updateDraftField((p) => ({ ...p, subtopicsText: e.target.value }))}
                    />
                  </div>
                  <div className="col-md-4">
                    <label className="form-label small fw-semibold mb-1">{tx('Target Difficulty Profile', 'المستوى العام المستهدف')}</label>
                    <select
                      className="form-select form-select-sm"
                      disabled={!canManage}
                      value={draftForm.targetDifficulty}
                      onChange={(e) => updateDraftField((p) => ({ ...p, targetDifficulty: e.target.value }))}
                    >
                      <option value="">{tx('Balanced per Difficulty Distribution', 'متوازن حسب التوزيع المحدد')}</option>
                      <option value="Beginner">{tx('Beginner', 'مبتدئ')}</option>
                      <option value="Intermediate">{tx('Intermediate', 'متوسط')}</option>
                      <option value="Advanced">{tx('Advanced', 'متقدم')}</option>
                    </select>
                  </div>
                  <div className="col-md-6">
                    <label className="form-label small mb-1">{tx('Assessment Purpose', 'الهدف من التقييم')}</label>
                    <input
                      type="text"
                      maxLength={1000}
                      className="form-control form-control-sm"
                      disabled={!canManage}
                      placeholder={tx('Shown to students on the assessment intro page...', 'يظهر للطالب في صفحة بدء التقييم...')}
                      value={draftForm.purpose}
                      onChange={(e) => updateDraftField((p) => ({ ...p, purpose: e.target.value }))}
                    />
                  </div>
                  <div className="col-md-6">
                    <label className="form-label small mb-1">{tx('Student Instructions', 'تعليمات الطالب')}</label>
                    <input
                      type="text"
                      maxLength={2000}
                      className="form-control form-control-sm"
                      disabled={!canManage}
                      placeholder={tx('Instructions shown before starting...', 'تعليمات قبل بدء التقييم...')}
                      value={draftForm.instructions}
                      onChange={(e) => updateDraftField((p) => ({ ...p, instructions: e.target.value }))}
                    />
                  </div>
                </div>

                <div className="row g-2 mb-3">
                  <div className="col-6 col-md-3">
                    <label className="form-label small mb-1">{tx('Questions / Attempt (5-25)', 'عدد الأسئلة (5-25)')}</label>
                    <input
                      type="number"
                      min={5}
                      max={25}
                      className="form-control form-control-sm"
                      disabled={!canManage}
                      value={draftForm.questionCount}
                      onChange={(e) => updateDraftField((p) => ({ ...p, questionCount: Number(e.target.value) }))}
                    />
                  </div>
                  <div className="col-6 col-md-3">
                    <label className="form-label small mb-1">{tx('Duration (minutes)', 'المدة (بالدقائق)')}</label>
                    <input
                      type="number"
                      min={5}
                      max={120}
                      className="form-control form-control-sm"
                      disabled={!canManage}
                      value={draftForm.timeLimitMinutes}
                      onChange={(e) => updateDraftField((p) => ({ ...p, timeLimitMinutes: Number(e.target.value) }))}
                    />
                  </div>
                  <div className="col-6 col-md-3">
                    <label className="form-label small mb-1">{tx('Passing Threshold (%)', 'نسبة الاجتياز (%)')}</label>
                    <input
                      type="number"
                      min={1}
                      max={100}
                      className="form-control form-control-sm"
                      disabled={!canManage}
                      value={draftForm.passingThreshold}
                      onChange={(e) => updateDraftField((p) => ({ ...p, passingThreshold: Number(e.target.value) }))}
                    />
                  </div>
                </div>

                {/* Objective Question Type Distribution */}
                <div className="mb-3">
                  <div className="d-flex justify-content-between align-items-center mb-1">
                    <span className="small fw-semibold">{tx('Objective Question Type Distribution', 'توزيع أنواع الأسئلة الموضوعية')}</span>
                    <span
                      className={`badge ${
                        Number(draftForm.typeDistribution.mcq || 0) +
                          Number(draftForm.typeDistribution.multiSelect || 0) +
                          Number(draftForm.typeDistribution.trueFalse || 0) ===
                        Number(draftForm.questionCount)
                          ? 'bg-success-subtle text-success'
                          : 'bg-danger-subtle text-danger'
                      }`}
                    >
                      {tx('Total', 'المجموع')}:{' '}
                      {Number(draftForm.typeDistribution.mcq || 0) +
                        Number(draftForm.typeDistribution.multiSelect || 0) +
                        Number(draftForm.typeDistribution.trueFalse || 0)}{' '}
                      / {draftForm.questionCount}
                    </span>
                  </div>
                  <div className="row g-2">
                    {[
                      { key: 'mcq', label: 'MCQ' },
                      { key: 'multiSelect', label: 'MULTI_SELECT' },
                      { key: 'trueFalse', label: 'TRUE_FALSE' },
                    ].map((item) => (
                      <div key={item.key} className="col-4">
                        <label className="form-label small text-muted mb-0">{item.label}</label>
                        <input
                          type="number"
                          min={0}
                          max={25}
                          className="form-control form-control-sm"
                          disabled={!canManage}
                          value={draftForm.typeDistribution[item.key]}
                          onChange={(e) =>
                            updateDraftField((p) => ({
                              ...p,
                              typeDistribution: { ...p.typeDistribution, [item.key]: Number(e.target.value), shortAnswer: 0 },
                            }))
                          }
                        />
                      </div>
                    ))}
                  </div>
                </div>

                {/* Difficulty Distribution: Beginner / Intermediate / Advanced */}
                <div className="mb-3">
                  <div className="d-flex justify-content-between align-items-center mb-1">
                    <span className="small fw-semibold">{tx('Difficulty Distribution (Beginner / Intermediate / Advanced)', 'توزيع الصعوبة (مبتدئ / متوسط / متقدم)')}</span>
                    <span
                      className={`badge ${
                        Number(draftForm.difficultyDistribution.easy || 0) +
                          Number(draftForm.difficultyDistribution.medium || 0) +
                          Number(draftForm.difficultyDistribution.hard || 0) ===
                        Number(draftForm.questionCount)
                          ? 'bg-success-subtle text-success'
                          : 'bg-danger-subtle text-danger'
                      }`}
                    >
                      {tx('Total', 'المجموع')}:{' '}
                      {Number(draftForm.difficultyDistribution.easy || 0) +
                        Number(draftForm.difficultyDistribution.medium || 0) +
                        Number(draftForm.difficultyDistribution.hard || 0)}{' '}
                      / {draftForm.questionCount}
                    </span>
                  </div>
                  <div className="row g-2">
                    {[
                      { key: 'easy', label: tx('Beginner', 'مبتدئ') },
                      { key: 'medium', label: tx('Intermediate', 'متوسط') },
                      { key: 'hard', label: tx('Advanced', 'متقدم') },
                    ].map((item) => (
                      <div key={item.key} className="col-4">
                        <label className="form-label small text-muted mb-0">{item.label}</label>
                        <input
                          type="number"
                          min={0}
                          max={25}
                          className="form-control form-control-sm"
                          disabled={!canManage}
                          value={draftForm.difficultyDistribution[item.key]}
                          onChange={(e) =>
                            updateDraftField((p) => ({
                              ...p,
                              difficultyDistribution: { ...p.difficultyDistribution, [item.key]: Number(e.target.value) },
                            }))
                          }
                        />
                      </div>
                    ))}
                  </div>
                </div>

                {/* Readiness Classification Bands */}
                <div className="mb-2">
                  <div className="small fw-semibold mb-1">{tx('Readiness Classification Bands (%)', 'نطاقات تصنيف الجاهزية (%)')}</div>
                  <div className="row g-2">
                    <div className="col-md-4">
                      <label className="form-label small text-muted mb-0">{tx('Strongly Prepared Min', 'جاهز بدرجة عالية')}</label>
                      <input
                        type="number"
                        min={1}
                        max={100}
                        className="form-control form-control-sm"
                        disabled={!canManage}
                        value={draftForm.readinessBands.stronglyPreparedMin}
                        onChange={(e) =>
                          updateDraftField((p) => ({
                            ...p,
                            readinessBands: { ...p.readinessBands, stronglyPreparedMin: Number(e.target.value) },
                          }))
                        }
                      />
                    </div>
                    <div className="col-md-4">
                      <label className="form-label small text-muted mb-0">{tx('Prepared Min', 'جاهز')}</label>
                      <input
                        type="number"
                        min={1}
                        max={100}
                        className="form-control form-control-sm"
                        disabled={!canManage}
                        value={draftForm.readinessBands.preparedMin}
                        onChange={(e) =>
                          updateDraftField((p) => ({
                            ...p,
                            readinessBands: { ...p.readinessBands, preparedMin: Number(e.target.value) },
                          }))
                        }
                      />
                    </div>
                    <div className="col-md-4">
                      <label className="form-label small text-muted mb-0">{tx('Needs Improvement Min', 'يحتاج لتحسين')}</label>
                      <input
                        type="number"
                        min={1}
                        max={100}
                        className="form-control form-control-sm"
                        disabled={!canManage}
                        value={draftForm.readinessBands.needsImprovementMin}
                        onChange={(e) =>
                          updateDraftField((p) => ({
                            ...p,
                            readinessBands: { ...p.readinessBands, needsImprovementMin: Number(e.target.value) },
                          }))
                        }
                      />
                    </div>
                  </div>
                </div>

                {draftValidationError && (
                  <div className="alert alert-danger py-2 px-3 small mt-2 mb-0">{draftValidationError}</div>
                )}
              </div>

              {/* 2. Target Course Competencies */}
              <div className={styles.sectionBox}>
                <div className={styles.sectionTitle}>
                  <span>2. {tx('Target Course Competencies', 'كفاءات البرنامج المستهدف')}</span>
                  {canManage && (
                    <button
                      type="button"
                      className="btn btn-outline-primary btn-sm"
                      onClick={() =>
                        updateDraftField((prev) => ({
                          ...prev,
                          requiredCompetencies: [
                            ...prev.requiredCompetencies,
                            { key: '', name: '', description: '', weight: 1, minimumMastery: 60 },
                          ],
                        }))
                      }
                    >
                      + {tx('Add Competency', 'إضافة كفاءة')}
                    </button>
                  )}
                </div>
                {draftForm.requiredCompetencies.length === 0 && (
                  <p className="small text-muted mb-0">{tx('No competencies configured yet.', 'لا توجد كفاءات مسجلة بعد.')}</p>
                )}
                {draftForm.requiredCompetencies.map((comp, idx) => (
                  <div key={idx} className={styles.rowItem}>
                    <div className="row g-2 align-items-center">
                      <div className="col-md-3">
                        <input
                          type="text"
                          className="form-control form-control-sm"
                          disabled={!canManage}
                          placeholder={tx('key (e.g. orbital_mech)', 'المفتاح البرمجي')}
                          value={comp.key}
                          onChange={(e) =>
                            updateDraftField((prev) => {
                              const next = [...prev.requiredCompetencies];
                              next[idx] = { ...next[idx], key: e.target.value };
                              return { ...prev, requiredCompetencies: next };
                            })
                          }
                        />
                      </div>
                      <div className="col-md-4">
                        <input
                          type="text"
                          className="form-control form-control-sm"
                          disabled={!canManage}
                          placeholder={tx('Competency Name', 'اسم الكفاءة')}
                          value={comp.name}
                          onChange={(e) =>
                            updateDraftField((prev) => {
                              const next = [...prev.requiredCompetencies];
                              next[idx] = { ...next[idx], name: e.target.value };
                              return { ...prev, requiredCompetencies: next };
                            })
                          }
                        />
                      </div>
                      <div className="col-md-4">
                        <input
                          type="text"
                          className="form-control form-control-sm"
                          disabled={!canManage}
                          placeholder={tx('Description', 'الوصف')}
                          value={comp.description}
                          onChange={(e) =>
                            updateDraftField((prev) => {
                              const next = [...prev.requiredCompetencies];
                              next[idx] = { ...next[idx], description: e.target.value };
                              return { ...prev, requiredCompetencies: next };
                            })
                          }
                        />
                      </div>
                      {canManage && (
                        <div className="col-md-1 text-end">
                          <button
                            type="button"
                            className="btn btn-outline-danger btn-sm"
                            aria-label="Remove competency"
                            onClick={() =>
                              updateDraftField((prev) => ({
                                ...prev,
                                requiredCompetencies: prev.requiredCompetencies.filter((_, i) => i !== idx),
                              }))
                            }
                          >
                            &times;
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                ))}
              </div>

              {/* 3. Topics Covered & Learning Objectives per Topic */}
              <div className={styles.sectionBox}>
                <div className={styles.sectionTitle}>
                  <span>3. {tx('Topics & Learning Objectives per Topic', 'الموضوعات والأهداف التعليمية لكل موضوع')}</span>
                  {canManage && (
                    <button
                      type="button"
                      className="btn btn-outline-primary btn-sm"
                      onClick={() =>
                        updateDraftField((prev) => ({
                          ...prev,
                          topicConfigs: [
                            ...(prev.topicConfigs || []),
                            { topicName: '', learningObjectives: [''], competencyKeys: [] },
                          ],
                        }))
                      }
                    >
                      + {tx('Add Topic', 'إضافة موضوع')}
                    </button>
                  )}
                </div>
                {(!draftForm.topicConfigs || draftForm.topicConfigs.length === 0) && (
                  <p className="small text-muted mb-0">
                    {tx('Add at least one topic and its verified learning objectives.', 'أضف موضوعاً واحداً على الأقل وأهدافه التعليمية.')}
                  </p>
                )}
                {(draftForm.topicConfigs || []).map((tc, tIdx) => (
                  <div key={tIdx} className={`${styles.rowItem} p-2 mb-2 border rounded bg-light-subtle`}>
                    <div className="d-flex gap-2 align-items-center mb-2">
                      <input
                        type="text"
                        className="form-control form-control-sm fw-semibold"
                        disabled={!canManage}
                        placeholder={tx('Topic Name (e.g., Telemetry & Ground Links)', 'اسم الموضوع')}
                        value={tc.topicName}
                        onChange={(e) =>
                          updateDraftField((prev) => {
                            const next = [...(prev.topicConfigs || [])];
                            next[tIdx] = { ...next[tIdx], topicName: e.target.value };
                            return { ...prev, topicConfigs: next };
                          })
                        }
                      />
                      {canManage && (
                        <button
                          type="button"
                          className="btn btn-outline-danger btn-sm"
                          onClick={() =>
                            updateDraftField((prev) => ({
                              ...prev,
                              topicConfigs: (prev.topicConfigs || []).filter((_, i) => i !== tIdx),
                            }))
                          }
                        >
                          {tx('Remove Topic', 'حذف الموضوع')}
                        </button>
                      )}
                    </div>

                    <div className="ps-2">
                      <div className="d-flex justify-content-between align-items-center mb-1">
                        <span className="small text-muted fw-semibold">
                          {tx('Learning Objectives for this topic', 'الأهداف التعليمية لهذا الموضوع')}
                        </span>
                        {canManage && (
                          <button
                            type="button"
                            className="btn btn-link btn-sm p-0 text-decoration-none"
                            onClick={() =>
                              updateDraftField((prev) => {
                                const next = [...(prev.topicConfigs || [])];
                                next[tIdx] = {
                                  ...next[tIdx],
                                  learningObjectives: [...(next[tIdx].learningObjectives || []), ''],
                                };
                                return { ...prev, topicConfigs: next };
                              })
                            }
                          >
                            + {tx('Add Objective', 'إضافة هدف')}
                          </button>
                        )}
                      </div>
                      {(tc.learningObjectives || []).map((obj, oIdx) => (
                        <div key={oIdx} className="d-flex gap-2 mb-1">
                          <input
                            type="text"
                            className="form-control form-control-sm"
                            disabled={!canManage}
                            placeholder={tx('Measurable learning objective...', 'هدف تعليمي قابل للقياس...')}
                            value={obj}
                            onChange={(e) =>
                              updateDraftField((prev) => {
                                const next = [...(prev.topicConfigs || [])];
                                const nextObjs = [...(next[tIdx].learningObjectives || [])];
                                nextObjs[oIdx] = e.target.value;
                                next[tIdx] = { ...next[tIdx], learningObjectives: nextObjs };
                                return { ...prev, topicConfigs: next };
                              })
                            }
                          />
                          {canManage && (
                            <button
                              type="button"
                              className="btn btn-outline-secondary btn-sm"
                              aria-label="Remove objective"
                              onClick={() =>
                                updateDraftField((prev) => {
                                  const next = [...(prev.topicConfigs || [])];
                                  next[tIdx] = {
                                    ...next[tIdx],
                                    learningObjectives: (next[tIdx].learningObjectives || []).filter((_, i) => i !== oIdx),
                                  };
                                  return { ...prev, topicConfigs: next };
                                })
                              }
                            >
                              &times;
                            </button>
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
              </div>

              {/* 4. Prerequisite Relationships */}
              <div className={styles.sectionBox}>
                <div className={styles.sectionTitle}>
                  <span>4. {tx('Verified Catalog Prerequisite Relationships', 'المتطلبات المسبقة من الدليل')}</span>
                  {canManage && (
                    <button
                      type="button"
                      className="btn btn-outline-primary btn-sm"
                      onClick={() =>
                        updateDraftField((prev) => ({
                          ...prev,
                          prerequisiteCourses: [
                            ...prev.prerequisiteCourses,
                            { course: '', relationType: 'RECOMMENDED', rationale: '' },
                          ],
                        }))
                      }
                    >
                      + {tx('Add Prerequisite', 'إضافة متطلب')}
                    </button>
                  )}
                </div>
                {draftForm.prerequisiteCourses.length === 0 && (
                  <p className="small text-muted mb-0">
                    {tx('No prerequisite courses linked.', 'لا توجد برامج متطلبة مسبقاً.')}
                  </p>
                )}
                {draftForm.prerequisiteCourses.map((pr, idx) => (
                  <div key={idx} className={styles.rowItem}>
                    <div className="row g-2 align-items-center">
                      <div className="col-md-5">
                        <select
                          className="form-select form-select-sm"
                          disabled={!canManage}
                          value={pr.course}
                          onChange={(e) =>
                            updateDraftField((prev) => {
                              const next = [...prev.prerequisiteCourses];
                              next[idx] = { ...next[idx], course: e.target.value };
                              return { ...prev, prerequisiteCourses: next };
                            })
                          }
                        >
                          <option value="">{tx('Select catalog course...', 'اختر برنامجاً...')}</option>
                          {catalogCoursesForPrereq.map((c) => (
                            <option key={c._id} value={c._id}>
                              {c.title} (Tier {c.levelTier})
                            </option>
                          ))}
                        </select>
                      </div>
                      <div className="col-md-3">
                        <select
                          className="form-select form-select-sm"
                          disabled={!canManage}
                          value={pr.relationType}
                          onChange={(e) =>
                            updateDraftField((prev) => {
                              const next = [...prev.prerequisiteCourses];
                              next[idx] = { ...next[idx], relationType: e.target.value };
                              return { ...prev, prerequisiteCourses: next };
                            })
                          }
                        >
                          <option value="RECOMMENDED">RECOMMENDED</option>
                          <option value="FOUNDATIONAL">FOUNDATIONAL</option>
                        </select>
                      </div>
                      <div className="col-md-3">
                        <input
                          type="text"
                          className="form-control form-control-sm"
                          disabled={!canManage}
                          placeholder={tx('Rationale', 'السبب')}
                          value={pr.rationale}
                          onChange={(e) =>
                            updateDraftField((prev) => {
                              const next = [...prev.prerequisiteCourses];
                              next[idx] = { ...next[idx], rationale: e.target.value };
                              return { ...prev, prerequisiteCourses: next };
                            })
                          }
                        />
                      </div>
                      {canManage && (
                        <div className="col-md-1 text-end">
                          <button
                            type="button"
                            className="btn btn-outline-danger btn-sm"
                            onClick={() =>
                              updateDraftField((prev) => ({
                                ...prev,
                                prerequisiteCourses: prev.prerequisiteCourses.filter((_, i) => i !== idx),
                              }))
                            }
                          >
                            &times;
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                ))}
              </div>

              {/* 5. Per-Attempt Generation & Failure Monitoring */}
              <PerAttemptMonitoringDashboard
                canManage={canManage}
                generationMonitoring={detail?.generationMonitoring || initialModalState?.generationMonitoring || null}
                latestSnapshot={detail?.latestSnapshot || initialModalState?.latestSnapshot || null}
                snapshotHistory={detail?.snapshotHistory || initialModalState?.snapshotHistory || []}
                reviewNotes={reviewNotes}
                onChangeReviewNotes={setReviewNotes}
                fmtDateTime={fmtDateTime}
                tx={tx}
              />
                </>
              )}
            </div>
          )}

          <ConfirmModal
            isOpen={confirmPublishOpen}
            onCancel={() => setConfirmPublishOpen(false)}
            onConfirm={handleConfirmPublish}
            confirmVariant="success"
            isLoading={publishing}
            title={tx('Publish AI Self-Assessment', 'نشر التقييم الذاتي')}
            message={tx(
              `Publish configuration for "${detail?.course?.title}"? Each student attempt will receive a newly generated, validated question set matching your approved topics and distributions.`,
              `هل تؤكد نشر إعدادات "${detail?.course?.title}"؟ سيحصل كل طالب على مجموعة أسئلة جديدة ومعتمدة تلقائياً عند بدء المحاولة.`
            )}
            confirmText={tx('Yes, Publish Assessment', 'نعم، نشر التقييم')}
          />
        </Modal>
      )}
    </div>
  );
}
