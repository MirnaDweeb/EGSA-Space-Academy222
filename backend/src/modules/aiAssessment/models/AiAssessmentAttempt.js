const crypto = require('crypto');
const mongoose = require('mongoose');
const { getStudentConn } = require('../../../config/database');

const ACTIVE_ATTEMPT_INDEX_NAME = 'uniq_active_attempt_per_student_course';
const MIGRATION_GATE_COLLECTION = 'aiassessmentmigrationstates';
const MIGRATION_GATE_ID = 'ACTIVE_ATTEMPT_UNIQUE_INDEX';
const DEFAULT_LEASE_TTL_MS = 30000;
const DEFAULT_HEARTBEAT_MS = 10000;
const DEFAULT_EXPIRY_GRACE_MS = 15000;

const GeneratedQuestionSchema = new mongoose.Schema(
  {
    questionId: { type: String, required: true },
    sourceQuestionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'AiAssessmentQuestion',
      default: null,
    },
    type: {
      type: String,
      enum: ['MCQ', 'MULTI_SELECT', 'TRUE_FALSE', 'SHORT_ANSWER'],
      required: true,
    },
    competencyKey: { type: String, required: true, trim: true },
    competencyName: { type: String, required: true, trim: true },
    learningObjective: { type: String, trim: true, default: '' },
    topic: { type: String, required: true, trim: true },
    difficulty: { type: String, enum: ['Easy', 'Medium', 'Hard'], required: true },
    prompt: { type: String, required: true, trim: true },
    options: [{ type: String, trim: true }],
    maxPoints: { type: Number, required: true, min: 1 },

    // Protected grading fields (never exposed to student before submission)
    correctOptionIndex: { type: Number, default: null },
    correctOptionIndices: [{ type: Number }],
    correctBoolean: { type: Boolean, default: null },
    explanation: { type: String, trim: true, default: '' },
    gradingRubric: { type: String, trim: true, default: '' },
    expectedKeyPoints: [{ type: String, trim: true }],
    qualityWarning: { type: String, trim: true, default: '' },
  },
  { _id: false }
);

const StudentAnswerSchema = new mongoose.Schema(
  {
    questionId: { type: String, required: true },
    selectedIndex: { type: Number, default: null },
    selectedIndices: [{ type: Number }],
    booleanAnswer: { type: Boolean, default: null },
    textAnswer: { type: String, trim: true, maxlength: 2000, default: '' },
    earnedPoints: { type: Number, default: 0, min: 0 },
    maxPoints: { type: Number, default: 1, min: 1 },
    isCorrect: { type: Boolean, default: false },
    evaluatorFeedback: { type: String, trim: true, default: '' },
  },
  { _id: false }
);

const SkillBreakdownSchema = new mongoose.Schema(
  {
    competencyKey: { type: String, required: true },
    competencyName: { type: String, required: true },
    earnedPoints: { type: Number, required: true, min: 0 },
    maxPoints: { type: Number, required: true, min: 1 },
    percentage: { type: Number, required: true, min: 0, max: 100 },
    minimumMastery: { type: Number, default: 60 },
    status: { type: String, enum: ['STRONG', 'ADEQUATE', 'GAP'], required: true },
    flaggedQuestionCount: { type: Number, default: 0, min: 0 },
  },
  { _id: false }
);

const RecommendationItemSchema = new mongoose.Schema(
  {
    course: { type: mongoose.Schema.Types.ObjectId, ref: 'Course', required: true },
    title: { type: String, required: true },
    category: { type: String, default: '' },
    level: { type: String, default: '' },
    levelTier: { type: Number, default: 1 },
    duration: { type: Number, default: null },
    durationUnit: { type: String, default: 'Days' },
    price: { type: Number, default: null },
    currency: { type: String, default: 'EGP' },
    missingCompetencies: [{ type: String }],
    reason: { type: String, required: true },
    priority: { type: Number, default: 1 },
    isEligible: { type: Boolean, default: true },
  },
  { _id: false }
);

