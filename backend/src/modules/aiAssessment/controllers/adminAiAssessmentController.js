const Course = require('../../student/models/Course');
const CourseCompetencyProfile = require('../models/CourseCompetencyProfile');
const AiAssessmentBlueprint = require('../models/AiAssessmentBlueprint');
const AiAssessmentAttempt = require('../models/AiAssessmentAttempt');
const AiAssessmentQuestion = require('../models/AiAssessmentQuestion');
const {
  QUESTION_STATUS,
  DRAFT_QUESTION_STATUSES,
  VERIFIED_QUESTION_STATUSES,
} = AiAssessmentQuestion;
const AiGenerationJob = require('../models/AiGenerationJob');
const AiAssessmentBlueprintSnapshot = require('../models/AiAssessmentBlueprintSnapshot');
const AiAssessmentConfig = require('../models/AiAssessmentConfig');
const AiGenerationLog = require('../models/AiGenerationLog');
const { recordAudit } = require('../../admin/services/auditService');
const {
  BlueprintServiceError,
  saveDraftProfileAndBlueprint,
  invalidateBlueprintApprovalIfVerified,
  approveCourseBlueprint,
  publishCourseBlueprint,
} = require('../services/blueprintService');
const {
  QuestionPoolError,
  normalizeDifficultyLabel,
  computePromptHash,
  computePromptBigrams,
  validateQuestionCandidate,
  evaluatePoolFeasibility,
  generateQuestionPoolBatch,
  startAutomatedPoolGenerationJob,
  replacePoolQuestion: replacePoolQuestionSvc,
} = require('../services/questionGenService');
const { AiProviderError } = require('../services/llmProviderService');

function assertCourseInDivisionScope(course, scopeDivision) {
  if (!scopeDivision || scopeDivision === 'all') return;
  if (course.division && course.division !== scopeDivision) {
    throw new BlueprintServiceError(
      'DIVISION_SCOPE_FORBIDDEN',
      `Access denied: course belongs to division ${course.division}.`,
      403
    );
  }
}

function handleAdminError(err, res, next) {
  if (err instanceof BlueprintServiceError || err instanceof QuestionPoolError || err instanceof AiProviderError) {
    return res.status(err.statusCode).json({
      success: false,
      code: err.code,
      message: err.message,
      error: { code: err.code, message: err.message },
    });
  }
  if (
    err?.name === 'ValidationError' ||
    /typeDistribution sum|difficultyDistribution sum|competencyDistribution sum|readinessBands thresholds/i.test(err?.message || '')
  ) {
    return res.status(400).json({
      success: false,
      code: 'VALIDATION_ERROR',
      message: err.message,
      error: { code: 'VALIDATION_ERROR', message: err.message },
    });
  }
  return next(err);
}

/**
 * GET /admin-api/ai-assessment/analytics
 * Division-scoped aggregated readiness & AI telemetry (never exposes student PII or raw answers).
 */
async function getAnalytics(req, res, next) {
  try {
    const courseFilter = { isActive: true };
    if (req.scopeDivision && req.scopeDivision !== 'all') {
      courseFilter.division = req.scopeDivision;
    }

    const scopedCourses = await Course.find(courseFilter).select('_id').lean();
    const scopedCourseIds = scopedCourses.map((c) => c._id);

    const [
      totalAttempts,
      submittedStats,
      readinessDistribution,
      topMissingCompetencies,
      blueprintStats,
      logStats,
      recentFailures,
    ] = await Promise.all([
      AiAssessmentAttempt.countDocuments({ course: { $in: scopedCourseIds } }),
      AiAssessmentAttempt.aggregate([
        { $match: { course: { $in: scopedCourseIds }, status: 'SUBMITTED' } },
        {
          $group: {
            _id: null,
            submittedCount: { $sum: 1 },
            avgPercentage: { $avg: '$evaluation.percentage' },
            preparedCount: { $sum: { $cond: [{ $eq: ['$evaluation.isPrepared', true] }, 1, 0] } },
          },
        },
      ]),
      AiAssessmentAttempt.aggregate([
        { $match: { course: { $in: scopedCourseIds }, status: 'SUBMITTED' } },
        { $group: { _id: '$evaluation.readinessLevel', count: { $sum: 1 } } },
      ]),
      AiAssessmentAttempt.aggregate([
        { $match: { course: { $in: scopedCourseIds }, status: 'SUBMITTED' } },
        { $unwind: '$evaluation.missingCompetencies' },
        { $group: { _id: '$evaluation.missingCompetencies', count: { $sum: 1 } } },
        { $sort: { count: -1 } },
        { $limit: 10 },
      ]),
      CourseCompetencyProfile.aggregate([
        { $match: { course: { $in: scopedCourseIds } } },
        { $group: { _id: '$blueprintStatus', count: { $sum: 1 } } },
      ]),
      AiGenerationLog.aggregate([
        { $match: { $or: [{ courseId: { $in: scopedCourseIds } }, { courseId: null }] } },
        {
          $group: {
            _id: '$status',
            count: { $sum: 1 },
            avgLatencyMs: { $avg: '$latencyMs' },
          },
        },
      ]),
      AiGenerationLog.find({
        status: 'FAILED',
        $or: [{ courseId: { $in: scopedCourseIds } }, { courseId: null }],
      })
        .sort({ createdAt: -1 })
        .limit(15)
        .select('operation courseId provider model promptVersion errorCode errorMessage latencyMs createdAt')
        .lean(),
    ]);

    const summary = submittedStats[0] || { submittedCount: 0, avgPercentage: 0, preparedCount: 0 };

    res.json({
      success: true,
      data: {
        divisionScope: req.scopeDivision || 'all',
        attempts: {
          totalAttempts,
          submittedCount: summary.submittedCount,
          avgPercentage: summary.submittedCount ? Math.round(summary.avgPercentage * 10) / 10 : 0,
          preparedRate:
            summary.submittedCount > 0
              ? Math.round((summary.preparedCount / summary.submittedCount) * 1000) / 10
              : 0,
          readinessDistribution,
          topMissingCompetencies,
        },
        blueprints: blueprintStats,
        aiTelemetry: {
          statusBreakdown: logStats,
          recentFailures,
        },
      },
    });
  } catch (err) {
    next(err);
  }
}

/**
 * GET /admin-api/ai-assessment/blueprints
 * Lists courses within req.scopeDivision with competency profile & blueprint approval status.
 */
