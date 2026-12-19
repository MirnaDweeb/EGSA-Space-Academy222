const mongoose = require('mongoose');
const { getStudentConn } = require('../../../config/database');

const RubricSchema = new mongoose.Schema(
  {
    criterion: { type: String, required: true, trim: true },
    maxPoints: { type: Number, required: true, min: 1, max: 20 },
    guidance: { type: String, trim: true, default: '' },
  },
  { _id: false }
);

const CompetencyDistributionItemSchema = new mongoose.Schema(
  {
    competencyKey: { type: String, required: true, trim: true },
    count: { type: Number, required: true, min: 0, max: 25 },
  },
  { _id: false }
);

const PoolGenerationSchema = new mongoose.Schema(
  {
    jobId: { type: String, trim: true, default: '' },
    status: {
      type: String,
      enum: ['IDLE', 'QUEUED', 'GENERATING', 'READY', 'FAILED'],
      default: 'IDLE',
    },
    trigger: {
      type: String,
      enum: ['ADMIN', 'AUTO_REPLENISHMENT', 'AUTO_DIVERSITY_EXPANSION', null],
      default: null,
    },
    targetPoolSize: { type: Number, default: 0, min: 0 },
    poolMultiplier: { type: Number, default: 2, min: 1, max: 6 },
    totalGenerated: { type: Number, default: 0, min: 0 },
    acceptedCount: { type: Number, default: 0, min: 0 },
    draftCount: { type: Number, default: 0, min: 0 },
    verifiedCount: { type: Number, default: 0, min: 0 },
    rejectedCount: { type: Number, default: 0, min: 0 },
    duplicateCount: { type: Number, default: 0, min: 0 },
    attemptsCount: { type: Number, default: 0, min: 0 },
    maxAttempts: { type: Number, default: 0, min: 0 },
    generationErrors: { type: [{ type: String, trim: true }], default: [] },
    lastError: { type: String, trim: true, default: '' },
    startedAt: { type: Date, default: null },
    completedAt: { type: Date, default: null },
    updatedAt: { type: Date, default: null },
    triggeredByAdminId: { type: mongoose.Schema.Types.ObjectId, default: null },
  },
  { _id: false }
);

const AiAssessmentBlueprintSchema = new mongoose.Schema(
  {
    course: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Course',
      required: true,
      unique: true,
      index: true,
    },
    competencyProfile: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'CourseCompetencyProfile',
      required: true,
    },
    version: { type: Number, default: 1, min: 1 },
    assessmentTopic: { type: String, trim: true, maxlength: 200, default: '' },
    subtopics: { type: [{ type: String, trim: true, maxlength: 200 }], default: [] },
    purpose: { type: String, trim: true, maxlength: 1000, default: '' },
    instructions: { type: String, trim: true, maxlength: 2000, default: '' },
    targetDifficulty: {
      type: String,
      enum: ['Beginner', 'Intermediate', 'Advanced', ''],
      default: '',
    },
    questionCount: { type: Number, default: 10, min: 5, max: 25 },
    timeLimitMinutes: { type: Number, default: 15, min: 5, max: 120 },
    lowPoolThreshold: { type: Number, default: null, min: 0 },

    typeDistribution: {
      mcq: { type: Number, default: 10, min: 0 },
      multiSelect: { type: Number, default: 0, min: 0 },
      trueFalse: { type: Number, default: 0, min: 0 },
      shortAnswer: { type: Number, default: 0, min: 0 },
    },
    difficultyDistribution: {
      easy: { type: Number, default: 4, min: 0 },
      medium: { type: Number, default: 4, min: 0 },
      hard: { type: Number, default: 2, min: 0 },
    },
    competencyDistribution: {
      type: [CompetencyDistributionItemSchema],
      default: [],
    },

    // Fixed per course across all students (never altered per student by AI)
    passingThreshold: { type: Number, default: 70, min: 1, max: 100 },
    readinessBands: {
      stronglyPreparedMin: { type: Number, default: 85, min: 1, max: 100 },
      preparedMin: { type: Number, default: 70, min: 1, max: 100 },
      needsImprovementMin: { type: Number, default: 50, min: 1, max: 100 },
    },

    shortAnswerRubrics: { type: [RubricSchema], default: [] },
    poolGeneration: {
      type: PoolGenerationSchema,
      default: () => ({ status: 'IDLE' }),
    },
    isActive: { type: Boolean, default: true, index: true },
    updatedByAdminId: { type: mongoose.Schema.Types.ObjectId, default: null },
  },
  { timestamps: true }
);

AiAssessmentBlueprintSchema.pre('validate', function validateDistributions(next) {
  const td = this.typeDistribution || {};
  const dd = this.difficultyDistribution || {};
  const typeSum = (td.mcq || 0) + (td.multiSelect || 0) + (td.trueFalse || 0) + (td.shortAnswer || 0);
  const diffSum = (dd.easy || 0) + (dd.medium || 0) + (dd.hard || 0);

  if (typeSum !== this.questionCount) {
    return next(new Error(`typeDistribution sum (${typeSum}) must equal questionCount (${this.questionCount}).`));
  }
  if (diffSum !== this.questionCount) {
    return next(new Error(`difficultyDistribution sum (${diffSum}) must equal questionCount (${this.questionCount}).`));
  }
  if (Array.isArray(this.competencyDistribution) && this.competencyDistribution.length > 0) {
    const seenKeys = new Set();
    let compSum = 0;
    for (const item of this.competencyDistribution) {
      const k = String(item?.competencyKey || '').trim();
      if (!k) {
        return next(new Error('competencyDistribution entries must specify a non-empty competencyKey.'));
      }
      if (seenKeys.has(k)) {
        return next(new Error(`Duplicate competencyKey "${k}" in competencyDistribution.`));
      }
      seenKeys.add(k);
      compSum += Number(item.count || 0);
    }
    if (compSum !== this.questionCount) {
      return next(new Error(`competencyDistribution sum (${compSum}) must equal questionCount (${this.questionCount}).`));
    }
  }
  const bands = this.readinessBands || {};
  if (
    bands.stronglyPreparedMin <= bands.preparedMin ||
    bands.preparedMin <= bands.needsImprovementMin
  ) {
    return next(new Error('readinessBands thresholds must satisfy stronglyPreparedMin > preparedMin > needsImprovementMin.'));
  }
  next();
});

const conn = getStudentConn();
module.exports =
  conn.models.AiAssessmentBlueprint ||
  conn.model('AiAssessmentBlueprint', AiAssessmentBlueprintSchema);
