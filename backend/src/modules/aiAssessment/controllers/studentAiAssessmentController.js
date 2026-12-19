const crypto = require('crypto');
const mongoose = require('mongoose');
const Course = require('../../student/models/Course');
const StudentProfile = require('../../student/models/StudentProfile');
const CourseCompetencyProfile = require('../models/CourseCompetencyProfile');
const AiAssessmentBlueprint = require('../models/AiAssessmentBlueprint');
const AiAssessmentBlueprintSnapshot = require('../models/AiAssessmentBlueprintSnapshot');
const AiAssessmentQuestion = require('../models/AiAssessmentQuestion');
const { VERIFIED_QUESTION_STATUSES } = AiAssessmentQuestion;
const AiAssessmentAttempt = require('../models/AiAssessmentAttempt');
const AiAssessmentConfig = require('../models/AiAssessmentConfig');
const AiGenerationJob = require('../models/AiGenerationJob');
const {
  BlueprintServiceError,
  sanitizeAttemptForStudent,
  getActivePublishedSnapshotForCourse,
} = require('../services/blueprintService');
const {
  QuestionPoolError,
  generateQuestionSetForAttempt,
  cancelActiveAttemptJobController,
  selectQuestionSetFromSnapshot,
  triggerBackgroundReplenishmentIfLow,
} = require('../services/questionGenService');
const { evaluateAttempt, deriveEvaluationExplanationStatus } = require('../services/gradingService');
const { AiProviderError } = require('../services/llmProviderService');

const EXPIRY_GRACE_MS = 15000;
const MAX_TX_RETRIES = 2;
const MAX_DUPLICATE_RETRIES = 1;

function toStudentAttemptPayload(attempt, options = {}) {
  const payload = sanitizeAttemptForStudent(attempt, options);
  payload.answerRevision = Number.isInteger(attempt?.answerRevision) ? attempt.answerRevision : 0;
  payload.lastSavedAt = attempt?.lastSavedAt || null;
  return payload;
}

async function loadAttemptResultContext(attempt) {
  const qSrcIds = Array.isArray(attempt?.questionSourceIds)
    ? attempt.questionSourceIds.filter(Boolean)
    : [];

  const [snapshot, questionMetaDocs] = await Promise.all([
    attempt?.snapshotId
      ? AiAssessmentBlueprintSnapshot.findById(attempt.snapshotId)
          .select('profileSnapshot blueprintSnapshot version')
          .lean()
      : Promise.resolve(null),
    qSrcIds.length > 0
      ? AiAssessmentQuestion.find({ _id: { $in: qSrcIds } })
          .select('_id learningObjective')
          .lean()
      : Promise.resolve([]),
  ]);

  const questionObjectivesBySourceId = new Map();
  for (const doc of questionMetaDocs || []) {
    const obj = String(doc?.learningObjective || '').trim();
    if (doc?._id && obj) {
      questionObjectivesBySourceId.set(String(doc._id), obj);
    }
  }

  return {
    snapshot: snapshot || null,
    questionObjectivesBySourceId,
  };
}

function toSafeDraftAnswers(answers = []) {
  return (answers || []).map((a) => ({
    questionId: a.questionId,
    selectedIndex: a.selectedIndex ?? null,
    selectedIndices: Array.isArray(a.selectedIndices) ? [...a.selectedIndices] : [],
    booleanAnswer: typeof a.booleanAnswer === 'boolean' ? a.booleanAnswer : null,
    textAnswer: a.textAnswer || '',
  }));
}

async function populateActiveAttemptIfLive(attemptId) {
  if (!attemptId) return null;
  const doc = await AiAssessmentAttempt.findOne({
    _id: attemptId,
    status: 'IN_PROGRESS',
    expiresAt: { $gt: new Date() },
  }).populate('course', 'title slug level levelTier category price currency duration durationUnit');
  return doc || null;
}

async function handleDuplicateKeyRace({ studentId, courseId, retake, dupAttemptCount }) {
  const blocker = await AiAssessmentAttempt.findOne({
    student: studentId,
    course: courseId,
    status: 'IN_PROGRESS',
  })
    .sort({ createdAt: -1 })
    .lean();

  if (!blocker) {
    return { action: dupAttemptCount < MAX_DUPLICATE_RETRIES ? 'RETRY' : 'CONFLICT' };
  }

  const now = new Date();
  if (blocker.expiresAt && new Date(blocker.expiresAt).getTime() <= now.getTime()) {
    await AiAssessmentAttempt.updateOne(
      { _id: blocker._id, status: 'IN_PROGRESS', expiresAt: { $lte: now } },
      { $set: { status: 'EXPIRED' } }
    );
    return { action: dupAttemptCount < MAX_DUPLICATE_RETRIES ? 'RETRY' : 'CONFLICT' };
  }

  if (!retake) {
    const liveDoc = await populateActiveAttemptIfLive(blocker._id);
    if (liveDoc) {
      return { action: 'RETURN_RESUMED', doc: liveDoc };
    }
    return { action: dupAttemptCount < MAX_DUPLICATE_RETRIES ? 'RETRY' : 'CONFLICT' };
  }

  return { action: 'CONFLICT' };
}

function handleServiceError(err, res, next) {
  if (err instanceof BlueprintServiceError || err instanceof QuestionPoolError) {
    return res.status(err.statusCode).json({
      success: false,
      code: err.code,
      message: err.message,
    });
  }
  if (err instanceof AiProviderError) {
    return res.status(err.statusCode).json({
      success: false,
      code: err.code,
      message: err.message,
    });
  }
  return next(err);
}

/**
 * GET /api/ai-assessment/eligible-courses
 * Lists open, published courses that have a valid ACTIVE published snapshot
 * with verified non-stale APPROVED questions.
 */