const AiAssessmentAttemptSchema = new mongoose.Schema(
  {
    student: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    course: { type: mongoose.Schema.Types.ObjectId, ref: 'Course', required: true, index: true },
    blueprintId: { type: mongoose.Schema.Types.ObjectId, ref: 'AiAssessmentBlueprint', required: true },
    snapshotId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'AiAssessmentBlueprintSnapshot',
      default: null,
    },
    blueprintVersion: { type: Number, required: true },
    questionSourceIds: {
      type: [{ type: mongoose.Schema.Types.ObjectId, ref: 'AiAssessmentQuestion' }],
      default: [],
    },
    questionSetSignature: { type: String, trim: true, default: '' },
    attemptNumber: { type: Number, default: 1, min: 1 },
    passingThresholdSnapshot: { type: Number, required: true },
    readinessBandsSnapshot: {
      stronglyPreparedMin: { type: Number, default: 85 },
      preparedMin: { type: Number, default: 70 },
      needsImprovementMin: { type: Number, default: 50 },
    },

    status: {
      type: String,
      enum: ['IN_PROGRESS', 'SUBMITTED', 'EXPIRED'],
      default: 'IN_PROGRESS',
      index: true,
    },
    startedAt: { type: Date, default: Date.now },
    expiresAt: { type: Date, required: true },
    submittedAt: { type: Date, default: null },
    timeLimitMinutes: { type: Number, required: true },

    questions: { type: [GeneratedQuestionSchema], default: [] },
    answers: { type: [StudentAnswerSchema], default: [] },
    answerRevision: { type: Number, default: 0, min: 0 },
    lastSavedAt: { type: Date, default: null },

    evaluation: {
      totalScore: { type: Number, default: null },
      maxScore: { type: Number, default: null },
      percentage: { type: Number, default: null },
      correctCount: { type: Number, default: null },
      incorrectCount: { type: Number, default: null },
      readinessLevel: {
        type: String,
        enum: ['STRONGLY_PREPARED', 'PREPARED', 'NEEDS_IMPROVEMENT', 'FOUNDATION_RECOMMENDED', null],
        default: null,
      },
      isPrepared: { type: Boolean, default: null },
      strengths: [{ type: String }],
      weaknesses: [{ type: String }],
      missingCompetencies: [{ type: String }],
      skillBreakdown: { type: [SkillBreakdownSchema], default: [] },
      qualityNotices: [{ type: String }],
      explanation: { type: String, default: '' },
      detailedGapAnalysis: { type: String, default: '' },
      explanationStatus: {
        type: String,
        enum: ['PENDING', 'COMPLETED', 'FALLBACK', null],
        default: null,
      },
    },

    recommendations: { type: [RecommendationItemSchema], default: [] },

    aiMetadata: {
      provider: { type: String, default: '' },
      model: { type: String, default: '' },
      generationPromptVersion: { type: String, default: '' },
      gradingPromptVersion: { type: String, default: '' },
      generationLatencyMs: { type: Number, default: null },
      gradingLatencyMs: { type: Number, default: null },
      tokenUsage: {
        promptTokens: { type: Number, default: 0 },
        outputTokens: { type: Number, default: 0 },
        totalTokens: { type: Number, default: 0 },
      },
    },
  },
  { timestamps: true }
);

AiAssessmentAttemptSchema.index({ student: 1, course: 1, createdAt: -1 });
AiAssessmentAttemptSchema.index({ course: 1, blueprintVersion: 1, questionSetSignature: 1 });
// NOTE: Partial unique index `uniq_active_attempt_per_student_course` is intentionally NOT
// registered for Mongoose autoIndex so conflicting environments never attempt blind
// background index builds before pre-check & migration-gate verification.