async function listBlueprints(req, res, next) {
  try {
    const courseFilter = { isActive: true };
    if (req.scopeDivision && req.scopeDivision !== 'all') {
      courseFilter.division = req.scopeDivision;
    }
    if (req.query.category) courseFilter.category = req.query.category;

    const courses = await Course.find(courseFilter)
      .select('_id title category level levelTier division status published')
      .sort({ category: 1, levelTier: 1, title: 1 })
      .lean();

    const courseIds = courses.map((c) => c._id);
    const [profiles, blueprints, activeSnapshots] = await Promise.all([
      CourseCompetencyProfile.find({ course: { $in: courseIds } }).lean(),
      AiAssessmentBlueprint.find({ course: { $in: courseIds } }).lean(),
      AiAssessmentBlueprintSnapshot.find({
        course: { $in: courseIds },
        publicationStatus: 'ACTIVE',
        isLatestApproved: true,
      })
        .select('course version generationMode approvedAt')
        .lean(),
    ]);

    const profileMap = new Map(profiles.map((p) => [String(p.course), p]));
    const blueprintMap = new Map(blueprints.map((b) => [String(b.course), b]));
    const snapshotMap = new Map(activeSnapshots.map((s) => [String(s.course), s]));

    let items = courses.map((c) => {
      const profile = profileMap.get(String(c._id)) || null;
      const blueprint = blueprintMap.get(String(c._id)) || null;
      const snap = snapshotMap.get(String(c._id)) || null;
      return {
        course: c,
        blueprintStatus: profile?.blueprintStatus || 'NOT_CONFIGURED',
        poolGenerationStatus: blueprint?.poolGeneration?.status || 'IDLE',
        generationMode: snap?.generationMode || 'PER_ATTEMPT',
        snapshotVersion: snap?.version || null,
        blueprintVersion: blueprint?.version || null,
        assessmentTopic: blueprint?.assessmentTopic || '',
        needsAdminReview: profile ? Boolean(profile.needsAdminReview) : true,
        isPilotEnabled: Boolean(profile?.isPilotEnabled),
        competencyCount: profile?.requiredCompetencies?.length || 0,
        prerequisiteCount: profile?.prerequisiteCourses?.length || 0,
        questionCount: blueprint?.questionCount || null,
        timeLimitMinutes: blueprint?.timeLimitMinutes || null,
        passingThreshold: blueprint?.passingThreshold || null,
        approvedAt: profile?.approvedAt || null,
        approvedByAdminId: profile?.approvedByAdminId || null,
      };
    });

    if (req.query.status) {
      items = items.filter((i) => i.blueprintStatus === req.query.status);
    }
    if (req.query.needsAdminReview === 'true') {
      items = items.filter((i) => i.needsAdminReview === true);
    }

    res.json({ success: true, data: items });
  } catch (err) {
    next(err);
  }
}

/**
 * GET /admin-api/ai-assessment/blueprints/:courseId
 */
async function getBlueprintDetail(req, res, next) {
  try {
    const course = await Course.findById(req.params.courseId)
      .populate('mandatoryPrerequisites', 'title level levelTier')
      .populate('recommendedPreviousCourses', 'title level levelTier')
      .lean();

    if (!course) {
      return res.status(404).json({ success: false, message: 'Course not found.' });
    }
    assertCourseInDivisionScope(course, req.scopeDivision);

    const [
      profile,
      blueprint,
      allQuestions,
      latestSnapshot,
      snapshotHistory,
      recentAttemptJobs,
      attemptJobStatsAgg,
      recentProviderFailures,
    ] = await Promise.all([
      CourseCompetencyProfile.findOne({ course: course._id })
        .populate('prerequisiteCourses.course', 'title level levelTier status published')
        .lean(),
      AiAssessmentBlueprint.findOne({ course: course._id }).lean(),
      AiAssessmentQuestion.find({ course: course._id }).lean(),
      AiAssessmentBlueprintSnapshot.findLatestActiveForCourse(course._id)
        .select('version generationMode approvedAt approvedByAdminId approvedQuestionIds publicationStatus')
        .lean(),
      AiAssessmentBlueprintSnapshot.find({ course: course._id })
        .sort({ version: -1 })
        .limit(10)
        .select('version generationMode publicationStatus approvedAt approvedQuestionIds')
        .lean(),
      AiGenerationJob.find({ course: course._id, trigger: 'STUDENT_ATTEMPT' })
        .sort({ createdAt: -1 })
        .limit(12)
        .select(
          'jobId status snapshotVersion attemptSeed attemptId targetCount generatedCount acceptedCount rejectedCount duplicateCount attemptsCount durationMs errorCode lastError queuedAt startedAt completedAt createdAt'
        )
        .lean(),
      AiGenerationJob.aggregate([
        { $match: { course: course._id, trigger: 'STUDENT_ATTEMPT' } },
        {
          $group: {
            _id: '$status',
            count: { $sum: 1 },
            avgDurationMs: { $avg: '$durationMs' },
          },
        },
      ]),
      AiGenerationLog.find({ courseId: course._id, status: 'FAILED' })
        .sort({ createdAt: -1 })
        .limit(10)
        .select('operation model promptVersion errorCode errorMessage latencyMs createdAt')
        .lean(),
    ]);

    const poolSummary =
      profile && blueprint
        ? evaluatePoolFeasibility({ allQuestions, profile, blueprint })
        : null;

    const jobStatsMap = new Map(attemptJobStatsAgg.map((r) => [r._id, r]));
    const readyStats = jobStatsMap.get('READY');
    const generationMonitoring = {
      stats: {
        totalAttemptJobs: attemptJobStatsAgg.reduce((s, r) => s + (r.count || 0), 0),
        readyCount: readyStats?.count || 0,
        activeCount: (jobStatsMap.get('QUEUED')?.count || 0) + (jobStatsMap.get('GENERATING')?.count || 0),
        failedCount: jobStatsMap.get('FAILED')?.count || 0,
        timeoutCount: jobStatsMap.get('TIMEOUT')?.count || 0,
        cancelledCount: jobStatsMap.get('CANCELLED')?.count || 0,
        avgDurationMs: readyStats?.avgDurationMs ? Math.round(readyStats.avgDurationMs) : 0,
      },
      recentAttemptJobs,
      recentProviderFailures,
    };

    res.json({
      success: true,
      data: {
        course,
        profile,
        blueprint,
        poolSummary,
        generationMonitoring,
        snapshotHistory: snapshotHistory.map((s) => ({
          version: s.version,
          generationMode: s.generationMode || 'POOL',
          publicationStatus: s.publicationStatus,
          approvedAt: s.approvedAt,
          approvedQuestionCount: (s.approvedQuestionIds || []).length,
        })),
        latestSnapshot: latestSnapshot
          ? {
              version: latestSnapshot.version,
              generationMode: latestSnapshot.generationMode || 'POOL',
              approvedAt: latestSnapshot.approvedAt,
              approvedQuestionCount: (latestSnapshot.approvedQuestionIds || []).length,
              publicationStatus: latestSnapshot.publicationStatus,
            }
          : null,
      },
    });
  } catch (err) {
    return handleAdminError(err, res, next);
  }
}

