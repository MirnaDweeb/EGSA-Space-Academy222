const express = require('express');
const { protect } = require('../../admin/middleware/auth');
const { authorize } = require('../../admin/middleware/authorize');
const { requirePermission } = require('../../admin/middleware/permission');
const { resolveDivisionScope } = require('../../admin/middleware/divisionScope');
const { ROLES } = require('../../admin/constants/roles');
const { PERMISSIONS } = require('../../admin/constants/permissions');
const { validate } = require('../../student/middleware/validate');
const ctrl = require('../controllers/adminAiAssessmentController');
const {
  courseIdParamValidator,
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
} = require('../validators/aiAssessmentValidators');

const router = express.Router();

const ADMIN_ROLES = [ROLES.SUPER_ADMIN, ROLES.PRE_UNIVERSITY_ADMIN, ROLES.UNIVERSITY_ADMIN];

// Every admin AI assessment route enforces Admin JWT, Role, and Division Scope
router.use(protect, authorize(...ADMIN_ROLES), resolveDivisionScope);

router.get('/analytics', requirePermission(PERMISSIONS.ASSESSMENTS_VIEW), ctrl.getAnalytics);
router.get('/blueprints', requirePermission(PERMISSIONS.ASSESSMENTS_VIEW), ctrl.listBlueprints);
router.get('/blueprints/:courseId', requirePermission(PERMISSIONS.ASSESSMENTS_VIEW), validate(courseIdParamValidator), ctrl.getBlueprintDetail);
router.put('/blueprints/:courseId', requirePermission(PERMISSIONS.ASSESSMENTS_MANAGE), validate(adminDraftBlueprintValidator), ctrl.upsertDraftBlueprint);
router.patch('/blueprints/:courseId/approve', requirePermission(PERMISSIONS.ASSESSMENTS_MANAGE), validate(adminApproveBlueprintValidator), ctrl.approveBlueprint);
router.post('/blueprints/:courseId/publish', requirePermission(PERMISSIONS.ASSESSMENTS_MANAGE), validate(adminPublishBlueprintValidator), ctrl.publishBlueprint);
router.post('/blueprints/:courseId/generate-pool', requirePermission(PERMISSIONS.ASSESSMENTS_MANAGE), validate(triggerPoolGenerationValidator), ctrl.triggerPoolGeneration);
router.get('/blueprints/:courseId/pool-status', requirePermission(PERMISSIONS.ASSESSMENTS_VIEW), validate(courseIdParamValidator), ctrl.getPoolGenerationStatus);

router.get('/blueprints/:courseId/questions', requirePermission(PERMISSIONS.ASSESSMENTS_VIEW), validate(poolQueryValidator), ctrl.listPoolQuestions);
router.post('/blueprints/:courseId/questions/generate', requirePermission(PERMISSIONS.ASSESSMENTS_MANAGE), validate(generatePoolBatchValidator), ctrl.generatePoolQuestions);
router.post('/blueprints/:courseId/questions/approve', requirePermission(PERMISSIONS.ASSESSMENTS_MANAGE), validate(approvePoolQuestionsValidator), ctrl.approvePoolQuestions);
router.post('/blueprints/:courseId/questions/regenerate', requirePermission(PERMISSIONS.ASSESSMENTS_MANAGE), validate(regeneratePoolQuestionsValidator), ctrl.regenerateSelectedQuestions);
router.patch('/blueprints/:courseId/questions/:questionId', requirePermission(PERMISSIONS.ASSESSMENTS_MANAGE), validate(updatePoolQuestionValidator), ctrl.updatePoolQuestion);
router.delete('/blueprints/:courseId/questions/:questionId', requirePermission(PERMISSIONS.ASSESSMENTS_MANAGE), validate(deletePoolQuestionValidator), ctrl.deletePoolQuestion);
router.post('/blueprints/:courseId/questions/:questionId/replace', requirePermission(PERMISSIONS.ASSESSMENTS_MANAGE), validate(replacePoolQuestionValidator), ctrl.replacePoolQuestion);

router.get('/config', requirePermission(PERMISSIONS.ASSESSMENTS_VIEW), ctrl.getGlobalConfig);
router.put('/config', authorize(ROLES.SUPER_ADMIN), requirePermission(PERMISSIONS.ASSESSMENTS_MANAGE), validate(adminConfigUpdateValidator), ctrl.updateGlobalConfig);

module.exports = router;