// Strip answer keys & rubrics before returning an in-progress attempt to the student.
AiAssessmentAttemptSchema.methods.toStudentQuestions = function toStudentQuestions() {
  return (this.questions || []).map((q) => ({
    questionId: q.questionId,
    type: q.type,
    competencyKey: q.competencyKey,
    competencyName: q.competencyName,
    topic: q.topic,
    difficulty: q.difficulty,
    prompt: q.prompt,
    options: q.options || [],
    maxPoints: q.maxPoints,
  }));
};

const conn = getStudentConn();
const AiAssessmentAttempt =
  conn.models.AiAssessmentAttempt ||
  conn.model('AiAssessmentAttempt', AiAssessmentAttemptSchema);

function getMigrationGateCollection(dbConn = conn) {
  return dbConn.db.collection(MIGRATION_GATE_COLLECTION);
}

function isMatchingUniquePartialIndex(idx) {
  return Boolean(
    idx &&
      idx.name === ACTIVE_ATTEMPT_INDEX_NAME &&
      idx.unique === true &&
      idx.key?.student === 1 &&
      idx.key?.course === 1 &&
      idx.partialFilterExpression?.status === 'IN_PROGRESS'
  );
}

async function detectTransactionSupport(dbConn = conn) {
  try {
    const hello = await dbConn.db.admin().command({ hello: 1 });
    return {
      supportsTransactions: Boolean(hello?.setName) || hello?.msg === 'isdbgrid',
      setName: hello?.setName || null,
      msg: hello?.msg || null,
    };
  } catch (err) {
    return {
      supportsTransactions: false,
      setName: null,
      msg: null,
      error: err?.message || 'Failed to inspect MongoDB topology.',
    };
  }
}

let activeVerifyPromise = null;
let queuedVerifyPromise = null;

async function runLiveIndexAndGateCheck({ Model = AiAssessmentAttempt, dbConn = conn } = {}) {
  const [indexes, gate] = await Promise.all([
    Model.collection.indexes().catch(() => []),
    getMigrationGateCollection(dbConn).findOne({ _id: MIGRATION_GATE_ID }),
  ]);

  const matchedIdx = (indexes || []).find(isMatchingUniquePartialIndex) || null;
  const indexExists = Boolean(matchedIdx);
  const gateStatus = gate?.status || 'ABSENT';
  const ready = indexExists && gateStatus === 'READY';

  let reason = 'READY';
  if (!indexExists) reason = 'INDEX_MISSING';
  else if (gateStatus !== 'READY') reason = `GATE_${gateStatus}`;

  return {
    ready,
    reason,
    indexExists,
    gateStatus,
    gate,
  };
}

/**
 * Uncached live index & migration-gate verification on every start call.
 * Concurrent bursts coalesce sequentially onto a follow-up check so no caller
 * ever receives a READY snapshot captured before that caller invoked verification.
 */
async function verifyActiveAttemptIndexReady(opts = {}) {
  const isDefaultTarget = !opts || (!opts.Model && !opts.dbConn);
  if (!isDefaultTarget) {
    return runLiveIndexAndGateCheck(opts);
  }

  if (!activeVerifyPromise) {
    activeVerifyPromise = runLiveIndexAndGateCheck().finally(() => {
      activeVerifyPromise = null;
    });
    return activeVerifyPromise;
  }

  if (!queuedVerifyPromise) {
    const running = activeVerifyPromise;
    queuedVerifyPromise = running
      .catch(() => {})
      .then(() => {
        queuedVerifyPromise = null;
        return verifyActiveAttemptIndexReady();
      });
  }
  return queuedVerifyPromise;
}

async function findDuplicateActiveAttempts(Model = AiAssessmentAttempt) {
  const groups = await Model.aggregate([
    { $match: { status: 'IN_PROGRESS' } },
    { $sort: { createdAt: -1 } },
    {
      $group: {
        _id: { student: '$student', course: '$course' },
        count: { $sum: 1 },
        attemptIds: { $push: '$_id' },
        latestStartedAt: { $first: '$startedAt' },
      },
    },
    { $match: { count: { $gt: 1 } } },
  ]);

  return groups.map((g) => ({
    student: g._id.student,
    course: g._id.course,
    count: g.count,
    attemptIds: g.attemptIds,
    latestStartedAt: g.latestStartedAt || null,
  }));
}