/**
 * PUT /admin-api/ai-assessment/blueprints/:courseId
 * Creates or updates a DRAFT_AUTO competency profile & blueprint. Always requires manual re-approval.
 */
async function upsertDraftBlueprint(req, res, next) {
  try {
    const course = await Course.findById(req.params.courseId).lean();
    if (!course) {
      return res.status(404).json({ success: false, message: 'Course not found.' });
    }
    assertCourseInDivisionScope(course, req.scopeDivision);

    const [prevProfile, prevBlueprint] = await Promise.all([
      CourseCompetencyProfile.findOne({ course: course._id })
        .select('blueprintStatus needsAdminReview approvalChecklist approvedByAdminId approvedAt')
        .lean(),
      AiAssessmentBlueprint.findOne({ course: course._id })
        .select('version questionCount timeLimitMinutes passingThreshold')
        .lean(),
    ]);

    const result = await saveDraftProfileAndBlueprint({
      courseId: course._id,
      profileData: req.body.profile || {},
      blueprintData: req.body.blueprint || {},
      adminId: req.user._id,
    });

    await recordAudit({
      user: req.user,
      action: 'AI_BLUEPRINT_DRAFT_UPDATED',
      resource: 'CourseCompetencyProfile',
      resourceId: result.profile._id,
      division: course.division,
      before: prevProfile
        ? {
            blueprintStatus: prevProfile.blueprintStatus,
            needsAdminReview: prevProfile.needsAdminReview,
            approvalChecklist: prevProfile.approvalChecklist,
            blueprintVersion: prevBlueprint?.version || null,
            questionCount: prevBlueprint?.questionCount || null,
            passingThreshold: prevBlueprint?.passingThreshold || null,
          }
        : null,
      after: {
        courseId: course._id,
        blueprintStatus: result.profile.blueprintStatus,
        needsAdminReview: result.profile.needsAdminReview,
        blueprintVersion: result.blueprint.version,
        questionCount: result.blueprint.questionCount,
        passingThreshold: result.blueprint.passingThreshold,
      },
      reason: 'Updated course competency profile or assessment blueprint draft',
    });

    res.json({ success: true, data: result });
  } catch (err) {
    return handleAdminError(err, res, next);
  }
}

/**
 * PATCH /admin-api/ai-assessment/blueprints/:courseId/approve
 * Promotes a reviewed blueprint to ADMIN_VERIFIED after explicit 4-part review checklist.
 */
async function approveBlueprint(req, res, next) {
  try {
    const course = await Course.findById(req.params.courseId).lean();
    if (!course) {
      return res.status(404).json({ success: false, message: 'Course not found.' });
    }
    assertCourseInDivisionScope(course, req.scopeDivision);

    const prevProfile = await CourseCompetencyProfile.findOne({ course: course._id })
      .select('blueprintStatus needsAdminReview approvalChecklist approvedByAdminId approvedAt')
      .lean();

    const result = await approveCourseBlueprint({
      courseId: course._id,
      adminId: req.user._id,
      approvalChecklist: req.body.approvalChecklist,
      reviewNotes: req.body.reviewNotes || '',
    });

    await recordAudit({
      user: req.user,
      action: 'AI_BLUEPRINT_APPROVED',
      resource: 'CourseCompetencyProfile',
      resourceId: result.profile._id,
      division: course.division,
      before: prevProfile
        ? {
            blueprintStatus: prevProfile.blueprintStatus,
            needsAdminReview: prevProfile.needsAdminReview,
            approvalChecklist: prevProfile.approvalChecklist,
            approvedByAdminId: prevProfile.approvedByAdminId,
            approvedAt: prevProfile.approvedAt,
          }
        : null,
      after: {
        courseId: course._id,
        blueprintStatus: result.profile.blueprintStatus,
        needsAdminReview: result.profile.needsAdminReview,
        approvalChecklist: result.profile.approvalChecklist,
        approvedByAdminId: result.profile.approvedByAdminId,
        approvedAt: result.profile.approvedAt,
      },
      reason: req.body.reviewNotes || 'Admin reviewed and approved course competency blueprint',
    });

    res.json({ success: true, data: result });
  } catch (err) {
    return handleAdminError(err, res, next);
  }
}

/**
 * GET /admin-api/ai-assessment/config
 */
async function getGlobalConfig(req, res, next) {
  try {
    let config = await AiAssessmentConfig.findOne({ configKey: 'GLOBAL_DEFAULT' }).lean();
    if (!config) {
      config = await AiAssessmentConfig.create({ configKey: 'GLOBAL_DEFAULT' });
    }
    res.json({ success: true, data: config });
  } catch (err) {
    next(err);
  }
}

/**
 * PUT /admin-api/ai-assessment/config
 */
async function updateGlobalConfig(req, res, next) {
  try {
    const existing = await AiAssessmentConfig.findOne({ configKey: 'GLOBAL_DEFAULT' });
    const before = existing ? existing.toObject() : null;

    const allowed = {};
    for (const field of [
      'defaultQuestionCount',
      'defaultTimeLimitMinutes',
      'defaultPassingThreshold',
      'readinessBands',
      'enabledQuestionTypes',
      'recommendationRules',
      'rateLimitPerHour',
    ]) {
      if (req.body[field] !== undefined) allowed[field] = req.body[field];
    }
    allowed.updatedByAdminId = req.user._id;

    const updated = await AiAssessmentConfig.findOneAndUpdate(
      { configKey: 'GLOBAL_DEFAULT' },
      { $set: allowed },
      { new: true, upsert: true, runValidators: true }
    );

    await recordAudit({
      user: req.user,
      action: 'AI_ASSESSMENT_CONFIG_UPDATED',
      resource: 'AiAssessmentConfig',
      resourceId: updated._id,
      division: req.scopeDivision || 'all',
      before,
      after: updated.toObject(),
      reason: 'Updated global AI Self-Assessment configuration',
    });

    res.json({ success: true, data: updated });
  } catch (err) {
    next(err);
  }
}

