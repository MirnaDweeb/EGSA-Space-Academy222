const {
  buildShortAnswerGradingPrompt,
  buildGapAnalysisPrompt,
} = require('../prompts/assessmentPrompts');
const { generateStructuredJson, AiProviderError } = require('./llmProviderService');
const { recommendPrerequisiteCourses } = require('./recommendationService');
const { inspectQuestionQualityIssue } = require('./scientificValidator');

const EXPLANATION_STATUS = Object.freeze({
  PENDING: 'PENDING',
  COMPLETED: 'COMPLETED',
  FALLBACK: 'FALLBACK',
});

function tokenizeKeywords(text) {
  return String(text || '')
    .toLowerCase()
    .split(/[^a-z0-9\u0600-\u06ff]+/)
    .filter((w) => w.length >= 3);
}

function findMatchingObjective(termsSource, verifiedObjectives = []) {
  const cleanObjs = Array.isArray(verifiedObjectives)
    ? verifiedObjectives.map((o) => String(o || '').trim()).filter(Boolean)
    : [];
  if (cleanObjs.length === 0) return '';
  const queryWords = new Set(tokenizeKeywords(termsSource));
  if (queryWords.size === 0) return '';

  let bestObj = '';
  let bestScore = 0;
  for (const obj of cleanObjs) {
    let overlap = 0;
    for (const w of tokenizeKeywords(obj)) {
      if (queryWords.has(w)) overlap += 1;
    }
    if (overlap > bestScore) {
      bestScore = overlap;
      bestObj = obj;
    }
  }
  return bestScore > 0 ? bestObj : '';
}

function buildQuestionFallbackExplanation(question, verifiedObjectives = []) {
  const q = question || {};
  const existing = String(q.explanation || '').trim();
  if (existing) {
    return {
      text: existing,
      status: EXPLANATION_STATUS.COMPLETED,
    };
  }

  const cleanObjectives = Array.isArray(verifiedObjectives)
    ? verifiedObjectives.map((o) => String(o || '').trim()).filter(Boolean)
    : [];
  const directObj = String(q.learningObjective || '').trim();
  const matchedObj =
    directObj ||
    findMatchingObjective(`${q.competencyName || ''} ${q.topic || ''}`, cleanObjectives);

  const compLabel = String(q.competencyName || '').trim();
  const topicLabel = String(q.topic || '').trim();

  if (matchedObj) {
    const scopeLabel = compLabel || topicLabel || 'Verified Competency';
    return {
      text: `Aligned learning objective (${scopeLabel}): ${matchedObj}`,
      status: EXPLANATION_STATUS.FALLBACK,
    };
  }

  if (cleanObjectives.length > 0) {
    const scopePrefix = compLabel ? `Competency evaluated: ${compLabel}. ` : '';
    return {
      text: `${scopePrefix}Review course learning objective: ${cleanObjectives[0]}`,
      status: EXPLANATION_STATUS.FALLBACK,
    };
  }

  if (compLabel || topicLabel) {
    return {
      text: `Competency evaluated: ${compLabel || topicLabel}${
        compLabel && topicLabel ? ` (${topicLabel})` : ''
      }. Detailed explanation was not recorded for this question.`,
      status: EXPLANATION_STATUS.FALLBACK,
    };
  }

  return {
    text: '',
    status: EXPLANATION_STATUS.FALLBACK,
  };
}

function deriveEvaluationExplanationStatus(attempt) {
  const explicit = attempt?.evaluation?.explanationStatus;
  if (
    explicit === EXPLANATION_STATUS.PENDING ||
    explicit === EXPLANATION_STATUS.COMPLETED ||
    explicit === EXPLANATION_STATUS.FALLBACK
  ) {
    return explicit;
  }

  // Backward-compatible inference for historical records created before dedicated explanationStatus existed
  if (String(attempt?.evaluation?.explanation || '').trim().length > 0) {
    return EXPLANATION_STATUS.COMPLETED;
  }
  return null;
}