async function acquireMigrationLease({
  gateColl,
  initialStatus,
  ownerToken,
  leaseTtlMs = DEFAULT_LEASE_TTL_MS,
}) {
  const now = new Date();
  const lockedUntil = new Date(now.getTime() + leaseTtlMs);

  const existingUpdated = await gateColl.findOneAndUpdate(
    {
      _id: MIGRATION_GATE_ID,
      $or: [
        { status: { $in: ['READY', 'BLOCKED_UNRESOLVED_DUPLICATES', 'FAILED'] } },
        { status: { $in: ['DRAINING', 'MIGRATING'] }, lockedUntil: { $lte: now } },
      ],
    },
    {
      $set: {
        status: initialStatus,
        ownerToken,
        lockedUntil,
        lastHeartbeatAt: now,
        lastError: null,
        updatedAt: now,
      },
      $inc: { fencingEpoch: 1 },
    },
    { returnDocument: 'after' }
  );

  const updatedDoc = existingUpdated?.value !== undefined ? existingUpdated.value : existingUpdated;
  if (updatedDoc) {
    return updatedDoc;
  }

  try {
    const doc = {
      _id: MIGRATION_GATE_ID,
      status: initialStatus,
      ownerToken,
      fencingEpoch: 1,
      lockedUntil,
      lastHeartbeatAt: now,
      verifiedIndexName: null,
      conflicts: [],
      lastError: null,
      commitSeq: 0,
      updatedAt: now,
    };
    await gateColl.insertOne(doc);
    return doc;
  } catch (err) {
    if (err?.code === 11000) {
      return null;
    }
    throw err;
  }
}

/**
 * Safely rolls out `uniq_active_attempt_per_student_course` with:
 * - Atomic leased migration gate (DRAINING -> MIGRATING -> READY | BLOCKED_UNRESOLVED_DUPLICATES | FAILED)
 * - Owner token + fencing epoch on all state transitions and heartbeat renewals
 * - Pre-check duplicate detection (never deletes or merges duplicate attempts;
 *   only expires conflicting records genuinely overdue past graceMs when expireOverdueConflicts is enabled)
 * - Strict standalone guard for rebuilds (never drops an existing index automatically)
 */
