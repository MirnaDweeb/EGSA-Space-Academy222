const { body, param, query } = require('express-validator');

const courseIdParamValidator = [
  param('courseId').isMongoId().withMessage('A valid courseId is required.'),
];

const attemptIdParamValidator = [
  param('attemptId').isMongoId().withMessage('A valid attemptId is required.'),
];

const jobIdParamValidator = [
  param('jobId')
    .isString()
    .trim()
    .isLength({ min: 8, max: 100 })
    .matches(/^[a-zA-Z0-9-]+$/)
    .withMessage('A valid jobId is required.'),
];

const startAssessmentValidator = [
  body('courseId').isMongoId().withMessage('A valid courseId is required.'),
  body('retake').optional().isBoolean().withMessage('retake must be a boolean.'),
];

const submitAssessmentValidator = [
  param('attemptId').isMongoId().withMessage('A valid attemptId is required.'),
  body('answers').isArray({ min: 1, max: 50 }).withMessage('answers must be a non-empty array.'),
  body('answers.*.questionId').isString().trim().notEmpty().withMessage('Each answer requires a questionId.'),
  body('answers.*.selectedIndex')
    .optional({ nullable: true })
    .isInt({ min: 0, max: 10 })
    .withMessage('selectedIndex must be a non-negative integer.'),
  body('answers.*.selectedIndices')
    .optional({ nullable: true })
    .isArray({ max: 10 })
    .withMessage('selectedIndices must be an array.'),
  body('answers.*.selectedIndices.*')
    .optional()
    .isInt({ min: 0, max: 10 })
    .withMessage('Each selectedIndices item must be a non-negative integer.'),
  body('answers.*.booleanAnswer')
    .optional({ nullable: true })
    .isBoolean()
    .withMessage('booleanAnswer must be a boolean.'),
  body('answers.*.textAnswer')
    .optional({ nullable: true })
    .isString()
    .isLength({ max: 2000 })
    .withMessage('textAnswer must not exceed 2000 characters.'),
];

const historyQueryValidator = [
  query('courseId').optional().isMongoId().withMessage('courseId must be a valid Mongo ID.'),
];

const saveDraftAnswersValidator = [
  param('attemptId').isMongoId().withMessage('A valid attemptId is required.'),
  body('expectedRevision')
    .isInt({ min: 0 })
    .withMessage('expectedRevision must be a non-negative integer.'),
  body('answers').isArray({ min: 1, max: 50 }).withMessage('answers must be a non-empty array.'),
  body('answers.*.questionId').isString().trim().notEmpty().withMessage('Each answer requires a questionId.'),
  body('answers.*.selectedIndex')
    .optional({ nullable: true })
    .isInt({ min: 0, max: 10 })
    .withMessage('selectedIndex must be a non-negative integer.'),
  body('answers.*.selectedIndices')
    .optional({ nullable: true })
    .isArray({ max: 10 })
    .withMessage('selectedIndices must be an array.'),
  body('answers.*.selectedIndices.*')
    .optional()
    .isInt({ min: 0, max: 10 })
    .withMessage('Each selectedIndices item must be a non-negative integer.'),
  body('answers.*.booleanAnswer')
    .optional({ nullable: true })
    .isBoolean()
    .withMessage('booleanAnswer must be a boolean.'),
  body('answers.*.textAnswer')
    .optional({ nullable: true })
    .isString()
    .isLength({ max: 2000 })
    .withMessage('textAnswer must not exceed 2000 characters.'),
];

