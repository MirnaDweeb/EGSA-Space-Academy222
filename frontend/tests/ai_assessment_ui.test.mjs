import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { createServer } from 'vite';

const frontendRoot = path.resolve(import.meta.dirname, '..');

let viteServer;

async function getVite() {
  if (!viteServer) {
    viteServer = await createServer({
      root: frontendRoot,
      server: { middlewareMode: true },
      appType: 'custom',
      logLevel: 'silent',
    });
  }
  return viteServer;
}

describe('Step 4 Frontend Tests — AI Self-Assessment Service, Routes & Result / Apply Anyway Views', () => {
  after(async () => {
    if (viteServer) await viteServer.close();
  });

  it('aiAssessmentService maps endpoints cleanly and formats provider/unavailable errors safely', async () => {
    const vite = await getVite();
    const { formatAiAssessmentError, aiAssessmentService } = await vite.ssrLoadModule(
      '/src/features/student/services/aiAssessmentService.js'
    );

    assert.equal(typeof aiAssessmentService.listEligibleCourses, 'function');
    assert.equal(typeof aiAssessmentService.getBlueprint, 'function');
    assert.equal(typeof aiAssessmentService.start, 'function');
    assert.equal(typeof aiAssessmentService.getJobStatus, 'function');
    assert.equal(typeof aiAssessmentService.cancelJob, 'function');
    assert.equal(typeof aiAssessmentService.getAttempt, 'function');
    assert.equal(typeof aiAssessmentService.submit, 'function');
    assert.equal(typeof aiAssessmentService.getResult, 'function');
    assert.equal(typeof aiAssessmentService.history, 'function');

    const msg503 = formatAiAssessmentError({ response: { status: 503, data: { code: 'AI_PROVIDER_NOT_CONFIGURED' } } });
    assert.match(msg503, /temporarily unavailable/i);
    assert.match(msg503, /apply to the course directly/i);

    const msg409 = formatAiAssessmentError({ response: { status: 409, data: { code: 'BLUEPRINT_NOT_VERIFIED' } } });
    assert.match(msg409, /pending academic review/i);

    const msg429 = formatAiAssessmentError({ response: { status: 429, data: { code: 'AI_RATE_LIMIT_EXCEEDED' } } });
    assert.match(msg429, /too many ai assessment requests/i);
  });

  it('registers all 4 AI Self-Assessment routes and wires entry buttons in ExploreProgramsPage and CourseDetailsPage', () => {
    const studentAppSrc = fs.readFileSync(path.join(frontendRoot, 'src/features/student/StudentApp.jsx'), 'utf8');
    assert.match(studentAppSrc, /path="ai-assessment\/course\/:courseId"/);
    assert.match(studentAppSrc, /path="ai-assessment\/attempt\/:attemptId"/);
    assert.match(studentAppSrc, /path="ai-assessment\/result\/:attemptId"/);
    assert.match(studentAppSrc, /path="ai-assessment\/history"/);

    const exploreSrc = fs.readFileSync(
      path.join(frontendRoot, 'src/features/student/pages/student/ExploreProgramsPage.jsx'),
      'utf8'
    );
    assert.match(exploreSrc, /AI Self-Assessment/);
    assert.match(exploreSrc, /\/student\/ai-assessment\/course\//);
    assert.match(exploreSrc, /Course Fit/);
    assert.match(exploreSrc, /ApplyModal/);
    assert.doesNotMatch(exploreSrc, /\/student\/readiness\/start/);

    const detailsSrc = fs.readFileSync(
      path.join(frontendRoot, 'src/features/student/pages/student/CourseDetailsPage.jsx'),
      'utf8'
    );
    assert.match(detailsSrc, /AI Self-Assessment/);
    assert.match(detailsSrc, /\/student\/ai-assessment\/course\//);
    assert.match(detailsSrc, /Course Fit/);
    assert.match(detailsSrc, /Apply Now/);
    assert.doesNotMatch(detailsSrc, /\/student\/readiness\/start/);
  });

  it('renders Prepared result scenario and triggers Apply to Course without blocking', async () => {
    const vite = await getVite();
    const { AiAssessmentResultView } = await vite.ssrLoadModule(
      '/src/features/student/pages/student/AiAssessmentResultPage.jsx'
    );

    const preparedAttempt = {
      attemptId: 'att-1',
      attemptNumber: 1,
      submittedAt: '2026-12-09T20:00:00Z',
      passingThreshold: 70,
      course: { _id: 'course-1', title: 'CubeSat Telemetry & Ground Stations', price: 3500, currency: 'EGP' },
      evaluation: {
        totalScore: 9,
        maxScore: 10,
        percentage: 90,
        readinessLevel: 'STRONGLY_PREPARED',
        isPrepared: true,
        strengths: ['Solid RF link budget understanding'],
        weaknesses: ['Minor review of Doppler equations'],
        missingCompetencies: [],
        skillBreakdown: [
          { competencyKey: 'rf', competencyName: 'RF Link Budget', earnedPoints: 5, maxPoints: 5, percentage: 100, status: 'STRONG' },
        ],
        explanation: 'You demonstrated strong foundational understanding across all required areas.',
      },
      recommendations: [],
    };

    const html = renderToStaticMarkup(
      React.createElement(
        MemoryRouter,
        null,
        React.createElement(AiAssessmentResultView, {
          attempt: preparedAttempt,
          onApplyCourse: () => {},
          tx: (en) => en,
          fmtDate: () => 'Dec 9, 2026',
          fmtNumber: (n) => String(n),
        })
      )
    );

    assert.match(html, /Great! Your assessment indicates that you have the required foundational knowledge for this course\./);
    assert.match(html, /90%/);
    assert.match(html, /RF Link Budget/);
    assert.match(html, /Apply to Course/);
  });

  it('renders Low-Score Learning Gap Analysis, verified recommendations, and prominent Apply to Original Course Anyway', async () => {
    const vite = await getVite();
    const { AiAssessmentResultView } = await vite.ssrLoadModule(
      '/src/features/student/pages/student/AiAssessmentResultPage.jsx'
    );

    const lowScoreAttempt = {
      attemptId: 'att-2',
      attemptNumber: 1,
      submittedAt: '2026-12-09T20:00:00Z',
      passingThreshold: 70,
      course: { _id: 'course-adcs', title: 'ADCS Engineering Program', price: 3000, currency: 'EGP' },
      evaluation: {
        totalScore: 4,
        maxScore: 10,
        percentage: 40,
        readinessLevel: 'FOUNDATION_RECOMMENDED',
        isPrepared: false,
        strengths: ['Basic familiarity with spacecraft orientation terminology'],
        weaknesses: ['Review electrical circuit fundamentals and orbital reference frames'],
        missingCompetencies: ['Satellite Subsystems', 'Electronics Fundamentals'],
        skillBreakdown: [
          { competencyKey: 'subsystems', competencyName: 'Satellite Subsystems', earnedPoints: 2, maxPoints: 5, percentage: 40, status: 'GAP' },
          { competencyKey: 'elec', competencyName: 'Electronics Fundamentals', earnedPoints: 2, maxPoints: 5, percentage: 40, status: 'GAP' },
        ],
        explanation: 'Your assessment identified foundational gaps in Satellite Subsystems and Electronics Fundamentals.',
        detailedGapAnalysis: 'Strengthening these core concepts before starting ADCS Engineering will help you succeed.',
      },
      recommendations: [
        {
          course: 'course-sat-fund',
          title: 'Satellite Systems Fundamentals',
          category: 'Space Technologies',
          level: 'Awareness / Fundamentals',
          levelTier: 1,
          duration: 5,
          durationUnit: 'Days',
          price: 1500,
          currency: 'EGP',
          missingCompetencies: ['Satellite Subsystems'],
          reason: 'Covers core satellite bus and subsystem integration prior to ADCS.',
          priority: 1,
          isEligible: true,
        },
      ],
    };

    const html = renderToStaticMarkup(
      React.createElement(
        MemoryRouter,
        null,
        React.createElement(AiAssessmentResultView, {
          attempt: lowScoreAttempt,
          onApplyCourse: () => {},
          tx: (en) => en,
          fmtDate: () => 'Dec 9, 2026',
          fmtNumber: (n) => String(n),
        })
      )
    );

    assert.match(html, /Learning Gap Analysis/);
    assert.match(html, /Your assessment identified some knowledge gaps\. We recommend strengthening the following skills before starting this course\./);
    assert.match(html, /40%/);
    assert.match(html, /Satellite Systems Fundamentals/);
    assert.match(html, /1500 EGP/);
    assert.match(html, /5 Days/);
    assert.match(html, /View Course/);
    assert.match(html, /Apply to Recommended Course/);
    assert.match(html, /Apply to Original Course Anyway/);
  });

  it('preserves in-progress answers in sessionStorage across refresh and respects server time + 15s grace window', async () => {
    const vite = await getVite();
    const {
      saveSessionDraft,
      loadSessionDraft,
      clearSessionDraft,
      computeClockOffsetMs,
      computeRemainingTiming,
    } = await vite.ssrLoadModule('/src/features/student/pages/student/AiAssessmentSessionPage.jsx');

    const store = new Map();
    const mockStorage = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: (k) => store.delete(k),
    };

    const draftAnswers = {
      'q-1': { questionId: 'q-1', selectedIndex: 2 },
      'q-2': { questionId: 'q-2', textAnswer: 'Doppler shift shifts carrier frequency.' },
    };
    saveSessionDraft('att-refresh-1', draftAnswers, 1, mockStorage);
    const loaded = loadSessionDraft('att-refresh-1', mockStorage);
    assert.deepEqual(loaded.answersMap, draftAnswers);
    assert.equal(loaded.currentIdx, 1);

    clearSessionDraft('att-refresh-1', mockStorage);
    const afterClear = loadSessionDraft('att-refresh-1', mockStorage);
    assert.deepEqual(afterClear.answersMap, {});
    assert.equal(afterClear.currentIdx, 0);

    // Server clock offset: server is 60s ahead of client clock
    const clientNow = 1_700_000_000_000;
    const serverNow = new Date(clientNow + 60_000).toISOString();
    const offset = computeClockOffsetMs(serverNow, clientNow);
    assert.equal(offset, 60_000);

    // At serverNow + 60s, expiresAt is 5s in the past on server -> still inside 15s grace!
    const expiresAtPast5s = new Date(clientNow + 60_000 - 5_000).toISOString();
    const graceTiming = computeRemainingTiming(expiresAtPast5s, offset, 15_000, clientNow);
    assert.equal(graceTiming.remainingMs, 0);
    assert.equal(graceTiming.inGraceWindow, true);
    assert.equal(graceTiming.isGraceExpired, false);
    assert.equal(graceTiming.graceRemainingMs, 10_000);

    // At serverNow + 60s, expiresAt 20s in the past -> beyond 15s grace
    const expiresAtPast20s = new Date(clientNow + 60_000 - 20_000).toISOString();
    const expiredTiming = computeRemainingTiming(expiresAtPast20s, offset, 15_000, clientNow);
    assert.equal(expiredTiming.inGraceWindow, false);
    assert.equal(expiredTiming.isGraceExpired, true);

    // Backend-authoritative recovery & CAS conflict reconciliation helpers
    const sessionMod = await vite.ssrLoadModule('/src/features/student/pages/student/AiAssessmentSessionPage.jsx');
    const studentServiceMod = await vite.ssrLoadModule('/src/features/student/services/aiAssessmentService.js');
    assert.equal(typeof studentServiceMod.aiAssessmentService.saveAnswers, 'function');
    assert.match(studentServiceMod.formatAiAssessmentError({ response: { data: { code: 'DRAFT_REVISION_CONFLICT' } } }), /another tab|device/i);

    // Offline local buffer at older baseRevision (1) MUST NOT overwrite newer server revision (2)
    const staleRecovery = sessionMod.reconcileAttemptDraft({
      serverAnswers: [{ questionId: 'q1', selectedIndex: 3 }],
      serverRevision: 2,
      localDraft: {
        answersMap: { q1: { questionId: 'q1', selectedIndex: 0 } },
        baseRevision: 1,
        dirty: true,
      },
    });
    assert.equal(staleRecovery.discardedStaleLocal, true);
    assert.equal(staleRecovery.answersMap.q1.selectedIndex, 3);
    assert.deepEqual(staleRecovery.unsyncedQuestionIds, []);

    // Offline local buffer on SAME baseRevision (2) overlays unsynced q2 while preserving server q1
    const sameRevRecovery = sessionMod.reconcileAttemptDraft({
      serverAnswers: [{ questionId: 'q1', selectedIndex: 3 }],
      serverRevision: 2,
      localDraft: {
        answersMap: {
          q1: { questionId: 'q1', selectedIndex: 3 },
          q2: { questionId: 'q2', selectedIndices: [1, 2] },
        },
        baseRevision: 2,
        dirty: true,
      },
    });
    assert.equal(sameRevRecovery.discardedStaleLocal, false);
    assert.equal(sameRevRecovery.answersMap.q1.selectedIndex, 3);
    assert.deepEqual(sameRevRecovery.answersMap.q2.selectedIndices, [1, 2]);

    // Conflict reconciliation keeps newer server answers while preserving unsaved local dirty edits
    const conflictResolved = sessionMod.reconcileConflictResponse({
      currentAnswersMap: {
        q1: { questionId: 'q1', selectedIndex: 0 }, // older local on q1 (not dirty)
        q2: { questionId: 'q2', booleanAnswer: true }, // dirty local on q2
      },
      dirtyQuestionIds: ['q2'],
      conflictData: {
        answerRevision: 4,
        answers: [
          { questionId: 'q1', selectedIndex: 2 },
          { questionId: 'q3', selectedIndex: 1 },
        ],
      },
    });
    assert.equal(conflictResolved.serverRevision, 4);
    assert.equal(conflictResolved.answersMap.q1.selectedIndex, 2);
    assert.equal(conflictResolved.answersMap.q3.selectedIndex, 1);
    assert.equal(conflictResolved.answersMap.q2.booleanAnswer, true);
    assert.deepEqual(conflictResolved.preservedDirtyIds, ['q2']);

    // Verify duplicate-submit protection & CAS wiring in SessionPage source
    const sessionSrc = fs.readFileSync(
      path.join(frontendRoot, 'src/features/student/pages/student/AiAssessmentSessionPage.jsx'),
      'utf8'
    );
    assert.match(sessionSrc, /submitInFlightRef/);
    assert.match(sessionSrc, /saveAnswers/);
    assert.match(sessionSrc, /expectedRevision/);
  });

  it('renders readiness badges with proper styles and Arabic translations', async () => {
    const vite = await getVite();
    const { StatusBadge } = await vite.ssrLoadModule('/src/features/student/components/StateComponents.jsx');
    const { I18nProvider } = await vite.ssrLoadModule('/src/shared/i18n/I18nContext.jsx');

    const renderBadge = (status, initialLang = 'en') => {
      if (typeof globalThis.localStorage === 'undefined') {
        // Fallback when localStorage is unavailable in Node SSR
      }
      return renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          null,
          React.createElement(StatusBadge, { status })
        )
      );
    };

    const readyHtml = renderBadge('Strongly Prepared');
    assert.match(readyHtml, /status-badge ready/);
    assert.match(readyHtml, /Strongly Prepared/);

    const prepHtml = renderBadge('Prepared');
    assert.match(prepHtml, /status-badge ready/);

    const gapHtml = renderBadge('Needs Improvement');
    assert.match(gapHtml, /status-badge gold/);

    const stateSrc = fs.readFileSync(
      path.join(frontendRoot, 'src/features/student/components/StateComponents.jsx'),
      'utf8'
    );
    assert.match(stateSrc, /'strongly prepared': 'جاهز بدرجة عالية'/);
    assert.match(stateSrc, /prepared: 'جاهز'/);
    assert.match(stateSrc, /'needs improvement': 'يحتاج إلى تحسين'/);

    const exploreSrc = fs.readFileSync(
      path.join(frontendRoot, 'src/features/student/pages/student/ExploreProgramsPage.jsx'),
      'utf8'
    );
    assert.match(exploreSrc, /التقييم الذاتي بالذكاء الاصطناعي/);
  });

  it('wires automated Admin AI Topic Config, Ollama Pool Generation Dashboard, and Publish guard without manual question review', async () => {
    const vite = await getVite();
    const adminServiceMod = await vite.ssrLoadModule('/src/features/admin/services/api/aiAssessmentService.js');
    const adminAiService = adminServiceMod.default;
    for (const fn of [
      'getAnalytics',
      'listBlueprints',
      'getBlueprintDetail',
      'saveDraftBlueprint',
      'approveBlueprint',
      'publishBlueprint',
      'generatePool',
      'getPoolStatus',
      'getConfig',
      'updateConfig',
    ]) {
      assert.equal(typeof adminAiService[fn], 'function');
    }

    const adminAppSrc = fs.readFileSync(path.join(frontendRoot, 'src/features/admin/AdminApp.jsx'), 'utf8');
    assert.match(adminAppSrc, /path="ai-assessments"/);
    assert.match(adminAppSrc, /AiAssessmentReviewPage/);

    const adminLayoutSrc = fs.readFileSync(
      path.join(frontendRoot, 'src/features/admin/layouts/AdminLayout.jsx'),
      'utf8'
    );
    assert.match(adminLayoutSrc, /\/ai-assessments/);

    const {
      default: AiAssessmentReviewPage,
      validateBlueprintDraft,
      canPublishAssessment,
      AutomatedPoolDashboard,
      buildInitialDraftForm,
      buildPositionalFallbackTopicConfigs,
    } = await vite.ssrLoadModule('/src/features/admin/pages/admin/AiAssessmentReviewPage.jsx');
    const { AuthContext } = await vite.ssrLoadModule('/src/features/admin/contexts/AuthContext.jsx');
    const { I18nProvider } = await vite.ssrLoadModule('/src/shared/i18n/I18nContext.jsx');

    let caughtModalError = null;
    class TestModalErrorBoundary extends React.Component {
      constructor(props) {
        super(props);
        this.state = { hasError: false };
      }
      static getDerivedStateFromError() {
        return { hasError: true };
      }
      componentDidCatch(err) {
        caughtModalError = err;
      }
      render() {
        if (this.state.hasError) {
          return React.createElement('div', null, 'MODAL_ERROR_BOUNDARY_CRASH');
        }
        return this.props.children;
      }
    }

    const modalPoolSummary = {
      acceptedCount: 11,
      targetPoolSize: 10,
      poolReadiness: 'READY',
      canAssembleValidSet: true,
      byTopic: {
        'Keplerian Orbits': { topicName: 'Keplerian Orbits', approved: 2, draft: 0, total: 2 },
        'Orbital & Escape Velocity': { topicName: 'Orbital & Escape Velocity', approved: 3, draft: 0, total: 3 },
      },
      byDifficultyDisplay: {
        Beginner: { required: 3, approved: 6, draft: 0 },
        Intermediate: { required: 2, approved: 5, draft: 0 },
        Advanced: { required: 0, approved: 0, draft: 0 },
      },
      byType: {
        MCQ: { required: 5, approved: 11, draft: 0 },
        MULTI_SELECT: { required: 0, approved: 0, draft: 0 },
        TRUE_FALSE: { required: 0, approved: 0, draft: 0 },
      },
    };
    const modalPoolGeneration = {
      status: 'READY',
      totalGenerated: 16,
      acceptedCount: 11,
      rejectedCount: 1,
      duplicateCount: 4,
      generationErrors: [],
    };
    const modalCourse = {
      _id: 'course-modal-1',
      title: 'Orbital Mechanics Core',
      category: 'Space Technologies',
      level: 'Core Skills',
      levelTier: 2,
    };

    // Render full Admin Configure & Pool modal inside React ErrorBoundary (no crash, numeric counts, Publish enabled when READY)
    const fullModalHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement(
          AuthContext.Provider,
          { value: { user: { _id: 'admin-1', role: 'SUPER_ADMIN', division: 'UNIVERSITY', permissions: [] } } },
          React.createElement(
            MemoryRouter,
            null,
            React.createElement(
              TestModalErrorBoundary,
              null,
              React.createElement(AiAssessmentReviewPage, {
                initialModalState: {
                  selectedCourseId: 'course-modal-1',
                  rows: [{ course: modalCourse, blueprintStatus: 'DRAFT_AUTO' }],
                  detail: {
                    course: modalCourse,
                    profile: { _id: 'prof-1', blueprintStatus: 'DRAFT_AUTO' },
                    blueprint: { _id: 'bp-1', version: 1, questionCount: 5 },
                  },
                  draftForm: {
                    assessmentTopic: 'Orbital Mechanics Readiness',
                    targetDifficulty: '',
                    purpose: 'Verify readiness',
                    instructions: 'Answer all questions',
                    questionCount: 5,
                    timeLimitMinutes: 15,
                    passingThreshold: 70,
                    targetPoolMultiplier: 2,
                    typeDistribution: { mcq: 5, multiSelect: 0, trueFalse: 0, shortAnswer: 0 },
                    difficultyDistribution: { easy: 3, medium: 2, hard: 0 },
                    readinessBands: { stronglyPreparedMin: 85, preparedMin: 70, needsImprovementMin: 50 },
                    requiredCompetencies: [{ key: 'orb', name: 'Orbital Mechanics', description: 'Kepler laws', weight: 1, minimumMastery: 60 }],
                    topicConfigs: [{ topicName: 'Keplerian Orbits', learningObjectives: ['Compute period'], competencyKeys: ['orb'] }],
                    prerequisiteCourses: [],
                  },
                  latestSnapshot: {
                    version: 2,
                    generationMode: 'PER_ATTEMPT',
                    approvedAt: '2026-12-17T10:00:00.000Z',
                  },
                  generationMonitoring: {
                    stats: { totalAttemptJobs: 4, readyCount: 3, failedCount: 1, timeoutCount: 0, avgDurationMs: 12400 },
                    recentAttemptJobs: [],
                    recentProviderFailures: [],
                  },
                  poolGeneration: modalPoolGeneration,
                  poolSummary: modalPoolSummary,
                },
              })
            )
          )
        )
      )
    );
    assert.equal(caughtModalError, null);
    assert.doesNotMatch(fullModalHtml, /MODAL_ERROR_BOUNDARY_CRASH/);
    assert.match(fullModalHtml, /role="dialog"/);
    assert.match(fullModalHtml, /Orbital Mechanics Core/);
    assert.match(fullModalHtml, /Per-Attempt Generation &amp; Failure Monitoring/);
    assert.match(fullModalHtml, /Total Student Jobs/);
    assert.match(fullModalHtml, /<button type="button" class="btn btn-success btn-sm fw-bold"><i[^>]*><\/i>Publish Assessment<\/button>/);

    // Also render AutomatedPoolDashboard directly for backward-compatible coverage
    const dashboardHtml = renderToStaticMarkup(
      React.createElement(AutomatedPoolDashboard, {
        canManage: true,
        draftForm: { questionCount: 5, targetPoolMultiplier: 2 },
        poolGeneration: modalPoolGeneration,
        poolSummary: modalPoolSummary,
      })
    );
    assert.match(dashboardHtml, /READY TO PUBLISH/);
    assert.match(dashboardHtml, /11 \/ 10 ADMIN_VERIFIED/);
    assert.match(dashboardHtml, /Keplerian Orbits: 2/);
    assert.match(dashboardHtml, /Orbital &amp; Escape Velocity: 3/);
    assert.match(dashboardHtml, /Beginner: 6/);
    assert.match(dashboardHtml, /Intermediate: 5/);
    assert.match(dashboardHtml, /Advanced: 0/);
    assert.match(dashboardHtml, /MCQ: 11/);
    assert.match(dashboardHtml, /MULTI_SELECT: 0/);
    assert.match(dashboardHtml, /TRUE_FALSE: 0/);

    const sampleProfile = { _id: 'prof-1', blueprintStatus: 'DRAFT_AUTO' };
    const readyPool = { canAssembleValidSet: true, poolReadiness: 'READY' };

    // PER_ATTEMPT mode allows publishing directly without pre-generating a shared question pool;
    // explicit generationMode: 'POOL' still enforces pool readiness
    assert.equal(
      canPublishAssessment({ profile: sampleProfile, isDirty: true, canManage: true }),
      false
    );
    assert.equal(
      canPublishAssessment({ profile: sampleProfile, isDirty: false, canManage: false }),
      false
    );
    assert.equal(
      canPublishAssessment({ profile: null, isDirty: false, canManage: true }),
      false
    );
    assert.equal(
      canPublishAssessment({ profile: sampleProfile, isDirty: false, canManage: true, draftValidationError: 'Missing objectives' }),
      false
    );
    assert.equal(
      canPublishAssessment({
        profile: sampleProfile,
        isDirty: false,
        canManage: true,
        generationMode: 'POOL',
        poolGenerationStatus: 'GENERATING',
        poolSummary: readyPool,
      }),
      false
    );
    assert.equal(
      canPublishAssessment({
        profile: sampleProfile,
        isDirty: false,
        canManage: true,
        generationMode: 'POOL',
        poolGenerationStatus: 'IDLE',
        poolSummary: { canAssembleValidSet: false, poolReadiness: 'NEEDS_MORE_QUESTIONS' },
      }),
      false
    );
    assert.equal(
      canPublishAssessment({ profile: sampleProfile, isDirty: false, canManage: true, generationMode: 'PER_ATTEMPT' }),
      true
    );

    // Requires assessment title and topic objectives
    assert.match(
      validateBlueprintDraft({
        assessmentTopic: '',
        requiredCompetencies: [{ key: 'k', name: 'N' }],
        topicConfigs: [{ topicName: 'Topic A', learningObjectives: ['Obj 1'] }],
        questionCount: 10,
        timeLimitMinutes: 15,
        passingThreshold: 70,
        typeDistribution: { mcq: 6, multiSelect: 2, trueFalse: 2, shortAnswer: 0 },
        difficultyDistribution: { beginner: 4, intermediate: 4, advanced: 2 },
        readinessBands: { stronglyPreparedMin: 85, preparedMin: 70, needsImprovementMin: 50 },
      }),
      /title is required/i
    );

    // Rejects SHORT_ANSWER > 0 for automated objective pool generation
    assert.match(
      validateBlueprintDraft({
        assessmentTopic: 'CubeSat Readiness',
        requiredCompetencies: [{ key: 'k', name: 'N' }],
        topicConfigs: [{ topicName: 'Topic A', learningObjectives: ['Obj 1'] }],
        questionCount: 10,
        timeLimitMinutes: 15,
        passingThreshold: 70,
        typeDistribution: { mcq: 5, multiSelect: 2, trueFalse: 2, shortAnswer: 1 },
        difficultyDistribution: { beginner: 6, intermediate: 4, advanced: 0 },
        readinessBands: { stronglyPreparedMin: 85, preparedMin: 70, needsImprovementMin: 50 },
      }),
      /only objective question types/i
    );

    // Mismatched type distribution sum rejected
    assert.match(
      validateBlueprintDraft({
        assessmentTopic: 'CubeSat Readiness',
        requiredCompetencies: [{ key: 'k', name: 'N' }],
        topicConfigs: [{ topicName: 'Topic A', learningObjectives: ['Obj 1'] }],
        questionCount: 12,
        timeLimitMinutes: 18,
        passingThreshold: 70,
        typeDistribution: { mcq: 4, multiSelect: 3, trueFalse: 2, shortAnswer: 0 },
        difficultyDistribution: { easy: 4, medium: 6, hard: 2 },
        readinessBands: { stronglyPreparedMin: 85, preparedMin: 70, needsImprovementMin: 50 },
      }),
      /must equal question count/i
    );

    // Mismatched difficulty sum rejected
    assert.match(
      validateBlueprintDraft({
        assessmentTopic: 'CubeSat Readiness',
        requiredCompetencies: [{ key: 'k', name: 'N' }],
        topicConfigs: [{ topicName: 'Topic A', learningObjectives: ['Obj 1'] }],
        questionCount: 10,
        timeLimitMinutes: 18,
        passingThreshold: 70,
        typeDistribution: { mcq: 5, multiSelect: 2, trueFalse: 3, shortAnswer: 0 },
        difficultyDistribution: { easy: 5, medium: 4, hard: 0 },
        readinessBands: { stronglyPreparedMin: 85, preparedMin: 70, needsImprovementMin: 50 },
      }),
      /difficulty distribution sum/i
    );

    // Invalid readiness band ordering rejected
    assert.match(
      validateBlueprintDraft({
        assessmentTopic: 'CubeSat Readiness',
        requiredCompetencies: [{ key: 'k', name: 'N' }],
        topicConfigs: [{ topicName: 'Topic A', learningObjectives: ['Obj 1'] }],
        questionCount: 10,
        timeLimitMinutes: 18,
        passingThreshold: 70,
        typeDistribution: { mcq: 5, multiSelect: 2, trueFalse: 3, shortAnswer: 0 },
        difficultyDistribution: { beginner: 6, intermediate: 4, advanced: 0 },
        readinessBands: { stronglyPreparedMin: 70, preparedMin: 80, needsImprovementMin: 50 },
      }),
      /readiness bands/i
    );

    // Valid topicConfigs + Beginner/Intermediate/Advanced objective configuration accepted cleanly
    assert.equal(
      validateBlueprintDraft({
        assessmentTopic: 'CubeSat Readiness',
        requiredCompetencies: [{ key: 'k', name: 'N' }],
        topicConfigs: [{ topicName: 'Orbital Geometry', learningObjectives: ['Compute orbital period'] }],
        questionCount: 10,
        timeLimitMinutes: 18,
        passingThreshold: 70,
        typeDistribution: { mcq: 6, multiSelect: 2, trueFalse: 2, shortAnswer: 0 },
        difficultyDistribution: { beginner: 4, intermediate: 4, advanced: 2 },
        readinessBands: { stronglyPreparedMin: 85, preparedMin: 70, needsImprovementMin: 50 },
      }),
      ''
    );

    // buildInitialDraftForm positional fallback pairs each topic 1-to-1 with its objective & competency without cloning Objective 0
    const satFallbackForm = buildInitialDraftForm({
      course: { title: 'Satellite Systems Fundamentals' },
      blueprint: { assessmentTopic: 'Satellite Systems Fundamentals' },
      profile: {
        topicsCovered: [
          'Introductory Space Physics',
          'Systems & Block Diagrams',
          'Basic DC Electricity',
          'Waves & Digital Signals',
          'SI Units & Data Literacy',
        ],
        learningObjectives: [
          'Relate gravitational attraction, altitude, and basic circular motion.',
          'Distinguish support subsystems from payload roles.',
          'Apply foundational DC electrical relationships.',
          'Identify frequency, wavelength, and line-of-sight geometry.',
          'Convert standard SI units and interpret mission lifecycle stages.',
        ],
        requiredCompetencies: [
          { key: 'intro_orbital_space_physics', name: 'Orbital Basics' },
          { key: 'intro_engineering_system_concepts', name: 'System Concepts' },
          { key: 'basic_dc_circuits_power', name: 'DC Circuits' },
          { key: 'signals_waves_telemetry_basics', name: 'Signals & Waves' },
          { key: 'scientific_units_mission_basics', name: 'SI Units' },
        ],
      },
    });
    assert.equal(satFallbackForm.topicConfigs.length, 5);
    assert.deepEqual(satFallbackForm.topicConfigs[0].learningObjectives, [
      'Relate gravitational attraction, altitude, and basic circular motion.',
    ]);
    assert.deepEqual(satFallbackForm.topicConfigs[1].learningObjectives, [
      'Distinguish support subsystems from payload roles.',
    ]);
    assert.deepEqual(satFallbackForm.topicConfigs[2].learningObjectives, [
      'Apply foundational DC electrical relationships.',
    ]);
    assert.deepEqual(satFallbackForm.topicConfigs[3].learningObjectives, [
      'Identify frequency, wavelength, and line-of-sight geometry.',
    ]);
    assert.deepEqual(satFallbackForm.topicConfigs[4].learningObjectives, [
      'Convert standard SI units and interpret mission lifecycle stages.',
    ]);
    assert.deepEqual(satFallbackForm.topicConfigs.map((t) => t.competencyKeys), [
      ['intro_orbital_space_physics'],
      ['intro_engineering_system_concepts'],
      ['basic_dc_circuits_power'],
      ['signals_waves_telemetry_basics'],
      ['scientific_units_mission_basics'],
    ]);

    // When fewer objectives exist than topics, remaining topics stay blank rather than cloning Objective 0
    const fewerObjConfigs = buildPositionalFallbackTopicConfigs(
      ['Topic A', 'Topic B', 'Topic C'],
      ['Only Objective 1'],
      [{ key: 'comp_a', name: 'Topic A Fundamentals' }]
    );
    assert.deepEqual(fewerObjConfigs.map((t) => t.learningObjectives), [['Only Objective 1'], [''], ['']]);

    const reviewPageSrc = fs.readFileSync(
      path.join(frontendRoot, 'src/features/admin/pages/admin/AiAssessmentReviewPage.jsx'),
      'utf8'
    );
    assert.match(reviewPageSrc, /Per-Attempt Generation & Failure Monitoring/);
    assert.match(reviewPageSrc, /Publish Assessment/);
    assert.match(reviewPageSrc, /Total Student Jobs/);
    assert.match(reviewPageSrc, /Ready Sets/);
    assert.match(reviewPageSrc, /Optional Subtopics/);
    // Partial regeneration & failed approval error propagation checks
    assert.match(reviewPageSrc, /f\?\.message \|\| f\?\.reason/);
    assert.match(reviewPageSrc, /failureItems\.length > 0/);
    // Outdated copy claiming manual review is unnecessary must be gone
    assert.doesNotMatch(reviewPageSrc, /No manual question editing or per-question approval is required/);

    const adminBadgeSrc = fs.readFileSync(
      path.join(frontendRoot, 'src/features/admin/components/common/StatusBadge.jsx'),
      'utf8'
    );
    assert.match(adminBadgeSrc, /DRAFT_AUTO:\s*'warning'/);
    assert.match(adminBadgeSrc, /DRAFT_AI:\s*'warning'/);
    assert.match(adminBadgeSrc, /ADMIN_VERIFIED:\s*'success'/);
    assert.match(adminBadgeSrc, /PARTIAL:\s*'warning'/);
    assert.match(adminBadgeSrc, /READY:\s*'success'/);
    assert.match(adminBadgeSrc, /NOT_READY:\s*'warning'/);
    assert.match(adminBadgeSrc, /INSUFFICIENT:\s*'warning'/);
    assert.match(adminBadgeSrc, /QUEUED:\s*'info'/);
    assert.match(adminBadgeSrc, /GENERATING:\s*'info'/);

    // StatusBadge SSR check in English & Arabic for newly added statuses
    const { default: AdminStatusBadge } = await vite.ssrLoadModule(
      '/src/features/admin/components/common/StatusBadge.jsx'
    );
    const enBadgeHtml = renderToStaticMarkup(
      React.createElement(
        I18nProvider,
        null,
        React.createElement('div', null,
          React.createElement(AdminStatusBadge, { status: 'READY' }),
          React.createElement(AdminStatusBadge, { status: 'NOT_READY' }),
          React.createElement(AdminStatusBadge, { status: 'INSUFFICIENT' }),
          React.createElement(AdminStatusBadge, { status: 'QUEUED' }),
          React.createElement(AdminStatusBadge, { status: 'GENERATING' })
        )
      )
    );
    assert.match(enBadgeHtml, />ready</);
    assert.match(enBadgeHtml, />not ready</);
    assert.match(enBadgeHtml, />insufficient</);
    assert.match(enBadgeHtml, />queued</);
    assert.match(enBadgeHtml, />generating</);

    const prevLocalStorage = globalThis.localStorage;
    try {
      globalThis.localStorage = { getItem: (k) => (k === 'egsa_lang' ? 'ar' : null) };
      const arBadgeHtml = renderToStaticMarkup(
        React.createElement(
          I18nProvider,
          null,
          React.createElement('div', null,
            React.createElement(AdminStatusBadge, { status: 'READY' }),
            React.createElement(AdminStatusBadge, { status: 'NOT_READY' }),
            React.createElement(AdminStatusBadge, { status: 'INSUFFICIENT' }),
            React.createElement(AdminStatusBadge, { status: 'QUEUED' }),
            React.createElement(AdminStatusBadge, { status: 'GENERATING' })
          )
        )
      );
      assert.match(arBadgeHtml, /جاهز للنشر/);
      assert.match(arBadgeHtml, /غير جاهز بعد/);
      assert.match(arBadgeHtml, /الأسئلة غير كافية/);
      assert.match(arBadgeHtml, /في قائمة الانتظار/);
      assert.match(arBadgeHtml, /جارٍ التوليد/);
    } finally {
      globalThis.localStorage = prevLocalStorage;
    }

    // Stage 2 API service contract check
    const { default: adminAiSvc } = await vite.ssrLoadModule(
      '/src/features/admin/services/api/aiAssessmentService.js'
    );
    for (const methodName of [
      'listBlueprints',
      'getBlueprintDetail',
      'saveDraftBlueprint',
      'generatePool',
      'getPoolStatus',
      'listPoolQuestions',
      'updatePoolQuestion',
      'deletePoolQuestion',
      'approvePoolQuestions',
      'regeneratePoolQuestions',
      'replacePoolQuestion',
      'publishBlueprint',
    ]) {
      assert.equal(typeof adminAiSvc[methodName], 'function', `Expected method ${methodName}`);
    }

    // Stage 2 AutomatedPoolDashboard SSR rendering with recent jobs & retry
    const stage2DashboardHtml = renderToStaticMarkup(
      React.createElement(AutomatedPoolDashboard, {
        canManage: true,
        isDirty: false,
        poolGeneration: {
          status: 'FAILED',
          totalGenerated: 14,
          rejectedCount: 2,
          duplicateCount: 1,
          completedAt: '2026-04-12T10:00:00.000Z',
        },
        poolSummary: {
          totalPoolCount: 11,
          draftCount: 8,
          verifiedCount: 3,
          acceptedCount: 3,
          targetPoolSize: 20,
          poolReadiness: 'INSUFFICIENT',
          canAssembleValidSet: false,
          byTopic: { Orbits: { approved: 3 } },
          byDifficultyDisplay: { Beginner: { approved: 2 }, Intermediate: { approved: 1 }, Advanced: { approved: 0 } },
          byType: { MCQ: { approved: 3 }, MULTI_SELECT: { approved: 0 }, TRUE_FALSE: { approved: 0 } },
        },
        recentJobs: [
          {
            jobId: 'job-fail-1',
            trigger: 'MANUAL',
            status: 'FAILED',
            targetCount: 10,
            acceptedCount: 4,
            rejectedCount: 1,
            duplicateCount: 1,
            lastError: 'Ollama model timeout while waiting for batch 3',
          },
        ],
      })
    );
    assert.match(stage2DashboardHtml, /Retry Pool Generation/);
    assert.match(stage2DashboardHtml, /DRAFT_AUTO \(Pending Review\)/);
    assert.match(stage2DashboardHtml, /ADMIN_VERIFIED \(Reviewed\)/);
    assert.match(stage2DashboardHtml, /Recent Generation Jobs/);
    assert.match(stage2DashboardHtml, /Ollama model timeout while waiting for batch 3/);

    // Stage 2 QuestionPoolManager SSR rendering (real backend deficit object shapes, null handling, snapshot clarity)
    const { default: QuestionPoolManager, formatDeficitMessage } = await vite.ssrLoadModule(
      '/src/features/admin/components/aiAssessment/QuestionPoolManager.jsx'
    );
    const { default: QuestionEditModal, validateQuestionEditForm } = await vite.ssrLoadModule(
      '/src/features/admin/components/aiAssessment/QuestionEditModal.jsx'
    );

    const sampleQuestions = [
      {
        _id: 'q-draft-1',
        type: 'MCQ',
        difficulty: 'Easy',
        competencyKey: 'orbits',
        topic: 'Keplerian Orbits',
        status: 'DRAFT_AUTO',
        prompt: 'Which law states that planets sweep out equal areas in equal times?',
        options: [
          'Kepler Second Law',
          'Kepler First Law',
          'Newton Third Law',
          'Snell Law of Optics',
        ],
        correctOptionIndex: 0,
        explanation: 'Kepler second law describes conservation of angular momentum in orbital motion.',
      },
      {
        _id: 'q-verified-1',
        type: 'TRUE_FALSE',
        difficulty: 'Medium',
        competencyKey: 'orbits',
        topic: 'Attitude Dynamics',
        status: 'ADMIN_VERIFIED',
        prompt: 'A three-axis stabilized spacecraft relies on reaction wheels for fine pointing control.',
        correctBoolean: true,
        explanation: 'Reaction wheels exchange angular momentum with the spacecraft bus for precise attitude control.',
      },
    ];

    // Real backend deficits shape: [{ dimension, key, missing }] + null/incomplete safety
    const poolManagerHtml = renderToStaticMarkup(
      React.createElement(QuestionPoolManager, {
        questions: sampleQuestions,
        pagination: { page: 1, limit: 10, total: 22, totalPages: 3 },
        poolSummary: {
          totalPoolCount: 22,
          draftCount: 12,
          verifiedCount: 10,
          acceptedCount: 10,
          targetPoolSize: 20,
          poolReadiness: 'NOT_READY',
          canAssembleValidSet: false,
          deficits: [
            { dimension: 'competency', key: 'orbits', missing: 3 },
            { dimension: 'difficulty', key: 'Hard', missing: 2 },
            { dimension: 'type', key: 'MCQ', missing: 1 },
            null,
            {},
          ],
        },
        poolGeneration: { totalGenerated: 24 },
        competencies: [{ key: 'orbits', name: 'Orbital Mechanics' }],
        canManage: true,
      })
    );
    assert.match(poolManagerHtml, /Search prompt, topic, explanation/);
    assert.match(poolManagerHtml, /Showing page 1 of 3 \(22 total question\(s\)\)/);
    assert.match(poolManagerHtml, /ADMIN_VERIFIED \(Reviewed\)/);
    assert.match(poolManagerHtml, /Publish Assessment/);
    assert.doesNotMatch(poolManagerHtml, /ADMIN_VERIFIED \(Live\)/);
    assert.doesNotMatch(poolManagerHtml, /Student-Ready/);
    assert.match(poolManagerHtml, /Approve Selected \(0\)/);
    assert.match(poolManagerHtml, /Approve All Valid Drafts \(12\)/);
    assert.match(poolManagerHtml, /Kepler Second Law/);
    assert.match(poolManagerHtml, /Correct Answer/);
    assert.match(poolManagerHtml, /Competency &quot;Orbital Mechanics&quot;: needs 3 more ADMIN_VERIFIED question\(s\)/);
    assert.match(poolManagerHtml, /Difficulty &quot;Advanced&quot;: needs 2 more ADMIN_VERIFIED question\(s\)/);
    assert.match(poolManagerHtml, /Question Type &quot;MCQ&quot;: needs 1 more ADMIN_VERIFIED question\(s\)/);
    assert.equal(formatDeficitMessage(null), 'Pool coverage gap detected.');

    // Stage 2 QuestionEditModal validator & SSR check (both DRAFT_AUTO & ADMIN_VERIFIED edit modes show Save Draft + Save & Verify)
    assert.match(
      validateQuestionEditForm({
        type: 'MCQ',
        prompt: 'Too short',
        options: ['A', 'B', 'C', 'D'],
        correctOptionIndex: 0,
        explanation: 'Detailed explanation exceeding fifteen characters.',
        competencyKey: 'orbits',
      }),
      /20 and 600/
    );
    assert.match(
      validateQuestionEditForm({
        type: 'MCQ',
        prompt: 'What is the primary propulsion advantage of a Hall-effect thruster?',
        options: ['High ISP', 'High ISP', 'Solid grain', 'Cold gas'],
        correctOptionIndex: 0,
        explanation: 'Hall thrusters offer high specific impulse for station keeping.',
        competencyKey: 'orbits',
      }),
      /distinct/i
    );
    const editDraftModalHtml = renderToStaticMarkup(
      React.createElement(QuestionEditModal, {
        isOpen: true,
        question: sampleQuestions[0],
        competencies: [{ key: 'orbits', name: 'Orbital Mechanics' }],
      })
    );
    assert.match(editDraftModalHtml, /Edit Assessment Question/);
    assert.match(editDraftModalHtml, /Save Changes \(Draft\)/);
    assert.match(editDraftModalHtml, /Save &amp; Verify \(ADMIN_VERIFIED\)/);

    const editVerifiedModalHtml = renderToStaticMarkup(
      React.createElement(QuestionEditModal, {
        isOpen: true,
        question: sampleQuestions[1],
        competencies: [{ key: 'orbits', name: 'Orbital Mechanics' }],
      })
    );
    assert.match(editVerifiedModalHtml, /Save Changes \(Draft\)/);
    assert.match(editVerifiedModalHtml, /Save &amp; Verify \(ADMIN_VERIFIED\)/);
  });

  it('distinguishes AI vs Fallback explanations, hides pre-submit keys/explanations, and renders History competency badges safely', async () => {
    const vite = await getVite();
    const { AiAssessmentResultView } = await vite.ssrLoadModule(
      '/src/features/student/pages/student/AiAssessmentResultPage.jsx'
    );
    const { AiAssessmentHistoryView } = await vite.ssrLoadModule(
      '/src/features/student/pages/student/AiAssessmentHistoryPage.jsx'
    );

    // 1) Fallback explanation + per-question AI vs Fallback + Apply Anyway still present
    const fallbackAttempt = {
      attemptId: 'att-fallback-1',
      attemptNumber: 2,
      status: 'SUBMITTED',
      submittedAt: '2026-12-10T10:00:00Z',
      passingThreshold: 70,
      course: { _id: 'c-orb', title: 'Orbital Mechanics Core', price: 2500, currency: 'EGP' },
      questions: [
        {
          questionId: 'q-ai',
          type: 'MCQ',
          competencyName: 'Kepler Laws',
          difficulty: 'Easy',
          prompt: 'What shape is a bound two-body orbit?',
          options: ['Ellipse', 'Square', 'Sine wave', 'Line'],
          maxPoints: 1,
          learningObjective: 'Identify conic section shapes of closed orbits',
          explanation: 'Bound two-body orbits under inverse-square gravity are ellipses.',
          explanationStatus: 'COMPLETED',
        },
        {
          questionId: 'q-fb',
          type: 'TRUE_FALSE',
          competencyName: 'Orbital Speed',
          difficulty: 'Medium',
          prompt: 'Orbital speed increases with orbital radius.',
          options: ['True', 'False'],
          maxPoints: 1,
          learningObjective: 'Relate orbital radius to circular orbital speed',
          explanation: 'Aligned learning objective (Orbital Speed): Relate orbital radius to circular orbital speed',
          explanationStatus: 'FALLBACK',
        },
      ],
      answers: [
        { questionId: 'q-ai', selectedIndex: 0, earnedPoints: 1, maxPoints: 1, isCorrect: true },
        { questionId: 'q-fb', booleanAnswer: true, earnedPoints: 0, maxPoints: 1, isCorrect: false },
      ],
      evaluation: {
        totalScore: 1,
        maxScore: 2,
        percentage: 50,
        readinessLevel: 'NEEDS_IMPROVEMENT',
        isPrepared: false,
        explanationStatus: 'FALLBACK',
        strengths: ['Adequate familiarity in Kepler Laws'],
        weaknesses: ['Review Orbital Speed'],
        missingCompetencies: ['Orbital Speed'],
        skillBreakdown: [
          { competencyKey: 'kep', competencyName: 'Kepler Laws', earnedPoints: 1, maxPoints: 1, percentage: 100, status: 'STRONG' },
          { competencyKey: 'vel', competencyName: 'Orbital Speed', earnedPoints: 0, maxPoints: 1, percentage: 0, status: 'GAP' },
        ],
        explanation: 'Deterministic score fallback summary.',
        detailedGapAnalysis: 'Focus on Orbital Speed objectives.',
      },
      recommendations: [],
    };

    const resultHtml = renderToStaticMarkup(
      React.createElement(
        MemoryRouter,
        null,
        React.createElement(AiAssessmentResultView, {
          attempt: fallbackAttempt,
          onApplyCourse: () => {},
          tx: (en) => en,
          fmtDate: () => 'Dec 10, 2026',
          fmtNumber: (n) => String(n),
        })
      )
    );

    assert.match(resultHtml, /Fallback Guidance \(Deterministic\)/);
    assert.match(resultHtml, /Question Review &amp; Explanations/);
    assert.match(resultHtml, /AI Explanation/);
    assert.match(resultHtml, /Learning-Objective Fallback/);
    assert.match(resultHtml, /Apply to Original Course Anyway/);

    // 2) Pre-submit IN_PROGRESS payload passed into ResultView must NOT reveal question explanations
    const preSubmitGuardHtml = renderToStaticMarkup(
      React.createElement(
        MemoryRouter,
        null,
        React.createElement(AiAssessmentResultView, {
          attempt: { ...fallbackAttempt, status: 'IN_PROGRESS' },
          onApplyCourse: () => {},
          tx: (en) => en,
          fmtDate: () => 'Dec 10, 2026',
          fmtNumber: (n) => String(n),
        })
      )
    );
    assert.doesNotMatch(preSubmitGuardHtml, /Question Review &amp; Explanations/);
    assert.doesNotMatch(preSubmitGuardHtml, /Bound two-body orbits under inverse-square gravity/);

    // 3) History view renders competency badges cleanly AND tolerates legacy missing breakdown/explanation
    const historyHtml = renderToStaticMarkup(
      React.createElement(
        MemoryRouter,
        null,
        React.createElement(AiAssessmentHistoryView, {
          filteredAttempts: [
            {
              attemptId: 'h-1',
              attemptNumber: 2,
              submittedAt: '2026-12-10T10:00:00Z',
              course: { _id: 'c-orb', title: 'Orbital Mechanics Core' },
              scoreDeltaFromPrevious: 15,
              evaluation: {
                percentage: 50,
                readinessLevel: 'NEEDS_IMPROVEMENT',
                explanationStatus: 'FALLBACK',
                skillBreakdown: fallbackAttempt.evaluation.skillBreakdown,
              },
              recommendations: [],
            },
            {
              attemptId: 'h-legacy',
              attemptNumber: 1,
              submittedAt: null,
              course: { _id: 'c-orb', title: 'Orbital Mechanics Core' },
              evaluation: { percentage: 35, readinessLevel: 'FOUNDATION_RECOMMENDED' },
              recommendations: [],
            },
          ],
          tx: (en) => en,
          fmtDate: () => 'Dec 10, 2026',
        })
      )
    );
    assert.match(historyHtml, /Kepler Laws: 100%/);
    assert.match(historyHtml, /Orbital Speed: 0%/);
    assert.match(historyHtml, /Fallback Summary/);
    assert.match(historyHtml, /35%/);
  });

  it('handles POOL_EXPANSION_IN_PROGRESS waiting state, displays topicConfigs, and preserves Skip & Apply on Intro page', async () => {
    const vite = await getVite();
    const { formatAiAssessmentError } = await vite.ssrLoadModule(
      '/src/features/student/services/aiAssessmentService.js'
    );
    const { MAX_EXPANSION_AUTO_RETRIES, GenerationJobStatusBanner } = await vite.ssrLoadModule(
      '/src/features/student/pages/student/AiAssessmentIntroPage.jsx'
    );

    // Stage 5: Render all 5 async generation job states (GENERATING, READY, FAILED, TIMEOUT, CANCELLED)
    for (const stCase of [
      { status: 'GENERATING', isQueued: false, match: /Preparing your personalized assessment\.\.\./ },
      { status: 'GENERATING', isQueued: true, match: /Your request is queued/ },
      { status: 'READY', match: /Your personalized assessment is ready/ },
      { status: 'FAILED', match: /Unable to Prepare Assessment/ },
      { status: 'TIMEOUT', match: /Preparation Timed Out/ },
      { status: 'CANCELLED', match: /Preparation Cancelled/ },
    ]) {
      const html = renderToStaticMarkup(
        React.createElement(GenerationJobStatusBanner, {
          jobState: { status: stCase.status, isQueued: stCase.isQueued, jobId: 'job-test-1' },
          onRetry: () => {},
          onCancel: () => {},
          onApplyDirectly: () => {},
          tx: (en) => en,
        })
      );
      assert.match(html, stCase.match);
      assert.doesNotMatch(html, /ollama|qwen|11434/i);
      if (stCase.status !== 'READY') {
        assert.match(html, /Skip &amp; Apply Anyway/);
      }
    }

    assert.equal(Number.isInteger(MAX_EXPANSION_AUTO_RETRIES) && MAX_EXPANSION_AUTO_RETRIES >= 3, true);
    assert.match(
      formatAiAssessmentError({ response: { status: 202, data: { code: 'POOL_EXPANSION_IN_PROGRESS' } } }),
      /preparing a fresh set of questions/i
    );

    const introSrc = fs.readFileSync(
      path.join(frontendRoot, 'src/features/student/pages/student/AiAssessmentIntroPage.jsx'),
      'utf8'
    );
    assert.match(introSrc, /POOL_EXPANSION_IN_PROGRESS/);
    assert.match(introSrc, /Preparing Fresh Question Set/);
    assert.match(introSrc, /Approved assessment is ready/);
    assert.match(introSrc, /Preparing your assessment/);
    assert.match(introSrc, /Assessment Topics & Learning Objectives/);
    assert.match(introSrc, /Skip Assessment & Apply Anyway/);
    assert.match(introSrc, /Apply to Course Directly/);
    assert.doesNotMatch(introSrc, /correctOptionIndex/);
    assert.doesNotMatch(introSrc, /expectedKeyPoints/);
    assert.doesNotMatch(introSrc, /ollama/i);
    assert.doesNotMatch(introSrc, /Generating (AI|Personalized) Questions/i);
  });

  it('never leaks Ollama internals to students and preserves Apply Anyway on zero-score failure', async () => {
    const vite = await getVite();
    const { AiAssessmentResultView } = await vite.ssrLoadModule(
      '/src/features/student/pages/student/AiAssessmentResultPage.jsx'
    );

    const studentFiles = [
      'src/features/student/pages/student/AiAssessmentIntroPage.jsx',
      'src/features/student/pages/student/AiAssessmentSessionPage.jsx',
      'src/features/student/pages/student/AiAssessmentResultPage.jsx',
      'src/features/student/pages/student/AiAssessmentHistoryPage.jsx',
      'src/features/student/services/aiAssessmentService.js',
    ];
    for (const rel of studentFiles) {
      const content = fs.readFileSync(path.join(frontendRoot, rel), 'utf8');
      assert.doesNotMatch(content, /ollama/i, `Student file ${rel} must not expose Ollama internals`);
    }

    // Zero-score failing attempt still gives direct access to Apply to Original Course Anyway
    let applyTriggered = false;
    const zeroScoreHtml = renderToStaticMarkup(
      React.createElement(
        MemoryRouter,
        null,
        React.createElement(AiAssessmentResultView, {
          attempt: {
            attemptId: 'att-zero',
            attemptNumber: 1,
            status: 'SUBMITTED',
            submittedAt: '2026-12-10T10:00:00Z',
            passingThreshold: 70,
            course: { _id: 'c-zero', title: 'Orbital Dynamics' },
            evaluation: {
              totalScore: 0,
              maxScore: 10,
              percentage: 0,
              readinessLevel: 'FOUNDATION_RECOMMENDED',
              isPrepared: false,
              explanationStatus: 'FALLBACK',
              explanation: 'Foundational review recommended.',
            },
            recommendations: [],
          },
          onApplyCourse: () => {
            applyTriggered = true;
          },
          tx: (en) => en,
          fmtDate: () => 'Dec 10, 2026',
          fmtNumber: (n) => String(n),
        })
      )
    );
    assert.equal(applyTriggered, false);
    assert.match(zeroScoreHtml, /0%/);
    assert.match(zeroScoreHtml, /Apply to Original Course Anyway/);

    // 67% ADEQUATE renders as "adequate" (never "Conditionally Ready"), GAP renders "needs review", STRONG renders "strong"
    const labelsHtml = renderToStaticMarkup(
      React.createElement(
        MemoryRouter,
        null,
        React.createElement(AiAssessmentResultView, {
          attempt: {
            attemptId: 'att-labels',
            attemptNumber: 1,
            status: 'SUBMITTED',
            submittedAt: '2026-12-10T10:00:00Z',
            passingThreshold: 70,
            course: { _id: 'c-sat', title: 'Satellite Systems Fundamentals' },
            evaluation: {
              totalScore: 9,
              maxScore: 13,
              percentage: 69,
              readinessLevel: 'NEEDS_IMPROVEMENT',
              isPrepared: false,
              explanationStatus: 'COMPLETED',
              explanation: 'You scored 69% overall.',
              qualityNotices: ['Flagged item separated from confirmed knowledge gaps.'],
              skillBreakdown: [
                { competencyKey: 'c1', competencyName: 'Scientific Units', earnedPoints: 2, maxPoints: 2, percentage: 100, status: 'STRONG' },
                { competencyKey: 'c2', competencyName: 'DC Circuits', earnedPoints: 2, maxPoints: 3, percentage: 67, status: 'ADEQUATE' },
                { competencyKey: 'c3', competencyName: 'Orbital Physics', earnedPoints: 0.67, maxPoints: 3, percentage: 22, status: 'GAP' },
              ],
            },
            recommendations: [],
          },
          onApplyCourse: () => {},
          tx: (en) => en,
          fmtDate: () => 'Dec 10, 2026',
          fmtNumber: (n) => String(n),
        })
      )
    );
    assert.match(labelsHtml, />strong</i);
    assert.match(labelsHtml, />adequate</i);
    assert.match(labelsHtml, />needs review</i);
    assert.doesNotMatch(labelsHtml, /Conditionally Ready/i);
    assert.doesNotMatch(labelsHtml, /Needs Information/i);
    assert.match(labelsHtml, /flagged for academic review/i);
  });
});