async function ensureActiveAttemptUniqueIndex({
  Model = AiAssessmentAttempt,
  dbConn = conn,
  leaseTtlMs = DEFAULT_LEASE_TTL_MS,
  heartbeatMs = DEFAULT_HEARTBEAT_MS,
  graceMs = DEFAULT_EXPIRY_GRACE_MS,
  drainTimeoutMs = 20000,
  mode = 'ensure',
  allowOfflineDropRebuild = false,
  confirmAppStopped = false,
  expireOverdueConflicts = false,
  ownerToken: customOwnerToken = null,
  beforeCreateIndexHook = null,
} = {}) {
  const gateColl = getMigrationGateCollection(dbConn);
  const topo = await detectTransactionSupport(dbConn);

  if (mode === 'rebuild') {
    if (!topo.supportsTransactions && !(allowOfflineDropRebuild && confirmAppStopped)) {
      const err = new Error(
        'Standalone MongoDB index rebuild/drop is refused online. Pass --offline-app-stopped with explicit app-stopped confirmation.'
      );
      err.code = 'OFFLINE_CONFIRMATION_REQUIRED';
      throw err;
    }
  }

  const existingGateBefore = await gateColl.findOne({ _id: MIGRATION_GATE_ID });
  const initialStatus = existingGateBefore?.status === 'READY' ? 'DRAINING' : 'MIGRATING';
  const ownerToken = customOwnerToken || crypto.randomUUID();

  const leased = await acquireMigrationLease({
    gateColl,
    initialStatus,
    ownerToken,
    leaseTtlMs,
  });

  if (!leased) {
    const holder = await gateColl.findOne({ _id: MIGRATION_GATE_ID });
    return {
      status: 'LEASE_CONTENDED',
      indexCreated: false,
      fencingEpoch: holder?.fencingEpoch || null,
      conflicts: holder?.conflicts || [],
    };
  }

  const fencingEpoch = leased.fencingEpoch;
  let leaseLost = false;

  const fencedUpdate = async (allowedStatuses, nextSet) => {
    const res = await gateColl.findOneAndUpdate(
      {
        _id: MIGRATION_GATE_ID,
        status: { $in: allowedStatuses },
        ownerToken,
        fencingEpoch,
      },
      {
        $set: {
          ...nextSet,
          updatedAt: new Date(),
        },
      },
      { returnDocument: 'after' }
    );
    const updated = res?.value !== undefined ? res.value : res;
    if (!updated) {
      leaseLost = true;
      const err = new Error('Migration lease ownership lost due to expiry or higher fencing epoch.');
      err.code = 'LEASE_OWNERSHIP_LOST';
      throw err;
    }
    return updated;
  };

  const heartbeatTimer =
    heartbeatMs > 0
      ? setInterval(() => {
          const nextLock = new Date(Date.now() + leaseTtlMs);
          gateColl
            .findOneAndUpdate(
              {
                _id: MIGRATION_GATE_ID,
                status: { $in: ['DRAINING', 'MIGRATING'] },
                ownerToken,
                fencingEpoch,
              },
              { $set: { lockedUntil: nextLock, lastHeartbeatAt: new Date() } },
              { returnDocument: 'after' }
            )
            .then((r) => {
              const doc = r?.value !== undefined ? r.value : r;
              if (!doc) leaseLost = true;
            })
            .catch(() => {});
        }, heartbeatMs)
      : null;
  if (heartbeatTimer?.unref) heartbeatTimer.unref();

  try {
    if (leased.status === 'DRAINING') {
      // Wait briefly if needed only to confirm transition into MIGRATING under current lease
      if (drainTimeoutMs > 0 && leaseLost) {
        const err = new Error('Lease lost during drain.');
        err.code = 'LEASE_OWNERSHIP_LOST';
        throw err;
      }
      await fencedUpdate(['DRAINING'], { status: 'MIGRATING' });
    }

    if (typeof beforeCreateIndexHook === 'function') {
      await beforeCreateIndexHook({ ownerToken, fencingEpoch, gateColl });
    }

    // Re-check lease still owned before inspect/DDL
    const ownerCheck = await gateColl.findOne({
      _id: MIGRATION_GATE_ID,
      status: 'MIGRATING',
      ownerToken,
      fencingEpoch,
    });
    if (!ownerCheck || leaseLost) {
      const err = new Error('Migration lease ownership lost prior to index check.');
      err.code = 'LEASE_OWNERSHIP_LOST';
      throw err;
    }

    const currentIndexes = await Model.collection.indexes().catch(() => []);
    const existingMatched = currentIndexes.find(isMatchingUniquePartialIndex) || null;

    if (existingMatched && mode !== 'rebuild') {
      await fencedUpdate(['MIGRATING'], {
        status: 'READY',
        ownerToken: null,
        lockedUntil: null,
        verifiedIndexName: ACTIVE_ATTEMPT_INDEX_NAME,
        conflicts: [],
        lastError: null,
      });
      return {
        status: 'ALREADY_EXISTS',
        indexCreated: false,
        fencingEpoch,
        expiredOverdueCount: 0,
        conflicts: [],
      };
    }

    // Detect existing IN_PROGRESS duplicates grouped by student + course (never delete or merge)
    let conflicts = await findDuplicateActiveAttempts(Model);
    let expiredOverdueCount = 0;

    if (conflicts.length > 0 && expireOverdueConflicts) {
      const candidateIds = conflicts.flatMap((c) => c.attemptIds || []);
      const overdueCutoff = new Date(Date.now() - graceMs);
      const expRes = await Model.updateMany(
        {
          _id: { $in: candidateIds },
          status: 'IN_PROGRESS',
          expiresAt: { $lte: overdueCutoff },
        },
        { $set: { status: 'EXPIRED' } }
      );
      expiredOverdueCount = expRes?.modifiedCount || 0;
      conflicts = await findDuplicateActiveAttempts(Model);
    }

    if (conflicts.length > 0) {
      await fencedUpdate(['MIGRATING'], {
        status: 'BLOCKED_UNRESOLVED_DUPLICATES',
        ownerToken: null,
        lockedUntil: null,
        conflicts,
        lastError: {
          code: 'UNRESOLVED_DUPLICATE_ACTIVE_ATTEMPTS',
          message: `Found ${conflicts.length} student/course pair(s) with multiple active IN_PROGRESS attempts.`,
        },
      });
      return {
        status: 'BLOCKED_UNRESOLVED_DUPLICATES',
        indexCreated: false,
        fencingEpoch,
        expiredOverdueCount,
        conflicts,
      };
    }

    if (mode === 'rebuild' && existingMatched) {
      await Model.collection.dropIndex(ACTIVE_ATTEMPT_INDEX_NAME);
    }

    await Model.collection.createIndex(
      { student: 1, course: 1 },
      {
        unique: true,
        partialFilterExpression: { status: 'IN_PROGRESS' },
        name: ACTIVE_ATTEMPT_INDEX_NAME,
      }
    );

    const postIndexes = await Model.collection.indexes().catch(() => []);
    const verified = postIndexes.find(isMatchingUniquePartialIndex) || null;
    if (!verified) {
      const err = new Error('Created index could not be verified in MongoDB index catalog.');
      err.code = 'INDEX_VERIFICATION_FAILED';
      throw err;
    }

    await fencedUpdate(['MIGRATING'], {
      status: 'READY',
      ownerToken: null,
      lockedUntil: null,
      verifiedIndexName: ACTIVE_ATTEMPT_INDEX_NAME,
      conflicts: [],
      lastError: null,
    });

    return {
      status: 'CREATED',
      indexCreated: true,
      fencingEpoch,
      expiredOverdueCount,
      conflicts: [],
    };
  } catch (err) {
    if (err?.code !== 'LEASE_OWNERSHIP_LOST' && !leaseLost) {
      await fencedUpdate(['DRAINING', 'MIGRATING'], {
        status: 'FAILED',
        ownerToken: null,
        lockedUntil: null,
        lastError: {
          code: err?.code ? String(err.code) : 'MIGRATION_FAILED',
          message: err?.message || 'Attempt unique index migration failed.',
        },
      }).catch(() => {});
    }
    throw err;
  } finally {
    if (heartbeatTimer) clearInterval(heartbeatTimer);
  }
}

AiAssessmentAttempt.ACTIVE_ATTEMPT_INDEX_NAME = ACTIVE_ATTEMPT_INDEX_NAME;
AiAssessmentAttempt.MIGRATION_GATE_COLLECTION = MIGRATION_GATE_COLLECTION;
AiAssessmentAttempt.MIGRATION_GATE_ID = MIGRATION_GATE_ID;
AiAssessmentAttempt.detectTransactionSupport = detectTransactionSupport;
AiAssessmentAttempt.verifyActiveAttemptIndexReady = verifyActiveAttemptIndexReady;
AiAssessmentAttempt.findDuplicateActiveAttempts = findDuplicateActiveAttempts;
AiAssessmentAttempt.ensureActiveAttemptUniqueIndex = ensureActiveAttemptUniqueIndex;
AiAssessmentAttempt.isMatchingUniquePartialIndex = isMatchingUniquePartialIndex;

module.exports = AiAssessmentAttempt;