const adminDraftBlueprintValidator = [
  param('courseId').isMongoId().withMessage('A valid courseId is required.'),
  body('profile').optional().isObject().withMessage('profile must be an object.'),
  body('profile.requiredCompetencies').optional().isArray({ min: 1, max: 20 }),
  body('profile.requiredCompetencies.*.key').optional().isString().trim().notEmpty(),
  body('profile.requiredCompetencies.*.name').optional().isString().trim().notEmpty(),
  body('profile.learningObjectives').optional().isArray({ min: 1, max: 25 }),
  body('profile.topicsCovered').optional().isArray({ max: 30 }),
  body('profile.topicConfigs').optional().isArray({ max: 20 }),
  body('profile.topicConfigs.*.topicName').optional().isString().trim().notEmpty(),
  body('profile.topicConfigs.*.learningObjectives').optional().isArray({ min: 1, max: 25 }),
  body('profile.topicConfigs.*.competencyKeys').optional().isArray({ max: 20 }),
  body('profile.prerequisiteCourses').optional().isArray({ max: 15 }),
  body('profile.prerequisiteCourses.*.course').optional().isMongoId(),
  body('profile.prerequisiteCourses.*.relationType').optional().isIn(['RECOMMENDED', 'FOUNDATIONAL']),
  body('blueprint').optional().isObject().withMessage('blueprint must be an object.'),
  body('blueprint.assessmentTopic').optional().isString().trim().isLength({ max: 200 }),
  body('blueprint.subtopics').optional().isArray({ max: 20 }),
  body('blueprint.subtopics.*').optional().isString().trim().isLength({ max: 200 }),
  body('blueprint.lowPoolThreshold').optional({ nullable: true }).isInt({ min: 0, max: 500 }),
  body('blueprint.purpose').optional().isString().trim().isLength({ max: 1000 }),
  body('blueprint.instructions').optional().isString().trim().isLength({ max: 2000 }),
  body('blueprint.targetDifficulty').optional().isIn(['Beginner', 'Intermediate', 'Advanced', '']),
  body('blueprint.targetPoolMultiplier').optional().isFloat({ min: 1, max: 6 }),
  body('blueprint.competencyDistribution').optional().isArray({ max: 20 }),
  body('blueprint.competencyDistribution.*.competencyKey').optional().isString().trim().notEmpty(),
  body('blueprint.competencyDistribution.*.count').optional().isInt({ min: 0, max: 25 }),
  body('blueprint.questionCount').optional().isInt({ min: 5, max: 25 }),
  body('blueprint.timeLimitMinutes').optional().isInt({ min: 5, max: 120 }),
  body('blueprint.passingThreshold').optional().isInt({ min: 1, max: 100 }),
  body('blueprint.typeDistribution').optional().isObject(),
  body('blueprint.difficultyDistribution').optional().isObject(),
  body('blueprint.readinessBands').optional().isObject(),
];

const adminApproveBlueprintValidator = [
  param('courseId').isMongoId().withMessage('A valid courseId is required.'),
  body('approvalChecklist').isObject().withMessage('approvalChecklist is required.'),
  body('approvalChecklist.competenciesReviewed')
    .isBoolean({ strict: true })
    .custom((v) => v === true)
    .withMessage('competenciesReviewed must be explicitly confirmed as true.'),
  body('approvalChecklist.learningObjectivesReviewed')
    .isBoolean({ strict: true })
    .custom((v) => v === true)
    .withMessage('learningObjectivesReviewed must be explicitly confirmed as true.'),
  body('approvalChecklist.questionBlueprintReviewed')
    .isBoolean({ strict: true })
    .custom((v) => v === true)
    .withMessage('questionBlueprintReviewed must be explicitly confirmed as true.'),
  body('approvalChecklist.prerequisitesReviewed')
    .isBoolean({ strict: true })
    .custom((v) => v === true)
    .withMessage('prerequisitesReviewed must be explicitly confirmed as true.'),
  body('reviewNotes').optional().isString().trim().isLength({ max: 1000 }),
];

const adminConfigUpdateValidator = [
  body('defaultQuestionCount').optional().isInt({ min: 5, max: 25 }),
  body('defaultTimeLimitMinutes').optional().isInt({ min: 5, max: 120 }),
  body('defaultPassingThreshold').optional().isInt({ min: 1, max: 100 }),
  body('rateLimitPerHour').optional().isInt({ min: 1, max: 100 }),
  body('readinessBands').optional().isObject(),
  body('recommendationRules').optional().isObject(),
];

const poolQueryValidator = [
  param('courseId').isMongoId().withMessage('A valid courseId is required.'),
  query('status').optional().isIn(['DRAFT_AUTO', 'ADMIN_VERIFIED', 'DRAFT_AI', 'APPROVED', 'REJECTED', 'ARCHIVED']),
  query('competencyKey').optional().isString().trim().isLength({ max: 100 }),
  query('difficulty').optional().isIn(['Easy', 'Medium', 'Hard', 'Beginner', 'Intermediate', 'Advanced']),
  query('type').optional().isIn(['MCQ', 'MULTI_SELECT', 'TRUE_FALSE', 'SHORT_ANSWER']),
  query('search').optional().isString().trim().isLength({ max: 200 }),
  query('page').optional().isInt({ min: 1, max: 1000 }),
  query('limit').optional().isInt({ min: 1, max: 100 }),
];