async function listEligibleCourses(req, res, next) {
  try {
    const activeSnapshots = await AiAssessmentBlueprintSnapshot.find({
      publicationStatus: 'ACTIVE',
      isLatestApproved: true,
    })
      .sort({ version: -1 })
      .select(
        'course version generationMode blueprintSnapshot profileSnapshot approvedQuestionIds approvedQuestions approvedByAdminId approvedAt'
      )
      .lean();

    if (activeSnapshots.length === 0) {
      return res.json({ success: true, data: [] });
    }

    const latestByCourse = new Map();
    for (const snap of activeSnapshots) {
      const cKey = String(snap.course);
      if (!latestByCourse.has(cKey)) {
        latestByCourse.set(cKey, snap);
      }
    }

    const courseIds = Array.from(latestByCourse.keys());
    const allReferencedIds = [];
    for (const snap of latestByCourse.values()) {
      for (const qId of snap.approvedQuestionIds || []) {
        if (qId) allReferencedIds.push(qId);
      }
    }

    const [courses, approvedDocs] = await Promise.all([
      Course.find({
        _id: { $in: courseIds },
        isActive: true,
        published: true,
        status: 'Open',
      })
        .select('_id title level levelTier category duration durationUnit price currency')
        .lean(),
      allReferencedIds.length > 0
        ? AiAssessmentQuestion.find({
            _id: { $in: allReferencedIds },
            status: { $in: VERIFIED_QUESTION_STATUSES },
          })
            .select('_id course')
            .lean()
        : Promise.resolve([]),
    ]);

    const approvedSetByCourse = new Map();
    for (const doc of approvedDocs) {
      const cKey = String(doc.course);
      if (!approvedSetByCourse.has(cKey)) approvedSetByCourse.set(cKey, new Set());
      approvedSetByCourse.get(cKey).add(String(doc._id));
    }

    const items = [];
    for (const c of courses) {
      const cKey = String(c._id);
      const snap = latestByCourse.get(cKey);
      if (!snap || !snap.approvedByAdminId || !snap.approvedAt) continue;

      if (snap.generationMode !== 'PER_ATTEMPT') {
        if (!Array.isArray(snap.approvedQuestions) || snap.approvedQuestions.length === 0) continue;

        const expectedIds = [...new Set((snap.approvedQuestionIds || []).map(String).filter(Boolean))];
        const sourceIds = [
          ...new Set(snap.approvedQuestions.map((q) => String(q.sourceQuestionId || '')).filter(Boolean)),
        ];
        if (
          expectedIds.length === 0 ||
          sourceIds.length !== expectedIds.length ||
          sourceIds.some((id) => !expectedIds.includes(id))
        ) {
          continue;
        }

        const validApprovedSet = approvedSetByCourse.get(cKey);
        if (!validApprovedSet || expectedIds.some((id) => !validApprovedSet.has(id))) {
          continue;
        }
      }

      const profSnap = snap.profileSnapshot || {};
      if (!Array.isArray(profSnap.requiredCompetencies) || profSnap.requiredCompetencies.length === 0) continue;
      if (!Array.isArray(profSnap.learningObjectives) || profSnap.learningObjectives.length === 0) continue;

      const bp = snap.blueprintSnapshot || {};
      items.push({
        courseId: c._id,
        title: c.title,
        level: c.level,
        levelTier: c.levelTier,
        category: c.category,
        assessmentTopic: bp.assessmentTopic || '',
        targetDifficulty: bp.targetDifficulty || '',
        questionCount: bp.questionCount,
        timeLimitMinutes: bp.timeLimitMinutes,
        passingThreshold: bp.passingThreshold,
        blueprintVersion: snap.version,
        generationMode: snap.generationMode || 'POOL',
      });
    }

    res.json({ success: true, data: items });
  } catch (err) {
    next(err);
  }
}

/**
 * GET /api/ai-assessment/courses/:courseId/blueprint
 * Returns ACTIVE snapshot blueprint metadata (never answer keys) plus student's attempt status.
 */
async function getCourseBlueprint(req, res, next) {
  try {
    const { course, snapshot, profile, blueprint } = await getActivePublishedSnapshotForCourse(req.params.courseId);

    const [inProgressAttempt, latestSubmitted, activeJob, liveBlueprint, liveProfile] = await Promise.all([
      AiAssessmentAttempt.findOne({
        student: req.user._id,
        course: course._id,
        status: 'IN_PROGRESS',
        expiresAt: { $gt: new Date() },
      })
        .sort({ createdAt: -1 })
        .select('_id startedAt expiresAt attemptNumber timeLimitMinutes')
        .lean(),
      AiAssessmentAttempt.findOne({
        student: req.user._id,
        course: course._id,
        status: 'SUBMITTED',
      })
        .sort({ submittedAt: -1 })
        .select('_id submittedAt evaluation.percentage evaluation.readinessLevel evaluation.isPrepared')
        .lean(),
      AiGenerationJob.findOne({
        student: req.user._id,
        course: course._id,
        trigger: 'STUDENT_ATTEMPT',
        status: { $in: ['QUEUED', 'GENERATING'] },
      })
        .sort({ createdAt: -1 })
        .select('jobId status snapshotVersion retake queuedAt')
        .lean(),
      AiAssessmentBlueprint.findOne({ course: course._id }).select('poolGeneration').lean(),
      CourseCompetencyProfile.findOne({ course: course._id }).select('topicConfigs').lean(),
    ]);

    const rawTopicConfigs =
      Array.isArray(profile?.topicConfigs) && profile.topicConfigs.length > 0
        ? profile.topicConfigs
        : liveProfile?.topicConfigs;
    const safeTopicConfigs = Array.isArray(rawTopicConfigs)
      ? rawTopicConfigs
          .filter((t) => String(t?.topicName || '').trim())
          .map((t) => ({
            topicName: String(t.topicName).trim(),
            learningObjectives: Array.isArray(t.learningObjectives)
              ? t.learningObjectives.map((o) => String(o || '').trim()).filter(Boolean)
              : [],
          }))
      : [];

    res.json({
      success: true,
      data: {
        course: {
          _id: course._id,
          title: course.title,
          slug: course.slug,
          category: course.category,
          level: course.level,
          levelTier: course.levelTier,
          duration: course.duration,
          durationUnit: course.durationUnit,
          price: course.price,
          currency: course.currency,
          deliveryMode: course.deliveryMode,
          directEnrollmentPermitted: course.directEnrollmentPermitted !== false,
          transportationPrice: course.transportationPrice ?? 500,
          mandatoryPrerequisites: course.mandatoryPrerequisites || [],
          overview: course.overview || course.shortDescription || '',
        },
        blueprint: {
          version: snapshot.version,
          generationMode: snapshot.generationMode || 'POOL',
          assessmentTopic: blueprint.assessmentTopic || '',
          subtopics: blueprint.subtopics || [],
          purpose: blueprint.purpose || '',
          instructions: blueprint.instructions || '',
          targetDifficulty: blueprint.targetDifficulty || '',
          questionCount: blueprint.questionCount,
          timeLimitMinutes: blueprint.timeLimitMinutes,
          typeDistribution: blueprint.typeDistribution,
          difficultyDistribution: blueprint.difficultyDistribution,
          competencyDistribution: blueprint.competencyDistribution || [],
          passingThreshold: blueprint.passingThreshold,
          readinessBands: blueprint.readinessBands,
          learningObjectives: profile.learningObjectives || [],
          topicsCovered: profile.topicsCovered || [],
          topicConfigs: safeTopicConfigs,
          requiredCompetencies: (profile.requiredCompetencies || []).map((c) => ({
            key: c.key,
            name: c.name,
            description: c.description,
          })),
          poolDiversification: {
            approvedPoolSize: (snapshot.approvedQuestionIds || []).length,
            isExpanding: ['QUEUED', 'GENERATING'].includes(liveBlueprint?.poolGeneration?.status),
          },
        },
        studentStatus: {
          inProgressAttemptId: inProgressAttempt?._id || null,
          inProgressExpiresAt: inProgressAttempt?.expiresAt || null,
          latestSubmittedAttemptId: latestSubmitted?._id || null,
          latestPercentage: latestSubmitted?.evaluation?.percentage ?? null,
          latestReadinessLevel: latestSubmitted?.evaluation?.readinessLevel ?? null,
          activeGenerationJob: activeJob
            ? {
                jobId: activeJob.jobId,
                status: 'GENERATING',
                isQueued: activeJob.status === 'QUEUED',
                blueprintVersion: activeJob.snapshotVersion || snapshot.version,
                retake: Boolean(activeJob.retake),
              }
            : null,
        },
      },
    });
  } catch (err) {
    return handleServiceError(err, res, next);
  }
}