/**
 * GET /admin-api/ai-assessment/blueprints/:courseId/questions
 * Lists paginated pool questions and exact pool feasibility summary for Admin review.
 */
async function listPoolQuestions(req, res, next) {
  try {
    const course = await Course.findById(req.params.courseId).lean();
    if (!course) {
      return res.status(404).json({ success: false, message: 'Course not found.' });
    }
    assertCourseInDivisionScope(course, req.scopeDivision);

    const [profile, blueprint, allQuestions] = await Promise.all([
      CourseCompetencyProfile.findOne({ course: course._id }).lean(),
      AiAssessmentBlueprint.findOne({ course: course._id }).lean(),
      AiAssessmentQuestion.find({ course: course._id }).sort({ createdAt: -1 }).lean(),
    ]);

    let filtered = allQuestions;
    if (req.query.status) {
      if (req.query.status === QUESTION_STATUS.DRAFT_AUTO) {
        filtered = filtered.filter((q) => DRAFT_QUESTION_STATUSES.includes(q.status));
      } else if (req.query.status === QUESTION_STATUS.ADMIN_VERIFIED) {
        filtered = filtered.filter((q) => VERIFIED_QUESTION_STATUSES.includes(q.status));
      } else {
        filtered = filtered.filter((q) => q.status === req.query.status);
      }
    }
    if (req.query.competencyKey) filtered = filtered.filter((q) => q.competencyKey === req.query.competencyKey);
    if (req.query.difficulty) {
      const normDiff = normalizeDifficultyLabel(req.query.difficulty) || req.query.difficulty;
      filtered = filtered.filter((q) => q.difficulty === normDiff);
    }
    if (req.query.type) filtered = filtered.filter((q) => q.type === req.query.type);
    if (req.query.search) {
      const qTerm = String(req.query.search).trim().toLowerCase();
      filtered = filtered.filter(
        (q) =>
          String(q.prompt || '').toLowerCase().includes(qTerm) ||
          String(q.topic || '').toLowerCase().includes(qTerm) ||
          String(q.competencyName || '').toLowerCase().includes(qTerm)
      );
    }

    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 20));
    const total = filtered.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const offset = (page - 1) * limit;
    const pagedQuestions = filtered.slice(offset, offset + limit);

    const poolSummary =
      profile && blueprint
        ? evaluatePoolFeasibility({ allQuestions, profile, blueprint })
        : null;

    res.json({
      success: true,
      data: {
        questions: pagedQuestions,
        pagination: { page, limit, total, totalPages },
        poolSummary,
      },
    });
  } catch (err) {
    return handleAdminError(err, res, next);
  }
}

/**
 * POST /admin-api/ai-assessment/blueprints/:courseId/questions/generate
 * Generates a small batch of objective DRAFT_AI pool questions via Ollama.
 */
async function generatePoolQuestions(req, res, next) {
  try {
    const course = await Course.findById(req.params.courseId).lean();
    if (!course) {
      return res.status(404).json({ success: false, message: 'Course not found.' });
    }
    assertCourseInDivisionScope(course, req.scopeDivision);

    const [profile, blueprint] = await Promise.all([
      CourseCompetencyProfile.findOne({ course: course._id }).lean(),
      AiAssessmentBlueprint.findOne({ course: course._id }).lean(),
    ]);
    if (!profile || !blueprint) {
      throw new BlueprintServiceError(
        'BLUEPRINT_NOT_FOUND',
        'Save a course competency profile and blueprint draft before generating questions.',
        404
      );
    }

    const genRes = await generateQuestionPoolBatch({
      course,
      profile,
      blueprint,
      adminId: req.user._id,
      batchSize: req.body.batchSize || 4,
      competencyKey: req.body.competencyKey || '',
      difficulty: req.body.difficulty || '',
      type: req.body.type || '',
    });

    const allQuestions = await AiAssessmentQuestion.find({ course: course._id }).lean();
    const poolSummary = evaluatePoolFeasibility({ allQuestions, profile, blueprint });

    await recordAudit({
      user: req.user,
      action: 'AI_POOL_BATCH_GENERATED',
      resource: 'AiAssessmentQuestion',
      resourceId: blueprint._id,
      division: course.division,
      before: null,
      after: {
        courseId: course._id,
        createdCount: genRes.created.length,
        createdIds: genRes.created.map((q) => q._id),
        rejectedByQuality: genRes.rejectedByQuality,
        skippedDuplicates: genRes.skippedDuplicates,
      },
      reason: 'Generated DRAFT_AI question pool batch via Ollama',
    });

    res.status(201).json({
      success: true,
      data: {
        created: genRes.created,
        rejectedByQuality: genRes.rejectedByQuality,
        skippedDuplicates: genRes.skippedDuplicates,
        validationErrors: genRes.validationErrors,
        aiMetadata: genRes.aiMetadata,
        poolSummary,
      },
    });
  } catch (err) {
    return handleAdminError(err, res, next);
  }
}

/**
 * PATCH /admin-api/ai-assessment/blueprints/:courseId/questions/:questionId
 * Admin edits, approves, rejects, or archives a pool question (no hard deletes).
 * Editing/rejecting/archiving an APPROVED question invalidates active ADMIN_VERIFIED snapshot.
 */