const generatePoolBatchValidator = [
  param('courseId').isMongoId().withMessage('A valid courseId is required.'),
  body('batchSize').optional().isInt({ min: 1, max: 6 }).withMessage('batchSize must be between 1 and 6.'),
  body('competencyKey').optional().isString().trim().isLength({ max: 100 }),
  body('difficulty').optional().isIn(['Easy', 'Medium', 'Hard']),
  body('type').optional().isIn(['MCQ', 'MULTI_SELECT', 'TRUE_FALSE', 'SHORT_ANSWER']),
];

const updatePoolQuestionValidator = [
  param('courseId').isMongoId().withMessage('A valid courseId is required.'),
  param('questionId').isMongoId().withMessage('A valid questionId is required.'),
  body('prompt').optional().isString().trim().isLength({ min: 20, max: 600 }),
  body('options').optional().isArray({ min: 2, max: 6 }),
  body('options.*').optional().isString().trim().notEmpty(),
  body('correctOptionIndex').optional({ nullable: true }).isInt({ min: 0, max: 5 }),
  body('correctOptionIndices').optional().isArray({ max: 6 }),
  body('correctOptionIndices.*').optional().isInt({ min: 0, max: 5 }),
  body('correctBoolean').optional({ nullable: true }).isBoolean(),
  body('explanation').optional().isString().trim().isLength({ max: 2000 }),
  body('competencyKey').optional().isString().trim().notEmpty().isLength({ max: 100 }),
  body('difficulty').optional().isIn(['Easy', 'Medium', 'Hard', 'Beginner', 'Intermediate', 'Advanced']),
  body('learningObjective').optional().isString().trim().isLength({ max: 500 }),
  body('topic').optional().isString().trim().isLength({ max: 200 }),
  body('status').optional().isIn(['DRAFT_AUTO', 'ADMIN_VERIFIED', 'DRAFT_AI', 'APPROVED', 'REJECTED', 'ARCHIVED']),
  body('statusReason').optional().isString().trim().isLength({ max: 500 }),
];

const deletePoolQuestionValidator = [
  param('courseId').isMongoId().withMessage('A valid courseId is required.'),
  param('questionId').isMongoId().withMessage('A valid questionId is required.'),
  body('reason').optional().isString().trim().isLength({ max: 500 }),
];

const approvePoolQuestionsValidator = [
  param('courseId').isMongoId().withMessage('A valid courseId is required.'),
  body('questionIds').optional().isArray({ min: 1, max: 200 }),
  body('questionIds.*').optional().isMongoId(),
  body('approveAllDrafts').optional().isBoolean(),
];

const regeneratePoolQuestionsValidator = [
  param('courseId').isMongoId().withMessage('A valid courseId is required.'),
  body('questionIds').isArray({ min: 1, max: 10 }).withMessage('questionIds must contain 1 to 10 question IDs.'),
  body('questionIds.*').isMongoId().withMessage('Each questionId must be a valid Mongo ID.'),
  body('reason').optional().isString().trim().isLength({ max: 500 }),
];

const replacePoolQuestionValidator = [
  param('courseId').isMongoId().withMessage('A valid courseId is required.'),
  param('questionId').isMongoId().withMessage('A valid questionId is required.'),
  body('reason').optional().isString().trim().isLength({ max: 500 }),
];

const triggerPoolGenerationValidator = [
  param('courseId').isMongoId().withMessage('A valid courseId is required.'),
  body('targetMultiplier').optional().isFloat({ min: 1, max: 6 }),
  body('batchSize').optional().isInt({ min: 1, max: 6 }),
  body('maxBatches').optional().isInt({ min: 1, max: 15 }),
];

const adminPublishBlueprintValidator = [
  param('courseId').isMongoId().withMessage('A valid courseId is required.'),
  body('reviewNotes').optional().isString().trim().isLength({ max: 1000 }),
  body('generationMode').optional().isIn(['PER_ATTEMPT', 'POOL']),
];

module.exports = {
  courseIdParamValidator,
  attemptIdParamValidator,
  jobIdParamValidator,
  startAssessmentValidator,
  submitAssessmentValidator,
  saveDraftAnswersValidator,
  historyQueryValidator,
  adminDraftBlueprintValidator,
  adminApproveBlueprintValidator,
  adminPublishBlueprintValidator,
  adminConfigUpdateValidator,
  poolQueryValidator,
  generatePoolBatchValidator,
  triggerPoolGenerationValidator,
  updatePoolQuestionValidator,
  deletePoolQuestionValidator,
  approvePoolQuestionsValidator,
  regeneratePoolQuestionsValidator,
  replacePoolQuestionValidator,
};