function buildDeterministicFallbackGapAnalysis({
  course,
  percentage,
  passingThreshold,
  skillBreakdown = [],
  missingCompetencies = [],
  learningObjectives = [],
  qualityNotices = [],
}) {
  const cleanObjectives = Array.isArray(learningObjectives)
    ? learningObjectives.map((o) => String(o || '').trim()).filter(Boolean)
    : [];

  const strengths = [];
  const weaknesses = [];

  for (const s of skillBreakdown || []) {
    const minMastery = Number(s.minimumMastery ?? 60);
    if (s.status === 'STRONG') {
      strengths.push(`Strong foundational mastery in ${s.competencyName} (${s.percentage}%).`);
    } else if (s.status === 'ADEQUATE') {
      strengths.push(
        `Meets competency mastery threshold (${minMastery}%) in ${s.competencyName} (${s.percentage}% — Adequate).`
      );
    } else if (s.status === 'GAP') {
      const matchedObj = findMatchingObjective(s.competencyName, cleanObjectives);
      weaknesses.push(
        matchedObj
          ? `Strengthen ${s.competencyName} (${s.percentage}% vs ${minMastery}% competency benchmark) — aligned objective: ${matchedObj}`
          : `Strengthen foundational concepts in ${s.competencyName} (${s.percentage}% vs ${minMastery}% competency benchmark).`
      );
    }
  }

  const isPrepared = Number(percentage) >= Number(passingThreshold ?? 70);
  const courseTitle = course?.title || 'this program';
  const gapListText =
    Array.isArray(missingCompetencies) && missingCompetencies.length > 0
      ? missingCompetencies.join(', ')
      : '';

  const explanation = isPrepared
    ? `You achieved ${percentage}% against the ${passingThreshold}% overall readiness benchmark for ${courseTitle}. This summary reflects your verified deterministic score and competency breakdown.`
    : `You achieved ${percentage}% against the ${passingThreshold}% overall readiness benchmark for ${courseTitle}${
        gapListText ? `, with competency gaps in ${gapListText}` : ''
      }. This summary reflects your verified deterministic score and competency breakdown.`;

  const detailParts = [];
  if (gapListText) {
    detailParts.push(`Priority competencies below mastery threshold: ${gapListText}.`);
  }
  if (Array.isArray(qualityNotices) && qualityNotices.length > 0) {
    detailParts.push(
      `Assessment quality notice: ${qualityNotices.join(' ')} Flagged items are separated from confirmed knowledge gaps.`
    );
  }
  if (cleanObjectives.length > 0) {
    detailParts.push(`Verified learning objectives: ${cleanObjectives.slice(0, 3).join('; ')}.`);
  }
  if (detailParts.length === 0) {
    detailParts.push(
      'Review each question explanation and competency score below to focus your preparation. This assessment is advisory only and never blocks course applications.'
    );
  }

  return {
    strengths: strengths.slice(0, 4),
    weaknesses: weaknesses.slice(0, 4),
    explanation,
    detailedGapAnalysis: detailParts.join(' '),
    reasonsByCourseId: new Map(),
  };
}

function resolveReadinessLevel(percentage, bands = {}) {
  const strongMin = Number(bands.stronglyPreparedMin ?? 85);
  const prepMin = Number(bands.preparedMin ?? 70);
  const needsMin = Number(bands.needsImprovementMin ?? 50);

  if (percentage >= strongMin) return 'STRONGLY_PREPARED';
  if (percentage >= prepMin) return 'PREPARED';
  if (percentage >= needsMin) return 'NEEDS_IMPROVEMENT';
  return 'FOUNDATION_RECOMMENDED';
}

function normalizeSubmittedMcqIndex(sub = {}, options = []) {
  if (!sub || typeof sub !== 'object') return null;

  // When selectedIndex is explicitly provided (including null, invalid, or out-of-range),
  // return it only if valid and never fall through to textAnswer or other text fields.
  if (Object.prototype.hasOwnProperty.call(sub, 'selectedIndex') && sub.selectedIndex !== undefined) {
    if (Number.isInteger(sub.selectedIndex) && sub.selectedIndex >= 0 && sub.selectedIndex < options.length) {
      return sub.selectedIndex;
    }
    if (typeof sub.selectedIndex === 'string' && /^\d+$/.test(sub.selectedIndex.trim())) {
      const parsed = Number(sub.selectedIndex.trim());
      if (Number.isInteger(parsed) && parsed >= 0 && parsed < options.length) return parsed;
    }
    return null;
  }

  const textCandidate = String(sub.selectedText ?? sub.answerText ?? sub.textAnswer ?? '')
    .trim()
    .toLowerCase();
  if (textCandidate && Array.isArray(options) && options.length > 0) {
    const matchedIndices = [];
    for (let i = 0; i < options.length; i += 1) {
      if (String(options[i] || '').trim().toLowerCase() === textCandidate) {
        matchedIndices.push(i);
      }
    }
    if (matchedIndices.length === 1) return matchedIndices[0];
  }
  return null;
}

