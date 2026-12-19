import axios from 'axios';

const adminAiClient = axios.create({
  baseURL: import.meta.env?.VITE_ADMIN_API_BASE_URL || '/admin-api',
  headers: { 'Content-Type': 'application/json' },
});

adminAiClient.interceptors.request.use((config) => {
  try {
    const token = typeof window !== 'undefined' ? window.localStorage.getItem('esa_token') : null;
    if (token) {
      config.headers.Authorization = `Bearer ${token}`;
    }
  } catch {
    // Ignore storage read failure
  }
  return config;
});

adminAiClient.interceptors.response.use(
  (response) => response,
  (error) => {
    if (error.response?.status === 401 && typeof window !== 'undefined') {
      try {
        window.localStorage.removeItem('esa_token');
        window.localStorage.removeItem('esa_user');
      } catch {
        // Ignore storage error
      }
      if (!window.location.pathname.startsWith('/login') && !window.location.pathname.startsWith('/admin/login')) {
        window.location.href = '/login?role=admin';
      }
    }
    const data = error.response?.data || {};
    const message = data.message || data.error?.message || error.message || 'Unexpected error';
    const code = data.code || data.error?.code || '';
    const details = data.details || data.error?.details || null;
    return Promise.reject({ message, code, details, status: error.response?.status });
  }
);

function buildDivisionParams(division, extra = {}) {
  const params = { ...extra };
  if (division && division !== 'own' && division !== 'all') {
    params.division = division;
  }
  return params;
}

const adminAiAssessmentService = {
  getAnalytics: (division) =>
    adminAiClient
      .get('/ai-assessment/analytics', { params: buildDivisionParams(division) })
      .then((r) => r.data.data),

  listBlueprints: (division, params = {}) =>
    adminAiClient
      .get('/ai-assessment/blueprints', { params: buildDivisionParams(division, params) })
      .then((r) => r.data.data),

  getBlueprintDetail: (courseId, division) =>
    adminAiClient
      .get(`/ai-assessment/blueprints/${courseId}`, { params: buildDivisionParams(division) })
      .then((r) => r.data.data),

  saveDraftBlueprint: (courseId, payload, division) =>
    adminAiClient
      .put(`/ai-assessment/blueprints/${courseId}`, payload, { params: buildDivisionParams(division) })
      .then((r) => r.data.data),

  approveBlueprint: (courseId, payload, division) =>
    adminAiClient
      .patch(`/ai-assessment/blueprints/${courseId}/approve`, payload, { params: buildDivisionParams(division) })
      .then((r) => r.data.data),

  generatePool: (courseId, payload = {}, division) =>
    adminAiClient
      .post(`/ai-assessment/blueprints/${courseId}/generate-pool`, payload, {
        params: buildDivisionParams(division),
      })
      .then((r) => r.data.data),

  getPoolStatus: (courseId, division) =>
    adminAiClient
      .get(`/ai-assessment/blueprints/${courseId}/pool-status`, {
        params: buildDivisionParams(division),
      })
      .then((r) => r.data.data),

  listPoolQuestions: (courseId, params = {}, division) =>
    adminAiClient
      .get(`/ai-assessment/blueprints/${courseId}/questions`, {
        params: buildDivisionParams(division, params),
      })
      .then((r) => r.data.data),

  updatePoolQuestion: (courseId, questionId, payload = {}, division) =>
    adminAiClient
      .patch(`/ai-assessment/blueprints/${courseId}/questions/${questionId}`, payload, {
        params: buildDivisionParams(division),
      })
      .then((r) => r.data.data),

  deletePoolQuestion: (courseId, questionId, payload = {}, division) =>
    adminAiClient
      .delete(`/ai-assessment/blueprints/${courseId}/questions/${questionId}`, {
        params: buildDivisionParams(division),
        data: payload,
      })
      .then((r) => r.data.data),

  approvePoolQuestions: (courseId, payload = {}, division) =>
    adminAiClient
      .post(`/ai-assessment/blueprints/${courseId}/questions/approve`, payload, {
        params: buildDivisionParams(division),
      })
      .then((r) => r.data.data),

  regeneratePoolQuestions: (courseId, payload = {}, division) =>
    adminAiClient
      .post(`/ai-assessment/blueprints/${courseId}/questions/regenerate`, payload, {
        params: buildDivisionParams(division),
      })
      .then((r) => r.data.data),

  replacePoolQuestion: (courseId, questionId, payload = {}, division) =>
    adminAiClient
      .post(`/ai-assessment/blueprints/${courseId}/questions/${questionId}/replace`, payload, {
        params: buildDivisionParams(division),
      })
      .then((r) => r.data.data),

  publishBlueprint: (courseId, payload = {}, division) =>
    adminAiClient
      .post(`/ai-assessment/blueprints/${courseId}/publish`, payload, {
        params: buildDivisionParams(division),
      })
      .then((r) => r.data.data),

  getConfig: () => adminAiClient.get('/ai-assessment/config').then((r) => r.data.data),

  updateConfig: (payload) => adminAiClient.put('/ai-assessment/config', payload).then((r) => r.data.data),
};

export default adminAiAssessmentService;
export { adminAiClient };