/**
 * POST /api/ai-assessment/start
 * Starts or resumes an AI assessment attempt exclusively from the course's ACTIVE published snapshot.
 * Enforces live uncached partial-unique-index readiness gate, atomic E11000 race recovery,
 * and replica-set transactional gate serialization when supported.
 * Never returns an EXPIRED attempt as active, and never exposes answer keys or rubrics.
 */
async function startAssessment(req, res, next) {
  try {
    const { courseId, retake = false } = req.body;

    // Fail-closed live readiness check on every start (never cached)
    const readiness = await AiAssessmentAttempt.verifyActiveAttemptIndexReady();
    if (!readiness.ready) {
      return res.status(503).json({
        success: false,
        code: 'AI_ATTEMPT_INDEX_UNAVAILABLE',
        message:
          'AI Self-Assessment is temporarily unavailable while attempt safety index verification is pending. You can still apply directly to the course.',
      });
    }

    const { course, snapshot, blueprint } = await getActivePublishedSnapshotForCourse(courseId);

    // Expire genuinely overdue attempts
    await AiAssessmentAttempt.updateMany(
      {
        student: req.user._id,
        course: course._id,
        status: 'IN_PROGRESS',
        expiresAt: { $lte: new Date() },
      },
      { $set: { status: 'EXPIRED' } }
    );

    // Check for any live active attempt first unless starting a retake
    if (!retake) {
      const existingActive = await AiAssessmentAttempt.findOne({
        student: req.user._id,
        course: course._id,
        status: 'IN_PROGRESS',
        expiresAt: { $gt: new Date() },
      })
        .sort({ createdAt: -1 })
        .select('_id')
        .lean();

      if (existingActive) {
        const liveExisting = await populateActiveAttemptIfLive(existingActive._id);
        if (liveExisting) {
          return res.status(200).json({
            success: true,
            resumed: true,
            data: toStudentAttemptPayload(liveExisting, { includeResults: false }),
          });
        }
      }
    }

    // Per-Attempt Async Generation path (never waits synchronously for Ollama inside HTTP request)
    if (snapshot.generationMode === 'PER_ATTEMPT') {
      const existingJob = await AiGenerationJob.findOne({
        student: req.user._id,
        course: course._id,
        trigger: 'STUDENT_ATTEMPT',
        status: { $in: ['QUEUED', 'GENERATING'] },
      })
        .sort({ createdAt: -1 })
        .lean();

      if (existingJob) {
        return res.status(202).json({
          success: true,
          data: formatStudentJobResponse(existingJob, snapshot.version),
        });
      }

      const jobId = crypto.randomUUID();
      const attemptSeed = crypto.randomInt(1, 0x7fffffff);
      let createdJob;
      try {
        createdJob = await AiGenerationJob.create({
          jobId,
          course: course._id,
          blueprintId: snapshot.blueprintId,
          snapshotId: snapshot._id,
          snapshotVersion: snapshot.version,
          student: req.user._id,
          trigger: 'STUDENT_ATTEMPT',
          generationMode: 'PER_ATTEMPT',
          retake: Boolean(retake),
          attemptSeed,
          status: 'QUEUED',
          targetCount: blueprint.questionCount,
          queuedAt: new Date(),
        });
      } catch (jobErr) {
        if (jobErr?.code === 11000) {
          const raceJob = await AiGenerationJob.findOne({
            student: req.user._id,
            course: course._id,
            trigger: 'STUDENT_ATTEMPT',
            status: { $in: ['QUEUED', 'GENERATING'] },
          })
            .sort({ createdAt: -1 })
            .lean();
          if (raceJob) {
            return res.status(202).json({
              success: true,
              data: formatStudentJobResponse(raceJob, snapshot.version),
            });
          }
        }
        throw jobErr;
      }

      const { profile: snapProfile } = await getActivePublishedSnapshotForCourse(courseId);
      setImmediate(() => {
        runStudentAttemptGenerationWorker({
          job: createdJob,
          studentId: req.user._id,
          course,
          snapshot,
          profile: snapProfile,
          blueprint,
          retake: Boolean(retake),
        }).catch(() => {});
      });

      return res.status(202).json({
        success: true,
        data: formatStudentJobResponse(createdJob, snapshot.version),
      });
    }

    // Legacy POOL Snapshot path: select questions BEFORE expiring any existing IN_PROGRESS attempt on retake
    const selected = await selectQuestionSetFromSnapshot({
      snapshot,
      studentId: req.user._id,
      courseId: course._id,
    });

    const persistOutcome = await persistNewStudentAttempt({
      studentId: req.user._id,
      course,
      snapshot,
      blueprint,
      retake: Boolean(retake),
      questionSourceIds: selected.questionSourceIds,
      questionSetSignature: selected.questionSetSignature,
      questions: selected.questions,
      aiMetadata: {
        provider: 'snapshot_pool',
        model: '',
        generationPromptVersion: 'SNAPSHOT_POOL_V1',
        generationLatencyMs: null,
        tokenUsage: { promptTokens: 0, outputTokens: 0, totalTokens: 0 },
      },
    });

    if (persistOutcome.action === 'RETURN_RESUMED') {
      return res.status(200).json({
        success: true,
        resumed: true,
        data: toStudentAttemptPayload(persistOutcome.doc, { includeResults: false }),
      });
    }

    if (persistOutcome.action !== 'CREATED' || !persistOutcome.attemptId) {
      return res.status(persistOutcome.statusCode || 409).json({
        success: false,
        code: persistOutcome.code || 'CONCURRENT_START_CONFLICT',
        message:
          persistOutcome.message ||
          'A concurrent assessment start or retake occurred. Please retry.',
      });
    }

    const populated = await populateActiveAttemptIfLive(persistOutcome.attemptId);
    if (!populated) {
      return res.status(409).json({
        success: false,
        code: 'CONCURRENT_START_CONFLICT',
        message: 'Assessment attempt was superseded or expired concurrently before response. Please retry.',
      });
    }

    if (selected.questionSourceIds.length > 0) {
      await AiAssessmentQuestion.updateMany(
        { _id: { $in: selected.questionSourceIds } },
        { $inc: { usageCount: 1 }, $set: { lastAssignedAt: new Date() } }
      ).catch(() => {});
    }

    // Non-blocking background pool monitor: queues DRAFT_AUTO replenishment if pool is running low,
    // without blocking student startup or altering active snapshots.
    setImmediate(() => {
      triggerBackgroundReplenishmentIfLow({
        courseId: course._id,
        selectionMeta: selected.selectionMeta,
        blueprintSnapshot: blueprint,
      }).catch(() => {});
    });

    return res.status(201).json({
      success: true,
      resumed: false,
      data: toStudentAttemptPayload(populated, { includeResults: false }),
    });
  } catch (err) {
    return handleServiceError(err, res, next);
  }
}