function normalizeSubmittedMultiIndices(sub = {}, options = []) {
  const out = new Set();
  const rawList = Array.isArray(sub.selectedIndices) ? sub.selectedIndices : [];
  for (const entry of rawList) {
    if (Number.isInteger(entry) && entry >= 0 && entry < options.length) {
      out.add(entry);
    } else if (typeof entry === 'string' && /^\d+$/.test(entry.trim())) {
      const idx = Number(entry.trim());
      if (idx >= 0 && idx < options.length) out.add(idx);
    } else if (typeof entry === 'string' && Array.isArray(options)) {
      const clean = entry.trim().toLowerCase();
      const idx = options.findIndex((o) => String(o || '').trim().toLowerCase() === clean);
      if (idx !== -1) out.add(idx);
    }
  }
  return Array.from(out).sort((a, b) => a - b);
}

function normalizeSubmittedBoolean(sub = {}) {
  if (typeof sub.booleanAnswer === 'boolean') return sub.booleanAnswer;
  if (sub.booleanAnswer === 1) return true;
  if (sub.booleanAnswer === 0) return false;
  if (typeof sub.booleanAnswer === 'string') {
    const clean = sub.booleanAnswer.trim().toLowerCase();
    if (clean === 'true') return true;
    if (clean === 'false') return false;
  }
  return null;
}

function clampAwardedPoints(points, maxPoints) {
  const safeMax = Math.max(1, Number(maxPoints) || 1);
  const num = Number(points);
  if (!Number.isFinite(num)) return 0;
  return Math.min(safeMax, Math.max(0, Math.round(num * 100) / 100));
}

function gradeObjectiveQuestion(question, submitted) {
  const maxPoints = Math.max(1, Number(question.maxPoints) || 1);
  const options = Array.isArray(question.options) ? question.options : [];
  const sub = submitted || {};

  if (question.type === 'MCQ') {
    const selectedIndex = normalizeSubmittedMcqIndex(sub, options);
    const isCorrect =
      selectedIndex !== null &&
      Number.isInteger(question.correctOptionIndex) &&
      selectedIndex === question.correctOptionIndex;
    return {
      questionId: question.questionId,
      selectedIndex,
      selectedIndices: [],
      booleanAnswer: null,
      textAnswer: '',
      earnedPoints: clampAwardedPoints(isCorrect ? maxPoints : 0, maxPoints),
      maxPoints,
      isCorrect,
      evaluatorFeedback: isCorrect ? 'Correct answer.' : 'Review this core concept.',
    };
  }

  if (question.type === 'TRUE_FALSE') {
    const booleanAnswer = normalizeSubmittedBoolean(sub);
    const isCorrect =
      booleanAnswer !== null &&
      typeof question.correctBoolean === 'boolean' &&
      booleanAnswer === question.correctBoolean;
    return {
      questionId: question.questionId,
      selectedIndex: null,
      selectedIndices: [],
      booleanAnswer,
      textAnswer: '',
      earnedPoints: clampAwardedPoints(isCorrect ? maxPoints : 0, maxPoints),
      maxPoints,
      isCorrect,
      evaluatorFeedback: isCorrect ? 'Correct answer.' : 'Review this foundational statement.',
    };
  }

  if (question.type === 'MULTI_SELECT') {
    const expected = Array.isArray(question.correctOptionIndices)
      ? [...new Set(question.correctOptionIndices.filter(Number.isInteger))].sort((a, b) => a - b)
      : [];
    const picked = normalizeSubmittedMultiIndices(sub, options);

    const expectedSet = new Set(expected);
    let correctPicked = 0;
    let wrongPicked = 0;
    for (const idx of picked) {
      if (expectedSet.has(idx)) correctPicked += 1;
      else wrongPicked += 1;
    }

    const isExact =
      expected.length > 0 &&
      wrongPicked === 0 &&
      picked.length === expected.length &&
      expected.every((v, i) => picked[i] === v);

    let earnedPoints = 0;
    if (isExact) {
      earnedPoints = maxPoints;
    } else if (expected.length > 0) {
      // Partial-credit policy: net credit = max(0, (correct - wrong) / expectedCount), capped strictly below maxPoints
      const rawRatio = Math.max(0, (correctPicked - wrongPicked) / expected.length);
      earnedPoints = clampAwardedPoints(rawRatio * maxPoints, maxPoints);
      if (earnedPoints >= maxPoints) {
        earnedPoints = Math.max(0, Math.round((maxPoints - 0.01) * 100) / 100);
      }
    }

    return {
      questionId: question.questionId,
      selectedIndex: null,
      selectedIndices: picked,
      booleanAnswer: null,
      textAnswer: '',
      earnedPoints,
      maxPoints,
      isCorrect: isExact,
      evaluatorFeedback: isExact
        ? 'All required options selected accurately.'
        : wrongPicked > 0
          ? `Partial credit: matched ${correctPicked} of ${expected.length} required option(s) with ${wrongPicked} incorrect selection(s) penalized.`
          : `Partial credit: matched ${correctPicked} of ${expected.length} required option(s).`,
    };
  }

  throw new Error(`Unsupported objective question type: ${question.type}`);
}

