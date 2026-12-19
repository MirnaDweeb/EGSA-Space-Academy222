const mongoose = require('mongoose');
const { getStudentConn } = require('../../../config/database');

const QUESTION_STATUS = Object.freeze({
  DRAFT_AUTO: 'DRAFT_AUTO',
  ADMIN_VERIFIED: 'ADMIN_VERIFIED',
  // Legacy statuses kept for non-destructive backward compatibility
  DRAFT_AI: 'DRAFT_AI',
  APPROVED: 'APPROVED',
  REJECTED: 'REJECTED',
  ARCHIVED: 'ARCHIVED',
});

const DRAFT_QUESTION_STATUSES = Object.freeze([QUESTION_STATUS.DRAFT_AUTO, QUESTION_STATUS.DRAFT_AI]);
const VERIFIED_QUESTION_STATUSES = Object.freeze([QUESTION_STATUS.ADMIN_VERIFIED, QUESTION_STATUS.APPROVED]);
const ACTIVE_POOL_STATUSES = Object.freeze([
  QUESTION_STATUS.DRAFT_AUTO,
  QUESTION_STATUS.DRAFT_AI,
  QUESTION_STATUS.ADMIN_VERIFIED,
  QUESTION_STATUS.APPROVED,
]);

const AiAssessmentQuestionSchema = new mongoose.Schema(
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
    blueprintVersion: {
      type: Number,
      required: true,
      min: 1,
    },
    replacedFromQuestionId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'AiAssessmentQuestion',
      default: null,
    },

    competencyKey: { type: String, required: true, trim: true },
    competencyName: { type: String, required: true, trim: true },
    learningObjective: { type: String, trim: true, default: '' },
    topic: { type: String, required: true, trim: true },
    subtopic: { type: String, trim: true, default: '' },

    type: {
      type: String,
      enum: ['MCQ', 'MULTI_SELECT', 'TRUE_FALSE', 'SHORT_ANSWER'],
      required: true,
    },
    difficulty: {
      type: String,
      enum: ['Easy', 'Medium', 'Hard'],
      required: true,
    },

    prompt: { type: String, required: true, trim: true },
    normalizedPromptHash: { type: String, required: true, trim: true },
    promptBigrams: { type: [String], default: [] },
    options: { type: [{ type: String, trim: true }], default: [] },
    maxPoints: { type: Number, required: true, min: 1, default: 1 },

    // Protected answer & rubric fields (never exposed to students before submission)
    correctOptionIndex: { type: Number, default: null },
    correctOptionIndices: { type: [{ type: Number }], default: [] },
    correctBoolean: { type: Boolean, default: null },
    explanation: { type: String, trim: true, default: '' },
    gradingRubric: { type: String, trim: true, default: '' },
    expectedKeyPoints: { type: [{ type: String, trim: true }], default: [] },

    // Soft lifecycle (never hard-deleted; retain audit history)
    // Newly generated questions MUST enter as DRAFT_AUTO; only ADMIN_VERIFIED (or legacy APPROVED)
    // questions are eligible for student snapshots.
    status: {
      type: String,
      enum: ['DRAFT_AUTO', 'ADMIN_VERIFIED', 'DRAFT_AI', 'APPROVED', 'REJECTED', 'ARCHIVED'],
      default: 'DRAFT_AUTO',
      index: true,
    },
    origin: {
      type: String,
      enum: ['AI_GENERATED', 'ADMIN_CREATED', 'AI_REPLACEMENT'],
      default: 'AI_GENERATED',
    },
    isManuallyEdited: { type: Boolean, default: false },
    lastEditedFields: { type: [{ type: String, trim: true }], default: [] },
    qualityValidation: {
      passed: { type: Boolean, default: false },
      warnings: { type: [{ type: String, trim: true }], default: [] },
      checkedAt: { type: Date, default: null },
    },

    usageCount: { type: Number, default: 0, min: 0 },
    lastAssignedAt: { type: Date, default: null },

    createdByAdminId: { type: mongoose.Schema.Types.ObjectId, default: null },
    editedByAdminId: { type: mongoose.Schema.Types.ObjectId, default: null },
    editedAt: { type: Date, default: null },
    approvedByAdminId: { type: mongoose.Schema.Types.ObjectId, default: null },
    approvedAt: { type: Date, default: null },
    rejectedByAdminId: { type: mongoose.Schema.Types.ObjectId, default: null },
    rejectedAt: { type: Date, default: null },
    statusReason: { type: String, trim: true, default: '' },
  },
  { timestamps: true }
);