function formatStudentJobResponse(job, fallbackVersion = null) {
  const rawStatus = String(job?.status || 'QUEUED').toUpperCase();
  const publicStatus = rawStatus === 'QUEUED' ? 'GENERATING' : rawStatus;
  let message = 'Preparing your personalized assessment...';
  if (publicStatus === 'READY') {
    message = 'Your personalized assessment is ready.';
  } else if (publicStatus === 'TIMEOUT') {
    message =
      'Preparing your assessment took longer than expected. You can retry or skip the assessment and apply directly.';
  } else if (publicStatus === 'CANCELLED') {
    message =
      'Assessment preparation was cancelled. You can start again anytime or apply directly to the course.';
  } else if (publicStatus === 'FAILED') {
    message =
      'We could not prepare a new question set right now. You can retry or skip the assessment and apply directly.';
  }

  return {
    jobId: job.jobId,
    courseId: job.course,
    status: publicStatus,
    isQueued: rawStatus === 'QUEUED',
    blueprintVersion: job.snapshotVersion ?? fallbackVersion ?? null,
    retake: Boolean(job.retake),
    attemptId: publicStatus === 'READY' ? job.attemptId || null : null,
    canRetry: ['FAILED', 'TIMEOUT', 'CANCELLED'].includes(publicStatus),
    message,
  };
}

async function persistNewStudentAttempt({
  studentId,
  course,
  snapshot,
  blueprint,
  retake = false,
  questionSourceIds = [],
  questionSetSignature = '',
  questions = [],
  aiMetadata = null,
}) {
  const buildAttemptDoc = (attemptId, attemptNumber, now) => ({
    _id: attemptId,
    student: studentId,
    course: course._id,
    blueprintId: snapshot.blueprintId,
    snapshotId: snapshot._id,
    blueprintVersion: snapshot.version,
    questionSourceIds,
    questionSetSignature,
    attemptNumber,
    passingThresholdSnapshot: blueprint.passingThreshold,
    readinessBandsSnapshot: blueprint.readinessBands,
    status: 'IN_PROGRESS',
    startedAt: now,
    expiresAt: new Date(now.getTime() + blueprint.timeLimitMinutes * 60 * 1000),
    timeLimitMinutes: blueprint.timeLimitMinutes,
    questions,
    answers: [],
    answerRevision: 0,
    lastSavedAt: null,
    aiMetadata: aiMetadata || {
      provider: 'ollama',
      model: 'qwen2.5:3b',
      generationPromptVersion: 'v3.0.0-attempt-qwen',
      generationLatencyMs: null,
      tokenUsage: { promptTokens: 0, outputTokens: 0, totalTokens: 0 },
    },
  });

  const topo = await AiAssessmentAttempt.detectTransactionSupport();
  if (topo.supportsTransactions) {
    let dupRetries = 0;
    for (let txTry = 0; txTry <= MAX_TX_RETRIES; txTry += 1) {
      const preAttemptId = new mongoose.Types.ObjectId();
      const session = await AiAssessmentAttempt.startSession();
      let shouldRetry = false;
      try {
        await session.withTransaction(async () => {
          const gateColl = AiAssessmentAttempt.db.collection(AiAssessmentAttempt.MIGRATION_GATE_COLLECTION);
          const gateUpdate = await gateColl.findOneAndUpdate(
            { _id: AiAssessmentAttempt.MIGRATION_GATE_ID, status: 'READY' },
            { $inc: { commitSeq: 1 }, $set: { lastStartCommitAt: new Date() } },
            { session, returnDocument: 'after' }
          );
          const gateDoc = gateUpdate?.value !== undefined ? gateUpdate.value : gateUpdate;
          if (!gateDoc) {
            throw new BlueprintServiceError(
              'AI_ATTEMPT_INDEX_UNAVAILABLE',
              'AI Self-Assessment is temporarily unavailable while attempt safety index verification is pending. You can still apply directly to the course.',
              503
            );
          }

          if (retake) {
            await AiAssessmentAttempt.updateMany(
              {
                student: studentId,
                course: course._id,
                status: 'IN_PROGRESS',
              },
              { $set: { status: 'EXPIRED' } },
              { session }
            );
          }

          const latestAttempt = await AiAssessmentAttempt.findOne({
            student: studentId,
            course: course._id,
          })
            .session(session)
            .sort({ attemptNumber: -1 })
            .select('attemptNumber')
            .lean();

          const now = new Date();
          await AiAssessmentAttempt.create(
            [buildAttemptDoc(preAttemptId, (latestAttempt?.attemptNumber || 0) + 1, now)],
            { session }
          );
        });

        return { action: 'CREATED', attemptId: preAttemptId };
      } catch (txErr) {
        if (txErr instanceof BlueprintServiceError) {
          throw txErr;
        }
        if (
          txErr?.hasErrorLabel?.('UnknownTransactionCommitResult') ||
          txErr?.errorLabels?.includes?.('UnknownTransactionCommitResult')
        ) {
          const committed = await AiAssessmentAttempt.findById(preAttemptId).select('_id').lean();
          if (committed) {
            return { action: 'CREATED', attemptId: preAttemptId };
          }
          if (txTry < MAX_TX_RETRIES) shouldRetry = true;
        } else if (
          txErr?.code === 112 ||
          txErr?.hasErrorLabel?.('TransientTransactionError') ||
          txErr?.errorLabels?.includes?.('TransientTransactionError')
        ) {
          if (txTry < MAX_TX_RETRIES) shouldRetry = true;
        } else if (txErr?.code === 11000) {
          const raceRes = await handleDuplicateKeyRace({
            studentId,
            courseId: course._id,
            retake,
            dupAttemptCount: dupRetries,
          });
          dupRetries += 1;
          if (raceRes.action === 'RETURN_RESUMED') {
            return raceRes;
          }
          if (raceRes.action === 'RETRY' && txTry < MAX_TX_RETRIES) {
            shouldRetry = true;
          } else {
            return { action: 'CONFLICT', statusCode: 409, code: 'CONCURRENT_START_CONFLICT' };
          }
        } else {
          throw txErr;
        }
      } finally {
        await session.endSession().catch(() => {});
      }

      if (!shouldRetry) {
        return {
          action: 'CONFLICT',
          statusCode: 409,
          code: 'CONCURRENT_START_CONFLICT',
          message: 'Unable to complete assessment start due to concurrent updates. Please retry.',
        };
      }
    }
    return { action: 'CONFLICT', statusCode: 409, code: 'CONCURRENT_START_CONFLICT' };
  }

  for (let dupTry = 0; dupTry <= MAX_DUPLICATE_RETRIES; dupTry += 1) {
    const liveReadiness = await AiAssessmentAttempt.verifyActiveAttemptIndexReady();
    if (!liveReadiness.ready) {
      return {
        action: 'CONFLICT',
        statusCode: 503,
        code: 'AI_ATTEMPT_INDEX_UNAVAILABLE',
        message:
          'AI Self-Assessment is temporarily unavailable while attempt safety index verification is pending. You can still apply directly to the course.',
      };
    }

    if (retake) {
      await AiAssessmentAttempt.updateMany(
        {
          student: studentId,
          course: course._id,
          status: 'IN_PROGRESS',
        },
        { $set: { status: 'EXPIRED' } }
      );
    }

    const latestAttempt = await AiAssessmentAttempt.findOne({
      student: studentId,
      course: course._id,
    })
      .sort({ attemptNumber: -1 })
      .select('attemptNumber')
      .lean();

    const preAttemptId = new mongoose.Types.ObjectId();
    const now = new Date();
    try {
      await AiAssessmentAttempt.create(
        buildAttemptDoc(preAttemptId, (latestAttempt?.attemptNumber || 0) + 1, now)
      );
      return { action: 'CREATED', attemptId: preAttemptId };
    } catch (err) {
      if (err?.code === 11000) {
        const raceRes = await handleDuplicateKeyRace({
          studentId,
          courseId: course._id,
          retake,
          dupAttemptCount: dupTry,
        });
        if (raceRes.action === 'RETURN_RESUMED') {
          return raceRes;
        }
        if (raceRes.action === 'RETRY') {
          continue;
        }
        return { action: 'CONFLICT', statusCode: 409, code: 'CONCURRENT_START_CONFLICT' };
      }
      throw err;
    }
  }
  return { action: 'CONFLICT', statusCode: 409, code: 'CONCURRENT_START_CONFLICT' };
}