function validateShortAnswerGrades(rawPayload, shortItems) {
  if (!rawPayload || !Array.isArray(rawPayload.grades)) {
    throw new AiProviderError('AI_SCHEMA_VALIDATION_FAILED', 'Short-answer grading missing "grades" array.', 502);
  }
  const byId = new Map();
  for (const g of rawPayload.grades) {
    if (!g || !g.questionId) continue;
    byId.set(String(g.questionId), g);
  }

  return shortItems.map((item) => {
    const graded = byId.get(String(item.questionId));
    if (!graded) {
      throw new AiProviderError(
        'AI_SCHEMA_VALIDATION_FAILED',
        `Missing grade for short-answer questionId ${item.questionId}.`,
        502
      );
    }
    const rawPts = Number(graded.earnedPoints);
    if (Number.isNaN(rawPts) || rawPts < 0 || rawPts > item.maxPoints) {
      throw new AiProviderError(
        'AI_SCHEMA_VALIDATION_FAILED',
        `Out-of-bounds score ${graded.earnedPoints} for questionId ${item.questionId} (max ${item.maxPoints}).`,
        502
      );
    }
    const feedback = String(graded.feedback || '').trim();
    if (!feedback) {
      throw new AiProviderError(
        'AI_SCHEMA_VALIDATION_FAILED',
        `Empty grading feedback for questionId ${item.questionId}.`,
        502
      );
    }
    return {
      questionId: item.questionId,
      earnedPoints: Math.round(rawPts * 100) / 100,
      feedback,
    };
  });
}

