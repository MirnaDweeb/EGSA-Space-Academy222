const mongoose = require('mongoose');
const { getAdminConn } = require('../../../config/database');

const AiGenerationLogSchema = new mongoose.Schema(
  {
    operation: {
      type: String,
      enum: ['QUESTION_GENERATION', 'ANSWER_GRADING', 'RECOMMENDATION_EXPLANATION', 'BLUEPRINT_DRAFT'],
      required: true,
      index: true,
    },
    courseId: { type: mongoose.Schema.Types.ObjectId, default: null, index: true },
    attemptId: { type: mongoose.Schema.Types.ObjectId, default: null },
    provider: { type: String, required: true },
    model: { type: String, default: '' },
    promptVersion: { type: String, default: '' },
    status: {
      type: String,
      enum: ['SUCCESS', 'VALIDATION_RETRY', 'FAILED'],
      required: true,
      index: true,
    },
    attemptCount: { type: Number, default: 1, min: 1 },
    latencyMs: { type: Number, default: null },
    tokenUsage: {
      promptTokens: { type: Number, default: 0 },
      outputTokens: { type: Number, default: 0 },
      totalTokens: { type: Number, default: 0 },
    },
    errorCode: { type: String, default: '' },
    errorMessage: { type: String, default: '', maxlength: 1000 },
  },
  { timestamps: true }
);

AiGenerationLogSchema.index({ createdAt: -1 });

const conn = getAdminConn();
module.exports =
  conn.models.AiGenerationLog ||
  conn.model('AiGenerationLog', AiGenerationLogSchema);
