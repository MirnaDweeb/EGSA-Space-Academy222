const crypto = require('crypto');
const mongoose = require('mongoose');
const AiAssessmentAttempt = require('../models/AiAssessmentAttempt');
const AiAssessmentBlueprint = require('../models/AiAssessmentBlueprint');
const AiAssessmentQuestion = require('../models/AiAssessmentQuestion');
const {
  QUESTION_STATUS,
  DRAFT_QUESTION_STATUSES,
  VERIFIED_QUESTION_STATUSES,
  ACTIVE_POOL_STATUSES,
} = AiAssessmentQuestion;
const AiGenerationJob = require('../models/AiGenerationJob');
const CourseCompetencyProfile = require('../models/CourseCompetencyProfile');
const Course = require('../../student/models/Course');
const {
  buildQuestionGenerationPrompt,
  buildPoolBatchGenerationPrompt,
  buildPerAttemptBatchGenerationPrompt,
  buildReplacementQuestionPrompt,
} = require('../prompts/assessmentPrompts');
const { generateStructuredJson, AiProviderError } = require('./llmProviderService');
const { assertProfileIsAdminVerified } = require('./blueprintService');
const {
  ScientificValidationError,
  stripChoiceLabelPrefix,
  assertQuestionScientificallyValid,
} = require('./scientificValidator');

const VALID_TYPES = new Set(['MCQ', 'MULTI_SELECT', 'TRUE_FALSE', 'SHORT_ANSWER']);
const OBJECTIVE_POOL_TYPES = new Set(['MCQ', 'MULTI_SELECT', 'TRUE_FALSE']);
const VALID_DIFFICULTIES = new Set(['Easy', 'Medium', 'Hard']);
const DIFFICULTY_INPUT_MAP = Object.freeze({
  easy: 'Easy',
  beginner: 'Easy',
  medium: 'Medium',
  intermediate: 'Medium',
  hard: 'Hard',
  advanced: 'Hard',
});
const DIFFICULTY_DISPLAY_MAP = Object.freeze({
  Easy: 'Beginner',
  Medium: 'Intermediate',
  Hard: 'Advanced',
});
const PLACEHOLDER_PATTERNS = /\b(todo|tbd|insert\s+here|lorem\s+ipsum|placeholder)\b|_{3,}/i;
const ANSWER_LEAK_IN_PROMPT_PATTERN = /\b(correct answer is|answer:\s*[a-d])\b/i;
const LAZY_OPTION_PATTERNS = /^(all of the above|none of the above|both a and b|both a and c|all of these|none of these|option\s*[a-d1-4]|choice\s*[a-d1-4]|answer\s*[a-d1-4]|n\/a)$/i;

function validateQuestionScientificAndLogicalConsistency(question) {
  try {
    assertQuestionScientificallyValid(question, { checkExplanation: true });
  } catch (err) {
    if (err instanceof ScientificValidationError) {
      throw new QuestionPoolError(err.code, err.message, err.statusCode || 400);
    }
    throw err;
  }
}
const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'which', 'what', 'when', 'where',
  'from', 'into', 'does', 'are', 'was', 'were', 'how', 'why', 'can', 'not',
  'between', 'about', 'following', 'true', 'false', 'select', 'choose',
]);

function normalizeDifficultyLabel(val) {
  const key = String(val || '').trim().toLowerCase();
  return DIFFICULTY_INPUT_MAP[key] || '';
}

