const mongoose = require('mongoose');
const { getStudentConn } = require('../../../config/database');

const TopicConfigSchema = new mongoose.Schema(
  {
    topicName: { type: String, required: true, trim: true, maxlength: 200 },
    learningObjectives: [{ type: String, trim: true, maxlength: 500 }],
    competencyKeys: [{ type: String, trim: true, maxlength: 100 }],
  },
  { _id: false }
);

const CompetencyItemSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, trim: true },
    name: { type: String, required: true, trim: true },
    description: { type: String, trim: true, default: '' },
    weight: { type: Number, default: 1, min: 0.1, max: 10 },
    minimumMastery: { type: Number, default: 60, min: 0, max: 100 },
  },
  { _id: false }
);

const PrerequisiteEdgeSchema = new mongoose.Schema(
  {
    course: { type: mongoose.Schema.Types.ObjectId, ref: 'Course', required: true },
    relationType: {
      type: String,
      enum: ['RECOMMENDED', 'FOUNDATIONAL'],
      default: 'RECOMMENDED',
    },
    coversCompetencies: [{ type: String, trim: true }],
    rationale: { type: String, trim: true, default: '' },
    source: {
      type: String,
      enum: ['CATALOG', 'ADMIN_VERIFIED', 'AUTO_INFERRED_NEEDS_REVIEW'],
      default: 'CATALOG',
    },
  },
  { _id: false }
);

const CourseCompetencyProfileSchema = new mongoose.Schema(
  {
    course: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Course',
      required: true,
      unique: true,
      index: true,
    },
    levelTier: { type: Number, enum: [1, 2, 3, 4], required: true },
    category: { type: String, required: true, trim: true },
    division: { type: String, enum: ['PRE_UNIVERSITY', 'UNIVERSITY'], default: 'UNIVERSITY' },

    requiredCompetencies: { type: [CompetencyItemSchema], default: [] },
    learningObjectives: [{ type: String, trim: true }],
    topicsCovered: [{ type: String, trim: true }],
    topicConfigs: { type: [TopicConfigSchema], default: [] },
    prerequisiteCourses: { type: [PrerequisiteEdgeSchema], default: [] },

    needsAdminReview: { type: Boolean, default: true, index: true },
    reviewReasons: [{ type: String, trim: true }],

    blueprintStatus: {
      type: String,
      enum: ['DRAFT_AUTO', 'ADMIN_VERIFIED'],
      default: 'DRAFT_AUTO',
      index: true,
    },
    approvalChecklist: {
      competenciesReviewed: { type: Boolean, default: false },
      learningObjectivesReviewed: { type: Boolean, default: false },
      questionBlueprintReviewed: { type: Boolean, default: false },
      prerequisitesReviewed: { type: Boolean, default: false },
    },
    approvedByAdminId: { type: mongoose.Schema.Types.ObjectId, default: null },
    approvedAt: { type: Date, default: null },
    reviewNotes: { type: String, trim: true, default: '' },
    isPilotEnabled: { type: Boolean, default: false, index: true },
  },
  { timestamps: true }
);

// Enforce Condition 2: ADMIN_VERIFIED requires explicit review of all 4 dimensions and non-empty verified metadata.
CourseCompetencyProfileSchema.pre('validate', function enforceReviewBeforeApproval(next) {
  if (this.blueprintStatus === 'ADMIN_VERIFIED') {
    const c = this.approvalChecklist || {};
    const allChecked =
      c.competenciesReviewed === true &&
      c.learningObjectivesReviewed === true &&
      c.questionBlueprintReviewed === true &&
      c.prerequisitesReviewed === true;
    if (!allChecked) {
      return next(
        new Error(
          'Cannot mark profile ADMIN_VERIFIED until competencies, learning objectives, question blueprint, and prerequisites are all reviewed.'
        )
      );
    }
    if (!this.approvedByAdminId) {
      return next(new Error('approvedByAdminId is required when setting blueprintStatus to ADMIN_VERIFIED.'));
    }
    if (!Array.isArray(this.requiredCompetencies) || this.requiredCompetencies.length === 0) {
      return next(new Error('At least one verified requiredCompetency is required for ADMIN_VERIFIED status.'));
    }
    if (!Array.isArray(this.learningObjectives) || this.learningObjectives.length === 0) {
      return next(new Error('At least one verified learningObjective is required for ADMIN_VERIFIED status.'));
    }
  }
  next();
});

const conn = getStudentConn();
module.exports =
  conn.models.CourseCompetencyProfile ||
  conn.model('CourseCompetencyProfile', CourseCompetencyProfileSchema);
