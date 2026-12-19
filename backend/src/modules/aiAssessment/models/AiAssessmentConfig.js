const mongoose = require('mongoose');
const { getAdminConn } = require('../../../config/database');

const AiAssessmentConfigSchema = new mongoose.Schema(
  {
    configKey: { type: String, default: 'GLOBAL_DEFAULT', unique: true },
    defaultQuestionCount: { type: Number, default: 10, min: 5, max: 25 },
    defaultTimeLimitMinutes: { type: Number, default: 15, min: 5, max: 120 },
    defaultPassingThreshold: { type: Number, default: 70, min: 1, max: 100 },
    readinessBands: {
      stronglyPreparedMin: { type: Number, default: 85, min: 1, max: 100 },
      preparedMin: { type: Number, default: 70, min: 1, max: 100 },
      needsImprovementMin: { type: Number, default: 50, min: 1, max: 100 },
    },
    enabledQuestionTypes: {
      type: [String],
      enum: ['MCQ', 'MULTI_SELECT', 'TRUE_FALSE', 'SHORT_ANSWER'],
      default: ['MCQ', 'MULTI_SELECT', 'TRUE_FALSE'],
    },
    recommendationRules: {
      maxRecommendations: { type: Number, default: 4, min: 1, max: 8 },
      preferNearestPrerequisite: { type: Boolean, default: true },
      excludeAlreadyEnrolledOrCompleted: { type: Boolean, default: true },
    },
    rateLimitPerHour: { type: Number, default: 10, min: 1, max: 100 },
    updatedByAdminId: { type: mongoose.Schema.Types.ObjectId, default: null },
  },
  { timestamps: true }
);

const conn = getAdminConn();
module.exports =
  conn.models.AiAssessmentConfig ||
  conn.model('AiAssessmentConfig', AiAssessmentConfigSchema);