function normalizePromptText(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function computeContentTokens(text) {
  const norm = normalizePromptText(text);
  if (!norm) return [];
  return Array.from(
    new Set(
      norm
        .split(' ')
        .map((w) => (w.length > 4 && w.endsWith('s') && !w.endsWith('ss') && !w.endsWith('us') ? w.slice(0, -1) : w))
        .filter((w) => w.length >= 3 && !STOP_WORDS.has(w))
    )
  );
}

function collectConfiguredObjectivesAndTopics(profile = {}) {
  const objectiveSet = new Map();
  const topicSet = new Map();
  const topicRecords = [];

  for (const rawObj of profile?.learningObjectives || []) {
    const clean = String(rawObj || '').trim();
    if (clean) objectiveSet.set(normalizePromptText(clean), clean);
  }
  for (const rawTop of profile?.topicsCovered || []) {
    const clean = String(rawTop || '').trim();
    if (clean) topicSet.set(normalizePromptText(clean), clean);
  }
  for (const tc of profile?.topicConfigs || []) {
    const tName = String(tc?.topicName || '').trim();
    if (!tName) continue;
    topicSet.set(normalizePromptText(tName), tName);
    const tcObjs = [];
    for (const o of tc.learningObjectives || []) {
      const cleanObj = String(o || '').trim();
      if (cleanObj) {
        objectiveSet.set(normalizePromptText(cleanObj), cleanObj);
        tcObjs.push(cleanObj);
      }
    }
    topicRecords.push({
      topicName: tName,
      learningObjectives: tcObjs,
      competencyKeys: (tc.competencyKeys || []).map((k) => String(k || '').trim()).filter(Boolean),
    });
  }

  return {
    objectives: Array.from(objectiveSet.values()),
    objectiveMap: objectiveSet,
    topics: Array.from(topicSet.values()),
    topicMap: topicSet,
    topicRecords,
  };
}

function matchConfiguredValue(rawValue, canonicalMap, minTokenJaccard = 0.85) {
  const clean = String(rawValue || '').trim();
  if (!clean || canonicalMap.size === 0) return '';
  const norm = normalizePromptText(clean);
  if (canonicalMap.has(norm)) return canonicalMap.get(norm);

  const queryTokens = computeContentTokens(clean);
  if (queryTokens.length === 0) return '';
  let bestCanonical = '';
  let bestScore = 0;
  for (const [, canonical] of canonicalMap.entries()) {
    const candTokens = computeContentTokens(canonical);
    const score = computeJaccardSimilarity(queryTokens, candTokens);
    if (score >= minTokenJaccard && score > bestScore) {
      bestScore = score;
      bestCanonical = canonical;
    }
  }
  return bestCanonical;
}

function computePromptHash(text) {
  return crypto.createHash('sha256').update(normalizePromptText(text)).digest('hex');
}

function computePromptBigrams(text) {
  const norm = normalizePromptText(text);
  if (!norm) return [];
  const words = norm.split(' ').filter((w) => w.length >= 2);
  const shingles = new Set(words);
  for (let i = 0; i < words.length - 1; i += 1) {
    shingles.add(`${words[i]}_${words[i + 1]}`);
  }
  return Array.from(shingles);
}

function computeJaccardSimilarity(tokensA = [], tokensB = []) {
  if (!tokensA.length || !tokensB.length) return 0;
  const setA = new Set(tokensA);
  const setB = new Set(tokensB);
  let intersection = 0;
  for (const t of setA) {
    if (setB.has(t)) intersection += 1;
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

class QuestionPoolError extends Error {
  constructor(code, message, statusCode = 400, details = null) {
    super(message);
    this.name = 'QuestionPoolError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

/**
 * Resolves exact per-competency question targets summing to blueprint.questionCount.
 * Uses explicit blueprint.competencyDistribution when set; otherwise allocates
 * deterministically proportional to requiredCompetencies[].weight.
 */
function resolveCompetencyTargets(profile, blueprint) {
  const comps = Array.isArray(profile?.requiredCompetencies) ? profile.requiredCompetencies : [];
  const qCount = Number(blueprint?.questionCount) || 0;
  if (comps.length === 0 || qCount <= 0) return [];

  const compByKey = new Map(comps.map((c) => [String(c.key).trim(), c]));
  const explicit = Array.isArray(blueprint?.competencyDistribution)
    ? blueprint.competencyDistribution
    : [];

  if (explicit.length > 0) {
    return explicit.map((item) => {
      const k = String(item.competencyKey).trim();
      const found = compByKey.get(k);
      return {
        competencyKey: k,
        competencyName: found?.name || k,
        count: Number(item.count || 0),
      };
    });
  }

  // Largest-remainder deterministic proportional allocation by weight
  const totalWeight = comps.reduce((sum, c) => sum + Math.max(0.1, Number(c.weight) || 1), 0);
  const rawAlloc = comps.map((c, idx) => {
    const w = Math.max(0.1, Number(c.weight) || 1);
    const exact = (w / totalWeight) * qCount;
    const base = Math.floor(exact);
    return {
      idx,
      competencyKey: String(c.key).trim(),
      competencyName: c.name,
      count: base,
      remainder: exact - base,
    };
  });

  let remaining = qCount - rawAlloc.reduce((s, r) => s + r.count, 0);
  const byRem = [...rawAlloc].sort((a, b) => (b.remainder !== a.remainder ? b.remainder - a.remainder : a.idx - b.idx));
  for (let i = 0; i < remaining; i += 1) {
    byRem[i % byRem.length].count += 1;
  }
  return rawAlloc.map(({ competencyKey, competencyName, count }) => ({
    competencyKey,
    competencyName,
    count,
  }));
}

/**
 * Deterministically validates a single objective pool question candidate independent of LLM self-checks.
 */
function validateQuestionCandidate(
  rawQ,
  {
    profile,
    expectedSlot = null,
    fallbackSlot = null,
    existingQuestions = [],
    requireVerifiedObjective = false,
    requireVerifiedTopic = false,
  } = {}
) {
  if (!rawQ || typeof rawQ !== 'object') {
    throw new QuestionPoolError('INVALID_QUESTION_STRUCTURE', 'Question payload must be an object.', 400);
  }

  const type = String(rawQ.type || '').trim();
  if (type === 'SHORT_ANSWER') {
    throw new QuestionPoolError(
      'SHORT_ANSWER_GENERATION_DISABLED',
      'New SHORT_ANSWER generation is disabled until deterministic grading is implemented.',
      400
    );
  }
  if (!OBJECTIVE_POOL_TYPES.has(type)) {
    throw new QuestionPoolError('INVALID_QUESTION_TYPE', `Unsupported objective question type "${type}".`, 400);
  }

  const difficulty = normalizeDifficultyLabel(rawQ.difficulty);
  if (!VALID_DIFFICULTIES.has(difficulty)) {
    throw new QuestionPoolError('INVALID_DIFFICULTY', `Invalid difficulty "${rawQ.difficulty}".`, 400);
  }

  const validCompetencies = new Map(
    (profile?.requiredCompetencies || []).map((c) => [String(c.key).trim(), c.name])
  );
  const competencyKey = String(rawQ.competencyKey || '').trim();
  if (!validCompetencies.has(competencyKey)) {
    throw new QuestionPoolError(
      'UNVERIFIED_COMPETENCY',
      `Question references unverified competencyKey "${competencyKey}".`,
      400
    );
  }

  const normalizedSlotDiff = expectedSlot?.difficulty ? normalizeDifficultyLabel(expectedSlot.difficulty) : '';
  if (expectedSlot) {
    if (expectedSlot.competencyKey && competencyKey !== expectedSlot.competencyKey) {
      throw new QuestionPoolError(
        'SLOT_MISMATCH',
        `Expected competencyKey "${expectedSlot.competencyKey}", got "${competencyKey}".`,
        400
      );
    }
    if (normalizedSlotDiff && difficulty !== normalizedSlotDiff) {
      throw new QuestionPoolError(
        'SLOT_MISMATCH',
        `Expected difficulty "${normalizedSlotDiff}", got "${difficulty}".`,
        400
      );
    }
    if (expectedSlot.type && type !== expectedSlot.type) {
      throw new QuestionPoolError(
        'SLOT_MISMATCH',
        `Expected type "${expectedSlot.type}", got "${type}".`,
        400
      );
    }
  }

  const prompt = String(rawQ.prompt || '').trim();
  if (prompt.length < 20 || prompt.length > 600) {
    throw new QuestionPoolError(
      'QUESTION_CLARITY_FAILED',
      'Question prompt must be between 20 and 600 characters.',
      400
    );
  }
  if (PLACEHOLDER_PATTERNS.test(prompt) || ANSWER_LEAK_IN_PROMPT_PATTERN.test(prompt)) {
    throw new QuestionPoolError('QUESTION_CLARITY_FAILED', 'Question prompt contains placeholder or answer-leakage text.', 400);
  }

  const explanation = String(rawQ.explanation || '').trim();
  if (explanation.length < 15 || PLACEHOLDER_PATTERNS.test(explanation)) {
    throw new QuestionPoolError(
      'MISSING_EXPLANATION',
      'Each question requires a clear educational explanation (at least 15 characters).',
      400
    );
  }
  if (normalizePromptText(explanation) === normalizePromptText(prompt)) {
    throw new QuestionPoolError(
      'MISSING_EXPLANATION',
      'Question explanation must not simply repeat the question prompt.',
      400
    );
  }

  // Verified learning objective & topic validation (rejects invented/unsupported objectives)
  const configured = collectConfiguredObjectivesAndTopics(profile);
  const rawObj = String(rawQ.learningObjective || '').trim();
  const slotObj = String(fallbackSlot?.learningObjective || expectedSlot?.learningObjective || '').trim();
  let resolvedObjective = '';
  if (configured.objectiveMap.size > 0 && (requireVerifiedObjective || rawObj)) {
    resolvedObjective = matchConfiguredValue(rawObj, configured.objectiveMap, 0.85);
    if (!resolvedObjective && slotObj) {
      // Allow minor 3B rewording to snap cleanly to the slot's canonical verified objective,
      // while still rejecting completely unrelated invented objectives.
      const canonicalSlotObj = matchConfiguredValue(slotObj, configured.objectiveMap, 0.85) || slotObj;
      if (!rawObj) {
        resolvedObjective = canonicalSlotObj;
      } else {
        const rawTokens = computeContentTokens(rawObj);
        const slotTokens = computeContentTokens(canonicalSlotObj);
        if (computeJaccardSimilarity(rawTokens, slotTokens) >= 0.3) {
          resolvedObjective = canonicalSlotObj;
        }
      }
    }
    if (!resolvedObjective) {
      throw new QuestionPoolError(
        'UNVERIFIED_LEARNING_OBJECTIVE',
        rawObj
          ? `Question learningObjective "${rawObj}" is not in configured learning objectives.`
          : 'Question must specify a verified configured learningObjective.',
        400
      );
    }
  } else {
    resolvedObjective = rawObj || slotObj;
  }

  const rawTopic = String(rawQ.topic || '').trim();
  const slotTopic = String(fallbackSlot?.topic || expectedSlot?.topic || '').trim();
  let resolvedTopic = '';
  if (configured.topicMap.size > 0 && (requireVerifiedTopic || rawTopic)) {
    resolvedTopic = matchConfiguredValue(rawTopic, configured.topicMap, 0.8);
    if (!resolvedTopic && slotTopic) {
      const canonicalSlotTopic = matchConfiguredValue(slotTopic, configured.topicMap, 0.8) || slotTopic;
      if (!rawTopic) {
        resolvedTopic = canonicalSlotTopic;
      } else {
        const rawTokens = computeContentTokens(rawTopic);
        const slotTokens = computeContentTokens(canonicalSlotTopic);
        if (computeJaccardSimilarity(rawTokens, slotTokens) >= 0.3) {
          resolvedTopic = canonicalSlotTopic;
        }
      }
    }
    if (!resolvedTopic && requireVerifiedTopic) {
      throw new QuestionPoolError(
        'UNVERIFIED_TOPIC',
        rawTopic
          ? `Question topic "${rawTopic}" is not in configured assessment topics.`
          : 'Question must align with a configured assessment topic.',
        400
      );
    }
  }
  if (!resolvedTopic) {
    resolvedTopic = rawTopic || slotTopic || String(validCompetencies.get(competencyKey)).trim();
  }

  const normalizedPromptHash = computePromptHash(prompt);
  const promptBigrams = computePromptBigrams(prompt);
  const promptContentTokens = computeContentTokens(prompt);

  for (const existing of existingQuestions || []) {
    if (existing?.status && !ACTIVE_POOL_STATUSES.includes(existing.status)) {
      continue;
    }
    const existingHash = existing.normalizedPromptHash || computePromptHash(existing.prompt);
    if (existingHash === normalizedPromptHash) {
      throw new QuestionPoolError('DUPLICATE_QUESTION', 'Exact duplicate question prompt detected.', 409);
    }
    const existingBigrams =
      Array.isArray(existing.promptBigrams) && existing.promptBigrams.length > 0
        ? existing.promptBigrams
        : computePromptBigrams(existing.prompt);
    const bigramSim = computeJaccardSimilarity(promptBigrams, existingBigrams);
    const existingTokens = computeContentTokens(existing.prompt);
    const tokenSim = computeJaccardSimilarity(promptContentTokens, existingTokens);
    const minTokenLen = Math.min(promptContentTokens.length, existingTokens.length);
    const existingTokenSet = new Set(existingTokens);
    const sharedTokens = promptContentTokens.filter((t) => existingTokenSet.has(t)).length;
    const overlapCoeff = minTokenLen > 0 ? sharedTokens / minTokenLen : 0;

    if (bigramSim >= 0.65 || tokenSim >= 0.68 || (minTokenLen >= 5 && overlapCoeff >= 0.72)) {
      throw new QuestionPoolError(
        'NEAR_DUPLICATE_QUESTION',
        `Near-duplicate question detected (similarity ${Math.round(Math.max(bigramSim, tokenSim, overlapCoeff) * 100)}%).`,
        409
      );
    }
  }

  const out = {
    type,
    competencyKey,
    competencyName: validCompetencies.get(competencyKey),
    learningObjective: resolvedObjective,
    topic: resolvedTopic,
    subtopic: String(rawQ.subtopic || fallbackSlot?.subtopic || expectedSlot?.subtopic || '').trim(),
    difficulty,
    prompt,
    normalizedPromptHash,
    promptBigrams,
    options: [],
    maxPoints: 1,
    correctOptionIndex: null,
    correctOptionIndices: [],
    correctBoolean: null,
    explanation,
    gradingRubric: '',
    expectedKeyPoints: [],
  };

  if (type === 'MCQ') {
    const options = Array.isArray(rawQ.options)
      ? rawQ.options.map((o) => stripChoiceLabelPrefix(o)).filter(Boolean)
      : [];
    if (options.length !== 4) {
      throw new QuestionPoolError('INVALID_MCQ_OPTIONS', 'MCQ questions must have exactly 4 distinct options.', 400);
    }
    const distinct = new Set(options.map((o) => normalizePromptText(o)));
    if (distinct.size !== 4 || distinct.has('')) {
      throw new QuestionPoolError('INVALID_MCQ_OPTIONS', 'MCQ options must all be distinct and non-empty.', 400);
    }
    if (options.some((o) => o.length > 300 || LAZY_OPTION_PATTERNS.test(o))) {
      throw new QuestionPoolError('INVALID_MCQ_OPTIONS', 'MCQ contains invalid or generic placeholder options.', 400);
    }
    if (!Number.isInteger(rawQ.correctOptionIndex) || rawQ.correctOptionIndex < 0 || rawQ.correctOptionIndex > 3) {
      throw new QuestionPoolError('INVALID_ANSWER_KEY', 'MCQ correctOptionIndex must be an integer 0..3.', 400);
    }
    out.options = options;
    out.correctOptionIndex = rawQ.correctOptionIndex;
    out.maxPoints = 1;
  } else if (type === 'MULTI_SELECT') {
    const options = Array.isArray(rawQ.options)
      ? rawQ.options.map((o) => stripChoiceLabelPrefix(o)).filter(Boolean)
      : [];
    if (options.length < 4 || options.length > 5) {
      throw new QuestionPoolError('INVALID_OPTIONS', 'MULTI_SELECT questions must have 4 or 5 distinct options.', 400);
    }
    const distinct = new Set(options.map((o) => normalizePromptText(o)));
    if (distinct.size !== options.length || distinct.has('')) {
      throw new QuestionPoolError('INVALID_OPTIONS', 'MULTI_SELECT options must all be distinct.', 400);
    }
    if (options.some((o) => o.length > 300 || LAZY_OPTION_PATTERNS.test(o))) {
      throw new QuestionPoolError('INVALID_OPTIONS', 'MULTI_SELECT contains invalid placeholder options.', 400);
    }
    const indices = Array.isArray(rawQ.correctOptionIndices) ? [...new Set(rawQ.correctOptionIndices)] : [];
    if (
      indices.length < 2 ||
      indices.length >= options.length ||
      indices.some((i) => !Number.isInteger(i) || i < 0 || i >= options.length)
    ) {
      throw new QuestionPoolError('INVALID_ANSWER_KEY', 'MULTI_SELECT requires valid correctOptionIndices.', 400);
    }
    out.options = options;
    out.correctOptionIndices = indices.sort((a, b) => a - b);
    out.maxPoints = 2;
  } else if (type === 'TRUE_FALSE') {
    if (typeof rawQ.correctBoolean !== 'boolean') {
      throw new QuestionPoolError('INVALID_ANSWER_KEY', 'TRUE_FALSE requires boolean correctBoolean.', 400);
    }
    out.options = ['True', 'False'];
    out.correctBoolean = rawQ.correctBoolean;
    out.maxPoints = 1;
  }

  validateQuestionScientificAndLogicalConsistency({
    type: out.type,
    prompt: out.prompt,
    options: out.options,
    correctOptionIndex: out.correctOptionIndex,
    correctOptionIndices: out.correctOptionIndices,
    correctBoolean: out.correctBoolean,
    explanation: out.explanation,
  });

  return out;
}

function nChooseK(n, k) {
  if (k < 0 || k > n) return 0;
  if (k === 0 || k === n) return 1;
  const eff = Math.min(k, n - k);
  let res = 1;
  for (let i = 1; i <= eff; i += 1) {
    res = Math.round((res * (n - eff + i)) / i);
    if (!Number.isSafeInteger(res)) return Number.MAX_SAFE_INTEGER;
  }
  return res;
}

/**
 * Exact stratum-compressed feasibility solver for pool assembly.
 * Distinguishes:
 * - 'FEASIBLE' (proven valid set exists, with witness allocation & verified combination count)
 * - 'INFEASIBLE' (proven impossible to satisfy competency, difficulty, and type distributions simultaneously)
 * - 'UNKNOWN' (solver exceeded node/time budget — never misreported as INSUFFICIENT_APPROVED_QUESTIONS)
 */
function evaluatePoolFeasibility({
  allQuestions = [],
  profile,
  blueprint,
  maxNodes = 200000,
  maxMs = 250,
} = {}) {
  const byStatus = {
    DRAFT_AUTO: 0,
    ADMIN_VERIFIED: 0,
    DRAFT_AI: 0,
    APPROVED: 0,
    REJECTED: 0,
    ARCHIVED: 0,
  };
  const approved = [];
  let draftTotalCount = 0;
  for (const q of allQuestions) {
    if (q?.status && Object.prototype.hasOwnProperty.call(byStatus, q.status)) {
      byStatus[q.status] += 1;
    }
    if (VERIFIED_QUESTION_STATUSES.includes(q?.status)) {
      approved.push(q);
    } else if (DRAFT_QUESTION_STATUSES.includes(q?.status)) {
      draftTotalCount += 1;
    }
  }

  const compTargets = resolveCompetencyTargets(profile, blueprint);
  const dd = blueprint?.difficultyDistribution || {};
  const td = blueprint?.typeDistribution || {};

  const reqComp = new Map(compTargets.map((c) => [c.competencyKey, c.count]));
  const reqDiff = new Map([
    ['Easy', Number(dd.easy) || 0],
    ['Medium', Number(dd.medium) || 0],
    ['Hard', Number(dd.hard) || 0],
  ]);
  const reqType = new Map([
    ['MCQ', Number(td.mcq) || 0],
    ['MULTI_SELECT', Number(td.multiSelect) || 0],
    ['TRUE_FALSE', Number(td.trueFalse) || 0],
    ['SHORT_ANSWER', Number(td.shortAnswer) || 0],
  ]);

  const byCompetency = {};
  for (const c of compTargets) {
    byCompetency[c.competencyKey] = {
      competencyKey: c.competencyKey,
      competencyName: c.competencyName,
      required: c.count,
      approved: 0,
      draft: 0,
    };
  }
  const byDifficulty = {
    Easy: { required: reqDiff.get('Easy'), approved: 0, draft: 0 },
    Medium: { required: reqDiff.get('Medium'), approved: 0, draft: 0 },
    Hard: { required: reqDiff.get('Hard'), approved: 0, draft: 0 },
  };
  const byType = {
    MCQ: { required: reqType.get('MCQ'), approved: 0, draft: 0 },
    MULTI_SELECT: { required: reqType.get('MULTI_SELECT'), approved: 0, draft: 0 },
    TRUE_FALSE: { required: reqType.get('TRUE_FALSE'), approved: 0, draft: 0 },
    SHORT_ANSWER: { required: reqType.get('SHORT_ANSWER'), approved: 0, draft: 0 },
  };

  const configured = collectConfiguredObjectivesAndTopics(profile);
  const byTopic = {};
  for (const tName of configured.topics) {
    byTopic[tName] = { topicName: tName, approved: 0, draft: 0, total: 0 };
  }

  for (const q of allQuestions) {
    if (!ACTIVE_POOL_STATUSES.includes(q?.status)) continue;
    const field = VERIFIED_QUESTION_STATUSES.includes(q.status) ? 'approved' : 'draft';
    if (byCompetency[q.competencyKey]) byCompetency[q.competencyKey][field] += 1;
    if (byDifficulty[q.difficulty]) byDifficulty[q.difficulty][field] += 1;
    if (byType[q.type]) byType[q.type][field] += 1;

    const matchedTopic =
      matchConfiguredValue(q.topic, configured.topicMap, 0.8) ||
      String(q.topic || '').trim() ||
      String(q.competencyName || 'General').trim();
    if (!byTopic[matchedTopic]) {
      byTopic[matchedTopic] = { topicName: matchedTopic, approved: 0, draft: 0, total: 0 };
    }
    byTopic[matchedTopic][field] += 1;
    byTopic[matchedTopic].total += 1;
  }

  const deficits = [];
  for (const c of Object.values(byCompetency)) {
    if (c.approved < c.required) {
      deficits.push({ dimension: 'competency', key: c.competencyKey, missing: c.required - c.approved });
    }
  }
  for (const [k, v] of Object.entries(byDifficulty)) {
    if (v.approved < v.required) {
      deficits.push({ dimension: 'difficulty', key: k, missing: v.required - v.approved });
    }
  }
  for (const [k, v] of Object.entries(byType)) {
    if (v.approved < v.required) {
      deficits.push({ dimension: 'type', key: k, missing: v.required - v.approved });
    }
  }

  const qCount = Number(blueprint?.questionCount) || 0;
  const poolMult = Number(blueprint?.poolGeneration?.poolMultiplier) || 2;
  const targetPoolSize = Number(blueprint?.poolGeneration?.targetPoolSize) || qCount * poolMult;
  const byDifficultyDisplay = {
    Beginner: byDifficulty.Easy,
    Intermediate: byDifficulty.Medium,
    Advanced: byDifficulty.Hard,
  };

  const baseResult = {
    byStatus,
    byCompetency,
    byDifficulty,
    byDifficultyDisplay,
    byType,
    byTopic,
    acceptedCount: approved.length,
    verifiedCount: approved.length,
    draftCount: draftTotalCount,
    totalPoolCount: approved.length + draftTotalCount,
    rejectedCount: byStatus.REJECTED,
    deficits,
    questionCount: qCount,
    targetPoolSize,
    recommendedPoolSize: qCount * 2,
  };

  if (deficits.length > 0 || approved.length < baseResult.questionCount) {
    return {
      ...baseResult,
      feasibilityStatus: 'INFEASIBLE',
      poolReadiness: 'NOT_READY',
      canAssembleValidSet: false,
      verifiedCombinationLowerBound: 0,
      witnessAllocation: null,
    };
  }

  // Compress approved questions into strata (competencyKey, difficulty, type)
  const stratumMap = new Map();
  for (const q of approved) {
    const ck = String(q.competencyKey || '').trim();
    const df = String(q.difficulty || '').trim();
    const tp = String(q.type || '').trim();
    if ((reqComp.get(ck) || 0) === 0 || (reqDiff.get(df) || 0) === 0 || (reqType.get(tp) || 0) === 0) {
      continue;
    }
    const key = `${ck}|${df}|${tp}`;
    if (!stratumMap.has(key)) {
      stratumMap.set(key, { key, competencyKey: ck, difficulty: df, type: tp, capacity: 0 });
    }
    stratumMap.get(key).capacity += 1;
  }

  const strata = Array.from(stratumMap.values());
  // Order tightest strata first for fast pruning
  strata.sort((a, b) => a.capacity - b.capacity);

  // Build suffix capacity upper bounds for exact branch-and-bound pruning
  const suffixComp = new Array(strata.length + 1).fill(null).map(() => new Map());
  const suffixDiff = new Array(strata.length + 1).fill(null).map(() => new Map());
  const suffixType = new Array(strata.length + 1).fill(null).map(() => new Map());

  for (let i = strata.length - 1; i >= 0; i -= 1) {
    const s = strata[i];
    suffixComp[i] = new Map(suffixComp[i + 1]);
    suffixDiff[i] = new Map(suffixDiff[i + 1]);
    suffixType[i] = new Map(suffixType[i + 1]);
    suffixComp[i].set(s.competencyKey, (suffixComp[i].get(s.competencyKey) || 0) + s.capacity);
    suffixDiff[i].set(s.difficulty, (suffixDiff[i].get(s.difficulty) || 0) + s.capacity);
    suffixType[i].set(s.type, (suffixType[i].get(s.type) || 0) + s.capacity);
  }

  const remComp = new Map(reqComp);
  const remDiff = new Map(reqDiff);
  const remType = new Map(reqType);
  const chosen = new Array(strata.length).fill(0);

  let nodesVisited = 0;
  let timedOut = false;
  const startTime = Date.now();
  let witness = null;

  function canSatisfyRemainingFrom(idx) {
    for (const [k, need] of remComp.entries()) {
      if (need > (suffixComp[idx].get(k) || 0)) return false;
    }
    for (const [d, need] of remDiff.entries()) {
      if (need > (suffixDiff[idx].get(d) || 0)) return false;
    }
    for (const [t, need] of remType.entries()) {
      if (need > (suffixType[idx].get(t) || 0)) return false;
    }
    return true;
  }

  function backtrack(idx) {
    if (witness) return true;
    nodesVisited += 1;
    if (nodesVisited > maxNodes || Date.now() - startTime > maxMs) {
      timedOut = true;
      return false;
    }

    let totalLeft = 0;
    for (const v of remComp.values()) totalLeft += v;
    if (totalLeft === 0) {
      witness = strata
        .map((s, i) => ({ ...s, count: chosen[i] }))
        .filter((s) => s.count > 0);
      return true;
    }

    if (idx >= strata.length || !canSatisfyRemainingFrom(idx)) {
      return false;
    }

    const s = strata[idx];
    const maxTake = Math.min(
      s.capacity,
      remComp.get(s.competencyKey) || 0,
      remDiff.get(s.difficulty) || 0,
      remType.get(s.type) || 0
    );

    for (let take = maxTake; take >= 0; take -= 1) {
      if (take > 0) {
        remComp.set(s.competencyKey, remComp.get(s.competencyKey) - take);
        remDiff.set(s.difficulty, remDiff.get(s.difficulty) - take);
        remType.set(s.type, remType.get(s.type) - take);
        chosen[idx] = take;
      }

      if (backtrack(idx + 1)) return true;

      if (take > 0) {
        remComp.set(s.competencyKey, remComp.get(s.competencyKey) + take);
        remDiff.set(s.difficulty, remDiff.get(s.difficulty) + take);
        remType.set(s.type, remType.get(s.type) + take);
        chosen[idx] = 0;
      }
      if (timedOut) return false;
    }

    return false;
  }

  backtrack(0);

  if (witness) {
    let comboLowerBound = 1;
    for (const w of witness) {
      const ways = nChooseK(w.capacity, w.count);
      if (comboLowerBound > Math.floor(Number.MAX_SAFE_INTEGER / Math.max(1, ways))) {
        comboLowerBound = Number.MAX_SAFE_INTEGER;
        break;
      }
      comboLowerBound *= ways;
    }
    return {
      ...baseResult,
      feasibilityStatus: 'FEASIBLE',
      poolReadiness: approved.length >= targetPoolSize ? 'READY' : 'MINIMUM_READY',
      canAssembleValidSet: true,
      verifiedCombinationLowerBound: comboLowerBound,
      witnessAllocation: witness,
    };
  }

  if (timedOut) {
    return {
      ...baseResult,
      feasibilityStatus: 'UNKNOWN',
      poolReadiness: 'UNKNOWN',
      canAssembleValidSet: false,
      verifiedCombinationLowerBound: null,
      witnessAllocation: null,
    };
  }

  return {
    ...baseResult,
    feasibilityStatus: 'INFEASIBLE',
    poolReadiness: 'NOT_READY',
    canAssembleValidSet: false,
    verifiedCombinationLowerBound: 0,
    witnessAllocation: null,
  };
}

function buildDeficitSlotTargets({ existingQuestions = [], profile, blueprint, batchSize = 4, targetMult = 2, filters = {} }) {
  const safeBatchSize = Math.min(6, Math.max(1, Number(batchSize) || 4));
  const mult = Math.max(1, Number(targetMult) || 2);

  if (filters.type === 'SHORT_ANSWER') {
    throw new QuestionPoolError(
      'SHORT_ANSWER_GENERATION_DISABLED',
      'New SHORT_ANSWER generation is disabled until deterministic grading is implemented.',
      400
    );
  }

  const activeOrDraft = (existingQuestions || []).filter(
    (q) => ACTIVE_POOL_STATUSES.includes(q.status)
  );

  const compTargets = resolveCompetencyTargets(profile, blueprint);
  const dd = blueprint?.difficultyDistribution || {};
  const td = blueprint?.typeDistribution || {};

  const allowedTypes = filters.type
    ? [filters.type]
    : ['MCQ', 'MULTI_SELECT', 'TRUE_FALSE'].filter((t) => {
        const key = t === 'MCQ' ? 'mcq' : t === 'MULTI_SELECT' ? 'multiSelect' : 'trueFalse';
        return (Number(td[key]) || 0) > 0;
      });
  if (allowedTypes.length === 0) allowedTypes.push('MCQ');

  const allowedDiffs = filters.difficulty
    ? [normalizeDifficultyLabel(filters.difficulty) || filters.difficulty]
    : ['Easy', 'Medium', 'Hard'].filter((d) => (Number(dd[d.toLowerCase()]) || 0) > 0);
  if (allowedDiffs.length === 0) allowedDiffs.push('Easy', 'Medium');

  const allowedComps = filters.competencyKey
    ? compTargets.filter((c) => c.competencyKey === filters.competencyKey)
    : compTargets.filter((c) => c.count > 0);
  if (allowedComps.length === 0) {
    throw new QuestionPoolError('INVALID_COMPETENCY', 'No matching verified competency found on blueprint.', 400);
  }

  const configured = collectConfiguredObjectivesAndTopics(profile);
  const compCounts = new Map(allowedComps.map((c) => [c.competencyKey, 0]));
  const diffCounts = new Map(allowedDiffs.map((d) => [d, 0]));
  const typeCounts = new Map(allowedTypes.map((t) => [t, 0]));
  const topicCounts = new Map(configured.topics.map((t) => [t, 0]));
  const objectiveCounts = new Map(configured.objectives.map((o) => [o, 0]));

  for (const q of activeOrDraft) {
    if (compCounts.has(q.competencyKey)) compCounts.set(q.competencyKey, compCounts.get(q.competencyKey) + 1);
    if (diffCounts.has(q.difficulty)) diffCounts.set(q.difficulty, diffCounts.get(q.difficulty) + 1);
    if (typeCounts.has(q.type)) typeCounts.set(q.type, typeCounts.get(q.type) + 1);
    const mt = matchConfiguredValue(q.topic, configured.topicMap, 0.8);
    if (mt && topicCounts.has(mt)) topicCounts.set(mt, topicCounts.get(mt) + 1);
    const mo = matchConfiguredValue(q.learningObjective, configured.objectiveMap, 0.85);
    if (mo && objectiveCounts.has(mo)) objectiveCounts.set(mo, objectiveCounts.get(mo) + 1);
  }

  const subtopics = Array.isArray(blueprint?.subtopics)
    ? blueprint.subtopics.map((s) => String(s || '').trim()).filter(Boolean)
    : [];

  const slots = [];
  for (let i = 0; i < safeBatchSize; i += 1) {
    const pickedComp = [...allowedComps].sort((a, b) => {
      const defA = a.count * mult - (compCounts.get(a.competencyKey) || 0);
      const defB = b.count * mult - (compCounts.get(b.competencyKey) || 0);
      return defB - defA;
    })[0];

    const pickedDiff = [...allowedDiffs].sort((a, b) => {
      const reqA = (Number(dd[a.toLowerCase()]) || 1) * mult;
      const reqB = (Number(dd[b.toLowerCase()]) || 1) * mult;
      return reqB - (diffCounts.get(b) || 0) - (reqA - (diffCounts.get(a) || 0));
    })[0];

    const pickedType = [...allowedTypes].sort((a, b) => {
      const kA = a === 'MCQ' ? 'mcq' : a === 'MULTI_SELECT' ? 'multiSelect' : 'trueFalse';
      const kB = b === 'MCQ' ? 'mcq' : b === 'MULTI_SELECT' ? 'multiSelect' : 'trueFalse';
      const reqA = (Number(td[kA]) || 1) * mult;
      const reqB = (Number(td[kB]) || 1) * mult;
      return reqB - (typeCounts.get(b) || 0) - (reqA - (typeCounts.get(a) || 0));
    })[0];

    // Pick least-covered configured topic & objective (aligned with competencyKey when mapped)
    let pickedTopic = '';
    let pickedObjective = '';
    if (configured.topicRecords.length > 0) {
      const matchingTopics = configured.topicRecords.filter(
        (tc) => tc.competencyKeys.length === 0 || tc.competencyKeys.includes(pickedComp.competencyKey)
      );
      const candTopics = matchingTopics.length > 0 ? matchingTopics : configured.topicRecords;
      const chosenTc = [...candTopics].sort(
        (a, b) => (topicCounts.get(a.topicName) || 0) - (topicCounts.get(b.topicName) || 0)
      )[0];
      if (chosenTc) {
        pickedTopic = chosenTc.topicName;
        topicCounts.set(pickedTopic, (topicCounts.get(pickedTopic) || 0) + 1);
        const tcObjs = chosenTc.learningObjectives.length > 0 ? chosenTc.learningObjectives : configured.objectives;
        if (tcObjs.length > 0) {
          pickedObjective = [...tcObjs].sort(
            (a, b) => (objectiveCounts.get(a) || 0) - (objectiveCounts.get(b) || 0)
          )[0];
          objectiveCounts.set(pickedObjective, (objectiveCounts.get(pickedObjective) || 0) + 1);
        }
      }
    } else {
      if (configured.topics.length > 0) {
        pickedTopic = [...configured.topics].sort(
          (a, b) => (topicCounts.get(a) || 0) - (topicCounts.get(b) || 0)
        )[0];
        topicCounts.set(pickedTopic, (topicCounts.get(pickedTopic) || 0) + 1);
      }
      if (configured.objectives.length > 0) {
        pickedObjective = [...configured.objectives].sort(
          (a, b) => (objectiveCounts.get(a) || 0) - (objectiveCounts.get(b) || 0)
        )[0];
        objectiveCounts.set(pickedObjective, (objectiveCounts.get(pickedObjective) || 0) + 1);
      }
    }

    slots.push({
      competencyKey: pickedComp.competencyKey,
      competencyName: pickedComp.competencyName,
      difficulty: pickedDiff,
      type: pickedType,
      ...(pickedTopic ? { topic: pickedTopic } : {}),
      ...(subtopics.length > 0 ? { subtopic: subtopics[i % subtopics.length] } : {}),
      ...(pickedObjective ? { learningObjective: pickedObjective } : {}),
    });

    compCounts.set(pickedComp.competencyKey, (compCounts.get(pickedComp.competencyKey) || 0) + 1);
    diffCounts.set(pickedDiff, (diffCounts.get(pickedDiff) || 0) + 1);
    typeCounts.set(pickedType, (typeCounts.get(pickedType) || 0) + 1);
  }

  return slots;
}

/**
 * Generates a small batch (1-6) of objective pool questions as DRAFT_AI via Ollama.
 * Preserves all isManuallyEdited and APPROVED questions; tolerates partial batch validation failures.
 */
async function generateQuestionPoolBatch({
  course,
  profile,
  blueprint,
  adminId = null,
  batchSize = 4,
  competencyKey = '',
  difficulty = '',
  type = '',
  llmCall = generateStructuredJson,
  fetchImpl,
  logWriter,
}) {
  if (!course || !profile || !blueprint) {
    throw new QuestionPoolError('BLUEPRINT_NOT_FOUND', 'Course, profile, and blueprint are required.', 404);
  }

  const existingAll = await AiAssessmentQuestion.find({ course: course._id })
    .select('prompt normalizedPromptHash promptBigrams status competencyKey difficulty type isManuallyEdited')
    .lean();

  const slotTargets = buildDeficitSlotTargets({
    existingQuestions: existingAll,
    profile,
    blueprint,
    batchSize,
    filters: { competencyKey, difficulty, type },
  });

  const avoidPrompts = existingAll.map((q) => q.prompt).filter(Boolean);
  const { promptVersion, systemInstruction, userPrompt } = buildPoolBatchGenerationPrompt({
    course,
    profile,
    blueprint,
    slotTargets,
    avoidPrompts,
  });

  const llmRes = await llmCall({
    operation: 'QUESTION_GENERATION',
    courseId: course._id,
    promptVersion,
    systemInstruction,
    userPrompt,
    temperature: 0.45,
    validateSchema: (raw) => {
      if (!raw || !Array.isArray(raw.questions) || raw.questions.length === 0) {
        throw new AiProviderError('AI_SCHEMA_VALIDATION_FAILED', 'AI output missing non-empty "questions" array.', 502);
      }
      return raw.questions;
    },
    fetchImpl,
    logWriter,
  });

  const created = [];
  const validationErrors = [];
  let rejectedByQuality = 0;
  let skippedDuplicates = 0;
  const workingExisting = [...existingAll];

  for (let i = 0; i < llmRes.data.length; i += 1) {
    const rawCandidate = llmRes.data[i];
    const expectedSlot = slotTargets[i] || null;
    try {
      const normalized = validateQuestionCandidate(rawCandidate, {
        profile,
        expectedSlot:
          expectedSlot && rawCandidate?.competencyKey === expectedSlot.competencyKey ? expectedSlot : null,
        existingQuestions: workingExisting,
      });

      const doc = await AiAssessmentQuestion.create({
        course: course._id,
        blueprintId: blueprint._id,
        blueprintVersion: blueprint.version || 1,
        ...normalized,
        status: QUESTION_STATUS.DRAFT_AUTO,
        origin: 'AI_GENERATED',
        isManuallyEdited: false,
        qualityValidation: { passed: true, warnings: [], checkedAt: new Date() },
        createdByAdminId: adminId || null,
      });

      created.push(doc);
      workingExisting.push({
        prompt: doc.prompt,
        normalizedPromptHash: doc.normalizedPromptHash,
        promptBigrams: doc.promptBigrams,
        status: doc.status,
      });
    } catch (err) {
      if (err?.code === 'DUPLICATE_QUESTION' || err?.code === 'NEAR_DUPLICATE_QUESTION' || err?.code === 11000) {
        skippedDuplicates += 1;
      } else {
        rejectedByQuality += 1;
      }
      validationErrors.push(err?.message || 'Question candidate failed quality validation.');
    }
  }

  return {
    created,
    rejectedByQuality,
    skippedDuplicates,
    validationErrors,
    slotTargets,
    aiMetadata: llmRes.metadata,
  };
}

const activePoolJobs = new Map();
const STALE_GENERATION_LOCK_MS = 5 * 60 * 1000;

function hasGeneratedTargetCoverage(activePoolQuestions = [], profile, blueprint, targetPoolSize) {
  if (activePoolQuestions.length < targetPoolSize) return false;
  const compTargets = resolveCompetencyTargets(profile, blueprint);
  const dd = blueprint?.difficultyDistribution || {};
  const td = blueprint?.typeDistribution || {};

  const compCounts = new Map();
  const diffCounts = new Map();
  const typeCounts = new Map();
  for (const q of activePoolQuestions) {
    compCounts.set(q.competencyKey, (compCounts.get(q.competencyKey) || 0) + 1);
    diffCounts.set(q.difficulty, (diffCounts.get(q.difficulty) || 0) + 1);
    typeCounts.set(q.type, (typeCounts.get(q.type) || 0) + 1);
  }

  for (const c of compTargets) {
    if ((compCounts.get(c.competencyKey) || 0) < c.count) return false;
  }
  if ((diffCounts.get('Easy') || 0) < (Number(dd.easy) || 0)) return false;
  if ((diffCounts.get('Medium') || 0) < (Number(dd.medium) || 0)) return false;
  if ((diffCounts.get('Hard') || 0) < (Number(dd.hard) || 0)) return false;
  if ((typeCounts.get('MCQ') || 0) < (Number(td.mcq) || 0)) return false;
  if ((typeCounts.get('MULTI_SELECT') || 0) < (Number(td.multiSelect) || 0)) return false;
  if ((typeCounts.get('TRUE_FALSE') || 0) < (Number(td.trueFalse) || 0)) return false;
  return true;
}

/**
 * Automated end-to-end question-pool generation & validation pipeline.
 * Iteratively prompts Ollama (qwen2.5:3b) in small reliable batches, strictly validates every
 * candidate against schema, configured competencies/topics/learning objectives, ambiguity & duplicate
 * rules, and saves valid accepted questions as DRAFT_AUTO for Admin Review & Approval.
 * On failure mid-run, all already accepted DRAFT_AUTO questions are preserved and generation can safely resume.
 */
async function generateValidatedQuestionPool({
  course,
  profile,
  blueprint,
  adminId = null,
  trigger = 'ADMIN',
  targetMultiplier = 2,
  maxBatches = 12,
  batchSize = 3,
  isBackgroundExpansion = false,
  expansionBatchCount = 4,
  jobId: providedJobId = '',
  llmCall = generateStructuredJson,
  fetchImpl,
  logWriter,
  BlueprintModel = AiAssessmentBlueprint,
  QuestionModel = AiAssessmentQuestion,
  JobModel = AiGenerationJob,
  onCompleted = null,
}) {
  if (!course || !profile || !blueprint) {
    throw new QuestionPoolError('BLUEPRINT_NOT_FOUND', 'Course, profile, and blueprint are required.', 404);
  }
  if ((Number(blueprint?.typeDistribution?.shortAnswer) || 0) > 0) {
    throw new QuestionPoolError(
      'SHORT_ANSWER_GENERATION_DISABLED',
      'Set SHORT_ANSWER = 0 before generating an automated objective question pool.',
      400
    );
  }
  const configured = collectConfiguredObjectivesAndTopics(profile);
  if (!Array.isArray(profile.requiredCompetencies) || profile.requiredCompetencies.length === 0) {
    throw new QuestionPoolError('MISSING_COMPETENCIES', 'Configure at least one course competency before generating questions.', 400);
  }
  if (configured.objectives.length === 0) {
    throw new QuestionPoolError('MISSING_OBJECTIVES', 'Configure at least one learning objective before generating questions.', 400);
  }

  const questionCount = Number(blueprint.questionCount) || 10;
  const safeMaxBatches = Math.min(20, Math.max(1, Number(maxBatches) || 12));
  const safeBatchSize = Math.min(4, Math.max(1, Number(batchSize) || 3));
  const safeMultiplier = Math.min(6, Math.max(1, Number(targetMultiplier) || Number(blueprint?.poolGeneration?.poolMultiplier) || 2));

  const initialAll = await QuestionModel.find({ course: course._id }).lean();
  const initialActiveCount = initialAll.filter((q) => ACTIVE_POOL_STATUSES.includes(q.status)).length;
  const initialDraftCount = initialAll.filter((q) => DRAFT_QUESTION_STATUSES.includes(q.status)).length;
  const initialVerifiedCount = initialAll.filter((q) => VERIFIED_QUESTION_STATUSES.includes(q.status)).length;
  const targetPoolSize = isBackgroundExpansion
    ? initialActiveCount + Math.max(2, Number(expansionBatchCount) || 4)
    : Math.max(questionCount * safeMultiplier, questionCount);

  const effectiveCreatorId =
    adminId || blueprint.updatedByAdminId || profile.approvedByAdminId || null;

  const jobId = providedJobId || crypto.randomUUID();
  const startedAt = new Date();
  const resumingFailed = blueprint?.poolGeneration?.status === 'FAILED';
  let rejectedCount = resumingFailed ? Number(blueprint?.poolGeneration?.rejectedCount || 0) : 0;
  let duplicateCount = resumingFailed ? Number(blueprint?.poolGeneration?.duplicateCount || 0) : 0;
  let totalGenerated = resumingFailed
    ? Number(blueprint?.poolGeneration?.totalGenerated || initialActiveCount)
    : initialActiveCount;
  let attemptsCount = 0;
  let acceptedInRun = 0;
  let consecutiveZeroBatches = 0;
  const errors = [];
  const created = [];

  const persistJobState = async (jobPatch) => {
    if (!JobModel?.db || JobModel.db.readyState !== 1) return;
    await JobModel.updateOne(
      { jobId },
      {
        $setOnInsert: {
          jobId,
          course: course._id,
          blueprintId: blueprint._id,
          trigger,
          targetCount: isBackgroundExpansion ? Math.max(2, Number(expansionBatchCount) || 4) : targetPoolSize,
          triggeredByAdminId: effectiveCreatorId,
          startedAt,
        },
        $set: jobPatch,
      },
      { upsert: true }
    ).catch(() => {});
  };

  const persistPoolState = async (patch) => {
    if (!BlueprintModel?.updateOne || !blueprint?._id) return;
    const setFields = {};
    for (const [k, v] of Object.entries(patch)) {
      setFields[`poolGeneration.${k}`] = v;
    }
    setFields['poolGeneration.updatedAt'] = new Date();
    await BlueprintModel.updateOne({ _id: blueprint._id }, { $set: setFields }).catch(() => {});
  };

  await Promise.all([
    persistPoolState({
      jobId,
      status: 'GENERATING',
      trigger,
      targetPoolSize,
      poolMultiplier: safeMultiplier,
      totalGenerated,
      acceptedCount: initialActiveCount,
      draftCount: initialDraftCount,
      verifiedCount: initialVerifiedCount,
      rejectedCount,
      duplicateCount,
      attemptsCount: 0,
      maxAttempts: safeMaxBatches,
      generationErrors: [],
      lastError: '',
      startedAt,
      completedAt: null,
      triggeredByAdminId: effectiveCreatorId,
    }),
    persistJobState({
      status: 'GENERATING',
      generatedCount: 0,
      acceptedCount: 0,
      rejectedCount: 0,
      duplicateCount: 0,
      attemptsCount: 0,
      maxAttempts: safeMaxBatches,
      generationErrors: [],
      lastError: '',
    }),
  ]);

  const dd = blueprint?.difficultyDistribution || {};
  const td = blueprint?.typeDistribution || {};
  const compTargets = resolveCompetencyTargets(profile, blueprint);
  const allowedCompsSet = new Set(compTargets.filter((c) => c.count > 0).map((c) => c.competencyKey));
  const allowedDiffsSet = new Set(['Easy', 'Medium', 'Hard'].filter((d) => (Number(dd[d.toLowerCase()]) || 0) > 0));
  const allowedTypesSet = new Set(
    ['MCQ', 'MULTI_SELECT', 'TRUE_FALSE'].filter((t) => {
      const key = t === 'MCQ' ? 'mcq' : t === 'MULTI_SELECT' ? 'multiSelect' : 'trueFalse';
      return (Number(td[key]) || 0) > 0;
    })
  );

  const pushUniqueError = (msg) => {
    const clean = String(msg || '').trim();
    if (!clean) return;
    if (!errors.includes(clean)) {
      errors.push(clean);
      if (errors.length > 10) errors.shift();
    }
  };

  let providerFailed = false;
  let lastError = '';

  for (let batchIdx = 0; batchIdx < safeMaxBatches; batchIdx += 1) {
    const currentAll = await QuestionModel.find({ course: course._id })
      .select('prompt normalizedPromptHash promptBigrams status competencyKey difficulty type topic subtopic learningObjective isManuallyEdited')
      .lean();
    const currentActivePool = currentAll.filter((q) => ACTIVE_POOL_STATUSES.includes(q.status));
    const currentActiveCount = currentActivePool.length;
    const currentDraftCount = currentAll.filter((q) => DRAFT_QUESTION_STATUSES.includes(q.status)).length;
    const currentVerifiedCount = currentAll.filter((q) => VERIFIED_QUESTION_STATUSES.includes(q.status)).length;

    if (isBackgroundExpansion) {
      if (acceptedInRun >= expansionBatchCount) {
        break;
      }
    } else if (hasGeneratedTargetCoverage(currentActivePool, profile, blueprint, targetPoolSize)) {
      break;
    }

    attemptsCount += 1;
    const neededNow = isBackgroundExpansion
      ? Math.max(1, expansionBatchCount - acceptedInRun)
      : Math.max(safeBatchSize, targetPoolSize - currentActiveCount);
    const requestBatchCount = Math.min(safeBatchSize, neededNow, 4);

    const slotTargets = buildDeficitSlotTargets({
      existingQuestions: currentAll,
      profile,
      blueprint,
      batchSize: requestBatchCount,
      targetMult: Math.max(safeMultiplier, Math.ceil(targetPoolSize / Math.max(1, questionCount))),
    });

    const avoidPrompts = currentActivePool.map((q) => q.prompt).filter(Boolean);
    const { promptVersion, systemInstruction, userPrompt } = buildPoolBatchGenerationPrompt({
      course,
      profile,
      blueprint,
      slotTargets,
      avoidPrompts,
      batchIndex: batchIdx + consecutiveZeroBatches,
    });

    const batchTemperature = Math.min(0.75, 0.5 + consecutiveZeroBatches * 0.08 + (batchIdx % 3) * 0.05);

    let llmRes;
    try {
      llmRes = await llmCall({
        operation: 'QUESTION_GENERATION',
        courseId: course._id,
        promptVersion,
        systemInstruction,
        userPrompt,
        temperature: batchTemperature,
        validateSchema: (raw) => {
          if (!raw || !Array.isArray(raw.questions) || raw.questions.length === 0) {
            throw new AiProviderError('AI_SCHEMA_VALIDATION_FAILED', 'AI output missing non-empty "questions" array.', 502);
          }
          return raw.questions;
        },
        fetchImpl,
        logWriter,
      });
    } catch (err) {
      providerFailed = true;
      lastError = String(err?.message || 'Ollama question generation failed.');
      pushUniqueError(lastError);
      break;
    }

    const workingExisting = [...currentAll];
    let acceptedInBatch = 0;
    totalGenerated += llmRes.data.length;

    for (let i = 0; i < llmRes.data.length; i += 1) {
      const rawCandidate = llmRes.data[i];
      const matchedSlot =
        slotTargets.find(
          (s) =>
            s.competencyKey === String(rawCandidate?.competencyKey || '').trim() &&
            (!rawCandidate?.difficulty || s.difficulty === normalizeDifficultyLabel(rawCandidate.difficulty))
        ) ||
        slotTargets[i] ||
        null;

      try {
        const normalized = validateQuestionCandidate(rawCandidate, {
          profile,
          expectedSlot: null,
          fallbackSlot: matchedSlot,
          existingQuestions: workingExisting,
          requireVerifiedObjective: configured.objectives.length > 0,
          requireVerifiedTopic: configured.topics.length > 0,
        });

        if (allowedCompsSet.size > 0 && !allowedCompsSet.has(normalized.competencyKey)) {
          throw new QuestionPoolError(
            'DISALLOWED_COMPETENCY_ALLOCATION',
            `Competency "${normalized.competencyKey}" has 0 allocated questions in this blueprint.`,
            400
          );
        }
        if (allowedDiffsSet.size > 0 && !allowedDiffsSet.has(normalized.difficulty)) {
          throw new QuestionPoolError(
            'DISALLOWED_DIFFICULTY_ALLOCATION',
            `Difficulty "${normalized.difficulty}" has 0 allocated questions in this blueprint.`,
            400
          );
        }
        if (allowedTypesSet.size > 0 && !allowedTypesSet.has(normalized.type)) {
          throw new QuestionPoolError(
            'DISALLOWED_TYPE_ALLOCATION',
            `Question type "${normalized.type}" has 0 allocated questions in this blueprint.`,
            400
          );
        }

        // Duplicate check against active/draft pool in MongoDB (covers DRAFT_AUTO + ADMIN_VERIFIED + legacy)
        const dupExists = await QuestionModel.exists({
          course: course._id,
          normalizedPromptHash: normalized.normalizedPromptHash,
          status: { $in: ACTIVE_POOL_STATUSES },
        });
        if (dupExists) {
          throw new QuestionPoolError('DUPLICATE_QUESTION', 'Exact duplicate question prompt detected.', 409);
        }

        // CRITICAL: All newly generated questions enter strictly as DRAFT_AUTO for Admin Review.
        const doc = await QuestionModel.create({
          course: course._id,
          blueprintId: blueprint._id,
          blueprintVersion: blueprint.version || 1,
          ...normalized,
          status: QUESTION_STATUS.DRAFT_AUTO,
          origin: 'AI_GENERATED',
          isManuallyEdited: false,
          qualityValidation: { passed: true, warnings: [], checkedAt: new Date() },
          createdByAdminId: effectiveCreatorId,
        });

        created.push(doc);
        acceptedInBatch += 1;
        acceptedInRun += 1;
        workingExisting.push({
          prompt: doc.prompt,
          normalizedPromptHash: doc.normalizedPromptHash,
          promptBigrams: doc.promptBigrams,
          status: doc.status,
          competencyKey: doc.competencyKey,
          difficulty: doc.difficulty,
          type: doc.type,
          topic: doc.topic,
          subtopic: doc.subtopic,
          learningObjective: doc.learningObjective,
        });
      } catch (err) {
        if (err?.code === 'DUPLICATE_QUESTION' || err?.code === 'NEAR_DUPLICATE_QUESTION' || err?.code === 11000) {
          duplicateCount += 1;
        } else {
          rejectedCount += 1;
        }
        pushUniqueError(err?.message || 'Generated question failed validation.');
      }
    }

    if (acceptedInBatch === 0) {
      consecutiveZeroBatches += 1;
    } else {
      consecutiveZeroBatches = 0;
    }

    await Promise.all([
      persistPoolState({
        totalGenerated,
        acceptedCount: currentActiveCount + acceptedInBatch,
        draftCount: currentDraftCount + acceptedInBatch,
        verifiedCount: currentVerifiedCount,
        rejectedCount,
        duplicateCount,
        attemptsCount,
        generationErrors: [...errors],
        lastError,
      }),
      persistJobState({
        generatedCount: totalGenerated,
        acceptedCount: acceptedInRun,
        rejectedCount,
        duplicateCount,
        attemptsCount,
        generationErrors: [...errors],
        lastError,
      }),
    ]);

    if (consecutiveZeroBatches >= 4) {
      lastError =
        lastError ||
        'Stopped generation after 4 consecutive batches produced no valid unique questions.';
      pushUniqueError(lastError);
      break;
    }
  }

  const finalAll = await QuestionModel.find({ course: course._id }).lean();
  const finalActivePool = finalAll.filter((q) => ACTIVE_POOL_STATUSES.includes(q.status));
  const finalActiveCount = finalActivePool.length;
  const finalDraftCount = finalAll.filter((q) => DRAFT_QUESTION_STATUSES.includes(q.status)).length;
  const finalVerifiedCount = finalAll.filter((q) => VERIFIED_QUESTION_STATUSES.includes(q.status)).length;
  const finalFeasibility = evaluatePoolFeasibility({
    allQuestions: finalAll,
    profile,
    blueprint: {
      ...blueprint,
      poolGeneration: { ...(blueprint.poolGeneration || {}), targetPoolSize, poolMultiplier: safeMultiplier },
    },
  });

  const targetMet = isBackgroundExpansion
    ? !providerFailed && acceptedInRun > 0
    : !providerFailed && hasGeneratedTargetCoverage(finalActivePool, profile, blueprint, targetPoolSize);

  const finalStatus = targetMet ? 'READY' : 'FAILED';
  const jobFinalStatus = targetMet ? 'COMPLETED' : acceptedInRun > 0 && !providerFailed ? 'PARTIAL' : 'FAILED';
  if (finalStatus === 'FAILED' && !lastError) {
    lastError = 'Pool generation reached its safe attempt limit before satisfying target pool size and distributions.';
    pushUniqueError(lastError);
  }

  const completedAt = new Date();
  const outcome = {
    jobId,
    status: finalStatus,
    jobStatus: jobFinalStatus,
    trigger,
    targetPoolSize,
    totalGenerated,
    acceptedCount: finalActiveCount,
    draftCount: finalDraftCount,
    verifiedCount: finalVerifiedCount,
    acceptedInRun,
    rejectedCount,
    duplicateCount,
    attemptsCount,
    maxAttempts: safeMaxBatches,
    errors,
    lastError: finalStatus === 'READY' ? '' : lastError,
    created,
    poolSummary: finalFeasibility,
    startedAt,
    completedAt,
  };

  if (typeof onCompleted === 'function') {
    try {
      await onCompleted(outcome);
    } catch (hookErr) {
      const hookMsg = String(hookErr?.message || 'Post-generation hook failed.');
      pushUniqueError(hookMsg);
      lastError = hookMsg;
    }
  }

  await Promise.all([
    persistPoolState({
      status: finalStatus,
      targetPoolSize,
      poolMultiplier: safeMultiplier,
      totalGenerated,
      acceptedCount: finalActiveCount,
      draftCount: finalDraftCount,
      verifiedCount: finalVerifiedCount,
      rejectedCount,
      duplicateCount,
      attemptsCount,
      generationErrors: [...errors],
      lastError: finalStatus === 'READY' ? '' : lastError,
      completedAt,
    }),
    persistJobState({
      status: jobFinalStatus,
      generatedCount: totalGenerated,
      acceptedCount: acceptedInRun,
      rejectedCount,
      duplicateCount,
      attemptsCount,
      generationErrors: [...errors],
      lastError: finalStatus === 'READY' ? '' : lastError,
      completedAt,
    }),
  ]);

  return outcome;
}

/**
 * Enqueues a non-blocking automated pool generation (or replenishment) job per course.
 * Uses both an in-process map and an atomic MongoDB status lock so overlapping starts coalesce safely.
 */
async function startAutomatedPoolGenerationJob({
  courseId,
  adminId = null,
  trigger = 'ADMIN',
  targetMultiplier = 2,
  maxBatches = 12,
  batchSize = 3,
  isBackgroundExpansion = false,
  expansionBatchCount = 4,
  llmCall = generateStructuredJson,
  fetchImpl,
  logWriter,
  BlueprintModel = AiAssessmentBlueprint,
  ProfileModel = CourseCompetencyProfile,
  CourseModel = Course,
  QuestionModel = AiAssessmentQuestion,
  JobModel = AiGenerationJob,
  onCompleted = null,
}) {
  const cKey = String(courseId);
  if (activePoolJobs.has(cKey)) {
    return {
      alreadyRunning: true,
      status: 'GENERATING',
      jobPromise: activePoolJobs.get(cKey),
    };
  }

  const [course, profile, blueprint] = await Promise.all([
    CourseModel.findById(courseId).lean(),
    ProfileModel.findOne({ course: courseId }).lean(),
    BlueprintModel.findOne({ course: courseId }).lean(),
  ]);

  if (!course) {
    throw new QuestionPoolError('COURSE_NOT_FOUND', 'Course not found.', 404);
  }
  if (!profile || !blueprint) {
    throw new QuestionPoolError(
      'BLUEPRINT_NOT_FOUND',
      'Save the assessment configuration before generating the question pool.',
      404
    );
  }
  if ((Number(blueprint?.typeDistribution?.shortAnswer) || 0) > 0) {
    throw new QuestionPoolError(
      'SHORT_ANSWER_GENERATION_DISABLED',
      'Set SHORT_ANSWER = 0 before generating an automated objective question pool.',
      400
    );
  }
  const configured = collectConfiguredObjectivesAndTopics(profile);
  if (!Array.isArray(profile.requiredCompetencies) || profile.requiredCompetencies.length === 0) {
    throw new QuestionPoolError('MISSING_COMPETENCIES', 'Configure at least one course competency before generating questions.', 400);
  }
  if (configured.objectives.length === 0) {
    throw new QuestionPoolError('MISSING_OBJECTIVES', 'Configure at least one learning objective before generating questions.', 400);
  }

  const staleCutoff = new Date(Date.now() - STALE_GENERATION_LOCK_MS);
  const jobId = crypto.randomUUID();
  const safeMult = Math.min(6, Math.max(1, Number(targetMultiplier) || Number(blueprint?.poolGeneration?.poolMultiplier) || 2));
  const questionCount = Number(blueprint.questionCount) || 10;
  const activeNow = await QuestionModel.countDocuments({
    course: course._id,
    status: { $in: ACTIVE_POOL_STATUSES },
  });
  const targetPoolSize = isBackgroundExpansion
    ? activeNow + Math.max(2, Number(expansionBatchCount) || 4)
    : Math.max(questionCount * safeMult, questionCount);

  const claimed = await BlueprintModel.findOneAndUpdate(
    {
      _id: blueprint._id,
      $or: [
        { 'poolGeneration.status': { $nin: ['QUEUED', 'GENERATING'] } },
        { 'poolGeneration.status': { $exists: false } },
        { 'poolGeneration.updatedAt': { $lt: staleCutoff } },
        { 'poolGeneration.updatedAt': null },
      ],
    },
    {
      $set: {
        'poolGeneration.jobId': jobId,
        'poolGeneration.status': 'QUEUED',
        'poolGeneration.trigger': trigger,
        'poolGeneration.targetPoolSize': targetPoolSize,
        'poolGeneration.poolMultiplier': safeMult,
        'poolGeneration.maxAttempts': Math.min(20, Math.max(1, Number(maxBatches) || 12)),
        'poolGeneration.lastError': '',
        'poolGeneration.startedAt': new Date(),
        'poolGeneration.completedAt': null,
        'poolGeneration.updatedAt': new Date(),
        'poolGeneration.triggeredByAdminId': adminId || blueprint.updatedByAdminId || null,
      },
    },
    { new: true }
  ).lean();

  if (!claimed) {
    const latestBp = await BlueprintModel.findById(blueprint._id).lean();
    return {
      alreadyRunning: true,
      status: latestBp?.poolGeneration?.status || 'GENERATING',
      poolGeneration: latestBp?.poolGeneration || null,
      jobPromise: activePoolJobs.get(cKey) || null,
    };
  }

  if (JobModel?.db?.readyState === 1) {
    await JobModel.create({
      jobId,
      course: course._id,
      blueprintId: blueprint._id,
      trigger,
      status: 'QUEUED',
      targetCount: isBackgroundExpansion ? Math.max(2, Number(expansionBatchCount) || 4) : targetPoolSize,
      maxAttempts: Math.min(20, Math.max(1, Number(maxBatches) || 12)),
      triggeredByAdminId: adminId || blueprint.updatedByAdminId || null,
      startedAt: new Date(),
    }).catch(() => {});
  }

  const jobPromise = new Promise((resolve) => {
    setImmediate(async () => {
      try {
        const res = await generateValidatedQuestionPool({
          course,
          profile,
          blueprint: claimed,
          adminId,
          trigger,
          targetMultiplier: safeMult,
          maxBatches,
          batchSize,
          isBackgroundExpansion,
          expansionBatchCount,
          jobId,
          llmCall,
          fetchImpl,
          logWriter,
          BlueprintModel,
          QuestionModel,
          JobModel,
          onCompleted,
        });
        resolve(res);
      } catch (err) {
        const msg = String(err?.message || 'Pool generation job crashed unexpectedly.');
        await Promise.all([
          BlueprintModel.updateOne(
            { _id: blueprint._id },
            {
              $set: {
                'poolGeneration.status': 'FAILED',
                'poolGeneration.lastError': msg,
                'poolGeneration.completedAt': new Date(),
                'poolGeneration.updatedAt': new Date(),
              },
            }
          ).catch(() => {}),
          JobModel?.db?.readyState === 1
            ? JobModel.updateOne(
                { jobId },
                {
                  $set: {
                    status: 'FAILED',
                    lastError: msg,
                    completedAt: new Date(),
                  },
                }
              ).catch(() => {})
            : Promise.resolve(),
        ]);
        resolve({ status: 'FAILED', lastError: msg });
      } finally {
        activePoolJobs.delete(cKey);
      }
    });
  });

  activePoolJobs.set(cKey, jobPromise);

  return {
    alreadyRunning: false,
    status: 'QUEUED',
    jobId,
    poolGeneration: claimed.poolGeneration,
    jobPromise,
  };
}

/**
 * Non-blocking background pool monitor:
 * When the approved pool runs low (e.g. unseen exhaustion, all set combinations used, or verified
 * count below lowPoolThreshold), queues a bounded Ollama generation job into DRAFT_AUTO.
 * Never blocks student startup, never alters active snapshots, and requires admin approval before use.
 */
async function triggerBackgroundReplenishmentIfLow({
  courseId,
  selectionMeta = {},
  blueprintSnapshot = {},
  llmCall = generateStructuredJson,
  fetchImpl,
  logWriter,
} = {}) {
  if (!courseId || activePoolJobs.has(String(courseId))) {
    return { triggered: false, reason: 'ALREADY_RUNNING' };
  }

  const [liveBlueprint, liveProfile, pendingDraftCount] = await Promise.all([
    AiAssessmentBlueprint.findOne({ course: courseId })
      .select('questionCount lowPoolThreshold poolGeneration typeDistribution')
      .lean(),
    CourseCompetencyProfile.findOne({ course: courseId })
      .select('blueprintStatus requiredCompetencies learningObjectives')
      .lean(),
    AiAssessmentQuestion.countDocuments({
      course: courseId,
      status: { $in: DRAFT_QUESTION_STATUSES },
    }),
  ]);

  if (!liveBlueprint || !liveProfile || liveProfile.blueprintStatus !== 'ADMIN_VERIFIED') {
    return { triggered: false, reason: 'NOT_ELIGIBLE' };
  }
  if ((Number(liveBlueprint?.typeDistribution?.shortAnswer) || 0) > 0) {
    return { triggered: false, reason: 'SHORT_ANSWER_DISABLED' };
  }

  const questionCount = Number(liveBlueprint.questionCount || blueprintSnapshot?.questionCount) || 10;
  const lowThreshold =
    Number.isFinite(Number(liveBlueprint.lowPoolThreshold)) && liveBlueprint.lowPoolThreshold !== null
      ? Number(liveBlueprint.lowPoolThreshold)
      : Math.max(questionCount + 2, Math.ceil(questionCount * 1.5));

  const verifiedCount = Number(selectionMeta?.poolApprovedCount) || 0;
  const isLow =
    Boolean(selectionMeta?.unseenExhausted) ||
    Boolean(selectionMeta?.allCandidateSignaturesUsed) ||
    verifiedCount < lowThreshold;

  if (!isLow) {
    return { triggered: false, reason: 'POOL_SUFFICIENT' };
  }

  // Avoid queuing redundant drafts when plenty of DRAFT_AUTO questions already await admin review
  const maxPendingDrafts = Math.max(8, questionCount);
  if (pendingDraftCount >= maxPendingDrafts) {
    return { triggered: false, reason: 'DRAFTS_PENDING_REVIEW' };
  }

  const poolGen = liveBlueprint.poolGeneration || {};
  const poolStatus = poolGen.status || 'IDLE';
  if (poolStatus === 'QUEUED' || poolStatus === 'GENERATING') {
    return { triggered: false, reason: 'JOB_IN_PROGRESS' };
  }

  const isRecentAutoJob =
    (poolGen.trigger === 'AUTO_REPLENISHMENT' || poolGen.trigger === 'AUTO_DIVERSITY_EXPANSION') &&
    poolGen.completedAt &&
    Date.now() - new Date(poolGen.completedAt).getTime() < 2 * 60 * 1000;
  if (isRecentAutoJob) {
    return { triggered: false, reason: 'COOLDOWN_ACTIVE' };
  }

  try {
    const jobInfo = await startAutomatedPoolGenerationJob({
      courseId,
      trigger: 'AUTO_REPLENISHMENT',
      isBackgroundExpansion: true,
      expansionBatchCount: Math.min(4, Math.max(2, Math.ceil(questionCount / 2))),
      maxBatches: 4,
      batchSize: 2,
      llmCall,
      fetchImpl,
      logWriter,
    });
    return {
      triggered: !jobInfo.alreadyRunning,
      jobId: jobInfo.jobId || '',
      status: jobInfo.status,
    };
  } catch (err) {
    return { triggered: false, reason: err?.code || 'ENQUEUE_FAILED' };
  }
}

/**
 * Safely replaces a pool question:
 * 1. Generates and validates replacement matching exact (competencyKey, difficulty, type).
 * 2. Saves the new DRAFT_AUTO replacement first.
 * 3. Only AFTER replacement succeeds, archives the original question.
 * If Ollama, validation, or persistence fails, the original question remains completely unchanged.
 */
async function replacePoolQuestion({
  course,
  profile,
  blueprint,
  questionId,
  adminId,
  reason = '',
  llmCall = generateStructuredJson,
  fetchImpl,
  logWriter,
}) {
  const original = await AiAssessmentQuestion.findOne({ _id: questionId, course: course._id });
  if (!original) {
    throw new QuestionPoolError('QUESTION_NOT_FOUND', 'Pool question not found for this course.', 404);
  }
  if (original.status === 'ARCHIVED') {
    throw new QuestionPoolError('QUESTION_ALREADY_ARCHIVED', 'Cannot replace an already archived question.', 409);
  }
  if (original.type === 'SHORT_ANSWER') {
    throw new QuestionPoolError(
      'SHORT_ANSWER_GENERATION_DISABLED',
      'Replacement via AI for SHORT_ANSWER is disabled until deterministic grading is implemented.',
      400
    );
  }

  const existingAll = await AiAssessmentQuestion.find({
    course: course._id,
    status: { $in: ACTIVE_POOL_STATUSES },
  })
    .select('prompt normalizedPromptHash promptBigrams status')
    .lean();

  const targetSlot = {
    competencyKey: original.competencyKey,
    competencyName: original.competencyName,
    difficulty: original.difficulty,
    type: original.type,
    ...(original.topic ? { topic: original.topic } : {}),
    ...(original.learningObjective ? { learningObjective: original.learningObjective } : {}),
  };

  const { promptVersion, systemInstruction, userPrompt } = buildReplacementQuestionPrompt({
    course,
    profile,
    blueprint,
    targetSlot,
    avoidPrompts: existingAll.map((q) => q.prompt).filter(Boolean),
  });

  // Step 1 & 2: Generate & validate replacement BEFORE modifying original
  let validatedReplacement = null;
  const llmRes = await llmCall({
    operation: 'QUESTION_GENERATION',
    courseId: course._id,
    promptVersion,
    systemInstruction,
    userPrompt,
    temperature: 0.55,
    validateSchema: (raw) => {
      if (!raw || !Array.isArray(raw.questions) || raw.questions.length === 0) {
        throw new AiProviderError('AI_SCHEMA_VALIDATION_FAILED', 'Replacement response missing question item.', 502);
      }
      validatedReplacement = validateQuestionCandidate(raw.questions[0], {
        profile,
        expectedSlot: targetSlot,
        existingQuestions: existingAll,
      });
      return validatedReplacement;
    },
    fetchImpl,
    logWriter,
  });

  // Step 3: Persist new DRAFT_AUTO replacement first
  const replacement = await AiAssessmentQuestion.create({
    course: course._id,
    blueprintId: blueprint._id,
    blueprintVersion: blueprint.version || 1,
    replacedFromQuestionId: original._id,
    ...validatedReplacement,
    status: QUESTION_STATUS.DRAFT_AUTO,
    origin: 'AI_REPLACEMENT',
    isManuallyEdited: false,
    qualityValidation: { passed: true, warnings: [], checkedAt: new Date() },
    createdByAdminId: adminId || null,
  });

  // Step 4: Only now archive the original question
  const wasApproved = VERIFIED_QUESTION_STATUSES.includes(original.status);
  original.status = 'ARCHIVED';
  original.rejectedByAdminId = adminId || null;
  original.rejectedAt = new Date();
  original.statusReason = String(reason || 'Replaced by Admin via AI replacement').trim();
  await original.save();

  return {
    original,
    replacement,
    wasApproved,
    aiMetadata: llmRes.metadata,
  };
}

function computeQuestionSetSignature(sourceIds = []) {
  const canonical = [...new Set((sourceIds || []).map((id) => String(id || '').trim()).filter(Boolean))].sort();
  return crypto.createHash('sha256').update(canonical.join(',')).digest('hex');
}

function shuffleWithCrypto(items) {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = crypto.randomInt(0, i + 1);
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

/**
 * Safely permutes MCQ / MULTI_SELECT answer options inside an attempt's frozen question copy
 * while remapping correctOptionIndex / correctOptionIndices so deterministic backend grading stays exact.
 * TRUE_FALSE and < 2 option questions preserve canonical option order.
 */
function shuffleQuestionOptionsSafely(q) {
  const opts = Array.isArray(q?.options) ? [...q.options] : [];
  if ((q?.type !== 'MCQ' && q?.type !== 'MULTI_SELECT') || opts.length < 2) {
    return {
      options: opts,
      correctOptionIndex: q?.correctOptionIndex ?? null,
      correctOptionIndices: Array.isArray(q?.correctOptionIndices) ? [...q.correctOptionIndices] : [],
    };
  }

  const permuted = shuffleWithCrypto(opts.map((text, oldIdx) => ({ text, oldIdx })));
  const oldToNew = new Map(permuted.map((item, newIdx) => [item.oldIdx, newIdx]));
  const shuffledOptions = permuted.map((item) => item.text);

  if (q.type === 'MCQ') {
    const mapped =
      Number.isInteger(q.correctOptionIndex) && oldToNew.has(q.correctOptionIndex)
        ? oldToNew.get(q.correctOptionIndex)
        : q.correctOptionIndex ?? null;
    return {
      options: shuffledOptions,
      correctOptionIndex: mapped,
      correctOptionIndices: [],
    };
  }

  const origIndices = Array.isArray(q.correctOptionIndices) ? q.correctOptionIndices : [];
  const mappedIndices = [...new Set(origIndices.map((idx) => oldToNew.get(idx)).filter(Number.isInteger))].sort(
    (a, b) => a - b
  );
  return {
    options: shuffledOptions,
    correctOptionIndex: null,
    correctOptionIndices: mappedIndices,
  };
}

/**
 * Selects a frozen question set exclusively from an ACTIVE snapshot's approvedQuestions,
 * preserving exact question count, competency distribution, difficulty distribution, and question types.
 * Never calls Ollama. Ranks bounded candidates lexicographically by:
 *   1) minimize questions previously seen by this student
 *   2) prefer an unused questionSetSignature when one exists
 *   3) maximize distinct configured topic coverage (when multi-topic)
 *   4) minimize aggregate peer usageCount
 * Distinguishes proven INFEASIBLE (409 INSUFFICIENT_APPROVED_QUESTIONS) from
 * budget-exhausted UNKNOWN (503 POOL_FEASIBILITY_TIMEOUT).
 */
async function selectQuestionSetFromSnapshot({
  snapshot,
  studentId = null,
  courseId = null,
  previousStudentAttempts = null,
  usedSignatures = null,
  peerUsageById = null,
  maxNodes = 100000,
  maxMs = 150,
  maxAllocations = 24,
  maxVariantsPerAllocation = 12,
} = {}) {
  const bp = snapshot?.blueprintSnapshot || {};
  const prof = snapshot?.profileSnapshot || {};
  const approvedQuestions = Array.isArray(snapshot?.approvedQuestions) ? snapshot.approvedQuestions : [];
  const questionCount = Number(bp.questionCount) || 0;

  if (!snapshot || questionCount <= 0 || approvedQuestions.length < questionCount) {
    throw new QuestionPoolError(
      'INSUFFICIENT_APPROVED_QUESTIONS',
      'Published snapshot lacks enough approved questions to satisfy blueprint count.',
      409
    );
  }

  const targetCourseId = courseId || snapshot.course;
  let pastAttempts = previousStudentAttempts;
  if (
    pastAttempts === null &&
    studentId &&
    targetCourseId &&
    AiAssessmentAttempt?.db?.readyState === 1
  ) {
    pastAttempts = await AiAssessmentAttempt.find({
      student: studentId,
      course: targetCourseId,
    })
      .sort({ createdAt: -1 })
      .limit(20)
      .select('questionSourceIds questions.prompt')
      .lean();
  }

  const seenSourceIds = new Set();
  const seenPromptHashes = new Set();
  for (const att of pastAttempts || []) {
    for (const id of att.questionSourceIds || []) {
      if (id) seenSourceIds.add(String(id));
    }
    for (const q of att.questions || []) {
      if (q?.prompt) seenPromptHashes.add(computePromptHash(q.prompt));
    }
  }

  let usedSigSet = usedSignatures instanceof Set ? usedSignatures : null;
  if (
    usedSigSet === null &&
    targetCourseId &&
    snapshot?.version &&
    AiAssessmentAttempt?.db?.readyState === 1
  ) {
    const sigs = await AiAssessmentAttempt.distinct('questionSetSignature', {
      course: targetCourseId,
      blueprintVersion: snapshot.version,
      questionSetSignature: { $ne: '' },
    });
    usedSigSet = new Set(sigs.filter(Boolean));
  }
  if (!usedSigSet) usedSigSet = new Set();

  let usageMap = peerUsageById instanceof Map ? peerUsageById : null;
  if (usageMap === null && AiAssessmentQuestion?.db?.readyState === 1) {
    const srcIds = approvedQuestions.map((q) => q.sourceQuestionId).filter(Boolean);
    const docs = srcIds.length
      ? await AiAssessmentQuestion.find({ _id: { $in: srcIds } }).select('_id usageCount').lean()
      : [];
    usageMap = new Map(docs.map((d) => [String(d._id), Number(d.usageCount) || 0]));
  }
  if (!usageMap) usageMap = new Map();

  const compTargets = resolveCompetencyTargets(prof, bp);
  const dd = bp.difficultyDistribution || {};
  const td = bp.typeDistribution || {};

  const reqComp = new Map(compTargets.map((c) => [c.competencyKey, Number(c.count) || 0]));
  const reqDiff = new Map([
    ['Easy', Number(dd.easy) || 0],
    ['Medium', Number(dd.medium) || 0],
    ['Hard', Number(dd.hard) || 0],
  ]);
  const reqType = new Map([
    ['MCQ', Number(td.mcq) || 0],
    ['MULTI_SELECT', Number(td.multiSelect) || 0],
    ['TRUE_FALSE', Number(td.trueFalse) || 0],
    ['SHORT_ANSWER', Number(td.shortAnswer) || 0],
  ]);

  // Quick marginal check -> definitely INFEASIBLE if any dimension falls short
  const margComp = new Map();
  const margDiff = new Map();
  const margType = new Map();
  const stratumMap = new Map();

  for (const q of approvedQuestions) {
    const ck = String(q.competencyKey || '').trim();
    const df = String(q.difficulty || '').trim();
    const tp = String(q.type || '').trim();
    margComp.set(ck, (margComp.get(ck) || 0) + 1);
    margDiff.set(df, (margDiff.get(df) || 0) + 1);
    margType.set(tp, (margType.get(tp) || 0) + 1);
    if ((reqComp.get(ck) || 0) === 0 || (reqDiff.get(df) || 0) === 0 || (reqType.get(tp) || 0) === 0) {
      continue;
    }
    const key = `${ck}|${df}|${tp}`;
    if (!stratumMap.has(key)) {
      stratumMap.set(key, {
        key,
        competencyKey: ck,
        difficulty: df,
        type: tp,
        unseen: [],
        seen: [],
      });
    }
    const bucket = stratumMap.get(key);
    const srcId = String(q.sourceQuestionId || '');
    const isSeen = (srcId && seenSourceIds.has(srcId)) || seenPromptHashes.has(computePromptHash(q.prompt));
    if (isSeen) bucket.seen.push(q);
    else bucket.unseen.push(q);
  }

  for (const [k, need] of reqComp.entries()) {
    if ((margComp.get(k) || 0) < need) {
      throw new QuestionPoolError('INSUFFICIENT_APPROVED_QUESTIONS', `Insufficient approved questions for competency "${k}".`, 409);
    }
  }
  for (const [d, need] of reqDiff.entries()) {
    if ((margDiff.get(d) || 0) < need) {
      throw new QuestionPoolError('INSUFFICIENT_APPROVED_QUESTIONS', `Insufficient approved questions for difficulty "${d}".`, 409);
    }
  }
  for (const [t, need] of reqType.entries()) {
    if ((margType.get(t) || 0) < need) {
      throw new QuestionPoolError('INSUFFICIENT_APPROVED_QUESTIONS', `Insufficient approved questions for type "${t}".`, 409);
    }
  }

  const strata = Array.from(stratumMap.values()).map((s) => ({
    ...s,
    capacity: s.unseen.length + s.seen.length,
  }));
  // Explore strata with unseen items first (and tightest total capacity)
  strata.sort((a, b) => {
    if (b.unseen.length !== a.unseen.length) return b.unseen.length - a.unseen.length;
    return a.capacity - b.capacity;
  });

  const suffixComp = new Array(strata.length + 1).fill(null).map(() => new Map());
  const suffixDiff = new Array(strata.length + 1).fill(null).map(() => new Map());
  const suffixType = new Array(strata.length + 1).fill(null).map(() => new Map());
  for (let i = strata.length - 1; i >= 0; i -= 1) {
    const s = strata[i];
    suffixComp[i] = new Map(suffixComp[i + 1]);
    suffixDiff[i] = new Map(suffixDiff[i + 1]);
    suffixType[i] = new Map(suffixType[i + 1]);
    suffixComp[i].set(s.competencyKey, (suffixComp[i].get(s.competencyKey) || 0) + s.capacity);
    suffixDiff[i].set(s.difficulty, (suffixDiff[i].get(s.difficulty) || 0) + s.capacity);
    suffixType[i].set(s.type, (suffixType[i].get(s.type) || 0) + s.capacity);
  }

  const remComp = new Map(reqComp);
  const remDiff = new Map(reqDiff);
  const remType = new Map(reqType);
  const chosenCounts = new Array(strata.length).fill(0);
  const allocations = [];
  let nodesVisited = 0;
  let timedOut = false;
  const startTime = Date.now();

  function canSatisfyFrom(idx) {
    for (const [k, need] of remComp.entries()) {
      if (need > (suffixComp[idx].get(k) || 0)) return false;
    }
    for (const [d, need] of remDiff.entries()) {
      if (need > (suffixDiff[idx].get(d) || 0)) return false;
    }
    for (const [t, need] of remType.entries()) {
      if (need > (suffixType[idx].get(t) || 0)) return false;
    }
    return true;
  }

  function backtrackAllocations(idx) {
    if (allocations.length >= maxAllocations) return;
    nodesVisited += 1;
    if (nodesVisited > maxNodes || Date.now() - startTime > maxMs) {
      timedOut = true;
      return;
    }

    let totalLeft = 0;
    for (const v of remComp.values()) totalLeft += v;
    if (totalLeft === 0) {
      allocations.push(
        strata
          .map((s, i) => ({ stratum: s, count: chosenCounts[i] }))
          .filter((item) => item.count > 0)
      );
      return;
    }

    if (idx >= strata.length || !canSatisfyFrom(idx)) {
      return;
    }

    const s = strata[idx];
    const maxTake = Math.min(
      s.capacity,
      remComp.get(s.competencyKey) || 0,
      remDiff.get(s.difficulty) || 0,
      remType.get(s.type) || 0
    );

    for (let take = maxTake; take >= 0; take -= 1) {
      if (take > 0) {
        remComp.set(s.competencyKey, remComp.get(s.competencyKey) - take);
        remDiff.set(s.difficulty, remDiff.get(s.difficulty) - take);
        remType.set(s.type, remType.get(s.type) - take);
        chosenCounts[idx] = take;
      }

      backtrackAllocations(idx + 1);

      if (take > 0) {
        remComp.set(s.competencyKey, remComp.get(s.competencyKey) + take);
        remDiff.set(s.difficulty, remDiff.get(s.difficulty) + take);
        remType.set(s.type, remType.get(s.type) + take);
        chosenCounts[idx] = 0;
      }
      if (timedOut || allocations.length >= maxAllocations) return;
    }
  }

  backtrackAllocations(0);

  if (allocations.length === 0) {
    if (timedOut) {
      throw new QuestionPoolError(
        'POOL_FEASIBILITY_TIMEOUT',
        'Unable to select a valid question set within the bounded solver budget.',
        503
      );
    }
    throw new QuestionPoolError(
      'INSUFFICIENT_APPROVED_QUESTIONS',
      'Published snapshot cannot satisfy competency, difficulty, and question-type distributions simultaneously.',
      409
    );
  }

  const getUsage = (q) => usageMap.get(String(q.sourceQuestionId || '')) || 0;
  const candidates = [];
  const seenCandidateSigs = new Set();

  for (const alloc of allocations) {
    const variants = Math.max(1, maxVariantsPerAllocation);
    for (let v = 0; v < variants; v += 1) {
      const picked = [];
      let seenCount = 0;
      let peerUsageSum = 0;

      for (const { stratum, count } of alloc) {
        const orderedUnseen =
          v === 0
            ? [...stratum.unseen].sort((a, b) => getUsage(a) - getUsage(b))
            : shuffleWithCrypto(stratum.unseen);
        const takeUnseen = Math.min(count, orderedUnseen.length);
        for (let k = 0; k < takeUnseen; k += 1) {
          const item = orderedUnseen[k];
          picked.push(item);
          peerUsageSum += getUsage(item);
        }

        const rem = count - takeUnseen;
        if (rem > 0) {
          const orderedSeen =
            v === 0
              ? [...stratum.seen].sort((a, b) => getUsage(a) - getUsage(b))
              : shuffleWithCrypto(stratum.seen);
          for (let k = 0; k < rem; k += 1) {
            const item = orderedSeen[k];
            picked.push(item);
            seenCount += 1;
            peerUsageSum += getUsage(item);
          }
        }
      }

      const sourceIds = picked.map((q) => q.sourceQuestionId).filter(Boolean);
      const signature = computeQuestionSetSignature(sourceIds);
      if (seenCandidateSigs.has(signature) && candidates.length > 0) {
        continue;
      }
      seenCandidateSigs.add(signature);

      const signatureUsedFlag = usedSigSet.has(signature) ? 1 : 0;
      const distinctTopicsCovered = new Set(
        picked.map((q) => String(q.topic || '').trim().toLowerCase()).filter(Boolean)
      ).size;
      candidates.push({
        picked,
        sourceIds,
        signature,
        seenCount,
        signatureUsedFlag,
        distinctTopicsCovered,
        peerUsageSum,
      });
    }
  }

  const configuredTopicsCount = Array.isArray(prof.topicConfigs) && prof.topicConfigs.length > 0
    ? prof.topicConfigs.length
    : Array.isArray(prof.topicsCovered)
    ? prof.topicsCovered.filter(Boolean).length
    : 0;

  candidates.sort((a, b) => {
    if (a.seenCount !== b.seenCount) return a.seenCount - b.seenCount;
    if (a.signatureUsedFlag !== b.signatureUsedFlag) return a.signatureUsedFlag - b.signatureUsedFlag;
    if (configuredTopicsCount > 1 && b.distinctTopicsCovered !== a.distinctTopicsCovered) {
      return b.distinctTopicsCovered - a.distinctTopicsCovered;
    }
    return a.peerUsageSum - b.peerUsageSum;
  });

  const topKey = candidates[0];
  const topTied = candidates.filter(
    (c) =>
      c.seenCount === topKey.seenCount &&
      c.signatureUsedFlag === topKey.signatureUsedFlag &&
      (configuredTopicsCount <= 1 || c.distinctTopicsCovered === topKey.distinctTopicsCovered) &&
      c.peerUsageSum === topKey.peerUsageSum
  );
  const best = topTied[crypto.randomInt(0, topTied.length)];
  const shuffledQuestions = shuffleWithCrypto(best.picked).map((q) => {
    const safeOpts = shuffleQuestionOptionsSafely(q);
    return {
      questionId: crypto.randomUUID(),
      sourceQuestionId: q.sourceQuestionId,
      type: q.type,
      competencyKey: q.competencyKey,
      competencyName: q.competencyName,
      learningObjective: q.learningObjective || '',
      topic: q.topic,
      difficulty: q.difficulty,
      prompt: q.prompt,
      options: safeOpts.options,
      maxPoints: q.maxPoints || 1,
      correctOptionIndex: safeOpts.correctOptionIndex,
      correctOptionIndices: safeOpts.correctOptionIndices,
      correctBoolean: typeof q.correctBoolean === 'boolean' ? q.correctBoolean : null,
      explanation: q.explanation || '',
      gradingRubric: q.gradingRubric || '',
      expectedKeyPoints: Array.isArray(q.expectedKeyPoints) ? [...q.expectedKeyPoints] : [],
    };
  });

  const maxAutoPoolSize = Math.max(questionCount * 5, 40);
  const allCandidateSignaturesUsed = candidates.length > 0 && candidates.every((c) => c.signatureUsedFlag === 1);
  const unseenExhausted = best.seenCount > 0;
  const insufficientDiversity =
    (unseenExhausted || allCandidateSignaturesUsed) && approvedQuestions.length < maxAutoPoolSize;

  return {
    questions: shuffledQuestions,
    questionSourceIds: best.sourceIds,
    questionSetSignature: best.signature,
    selectionMeta: {
      seenCount: best.seenCount,
      signatureReused: best.signatureUsedFlag === 1,
      peerUsageSum: best.peerUsageSum,
      distinctTopicsCovered: best.distinctTopicsCovered,
      allCandidateSignaturesUsed,
      unseenExhausted,
      poolApprovedCount: approvedQuestions.length,
      maxAutoPoolSize,
      insufficientDiversity,
      diversityNotice: unseenExhausted
        ? 'Some questions overlap with your prior attempts because the current pool reached its unseen capacity.'
        : allCandidateSignaturesUsed
        ? 'Question and option ordering are randomized after all unique set combinations in this pool size were assigned.'
        : '',
      candidateCountEvaluated: candidates.length,
    },
  };
}

/**
 * Strictly validates the LLM-generated question set against the course's
 * verified blueprint, competency keys, distribution counts, and answer keys.
 */
function validateGeneratedQuestions(rawPayload, { blueprint, profile, previousPrompts = [] }) {
  if (!rawPayload || !Array.isArray(rawPayload.questions)) {
    throw new AiProviderError('AI_SCHEMA_VALIDATION_FAILED', 'AI output missing "questions" array.', 502);
  }

  const questions = rawPayload.questions;
  if (questions.length !== blueprint.questionCount) {
    throw new AiProviderError(
      'AI_SCHEMA_VALIDATION_FAILED',
      `Expected ${blueprint.questionCount} questions, received ${questions.length}.`,
      502
    );
  }

  const validCompetencies = new Map(
    (profile.requiredCompetencies || []).map((c) => [String(c.key).trim(), c.name])
  );
  if (validCompetencies.size === 0) {
    throw new AiProviderError('AI_SCHEMA_VALIDATION_FAILED', 'No verified competencies in blueprint.', 500);
  }

  const typeCounts = { MCQ: 0, MULTI_SELECT: 0, TRUE_FALSE: 0, SHORT_ANSWER: 0 };
  const diffCounts = { Easy: 0, Medium: 0, Hard: 0 };
  const prevNormSet = new Set(previousPrompts.map(normalizePromptText).filter(Boolean));
  const seenPrompts = new Set();
  let repeatedCount = 0;

  const normalized = questions.map((q, idx) => {
    if (!q || typeof q !== 'object') {
      throw new AiProviderError('AI_SCHEMA_VALIDATION_FAILED', `Question at index ${idx} is invalid.`, 502);
    }

    const type = String(q.type || '').trim();
    if (!VALID_TYPES.has(type)) {
      throw new AiProviderError('AI_SCHEMA_VALIDATION_FAILED', `Invalid question type "${type}" at index ${idx}.`, 502);
    }

    const difficulty = String(q.difficulty || '').trim();
    if (!VALID_DIFFICULTIES.has(difficulty)) {
      throw new AiProviderError('AI_SCHEMA_VALIDATION_FAILED', `Invalid difficulty "${difficulty}" at index ${idx}.`, 502);
    }

    const compKey = String(q.competencyKey || '').trim();
    if (!validCompetencies.has(compKey)) {
      throw new AiProviderError(
        'AI_SCHEMA_VALIDATION_FAILED',
        `Question at index ${idx} references unverified competencyKey "${compKey}".`,
        502
      );
    }

    const prompt = String(q.prompt || '').trim();
    if (prompt.length < 12) {
      throw new AiProviderError('AI_SCHEMA_VALIDATION_FAILED', `Question prompt at index ${idx} is too short.`, 502);
    }

    const normPrompt = normalizePromptText(prompt);
    if (seenPrompts.has(normPrompt)) {
      throw new AiProviderError('AI_SCHEMA_VALIDATION_FAILED', `Duplicate prompt detected within generated assessment at index ${idx}.`, 502);
    }
    seenPrompts.add(normPrompt);
    if (prevNormSet.has(normPrompt)) {
      repeatedCount += 1;
    }

    const topic = String(q.topic || validCompetencies.get(compKey)).trim();
    const out = {
      questionId: crypto.randomUUID(),
      type,
      competencyKey: compKey,
      competencyName: validCompetencies.get(compKey),
      topic,
      difficulty,
      prompt,
      options: [],
      maxPoints: 1,
      correctOptionIndex: null,
      correctOptionIndices: [],
      correctBoolean: null,
      gradingRubric: '',
      expectedKeyPoints: [],
    };

    if (type === 'MCQ') {
      const options = Array.isArray(q.options) ? q.options.map((o) => String(o || '').trim()).filter(Boolean) : [];
      if (options.length < 3 || options.length > 5) {
        throw new AiProviderError('AI_SCHEMA_VALIDATION_FAILED', `MCQ at index ${idx} must have 3-5 options.`, 502);
      }
      if (!Number.isInteger(q.correctOptionIndex) || q.correctOptionIndex < 0 || q.correctOptionIndex >= options.length) {
        throw new AiProviderError('AI_SCHEMA_VALIDATION_FAILED', `MCQ at index ${idx} has out-of-range correctOptionIndex.`, 502);
      }
      out.options = options;
      out.correctOptionIndex = q.correctOptionIndex;
      out.maxPoints = 1;
    } else if (type === 'MULTI_SELECT') {
      const options = Array.isArray(q.options) ? q.options.map((o) => String(o || '').trim()).filter(Boolean) : [];
      if (options.length < 3 || options.length > 6) {
        throw new AiProviderError('AI_SCHEMA_VALIDATION_FAILED', `MULTI_SELECT at index ${idx} must have 3-6 options.`, 502);
      }
      const indices = Array.isArray(q.correctOptionIndices) ? [...new Set(q.correctOptionIndices)] : [];
      if (
        indices.length === 0 ||
        indices.some((i) => !Number.isInteger(i) || i < 0 || i >= options.length)
      ) {
        throw new AiProviderError('AI_SCHEMA_VALIDATION_FAILED', `MULTI_SELECT at index ${idx} has invalid correctOptionIndices.`, 502);
      }
      out.options = options;
      out.correctOptionIndices = indices.sort((a, b) => a - b);
      out.maxPoints = 2;
    } else if (type === 'TRUE_FALSE') {
      if (typeof q.correctBoolean !== 'boolean') {
        throw new AiProviderError('AI_SCHEMA_VALIDATION_FAILED', `TRUE_FALSE at index ${idx} requires boolean correctBoolean.`, 502);
      }
      out.options = ['True', 'False'];
      out.correctBoolean = q.correctBoolean;
      out.maxPoints = 1;
    } else if (type === 'SHORT_ANSWER') {
      const rubric = String(q.gradingRubric || '').trim();
      const keyPoints = Array.isArray(q.expectedKeyPoints)
        ? q.expectedKeyPoints.map((k) => String(k || '').trim()).filter(Boolean)
        : [];
      if (rubric.length < 10 || keyPoints.length === 0) {
        throw new AiProviderError('AI_SCHEMA_VALIDATION_FAILED', `SHORT_ANSWER at index ${idx} requires gradingRubric and expectedKeyPoints.`, 502);
      }
      out.options = [];
      out.gradingRubric = rubric;
      out.expectedKeyPoints = keyPoints;
      out.maxPoints = 3;
    }

    typeCounts[type] += 1;
    diffCounts[difficulty] += 1;
    return out;
  });

  const td = blueprint.typeDistribution || {};
  if (
    typeCounts.MCQ !== (td.mcq || 0) ||
    typeCounts.MULTI_SELECT !== (td.multiSelect || 0) ||
    typeCounts.TRUE_FALSE !== (td.trueFalse || 0) ||
    typeCounts.SHORT_ANSWER !== (td.shortAnswer || 0)
  ) {
    throw new AiProviderError(
      'AI_SCHEMA_VALIDATION_FAILED',
      `Question type distribution mismatch: got ${JSON.stringify(typeCounts)}.`,
      502
    );
  }

  const dd = blueprint.difficultyDistribution || {};
  if (
    diffCounts.Easy !== (dd.easy || 0) ||
    diffCounts.Medium !== (dd.medium || 0) ||
    diffCounts.Hard !== (dd.hard || 0)
  ) {
    throw new AiProviderError(
      'AI_SCHEMA_VALIDATION_FAILED',
      `Difficulty distribution mismatch: got ${JSON.stringify(diffCounts)}.`,
      502
    );
  }

  if (prevNormSet.size > 0 && repeatedCount > Math.floor(blueprint.questionCount * 0.2)) {
    throw new AiProviderError(
      'AI_SCHEMA_VALIDATION_FAILED',
      `Generated set repeated ${repeatedCount} previously asked questions for this student.`,
      502
    );
  }

  return normalized;
}

/**
 * Generates a personalized, blueprint-grounded question set for a student.
 * Strictly requires an ADMIN_VERIFIED competency profile & active blueprint.
 */
async function generatePersonalizedQuestions({
  studentId,
  course,
  profile,
  blueprint,
  attemptId = null,
  llmCall = generateStructuredJson,
  fetchImpl,
  logWriter,
}) {
  // Service-layer enforcement of Condition 2
  assertProfileIsAdminVerified(profile, blueprint);

  let previousPrompts = [];
  if (studentId && course?._id && AiAssessmentAttempt?.db?.readyState === 1) {
    const pastAttempts = await AiAssessmentAttempt.find({
      student: studentId,
      course: course._id,
    })
      .sort({ createdAt: -1 })
      .limit(5)
      .select('questions.prompt')
      .lean();
    previousPrompts = pastAttempts
      .flatMap((a) => (a.questions || []).map((q) => q.prompt))
      .filter(Boolean);
  }

  const { promptVersion, systemInstruction, userPrompt } = buildQuestionGenerationPrompt({
    course,
    profile,
    blueprint,
    previousPrompts,
  });

  const result = await llmCall({
    operation: 'QUESTION_GENERATION',
    courseId: course._id,
    attemptId,
    promptVersion,
    systemInstruction,
    userPrompt,
    temperature: 0.45,
    validateSchema: (raw) =>
      validateGeneratedQuestions(raw, { blueprint, profile, previousPrompts }),
    fetchImpl,
    logWriter,
  });

  return {
    questions: result.data,
    aiMetadata: {
      provider: result.metadata.provider,
      model: result.metadata.model,
      generationPromptVersion: result.metadata.promptVersion,
      generationLatencyMs: result.metadata.latencyMs,
      tokenUsage: result.metadata.tokenUsage,
    },
  };
}

function createSeededPrng(seedInput) {
  let state = Number.isInteger(seedInput) && seedInput > 0 ? seedInput >>> 0 : crypto.randomInt(1, 0x7fffffff) >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffleWithPrng(items, prng) {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(prng() * (i + 1));
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

/**
 * Builds an exact, seed-randomized question slot plan matching configured questionCount,
 * competency targets, difficulty distribution, and question type distribution simultaneously.
 */
function buildExactAttemptSlotPlan({ profile, blueprint, seed = null } = {}) {
  const qCount = Number(blueprint?.questionCount) || 0;
  if (qCount <= 0) {
    throw new QuestionPoolError('INVALID_BLUEPRINT', 'Blueprint questionCount must be a positive integer.', 400);
  }
  const td = blueprint?.typeDistribution || {};
  if ((Number(td.shortAnswer) || 0) > 0) {
    throw new QuestionPoolError(
      'SHORT_ANSWER_GENERATION_DISABLED',
      'New SHORT_ANSWER generation is disabled until deterministic grading is implemented.',
      400
    );
  }

  const configured = collectConfiguredObjectivesAndTopics(profile);
  if (!Array.isArray(profile?.requiredCompetencies) || profile.requiredCompetencies.length === 0) {
    throw new QuestionPoolError('MISSING_COMPETENCIES', 'Course profile has no configured competencies.', 400);
  }
  if (configured.objectives.length === 0) {
    throw new QuestionPoolError('MISSING_OBJECTIVES', 'Course profile has no configured learning objectives.', 400);
  }

  const compTargets = resolveCompetencyTargets(profile, blueprint);
  const compList = [];
  for (const c of compTargets) {
    for (let i = 0; i < (Number(c.count) || 0); i += 1) {
      compList.push({ competencyKey: c.competencyKey, competencyName: c.competencyName });
    }
  }
  if (compList.length !== qCount) {
    throw new QuestionPoolError(
      'INVALID_COMPETENCY_DISTRIBUTION',
      `Competency distribution sum (${compList.length}) must equal questionCount (${qCount}).`,
      400
    );
  }

  const dd = blueprint?.difficultyDistribution || {};
  const diffList = [];
  for (let i = 0; i < (Number(dd.easy) || 0); i += 1) diffList.push('Easy');
  for (let i = 0; i < (Number(dd.medium) || 0); i += 1) diffList.push('Medium');
  for (let i = 0; i < (Number(dd.hard) || 0); i += 1) diffList.push('Hard');
  if (diffList.length !== qCount) {
    throw new QuestionPoolError(
      'INVALID_DIFFICULTY_DISTRIBUTION',
      `Difficulty distribution sum (${diffList.length}) must equal questionCount (${qCount}).`,
      400
    );
  }

  const typeList = [];
  for (let i = 0; i < (Number(td.mcq) || 0); i += 1) typeList.push('MCQ');
  for (let i = 0; i < (Number(td.multiSelect) || 0); i += 1) typeList.push('MULTI_SELECT');
  for (let i = 0; i < (Number(td.trueFalse) || 0); i += 1) typeList.push('TRUE_FALSE');
  if (typeList.length !== qCount) {
    throw new QuestionPoolError(
      'INVALID_TYPE_DISTRIBUTION',
      `Question type distribution sum (${typeList.length}) must equal questionCount (${qCount}).`,
      400
    );
  }

  const effectiveSeed = Number.isInteger(seed) && seed > 0 ? seed : crypto.randomInt(1, 0x7fffffff);
  const prng = createSeededPrng(effectiveSeed);
  const shuffledComps = shuffleWithPrng(compList, prng);
  const shuffledDiffs = shuffleWithPrng(diffList, prng);
  const shuffledTypes = shuffleWithPrng(typeList, prng);
  const subtopics = Array.isArray(blueprint?.subtopics)
    ? blueprint.subtopics.map((s) => String(s || '').trim()).filter(Boolean)
    : [];
  const topicOffsetByComp = new Map();
  const objOffsetByTopic = new Map();

  const slots = [];
  for (let i = 0; i < qCount; i += 1) {
    const comp = shuffledComps[i];
    let pickedTopic = '';
    let pickedObjective = '';

    if (configured.topicRecords.length > 0) {
      const matchingTopics = configured.topicRecords.filter(
        (tc) => tc.competencyKeys.length === 0 || tc.competencyKeys.includes(comp.competencyKey)
      );
      const candTopics = matchingTopics.length > 0 ? matchingTopics : configured.topicRecords;
      const compRotation = topicOffsetByComp.get(comp.competencyKey) ?? (effectiveSeed + i);
      const chosenTc = candTopics[Math.abs(compRotation) % candTopics.length];
      topicOffsetByComp.set(comp.competencyKey, compRotation + 1);
      if (chosenTc) {
        pickedTopic = chosenTc.topicName;
        const tcObjs = chosenTc.learningObjectives.length > 0 ? chosenTc.learningObjectives : configured.objectives;
        if (tcObjs.length > 0) {
          const objRotation = objOffsetByTopic.get(pickedTopic) ?? (effectiveSeed + i);
          pickedObjective = tcObjs[Math.abs(objRotation) % tcObjs.length];
          objOffsetByTopic.set(pickedTopic, objRotation + 1);
        }
      }
    } else {
      if (configured.topics.length > 0) {
        pickedTopic = configured.topics[(effectiveSeed + i) % configured.topics.length];
      }
      if (configured.objectives.length > 0) {
        pickedObjective = configured.objectives[(effectiveSeed + i) % configured.objectives.length];
      }
    }

    slots.push({
      slotIndex: i,
      competencyKey: comp.competencyKey,
      competencyName: comp.competencyName,
      difficulty: shuffledDiffs[i],
      type: shuffledTypes[i],
      ...(pickedTopic ? { topic: pickedTopic } : {}),
      ...(subtopics.length > 0 ? { subtopic: subtopics[(effectiveSeed + i) % subtopics.length] } : {}),
      ...(pickedObjective ? { learningObjective: pickedObjective } : {}),
    });
  }

  return { seed: effectiveSeed, slots };
}

const activeAttemptControllers = new Map();

function cancelActiveAttemptJobController(jobId, reason = 'CANCELLED') {
  const key = String(jobId || '').trim();
  if (!key) return false;
  const controller = activeAttemptControllers.get(key);
  if (!controller) return false;
  try {
    controller.abort(reason);
  } catch (_) {}
  return true;
}

function classifyAttemptGenerationFailure(err) {
  const code = String(err?.code || '').trim();
  if (code === 'AI_GENERATION_CANCELLED') {
    return { status: 'CANCELLED', errorCode: 'AI_GENERATION_CANCELLED', statusCode: 499 };
  }
  if (code === 'AI_PROVIDER_TIMEOUT') {
    return { status: 'TIMEOUT', errorCode: 'AI_PROVIDER_TIMEOUT', statusCode: 504 };
  }
  return {
    status: 'FAILED',
    errorCode: code || 'AI_GENERATION_FAILED',
    statusCode: err?.statusCode || 503,
  };
}

/**
 * Generates, validates, deduplicates, and packages a fresh, unique question set for a single
 * student attempt using local Ollama through the single-worker FIFO queue.
 * Never uses the legacy shared pool or exposes answer keys to clients before submission.
 */
async function generateQuestionSetForAttempt({
  jobId = '',
  studentId = null,
  course,
  profile,
  blueprint,
  snapshotId = null,
  snapshotVersion = null,
  attemptSeed = null,
  previousPrompts = null,
  batchSize = 3,
  maxBatches = null,
  timeoutMs = null,
  llmCall = generateStructuredJson,
  fetchImpl,
  logWriter,
  JobModel = AiGenerationJob,
  AttemptModel = AiAssessmentAttempt,
  signal = null,
} = {}) {
  if (!course || !profile || !blueprint) {
    throw new QuestionPoolError('BLUEPRINT_NOT_FOUND', 'Course, profile, and blueprint are required.', 404);
  }

  const effectiveJobId = jobId || crypto.randomUUID();
  const startedAt = new Date();
  const startMs = Date.now();
  const { seed, slots: exactSlots } = buildExactAttemptSlotPlan({
    profile,
    blueprint,
    seed: attemptSeed,
  });
  const questionCount = exactSlots.length;
  const safeBatchSize = Math.min(3, Math.max(1, Number(batchSize) || 3));
  const safeMaxBatches = Math.min(
    15,
    Math.max(
      questionCount + 2,
      Number(maxBatches) || Math.ceil(questionCount / safeBatchSize) * 3
    )
  );
  const effectiveTimeoutMs = Math.max(
    1000,
    Number(timeoutMs) || Number(process.env.AI_ATTEMPT_GENERATION_TIMEOUT_MS) || 180000
  );

  // Combine external cancellation signal + overall job wall-clock timeout
  const jobController = new AbortController();
  activeAttemptControllers.set(effectiveJobId, jobController);
  let timedOut = false;
  let cancelled = Boolean(signal?.aborted);
  if (cancelled) {
    jobController.abort('CANCELLED');
  }
  const onExternalAbort = () => {
    cancelled = true;
    jobController.abort('CANCELLED');
  };
  if (signal && typeof signal.addEventListener === 'function') {
    signal.addEventListener('abort', onExternalAbort, { once: true });
  }
  const jobTimer = setTimeout(() => {
    timedOut = true;
    jobController.abort('TIMEOUT');
  }, effectiveTimeoutMs);

  const persistJobPatch = async (patch) => {
    if (!JobModel?.db || JobModel.db.readyState !== 1) return;
    await JobModel.updateOne(
      { jobId: effectiveJobId },
      {
        $setOnInsert: {
          jobId: effectiveJobId,
          course: course._id,
          blueprintId: blueprint._id,
          ...(snapshotId ? { snapshotId } : {}),
          ...(snapshotVersion != null ? { snapshotVersion } : {}),
          ...(studentId ? { student: studentId } : {}),
          trigger: 'STUDENT_ATTEMPT',
          generationMode: 'PER_ATTEMPT',
          attemptSeed: seed,
          targetCount: questionCount,
          maxAttempts: safeMaxBatches,
          queuedAt: startedAt,
        },
        $set: patch,
      },
      { upsert: true }
    ).catch(() => {});
  };

  try {
    const checkCancelled = async () => {
      if (cancelled || jobController.signal.reason === 'CANCELLED') {
        throw new AiProviderError('AI_GENERATION_CANCELLED', 'Question generation was cancelled.', 499);
      }
      if (timedOut || jobController.signal.reason === 'TIMEOUT') {
        throw new AiProviderError('AI_PROVIDER_TIMEOUT', 'Question generation timed out.', 504);
      }
      if (jobId && JobModel?.db?.readyState === 1) {
        const jobDoc = await JobModel.findOne({ jobId: effectiveJobId })
          .select('cancelRequested status')
          .lean()
          .catch(() => null);
        if (jobDoc?.cancelRequested || jobDoc?.status === 'CANCELLED') {
          cancelled = true;
          jobController.abort('CANCELLED');
          throw new AiProviderError('AI_GENERATION_CANCELLED', 'Question generation was cancelled.', 499);
        }
      }
    };

    await checkCancelled();
    await persistJobPatch({ status: 'GENERATING', startedAt, attemptSeed: seed });

    // Load prior prompts for this student on this course to maximize question uniqueness across attempts
    let avoidPrompts = Array.isArray(previousPrompts) ? previousPrompts.filter(Boolean) : [];
    if (previousPrompts === null && studentId && course?._id && AttemptModel?.db?.readyState === 1) {
      const pastAttempts = await AttemptModel.find({
        student: studentId,
        course: course._id,
      })
        .sort({ createdAt: -1 })
        .limit(5)
        .select('questions.prompt')
        .lean()
        .catch(() => []);
      avoidPrompts = pastAttempts.flatMap((a) => (a.questions || []).map((q) => q.prompt)).filter(Boolean);
    }

    const existingDupPool = avoidPrompts.map((p) => ({
      prompt: p,
      normalizedPromptHash: computePromptHash(p),
      promptBigrams: computePromptBigrams(p),
    }));

    const remainingSlots = [...exactSlots];
    const acceptedQuestions = [];
    const errors = [];
    let generatedCount = 0;
    let rejectedCount = 0;
    let duplicateCount = 0;
    let attemptsCount = 0;
    let consecutiveZeroBatches = 0;
    let totalPromptTokens = 0;
    let totalOutputTokens = 0;
    let lastProviderMeta = null;

    while (remainingSlots.length > 0 && attemptsCount < safeMaxBatches) {
      await checkCancelled();

      const currentBatchSize = Math.min(safeBatchSize, remainingSlots.length);
      const chunk = remainingSlots.slice(0, currentBatchSize);
      const batchSeed = (((seed + attemptsCount * 7919) & 0x7fffffff) || 1);
      const batchTemp = Number((0.45 + (attemptsCount % 3) * 0.1).toFixed(2));
      attemptsCount += 1;

      const builtPrompt = buildPerAttemptBatchGenerationPrompt({
        course,
        profile,
        blueprint,
        slotTargets: chunk,
        avoidPrompts: [...avoidPrompts, ...acceptedQuestions.map((q) => q.prompt)],
        batchIndex: attemptsCount - 1,
        attemptSeed: batchSeed,
      });

      let llmRes;
      try {
        llmRes = await llmCall({
          operation: 'QUESTION_GENERATION',
          courseId: course._id,
          promptVersion: builtPrompt.promptVersion,
          systemInstruction: builtPrompt.systemInstruction,
          userPrompt: builtPrompt.userPrompt,
          temperature: batchTemp,
          seed: batchSeed,
          maxRetries: 1,
          signal: jobController.signal,
          validateSchema: (raw) => {
            if (!raw || typeof raw !== 'object' || !Array.isArray(raw.questions) || raw.questions.length === 0) {
              throw new AiProviderError('AI_SCHEMA_VALIDATION_FAILED', 'Response missing non-empty questions array.', 502);
            }
            return raw.questions;
          },
          fetchImpl,
          logWriter,
        });
      } catch (err) {
        if (timedOut || jobController.signal.reason === 'TIMEOUT') {
          throw new AiProviderError('AI_PROVIDER_TIMEOUT', 'Question generation timed out.', 504);
        }
        if (cancelled || err?.code === 'AI_GENERATION_CANCELLED' || jobController.signal.reason === 'CANCELLED') {
          throw new AiProviderError('AI_GENERATION_CANCELLED', 'Question generation was cancelled.', 499);
        }
        errors.push(String(err?.message || 'Batch generation failed.').slice(0, 240));
        await persistJobPatch({
          attemptsCount,
          rejectedCount,
          duplicateCount,
          generatedCount,
          acceptedCount: acceptedQuestions.length,
          generationErrors: errors.slice(-20),
          lastError: errors[errors.length - 1] || '',
        });
        if (err?.code === 'AI_MODEL_UNAVAILABLE' || err?.code === 'AI_PROVIDER_UNAVAILABLE' || err?.code === 'AI_PROVIDER_AUTH_ERROR' || err?.code === 'AI_PROVIDER_NOT_CONFIGURED' || err?.code === 'AI_UNSUPPORTED_PROVIDER' || err?.code === 'AI_QUEUE_FULL') {
          throw err;
        }
        consecutiveZeroBatches += 1;
        if (consecutiveZeroBatches >= 3) {
          throw new AiProviderError(
            'AI_GENERATION_FAILED',
            errors[errors.length - 1] || 'Unable to generate valid questions for this attempt.',
            502
          );
        }
        continue;
      }

      lastProviderMeta = llmRes.metadata;
      if (llmRes.metadata?.tokenUsage) {
        totalPromptTokens += Number(llmRes.metadata.tokenUsage.promptTokens) || 0;
        totalOutputTokens += Number(llmRes.metadata.tokenUsage.outputTokens) || 0;
      }

      const rawCandidates = Array.isArray(llmRes.data) ? llmRes.data : [];
      generatedCount += rawCandidates.length;
      let batchAccepted = 0;

      for (let idx = 0; idx < rawCandidates.length; idx += 1) {
        if (remainingSlots.length === 0) break;
        const rawCandidate = rawCandidates[idx];
        const fallbackSlot = chunk[idx] || remainingSlots[0];

        try {
          const validated = validateQuestionCandidate(rawCandidate, {
            profile,
            expectedSlot: null,
            fallbackSlot,
            existingQuestions: [...existingDupPool, ...acceptedQuestions],
            requireVerifiedObjective: true,
            requireVerifiedTopic: true,
          });

          const matchIdx = remainingSlots.findIndex(
            (slot) =>
              slot.competencyKey === validated.competencyKey &&
              slot.difficulty === validated.difficulty &&
              slot.type === validated.type
          );

          if (matchIdx === -1) {
            throw new QuestionPoolError(
              'SLOT_MISMATCH',
              `Question slot (${validated.competencyKey}, ${validated.difficulty}, ${validated.type}) does not match remaining attempt slots.`,
              400
            );
          }

          const matchedSlot = remainingSlots.splice(matchIdx, 1)[0];
          const permutedOptions = shuffleQuestionOptionsSafely(validated);

          acceptedQuestions.push({
            questionId: crypto.randomUUID(),
            sourceQuestionId: null,
            type: validated.type,
            competencyKey: validated.competencyKey,
            competencyName: validated.competencyName,
            learningObjective: validated.learningObjective || matchedSlot.learningObjective || '',
            topic: validated.topic || matchedSlot.topic || '',
            difficulty: validated.difficulty,
            prompt: validated.prompt,
            normalizedPromptHash: validated.normalizedPromptHash,
            promptBigrams: validated.promptBigrams,
            options: permutedOptions.options,
            maxPoints: validated.maxPoints,
            correctOptionIndex: permutedOptions.correctOptionIndex,
            correctOptionIndices: permutedOptions.correctOptionIndices,
            correctBoolean: validated.correctBoolean,
            explanation: validated.explanation,
            gradingRubric: validated.gradingRubric || '',
            expectedKeyPoints: validated.expectedKeyPoints || [],
          });
          batchAccepted += 1;
        } catch (valErr) {
          if (valErr?.code === 'DUPLICATE_QUESTION' || valErr?.code === 'NEAR_DUPLICATE_QUESTION') {
            duplicateCount += 1;
          } else {
            rejectedCount += 1;
          }
          errors.push(String(valErr?.message || 'Candidate validation failed.').slice(0, 240));
        }
      }

      if (batchAccepted === 0) {
        consecutiveZeroBatches += 1;
      } else {
        consecutiveZeroBatches = 0;
      }

      await persistJobPatch({
        attemptsCount,
        generatedCount,
        acceptedCount: acceptedQuestions.length,
        rejectedCount,
        duplicateCount,
        generationErrors: errors.slice(-20),
        lastError: batchAccepted === 0 && errors.length > 0 ? errors[errors.length - 1] : '',
      });

      if (consecutiveZeroBatches >= 3 && remainingSlots.length > 0) {
        throw new QuestionPoolError(
          'ATTEMPT_GENERATION_INCOMPLETE',
          'Repeatedly failed to generate valid unique questions matching the assessment configuration.',
          502
        );
      }
    }

    if (remainingSlots.length > 0) {
      throw new QuestionPoolError(
        'ATTEMPT_GENERATION_INCOMPLETE',
        `Only ${acceptedQuestions.length} of ${questionCount} valid questions were generated within retry limits.`,
        502
      );
    }

    // Final deterministic order shuffle using seeded PRNG + compute content signature
    const finalPrng = createSeededPrng(seed ^ 0x5bd1e995);
    const orderedQuestions = shuffleWithPrng(acceptedQuestions, finalPrng).map((q) => ({
      questionId: q.questionId,
      sourceQuestionId: null,
      type: q.type,
      competencyKey: q.competencyKey,
      competencyName: q.competencyName,
      learningObjective: q.learningObjective || '',
      topic: q.topic,
      difficulty: q.difficulty,
      prompt: q.prompt,
      options: q.options,
      maxPoints: q.maxPoints,
      correctOptionIndex: q.correctOptionIndex,
      correctOptionIndices: q.correctOptionIndices,
      correctBoolean: q.correctBoolean,
      explanation: q.explanation,
      gradingRubric: q.gradingRubric,
      expectedKeyPoints: q.expectedKeyPoints,
    }));

    const questionSetSignature = computeQuestionSetSignature(
      acceptedQuestions.map((q) => q.normalizedPromptHash)
    );
    const durationMs = Date.now() - startedAt.getTime();
    const totalLatencyMs = Date.now() - startMs;

    const aiMetadata = {
      provider: lastProviderMeta?.provider || 'ollama',
      model: lastProviderMeta?.model || 'qwen2.5:3b',
      generationPromptVersion: lastProviderMeta?.promptVersion || 'v3.0.0-attempt-qwen',
      generationLatencyMs: totalLatencyMs,
      tokenUsage: {
        promptTokens: totalPromptTokens,
        outputTokens: totalOutputTokens,
        totalTokens: totalPromptTokens + totalOutputTokens,
      },
    };

    return {
      jobId: effectiveJobId,
      attemptSeed: seed,
      questions: orderedQuestions,
      questionSetSignature,
      aiMetadata,
      stats: {
        generatedCount,
        acceptedCount: orderedQuestions.length,
        rejectedCount,
        duplicateCount,
        attemptsCount,
        durationMs,
        generationErrors: errors.slice(-20),
      },
    };
  } catch (err) {
    const normalizedErr =
      timedOut || jobController.signal.reason === 'TIMEOUT'
        ? new AiProviderError('AI_PROVIDER_TIMEOUT', `Question generation timed out after ${effectiveTimeoutMs}ms.`, 504)
        : cancelled || jobController.signal.reason === 'CANCELLED'
          ? new AiProviderError('AI_GENERATION_CANCELLED', 'Question generation was cancelled.', 499)
          : err;
    const failure = classifyAttemptGenerationFailure(normalizedErr);
    await persistJobPatch({
      status: failure.status,
      errorCode: failure.errorCode,
      lastError: String(normalizedErr?.message || 'Question generation failed.').slice(0, 300),
      durationMs: Date.now() - startMs,
      completedAt: new Date(),
      ...(failure.status === 'CANCELLED' ? { cancelledAt: new Date() } : {}),
    });
    throw normalizedErr;
  } finally {
    clearTimeout(jobTimer);
    activeAttemptControllers.delete(effectiveJobId);
    if (signal && typeof signal.removeEventListener === 'function') {
      try {
        signal.removeEventListener('abort', onExternalAbort);
      } catch (_) {}
    }
  }
}

module.exports = {
  QuestionPoolError,
  DIFFICULTY_DISPLAY_MAP,
  normalizeDifficultyLabel,
  normalizePromptText,
  computePromptHash,
  computePromptBigrams,
  computeContentTokens,
  computeJaccardSimilarity,
  collectConfiguredObjectivesAndTopics,
  resolveCompetencyTargets,
  validateQuestionCandidate,
  validateQuestionScientificAndLogicalConsistency,
  evaluatePoolFeasibility,
  buildDeficitSlotTargets,
  buildExactAttemptSlotPlan,
  generateQuestionSetForAttempt,
  cancelActiveAttemptJobController,
  classifyAttemptGenerationFailure,
  generateQuestionPoolBatch,
  generateValidatedQuestionPool,
  startAutomatedPoolGenerationJob,
  triggerBackgroundReplenishmentIfLow,
  hasGeneratedTargetCoverage,
  replacePoolQuestion,
  computeQuestionSetSignature,
  shuffleQuestionOptionsSafely,
  selectQuestionSetFromSnapshot,
  validateGeneratedQuestions,
  generatePersonalizedQuestions,
};
