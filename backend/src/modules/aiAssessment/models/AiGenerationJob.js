const mongoose = require('mongoose');
const { getStudentConn } = require('../../../config/database');

const AiGenerationJobSchema = new mongoose.Schema(
  {
    jobId: {
      type: String,
      required: true,
      unique: true,
      trim: true,
    },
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
    snapshotId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'AiAssessmentBlueprintSnapshot',
      default: null,
    },
    snapshotVersion: {
      type: Number,
      default: null,
    },
    student: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Student',
      default: null,
      index: true,
    },
    attemptId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'AiAssessmentAttempt',
      default: null,
    },
    generationMode: {
      type: String,
      enum: ['POOL', 'PER_ATTEMPT'],
      default: 'POOL',
    },
    retake: {
      type: Boolean,
      default: false,
    },
    attemptSeed: {
      type: Number,
      default: null,
    },
    trigger: {
      type: String,
      enum: ['ADMIN', 'AUTO_REPLENISHMENT', 'REPLACEMENT', 'STUDENT_ATTEMPT'],
      default: 'ADMIN',
      index: true,
    },
    status: {
      type: String,
      enum: ['QUEUED', 'GENERATING', 'READY', 'COMPLETED', 'PARTIAL', 'FAILED', 'TIMEOUT', 'CANCELLED'],
      default: 'QUEUED',
      index: true,
    },
    provider: { type: String, default: 'ollama' },
    model: { type: String, default: 'qwen2.5:3b' },
    targetCount: { type: Number, default: 0, min: 0 },
    generatedCount: { type: Number, default: 0, min: 0 },
    acceptedCount: { type: Number, default: 0, min: 0 },
    rejectedCount: { type: Number, default: 0, min: 0 },
    duplicateCount: { type: Number, default: 0, min: 0 },
    attemptsCount: { type: Number, default: 0, min: 0 },
    maxAttempts: { type: Number, default: 0, min: 0 },
    generationErrors: { type: [{ type: String, trim: true }], default: [] },
    errorCode: { type: String, trim: true, default: '' },
    lastError: { type: String, trim: true, default: '' },
    cancelRequested: { type: Boolean, default: false },
    cancelledAt: { type: Date, default: null },
    durationMs: { type: Number, default: 0, min: 0 },
    triggeredByAdminId: { type: mongoose.Schema.Types.ObjectId, default: null },
    queuedAt: { type: Date, default: Date.now },
    startedAt: { type: Date, default: null },
    completedAt: { type: Date, default: null },
  },
  { timestamps: true }
);

AiGenerationJobSchema.index({ course: 1, createdAt: -1 });
AiGenerationJobSchema.index({ course: 1, status: 1, updatedAt: -1 });
AiGenerationJobSchema.index({ student: 1, course: 1, createdAt: -1 });
AiGenerationJobSchema.index(
  { student: 1, course: 1 },
  {
    name: 'uniq_active_student_generation_job',
    unique: true,
    partialFilterExpression: {
      trigger: 'STUDENT_ATTEMPT',
      status: { $in: ['QUEUED', 'GENERATING'] },
    },
  }
);

const conn = getStudentConn();
module.exports =
  conn.models.AiGenerationJob ||
  conn.model('AiGenerationJob', AiGenerationJobSchema);
