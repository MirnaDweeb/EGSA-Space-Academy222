const mongoose = require('mongoose');
const { getStudentConn } = require('../../../config/database');

const SnapshotQuestionSchema = new mongoose.Schema(
  {
    sourceQuestionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'AiAssessmentQuestion',
      required: true,
    },
    type: {
      type: String,
      enum: ['MCQ', 'MULTI_SELECT', 'TRUE_FALSE', 'SHORT_ANSWER'],
      required: true,
    },
    competencyKey: { type: String, required: true, trim: true },
    competencyName: { type: String, required: true, trim: true },
    topic: { type: String, required: true, trim: true },
    difficulty: { type: String, enum: ['Easy', 'Medium', 'Hard'], required: true },
    prompt: { type: String, required: true, trim: true },
    options: { type: [{ type: String, trim: true }], default: [] },
    maxPoints: { type: Number, required: true, min: 1 },

    // Frozen answer keys & explanations (protected from pre-submit student responses)
    correctOptionIndex: { type: Number, default: null },
    correctOptionIndices: { type: [{ type: Number }], default: [] },
    correctBoolean: { type: Boolean, default: null },
    explanation: { type: String, trim: true, default: '' },
    gradingRubric: { type: String, trim: true, default: '' },
    expectedKeyPoints: { type: [{ type: String, trim: true }], default: [] },
  },
  { _id: false }
);

const AiAssessmentBlueprintSnapshotSchema = new mongoose.Schema(
  {
    course: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Course',
      required: true,
      index: true,
    },
    blueprintId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'AiAssessmentBlueprint',
      required: true,
    },
    version: {
      type: Number,
      required: true,
      min: 1,
    },
    isLatestApproved: {
      type: Boolean,
      default: false,
      index: true,
    },
    // STAGING snapshots are never student-available; only ACTIVE snapshots may serve assessments.
    publicationStatus: {
      type: String,
      enum: ['STAGING', 'ACTIVE', 'SUPERSEDED'],
      default: 'STAGING',
    },
    generationMode: {
      type: String,
      enum: ['POOL', 'PER_ATTEMPT'],
      default: 'POOL',
    },

    profileSnapshot: {
      requiredCompetencies: { type: [mongoose.Schema.Types.Mixed], default: [] },
      learningObjectives: { type: [{ type: String, trim: true }], default: [] },
      topicsCovered: { type: [{ type: String, trim: true }], default: [] },
      topicConfigs: { type: [mongoose.Schema.Types.Mixed], default: [] },
      prerequisiteCourses: { type: [mongoose.Schema.Types.Mixed], default: [] },
    },

    blueprintSnapshot: {
      assessmentTopic: { type: String, trim: true, default: '' },
      subtopics: { type: [{ type: String, trim: true }], default: [] },
      purpose: { type: String, trim: true, default: '' },
      instructions: { type: String, trim: true, default: '' },
      targetDifficulty: { type: String, trim: true, default: '' },
      questionCount: { type: Number, required: true, min: 5, max: 25 },
      timeLimitMinutes: { type: Number, required: true, min: 5, max: 120 },
      typeDistribution: {
        mcq: { type: Number, default: 0, min: 0 },
        multiSelect: { type: Number, default: 0, min: 0 },
        trueFalse: { type: Number, default: 0, min: 0 },
        shortAnswer: { type: Number, default: 0, min: 0 },
      },
      difficultyDistribution: {
        easy: { type: Number, default: 0, min: 0 },
        medium: { type: Number, default: 0, min: 0 },
        hard: { type: Number, default: 0, min: 0 },
      },
      competencyDistribution: {
        type: [
          {
            _id: false,
            competencyKey: { type: String, required: true, trim: true },
            count: { type: Number, required: true, min: 0 },
          },
        ],
        default: [],
      },
      passingThreshold: { type: Number, required: true, min: 1, max: 100 },
      readinessBands: {
        stronglyPreparedMin: { type: Number, required: true },
        preparedMin: { type: Number, required: true },
        needsImprovementMin: { type: Number, required: true },
      },
    },

    approvedQuestions: { type: [SnapshotQuestionSchema], default: [] },
    approvedQuestionIds: {
      type: [{ type: mongoose.Schema.Types.ObjectId, ref: 'AiAssessmentQuestion' }],
      default: [],
    },

    approvedByAdminId: { type: mongoose.Schema.Types.ObjectId, required: true },
    approvedAt: { type: Date, required: true },
    reviewNotes: { type: String, trim: true, default: '' },
  },
  { timestamps: true }
);

AiAssessmentBlueprintSnapshotSchema.index({ course: 1, version: 1 }, { unique: true });
AiAssessmentBlueprintSnapshotSchema.index({ course: 1, isLatestApproved: 1, publicationStatus: 1 });

AiAssessmentBlueprintSnapshotSchema.pre('validate', function validateSnapshotState(next) {
  if (this.publicationStatus === 'STAGING' && this.isLatestApproved === true) {
    return next(new Error('A STAGING snapshot cannot be marked isLatestApproved.'));
  }
  if (this.publicationStatus === 'ACTIVE') {
    if (
      this.generationMode !== 'PER_ATTEMPT' &&
      (!Array.isArray(this.approvedQuestions) || this.approvedQuestions.length === 0)
    ) {
      return next(new Error('An ACTIVE blueprint snapshot requires at least one approved question.'));
    }
    if (!this.approvedByAdminId || !this.approvedAt) {
      return next(new Error('An ACTIVE blueprint snapshot requires approvedByAdminId and approvedAt.'));
    }
  }
  next();
});

// Protect immutable snapshot payloads once persisted (only publication lifecycle flags may transition).
AiAssessmentBlueprintSnapshotSchema.pre('save', function enforceSnapshotImmutability(next) {
  if (!this.isNew) {
    const immutablePaths = [
      'course',
      'blueprintId',
      'version',
      'generationMode',
      'profileSnapshot',
      'blueprintSnapshot',
      'approvedQuestions',
      'approvedQuestionIds',
      'approvedByAdminId',
      'approvedAt',
    ];
    for (const p of immutablePaths) {
      if (this.isModified(p)) {
        return next(new Error(`Immutable snapshot field "${p}" cannot be modified after creation.`));
      }
    }
  }
  next();
});

AiAssessmentBlueprintSnapshotSchema.statics.findLatestActiveForCourse = function findLatestActiveForCourse(courseId) {
  return this.findOne({
    course: courseId,
    isLatestApproved: true,
    publicationStatus: 'ACTIVE',
  }).sort({ version: -1 });
};

const conn = getStudentConn();
module.exports =
  conn.models.AiAssessmentBlueprintSnapshot ||
  conn.model('AiAssessmentBlueprintSnapshot', AiAssessmentBlueprintSnapshotSchema);