async function updatePoolQuestion(req, res, next) {
  try {
    const course = await Course.findById(req.params.courseId).lean();
    if (!course) {
      return res.status(404).json({ success: false, message: 'Course not found.' });
    }
    assertCourseInDivisionScope(course, req.scopeDivision);

    const [profile, blueprint, question] = await Promise.all([
      CourseCompetencyProfile.findOne({ course: course._id }).lean(),
      AiAssessmentBlueprint.findOne({ course: course._id }).lean(),
      AiAssessmentQuestion.findOne({ _id: req.params.questionId, course: course._id }),
    ]);

    if (!question) {
      throw new QuestionPoolError('QUESTION_NOT_FOUND', 'Pool question not found for this course.', 404);
    }

    const before = {
      status: question.status,
      prompt: question.prompt,
      options: question.options,
      correctOptionIndex: question.correctOptionIndex,
      correctOptionIndices: question.correctOptionIndices,
      correctBoolean: question.correctBoolean,
      explanation: question.explanation,
      competencyKey: question.competencyKey,
      difficulty: question.difficulty,
      isManuallyEdited: question.isManuallyEdited,
    };

    const { ACTIVE_POOL_STATUSES } = AiAssessmentQuestion;
    const wasApproved = VERIFIED_QUESTION_STATUSES.includes(question.status);
    const contentFields = [
      'prompt',
      'options',
      'correctOptionIndex',
      'correctOptionIndices',
      'correctBoolean',
      'explanation',
      'competencyKey',
      'difficulty',
      'learningObjective',
      'topic',
    ];
    const editedFields = contentFields.filter((f) => req.body[f] !== undefined);
    const hasContentEdit = editedFields.length > 0;

    // Security rule: modifying content of an already-verified/approved question ALWAYS revokes
    // prior verification unless the admin explicitly re-verifies with status='ADMIN_VERIFIED'.
    // A manual PATCH without status NEVER retains APPROVED or ADMIN_VERIFIED after content edits.
    let nextStatus = req.body.status !== undefined ? req.body.status : question.status;
    if (hasContentEdit) {
      if (req.body.status === undefined) {
        nextStatus = QUESTION_STATUS.DRAFT_AUTO;
      } else if (wasApproved && req.body.status === QUESTION_STATUS.APPROVED) {
        // Legacy 'APPROVED' cannot be silently preserved after content modification
        nextStatus = QUESTION_STATUS.DRAFT_AUTO;
      }
    }
    const isExplicitReverification = nextStatus === QUESTION_STATUS.ADMIN_VERIFIED || nextStatus === QUESTION_STATUS.APPROVED;

    if (hasContentEdit || isExplicitReverification) {
      const candidateInput = {
        type: question.type,
        competencyKey: req.body.competencyKey ?? question.competencyKey,
        difficulty: req.body.difficulty ?? question.difficulty,
        prompt: req.body.prompt ?? question.prompt,
        options: req.body.options ?? question.options,
        correctOptionIndex:
          req.body.correctOptionIndex !== undefined ? req.body.correctOptionIndex : question.correctOptionIndex,
        correctOptionIndices:
          req.body.correctOptionIndices !== undefined ? req.body.correctOptionIndices : question.correctOptionIndices,
        correctBoolean:
          req.body.correctBoolean !== undefined ? req.body.correctBoolean : question.correctBoolean,
        explanation: req.body.explanation ?? question.explanation,
        learningObjective: req.body.learningObjective ?? question.learningObjective,
        topic: req.body.topic ?? question.topic,
      };

      const otherQuestions = await AiAssessmentQuestion.find({
        course: course._id,
        _id: { $ne: question._id },
        status: { $in: ACTIVE_POOL_STATUSES },
      })
        .select('prompt normalizedPromptHash promptBigrams status')
        .lean();

      const validated = validateQuestionCandidate(candidateInput, {
        profile,
        existingQuestions: otherQuestions,
      });

      if (hasContentEdit) {
        question.competencyKey = validated.competencyKey;
        question.competencyName = validated.competencyName;
        question.difficulty = validated.difficulty;
        question.prompt = validated.prompt;
        question.normalizedPromptHash = computePromptHash(validated.prompt);
        question.promptBigrams = computePromptBigrams(validated.prompt);
        question.options = validated.options;
        question.correctOptionIndex = validated.correctOptionIndex;
        question.correctOptionIndices = validated.correctOptionIndices;
        question.correctBoolean = validated.correctBoolean;
        question.explanation = validated.explanation;
        question.learningObjective = validated.learningObjective;
        question.topic = validated.topic;
        question.isManuallyEdited = true;
        question.lastEditedFields = editedFields;
        question.editedByAdminId = req.user._id;
        question.editedAt = new Date();
      }
      question.qualityValidation = { passed: true, warnings: [], checkedAt: new Date() };
    }

    if (nextStatus !== question.status || isExplicitReverification) {
      question.status = nextStatus;
      if (isExplicitReverification) {
        question.approvedByAdminId = req.user._id;
        question.approvedAt = new Date();
      } else {
        if (nextStatus === QUESTION_STATUS.DRAFT_AUTO || nextStatus === QUESTION_STATUS.DRAFT_AI) {
          question.approvedByAdminId = null;
          question.approvedAt = null;
        }
        if (nextStatus === 'REJECTED' || nextStatus === 'ARCHIVED') {
          question.rejectedByAdminId = req.user._id;
          question.rejectedAt = new Date();
        }
      }
    }
    if (req.body.statusReason !== undefined) {
      question.statusReason = String(req.body.statusReason || '').trim();
    }

    await question.save();

    // Invalidate currently active ADMIN_VERIFIED snapshot if an already-approved question was edited/rejected/archived
    let invalidation = { invalidated: false };
    if (wasApproved && (hasContentEdit || !VERIFIED_QUESTION_STATUSES.includes(nextStatus))) {
      invalidation = await invalidateBlueprintApprovalIfVerified(
        course._id,
        req.user._id,
        'An approved pool question was modified or removed; manual blueprint re-approval is required.'
      );
    }

    const allQuestions = await AiAssessmentQuestion.find({ course: course._id }).lean();
    const poolSummary =
      profile && blueprint ? evaluatePoolFeasibility({ allQuestions, profile, blueprint }) : null;

    await recordAudit({
      user: req.user,
      action: hasContentEdit ? 'AI_QUESTION_EDITED' : 'AI_QUESTION_STATUS_CHANGED',
      resource: 'AiAssessmentQuestion',
      resourceId: question._id,
      division: course.division,
      before,
      after: {
        status: question.status,
        prompt: question.prompt,
        isManuallyEdited: question.isManuallyEdited,
        editedByAdminId: question.editedByAdminId || null,
        editedAt: question.editedAt || null,
        approvedByAdminId: question.approvedByAdminId || null,
        approvedAt: question.approvedAt || null,
        blueprintInvalidated: invalidation.invalidated,
      },
      reason: req.body.statusReason || (hasContentEdit ? 'Admin edited pool question' : `Admin set question status to ${question.status}`),
    });

    res.json({
      success: true,
      data: {
        question,
        blueprintInvalidated: invalidation.invalidated,
        poolSummary,
      },
    });
  } catch (err) {
    return handleAdminError(err, res, next);
  }
}