AiAssessmentQuestionSchema.index({
  course: 1,
  status: 1,
  competencyKey: 1,
  difficulty: 1,
  type: 1,
});

// Supported on MongoDB 8.2.6+: preserves existing partial unique index definition non-destructively
// while adding a compound lookup index covering DRAFT_AUTO and ADMIN_VERIFIED statuses.
AiAssessmentQuestionSchema.index(
  { course: 1, normalizedPromptHash: 1 },
  {
    unique: true,
    partialFilterExpression: { status: { $in: ['DRAFT_AI', 'APPROVED'] } },
  }
);
AiAssessmentQuestionSchema.index({ course: 1, status: 1, normalizedPromptHash: 1 });

AiAssessmentQuestionSchema.pre('validate', function validateQuestionIntegrity(next) {
  if (this.status === 'REJECTED' || this.status === 'ARCHIVED') {
    return next();
  }

  const options = Array.isArray(this.options)
    ? this.options.map((o) => String(o || '').trim()).filter(Boolean)
    : [];

  if (this.type === 'MCQ') {
    if (options.length !== 4) {
      return next(new Error('MCQ questions must have exactly 4 non-empty options.'));
    }
    const distinctOptions = new Set(options.map((o) => o.toLowerCase()));
    if (distinctOptions.size !== 4) {
      return next(new Error('MCQ options must all be distinct.'));
    }
    if (!Number.isInteger(this.correctOptionIndex) || this.correctOptionIndex < 0 || this.correctOptionIndex > 3) {
      return next(new Error('MCQ questions require an integer correctOptionIndex between 0 and 3.'));
    }
  } else if (this.type === 'MULTI_SELECT') {
    if (options.length < 3 || options.length > 6) {
      return next(new Error('MULTI_SELECT questions must have between 3 and 6 non-empty options.'));
    }
    const distinctOptions = new Set(options.map((o) => o.toLowerCase()));
    if (distinctOptions.size !== options.length) {
      return next(new Error('MULTI_SELECT options must all be distinct.'));
    }
    const indices = Array.isArray(this.correctOptionIndices) ? [...new Set(this.correctOptionIndices)] : [];
    if (
      indices.length === 0 ||
      indices.some((i) => !Number.isInteger(i) || i < 0 || i >= options.length)
    ) {
      return next(new Error('MULTI_SELECT questions require valid non-empty correctOptionIndices within option bounds.'));
    }
  } else if (this.type === 'TRUE_FALSE') {
    if (typeof this.correctBoolean !== 'boolean') {
      return next(new Error('TRUE_FALSE questions require a boolean correctBoolean value.'));
    }
  } else if (this.type === 'SHORT_ANSWER') {
    const rubric = String(this.gradingRubric || '').trim();
    const keyPoints = Array.isArray(this.expectedKeyPoints)
      ? this.expectedKeyPoints.map((k) => String(k || '').trim()).filter(Boolean)
      : [];
    if (rubric.length < 10 || keyPoints.length === 0) {
      return next(new Error('SHORT_ANSWER questions require gradingRubric and non-empty expectedKeyPoints.'));
    }
  }

  if (this.status === 'APPROVED' || this.status === 'ADMIN_VERIFIED') {
    if (!this.approvedByAdminId) {
      return next(new Error(`approvedByAdminId is required when setting question status to ${this.status}.`));
    }
    if (String(this.explanation || '').trim().length < 10) {
      return next(new Error('An educational explanation (at least 10 characters) is required before approving a question.'));
    }
  }

  next();
});

const conn = getStudentConn();
const AiAssessmentQuestion =
  conn.models.AiAssessmentQuestion ||
  conn.model('AiAssessmentQuestion', AiAssessmentQuestionSchema);

AiAssessmentQuestion.QUESTION_STATUS = QUESTION_STATUS;
AiAssessmentQuestion.DRAFT_QUESTION_STATUSES = DRAFT_QUESTION_STATUSES;
AiAssessmentQuestion.VERIFIED_QUESTION_STATUSES = VERIFIED_QUESTION_STATUSES;
AiAssessmentQuestion.ACTIVE_POOL_STATUSES = ACTIVE_POOL_STATUSES;

module.exports = AiAssessmentQuestion;