async function runStudentAttemptGenerationWorker({
  job,
  studentId,
  course,
  snapshot,
  profile,
  blueprint,
  retake = false,
}) {
  const jobId = job.jobId;
  const startMs = Date.now();
  try {
    const genResult = await generateQuestionSetForAttempt({
      jobId,
      studentId,
      course,
      profile,
      blueprint,
      snapshotId: snapshot._id,
      snapshotVersion: snapshot.version,
      attemptSeed: job.attemptSeed,
      JobModel: AiGenerationJob,
      AttemptModel: AiAssessmentAttempt,
    });

    const latestJob = await AiGenerationJob.findOne({ jobId })
      .select('cancelRequested status')
      .lean();
    if (latestJob?.cancelRequested || latestJob?.status === 'CANCELLED') {
      await AiGenerationJob.updateOne(
        { jobId },
        {
          $set: {
            status: 'CANCELLED',
            errorCode: 'AI_GENERATION_CANCELLED',
            cancelledAt: new Date(),
            completedAt: new Date(),
            durationMs: Date.now() - startMs,
          },
        }
      ).catch(() => {});
      return;
    }

    const persistOutcome = await persistNewStudentAttempt({
      studentId,
      course,
      snapshot,
      blueprint,
      retake,
      questionSourceIds: [],
      questionSetSignature: genResult.questionSetSignature,
      questions: genResult.questions,
      aiMetadata: genResult.aiMetadata,
    });

    const resolvedAttemptId =
      persistOutcome.action === 'CREATED'
        ? persistOutcome.attemptId
        : persistOutcome.action === 'RETURN_RESUMED'
          ? persistOutcome.doc?._id
          : null;

    if (!resolvedAttemptId) {
      await AiGenerationJob.updateOne(
        { jobId, status: { $ne: 'CANCELLED' } },
        {
          $set: {
            status: 'FAILED',
            errorCode: persistOutcome.code || 'CONCURRENT_START_CONFLICT',
            lastError: 'Unable to finalize generated assessment attempt.',
            completedAt: new Date(),
            durationMs: Date.now() - startMs,
          },
        }
      ).catch(() => {});
      return;
    }

    await AiGenerationJob.updateOne(
      { jobId, status: { $ne: 'CANCELLED' }, cancelRequested: { $ne: true } },
      {
        $set: {
          status: 'READY',
          attemptId: resolvedAttemptId,
          generatedCount: genResult.stats?.generatedCount ?? genResult.questions.length,
          acceptedCount: genResult.stats?.acceptedCount ?? genResult.questions.length,
          rejectedCount: genResult.stats?.rejectedCount ?? 0,
          duplicateCount: genResult.stats?.duplicateCount ?? 0,
          attemptsCount: genResult.stats?.attemptsCount ?? 1,
          durationMs: Date.now() - startMs,
          errorCode: '',
          lastError: '',
          completedAt: new Date(),
        },
      }
    );
  } catch (err) {
    // generateQuestionSetForAttempt already persists TIMEOUT / CANCELLED / FAILED; ensure fallback if unexpected error occurred
    await AiGenerationJob.updateOne(
      { jobId, status: { $in: ['QUEUED', 'GENERATING'] } },
      {
        $set: {
          status:
            err?.code === 'AI_PROVIDER_TIMEOUT'
              ? 'TIMEOUT'
              : err?.code === 'AI_GENERATION_CANCELLED'
                ? 'CANCELLED'
                : 'FAILED',
          errorCode: String(err?.code || 'AI_GENERATION_FAILED'),
          lastError: String(err?.message || 'Question generation failed.').slice(0, 300),
          completedAt: new Date(),
          durationMs: Date.now() - startMs,
        },
      }
    ).catch(() => {});
  }
}

/**
 * GET /api/ai-assessment/jobs/:jobId
 * Polls per-attempt async generation job status strictly for the owning student.
 * Never exposes Ollama internals, server configuration, or answer keys.
 */
async function getGenerationJobStatus(req, res, next) {
  try {
    const job = await AiGenerationJob.findOne({
      jobId: req.params.jobId,
      student: req.user._id,
      trigger: 'STUDENT_ATTEMPT',
    })
      .select('jobId course status snapshotVersion retake attemptId queuedAt startedAt completedAt')
      .lean();

    if (!job) {
      return res.status(404).json({
        success: false,
        code: 'GENERATION_JOB_NOT_FOUND',
        message: 'Assessment preparation job not found.',
      });
    }

    return res.json({
      success: true,
      data: formatStudentJobResponse(job),
    });
  } catch (err) {
    return next(err);
  }
}

/**
 * POST /api/ai-assessment/jobs/:jobId/cancel
 * Cancels an active queued or generating per-attempt job for the owning student.
 */
async function cancelGenerationJob(req, res, next) {
  try {
    const job = await AiGenerationJob.findOne({
      jobId: req.params.jobId,
      student: req.user._id,
      trigger: 'STUDENT_ATTEMPT',
    })
      .select('jobId course status snapshotVersion retake attemptId')
      .lean();

    if (!job) {
      return res.status(404).json({
        success: false,
        code: 'GENERATION_JOB_NOT_FOUND',
        message: 'Assessment preparation job not found.',
      });
    }

    if (!['QUEUED', 'GENERATING'].includes(job.status)) {
      return res.json({
        success: true,
        data: formatStudentJobResponse(job),
      });
    }

    const updated = await AiGenerationJob.findOneAndUpdate(
      {
        jobId: req.params.jobId,
        student: req.user._id,
        trigger: 'STUDENT_ATTEMPT',
        status: { $in: ['QUEUED', 'GENERATING'] },
      },
      {
        $set: {
          cancelRequested: true,
          status: 'CANCELLED',
          errorCode: 'AI_GENERATION_CANCELLED',
          cancelledAt: new Date(),
          completedAt: new Date(),
        },
      },
      { new: true }
    )
      .select('jobId course status snapshotVersion retake attemptId')
      .lean();

    cancelActiveAttemptJobController(req.params.jobId);

    return res.json({
      success: true,
      data: formatStudentJobResponse(updated || { ...job, status: 'CANCELLED' }),
    });
  } catch (err) {
    return next(err);
  }
}

/**
 * GET /api/ai-assessment/attempts/:attemptId
 * Returns an active attempt strictly owned by req.user._id, without answer keys or rubrics.
 */