/**
 * DELETE /admin-api/ai-assessment/blueprints/:courseId/questions/:questionId
 * Soft-archives an invalid question (preserving historical attempt references).
 */
async function deletePoolQuestion(req, res, next) {
  try {
    const course = await Course.findById(req.params.courseId).lean();
    if (!course) {
      return res.status(404).json({ success: false, message: 'Course not found.' });
    }
    assertCourseInDivisionScope(course, req.scopeDivision);

    const [profile, blueprint, question] = await Promise.all([
      CourseCompetencyProfile.findOne({ course: course._id }).lean(),
      AiAssessmentBlueprint.findOne({ course: course._id }).lean(),
      AiAssessmentQuestion.findOne({ _id: req.params.questionId, course: course._id }),
    ]);

    if (!question) {
      throw new QuestionPoolError('QUESTION_NOT_FOUND', 'Pool question not found for this course.', 404);
    }

    const prevStatus = question.status;
    const wasApproved = VERIFIED_QUESTION_STATUSES.includes(prevStatus);
    if (prevStatus !== 'ARCHIVED') {
      question.status = 'ARCHIVED';
      question.rejectedByAdminId = req.user._id;
      question.rejectedAt = new Date();
      question.statusReason = String(req.body?.reason || 'Deleted/archived by Admin during pool review').trim();
      await question.save();
    }

    let invalidation = { invalidated: false };
    if (wasApproved) {
      invalidation = await invalidateBlueprintApprovalIfVerified(
        course._id,
        req.user._id,
        'An approved pool question was deleted; manual blueprint re-approval is required.'
      );
    }

    const allQuestions = await AiAssessmentQuestion.find({ course: course._id }).lean();
    const poolSummary =
      profile && blueprint ? evaluatePoolFeasibility({ allQuestions, profile, blueprint }) : null;

    await recordAudit({
      user: req.user,
      action: 'AI_QUESTION_DELETED',
      resource: 'AiAssessmentQuestion',
      resourceId: question._id,
      division: course.division,
      before: { status: prevStatus, prompt: question.prompt },
      after: { status: question.status, blueprintInvalidated: invalidation.invalidated },
      reason: question.statusReason,
    });

    res.json({
      success: true,
      data: {
        question,
        blueprintInvalidated: invalidation.invalidated,
        poolSummary,
      },
    });
  } catch (err) {
    return handleAdminError(err, res, next);
  }
}

/**
 * POST /admin-api/ai-assessment/blueprints/:courseId/questions/approve
 * Promotes selected DRAFT_AUTO/DRAFT_AI questions (or all drafts) to ADMIN_VERIFIED.
 */
async function approvePoolQuestions(req, res, next) {
  try {
    const course = await Course.findById(req.params.courseId).lean();
    if (!course) {
      return res.status(404).json({ success: false, message: 'Course not found.' });
    }
    assertCourseInDivisionScope(course, req.scopeDivision);

    const [profile, blueprint] = await Promise.all([
      CourseCompetencyProfile.findOne({ course: course._id }).lean(),
      AiAssessmentBlueprint.findOne({ course: course._id }).lean(),
    ]);
    if (!profile || !blueprint) {
      throw new BlueprintServiceError('BLUEPRINT_NOT_FOUND', 'Blueprint not found for this course.', 404);
    }

    const approveAllDrafts = req.body?.approveAllDrafts === true;
    const questionIds = Array.isArray(req.body?.questionIds) ? req.body.questionIds : [];

    if (!approveAllDrafts && questionIds.length === 0) {
      throw new QuestionPoolError('NO_QUESTIONS_SELECTED', 'Provide questionIds or approveAllDrafts=true.', 400);
    }

    const { ACTIVE_POOL_STATUSES } = AiAssessmentQuestion;
    const query = approveAllDrafts
      ? { course: course._id, status: { $in: DRAFT_QUESTION_STATUSES } }
      : { course: course._id, _id: { $in: questionIds }, status: { $in: DRAFT_QUESTION_STATUSES } };

    const [targets, activePool] = await Promise.all([
      AiAssessmentQuestion.find(query),
      AiAssessmentQuestion.find({
        course: course._id,
        status: { $in: ACTIVE_POOL_STATUSES },
      })
        .select('_id prompt normalizedPromptHash promptBigrams status')
        .lean(),
    ]);

    const approvedAt = new Date();
    const approvedIds = [];
    const failedIds = [];
    const failedIdSet = new Set();

    for (const q of targets) {
      try {
        const otherActiveQuestions = activePool.filter(
          (other) => String(other._id) !== String(q._id) && !failedIdSet.has(String(other._id))
        );
        const validated = validateQuestionCandidate(
          {
            type: q.type,
            competencyKey: q.competencyKey,
            difficulty: q.difficulty,
            prompt: q.prompt,
            options: q.options,
            correctOptionIndex: q.correctOptionIndex,
            correctOptionIndices: q.correctOptionIndices,
            correctBoolean: q.correctBoolean,
            explanation: q.explanation,
            learningObjective: q.learningObjective,
            topic: q.topic,
          },
          {
            profile,
            existingQuestions: otherActiveQuestions,
          }
        );

        q.competencyName = validated.competencyName;
        q.difficulty = validated.difficulty;
        q.normalizedPromptHash = validated.normalizedPromptHash;
        q.promptBigrams = validated.promptBigrams;
        q.qualityValidation = { passed: true, warnings: [], checkedAt: approvedAt };
        q.status = QUESTION_STATUS.ADMIN_VERIFIED;
        q.approvedByAdminId = req.user._id;
        q.approvedAt = approvedAt;
        await q.save();
        approvedIds.push(q._id);
      } catch (qErr) {
        failedIdSet.add(String(q._id));
        failedIds.push({
          questionId: q._id,
          code: qErr?.code || 'VALIDATION_FAILED',
          message: qErr?.message || 'Validation failed.',
        });
      }
    }

    const allQuestions = await AiAssessmentQuestion.find({ course: course._id }).lean();
    const poolSummary = evaluatePoolFeasibility({ allQuestions, profile, blueprint });

    await recordAudit({
      user: req.user,
      action: 'AI_POOL_QUESTIONS_APPROVED',
      resource: 'AiAssessmentQuestion',
      resourceId: blueprint._id,
      division: course.division,
      before: null,
      after: {
        courseId: course._id,
        approvedCount: approvedIds.length,
        approvedIds,
        failedCount: failedIds.length,
      },
      reason: approveAllDrafts
        ? 'Admin approved all valid DRAFT_AUTO pool questions'
        : 'Admin approved selected pool questions',
    });

    res.json({
      success: true,
      data: {
        approvedCount: approvedIds.length,
        approvedIds,
        failed: failedIds,
        poolSummary,
      },
    });
  } catch (err) {
    return handleAdminError(err, res, next);
  }
}

