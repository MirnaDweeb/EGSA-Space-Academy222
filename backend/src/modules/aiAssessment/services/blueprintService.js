const mongoose = require('mongoose');
const Course = require('../../student/models/Course');
const CourseCompetencyProfile = require('../models/CourseCompetencyProfile');
const AiAssessmentBlueprint = require('../models/AiAssessmentBlueprint');
const AiAssessmentQuestion = require('../models/AiAssessmentQuestion');
const { VERIFIED_QUESTION_STATUSES } = AiAssessmentQuestion;
const AiAssessmentBlueprintSnapshot = require('../models/AiAssessmentBlueprintSnapshot');
const {
  buildQuestionFallbackExplanation,
  deriveEvaluationExplanationStatus,
} = require('./gradingService');

class BlueprintServiceError extends Error {
  constructor(code, message, statusCode = 400) {
    super(message);
    this.name = 'BlueprintServiceError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

/**
 * Defense-in-depth sanitizer: strips all answer keys, rubrics, explanations, and expected points
 * from a question object before or during an in-progress student attempt.
 */
function sanitizeQuestionForStudent(q) {
  if (!q || typeof q !== 'object') return null;
  return {
    questionId: q.questionId,
    type: q.type,
    competencyKey: q.competencyKey,
    competencyName: q.competencyName,
    topic: q.topic,
    difficulty: q.difficulty,
    prompt: q.prompt,
    options: Array.isArray(q.options) ? [...q.options] : [],
    maxPoints: q.maxPoints,
  };
}

/**
 * Post-submission question sanitizer: keeps answer keys stripped while exposing
 * per-question explanation (AI-generated or verified-learning-objective fallback)
 * and verified learning objective strictly AFTER submission.
 */
function sanitizeSubmittedQuestionForStudent(
  q,
  { verifiedObjectives = [], questionObjectivesBySourceId = null } = {}
) {
  const safeBase = sanitizeQuestionForStudent(q);
  if (!safeBase) return null;
  const directObj = String(q.learningObjective || '').trim();
  const lookupObj =
    !directObj && questionObjectivesBySourceId instanceof Map && q.sourceQuestionId
      ? String(questionObjectivesBySourceId.get(String(q.sourceQuestionId)) || '').trim()
      : '';
  const learningObjective = directObj || lookupObj;
  const expInfo = buildQuestionFallbackExplanation(
    { ...q, learningObjective },
    verifiedObjectives
  );
  return {
    ...safeBase,
    ...(learningObjective ? { learningObjective } : {}),
    explanation: expInfo.text,
    explanationStatus: expInfo.status,
  };
}

function normalizePopulatedCourseForApplyModal(courseVal) {
  if (!courseVal || typeof courseVal !== 'object' || !courseVal.title) return courseVal;
  return {
    ...courseVal,
    directEnrollmentPermitted: courseVal.directEnrollmentPermitted !== false,
    transportationPrice: courseVal.transportationPrice ?? 500,
    mandatoryPrerequisites: Array.isArray(courseVal.mandatoryPrerequisites) ? courseVal.mandatoryPrerequisites : [],
  };
}

/**
 * Sanitizes an attempt payload for student APIs.
 * Never exposes correctOptionIndex, correctOptionIndices, correctBoolean,
 * gradingRubric, expectedKeyPoints, or per-question explanations before submission.
 */
function sanitizeAttemptForStudent(
  attempt,
  {
    includeResults = false,
    verifiedObjectives = [],
    questionObjectivesBySourceId = null,
    explanationStatus = null,
  } = {}
) {
  const doc = typeof attempt?.toObject === 'function' ? attempt.toObject() : { ...attempt };
  const showResults = Boolean(includeResults && doc.status === 'SUBMITTED');
  const safeQuestions = (doc.questions || [])
    .map((q) =>
      showResults
        ? sanitizeSubmittedQuestionForStudent(q, {
            verifiedObjectives,
            questionObjectivesBySourceId,
          })
        : sanitizeQuestionForStudent(q)
    )
    .filter(Boolean);

  const base = {
    attemptId: doc._id,
    course: normalizePopulatedCourseForApplyModal(doc.course),
    blueprintVersion: doc.blueprintVersion,
    attemptNumber: doc.attemptNumber,
    status: doc.status,
    startedAt: doc.startedAt,
    expiresAt: doc.expiresAt,
    submittedAt: doc.submittedAt,
    timeLimitMinutes: doc.timeLimitMinutes,
    passingThreshold: doc.passingThresholdSnapshot,
    serverNow: new Date().toISOString(),
    expiryGraceMs: 15000,
    questions: safeQuestions,
  };

  if (!showResults) {
    base.answers = (doc.answers || []).map((a) => ({
      questionId: a.questionId,
      selectedIndex: a.selectedIndex ?? null,
      selectedIndices: Array.isArray(a.selectedIndices) ? [...a.selectedIndices] : [],
      booleanAnswer: typeof a.booleanAnswer === 'boolean' ? a.booleanAnswer : null,
      textAnswer: a.textAnswer || '',
    }));
    return base;
  }

  base.answers = (doc.answers || []).map((a) => ({
    questionId: a.questionId,
    selectedIndex: a.selectedIndex ?? null,
    selectedIndices: Array.isArray(a.selectedIndices) ? [...a.selectedIndices] : [],
    booleanAnswer: typeof a.booleanAnswer === 'boolean' ? a.booleanAnswer : null,
    textAnswer: a.textAnswer || '',
    earnedPoints: a.earnedPoints,
    maxPoints: a.maxPoints,
    isCorrect: a.isCorrect,
    evaluatorFeedback: a.evaluatorFeedback || '',
  }));

  const evalObj = doc.evaluation ? { ...doc.evaluation } : null;
  if (evalObj) {
    evalObj.explanationStatus =
      explanationStatus || evalObj.explanationStatus || deriveEvaluationExplanationStatus(doc);
  }
  base.evaluation = evalObj;

  base.recommendations = (doc.recommendations || []).map((rec) => ({
    ...rec,
    course: normalizePopulatedCourseForApplyModal(rec.course),
  }));
  base.aiMetadata = doc.aiMetadata
    ? {
        provider: doc.aiMetadata.provider,
        model: doc.aiMetadata.model,
        generationPromptVersion: doc.aiMetadata.generationPromptVersion,
        gradingPromptVersion: doc.aiMetadata.gradingPromptVersion,
      }
    : null;
  return base;
}

/**
 * Checks whether assigning `proposedPrereqIds` to `targetCourseId` would create
 * a circular prerequisite dependency (including self-loops).
 */
function detectPrerequisiteCycle(targetCourseId, proposedPrereqIds, edgesByCourseId = new Map()) {
  const targetStr = String(targetCourseId);
  const directList = (proposedPrereqIds || []).map((id) => String(id));

  if (directList.includes(targetStr)) {
    throw new BlueprintServiceError(
      'PREREQUISITE_CYCLE_DETECTED',
      'A course cannot list itself as a prerequisite.',
      400
    );
  }

  const visited = new Set();
  const stack = [...directList];

  while (stack.length > 0) {
    const current = stack.pop();
    if (current === targetStr) {
      throw new BlueprintServiceError(
        'PREREQUISITE_CYCLE_DETECTED',
        'Circular prerequisite relationship detected. Please remove the cycle before saving.',
        400
      );
    }
    if (visited.has(current)) continue;
    visited.add(current);

    const nextEdges = edgesByCourseId.get(current) || [];
    for (const nextId of nextEdges) {
      const nextStr = String(nextId);
      if (nextStr === targetStr) {
        throw new BlueprintServiceError(
          'PREREQUISITE_CYCLE_DETECTED',
          'Circular prerequisite relationship detected. Please remove the cycle before saving.',
          400
        );
      }
      if (!visited.has(nextStr)) {
        stack.push(nextStr);
      }
    }
  }
}

/**
 * Service-layer enforcement of Condition 2:
 * Only explicitly reviewed, ADMIN_VERIFIED profiles with an active blueprint
 * may be used to generate student assessments or serve as verified recommendations.
 */
function assertProfileIsAdminVerified(profile, blueprint) {
  if (!profile) {
    throw new BlueprintServiceError(
      'BLUEPRINT_NOT_FOUND',
      'AI Self-Assessment competency profile is not configured for this course.',
      404
    );
  }
  if (profile.blueprintStatus !== 'ADMIN_VERIFIED') {
    throw new BlueprintServiceError(
      'BLUEPRINT_NOT_VERIFIED',
      'AI Self-Assessment for this course is pending administrator review and approval.',
      409
    );
  }
  const checklist = profile.approvalChecklist || {};
  if (
    checklist.competenciesReviewed !== true ||
    checklist.learningObjectivesReviewed !== true ||
    checklist.questionBlueprintReviewed !== true ||
    checklist.prerequisitesReviewed !== true
  ) {
    throw new BlueprintServiceError(
      'BLUEPRINT_INCOMPLETE_REVIEW',
      'Course blueprint approval checklist is incomplete.',
      409
    );
  }
  if (!profile.approvedByAdminId) {
    throw new BlueprintServiceError(
      'BLUEPRINT_NO_APPROVER',
      'Course blueprint lacks an administrator approval record.',
      409
    );
  }
  if (!profile.approvedAt) {
    throw new BlueprintServiceError(
      'BLUEPRINT_NO_APPROVER',
      'Course blueprint lacks an administrator approval timestamp.',
      409
    );
  }
  if (!Array.isArray(profile.requiredCompetencies) || profile.requiredCompetencies.length === 0) {
    throw new BlueprintServiceError(
      'BLUEPRINT_NO_COMPETENCIES',
      'Course competency profile has no verified competencies.',
      409
    );
  }
  if (!Array.isArray(profile.learningObjectives) || profile.learningObjectives.length === 0) {
    throw new BlueprintServiceError(
      'BLUEPRINT_NO_OBJECTIVES',
      'Course competency profile has no verified learning objectives.',
      409
    );
  }
  if (!blueprint || blueprint.isActive !== true) {
    throw new BlueprintServiceError(
      'BLUEPRINT_INACTIVE',
      'No active assessment blueprint is configured for this course.',
      404
    );
  }
}

function isCourseEligibleForAssessment(course) {
  if (!course) return false;
  if (course.isActive === false || course.published === false) return false;
  if (course.status !== 'Open') return false;
  return true;
}

/**
 * Resolves the latest valid ACTIVE published snapshot for an eligible open, published course.
 * Validates snapshot status, latest flag, non-empty approved questions, approver metadata,
 * and read-only integrity of referenced APPROVED question records (without mutating snapshot).
 */
async function getActivePublishedSnapshotForCourse(courseId) {
  if (!courseId || !mongoose.Types.ObjectId.isValid(String(courseId))) {
    throw new BlueprintServiceError('INVALID_COURSE_ID', 'Invalid course ID.', 400);
  }

  const course = await Course.findById(courseId)
    .populate('mandatoryPrerequisites', 'title level levelTier status published isActive')
    .populate('recommendedPreviousCourses', 'title level levelTier status published isActive')
    .lean();

  if (!course) {
    throw new BlueprintServiceError('COURSE_NOT_FOUND', 'Course not found.', 404);
  }
  if (!isCourseEligibleForAssessment(course)) {
    throw new BlueprintServiceError(
      'COURSE_NOT_ELIGIBLE',
      'AI Self-Assessment is only available for open, published courses.',
      400
    );
  }

  const snapshot = await AiAssessmentBlueprintSnapshot.findLatestActiveForCourse(course._id).lean();
  if (!snapshot) {
    const profileExists = await CourseCompetencyProfile.exists({ course: course._id });
    if (!profileExists) {
      throw new BlueprintServiceError(
        'BLUEPRINT_NOT_FOUND',
        'AI Self-Assessment competency profile is not configured for this course.',
        404
      );
    }
    throw new BlueprintServiceError(
      'BLUEPRINT_NOT_VERIFIED',
      'AI Self-Assessment for this course is pending administrator review and approval.',
      409
    );
  }

  if (snapshot.publicationStatus !== 'ACTIVE' || snapshot.isLatestApproved !== true) {
    throw new BlueprintServiceError(
      'BLUEPRINT_NOT_VERIFIED',
      'AI Self-Assessment published snapshot is not active.',
      409
    );
  }
  if (!snapshot.approvedByAdminId || !snapshot.approvedAt) {
    throw new BlueprintServiceError(
      'BLUEPRINT_NO_APPROVER',
      'Published assessment snapshot lacks administrator approval metadata.',
      409
    );
  }

  const profileSnapshot = snapshot.profileSnapshot || {};
  if (!Array.isArray(profileSnapshot.requiredCompetencies) || profileSnapshot.requiredCompetencies.length === 0) {
    throw new BlueprintServiceError(
      'BLUEPRINT_NO_COMPETENCIES',
      'Published assessment snapshot has no verified competencies.',
      409
    );
  }
  if (!Array.isArray(profileSnapshot.learningObjectives) || profileSnapshot.learningObjectives.length === 0) {
    throw new BlueprintServiceError(
      'BLUEPRINT_NO_OBJECTIVES',
      'Published assessment snapshot has no verified learning objectives.',
      409
    );
  }

  if (snapshot.generationMode !== 'PER_ATTEMPT') {
    if (!Array.isArray(snapshot.approvedQuestions) || snapshot.approvedQuestions.length === 0) {
      throw new BlueprintServiceError(
        'INSUFFICIENT_APPROVED_QUESTIONS',
        'Published assessment snapshot contains no approved questions.',
        409
      );
    }

    const expectedIds = [...new Set((snapshot.approvedQuestionIds || []).map(String).filter(Boolean))];
    const questionSourceIds = [
      ...new Set(snapshot.approvedQuestions.map((q) => String(q.sourceQuestionId || '')).filter(Boolean)),
    ];
    if (
      expectedIds.length === 0 ||
      questionSourceIds.length !== expectedIds.length ||
      questionSourceIds.some((id) => !expectedIds.includes(id))
    ) {
      throw new BlueprintServiceError(
        'SNAPSHOT_INTEGRITY_FAILED',
        'Published assessment snapshot contains invalid question references.',
        409
      );
    }

    const activeApprovedCount = await AiAssessmentQuestion.countDocuments({
      _id: { $in: snapshot.approvedQuestionIds },
      course: course._id,
      status: { $in: VERIFIED_QUESTION_STATUSES },
    });
    if (activeApprovedCount !== expectedIds.length) {
      throw new BlueprintServiceError(
        'SNAPSHOT_STALE_QUESTIONS',
        'One or more questions in the published snapshot are missing or no longer approved.',
        409
      );
    }
  }

  return {
    course,
    snapshot,
    profile: profileSnapshot,
    blueprint: snapshot.blueprintSnapshot,
  };
}

/**
 * Loads and strictly verifies that a course is eligible and has an ADMIN_VERIFIED
 * competency profile + active assessment blueprint.
 */
async function getVerifiedBlueprintForCourse(courseId) {
  if (!courseId || !mongoose.Types.ObjectId.isValid(String(courseId))) {
    throw new BlueprintServiceError('INVALID_COURSE_ID', 'Invalid course ID.', 400);
  }

  const course = await Course.findById(courseId)
    .populate('mandatoryPrerequisites', 'title level levelTier status published isActive')
    .populate('recommendedPreviousCourses', 'title level levelTier status published isActive')
    .lean();

  if (!course) {
    throw new BlueprintServiceError('COURSE_NOT_FOUND', 'Course not found.', 404);
  }
  if (!isCourseEligibleForAssessment(course)) {
    throw new BlueprintServiceError(
      'COURSE_NOT_ELIGIBLE',
      'AI Self-Assessment is only available for open, published courses.',
      400
    );
  }

  const profile = await CourseCompetencyProfile.findOne({ course: course._id })
    .populate('prerequisiteCourses.course', 'title level levelTier duration durationUnit price currency status published isActive')
    .lean();

  const blueprint = await AiAssessmentBlueprint.findOne({ course: course._id }).lean();

  assertProfileIsAdminVerified(profile, blueprint);

  return { course, profile, blueprint };
}

/**
 * Saves or updates a DRAFT_AUTO competency profile & blueprint.
 * Any structural edit resets approval flags so an admin must manually re-verify
 * before student assessments can use the updated blueprint.
 */
async function saveDraftProfileAndBlueprint({ courseId, profileData = {}, blueprintData = {}, adminId = null }) {
  if (!courseId || !mongoose.Types.ObjectId.isValid(String(courseId))) {
    throw new BlueprintServiceError('INVALID_COURSE_ID', 'Invalid course ID.', 400);
  }

  const course = await Course.findById(courseId).lean();
  if (!course) {
    throw new BlueprintServiceError('COURSE_NOT_FOUND', 'Course not found.', 404);
  }
  if (course.isActive === false) {
    throw new BlueprintServiceError('COURSE_INACTIVE', 'Cannot configure blueprint for an inactive course.', 400);
  }

  const prereqs = Array.isArray(profileData.prerequisiteCourses)
    ? profileData.prerequisiteCourses
    : [];

  if (prereqs.length > 0) {
    const prereqIds = prereqs.map((p) => p.course).filter(Boolean);
    const foundCourses = await Course.find({ _id: { $in: prereqIds } }).select('_id').lean();
    if (foundCourses.length !== new Set(prereqIds.map(String)).size) {
      throw new BlueprintServiceError(
        'INVALID_PREREQUISITE_COURSE',
        'One or more prerequisite course IDs do not exist in the EGSA catalog.',
        400
      );
    }

    const allProfiles = await CourseCompetencyProfile.find({}).select('course prerequisiteCourses').lean();
    const edgeMap = new Map();
    for (const p of allProfiles) {
      edgeMap.set(
        String(p.course),
        (p.prerequisiteCourses || []).map((e) => String(e.course))
      );
    }
    detectPrerequisiteCycle(course._id, prereqIds, edgeMap);
  }

  let profile = await CourseCompetencyProfile.findOne({ course: course._id });
  if (!profile) {
    profile = new CourseCompetencyProfile({
      course: course._id,
      levelTier: course.levelTier || 1,
      category: course.category || 'Space Technologies',
      division: course.division || 'UNIVERSITY',
    });
  }

  if (profileData.topicConfigs !== undefined && Array.isArray(profileData.topicConfigs)) {
    const cleanTopicConfigs = profileData.topicConfigs
      .filter((tc) => tc && String(tc.topicName || '').trim())
      .map((tc) => ({
        topicName: String(tc.topicName).trim(),
        learningObjectives: Array.isArray(tc.learningObjectives)
          ? tc.learningObjectives.map((o) => String(o || '').trim()).filter(Boolean)
          : [],
        competencyKeys: Array.isArray(tc.competencyKeys)
          ? tc.competencyKeys.map((k) => String(k || '').trim()).filter(Boolean)
          : [],
      }));
    profile.topicConfigs = cleanTopicConfigs;

    const derivedTopics = cleanTopicConfigs.map((t) => t.topicName);
    const derivedObjectives = Array.from(
      new Set(cleanTopicConfigs.flatMap((t) => t.learningObjectives))
    );
    if (profileData.topicsCovered === undefined && derivedTopics.length > 0) {
      profile.topicsCovered = derivedTopics;
    }
    if (profileData.learningObjectives === undefined && derivedObjectives.length > 0) {
      profile.learningObjectives = derivedObjectives;
    }
  }
  if (profileData.requiredCompetencies !== undefined) {
    profile.requiredCompetencies = profileData.requiredCompetencies;
  }
  if (profileData.learningObjectives !== undefined) {
    profile.learningObjectives = profileData.learningObjectives;
  }
  if (profileData.topicsCovered !== undefined) {
    profile.topicsCovered = profileData.topicsCovered;
  }
  if (profileData.prerequisiteCourses !== undefined) {
    profile.prerequisiteCourses = profileData.prerequisiteCourses;
  }
  if (profileData.needsAdminReview !== undefined) {
    profile.needsAdminReview = Boolean(profileData.needsAdminReview);
  }
  if (profileData.reviewReasons !== undefined) {
    profile.reviewReasons = profileData.reviewReasons;
  }
  if (profileData.isPilotEnabled !== undefined) {
    profile.isPilotEnabled = Boolean(profileData.isPilotEnabled);
  }

  // Condition 2: Always revert to DRAFT_AUTO on edits until explicit admin approval/publish
  profile.blueprintStatus = 'DRAFT_AUTO';
  profile.approvalChecklist = {
    competenciesReviewed: false,
    learningObjectivesReviewed: false,
    questionBlueprintReviewed: false,
    prerequisitesReviewed: false,
  };
  profile.approvedByAdminId = null;
  profile.approvedAt = null;
  await profile.save();

  let blueprint = await AiAssessmentBlueprint.findOne({ course: course._id });
  if (!blueprint) {
    blueprint = new AiAssessmentBlueprint({
      course: course._id,
      competencyProfile: profile._id,
    });
  } else {
    if (
      blueprint.poolGeneration?.status === 'QUEUED' ||
      blueprint.poolGeneration?.status === 'GENERATING'
    ) {
      throw new BlueprintServiceError(
        'POOL_GENERATION_IN_PROGRESS',
        'Wait for active question pool generation to finish before editing configuration.',
        409
      );
    }
    blueprint.version = (blueprint.version || 1) + 1;
  }

  if (blueprintData.assessmentTopic !== undefined) blueprint.assessmentTopic = blueprintData.assessmentTopic;
  if (blueprintData.subtopics !== undefined) {
    blueprint.subtopics = Array.isArray(blueprintData.subtopics)
      ? blueprintData.subtopics.map((s) => String(s || '').trim()).filter(Boolean)
      : [];
  }
  if (blueprintData.lowPoolThreshold !== undefined) {
    blueprint.lowPoolThreshold =
      blueprintData.lowPoolThreshold === null || blueprintData.lowPoolThreshold === ''
        ? null
        : Math.max(0, Number(blueprintData.lowPoolThreshold) || 0);
  }
  if (blueprintData.purpose !== undefined) blueprint.purpose = blueprintData.purpose;
  if (blueprintData.instructions !== undefined) blueprint.instructions = blueprintData.instructions;
  if (blueprintData.targetDifficulty !== undefined) blueprint.targetDifficulty = blueprintData.targetDifficulty;
  if (blueprintData.competencyDistribution !== undefined) {
    blueprint.competencyDistribution = blueprintData.competencyDistribution;
  }
  if (blueprintData.questionCount !== undefined) blueprint.questionCount = blueprintData.questionCount;
  if (blueprintData.timeLimitMinutes !== undefined) blueprint.timeLimitMinutes = blueprintData.timeLimitMinutes;
  if (blueprintData.typeDistribution !== undefined) blueprint.typeDistribution = blueprintData.typeDistribution;
  if (blueprintData.difficultyDistribution !== undefined) {
    const dd = blueprintData.difficultyDistribution || {};
    blueprint.difficultyDistribution = {
      easy: Number(dd.easy ?? dd.beginner) || 0,
      medium: Number(dd.medium ?? dd.intermediate) || 0,
      hard: Number(dd.hard ?? dd.advanced) || 0,
    };
  }
  if (blueprintData.passingThreshold !== undefined) blueprint.passingThreshold = blueprintData.passingThreshold;
  if (blueprintData.readinessBands !== undefined) blueprint.readinessBands = blueprintData.readinessBands;
  if (blueprintData.shortAnswerRubrics !== undefined) blueprint.shortAnswerRubrics = blueprintData.shortAnswerRubrics;
  if (blueprintData.isActive !== undefined) blueprint.isActive = Boolean(blueprintData.isActive);
  if (adminId) blueprint.updatedByAdminId = adminId;

  const mult =
    blueprintData.targetPoolMultiplier !== undefined
      ? Math.min(6, Math.max(1, Number(blueprintData.targetPoolMultiplier) || 2))
      : Number(blueprint.poolGeneration?.poolMultiplier) || 2;
  blueprint.poolGeneration = {
    ...(blueprint.poolGeneration?.toObject ? blueprint.poolGeneration.toObject() : blueprint.poolGeneration || {}),
    status: 'IDLE',
    poolMultiplier: mult,
    targetPoolSize: Math.ceil((Number(blueprint.questionCount) || 12) * mult),
    lastError: '',
    updatedAt: new Date(),
  };

  await blueprint.save();

  // Preserve any currently published ACTIVE snapshot for student assessments while this new draft awaits pool generation & publish.
  return { profile, blueprint };
}

/**
 * Invalidates an active ADMIN_VERIFIED blueprint & snapshot when approved pool questions
 * are modified, rejected, archived, or replaced. Preserves all snapshot documents and
 * historical attempts untouched; requires explicit Admin re-approval for new assessments.
 */
async function invalidateBlueprintApprovalIfVerified(courseId, adminId = null, reason = '') {
  if (!courseId || !mongoose.Types.ObjectId.isValid(String(courseId))) return { invalidated: false };

  // Always supersede active snapshots when approved questions change so stale snapshots are never served.
  await AiAssessmentBlueprintSnapshot.updateMany(
    { course: courseId, publicationStatus: 'ACTIVE' },
    { $set: { publicationStatus: 'SUPERSEDED', isLatestApproved: false } }
  );

  const [profile, blueprint] = await Promise.all([
    CourseCompetencyProfile.findOne({ course: courseId }),
    AiAssessmentBlueprint.findOne({ course: courseId }),
  ]);

  if (!profile || profile.blueprintStatus !== 'ADMIN_VERIFIED') {
    return { invalidated: false, profile, blueprint };
  }

  profile.blueprintStatus = 'DRAFT_AUTO';
  profile.needsAdminReview = true;
  profile.approvalChecklist = {
    competenciesReviewed: false,
    learningObjectivesReviewed: false,
    questionBlueprintReviewed: false,
    prerequisitesReviewed: false,
  };
  profile.approvedByAdminId = null;
  profile.approvedAt = null;
  if (reason) {
    const existingReasons = Array.isArray(profile.reviewReasons) ? profile.reviewReasons : [];
    profile.reviewReasons = [reason, ...existingReasons.filter((r) => r !== reason)].slice(0, 10);
  }
  await profile.save();

  if (blueprint) {
    blueprint.version = (blueprint.version || 1) + 1;
    if (adminId) blueprint.updatedByAdminId = adminId;
    await blueprint.save();
  }

  return { invalidated: true, profile, blueprint };
}

/**
 * Shared immutable STAGING -> ACTIVE snapshot publication core.
 * Used both by legacy approveCourseBlueprint (manual checklist) and automated publishCourseBlueprint.
 */
async function executeBlueprintSnapshotPublication({
  courseId,
  adminId,
  approvalChecklist = null,
  reviewNotes = '',
  requireChecklist = true,
  requireFullReadyPool = false,
  bumpVersionOnPoolExpansion = false,
  generationMode = 'POOL',
}) {
  const effectiveGenerationMode = generationMode === 'PER_ATTEMPT' ? 'PER_ATTEMPT' : 'POOL';
  const isPerAttemptMode = effectiveGenerationMode === 'PER_ATTEMPT';
  if (!adminId || !mongoose.Types.ObjectId.isValid(String(adminId))) {
    throw new BlueprintServiceError('ADMIN_REQUIRED', 'A valid administrator ID is required to approve a blueprint.', 403);
  }
  if (!courseId || !mongoose.Types.ObjectId.isValid(String(courseId))) {
    throw new BlueprintServiceError('INVALID_COURSE_ID', 'Invalid course ID.', 400);
  }

  if (requireChecklist) {
    const checklist = approvalChecklist || {};
    if (
      checklist.competenciesReviewed !== true ||
      checklist.learningObjectivesReviewed !== true ||
      checklist.questionBlueprintReviewed !== true ||
      checklist.prerequisitesReviewed !== true
    ) {
      throw new BlueprintServiceError(
        'REVIEW_CHECKLIST_INCOMPLETE',
        'Admin approval requires reviewing competencies, learning objectives, question blueprint, and prerequisite relationships.',
        400
      );
    }
  }

  const course = await Course.findById(courseId).select('_id isActive title').lean();
  if (!course) {
    throw new BlueprintServiceError('COURSE_NOT_FOUND', 'Course not found.', 404);
  }
  if (course.isActive === false) {
    throw new BlueprintServiceError('COURSE_INACTIVE', 'Cannot approve a blueprint for an inactive course.', 400);
  }

  const profile = await CourseCompetencyProfile.findOne({ course: courseId });
  if (!profile) {
    throw new BlueprintServiceError('PROFILE_NOT_FOUND', 'Course competency profile not found.', 404);
  }
  const blueprint = await AiAssessmentBlueprint.findOne({ course: courseId });
  if (!blueprint || blueprint.isActive !== true) {
    throw new BlueprintServiceError('BLUEPRINT_NOT_FOUND', 'Active assessment blueprint not found for this course.', 404);
  }

  if (
    !isPerAttemptMode &&
    requireFullReadyPool &&
    (blueprint.poolGeneration?.status === 'QUEUED' || blueprint.poolGeneration?.status === 'GENERATING')
  ) {
    throw new BlueprintServiceError(
      'POOL_GENERATION_IN_PROGRESS',
      'Cannot publish while automated question pool generation is still running.',
      409
    );
  }

  await blueprint.validate();

  if (!Array.isArray(profile.requiredCompetencies) || profile.requiredCompetencies.length === 0) {
    throw new BlueprintServiceError('MISSING_COMPETENCIES', 'Cannot approve a profile with no competencies.', 400);
  }
  if (!Array.isArray(profile.learningObjectives) || profile.learningObjectives.length === 0) {
    throw new BlueprintServiceError('MISSING_OBJECTIVES', 'Cannot approve a profile with no learning objectives.', 400);
  }

  // Re-verify DAG acyclicity prior to approval/publish
  const allProfiles = await CourseCompetencyProfile.find({}).select('course prerequisiteCourses').lean();
  const edgeMap = new Map();
  for (const p of allProfiles) {
    edgeMap.set(
      String(p.course),
      (p.prerequisiteCourses || []).map((e) => String(e.course))
    );
  }
  detectPrerequisiteCycle(
    profile.course,
    (profile.prerequisiteCourses || []).map((p) => p.course),
    edgeMap
  );

  // Refresh snapshot cleanly when background pool expansion adds new APPROVED questions
  const latestActiveSnap = bumpVersionOnPoolExpansion
    ? await AiAssessmentBlueprintSnapshot.findLatestActiveForCourse(course._id).lean()
    : null;
  if (bumpVersionOnPoolExpansion && profile.blueprintStatus === 'ADMIN_VERIFIED' && latestActiveSnap) {
    const approvedPoolCountNow = await AiAssessmentQuestion.countDocuments({
      course: course._id,
      status: { $in: VERIFIED_QUESTION_STATUSES },
    });
    if (approvedPoolCountNow > (latestActiveSnap.approvedQuestionIds || []).length) {
      blueprint.version = Math.max(blueprint.version || 1, latestActiveSnap.version || 1) + 1;
      await blueprint.save();
    }
  }

  // Idempotent return if this exact blueprint version & mode already has an ACTIVE snapshot and ADMIN_VERIFIED profile
  const targetVersion = blueprint.version || 1;
  const existingSnapshot = await AiAssessmentBlueprintSnapshot.findOne({
    course: course._id,
    version: targetVersion,
  });
  if (
    existingSnapshot &&
    existingSnapshot.publicationStatus === 'ACTIVE' &&
    existingSnapshot.isLatestApproved === true &&
    profile.blueprintStatus === 'ADMIN_VERIFIED' &&
    (existingSnapshot.generationMode || 'POOL') === effectiveGenerationMode
  ) {
    return { profile, blueprint, snapshot: existingSnapshot, idempotentReplay: true };
  }

  const { evaluatePoolFeasibility, resolveCompetencyTargets, buildExactAttemptSlotPlan } = require('./questionGenService');
  let feasibility = null;
  let approvedQuestions = [];

  if (isPerAttemptMode) {
    // Validate deterministic slot feasibility for per-attempt configuration without requiring a pre-generated pool
    buildExactAttemptSlotPlan({ profile, blueprint });
  } else {
    // Legacy POOL mode: exact pool feasibility check against ADMIN_VERIFIED questions
    const poolQuestions = await AiAssessmentQuestion.find({ course: course._id }).lean();
    feasibility = evaluatePoolFeasibility({
      allQuestions: poolQuestions,
      profile,
      blueprint,
    });

    if (feasibility.feasibilityStatus === 'UNKNOWN') {
      throw new BlueprintServiceError(
        'POOL_FEASIBILITY_TIMEOUT',
        'Unable to verify question pool feasibility within the solver time budget. Please retry.',
        503
      );
    }
    if (!feasibility.canAssembleValidSet) {
      throw new BlueprintServiceError(
        requireFullReadyPool ? 'POOL_NOT_READY' : 'INSUFFICIENT_APPROVED_QUESTIONS',
        'Question pool cannot assemble a valid assessment matching the required question count, competencies, difficulty, and types.',
        409
      );
    }
    if (requireFullReadyPool && feasibility.poolReadiness !== 'READY') {
      throw new BlueprintServiceError(
        'POOL_NOT_READY',
        `Question pool is incomplete (${feasibility.acceptedCount}/${feasibility.targetPoolSize} validated questions). Generate question pool until Ready before publishing.`,
        409
      );
    }

    approvedQuestions = poolQuestions.filter((q) => VERIFIED_QUESTION_STATUSES.includes(q.status));
  }

  const approvedAt = new Date();
  const cleanReviewNotes = String(reviewNotes || '').trim();
  const compTargets = resolveCompetencyTargets(profile, blueprint);

  // Clean up any abandoned STAGING snapshot from an interrupted previous retry for this exact version
  if (existingSnapshot && existingSnapshot.publicationStatus === 'STAGING') {
    await AiAssessmentBlueprintSnapshot.deleteOne({
      _id: existingSnapshot._id,
      publicationStatus: 'STAGING',
    });
  } else if (
    existingSnapshot &&
    (existingSnapshot.publicationStatus === 'SUPERSEDED' ||
      (existingSnapshot.publicationStatus === 'ACTIVE' &&
        (existingSnapshot.generationMode || 'POOL') !== effectiveGenerationMode))
  ) {
    // Superseded or mode switch on same version -> bump version cleanly for immutable snapshot history
    blueprint.version = targetVersion + 1;
    await blueprint.save();
  }

  const publishVersion = blueprint.version || 1;
  const snapshot = await AiAssessmentBlueprintSnapshot.create({
    course: course._id,
    blueprintId: blueprint._id,
    version: publishVersion,
    isLatestApproved: false,
    publicationStatus: 'STAGING',
    generationMode: effectiveGenerationMode,
    profileSnapshot: {
      requiredCompetencies: (profile.requiredCompetencies || []).map((c) =>
        typeof c.toObject === 'function' ? c.toObject() : { ...c }
      ),
      learningObjectives: [...(profile.learningObjectives || [])],
      topicsCovered: [...(profile.topicsCovered || [])],
      topicConfigs: (profile.topicConfigs || []).map((tc) =>
        typeof tc.toObject === 'function' ? tc.toObject() : { ...tc }
      ),
      prerequisiteCourses: (profile.prerequisiteCourses || []).map((p) =>
        typeof p.toObject === 'function' ? p.toObject() : { ...p }
      ),
    },
    blueprintSnapshot: {
      assessmentTopic: blueprint.assessmentTopic || course.title || '',
      subtopics: Array.isArray(blueprint.subtopics) ? [...blueprint.subtopics] : [],
      purpose: blueprint.purpose || '',
      instructions: blueprint.instructions || '',
      targetDifficulty: blueprint.targetDifficulty || '',
      questionCount: blueprint.questionCount,
      timeLimitMinutes: blueprint.timeLimitMinutes,
      typeDistribution: {
        mcq: blueprint.typeDistribution?.mcq || 0,
        multiSelect: blueprint.typeDistribution?.multiSelect || 0,
        trueFalse: blueprint.typeDistribution?.trueFalse || 0,
        shortAnswer: blueprint.typeDistribution?.shortAnswer || 0,
      },
      difficultyDistribution: {
        easy: blueprint.difficultyDistribution?.easy || 0,
        medium: blueprint.difficultyDistribution?.medium || 0,
        hard: blueprint.difficultyDistribution?.hard || 0,
      },
      competencyDistribution: compTargets.map((c) => ({
        competencyKey: c.competencyKey,
        count: c.count,
      })),
      passingThreshold: blueprint.passingThreshold,
      readinessBands: {
        stronglyPreparedMin: blueprint.readinessBands?.stronglyPreparedMin ?? 85,
        preparedMin: blueprint.readinessBands?.preparedMin ?? 70,
        needsImprovementMin: blueprint.readinessBands?.needsImprovementMin ?? 50,
      },
    },
    approvedQuestions: approvedQuestions.map((q) => ({
      sourceQuestionId: q._id,
      type: q.type,
      competencyKey: q.competencyKey,
      competencyName: q.competencyName,
      topic: q.topic,
      difficulty: q.difficulty,
      prompt: q.prompt,
      options: Array.isArray(q.options) ? [...q.options] : [],
      maxPoints: q.maxPoints || 1,
      correctOptionIndex: q.correctOptionIndex ?? null,
      correctOptionIndices: Array.isArray(q.correctOptionIndices) ? [...q.correctOptionIndices] : [],
      correctBoolean: typeof q.correctBoolean === 'boolean' ? q.correctBoolean : null,
      explanation: q.explanation || '',
      gradingRubric: q.gradingRubric || '',
      expectedKeyPoints: Array.isArray(q.expectedKeyPoints) ? [...q.expectedKeyPoints] : [],
    })),
    approvedQuestionIds: approvedQuestions.map((q) => q._id),
    approvedByAdminId: adminId,
    approvedAt,
    reviewNotes: cleanReviewNotes,
  });

  const prevActiveIds = (
    await AiAssessmentBlueprintSnapshot.find({
      course: course._id,
      _id: { $ne: snapshot._id },
      publicationStatus: 'ACTIVE',
    })
      .select('_id')
      .lean()
  ).map((s) => s._id);

  try {
    if (prevActiveIds.length > 0) {
      await AiAssessmentBlueprintSnapshot.updateMany(
        { _id: { $in: prevActiveIds } },
        { $set: { publicationStatus: 'SUPERSEDED', isLatestApproved: false } }
      );
    }

    snapshot.publicationStatus = 'ACTIVE';
    snapshot.isLatestApproved = true;
    await snapshot.save();

    profile.approvalChecklist = {
      competenciesReviewed: true,
      learningObjectivesReviewed: true,
      questionBlueprintReviewed: true,
      prerequisitesReviewed: true,
    };
    profile.blueprintStatus = 'ADMIN_VERIFIED';
    profile.needsAdminReview = false;
    profile.approvedByAdminId = adminId;
    profile.approvedAt = approvedAt;
    profile.reviewNotes = cleanReviewNotes;
    await profile.save();
  } catch (err) {
    // Recovery: revert STAGING snapshot and restore previously valid ACTIVE snapshot if any
    await AiAssessmentBlueprintSnapshot.updateOne(
      { _id: snapshot._id },
      { $set: { publicationStatus: 'STAGING', isLatestApproved: false } }
    ).catch(() => {});
    if (prevActiveIds.length > 0) {
      await AiAssessmentBlueprintSnapshot.updateMany(
        { _id: { $in: prevActiveIds } },
        { $set: { publicationStatus: 'ACTIVE', isLatestApproved: true } }
      ).catch(() => {});
    }
    throw err;
  }

  return { profile, blueprint, snapshot, feasibility };
}

/**
 * Legacy manual checklist approval entrypoint (backward compatible).
 */
async function approveCourseBlueprint({ courseId, adminId, approvalChecklist, reviewNotes = '' }) {
  return executeBlueprintSnapshotPublication({
    courseId,
    adminId,
    approvalChecklist,
    reviewNotes,
    requireChecklist: true,
    requireFullReadyPool: false,
  });
}

/**
 * Publishes an approved reusable assessment configuration snapshot for student self-assessments.
 * Defaults to PER_ATTEMPT mode (no shared pre-generated question pool required); accepts
 * explicit generationMode='POOL' for backward compatibility with verified pool snapshots.
 */
async function publishCourseBlueprint({
  courseId,
  adminId,
  reviewNotes = '',
  generationMode = 'PER_ATTEMPT',
}) {
  const mode = generationMode === 'POOL' ? 'POOL' : 'PER_ATTEMPT';
  return executeBlueprintSnapshotPublication({
    courseId,
    adminId,
    approvalChecklist: null,
    reviewNotes:
      reviewNotes ||
      (mode === 'PER_ATTEMPT'
        ? 'Published approved per-attempt AI assessment configuration.'
        : 'Published validated automated AI question pool.'),
    requireChecklist: false,
    requireFullReadyPool: mode === 'POOL',
    generationMode: mode,
  });
}

/**
 * Publishes an immutable next-version snapshot after background pool expansion adds new APPROVED questions
 * to an already ADMIN_VERIFIED course. Never elevates a non-ADMIN_VERIFIED profile and preserves the
 * existing approving admin ID for audit attribution.
 */
async function refreshSnapshotAfterPoolExpansion({ courseId }) {
  const [profile, blueprint] = await Promise.all([
    CourseCompetencyProfile.findOne({ course: courseId }).lean(),
    AiAssessmentBlueprint.findOne({ course: courseId }).lean(),
  ]);
  if (!profile || !blueprint || profile.blueprintStatus !== 'ADMIN_VERIFIED') {
    return null;
  }
  const attributionAdminId = profile.approvedByAdminId || blueprint.updatedByAdminId;
  if (!attributionAdminId) {
    return null;
  }
  return executeBlueprintSnapshotPublication({
    courseId,
    adminId: attributionAdminId,
    approvalChecklist: null,
    reviewNotes: profile.reviewNotes || 'Automated background pool expansion snapshot refresh.',
    requireChecklist: false,
    requireFullReadyPool: false,
    bumpVersionOnPoolExpansion: true,
  });
}

module.exports = {
  BlueprintServiceError,
  sanitizeQuestionForStudent,
  sanitizeSubmittedQuestionForStudent,
  sanitizeAttemptForStudent,
  detectPrerequisiteCycle,
  assertProfileIsAdminVerified,
  isCourseEligibleForAssessment,
  getVerifiedBlueprintForCourse,
  getActivePublishedSnapshotForCourse,
  saveDraftProfileAndBlueprint,
  invalidateBlueprintApprovalIfVerified,
  approveCourseBlueprint,
  publishCourseBlueprint,
  refreshSnapshotAfterPoolExpansion,
};