function validateGapAnalysisResponse(rawPayload, allowedCourseIds, context = {}) {
  if (!rawPayload || typeof rawPayload !== 'object') {
    throw new AiProviderError('AI_SCHEMA_VALIDATION_FAILED', 'Invalid gap analysis payload.', 502);
  }
  const explanation = String(rawPayload.explanation || '').trim();
  const detailedGapAnalysis = String(rawPayload.detailedGapAnalysis || '').trim();
  if (!explanation || !detailedGapAnalysis) {
    throw new AiProviderError('AI_SCHEMA_VALIDATION_FAILED', 'Gap analysis missing explanation text.', 502);
  }
  const strengths = Array.isArray(rawPayload.strengths)
    ? rawPayload.strengths.map((s) => String(s || '').trim()).filter(Boolean)
    : [];
  const weaknesses = Array.isArray(rawPayload.weaknesses)
    ? rawPayload.weaknesses.map((s) => String(s || '').trim()).filter(Boolean)
    : [];

  // Ensure advisor text does not contradict verified deterministic competency classifications
  const skillBreakdown = Array.isArray(context.skillBreakdown) ? context.skillBreakdown : [];
  const nonGapNames = skillBreakdown
    .filter((s) => s && (s.status === 'STRONG' || s.status === 'ADEQUATE') && s.competencyName)
    .map((s) => String(s.competencyName).trim().toLowerCase());
  const narrativeSentences = `${explanation} ${detailedGapAnalysis} ${weaknesses.join('. ')}`
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);

  for (const nonGapName of nonGapNames) {
    for (const sentence of narrativeSentences) {
      const sLower = sentence.toLowerCase();
      if (!sLower.includes(nonGapName)) continue;
      if (
        /\b(?:below\s+(?:the\s+)?threshold|is\s+weak|weakness|significant\s+gap|knowledge\s+gap|failing)\b/i.test(
          sLower
        ) &&
        !/\bnot\s+(?:a\s+)?(?:gap|weak|below)\b/i.test(sLower)
      ) {
        throw new AiProviderError(
          'AI_SCHEMA_VALIDATION_FAILED',
          `Advisor narrative misclassified passing competency "${nonGapName}" as a failing gap.`,
          502
        );
      }
    }
  }

  const missingList = Array.isArray(context.missingCompetencies) ? context.missingCompetencies : null;
  if (missingList !== null && missingList.length === 0) {
    const gapText = `${detailedGapAnalysis} ${weaknesses.join(' ')}`.toLowerCase();
    for (const nonGapName of nonGapNames) {
      if (
        weaknesses.some((w) => w.toLowerCase().includes(nonGapName)) &&
        /\b(?:weak|gap|below|fail)/i.test(gapText)
      ) {
        throw new AiProviderError(
          'AI_SCHEMA_VALIDATION_FAILED',
          `Advisor invented gap weakness for non-gap competency "${nonGapName}".`,
          502
        );
      }
    }
  }

  const reasonsByCourseId = new Map();
  if (Array.isArray(rawPayload.recommendationReasons)) {
    for (const item of rawPayload.recommendationReasons) {
      const cid = String(item?.courseId || '').trim();
      const reason = String(item?.reason || '').trim();
      if (cid && reason && allowedCourseIds.has(cid)) {
        reasonsByCourseId.set(cid, reason);
      }
    }
  }

  return {
    strengths,
    weaknesses,
    explanation,
    detailedGapAnalysis,
    reasonsByCourseId,
  };
}

/**
 * Evaluates a student's submitted assessment answers using:
 * - Deterministic backend answer keys for MCQ, MULTI_SELECT, TRUE_FALSE
 * - Optional AI rubric-assisted evaluation for legacy SHORT_ANSWER items (non-blocking fallback if AI unavailable)
 * - Competency-based prerequisite recommendation resolution
 * - Non-blocking Ollama learning-objective-grounded explanation & gap analysis with deterministic fallback
 */