/**
 * POST /admin-api/ai-assessment/blueprints/:courseId/questions/regenerate
 * Sequentially regenerates selected questions via Ollama into DRAFT_AUTO and archives originals.
 */
async function regenerateSelectedQuestions(req, res, next) {
  try {
    const course = await Course.findById(req.params.courseId).lean();
    if (!course) {
      return res.status(404).json({ success: false, message: 'Course not found.' });
    }
    assertCourseInDivisionScope(course, req.scopeDivision);

    const [profile, blueprint] = await Promise.all([
      CourseCompetencyProfile.findOne({ course: course._id }).lean(),
      AiAssessmentBlueprint.findOne({ course: course._id }).lean(),
    ]);
    if (!profile || !blueprint) {
      throw new BlueprintServiceError('BLUEPRINT_NOT_FOUND', 'Blueprint not found for this course.', 404);
    }

    const questionIds = Array.isArray(req.body?.questionIds) ? req.body.questionIds : [];
    const results = [];
    const failures = [];
    let anyVerifiedReplaced = false;

    for (const qId of questionIds) {
      try {
        const resItem = await replacePoolQuestionSvc({
          course,
          profile,
          blueprint,
          questionId: qId,
          adminId: req.user._id,
          reason: req.body?.reason || 'Batch regeneration requested by Admin',
        });
        if (resItem.wasApproved) anyVerifiedReplaced = true;
        results.push({
          originalId: resItem.original._id,
          replacement: resItem.replacement,
        });
      } catch (err) {
        failures.push({
          questionId: qId,
          code: err?.code || 'REGENERATE_FAILED',
          message: err?.message || 'Failed to regenerate question.',
        });
      }
    }

    let invalidation = { invalidated: false };
    if (anyVerifiedReplaced) {
      invalidation = await invalidateBlueprintApprovalIfVerified(
        course._id,
        req.user._id,
        'One or more verified questions were regenerated; review new DRAFT_AUTO replacements and re-approve.'
      );
    }

    const allQuestions = await AiAssessmentQuestion.find({ course: course._id }).lean();
    const poolSummary = evaluatePoolFeasibility({ allQuestions, profile, blueprint });

    await recordAudit({
      user: req.user,
      action: 'AI_QUESTIONS_REGENERATED',
      resource: 'AiAssessmentQuestion',
      resourceId: blueprint._id,
      division: course.division,
      before: { requestedQuestionIds: questionIds },
      after: {
        replacedCount: results.length,
        failedCount: failures.length,
        blueprintInvalidated: invalidation.invalidated,
      },
      reason: req.body?.reason || 'Admin regenerated selected pool questions',
    });

    res.status(results.length > 0 ? 201 : 400).json({
      success: results.length > 0,
      data: {
        replaced: results,
        failures,
        blueprintInvalidated: invalidation.invalidated,
        poolSummary,
      },
    });
  } catch (err) {
    return handleAdminError(err, res, next);
  }
}

/**
 * POST /admin-api/ai-assessment/blueprints/:courseId/questions/:questionId/replace
 * Generates & saves a valid replacement FIRST, then archives the original question.
 */
async function replacePoolQuestion(req, res, next) {
  try {
    const course = await Course.findById(req.params.courseId).lean();
    if (!course) {
      return res.status(404).json({ success: false, message: 'Course not found.' });
    }
    assertCourseInDivisionScope(course, req.scopeDivision);

    const [profile, blueprint] = await Promise.all([
      CourseCompetencyProfile.findOne({ course: course._id }).lean(),
      AiAssessmentBlueprint.findOne({ course: course._id }).lean(),
    ]);
    if (!profile || !blueprint) {
      throw new BlueprintServiceError('BLUEPRINT_NOT_FOUND', 'Blueprint not found for this course.', 404);
    }

    const result = await replacePoolQuestionSvc({
      course,
      profile,
      blueprint,
      questionId: req.params.questionId,
      adminId: req.user._id,
      reason: req.body.reason || '',
    });

    let invalidation = { invalidated: false };
    if (result.wasApproved) {
      invalidation = await invalidateBlueprintApprovalIfVerified(
        course._id,
        req.user._id,
        'An approved pool question was replaced; review the new DRAFT_AI replacement and re-approve blueprint.'
      );
    }

    const allQuestions = await AiAssessmentQuestion.find({ course: course._id }).lean();
    const poolSummary = evaluatePoolFeasibility({ allQuestions, profile, blueprint });

    await recordAudit({
      user: req.user,
      action: 'AI_QUESTION_REPLACED',
      resource: 'AiAssessmentQuestion',
      resourceId: result.replacement._id,
      division: course.division,
      before: { archivedQuestionId: result.original._id, previousStatus: result.wasApproved ? 'APPROVED' : 'DRAFT_AI' },
      after: {
        replacementQuestionId: result.replacement._id,
        replacementStatus: result.replacement.status,
        blueprintInvalidated: invalidation.invalidated,
      },
      reason: req.body.reason || 'Admin requested AI replacement question',
    });

    res.status(201).json({
      success: true,
      data: {
        original: result.original,
        replacement: result.replacement,
        blueprintInvalidated: invalidation.invalidated,
        aiMetadata: result.aiMetadata,
        poolSummary,
      },
    });
  } catch (err) {
    return handleAdminError(err, res, next);
  }
}

/**
 * POST /admin-api/ai-assessment/blueprints/:courseId/generate-pool
 * Starts bounded non-blocking Ollama generation + validation for the configured topics & settings.
 */