async function getAttempt(req, res, next) {
  try {
    const attempt = await AiAssessmentAttempt.findOne({
      _id: req.params.attemptId,
      student: req.user._id,
    }).populate('course', 'title slug level levelTier category price currency duration durationUnit');

    if (!attempt) {
      return res.status(404).json({ success: false, code: 'ATTEMPT_NOT_FOUND', message: 'Assessment attempt not found.' });
    }

    if (
      attempt.status === 'IN_PROGRESS' &&
      attempt.expiresAt &&
      attempt.expiresAt.getTime() + EXPIRY_GRACE_MS < Date.now()
    ) {
      attempt.status = 'EXPIRED';
      await attempt.save();
    }

    return res.json({
      success: true,
      data: toStudentAttemptPayload(attempt, { includeResults: false }),
    });
  } catch (err) {
    next(err);
  }
}

/**
 * PATCH /api/ai-assessment/attempts/:attemptId/answers
 * Backend-authoritative partial or full draft answer persistence with monotonic answerRevision CAS.
 * Rejects malicious grading fields and prevents stale tabs/local buffers from overwriting newer saves.
 */
async function saveAttemptAnswers(req, res, next) {
  try {
    const topLevelForbidden = [
      'evaluation',
      'score',
      'totalScore',
      'maxScore',
      'percentage',
      'isPrepared',
      'readinessLevel',
      'explanationStatus',
    ];
    if (topLevelForbidden.some((f) => req.body[f] !== undefined)) {
      return res.status(400).json({
        success: false,
        code: 'MALICIOUS_GRADING_FIELDS',
        message: 'Grading or evaluation fields cannot be submitted on answer saves.',
      });
    }

    const answerForbidden = [
      'earnedPoints',
      'isCorrect',
      'maxPoints',
      'evaluatorFeedback',
      'correctOptionIndex',
      'correctOptionIndices',
      'correctBoolean',
      'gradingRubric',
      'expectedKeyPoints',
    ];
    for (const rawAns of req.body.answers || []) {
      if (rawAns && answerForbidden.some((f) => rawAns[f] !== undefined)) {
        return res.status(400).json({
          success: false,
          code: 'MALICIOUS_GRADING_FIELDS',
          message: 'Client-supplied scoring or answer-key fields are not permitted.',
        });
      }
    }

    const attempt = await AiAssessmentAttempt.findOne({
      _id: req.params.attemptId,
      student: req.user._id,
    });

    if (!attempt) {
      return res.status(404).json({
        success: false,
        code: 'ATTEMPT_NOT_FOUND',
        message: 'Assessment attempt not found.',
      });
    }

    if (attempt.status === 'SUBMITTED') {
      return res.status(409).json({
        success: false,
        code: 'ASSESSMENT_ALREADY_SUBMITTED',
        message: 'This assessment attempt has already been submitted.',
      });
    }

    if (
      attempt.status === 'EXPIRED' ||
      (attempt.expiresAt && Date.now() > attempt.expiresAt.getTime() + EXPIRY_GRACE_MS)
    ) {
      if (attempt.status !== 'EXPIRED') {
        attempt.status = 'EXPIRED';
        await attempt.save();
      }
      return res.status(409).json({
        success: false,
        code: 'ASSESSMENT_EXPIRED',
        message: 'This assessment attempt has expired and can no longer be updated.',
      });
    }

    const questionMap = new Map((attempt.questions || []).map((q) => [String(q.questionId), q]));
    const seenIds = new Set();
    const incomingByQId = new Map();

    for (const ans of req.body.answers || []) {
      const qId = String(ans.questionId);
      if (!questionMap.has(qId)) {
        return res.status(400).json({
          success: false,
          code: 'INVALID_QUESTION_ID',
          message: `Answer references unknown questionId "${qId}".`,
        });
      }
      if (seenIds.has(qId)) {
        return res.status(400).json({
          success: false,
          code: 'DUPLICATE_QUESTION_ANSWER',
          message: `Duplicate answer entry for questionId "${qId}".`,
        });
      }
      seenIds.add(qId);

      const q = questionMap.get(qId);
      const clean = {
        questionId: qId,
        selectedIndex: null,
        selectedIndices: [],
        booleanAnswer: null,
        textAnswer: '',
        earnedPoints: 0,
        maxPoints: q.maxPoints || 1,
        isCorrect: false,
        evaluatorFeedback: '',
      };

      if (q.type === 'MCQ') {
        if (ans.booleanAnswer != null || (Array.isArray(ans.selectedIndices) && ans.selectedIndices.length > 0)) {
          return res.status(400).json({
            success: false,
            code: 'INVALID_ANSWER_SHAPE',
            message: `Invalid answer shape for MCQ question "${qId}".`,
          });
        }
        if (ans.selectedIndex !== undefined && ans.selectedIndex !== null) {
          if (!Number.isInteger(ans.selectedIndex) || ans.selectedIndex < 0 || ans.selectedIndex >= (q.options || []).length) {
            return res.status(400).json({
              success: false,
              code: 'INVALID_OPTION_INDEX',
              message: `selectedIndex out of bounds for question "${qId}".`,
            });
          }
          clean.selectedIndex = ans.selectedIndex;
        }
      } else if (q.type === 'MULTI_SELECT') {
        if (ans.selectedIndex != null || ans.booleanAnswer != null) {
          return res.status(400).json({
            success: false,
            code: 'INVALID_ANSWER_SHAPE',
            message: `Invalid answer shape for MULTI_SELECT question "${qId}".`,
          });
        }
        if (ans.selectedIndices !== undefined && ans.selectedIndices !== null) {
          if (
            !Array.isArray(ans.selectedIndices) ||
            ans.selectedIndices.some((i) => !Number.isInteger(i) || i < 0 || i >= (q.options || []).length)
          ) {
            return res.status(400).json({
              success: false,
              code: 'INVALID_OPTION_INDEX',
              message: `selectedIndices out of bounds for question "${qId}".`,
            });
          }
          clean.selectedIndices = [...new Set(ans.selectedIndices)].sort((a, b) => a - b);
        }
      } else if (q.type === 'TRUE_FALSE') {
        if (ans.selectedIndex != null || (Array.isArray(ans.selectedIndices) && ans.selectedIndices.length > 0)) {
          return res.status(400).json({
            success: false,
            code: 'INVALID_ANSWER_SHAPE',
            message: `Invalid answer shape for TRUE_FALSE question "${qId}".`,
          });
        }
        if (ans.booleanAnswer !== undefined && ans.booleanAnswer !== null) {
          if (typeof ans.booleanAnswer !== 'boolean') {
            return res.status(400).json({
              success: false,
              code: 'INVALID_ANSWER_SHAPE',
              message: `booleanAnswer must be boolean for TRUE_FALSE question "${qId}".`,
            });
          }
          clean.booleanAnswer = ans.booleanAnswer;
        }
      } else if (q.type === 'SHORT_ANSWER') {
        if (ans.textAnswer !== undefined && ans.textAnswer !== null) {
          clean.textAnswer = String(ans.textAnswer).trim().slice(0, 2000);
        }
      }

      incomingByQId.set(qId, clean);
    }

    const expectedRevision = Number(req.body.expectedRevision);
    const currentRevision = Number.isInteger(attempt.answerRevision) ? attempt.answerRevision : 0;

    if (expectedRevision !== currentRevision) {
      return res.status(409).json({
        success: false,
        code: 'DRAFT_REVISION_CONFLICT',
        message: 'Your draft revision is outdated. Reloaded latest saved answers from the server.',
        data: {
          attemptId: attempt._id,
          answerRevision: currentRevision,
          lastSavedAt: attempt.lastSavedAt || null,
          answers: toSafeDraftAnswers(attempt.answers),
          serverNow: new Date().toISOString(),
        },
      });
    }

    // Partial update: merge incoming answers while preserving previously saved answers for omitted questionIds
    const mergedByQId = new Map();
    for (const existingAns of attempt.answers || []) {
      const qId = String(existingAns.questionId);
      if (!questionMap.has(qId)) continue;
      mergedByQId.set(qId, {
        questionId: qId,
        selectedIndex: existingAns.selectedIndex ?? null,
        selectedIndices: Array.isArray(existingAns.selectedIndices) ? [...existingAns.selectedIndices] : [],
        booleanAnswer: typeof existingAns.booleanAnswer === 'boolean' ? existingAns.booleanAnswer : null,
        textAnswer: existingAns.textAnswer || '',
        earnedPoints: 0,
        maxPoints: questionMap.get(qId)?.maxPoints || 1,
        isCorrect: false,
        evaluatorFeedback: '',
      });
    }
    for (const [qId, cleanAns] of incomingByQId.entries()) {
      mergedByQId.set(qId, cleanAns);
    }

    const mergedAnswers = [];
    for (const q of attempt.questions || []) {
      const entry = mergedByQId.get(String(q.questionId));
      if (entry) mergedAnswers.push(entry);
    }

    const now = new Date();
    const graceCutoff = new Date(now.getTime() - EXPIRY_GRACE_MS);

    const updated = await AiAssessmentAttempt.findOneAndUpdate(
      {
        _id: attempt._id,
        student: req.user._id,
        status: 'IN_PROGRESS',
        expiresAt: { $gt: graceCutoff },
        answerRevision: expectedRevision,
      },
      {
        $set: {
          answers: mergedAnswers,
          lastSavedAt: now,
        },
        $inc: { answerRevision: 1 },
      },
      { new: true }
    );

    if (!updated) {
      const latest = await AiAssessmentAttempt.findOne({
        _id: attempt._id,
        student: req.user._id,
      }).lean();

      if (!latest) {
        return res.status(404).json({ success: false, code: 'ATTEMPT_NOT_FOUND', message: 'Assessment attempt not found.' });
      }
      if (latest.status === 'SUBMITTED') {
        return res.status(409).json({
          success: false,
          code: 'ASSESSMENT_ALREADY_SUBMITTED',
          message: 'This assessment attempt has already been submitted.',
        });
      }
      if (
        latest.status === 'EXPIRED' ||
        (latest.expiresAt && Date.now() > new Date(latest.expiresAt).getTime() + EXPIRY_GRACE_MS)
      ) {
        return res.status(409).json({
          success: false,
          code: 'ASSESSMENT_EXPIRED',
          message: 'This assessment attempt has expired and can no longer be updated.',
        });
      }

      return res.status(409).json({
        success: false,
        code: 'DRAFT_REVISION_CONFLICT',
        message: 'Your draft revision is outdated. Reloaded latest saved answers from the server.',
        data: {
          attemptId: latest._id,
          answerRevision: Number.isInteger(latest.answerRevision) ? latest.answerRevision : 0,
          lastSavedAt: latest.lastSavedAt || null,
          answers: toSafeDraftAnswers(latest.answers),
          serverNow: new Date().toISOString(),
        },
      });
    }

    return res.json({
      success: true,
      data: {
        attemptId: updated._id,
        answerRevision: updated.answerRevision,
        lastSavedAt: updated.lastSavedAt,
        answers: toSafeDraftAnswers(updated.answers),
        serverNow: new Date().toISOString(),
      },
    });
  } catch (err) {
    return next(err);
  }
}