async function evaluateAttempt({
  attempt,
  course,
  profile,
  submittedAnswers = [],
  questionObjectivesBySourceId = null,
  studentProfile = null,
  recommendationOptions = {},
  llmCall = generateStructuredJson,
  recommendFn = recommendPrerequisiteCourses,
  fetchImpl,
  logWriter,
}) {
  const startedAt = Date.now();
  const submittedByQId = new Map(
    (submittedAnswers || []).map((a) => [String(a.questionId), a])
  );

  const shortItems = [];
  const gradedAnswersById = new Map();
  let totalTokenUsage = { promptTokens: 0, outputTokens: 0, totalTokens: 0 };
  let gradingPromptVersion = '';
  let lastProvider = attempt.aiMetadata?.provider || '';
  let lastModel = attempt.aiMetadata?.model || '';

  for (const q of attempt.questions || []) {
    const sub = submittedByQId.get(String(q.questionId)) || {};
    if (q.type === 'SHORT_ANSWER') {
      shortItems.push({
        questionId: q.questionId,
        prompt: q.prompt,
        competencyName: q.competencyName,
        maxPoints: q.maxPoints || 3,
        gradingRubric: q.gradingRubric,
        expectedKeyPoints: q.expectedKeyPoints || [],
        studentAnswer: String(sub.textAnswer || '').trim(),
      });
    } else {
      gradedAnswersById.set(String(q.questionId), gradeObjectiveQuestion(q, sub));
    }
  }

  // Grade legacy SHORT_ANSWER items via AI rubric evaluation cleanly (non-blocking if Ollama is unavailable)
  const nonEmptyShort = shortItems.filter((s) => s.studentAnswer.length > 0);
  if (nonEmptyShort.length > 0) {
    try {
      const shortPrompt = buildShortAnswerGradingPrompt({
        courseTitle: course.title,
        shortItems: nonEmptyShort,
      });
      const shortRes = await llmCall({
        operation: 'ANSWER_GRADING',
        courseId: course._id,
        attemptId: attempt._id,
        promptVersion: shortPrompt.promptVersion,
        systemInstruction: shortPrompt.systemInstruction,
        userPrompt: shortPrompt.userPrompt,
        temperature: 0.2,
        validateSchema: (raw) => validateShortAnswerGrades(raw, nonEmptyShort),
        fetchImpl,
        logWriter,
      });

      gradingPromptVersion = shortRes.metadata?.promptVersion || '';
      lastProvider = shortRes.metadata?.provider || lastProvider;
      lastModel = shortRes.metadata?.model || lastModel;
      totalTokenUsage.promptTokens += shortRes.metadata?.tokenUsage?.promptTokens || 0;
      totalTokenUsage.outputTokens += shortRes.metadata?.tokenUsage?.outputTokens || 0;
      totalTokenUsage.totalTokens += shortRes.metadata?.tokenUsage?.totalTokens || 0;

      const gradeMap = new Map(shortRes.data.map((g) => [String(g.questionId), g]));
      for (const item of nonEmptyShort) {
        const g = gradeMap.get(String(item.questionId));
        gradedAnswersById.set(String(item.questionId), {
          questionId: item.questionId,
          selectedIndex: null,
          selectedIndices: [],
          booleanAnswer: null,
          textAnswer: item.studentAnswer,
          earnedPoints: g.earnedPoints,
          maxPoints: item.maxPoints,
          isCorrect: g.earnedPoints >= item.maxPoints * 0.6,
          evaluatorFeedback: g.feedback,
        });
      }
    } catch (_shortErr) {
      for (const item of nonEmptyShort) {
        gradedAnswersById.set(String(item.questionId), {
          questionId: item.questionId,
          selectedIndex: null,
          selectedIndices: [],
          booleanAnswer: null,
          textAnswer: item.studentAnswer,
          earnedPoints: 0,
          maxPoints: item.maxPoints,
          isCorrect: false,
          evaluatorFeedback:
            'Automated AI evaluation was temporarily unavailable; objective items were scored deterministically.',
        });
      }
    }
  }

  for (const blankItem of shortItems.filter((s) => s.studentAnswer.length === 0)) {
    gradedAnswersById.set(String(blankItem.questionId), {
      questionId: blankItem.questionId,
      selectedIndex: null,
      selectedIndices: [],
      booleanAnswer: null,
      textAnswer: '',
      earnedPoints: 0,
      maxPoints: blankItem.maxPoints,
      isCorrect: false,
      evaluatorFeedback: 'No response submitted.',
    });
  }

  const qualityNotices = [];
  const flaggedByQuestionId = new Map();
  for (const q of attempt.questions || []) {
    const issue = inspectQuestionQualityIssue(q);
    if (issue) {
      flaggedByQuestionId.set(String(q.questionId), issue);
      qualityNotices.push(`${q.competencyName || q.competencyKey}: ${issue.message}`);
      const ans = gradedAnswersById.get(String(q.questionId));
      if (ans) {
        ans.evaluatorFeedback = `${ans.evaluatorFeedback} [Flagged for quality review]`.trim();
      }
    }
  }

  const orderedAnswers = (attempt.questions || []).map((q) => {
    const ans = gradedAnswersById.get(String(q.questionId));
    ans.earnedPoints = clampAwardedPoints(ans.earnedPoints, ans.maxPoints || q.maxPoints || 1);
    return ans;
  });
  const totalScore = Math.round(orderedAnswers.reduce((s, a) => s + (a.earnedPoints || 0), 0) * 100) / 100;
  const maxScore = orderedAnswers.reduce((s, a) => s + (a.maxPoints || 1), 0) || 1;
  const percentage = Math.round((totalScore / maxScore) * 100);
  const correctCount = orderedAnswers.filter((a) => a.isCorrect).length;
  const incorrectCount = orderedAnswers.length - correctCount;

  // Skill-by-skill competency aggregation
  const verifiedCompetencies = Array.isArray(profile?.requiredCompetencies) ? profile.requiredCompetencies : [];
  const masteryThresholds = new Map(
    verifiedCompetencies.map((c) => [c.key, Number(c.minimumMastery ?? 60)])
  );
  const compBuckets = new Map();
  for (const q of attempt.questions || []) {
    const qIdStr = String(q.questionId);
    const ans = gradedAnswersById.get(qIdStr);
    const isFlagged = flaggedByQuestionId.has(qIdStr);
    const qMaxPts = Number(q.maxPoints) || ans?.maxPoints || 1;
    const qEarnedPts = Number(ans?.earnedPoints) || 0;

    if (!compBuckets.has(q.competencyKey)) {
      compBuckets.set(q.competencyKey, {
        competencyKey: q.competencyKey,
        competencyName: q.competencyName,
        earnedPoints: 0,
        maxPoints: 0,
        validEarnedPoints: 0,
        validMaxPoints: 0,
        flaggedCount: 0,
      });
    }
    const b = compBuckets.get(q.competencyKey);
    b.earnedPoints += qEarnedPts;
    b.maxPoints += qMaxPts;
    if (isFlagged) {
      b.flaggedCount += 1;
    } else {
      b.validEarnedPoints += qEarnedPts;
      b.validMaxPoints += qMaxPts;
    }
  }

  const skillBreakdown = [];
  const missingCompetencies = [];
  for (const b of compBuckets.values()) {
    const pct = b.maxPoints > 0 ? Math.round((b.earnedPoints / b.maxPoints) * 100) : 0;
    const minMastery = masteryThresholds.get(b.competencyKey) ?? 60;
    let status = pct >= 80 ? 'STRONG' : pct >= minMastery ? 'ADEQUATE' : 'GAP';

    // Never label a competency weak solely due to a quality-flagged question
    if (status === 'GAP' && b.flaggedCount > 0) {
      const validPct = b.validMaxPoints > 0 ? Math.round((b.validEarnedPoints / b.validMaxPoints) * 100) : null;
      if (validPct === null || validPct >= minMastery) {
        status = 'ADEQUATE';
        qualityNotices.push(
          `Competency "${b.competencyName}" includes ${b.flaggedCount} flagged item(s) and was not classified as a student knowledge gap solely from flagged item(s).`
        );
      }
    }

    if (status === 'GAP') {
      missingCompetencies.push(b.competencyName);
    }
    skillBreakdown.push({
      competencyKey: b.competencyKey,
      competencyName: b.competencyName,
      earnedPoints: Math.round(b.earnedPoints * 100) / 100,
      maxPoints: b.maxPoints,
      percentage: pct,
      minimumMastery: minMastery,
      status,
      flaggedQuestionCount: b.flaggedCount,
    });
  }

  const bands = attempt.readinessBandsSnapshot || {};
  const readinessLevel = resolveReadinessLevel(percentage, bands);
  const passingThreshold = Number(attempt.passingThresholdSnapshot ?? 70);
  const isPrepared = percentage >= passingThreshold;

  // Resolve real catalog prerequisite courses when student needs preparation
  const candidateRecommendations =
    !isPrepared || missingCompetencies.length > 0
      ? await recommendFn({
          course,
          profile,
          missingCompetencies:
            missingCompetencies.length > 0
              ? missingCompetencies
              : skillBreakdown.filter((s) => s.percentage < 80).map((s) => s.competencyName),
          studentProfile,
          ...recommendationOptions,
        })
      : [];

  const verifiedObjectives = Array.isArray(profile?.learningObjectives)
    ? profile.learningObjectives.map((o) => String(o || '').trim()).filter(Boolean)
    : [];

  const questionObjectives = (attempt.questions || []).map((q) => {
    const qIdStr = String(q.questionId);
    const ans = gradedAnswersById.get(qIdStr);
    const directObj = String(q.learningObjective || '').trim();
    const lookupObj =
      !directObj && questionObjectivesBySourceId instanceof Map && q.sourceQuestionId
        ? String(questionObjectivesBySourceId.get(String(q.sourceQuestionId)) || '').trim()
        : '';
    return {
      competencyName: q.competencyName,
      learningObjective: directObj || lookupObj,
      isCorrect: Boolean(ans?.isCorrect),
      flaggedForQualityReview: flaggedByQuestionId.has(qIdStr),
    };
  });

  const allowedCourseIds = new Set(candidateRecommendations.map((r) => String(r.courseId)));
  const gapPrompt = buildGapAnalysisPrompt({
    course,
    percentage,
    readinessLevel,
    passingThreshold,
    skillBreakdown,
    missingCompetencies,
    candidateRecommendations,
    learningObjectives: verifiedObjectives,
    questionObjectives,
    qualityNotices,
  });

  let explanationStatus = EXPLANATION_STATUS.PENDING;
  let explanationFallbackReason = '';
  let gapData;

  try {
    const gapRes = await llmCall({
      operation: 'RECOMMENDATION_EXPLANATION',
      courseId: course._id,
      attemptId: attempt._id,
      promptVersion: gapPrompt.promptVersion,
      systemInstruction: gapPrompt.systemInstruction,
      userPrompt: gapPrompt.userPrompt,
      temperature: 0.25,
      validateSchema: (raw) =>
        validateGapAnalysisResponse(raw, allowedCourseIds, {
          percentage,
          passingThreshold,
          readinessLevel,
          skillBreakdown,
          missingCompetencies,
        }),
      fetchImpl,
      logWriter,
    });

    explanationStatus = EXPLANATION_STATUS.COMPLETED;
    gapData = gapRes.data;
    gradingPromptVersion = gapRes.metadata?.promptVersion || gapPrompt.promptVersion;
    lastProvider = gapRes.metadata?.provider || lastProvider;
    lastModel = gapRes.metadata?.model || lastModel;
    totalTokenUsage.promptTokens += gapRes.metadata?.tokenUsage?.promptTokens || 0;
    totalTokenUsage.outputTokens += gapRes.metadata?.tokenUsage?.outputTokens || 0;
    totalTokenUsage.totalTokens += gapRes.metadata?.tokenUsage?.totalTokens || 0;
  } catch (err) {
    explanationStatus = EXPLANATION_STATUS.FALLBACK;
    explanationFallbackReason = String(err?.code || 'AI_EXPLANATION_UNAVAILABLE');
    gapData = buildDeterministicFallbackGapAnalysis({
      course,
      percentage,
      passingThreshold,
      skillBreakdown,
      missingCompetencies,
      learningObjectives: verifiedObjectives,
      qualityNotices,
    });
  }

  const finalRecommendations = candidateRecommendations.map((rec) => ({
    course: rec.course,
    title: rec.title,
    category: rec.category,
    level: rec.level,
    levelTier: rec.levelTier,
    duration: rec.duration,
    durationUnit: rec.durationUnit,
    price: rec.price,
    currency: rec.currency,
    missingCompetencies: rec.missingCompetencies,
    reason: gapData.reasonsByCourseId.get(String(rec.courseId)) || rec.reason,
    priority: rec.priority,
    isEligible: rec.isEligible,
  }));

  return {
    answers: orderedAnswers,
    evaluation: {
      totalScore,
      maxScore,
      percentage,
      correctCount,
      incorrectCount,
      readinessLevel,
      isPrepared,
      strengths: gapData.strengths,
      weaknesses: gapData.weaknesses,
      missingCompetencies,
      skillBreakdown,
      qualityNotices,
      explanation: gapData.explanation,
      detailedGapAnalysis: gapData.detailedGapAnalysis,
      explanationStatus,
    },
    recommendations: finalRecommendations,
    gradingMetadata: {
      provider: lastProvider,
      model: lastModel,
      gradingPromptVersion,
      explanationStatus,
      explanationFallbackReason,
      gradingLatencyMs: Date.now() - startedAt,
      tokenUsage: totalTokenUsage,
    },
  };
}

module.exports = {
  EXPLANATION_STATUS,
  resolveReadinessLevel,
  gradeObjectiveQuestion,
  validateShortAnswerGrades,
  validateGapAnalysisResponse,
  buildQuestionFallbackExplanation,
  deriveEvaluationExplanationStatus,
  buildDeterministicFallbackGapAnalysis,
  evaluateAttempt,
};
