import api from './api';

export const aiAssessmentService = {
  listEligibleCourses: () => api.get('/ai-assessment/eligible-courses').then((r) => r.data),
  getBlueprint: (courseId) => api.get(`/ai-assessment/courses/${courseId}/blueprint`).then((r) => r.data),
  start: (courseId, options = {}) => api.post('/ai-assessment/start', { courseId, ...options }).then((r) => r.data),
  getJobStatus: (jobId) => api.get(`/ai-assessment/jobs/${jobId}`).then((r) => r.data),
  cancelJob: (jobId) => api.post(`/ai-assessment/jobs/${jobId}/cancel`).then((r) => r.data),
  getAttempt: (attemptId) => api.get(`/ai-assessment/attempts/${attemptId}`).then((r) => r.data),
  saveAnswers: (attemptId, payload) => api.patch(`/ai-assessment/attempts/${attemptId}/answers`, payload).then((r) => r.data),
  submit: (attemptId, answers) => api.post(`/ai-assessment/attempts/${attemptId}/submit`, { answers }).then((r) => r.data),
  getResult: (attemptId) => api.get(`/ai-assessment/attempts/${attemptId}/result`).then((r) => r.data),
  history: (courseId = '') =>
    api
      .get('/ai-assessment/history', { params: courseId ? { courseId } : undefined })
      .then((r) => r.data),
};

export function formatAiAssessmentError(err, tx = (en) => en) {
  const code = err?.response?.data?.code || '';
  const status = err?.response?.status;

  if (code === 'AI_QUEUE_FULL') {
    return tx(
      'The assessment service is busy handling other requests right now. Please try again shortly, or skip and apply directly.',
      'خدمة التقييم مشغولة بمعالجة طلبات أخرى حالياً. يرجى المحاولة بعد قليل أو التخطي والتقديم مباشرة.'
    );
  }
  if (code === 'AI_GENERATION_CANCELLED') {
    return tx(
      'Assessment preparation was cancelled. You can start again anytime or apply directly to the course.',
      'تم إلغاء تجهيز التقييم. يمكنك البدء مجدداً في أي وقت أو التقديم للبرنامج مباشرة.'
    );
  }
  if (code === 'AI_PROVIDER_NOT_CONFIGURED' || code === 'AI_PROVIDER_UNAVAILABLE' || status === 503) {
    return tx(
      'The AI assessment service is temporarily unavailable. You can still skip this optional assessment and apply to the course directly.',
      'خدمة التقييم الذكي غير متاحة مؤقتاً. لا يزال بإمكانك تخطي هذا التقييم الاختياري والتقديم للبرنامج مباشرة.'
    );
  }
  if (code === 'AI_PROVIDER_TIMEOUT' || status === 504) {
    return tx(
      'The AI service took too long to respond. Please try again, or skip and apply directly.',
      'استغرقت خدمة الذكاء الاصطناعي وقتاً طويلاً للاستجابة. يرجى المحاولة مرة أخرى أو التقديم مباشرة.'
    );
  }
  if (code === 'AI_RATE_LIMIT_EXCEEDED' || code === 'AI_PROVIDER_RATE_LIMITED' || status === 429) {
    return tx(
      'Too many AI assessment requests in a short period. Please wait a moment before trying again.',
      'تم إرسال عدد كبير من طلبات التقييم الذكي خلال فترة قصيرة. يرجى الانتظار قليلاً ثم المحاولة مرة أخرى.'
    );
  }
  if (code === 'BLUEPRINT_NOT_VERIFIED' || code === 'BLUEPRINT_NOT_FOUND' || code === 'BLUEPRINT_INACTIVE') {
    return tx(
      'AI Self-Assessment for this course is currently pending academic review. You can proceed with your normal course application.',
      'التقييم الذاتي بالذكاء الاصطناعي لهذا البرنامج قيد المراجعة الأكاديمية حالياً. يمكنك المتابعة والتقديم للبرنامج بشكل طبيعي.'
    );
  }
  if (code === 'ASSESSMENT_EXPIRED') {
    return tx(
      'This assessment session has expired. You can start a new attempt or apply directly.',
      'انتهت صلاحية جلسة التقييم هذه. يمكنك بدء محاولة جديدة أو التقديم مباشرة.'
    );
  }
  if (code === 'ASSESSMENT_ALREADY_SUBMITTED') {
    return tx(
      'This assessment has already been submitted.',
      'تم إرسال هذا التقييم بالفعل.'
    );
  }
  if (code === 'POOL_EXPANSION_IN_PROGRESS' || status === 202) {
    return tx(
      'Preparing a fresh set of questions for you in the background. Please wait a few seconds while the question pool expands.',
      'جارٍ تجهيز مجموعة أسئلة جديدة ومختلفة لك في الخلفية. يرجى الانتظار بضع ثوانٍ.'
    );
  }
  if (code === 'AI_ATTEMPT_INDEX_UNAVAILABLE') {
    return tx(
      'AI Self-Assessment is temporarily undergoing maintenance verification. You can still skip it and apply directly to the course.',
      'التقييم الذاتي بالذكاء الاصطناعي قيد صيانة التحقق مؤقتاً. لا يزال بإمكانك تخطيه والتقديم للبرنامج مباشرة.'
    );
  }
  if (code === 'CONCURRENT_START_CONFLICT') {
    return tx(
      'Another assessment start or retake happened simultaneously. Please refresh or try again.',
      'حدث بدء أو إعادة تقييم متزامن في نفس اللحظة. يرجى التحديث أو المحاولة مرة أخرى.'
    );
  }
  if (code === 'DRAFT_REVISION_CONFLICT') {
    return tx(
      'Newer answers were saved in another tab or device. We synchronized the latest saved answers.',
      'تم حفظ إجابات أحدث في تبويب أو جهاز آخر. تمت مزامنة أحدث الإجابات المحفوظة.'
    );
  }
  if (code === 'INSUFFICIENT_APPROVED_QUESTIONS' || code === 'POOL_FEASIBILITY_TIMEOUT') {
    return tx(
      'This assessment cannot be assembled right now. You remain free to apply directly to the course.',
      'تعذر تجهيز هذا التقييم حالياً. لا يزال بإمكانك التقديم للبرنامج مباشرة.'
    );
  }
  if (code === 'ATTEMPT_NOT_FOUND' || code === 'RESULT_NOT_FOUND') {
    return tx(
      'Assessment record not found or inaccessible.',
      'تعذر العثور على سجل التقييم أو الوصول إليه.'
    );
  }
  return (
    err?.response?.data?.message ||
    tx('Unable to process AI Self-Assessment right now. You may still apply directly.', 'تعذر تنفيذ التقييم الذكي حالياً. لا يزال بإمكانك التقديم مباشرة.')
  );
}