/**
 * POST /api/ai-assessment/attempts/:attemptId/submit
 * Atomically locks and grades an in-progress attempt strictly belonging to req.user._id.
 * Never mutates Application, Enrollment, Invoice, or Cohort capacity.
 */
async function submitAssessment(req, res, next) {
  try {
    const attempt = await AiAssessmentAttempt.findOne({
      _id: req.params.attemptId,
      student: req.user._id,
    });

    if (!attempt) {
      return res.status(404).json({ success: false, code: 'ATTEMPT_NOT_FOUND', message: 'Assessment attempt not found.' });
    }

    if (attempt.status === 'SUBMITTED') {
      return res.status(409).json({
        success: false,
        code: 'ASSESSMENT_ALREADY_SUBMITTED',
        message: 'This assessment attempt has already been submitted.',
      });
    }

    if (
      attempt.status === 'EXPIRED' ||
      (attempt.expiresAt && Date.now() > attempt.expiresAt.getTime() + EXPIRY_GRACE_MS)
    ) {
      if (attempt.status !== 'EXPIRED') {
        attempt.status = 'EXPIRED';
        await attempt.save();
      }
      return res.status(409).json({
        success: false,
        code: 'ASSESSMENT_EXPIRED',
        message: 'This assessment attempt has expired and can no longer be submitted.',
      });
    }

    // Validate submitted questionIds & option bounds against this attempt's actual questions
    const questionMap = new Map((attempt.questions || []).map((q) => [String(q.questionId), q]));
    const seenIds = new Set();
    for (const ans of req.body.answers || []) {
      const qId = String(ans.questionId);
      if (!questionMap.has(qId)) {
        return res.status(400).json({
          success: false,
          code: 'INVALID_QUESTION_ID',
          message: `Answer references unknown questionId "${qId}".`,
        });
      }
      if (seenIds.has(qId)) {
        return res.status(400).json({
          success: false,
          code: 'DUPLICATE_QUESTION_ANSWER',
          message: `Duplicate answer submitted for questionId "${qId}".`,
        });
      }
      seenIds.add(qId);

      const q = questionMap.get(qId);
      if (q.type === 'MCQ' && ans.selectedIndex != null) {
        if (ans.selectedIndex < 0 || ans.selectedIndex >= (q.options || []).length) {
          return res.status(400).json({
            success: false,
            code: 'INVALID_OPTION_INDEX',
            message: `selectedIndex out of bounds for question "${qId}".`,
          });
        }
      }
      if (q.type === 'MULTI_SELECT' && Array.isArray(ans.selectedIndices)) {
        if (ans.selectedIndices.some((i) => i < 0 || i >= (q.options || []).length)) {
          return res.status(400).json({
            success: false,
            code: 'INVALID_OPTION_INDEX',
            message: `selectedIndices out of bounds for question "${qId}".`,
          });
        }
      }
    }

    const [course, liveProfile, resultCtx, studentProfile, globalConfig] = await Promise.all([
      Course.findById(attempt.course).lean(),
      CourseCompetencyProfile.findOne({ course: attempt.course })
        .populate('prerequisiteCourses.course', 'title level levelTier duration durationUnit price currency status published isActive')
        .lean(),
      loadAttemptResultContext(attempt),
      StudentProfile.findOne({ user: req.user._id }).select('completedCourses division').lean(),
      AiAssessmentConfig.findOne({ configKey: 'GLOBAL_DEFAULT' }).lean().catch(() => null),
    ]);

    if (!course) {
      return res.status(404).json({ success: false, code: 'COURSE_NOT_FOUND', message: 'Target course no longer exists.' });
    }

    // Prefer frozen snapshot.profileSnapshot for assessment integrity; fall back cleanly for historical attempts
    const frozenProf = resultCtx.snapshot?.profileSnapshot || null;
    const effectiveProfile = frozenProf
      ? {
          course: attempt.course,
          blueprintStatus: 'ADMIN_VERIFIED',
          requiredCompetencies: Array.isArray(frozenProf.requiredCompetencies)
            ? frozenProf.requiredCompetencies
            : [],
          learningObjectives: Array.isArray(frozenProf.learningObjectives)
            ? frozenProf.learningObjectives
            : [],
          topicsCovered: Array.isArray(frozenProf.topicsCovered) ? frozenProf.topicsCovered : [],
          prerequisiteCourses: Array.isArray(frozenProf.prerequisiteCourses)
            ? frozenProf.prerequisiteCourses
            : [],
        }
      : liveProfile;

    const evalResult = await evaluateAttempt({
      attempt,
      course,
      profile: effectiveProfile,
      submittedAnswers: req.body.answers,
      questionObjectivesBySourceId: resultCtx.questionObjectivesBySourceId,
      studentProfile,
      recommendationOptions: {
        maxRecommendations: globalConfig?.recommendationRules?.maxRecommendations || 4,
        excludeCompleted: globalConfig?.recommendationRules?.excludeAlreadyEnrolledOrCompleted !== false,
      },
    });

    const submittedAt = new Date();
    const updated = await AiAssessmentAttempt.findOneAndUpdate(
      {
        _id: attempt._id,
        student: req.user._id,
        status: 'IN_PROGRESS',
      },
      {
        $set: {
          status: 'SUBMITTED',
          submittedAt,
          answers: evalResult.answers,
          evaluation: evalResult.evaluation,
          recommendations: evalResult.recommendations,
          'aiMetadata.gradingPromptVersion': evalResult.gradingMetadata.gradingPromptVersion,
          'aiMetadata.gradingLatencyMs': evalResult.gradingMetadata.gradingLatencyMs,
          'aiMetadata.tokenUsage.promptTokens':
            (attempt.aiMetadata?.tokenUsage?.promptTokens || 0) + (evalResult.gradingMetadata.tokenUsage?.promptTokens || 0),
          'aiMetadata.tokenUsage.outputTokens':
            (attempt.aiMetadata?.tokenUsage?.outputTokens || 0) + (evalResult.gradingMetadata.tokenUsage?.outputTokens || 0),
          'aiMetadata.tokenUsage.totalTokens':
            (attempt.aiMetadata?.tokenUsage?.totalTokens || 0) + (evalResult.gradingMetadata.tokenUsage?.totalTokens || 0),
        },
      },
      { new: true }
    ).populate(
      'course',
      'title slug level levelTier category price currency duration durationUnit deliveryMode directEnrollmentPermitted transportationPrice mandatoryPrerequisites status published isActive'
    ).populate(
      'recommendations.course',
      'title slug level levelTier category price currency duration durationUnit deliveryMode directEnrollmentPermitted transportationPrice mandatoryPrerequisites status published isActive'
    );

    if (!updated) {
      return res.status(409).json({
        success: false,
        code: 'ASSESSMENT_ALREADY_SUBMITTED',
        message: 'This assessment attempt has already been submitted.',
      });
    }

    return res.json({
      success: true,
      data: toStudentAttemptPayload(updated, {
        includeResults: true,
        explanationStatus: evalResult.evaluation.explanationStatus,
        verifiedObjectives: effectiveProfile?.learningObjectives || [],
        questionObjectivesBySourceId: resultCtx.questionObjectivesBySourceId,
      }),
    });
  } catch (err) {
    return handleServiceError(err, res, next);
  }
}