async function triggerPoolGeneration(req, res, next) {
  try {
    const course = await Course.findById(req.params.courseId).lean();
    if (!course) {
      return res.status(404).json({ success: false, message: 'Course not found.' });
    }
    assertCourseInDivisionScope(course, req.scopeDivision);

    const jobInfo = await startAutomatedPoolGenerationJob({
      courseId: course._id,
      adminId: req.user._id,
      trigger: 'ADMIN',
      targetMultiplier: req.body.targetMultiplier || 2,
      batchSize: req.body.batchSize || 4,
      maxBatches: req.body.maxBatches || 8,
    });

    if (!jobInfo.alreadyRunning) {
      await recordAudit({
        user: req.user,
        action: 'AI_POOL_GENERATION_QUEUED',
        resource: 'AiAssessmentBlueprint',
        resourceId: course._id,
        division: course.division,
        before: null,
        after: {
          courseId: course._id,
          jobId: jobInfo.jobId,
          status: jobInfo.status,
          targetPoolSize: jobInfo.poolGeneration?.targetPoolSize || null,
        },
        reason: 'Admin triggered automated Ollama question pool generation',
      });
    }

    return res.status(202).json({
      success: true,
      data: {
        alreadyRunning: Boolean(jobInfo.alreadyRunning),
        status: jobInfo.status,
        jobId: jobInfo.jobId || jobInfo.poolGeneration?.jobId || '',
        poolGeneration: jobInfo.poolGeneration || null,
      },
    });
  } catch (err) {
    return handleAdminError(err, res, next);
  }
}

/**
 * GET /admin-api/ai-assessment/blueprints/:courseId/pool-status
 * Returns automated generation job status, counts, distributions by topic/difficulty, and readiness.
 */
async function getPoolGenerationStatus(req, res, next) {
  try {
    const course = await Course.findById(req.params.courseId).lean();
    if (!course) {
      return res.status(404).json({ success: false, message: 'Course not found.' });
    }
    assertCourseInDivisionScope(course, req.scopeDivision);

    const [profile, blueprint, allQuestions, latestSnapshot, recentJobs, recentAttemptJobs] = await Promise.all([
      CourseCompetencyProfile.findOne({ course: course._id }).lean(),
      AiAssessmentBlueprint.findOne({ course: course._id }).lean(),
      AiAssessmentQuestion.find({ course: course._id }).lean(),
      AiAssessmentBlueprintSnapshot.findLatestActiveForCourse(course._id)
        .select('version generationMode approvedAt approvedByAdminId approvedQuestionIds publicationStatus')
        .lean(),
      AiGenerationJob.find({ course: course._id })
        .sort({ createdAt: -1 })
        .limit(10)
        .lean(),
      AiGenerationJob.find({ course: course._id, trigger: 'STUDENT_ATTEMPT' })
        .sort({ createdAt: -1 })
        .limit(12)
        .lean(),
    ]);

    const poolSummary =
      profile && blueprint
        ? evaluatePoolFeasibility({ allQuestions, profile, blueprint })
        : null;

    return res.json({
      success: true,
      data: {
        poolGeneration: blueprint?.poolGeneration || { status: 'IDLE' },
        recentJobs,
        recentAttemptJobs,
        poolSummary,
        latestSnapshot: latestSnapshot
          ? {
              version: latestSnapshot.version,
              generationMode: latestSnapshot.generationMode || 'POOL',
              approvedAt: latestSnapshot.approvedAt,
              approvedQuestionCount: (latestSnapshot.approvedQuestionIds || []).length,
              publicationStatus: latestSnapshot.publicationStatus,
            }
          : null,
      },
    });
  } catch (err) {
    return handleAdminError(err, res, next);
  }
}

/**
 * POST /admin-api/ai-assessment/blueprints/:courseId/publish
 * Publishes an assessment configuration once its automated question pool is verified READY.
 */
async function publishBlueprint(req, res, next) {
  try {
    const course = await Course.findById(req.params.courseId).lean();
    if (!course) {
      return res.status(404).json({ success: false, message: 'Course not found.' });
    }
    assertCourseInDivisionScope(course, req.scopeDivision);

    const prevProfile = await CourseCompetencyProfile.findOne({ course: course._id })
      .select('blueprintStatus needsAdminReview approvedByAdminId approvedAt')
      .lean();

    const generationMode = req.body?.generationMode === 'POOL' ? 'POOL' : 'PER_ATTEMPT';
    const result = await publishCourseBlueprint({
      courseId: course._id,
      adminId: req.user._id,
      reviewNotes: req.body.reviewNotes || '',
      generationMode,
    });

    await recordAudit({
      user: req.user,
      action: 'AI_BLUEPRINT_APPROVED',
      resource: 'CourseCompetencyProfile',
      resourceId: result.profile._id,
      division: course.division,
      before: prevProfile
        ? {
            blueprintStatus: prevProfile.blueprintStatus,
            needsAdminReview: prevProfile.needsAdminReview,
            approvedByAdminId: prevProfile.approvedByAdminId,
            approvedAt: prevProfile.approvedAt,
          }
        : null,
      after: {
        courseId: course._id,
        blueprintStatus: result.profile.blueprintStatus,
        needsAdminReview: result.profile.needsAdminReview,
        snapshotVersion: result.snapshot.version,
        generationMode: result.snapshot.generationMode || generationMode,
        approvedByAdminId: result.profile.approvedByAdminId,
        approvedAt: result.profile.approvedAt,
      },
      reason:
        req.body.reviewNotes ||
        (generationMode === 'PER_ATTEMPT'
          ? 'Admin published per-attempt AI assessment configuration'
          : 'Admin published automated AI question pool assessment'),
    });

    return res.json({ success: true, data: result });
  } catch (err) {
    return handleAdminError(err, res, next);
  }
}

module.exports = {
  getAnalytics,
  listBlueprints,
  getBlueprintDetail,
  upsertDraftBlueprint,
  approveBlueprint,
  publishBlueprint,
  triggerPoolGeneration,
  getPoolGenerationStatus,
  listPoolQuestions,
  generatePoolQuestions,
  updatePoolQuestion,
  deletePoolQuestion,
  approvePoolQuestions,
  regenerateSelectedQuestions,
  replacePoolQuestion,
  getGlobalConfig,
  updateGlobalConfig,
};
