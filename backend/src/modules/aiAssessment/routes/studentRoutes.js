const express = require('express');
const rateLimit = require('express-rate-limit');
const { protect, authorize } = require('../../student/middleware/auth');
const { validate } = require('../../student/middleware/validate');
const ctrl = require('../controllers/studentAiAssessmentController');
const {
  courseIdParamValidator,
  attemptIdParamValidator,
  jobIdParamValidator,
  startAssessmentValidator,
  submitAssessmentValidator,
  saveDraftAnswersValidator,
  historyQueryValidator,
} = require('../validators/aiAssessmentValidators');

function createStudentRouter(options = {}) {
  const router = express.Router();

  const isDisabled = () =>
    process.env.RATE_LIMIT_DISABLED === 'true' ||
    (process.env.NODE_ENV === 'test' && options.forceRateLimit !== true);

  const aiGenerationLimiter = rateLimit({
    windowMs: options.windowMs || 60 * 60 * 1000, // 1 hour
    max: () => options.maxStartRequests || Number(process.env.AI_RATE_LIMIT_MAX) || 10,
    keyGenerator: (req) => String(req.user?._id || req.ip),
    skip: isDisabled,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      success: false,
      code: 'AI_RATE_LIMIT_EXCEEDED',
      message: 'Too many AI Self-Assessment generation requests. Please wait before starting another assessment.',
    },
  });

  const aiSubmitLimiter = rateLimit({
    windowMs: options.windowMs || 60 * 60 * 1000,
    max: () => options.maxSubmitRequests || Number(process.env.AI_SUBMIT_RATE_LIMIT_MAX) || 20,
    keyGenerator: (req) => String(req.user?._id || req.ip),
    skip: isDisabled,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      success: false,
      code: 'AI_SUBMIT_RATE_LIMIT_EXCEEDED',
      message: 'Too many assessment submissions in a short window. Please wait before trying again.',
    },
  });

  const aiDraftSaveLimiter = rateLimit({
    windowMs: options.windowMs || 15 * 60 * 1000,
    max: () => options.maxDraftSaveRequests || 240,
    keyGenerator: (req) => String(req.user?._id || req.ip),
    skip: isDisabled,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      success: false,
      code: 'AI_RATE_LIMIT_EXCEEDED',
      message: 'Too many draft save requests. Please wait briefly before continuing.',
    },
  });

  // Strict student authentication and role isolation on all routes
  router.use(protect, authorize('student'));

  router.get('/eligible-courses', ctrl.listEligibleCourses);
  router.get('/courses/:courseId/blueprint', validate(courseIdParamValidator), ctrl.getCourseBlueprint);
  router.post('/start', aiGenerationLimiter, validate(startAssessmentValidator), ctrl.startAssessment);
  router.get('/jobs/:jobId', validate(jobIdParamValidator), ctrl.getGenerationJobStatus);
  router.post('/jobs/:jobId/cancel', validate(jobIdParamValidator), ctrl.cancelGenerationJob);
  router.get('/history', validate(historyQueryValidator), ctrl.getAssessmentHistory);
  router.get('/attempts/:attemptId', validate(attemptIdParamValidator), ctrl.getAttempt);
  router.patch('/attempts/:attemptId/answers', aiDraftSaveLimiter, validate(saveDraftAnswersValidator), ctrl.saveAttemptAnswers);
  router.post('/attempts/:attemptId/submit', aiSubmitLimiter, validate(submitAssessmentValidator), ctrl.submitAssessment);
  router.get('/attempts/:attemptId/result', validate(attemptIdParamValidator), ctrl.getAttemptResult);

  return router;
}

const defaultRouter = createStudentRouter();
defaultRouter.createStudentRouter = createStudentRouter;
module.exports = defaultRouter;