/**
 * GET /api/ai-assessment/attempts/:attemptId/result
 * Returns submitted assessment result & recommendations strictly owned by req.user._id.
 */
async function getAttemptResult(req, res, next) {
  try {
    const attempt = await AiAssessmentAttempt.findOne({
      _id: req.params.attemptId,
      student: req.user._id,
      status: 'SUBMITTED',
    })
      .populate(
        'course',
        'title slug level levelTier category price currency duration durationUnit deliveryMode directEnrollmentPermitted transportationPrice mandatoryPrerequisites status published isActive'
      )
      .populate(
        'recommendations.course',
        'title slug level levelTier category price currency duration durationUnit deliveryMode directEnrollmentPermitted transportationPrice mandatoryPrerequisites status published isActive'
      );

    if (!attempt) {
      return res.status(404).json({
        success: false,
        code: 'RESULT_NOT_FOUND',
        message: 'Submitted assessment result not found.',
      });
    }

    const resultCtx = await loadAttemptResultContext(attempt);
    const verifiedObjectives = Array.isArray(resultCtx.snapshot?.profileSnapshot?.learningObjectives)
      ? resultCtx.snapshot.profileSnapshot.learningObjectives
      : [];

    return res.json({
      success: true,
      data: toStudentAttemptPayload(attempt, {
        includeResults: true,
        verifiedObjectives,
        questionObjectivesBySourceId: resultCtx.questionObjectivesBySourceId,
      }),
    });
  } catch (err) {
    next(err);
  }
}

/**
 * GET /api/ai-assessment/history
 * Lists authenticated student's submitted assessment attempts with cross-attempt score deltas.
 */
async function getAssessmentHistory(req, res, next) {
  try {
    const filter = {
      student: req.user._id,
      status: 'SUBMITTED',
    };
    if (req.query.courseId) {
      filter.course = req.query.courseId;
    }

    const attempts = await AiAssessmentAttempt.find(filter)
      .sort({ submittedAt: -1 })
      .limit(50)
      .populate('course', 'title slug level levelTier category price currency duration durationUnit')
      .select(
        'course attemptNumber blueprintVersion submittedAt timeLimitMinutes passingThresholdSnapshot evaluation recommendations'
      )
      .lean();

    // Compute chronological skill delta per course without exposing keys
    const byCourseAsc = new Map();
    for (const a of [...attempts].reverse()) {
      const cId = String(a.course?._id || a.course);
      const prev = byCourseAsc.get(cId) || null;
      a.scoreDeltaFromPrevious =
        prev && typeof prev.evaluation?.percentage === 'number' && typeof a.evaluation?.percentage === 'number'
          ? a.evaluation.percentage - prev.evaluation.percentage
          : null;
      byCourseAsc.set(cId, a);
    }

    return res.json({
      success: true,
      data: attempts.map((a) => ({
        attemptId: a._id,
        course: a.course,
        attemptNumber: a.attemptNumber,
        blueprintVersion: a.blueprintVersion,
        submittedAt: a.submittedAt,
        passingThreshold: a.passingThresholdSnapshot,
        evaluation: a.evaluation
          ? {
              ...a.evaluation,
              explanationStatus: deriveEvaluationExplanationStatus(a),
            }
          : null,
        recommendations: a.recommendations || [],
        scoreDeltaFromPrevious: a.scoreDeltaFromPrevious,
      })),
    });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  listEligibleCourses,
  getCourseBlueprint,
  startAssessment,
  getGenerationJobStatus,
  cancelGenerationJob,
  getAttempt,
  saveAttemptAnswers,
  submitAssessment,
  getAttemptResult,
  getAssessmentHistory,
};
