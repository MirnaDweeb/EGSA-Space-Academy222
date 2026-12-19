const { describe, it, beforeEach, afterEach, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const mongoose = require('mongoose');
const { initDatabases, closeDatabases } = require('../src/config/database');
const app = require('../src/app');
const CourseCompetencyProfile = require('../src/modules/aiAssessment/models/CourseCompetencyProfile');
const AiAssessmentBlueprint = require('../src/modules/aiAssessment/models/AiAssessmentBlueprint');
const AiAssessmentQuestion = require('../src/modules/aiAssessment/models/AiAssessmentQuestion');
const AiGenerationJob = require('../src/modules/aiAssessment/models/AiGenerationJob');
const AiAssessmentBlueprintSnapshot = require('../src/modules/aiAssessment/models/AiAssessmentBlueprintSnapshot');
const AiAssessmentAttempt = require('../src/modules/aiAssessment/models/AiAssessmentAttempt');
const AiAssessmentConfig = require('../src/modules/aiAssessment/models/AiAssessmentConfig');
const AiGenerationLog = require('../src/modules/aiAssessment/models/AiGenerationLog');
const Application = require('../src/modules/student/models/Application');
const AuditLog = require('../src/modules/admin/models/AuditLog');
const { createStudentRouter } = require('../src/modules/aiAssessment/routes/studentRoutes');

const {
  verifyAiAssessmentAttemptIndexAtStartup,
} = require('../src/server');
const {
  parseArgs: parseMigrationArgs,
} = require('../src/modules/aiAssessment/scripts/ensureAttemptUniqueIndex');
const {
  AiProviderError,
  resolveProviderConfig,
  defaultOllamaQueue,
  parseStrictJson,
  generateStructuredJson,
} = require('../src/modules/aiAssessment/services/llmProviderService');
const {
  BlueprintServiceError,
  sanitizeQuestionForStudent,
  sanitizeAttemptForStudent,
  detectPrerequisiteCycle,
  assertProfileIsAdminVerified,
  getActivePublishedSnapshotForCourse,
  saveDraftProfileAndBlueprint,
  invalidateBlueprintApprovalIfVerified,
  approveCourseBlueprint,
} = require('../src/modules/aiAssessment/services/blueprintService');
const {
  QuestionPoolError,
  computePromptHash,
  computePromptBigrams,
  validateQuestionCandidate,
  evaluatePoolFeasibility,
  generateQuestionPoolBatch,
  replacePoolQuestion,
  computeQuestionSetSignature,
  selectQuestionSetFromSnapshot,
  validateGeneratedQuestions,
  generatePersonalizedQuestions,
} = require('../src/modules/aiAssessment/services/questionGenService');
const {
  resolveReadinessLevel,
  gradeObjectiveQuestion,
  validateShortAnswerGrades,
  validateGapAnalysisResponse,
  evaluateAttempt,
} = require('../src/modules/aiAssessment/services/gradingService');
const {
  recommendPrerequisiteCourses,
} = require('../src/modules/aiAssessment/services/recommendationService');
const {
  PILOT_COURSE_TITLES,
  buildPilotDraftForCourse,
  initializePilotBlueprints,
} = require('../src/modules/aiAssessment/scripts/initPilotBlueprints');

function makeSampleBlueprint() {
  return {
    _id: new mongoose.Types.ObjectId(),
    course: new mongoose.Types.ObjectId(),
    version: 1,
    questionCount: 5,
    timeLimitMinutes: 15,
    typeDistribution: { mcq: 2, multiSelect: 1, trueFalse: 1, shortAnswer: 1 },
    difficultyDistribution: { easy: 2, medium: 2, hard: 1 },
    passingThreshold: 70,
    readinessBands: { stronglyPreparedMin: 85, preparedMin: 70, needsImprovementMin: 50 },
    isActive: true,
  };
}

function makeSampleProfile(courseId, overrides = {}) {
  return {
    _id: new mongoose.Types.ObjectId(),
    course: courseId,
    levelTier: 2,
    category: 'Space Technologies',
    requiredCompetencies: [
      { key: 'rf_budget', name: 'RF Link Budget', description: 'Basic dB and path loss', weight: 1, minimumMastery: 60 },
      { key: 'telemetry', name: 'Telemetry Framing', description: 'Packet basics', weight: 1, minimumMastery: 60 },
    ],
    learningObjectives: ['Understand link budget fundamentals', 'Understand telemetry packet framing'],
    topicsCovered: ['RF Architecture', 'Data Protocols'],
    prerequisiteCourses: [],
    blueprintStatus: 'ADMIN_VERIFIED',
    approvalChecklist: {
      competenciesReviewed: true,
      learningObjectivesReviewed: true,
      questionBlueprintReviewed: true,
      prerequisitesReviewed: true,
    },
    approvedByAdminId: new mongoose.Types.ObjectId(),
    ...overrides,
  };
}

function makeValidAiQuestionsPayload() {
  return {
    questions: [
      {
        type: 'MCQ',
        competencyKey: 'rf_budget',
        competencyName: 'RF Link Budget',
        topic: 'RF Architecture',
        difficulty: 'Easy',
        prompt: 'What physical quantity does free-space path loss primarily depend on?',
        options: ['Distance and frequency', 'Solar array mass', 'Battery chemistry', 'Rotor paint color'],
        correctOptionIndex: 0,
      },
      {
        type: 'MCQ',
        competencyKey: 'telemetry',
        competencyName: 'Telemetry Framing',
        topic: 'Data Protocols',
        difficulty: 'Medium',
        prompt: 'Which field in a telemetry frame allows the ground station to detect bit errors?',
        options: ['Callsign', 'CRC / Frame Check Sequence', 'Antenna azimuth', 'Bus voltage'],
        correctOptionIndex: 1,
      },
      {
        type: 'MULTI_SELECT',
        competencyKey: 'rf_budget',
        competencyName: 'RF Link Budget',
        topic: 'RF Architecture',
        difficulty: 'Hard',
        prompt: 'Select TWO parameters that increase received signal power in a CubeSat downlink budget.',
        options: ['Higher transmit power', 'Higher antenna gain', 'Longer slant range', 'Higher atmospheric attenuation'],
        correctOptionIndices: [0, 1],
      },
      {
        type: 'TRUE_FALSE',
        competencyKey: 'telemetry',
        competencyName: 'Telemetry Framing',
        topic: 'Data Protocols',
        difficulty: 'Easy',
        prompt: 'Downlink Doppler shift occurs because of the relative velocity between the orbiting satellite and ground antenna.',
        options: ['True', 'False'],
        correctBoolean: true,
      },
      {
        type: 'SHORT_ANSWER',
        competencyKey: 'rf_budget',
        competencyName: 'RF Link Budget',
        topic: 'RF Architecture',
        difficulty: 'Medium',
        prompt: 'Explain briefly why link margin is included in a satellite communication link budget.',
        options: [],
        gradingRubric: 'Award full credit for explaining link margin accounts for unexpected rain/atmospheric fades and hardware losses.',
        expectedKeyPoints: ['Unexpected attenuation or fading', 'Hardware/pointing losses', 'Reliable signal reception'],
      },
    ],
  };
}

describe('Step 2 Unit Tests — Ollama Provider, VRAM Queue, Approval Enforcement, Security & Grading', () => {
  const savedEnv = {};
  const keys = [
    'NODE_ENV',
    'AI_PROVIDER',
    'AI_API_KEY',
    'AI_MODEL',
    'AI_TIMEOUT_MS',
    'AI_MAX_RETRIES',
    'OLLAMA_BASE_URL',
    'OLLAMA_MODEL',
    'OLLAMA_TIMEOUT_MS',
    'OLLAMA_MAX_TOKENS',
    'OLLAMA_MAX_CONCURRENCY',
    'OLLAMA_MAX_QUEUE',
    'OLLAMA_NUM_CTX',
    'OLLAMA_AUTH_TOKEN',
    'OLLAMA_ALLOW_LOCALHOST_IN_PROD',
  ];

  beforeEach(() => {
    for (const k of keys) savedEnv[k] = process.env[k];
    delete process.env.AI_PROVIDER;
    defaultOllamaQueue.reset();
  });

  afterEach(() => {
    defaultOllamaQueue.reset();
    for (const k of keys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  describe('1. Ollama configuration, dev/prod separation, error handling & VRAM queue', () => {
    it('resolves local development Ollama defaults (qwen2.5:3b) without requiring an API key', () => {
      process.env.NODE_ENV = 'development';
      delete process.env.AI_PROVIDER;
      delete process.env.OLLAMA_BASE_URL;
      delete process.env.OLLAMA_MODEL;
      const cfg = resolveProviderConfig();
      assert.equal(cfg.provider, 'ollama');
      assert.equal(cfg.baseUrl, 'http://localhost:11434');
      assert.equal(cfg.model, 'qwen2.5:3b');
      assert.equal(cfg.maxConcurrency, 1);
      assert.equal(cfg.numCtx, 4096);
    });

    it('recovers OLLAMA_BASE_URL and OLLAMA_MODEL from a backend .env file only when allowDotenvReload is true', () => {
      const fs = require('fs');
      const os = require('os');
      const path = require('path');
      process.env.NODE_ENV = 'production';
      delete process.env.OLLAMA_BASE_URL;
      delete process.env.OLLAMA_MODEL;
      delete process.env.AI_MAX_RETRIES;
      const tmpEnv = path.join(os.tmpdir(), `egsa-test-env-${Date.now()}.env`);
      fs.writeFileSync(
        tmpEnv,
        'AI_PROVIDER=ollama\nOLLAMA_BASE_URL=http://ollama-internal:11434\nOLLAMA_MODEL=qwen2.5:3b\nAI_MAX_RETRIES=0\n',
        'utf8'
      );
      try {
        // Default test-mode call stays isolated unless allowDotenvReload is true (dev/prod runtime)
        const isolated = resolveProviderConfig({ envFilePath: tmpEnv });
        assert.equal(isolated.baseUrl, '');

        const recovered = resolveProviderConfig({ envFilePath: tmpEnv, allowDotenvReload: true });
        assert.equal(recovered.provider, 'ollama');
        assert.equal(recovered.baseUrl, 'http://ollama-internal:11434');
        assert.equal(recovered.model, 'qwen2.5:3b');
        assert.equal(recovered.maxRetries, 0);
      } finally {
        fs.unlinkSync(tmpEnv);
      }
    });

    it('rejects missing/localhost OLLAMA_BASE_URL in production and rejects external AI providers with zero fallback', async () => {
      process.env.NODE_ENV = 'production';
      delete process.env.OLLAMA_BASE_URL;
      delete process.env.OLLAMA_ALLOW_LOCALHOST_IN_PROD;
      const logs = [];

      await assert.rejects(
        () =>
          generateStructuredJson({
            operation: 'QUESTION_GENERATION',
            systemInstruction: 'sys',
            userPrompt: 'usr',
            logWriter: async (l) => logs.push(l),
          }),
        (err) => err instanceof AiProviderError && err.code === 'AI_PROVIDER_NOT_CONFIGURED' && err.statusCode === 503
      );
      assert.equal(logs.length, 1);
      assert.equal(logs[0].status, 'FAILED');

      process.env.OLLAMA_BASE_URL = 'http://localhost:11434';
      await assert.rejects(
        () =>
          generateStructuredJson({
            operation: 'QUESTION_GENERATION',
            systemInstruction: 'sys',
            userPrompt: 'usr',
            logWriter: async () => {},
          }),
        (err) => err instanceof AiProviderError && err.code === 'AI_PROVIDER_NOT_CONFIGURED' && err.statusCode === 503
      );

      // Setting AI_PROVIDER=gemini must fail cleanly without calling any external endpoint
      process.env.AI_PROVIDER = 'gemini';
      await assert.rejects(
        () =>
          generateStructuredJson({
            operation: 'QUESTION_GENERATION',
            systemInstruction: 'sys',
            userPrompt: 'usr',
            logWriter: async () => {},
          }),
        (err) => err instanceof AiProviderError && err.code === 'AI_UNSUPPORTED_PROVIDER' && err.statusCode === 500
      );
    });

    it('sends optional OLLAMA_AUTH_TOKEN in Authorization header only and handles missing model, unreachable host, auth error & timeout', async () => {
      process.env.NODE_ENV = 'production';
      process.env.OLLAMA_BASE_URL = 'http://ollama-private:11434';
      process.env.OLLAMA_MODEL = 'qwen2.5:3b';
      process.env.OLLAMA_AUTH_TOKEN = 'private-ollama-token-never-logged';
      process.env.AI_MAX_RETRIES = '0';

      // Auth error on /api/tags must not leak token
      await assert.rejects(
        () =>
          generateStructuredJson({
            operation: 'QUESTION_GENERATION',
            systemInstruction: 'sys',
            userPrompt: 'usr',
            fetchImpl: async (url, init) => {
              assert.equal(url.includes('private-ollama-token-never-logged'), false);
              assert.equal(init.headers.Authorization, 'Bearer private-ollama-token-never-logged');
              return { ok: false, status: 401, json: async () => ({}) };
            },
            logWriter: async () => {},
          }),
        (err) =>
          err instanceof AiProviderError &&
          err.code === 'AI_PROVIDER_AUTH_ERROR' &&
          !err.message.includes('private-ollama-token-never-logged')
      );

      // Missing model in /api/tags -> 503 AI_MODEL_UNAVAILABLE
      await assert.rejects(
        () =>
          generateStructuredJson({
            operation: 'QUESTION_GENERATION',
            systemInstruction: 'sys',
            userPrompt: 'usr',
            fetchImpl: async (url) => {
              if (String(url).endsWith('/api/tags')) {
                return { ok: true, json: async () => ({ models: [{ name: 'llama3.2:1b' }] }) };
              }
              throw new Error('Should not call /api/chat when model is missing');
            },
            logWriter: async () => {},
          }),
        (err) => err instanceof AiProviderError && err.code === 'AI_MODEL_UNAVAILABLE' && err.statusCode === 503
      );

      // Unreachable Ollama -> 503 AI_PROVIDER_UNAVAILABLE
      await assert.rejects(
        () =>
          generateStructuredJson({
            operation: 'QUESTION_GENERATION',
            systemInstruction: 'sys',
            userPrompt: 'usr',
            fetchImpl: async () => {
              throw new Error('ECONNREFUSED');
            },
            logWriter: async () => {},
          }),
        (err) => err instanceof AiProviderError && err.code === 'AI_PROVIDER_UNAVAILABLE' && err.statusCode === 503
      );

      // AbortError -> 504 AI_PROVIDER_TIMEOUT
      await assert.rejects(
        () =>
          generateStructuredJson({
            operation: 'QUESTION_GENERATION',
            systemInstruction: 'sys',
            userPrompt: 'usr',
            fetchImpl: async () => {
              const e = new Error('The operation was aborted');
              e.name = 'AbortError';
              throw e;
            },
            logWriter: async () => {},
          }),
        (err) => err instanceof AiProviderError && err.code === 'AI_PROVIDER_TIMEOUT' && err.statusCode === 504
      );
    });

    it('executes concurrent requests in strict FIFO order with maxConcurrency=1', async () => {
      process.env.NODE_ENV = 'test';
      process.env.OLLAMA_BASE_URL = 'http://localhost:11434';
      process.env.OLLAMA_MODEL = 'qwen2.5:3b';
      process.env.OLLAMA_MAX_CONCURRENCY = '1';
      process.env.OLLAMA_MAX_QUEUE = '5';
      process.env.AI_MAX_RETRIES = '0';

      const executionOrder = [];
      let activeChats = 0;
      let peakActiveChats = 0;
      const gates = [];

      const makeFetchFor = (id) => async (url) => {
        if (String(url).endsWith('/api/tags')) {
          return { ok: true, json: async () => ({ models: [{ name: 'qwen2.5:3b' }] }) };
        }
        activeChats += 1;
        peakActiveChats = Math.max(peakActiveChats, activeChats);
        executionOrder.push(id);
        await new Promise((resolve) => gates.push(resolve));
        activeChats -= 1;
        return {
          ok: true,
          json: async () => ({
            message: { content: JSON.stringify({ id }) },
            prompt_eval_count: 10,
            eval_count: 5,
          }),
        };
      };

      const p1 = generateStructuredJson({
        operation: 'QUESTION_GENERATION',
        systemInstruction: 'sys',
        userPrompt: '1',
        fetchImpl: makeFetchFor(1),
        logWriter: async () => {},
      });
      const p2 = generateStructuredJson({
        operation: 'QUESTION_GENERATION',
        systemInstruction: 'sys',
        userPrompt: '2',
        fetchImpl: makeFetchFor(2),
        logWriter: async () => {},
      });
      const p3 = generateStructuredJson({
        operation: 'QUESTION_GENERATION',
        systemInstruction: 'sys',
        userPrompt: '3',
        fetchImpl: makeFetchFor(3),
        logWriter: async () => {},
      });

      // Wait until task 1 enters /api/chat and tasks 2 & 3 are waiting in FIFO queue
      await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(executionOrder, [1]);
      assert.equal(defaultOllamaQueue.getStats().active, 1);
      assert.equal(defaultOllamaQueue.getStats().waiting, 2);

      gates.shift()();
      await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(executionOrder, [1, 2]);

      gates.shift()();
      await new Promise((r) => setTimeout(r, 20));
      assert.deepEqual(executionOrder, [1, 2, 3]);

      gates.shift()();
      const results = await Promise.all([p1, p2, p3]);
      assert.equal(peakActiveChats, 1);
      assert.deepEqual(results.map((r) => r.data.id), [1, 2, 3]);
      assert.deepEqual(defaultOllamaQueue.getStats(), { active: 0, waiting: 0 });
    });

    it('rejects excess concurrent requests immediately with 503 AI_QUEUE_FULL and recovers cleanly after timeout/provider errors', async () => {
      process.env.NODE_ENV = 'test';
      process.env.OLLAMA_BASE_URL = 'http://localhost:11434';
      process.env.OLLAMA_MODEL = 'qwen2.5:3b';
      process.env.OLLAMA_MAX_CONCURRENCY = '1';
      process.env.OLLAMA_MAX_QUEUE = '1';
      process.env.AI_MAX_RETRIES = '0';

      let releaseFirst;
      const p1 = generateStructuredJson({
        operation: 'QUESTION_GENERATION',
        systemInstruction: 'sys',
        userPrompt: 'hold',
        fetchImpl: async (url) => {
          if (String(url).endsWith('/api/tags')) {
            return { ok: true, json: async () => ({ models: [{ name: 'qwen2.5:3b' }] }) };
          }
          await new Promise((resolve) => {
            releaseFirst = resolve;
          });
          const abortErr = new Error('Timed out');
          abortErr.name = 'AbortError';
          throw abortErr;
        },
        logWriter: async () => {},
      });

      // Wait until p1 holds the single active slot
      await new Promise((r) => setTimeout(r, 15));

      // p2 occupies the 1 waiting queue slot and fails with provider error
      const p2 = generateStructuredJson({
        operation: 'QUESTION_GENERATION',
        systemInstruction: 'sys',
        userPrompt: 'provider-fail',
        fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({}) }),
        logWriter: async () => {},
      });

      // p3 exceeds maxQueue=1 -> must fail immediately with 503 AI_QUEUE_FULL
      await assert.rejects(
        () =>
          generateStructuredJson({
            operation: 'QUESTION_GENERATION',
            systemInstruction: 'sys',
            userPrompt: 'overflow',
            fetchImpl: async () => {
              throw new Error('Should not execute when queue is full');
            },
            logWriter: async () => {},
          }),
        (err) => err instanceof AiProviderError && err.code === 'AI_QUEUE_FULL' && err.statusCode === 503
      );

      releaseFirst();
      await assert.rejects(() => p1, (err) => err.code === 'AI_PROVIDER_TIMEOUT' && err.statusCode === 504);
      await assert.rejects(() => p2, (err) => err.code === 'AI_PROVIDER_UNAVAILABLE' && err.statusCode === 503);

      // Queue must have recovered completely (active: 0, waiting: 0) and accept new requests
      assert.deepEqual(defaultOllamaQueue.getStats(), { active: 0, waiting: 0 });
      const recovered = await generateStructuredJson({
        operation: 'QUESTION_GENERATION',
        systemInstruction: 'sys',
        userPrompt: 'recover',
        fetchImpl: async (url) => {
          if (String(url).endsWith('/api/tags')) {
            return { ok: true, json: async () => ({ models: [{ name: 'qwen2.5:3b' }] }) };
          }
          return {
            ok: true,
            json: async () => ({
              message: { content: JSON.stringify({ ok: true }) },
              prompt_eval_count: 12,
              eval_count: 4,
            }),
          };
        },
        logWriter: async () => {},
      });
      assert.equal(recovered.data.ok, true);
      assert.equal(recovered.metadata.provider, 'ollama');
      assert.equal(recovered.metadata.model, 'qwen2.5:3b');
      assert.equal(recovered.metadata.tokenUsage.totalTokens, 16);
    });
  });

  describe('2. Malformed AI responses, retries & strict schema validation', () => {
    it('retries once on malformed JSON and succeeds when subsequent response is valid', async () => {
      process.env.AI_PROVIDER = 'ollama';
      process.env.OLLAMA_BASE_URL = 'http://localhost:11434';
      process.env.OLLAMA_MODEL = 'qwen2.5:3b';
      process.env.AI_MAX_RETRIES = '1';

      const blueprint = makeSampleBlueprint();
      const profile = makeSampleProfile(blueprint.course);
      const logs = [];
      let chatCalls = 0;

      const res = await generateStructuredJson({
        operation: 'QUESTION_GENERATION',
        courseId: blueprint.course,
        systemInstruction: 'sys',
        userPrompt: 'usr',
        validateSchema: (raw) => validateGeneratedQuestions(raw, { blueprint, profile }),
        fetchImpl: async (url) => {
          if (String(url).endsWith('/api/tags')) {
            return { ok: true, json: async () => ({ models: [{ name: 'qwen2.5:3b' }] }) };
          }
          chatCalls += 1;
          if (chatCalls === 1) {
            return {
              ok: true,
              json: async () => ({
                message: { content: '{bad json' },
              }),
            };
          }
          return {
            ok: true,
            json: async () => ({
              message: { content: JSON.stringify(makeValidAiQuestionsPayload()) },
              prompt_eval_count: 100,
              eval_count: 250,
            }),
          };
        },
        logWriter: async (l) => logs.push(l),
      });

      assert.equal(chatCalls, 2);
      assert.equal(res.data.length, 5);
      assert.equal(logs[0].status, 'VALIDATION_RETRY');
      assert.equal(logs[1].status, 'SUCCESS');
    });

    it('rejects unapproved competencyKey, out-of-range answer index, wrong distribution, or repeated prompts', () => {
      const blueprint = makeSampleBlueprint();
      const profile = makeSampleProfile(blueprint.course);

      // Bad competencyKey
      const badComp = makeValidAiQuestionsPayload();
      badComp.questions[0].competencyKey = 'invented_skill';
      assert.throws(() => validateGeneratedQuestions(badComp, { blueprint, profile }), /unverified competencyKey/i);

      // Out-of-bounds index
      const badIndex = makeValidAiQuestionsPayload();
      badIndex.questions[0].correctOptionIndex = 9;
      assert.throws(() => validateGeneratedQuestions(badIndex, { blueprint, profile }), /out-of-range correctOptionIndex/i);

      // Wrong type distribution
      const badDist = makeValidAiQuestionsPayload();
      badDist.questions[3] = { ...badDist.questions[0], prompt: 'Another unique MCQ prompt about antenna impedance matching' };
      assert.throws(() => validateGeneratedQuestions(badDist, { blueprint, profile }), /distribution mismatch/i);

      // Repeated prior prompts (>20% of 5 = >1)
      const valid = makeValidAiQuestionsPayload();
      assert.throws(
        () =>
          validateGeneratedQuestions(valid, {
            blueprint,
            profile,
            previousPrompts: [valid.questions[0].prompt, valid.questions[1].prompt],
          }),
        /repeated 2 previously asked questions/i
      );
    });
  });

  describe('3. Service-layer ADMIN_VERIFIED approval enforcement & DAG cycle protection', () => {
    it('blocks DRAFT_AUTO or incomplete checklist profiles in service layer even without Mongoose hooks', async () => {
      const blueprint = makeSampleBlueprint();
      const draftProfile = makeSampleProfile(blueprint.course, { blueprintStatus: 'DRAFT_AUTO' });
      assert.throws(() => assertProfileIsAdminVerified(draftProfile, blueprint), /pending administrator review/i);

      await assert.rejects(
        () =>
          generatePersonalizedQuestions({
            studentId: new mongoose.Types.ObjectId(),
            course: { _id: blueprint.course, title: 'CubeSat Telemetry' },
            profile: draftProfile,
            blueprint,
          }),
        /pending administrator review/i
      );

      const incompleteChecklist = makeSampleProfile(blueprint.course, {
        approvalChecklist: {
          competenciesReviewed: true,
          learningObjectivesReviewed: true,
          questionBlueprintReviewed: true,
          prerequisitesReviewed: false,
        },
      });
      assert.throws(() => assertProfileIsAdminVerified(incompleteChecklist, blueprint), /checklist is incomplete/i);
    });

    it('rejects automatic or incomplete admin approval in approveCourseBlueprint', async () => {
      await assert.rejects(
        () =>
          approveCourseBlueprint({
            courseId: new mongoose.Types.ObjectId(),
            adminId: null,
            approvalChecklist: {
              competenciesReviewed: true,
              learningObjectivesReviewed: true,
              questionBlueprintReviewed: true,
              prerequisitesReviewed: true,
            },
          }),
        /valid administrator ID is required/i
      );

      await assert.rejects(
        () =>
          approveCourseBlueprint({
            courseId: new mongoose.Types.ObjectId(),
            adminId: new mongoose.Types.ObjectId(),
            approvalChecklist: {
              competenciesReviewed: true,
              learningObjectivesReviewed: false,
              questionBlueprintReviewed: true,
              prerequisitesReviewed: true,
            },
          }),
        /requires reviewing competencies, learning objectives, question blueprint, and prerequisite/i
      );
    });

    it('detects direct self-loops and multi-hop prerequisite cycles', () => {
      assert.throws(() => detectPrerequisiteCycle('A', ['A'], new Map()), /cannot list itself/i);

      const edges = new Map([
        ['B', ['C']],
        ['C', ['A']],
      ]);
      assert.throws(() => detectPrerequisiteCycle('A', ['B'], edges), /Circular prerequisite/i);

      assert.doesNotThrow(() => detectPrerequisiteCycle('D', ['B'], edges));
    });
  });

  describe('4. Student answer-key leakage prevention', () => {
    it('strips answer keys, grading rubrics, and expectedKeyPoints in all student sanitizers', () => {
      const validQuestions = validateGeneratedQuestions(makeValidAiQuestionsPayload(), {
        blueprint: makeSampleBlueprint(),
        profile: makeSampleProfile(new mongoose.Types.ObjectId()),
      });

      for (const q of validQuestions) {
        const sanitized = sanitizeQuestionForStudent(q);
        assert.equal('correctOptionIndex' in sanitized, false);
        assert.equal('correctOptionIndices' in sanitized, false);
        assert.equal('correctBoolean' in sanitized, false);
        assert.equal('gradingRubric' in sanitized, false);
        assert.equal('expectedKeyPoints' in sanitized, false);
      }

      const attemptObj = {
        _id: new mongoose.Types.ObjectId(),
        course: new mongoose.Types.ObjectId(),
        blueprintVersion: 1,
        attemptNumber: 1,
        status: 'IN_PROGRESS',
        startedAt: new Date(),
        expiresAt: new Date(Date.now() + 900000),
        timeLimitMinutes: 15,
        passingThresholdSnapshot: 70,
        questions: validQuestions,
        answers: [],
        evaluation: { percentage: 100 }, // should NEVER be exposed while IN_PROGRESS
      };

      const studentView = sanitizeAttemptForStudent(attemptObj, { includeResults: true });
      assert.equal('evaluation' in studentView, false);
      assert.equal('recommendations' in studentView, false);
      for (const q of studentView.questions) {
        assert.equal(q.correctOptionIndex, undefined);
        assert.equal(q.correctOptionIndices, undefined);
        assert.equal(q.correctBoolean, undefined);
        assert.equal(q.gradingRubric, undefined);
        assert.equal(q.expectedKeyPoints, undefined);
      }
    });
  });

  describe('5. Hybrid grading, scoring bounds & competency recommendations', () => {
    it('grades MCQ, TRUE_FALSE, and MULTI_SELECT deterministically and resolves readiness bands', () => {
      const questions = validateGeneratedQuestions(makeValidAiQuestionsPayload(), {
        blueprint: makeSampleBlueprint(),
        profile: makeSampleProfile(new mongoose.Types.ObjectId()),
      });

      const mcqCorrect = gradeObjectiveQuestion(questions[0], { selectedIndex: 0 });
      assert.equal(mcqCorrect.isCorrect, true);
      assert.equal(mcqCorrect.earnedPoints, 1);

      const multiPartial = gradeObjectiveQuestion(questions[2], { selectedIndices: [0] });
      assert.equal(multiPartial.isCorrect, false);
      assert.equal(multiPartial.earnedPoints, 1); // 1 of 2 correct * 2 maxPoints = 1

      const multiWrongNetZero = gradeObjectiveQuestion(questions[2], { selectedIndices: [2, 3] });
      assert.equal(multiWrongNetZero.earnedPoints, 0);

      const tfCorrect = gradeObjectiveQuestion(questions[3], { booleanAnswer: true });
      assert.equal(tfCorrect.isCorrect, true);

      assert.equal(resolveReadinessLevel(90), 'STRONGLY_PREPARED');
      assert.equal(resolveReadinessLevel(75), 'PREPARED');
      assert.equal(resolveReadinessLevel(55), 'NEEDS_IMPROVEMENT');
      assert.equal(resolveReadinessLevel(40), 'FOUNDATION_RECOMMENDED');
    });

    it('rejects out-of-bounds short-answer AI grades and invented recommendation courseIds', () => {
      assert.throws(
        () =>
          validateShortAnswerGrades(
            { grades: [{ questionId: 'q5', earnedPoints: 5, feedback: 'Great' }] },
            [{ questionId: 'q5', maxPoints: 3 }]
          ),
        /Out-of-bounds score/i
      );

      const allowed = new Set(['6ad68d5c553bc1845e038677']);
      const parsedGap = validateGapAnalysisResponse(
        {
          strengths: ['Good RF intuition'],
          weaknesses: ['Needs telemetry framing practice'],
          explanation: 'Your score indicates foundational review would help.',
          detailedGapAnalysis: 'Focus on packet framing and link margin concepts.',
          recommendationReasons: [
            { courseId: '6ad68d5c553bc1845e038677', reason: 'Covers telemetry and EPS fundamentals.' },
            { courseId: 'invented-course-id', reason: 'Should be ignored.' },
          ],
        },
        allowed
      );
      assert.equal(parsedGap.reasonsByCourseId.has('6ad68d5c553bc1845e038677'), true);
      assert.equal(parsedGap.reasonsByCourseId.has('invented-course-id'), false);
    });

    it('evaluates full attempt via Ollama provider mock and produces skill breakdown + recommendations', async () => {
      process.env.AI_PROVIDER = 'ollama';
      process.env.OLLAMA_BASE_URL = 'http://localhost:11434';
      process.env.OLLAMA_MODEL = 'qwen2.5:3b';

      const blueprint = makeSampleBlueprint();
      const profile = makeSampleProfile(blueprint.course);
      const questions = validateGeneratedQuestions(makeValidAiQuestionsPayload(), { blueprint, profile });
      const prereqCourseId = new mongoose.Types.ObjectId('6ad68d5c553bc1845e038677');

      const attempt = {
        _id: new mongoose.Types.ObjectId(),
        course: blueprint.course,
        questions,
        passingThresholdSnapshot: 70,
        readinessBandsSnapshot: blueprint.readinessBands,
        aiMetadata: { provider: 'ollama', model: 'qwen2.5:3b' },
      };

      const submittedAnswers = [
        { questionId: questions[0].questionId, selectedIndex: 3 }, // wrong
        { questionId: questions[1].questionId, selectedIndex: 0 }, // wrong
        { questionId: questions[2].questionId, selectedIndices: [0] }, // partial 1/2
        { questionId: questions[3].questionId, booleanAnswer: false }, // wrong
        { questionId: questions[4].questionId, textAnswer: 'Link margin covers weather fading.' },
      ];

      let callNum = 0;
      const evalRes = await evaluateAttempt({
        attempt,
        course: { _id: blueprint.course, title: 'CubeSat Telemetry & Ground Stations', category: 'Space Technologies', level: 'Core Skills', levelTier: 2 },
        profile,
        submittedAnswers,
        recommendFn: async () => [
          {
            courseId: prereqCourseId,
            course: prereqCourseId,
            title: 'Satellite Systems Fundamentals',
            category: 'Space Technologies',
            level: 'Awareness / Fundamentals',
            levelTier: 1,
            duration: 5,
            durationUnit: 'Days',
            price: 1500,
            currency: 'EGP',
            missingCompetencies: ['RF Link Budget', 'Telemetry Framing'],
            reason: 'Covers foundational satellite subsystems and telemetry.',
            priority: 1,
            isEligible: true,
          },
        ],
        fetchImpl: async (url) => {
          if (String(url).endsWith('/api/tags')) {
            return { ok: true, json: async () => ({ models: [{ name: 'qwen2.5:3b' }] }) };
          }
          callNum += 1;
          if (callNum === 1) {
            return {
              ok: true,
              json: async () => ({
                message: {
                  content: JSON.stringify({
                    grades: [
                      {
                        questionId: questions[4].questionId,
                        earnedPoints: 1.5,
                        feedback: 'Mentioned atmospheric fading; also note hardware/pointing margin.',
                      },
                    ],
                  }),
                },
              }),
            };
          }
          return {
            ok: true,
            json: async () => ({
              message: {
                content: JSON.stringify({
                  strengths: ['Basic awareness of atmospheric attenuation'],
                  weaknesses: ['Telemetry framing and RF link equations'],
                  explanation: 'Your assessment identified foundational gaps in RF Link Budget and Telemetry Framing.',
                  detailedGapAnalysis: 'Strengthen link budget math and packet structures before beginning CubeSat Telemetry.',
                  recommendationReasons: [
                    {
                      courseId: prereqCourseId.toString(),
                      reason: 'Satellite Systems Fundamentals introduces RF link budgets and telemetry framing.',
                    },
                  ],
                }),
              },
            }),
          };
        },
        logWriter: async () => {},
      });

      assert.equal(callNum, 2);
      assert.equal(evalRes.evaluation.explanationStatus, 'COMPLETED');
      assert.equal(evalRes.evaluation.isPrepared, false);
      assert.equal(evalRes.evaluation.readinessLevel, 'FOUNDATION_RECOMMENDED');
      assert.equal(evalRes.evaluation.missingCompetencies.length, 2);
      assert.equal(evalRes.recommendations.length, 1);
      assert.equal(evalRes.recommendations[0].title, 'Satellite Systems Fundamentals');
      assert.equal(evalRes.recommendations[0].price, 1500);
    });

    it('recommends nearest real catalog prerequisite instead of blindly dropping to Level 1', async () => {
      const lvl1Id = new mongoose.Types.ObjectId();
      const lvl2Id = new mongoose.Types.ObjectId();
      const lvl4Id = new mongoose.Types.ObjectId();

      const targetCourse = {
        _id: lvl4Id,
        title: 'Advanced Satellite EPS',
        mandatoryPrerequisites: [lvl2Id],
        recommendedPreviousCourses: [],
      };
      const targetProfile = makeSampleProfile(lvl4Id, {
        levelTier: 4,
        prerequisiteCourses: [
          { course: lvl2Id, relationType: 'FOUNDATIONAL', coversCompetencies: ['RF Link Budget'], rationale: 'Direct Level 2 prerequisite' },
        ],
      });

      const lvl2Profile = makeSampleProfile(lvl2Id, {
        levelTier: 2,
        prerequisiteCourses: [
          { course: lvl1Id, relationType: 'RECOMMENDED', coversCompetencies: ['RF Link Budget'], rationale: 'Level 1 foundation' },
        ],
      });
      const lvl1Profile = makeSampleProfile(lvl1Id, { levelTier: 1 });

      const fakeCourses = [
        { _id: lvl2Id, title: 'CubeSat Telemetry & Ground Stations', category: 'Space Technologies', level: 'Core Skills', levelTier: 2, duration: 10, durationUnit: 'Days', price: 3500, currency: 'EGP', status: 'Open', published: true, isActive: true },
        { _id: lvl1Id, title: 'Satellite Systems Fundamentals', category: 'Space Technologies', level: 'Awareness / Fundamentals', levelTier: 1, duration: 5, durationUnit: 'Days', price: 1500, currency: 'EGP', status: 'Open', published: true, isActive: true },
      ];

      const ProfileModel = {
        find: () => ({
          select: () => ({
            lean: async () => [lvl2Profile, lvl1Profile],
          }),
        }),
      };
      const CourseModel = {
        find: (q) => ({
          lean: async () => fakeCourses.filter((c) => q._id.$in.map(String).includes(String(c._id))),
        }),
      };

      const recs = await recommendPrerequisiteCourses({
        course: targetCourse,
        profile: targetProfile,
        missingCompetencies: ['RF Link Budget'],
        CourseModel,
        ProfileModel,
        fitChecker: async () => ({ result: 'Eligible' }),
      });

      assert.equal(recs.length, 2);
      // Nearest Level 2 prerequisite ranked priority 1 ahead of Level 1
      assert.equal(String(recs[0].courseId), String(lvl2Id));
      assert.equal(recs[0].priority, 1);
    });
  });

  describe('Step 3 API Tests — Auth, RBAC, Division Scope, Ownership Isolation, Rate Limit & Apply Anyway Non-Interference', () => {
    let server;
    let baseUrl;
    let tokStudentA;
    let tokStudentB;
    let tokInstructor;
    let tokSuperAdmin;
    let tokPreUniAdmin;
    const createdAttemptIds = [];
    const createdAuditIds = [];
    let testCourseId;
    let hadExistingProfile = false;
    let originalFetch;

    async function apiCall(path, { method = 'GET', token = null, body = null } = {}) {
      const res = await originalFetch(`${baseUrl}${path}`, {
        method,
        headers: {
          ...(body !== null ? { 'Content-Type': 'application/json' } : {}),
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        ...(body !== null ? { body: JSON.stringify(body) } : {}),
      });
      const json = await res.json().catch(() => ({}));
      return { status: res.status, json };
    }

    async function login(path, email, password) {
      const r = await apiCall(path, { method: 'POST', body: { email, password } });
      assert.equal(r.status, 200, `Login failed on ${path} for ${email}: ${JSON.stringify(r.json)}`);
      return r.json.data?.accessToken || r.json.data?.token;
    }

    it('enforces auth, RBAC, division scope, validation, approval gate, ownership isolation, and rate limiting over HTTP', async () => {
      originalFetch = globalThis.fetch;
      await initDatabases();
      server = http.createServer(app);
      await new Promise((res) => server.listen(0, '127.0.0.1', res));
      baseUrl = `http://127.0.0.1:${server.address().port}`;

      // Authenticate existing demo accounts (read-only)
      [tokStudentA, tokStudentB, tokInstructor, tokSuperAdmin, tokPreUniAdmin] = await Promise.all([
        login('/api/auth/login', 'demo.student@egsa.invalid', 'EgsaDemoStudent2026!'),
        login('/api/auth/login', 'sara.demo@egsa-academy.example', 'Password123!'),
        login('/api/v1/auth/login', 'demo.instructor@egsa.invalid', 'EgsaDemoInstructor2026!'),
        login('/admin-api/auth/login', 'superadmin@esa.dev', 'Password123!'),
        login('/admin-api/auth/login', 'preuni.admin@esa.dev', 'Password123!'),
      ]);

      // Use Orbital Mechanics (UNIVERSITY, Open, published) as isolated API test target
      testCourseId = new mongoose.Types.ObjectId('6ad68d5c553bc1845e0386a0');
      const existingProf = await CourseCompetencyProfile.findOne({ course: testCourseId }).lean();
      hadExistingProfile = !!existingProf;
      assert.equal(hadExistingProfile, false, 'Expected Orbital Mechanics to have no profile before test cleanup');

      try {
        // 1. Unauthenticated access blocked (401)
        const unauth1 = await apiCall('/api/ai-assessment/eligible-courses');
        assert.equal(unauth1.status, 401);
        const unauth2 = await apiCall('/api/ai-assessment/start', { method: 'POST', body: { courseId: String(testCourseId) } });
        assert.equal(unauth2.status, 401);
        const unauthAdmin = await apiCall('/admin-api/ai-assessment/analytics');
        assert.equal(unauthAdmin.status, 401);

        // 2. Cross-role isolation (401/403)
        const instToStudent = await apiCall('/api/ai-assessment/eligible-courses', { token: tokInstructor });
        assert.equal([401, 403].includes(instToStudent.status), true);
        const studentToAdmin = await apiCall('/admin-api/ai-assessment/analytics', { token: tokStudentA });
        assert.equal([401, 403].includes(studentToAdmin.status), true);
        const instToAdmin = await apiCall('/admin-api/ai-assessment/analytics', { token: tokInstructor });
        assert.equal([401, 403].includes(instToAdmin.status), true);

        // 3. Input validation (400)
        const badId = await apiCall('/api/ai-assessment/courses/not-a-mongo-id/blueprint', { token: tokStudentA });
        assert.equal(badId.status, 400);

        // 4. Division scope & Super-Admin config RBAC
        const preUniOnUniCourse = await apiCall(`/admin-api/ai-assessment/blueprints/${testCourseId}`, {
          token: tokPreUniAdmin,
        });
        assert.equal(preUniOnUniCourse.status, 403);

        const preUniConfigUpdate = await apiCall('/admin-api/ai-assessment/config', {
          method: 'PUT',
          token: tokPreUniAdmin,
          body: { defaultQuestionCount: 10 },
        });
        assert.equal(preUniConfigUpdate.status, 403);

        // 4b. Invalid blueprint distribution returns clean 400 VALIDATION_ERROR (not 500)
        const invalidDistDraft = await apiCall(`/admin-api/ai-assessment/blueprints/${testCourseId}`, {
          method: 'PUT',
          token: tokSuperAdmin,
          body: {
            profile: {
              requiredCompetencies: [
                { key: 'kepler', name: 'Keplerian Orbits', description: 'Two-body laws', weight: 1, minimumMastery: 60 },
              ],
              learningObjectives: ['Understand Kepler laws'],
            },
            blueprint: {
              questionCount: 5,
              timeLimitMinutes: 15,
              typeDistribution: { mcq: 1, multiSelect: 1, trueFalse: 1, shortAnswer: 1 }, // sum 4 != 5
              difficultyDistribution: { easy: 2, medium: 2, hard: 1 },
              passingThreshold: 70,
            },
          },
        });
        assert.equal(invalidDistDraft.status, 400);
        assert.equal(invalidDistDraft.json.code, 'VALIDATION_ERROR');

        // 5. Draft blueprint creation & approval bypass blocked (400 / 409)
        const draftRes = await apiCall(`/admin-api/ai-assessment/blueprints/${testCourseId}`, {
          method: 'PUT',
          token: tokSuperAdmin,
          body: {
            profile: {
              requiredCompetencies: [
                { key: 'kepler', name: 'Keplerian Orbits', description: 'Two-body laws', weight: 1, minimumMastery: 60 },
                { key: 'vis_viva', name: 'Orbital Energy', description: 'Vis-viva fundamentals', weight: 1, minimumMastery: 60 },
              ],
              learningObjectives: ['Understand Kepler laws', 'Apply orbital velocity conservation'],
              topicsCovered: ['Two-Body Dynamics', 'Orbital Transfers'],
              prerequisiteCourses: [],
              isPilotEnabled: true,
            },
            blueprint: {
              assessmentTopic: 'Orbital Mechanics Fundamentals',
              purpose: 'Evaluate core orbital mechanics readiness',
              instructions: 'Answer all 5 objective questions.',
              targetDifficulty: 'Intermediate',
              questionCount: 5,
              timeLimitMinutes: 15,
              typeDistribution: { mcq: 3, multiSelect: 1, trueFalse: 1, shortAnswer: 0 },
              difficultyDistribution: { easy: 2, medium: 2, hard: 1 },
              passingThreshold: 70,
            },
          },
        });
        assert.equal(draftRes.status, 200);
        assert.equal(draftRes.json.data.profile.blueprintStatus, 'DRAFT_AUTO');
        assert.equal(draftRes.json.data.blueprint.assessmentTopic, 'Orbital Mechanics Fundamentals');

        // Student and cross-division admin cannot approve UNIVERSITY blueprint (401 / 403)
        const studentApproveAttempt = await apiCall(`/admin-api/ai-assessment/blueprints/${testCourseId}/approve`, {
          method: 'PATCH',
          token: tokStudentA,
          body: {
            approvalChecklist: {
              competenciesReviewed: true,
              learningObjectivesReviewed: true,
              questionBlueprintReviewed: true,
              prerequisitesReviewed: true,
            },
          },
        });
        assert.equal(studentApproveAttempt.status, 401);

        const crossDivApproveAttempt = await apiCall(`/admin-api/ai-assessment/blueprints/${testCourseId}/approve`, {
          method: 'PATCH',
          token: tokPreUniAdmin,
          body: {
            approvalChecklist: {
              competenciesReviewed: true,
              learningObjectivesReviewed: true,
              questionBlueprintReviewed: true,
              prerequisitesReviewed: true,
            },
          },
        });
        assert.equal(crossDivApproveAttempt.status, 403);

        // Student cannot start assessment while blueprint is DRAFT_AUTO (409)
        const startDraft = await apiCall('/api/ai-assessment/start', {
          method: 'POST',
          token: tokStudentA,
          body: { courseId: String(testCourseId) },
        });
        assert.equal(startDraft.status, 409);

        // Incomplete admin approval checklist rejected (400)
        const badApprove = await apiCall(`/admin-api/ai-assessment/blueprints/${testCourseId}/approve`, {
          method: 'PATCH',
          token: tokSuperAdmin,
          body: {
            approvalChecklist: {
              competenciesReviewed: true,
              learningObjectivesReviewed: true,
              questionBlueprintReviewed: false,
              prerequisitesReviewed: true,
            },
          },
        });
        assert.equal(badApprove.status, 400);

        // Approval with empty approved question pool is blocked (409 INSUFFICIENT_APPROVED_QUESTIONS)
        const emptyPoolApprove = await apiCall(`/admin-api/ai-assessment/blueprints/${testCourseId}/approve`, {
          method: 'PATCH',
          token: tokSuperAdmin,
          body: {
            approvalChecklist: {
              competenciesReviewed: true,
              learningObjectivesReviewed: true,
              questionBlueprintReviewed: true,
              prerequisitesReviewed: true,
            },
          },
        });
        assert.equal(emptyPoolApprove.status, 409);
        assert.equal(emptyPoolApprove.json.code, 'INSUFFICIENT_APPROVED_QUESTIONS');

        // Configure Ollama mock for Admin Question Pool batch generation (5 valid + 1 invalid rejected)
        process.env.AI_PROVIDER = 'ollama';
        process.env.OLLAMA_BASE_URL = 'http://127.0.0.1:11434';
        process.env.OLLAMA_MODEL = 'qwen2.5:3b';
        globalThis.fetch = async (url, init) => {
          if (String(url).startsWith('http://127.0.0.1:11434/api/tags')) {
            return {
              ok: true,
              json: async () => ({ models: [{ name: 'qwen2.5:3b' }] }),
            };
          }
          if (String(url).startsWith('http://127.0.0.1:11434/api/chat')) {
            return {
              ok: true,
              json: async () => ({
                message: {
                  content: JSON.stringify({
                    questions: [
                      {
                        type: 'MCQ',
                        competencyKey: 'kepler',
                        competencyName: 'Keplerian Orbits',
                        topic: 'Two-Body Dynamics',
                        difficulty: 'Easy',
                        prompt: 'Which closed geometric curve describes a bound two-body planetary orbit?',
                        options: ['Ellipse', 'Parabola', 'Hyperbola', 'Straight line'],
                        correctOptionIndex: 0,
                        explanation: 'Kepler first law states bound two-body orbits are ellipses.',
                      },
                      {
                        type: 'MCQ',
                        competencyKey: 'kepler',
                        competencyName: 'Keplerian Orbits',
                        topic: 'Two-Body Dynamics',
                        difficulty: 'Medium',
                        prompt: 'What happens to orbital period when an ellipse semi-major axis quadruples?',
                        options: ['Increases eightfold', 'Doubles', 'Quadruples', 'Halves'],
                        correctOptionIndex: 0,
                        explanation: 'By Kepler third law, orbital period squared scales with semi-major axis cubed.',
                      },
                      {
                        type: 'TRUE_FALSE',
                        competencyKey: 'vis_viva',
                        competencyName: 'Orbital Energy',
                        topic: 'Orbital Transfers',
                        difficulty: 'Easy',
                        prompt: 'A circular orbit has eccentricity equal to zero at every point.',
                        options: ['True', 'False'],
                        correctBoolean: true,
                        explanation: 'Circular orbits have zero eccentricity by definition.',
                      },
                      {
                        type: 'MULTI_SELECT',
                        competencyKey: 'kepler',
                        competencyName: 'Keplerian Orbits',
                        topic: 'Two-Body Dynamics',
                        difficulty: 'Hard',
                        prompt: 'Select TWO classical orbital elements determining orbit size and eccentricity.',
                        options: ['Semi-major axis', 'Eccentricity', 'True anomaly', 'Right ascension'],
                        correctOptionIndices: [0, 1],
                        explanation: 'Semi-major axis sets size and eccentricity sets shape.',
                      },
                      {
                        type: 'MCQ',
                        competencyKey: 'vis_viva',
                        competencyName: 'Orbital Energy',
                        topic: 'Orbital Transfers',
                        difficulty: 'Medium',
                        prompt: 'At which point of an eccentric orbit does a spacecraft achieve peak orbital speed?',
                        options: ['Apogee', 'Perigee', 'Semi-minor axis', 'Ascending node'],
                        correctOptionIndex: 1,
                        explanation: 'Minimum radius at perigee maximizes kinetic energy and speed.',
                      },
                      {
                        type: 'SHORT_ANSWER',
                        competencyKey: 'vis_viva',
                        competencyName: 'Orbital Energy',
                        topic: 'Orbital Transfers',
                        difficulty: 'Medium',
                        prompt: 'Invalid open-ended question that must be rejected.',
                        options: [],
                      },
                    ],
                  }),
                },
                prompt_eval_count: 180,
                eval_count: 320,
              }),
            };
          }
          return originalFetch(url, init);
        };

        const genPoolRes = await apiCall(`/admin-api/ai-assessment/blueprints/${testCourseId}/questions/generate`, {
          method: 'POST',
          token: tokSuperAdmin,
          body: { batchSize: 5 },
        });
        assert.equal(genPoolRes.status, 201);
        assert.equal(genPoolRes.json.data.created.length, 5);
        assert.equal(genPoolRes.json.data.rejectedByQuality >= 1, true);
        assert.equal(genPoolRes.json.data.created.every((q) => q.status === 'DRAFT_AUTO'), true);

        const poolListRes = await apiCall(`/admin-api/ai-assessment/blueprints/${testCourseId}/questions?page=1&limit=10`, {
          token: tokSuperAdmin,
        });
        assert.equal(poolListRes.status, 200);
        assert.equal(poolListRes.json.data.questions.length, 5);
        assert.equal(poolListRes.json.data.pagination.total, 5);

        // Edit the Kepler Easy MCQ question -> marks isManuallyEdited without approving
        const targetEditQ = poolListRes.json.data.questions.find(
          (q) => q.competencyKey === 'kepler' && q.difficulty === 'Easy' && q.type === 'MCQ'
        );
        assert.ok(targetEditQ, 'Expected Kepler Easy MCQ in generated pool');
        const editQRes = await apiCall(
          `/admin-api/ai-assessment/blueprints/${testCourseId}/questions/${targetEditQ._id}`,
          {
            method: 'PATCH',
            token: tokSuperAdmin,
            body: {
              explanation: 'Admin-verified explanation: Kepler first law describes elliptical orbits.',
            },
          }
        );
        assert.equal(editQRes.status, 200);
        assert.equal(editQRes.json.data.question.isManuallyEdited, true);
        assert.equal(editQRes.json.data.question.status, 'DRAFT_AUTO');

        // Approve all 5 pool questions -> pool becomes FEASIBLE
        for (const qItem of poolListRes.json.data.questions) {
          const apQ = await apiCall(
            `/admin-api/ai-assessment/blueprints/${testCourseId}/questions/${qItem._id}`,
            {
              method: 'PATCH',
              token: tokSuperAdmin,
              body: { status: 'APPROVED' },
            }
          );
          assert.equal(apQ.status, 200);
          assert.equal(apQ.json.data.question.status, 'APPROVED');
        }

        const detailFeasible = await apiCall(`/admin-api/ai-assessment/blueprints/${testCourseId}`, {
          token: tokSuperAdmin,
        });
        assert.equal(detailFeasible.status, 200);
        assert.equal(detailFeasible.json.data.poolSummary.canAssembleValidSet, true);

        // Full admin approval succeeds -> ADMIN_VERIFIED + immutable Snapshot v1
        const goodApprove = await apiCall(`/admin-api/ai-assessment/blueprints/${testCourseId}/approve`, {
          method: 'PATCH',
          token: tokSuperAdmin,
          body: {
            approvalChecklist: {
              competenciesReviewed: true,
              learningObjectivesReviewed: true,
              questionBlueprintReviewed: true,
              prerequisitesReviewed: true,
            },
            reviewNotes: 'Reviewed and verified for Step 3 API test',
          },
        });
        assert.equal(goodApprove.status, 200);
        assert.equal(goodApprove.json.data.profile.blueprintStatus, 'ADMIN_VERIFIED');
        assert.equal(goodApprove.json.data.profile.needsAdminReview, false);
        assert.ok(goodApprove.json.data.profile.approvedByAdminId);
        assert.ok(goodApprove.json.data.profile.approvedAt);
        assert.equal(goodApprove.json.data.snapshot.publicationStatus, 'ACTIVE');
        assert.equal(goodApprove.json.data.snapshot.version, 1);

        // Replacement safety: if Ollama fails, original APPROVED question stays APPROVED
        globalThis.fetch = async (url, init) => {
          if (String(url).startsWith('http://127.0.0.1:11434/api/')) {
            throw new Error('ECONNREFUSED');
          }
          return originalFetch(url, init);
        };
        const failedReplace = await apiCall(
          `/admin-api/ai-assessment/blueprints/${testCourseId}/questions/${targetEditQ._id}/replace`,
          { method: 'POST', token: tokSuperAdmin, body: {} }
        );
        assert.equal(failedReplace.status, 503);
        const origAfterFail = await AiAssessmentQuestion.findById(targetEditQ._id).lean();
        assert.equal(origAfterFail.status, 'APPROVED');

        // Replacement success saves replacement as DRAFT_AI BEFORE archiving original, invalidating active snapshot
        globalThis.fetch = async (url, init) => {
          if (String(url).startsWith('http://127.0.0.1:11434/api/tags')) {
            return { ok: true, json: async () => ({ models: [{ name: 'qwen2.5:3b' }] }) };
          }
          if (String(url).startsWith('http://127.0.0.1:11434/api/chat')) {
            return {
              ok: true,
              json: async () => ({
                message: {
                  content: JSON.stringify({
                    questions: [
                      {
                        type: 'MCQ',
                        competencyKey: 'kepler',
                        competencyName: 'Keplerian Orbits',
                        topic: 'Two-Body Dynamics',
                        difficulty: 'Easy',
                        prompt: 'What law guarantees planets sweep equal orbital areas in equal time intervals?',
                        options: ['Kepler second law', 'Kepler third law', 'Newton third law', 'Snell law'],
                        correctOptionIndex: 0,
                        explanation: 'Conservation of angular momentum produces equal areas in equal times.',
                      },
                    ],
                  }),
                },
                prompt_eval_count: 120,
                eval_count: 140,
              }),
            };
          }
          return originalFetch(url, init);
        };
        const goodReplace = await apiCall(
          `/admin-api/ai-assessment/blueprints/${testCourseId}/questions/${targetEditQ._id}/replace`,
          { method: 'POST', token: tokSuperAdmin, body: { reason: 'Clarity refinement' } }
        );
        assert.equal(goodReplace.status, 201);
        assert.equal(goodReplace.json.data.replacement.status, 'DRAFT_AUTO');
        assert.equal(goodReplace.json.data.original.status, 'ARCHIVED');
        assert.equal(goodReplace.json.data.blueprintInvalidated, true);

        // Approve replacement question, then re-approve blueprint -> Snapshot v2 ACTIVE
        const apRepl = await apiCall(
          `/admin-api/ai-assessment/blueprints/${testCourseId}/questions/${goodReplace.json.data.replacement._id}`,
          { method: 'PATCH', token: tokSuperAdmin, body: { status: 'ADMIN_VERIFIED' } }
        );
        assert.equal(apRepl.status, 200);

        const reApprove = await apiCall(`/admin-api/ai-assessment/blueprints/${testCourseId}/approve`, {
          method: 'PATCH',
          token: tokSuperAdmin,
          body: {
            approvalChecklist: {
              competenciesReviewed: true,
              learningObjectivesReviewed: true,
              questionBlueprintReviewed: true,
              prerequisitesReviewed: true,
            },
            reviewNotes: 'Re-verified after replacement question approval',
          },
        });
        assert.equal(reApprove.status, 200);
        assert.equal(reApprove.json.data.snapshot.publicationStatus, 'ACTIVE');
        assert.equal(reApprove.json.data.snapshot.version, 2);

        const approveAudit = await AuditLog.findOne({
          action: 'AI_BLUEPRINT_APPROVED',
          'after.courseId': testCourseId,
        })
          .sort({ timestamp: -1 })
          .lean();
        assert.ok(approveAudit, 'Expected AI_BLUEPRINT_APPROVED AuditLog entry');
        assert.equal(approveAudit.before?.blueprintStatus, 'DRAFT_AUTO');
        assert.equal(approveAudit.after?.blueprintStatus, 'ADMIN_VERIFIED');
        assert.equal(String(approveAudit.user), String(goodApprove.json.data.profile.approvedByAdminId));
        assert.ok(approveAudit.after?.approvedAt);

        // 6. Saving a draft does NOT supersede ACTIVE snapshot, and /start works from snapshot even with Ollama unreachable
        const postApprovalDraft = await apiCall(`/admin-api/ai-assessment/blueprints/${testCourseId}`, {
          method: 'PUT',
          token: tokSuperAdmin,
          body: {
            blueprint: {
              instructions: 'Updated draft instructions awaiting v3 approval.',
              passingThreshold: 75,
            },
          },
        });
        assert.equal(postApprovalDraft.status, 200);
        assert.equal(postApprovalDraft.json.data.profile.blueprintStatus, 'DRAFT_AUTO');

        const activeSnapStillAlive = await AiAssessmentBlueprintSnapshot.findLatestActiveForCourse(testCourseId).lean();
        assert.ok(activeSnapStillAlive, 'Expected ACTIVE snapshot to survive draft save');
        assert.equal(activeSnapStillAlive.version, 2);

        const eligibleListAfterDraft = await apiCall('/api/ai-assessment/eligible-courses', { token: tokStudentA });
        assert.equal(eligibleListAfterDraft.status, 200);
        assert.equal(
          eligibleListAfterDraft.json.data.some((c) => String(c.courseId) === String(testCourseId) && c.blueprintVersion === 2),
          true
        );

        const studentBpView = await apiCall(`/api/ai-assessment/courses/${testCourseId}/blueprint`, {
          token: tokStudentA,
        });
        assert.equal(studentBpView.status, 200);
        assert.equal(studentBpView.json.data.blueprint.version, 2);
        assert.equal(studentBpView.json.data.blueprint.passingThreshold, 70); // Still frozen v2 threshold, not draft 75

        // Ensure real partial unique index & migration gate are initialized before live student /start E2E
        await AiAssessmentAttempt.ensureActiveAttemptUniqueIndex();
        const readyCheckBeforeStart = await AiAssessmentAttempt.verifyActiveAttemptIndexReady();
        assert.equal(readyCheckBeforeStart.ready, true);

        process.env.AI_PROVIDER = 'ollama';
        process.env.OLLAMA_BASE_URL = 'http://127.0.0.1:11434';
        process.env.OLLAMA_MODEL = 'qwen2.5:3b';
        let ollamaCallsDuringStart = 0;
        globalThis.fetch = async (url, init) => {
          if (String(url).startsWith('http://127.0.0.1:11434/api/')) {
            ollamaCallsDuringStart += 1;
            throw new Error('ECONNREFUSED');
          }
          return originalFetch(url, init);
        };
        const snapStartedB = await apiCall('/api/ai-assessment/start', {
          method: 'POST',
          token: tokStudentB,
          body: { courseId: String(testCourseId) },
        });
        assert.equal(snapStartedB.status, 201);
        assert.equal(ollamaCallsDuringStart, 0, 'Student /start must select from published snapshot without calling Ollama');
        createdAttemptIds.push(snapStartedB.json.data.attemptId);

        const storedAttemptB = await AiAssessmentAttempt.findById(snapStartedB.json.data.attemptId).lean();
        assert.equal(String(storedAttemptB.snapshotId), String(activeSnapStillAlive._id));
        assert.equal(storedAttemptB.blueprintVersion, 2);
        assert.equal(storedAttemptB.questionSourceIds.length, 5);
        assert.ok(storedAttemptB.questionSetSignature);

        // 7. Full HTTP start (snapshot, 0 Ollama calls) -> answer-key stripping -> ownership isolation -> submit -> dup submit -> history
        let ollamaChatCounter = 0;
        globalThis.fetch = async (url, init) => {
          if (String(url).startsWith('http://127.0.0.1:11434/api/tags')) {
            return {
              ok: true,
              json: async () => ({ models: [{ name: 'qwen2.5:3b' }] }),
            };
          }
          if (String(url).startsWith('http://127.0.0.1:11434/api/chat')) {
            ollamaChatCounter += 1;
            // Gap analysis explanation
            return {
              ok: true,
              json: async () => ({
                message: {
                  content: JSON.stringify({
                    strengths: ['Recognizes basic orbital geometry'],
                    weaknesses: ['Needs stronger grasp of transfer burns and vis-viva energy'],
                    explanation: 'Your assessment shows partial foundational readiness with gaps in Orbital Energy.',
                    detailedGapAnalysis: 'Review perigee/apogee velocity relations and two-impulse transfer maneuvers.',
                    recommendationReasons: [],
                  }),
                },
              }),
            };
          }
          return originalFetch(url, init);
        };

        const started = await apiCall('/api/ai-assessment/start', {
          method: 'POST',
          token: tokStudentA,
          body: { courseId: String(testCourseId) },
        });
        assert.equal(started.status, 201);
        assert.equal(ollamaChatCounter, 0, 'Student /start must not invoke Ollama /api/chat');
        assert.ok(started.json.data.serverNow, 'serverNow missing from start response');
        assert.equal(started.json.data.expiryGraceMs, 15000);
        const attemptId = started.json.data.attemptId;
        createdAttemptIds.push(attemptId);

        // Verify zero answer keys / rubrics / evaluation leaked
        for (const q of started.json.data.questions) {
          assert.equal(q.correctOptionIndex, undefined);
          assert.equal(q.correctOptionIndices, undefined);
          assert.equal(q.correctBoolean, undefined);
          assert.equal(q.gradingRubric, undefined);
          assert.equal(q.expectedKeyPoints, undefined);
        }

        // Student B cannot read Student A's attempt (404)
        const bReadA = await apiCall(`/api/ai-assessment/attempts/${attemptId}`, { token: tokStudentB });
        assert.equal(bReadA.status, 404);

        // Student B cannot submit Student A's attempt (404)
        const bSubmitA = await apiCall(`/api/ai-assessment/attempts/${attemptId}/submit`, {
          method: 'POST',
          token: tokStudentB,
          body: { answers: [{ questionId: started.json.data.questions[0].questionId, selectedIndex: 0 }] },
        });
        assert.equal(bSubmitA.status, 404);

        // Student A submits low-scoring answers + tampered evaluation fields (must be ignored)
        const appCountBefore = await Application.countDocuments({ student: '6ae1057a9886cbf97d4f9d59', course: testCourseId });
        const qs = started.json.data.questions;
        const dynamicWrongAnswers = qs.map((q) => {
          if (q.type === 'MULTI_SELECT') return { questionId: q.questionId, selectedIndices: [2, 3] };
          if (q.type === 'TRUE_FALSE') return { questionId: q.questionId, booleanAnswer: false };
          return { questionId: q.questionId, selectedIndex: 3 };
        });
        const submitRes = await apiCall(`/api/ai-assessment/attempts/${attemptId}/submit`, {
          method: 'POST',
          token: tokStudentA,
          body: {
            evaluation: { percentage: 100, isPrepared: true }, // tampering attempt
            answers: dynamicWrongAnswers,
          },
        });
        assert.equal(submitRes.status, 200);
        assert.equal(submitRes.json.data.status, 'SUBMITTED');
        assert.equal(submitRes.json.data.evaluation.isPrepared, false);
        assert.equal(submitRes.json.data.evaluation.percentage < 70, true);

        // Apply-Anyway non-interference: submitting AI assessment created ZERO Application records
        const appCountAfter = await Application.countDocuments({ student: '6ae1057a9886cbf97d4f9d59', course: testCourseId });
        assert.equal(appCountAfter, appCountBefore);

        // Duplicate submission blocked (409)
        const dupSubmit = await apiCall(`/api/ai-assessment/attempts/${attemptId}/submit`, {
          method: 'POST',
          token: tokStudentA,
          body: { answers: [{ questionId: qs[0].questionId, selectedIndex: 0 }] },
        });
        assert.equal(dupSubmit.status, 409);
        assert.equal(dupSubmit.json.code, 'ASSESSMENT_ALREADY_SUBMITTED');

        // Student A result includes ApplyModal-required fields on course & recommendations
        const aResult = await apiCall(`/api/ai-assessment/attempts/${attemptId}/result`, { token: tokStudentA });
        assert.equal(aResult.status, 200);
        assert.equal('directEnrollmentPermitted' in aResult.json.data.course, true);
        assert.equal('transportationPrice' in aResult.json.data.course, true);
        assert.equal(Array.isArray(aResult.json.data.course.mandatoryPrerequisites), true);

        // Student B cannot access Student A's result (404)
        const bResultA = await apiCall(`/api/ai-assessment/attempts/${attemptId}/result`, { token: tokStudentB });
        assert.equal(bResultA.status, 404);

        // Student A history includes the submitted attempt + historical null-snapshot legacy attempts remain readable
        const legacyAttempt = await AiAssessmentAttempt.create({
          student: new mongoose.Types.ObjectId('6ae1057a9886cbf97d4f9d59'),
          course: testCourseId,
          blueprintId: goodApprove.json.data.blueprint._id,
          snapshotId: null,
          blueprintVersion: 1,
          attemptNumber: 9,
          passingThresholdSnapshot: 70,
          status: 'SUBMITTED',
          startedAt: new Date(Date.now() - 7200000),
          expiresAt: new Date(Date.now() - 6000000),
          submittedAt: new Date(Date.now() - 6500000),
          timeLimitMinutes: 15,
          questions: [
            {
              questionId: 'legacy-q-1',
              sourceQuestionId: null,
              type: 'SHORT_ANSWER',
              competencyKey: 'kepler',
              competencyName: 'Keplerian Orbits',
              topic: 'Two-Body Dynamics',
              difficulty: 'Medium',
              prompt: 'Legacy short-answer question preserved from pre-snapshot phase.',
              options: [],
              maxPoints: 3,
              gradingRubric: 'Explain conservation of energy',
              expectedKeyPoints: ['Specific orbital energy'],
            },
          ],
          answers: [
            {
              questionId: 'legacy-q-1',
              textAnswer: 'Energy stays constant.',
              earnedPoints: 2,
              maxPoints: 3,
              isCorrect: true,
              evaluatorFeedback: 'Good concise explanation.',
            },
          ],
          evaluation: {
            totalScore: 2,
            maxScore: 3,
            percentage: 67,
            correctCount: 1,
            incorrectCount: 0,
            readinessLevel: 'NEEDS_IMPROVEMENT',
            isPrepared: false,
            strengths: ['Understands orbital energy'],
            weaknesses: [],
            missingCompetencies: [],
            skillBreakdown: [
              { competencyKey: 'kepler', competencyName: 'Keplerian Orbits', earnedPoints: 2, maxPoints: 3, percentage: 67, status: 'ADEQUATE' },
            ],
            explanation: 'Legacy attempt explanation.',
            detailedGapAnalysis: 'Legacy gap notes.',
          },
        });
        createdAttemptIds.push(legacyAttempt._id);

        const legacyRes = await apiCall(`/api/ai-assessment/attempts/${legacyAttempt._id}/result`, { token: tokStudentA });
        assert.equal(legacyRes.status, 200);
        assert.equal(legacyRes.json.data.evaluation.percentage, 67);
        assert.equal(legacyRes.json.data.questions[0].type, 'SHORT_ANSWER');
        assert.equal(legacyRes.json.data.questions[0].gradingRubric, undefined);

        const histA = await apiCall(`/api/ai-assessment/history?courseId=${testCourseId}`, { token: tokStudentA });
        assert.equal(histA.status, 200);
        assert.equal(histA.json.data.some((h) => String(h.attemptId) === String(attemptId)), true);
        assert.equal(histA.json.data.some((h) => String(h.attemptId) === String(legacyAttempt._id)), true);

        // Admin analytics does NOT leak student PII or raw answers
        const adminAnalytics = await apiCall('/admin-api/ai-assessment/analytics', { token: tokSuperAdmin });
        assert.equal(adminAnalytics.status, 200);
        assert.equal('student' in adminAnalytics.json.data.attempts, false);

        // 8. Expired attempt submission rejected (409 ASSESSMENT_EXPIRED)
        const expiredAttempt = await AiAssessmentAttempt.create({
          student: new mongoose.Types.ObjectId('6ae1057a9886cbf97d4f9d59'),
          course: testCourseId,
          blueprintId: goodApprove.json.data.blueprint._id,
          blueprintVersion: 1,
          attemptNumber: 2,
          passingThresholdSnapshot: 70,
          status: 'IN_PROGRESS',
          startedAt: new Date(Date.now() - 3600000),
          expiresAt: new Date(Date.now() - 60000),
          timeLimitMinutes: 15,
          questions: [
            {
              questionId: 'q-exp-1',
              type: 'MCQ',
              competencyKey: 'kepler',
              competencyName: 'Keplerian Orbits',
              topic: 'Two-Body Dynamics',
              difficulty: 'Easy',
              prompt: 'Expired test question?',
              options: ['A', 'B', 'C'],
              maxPoints: 1,
              correctOptionIndex: 0,
            },
          ],
        });
        createdAttemptIds.push(expiredAttempt._id);
        const expSubmit = await apiCall(`/api/ai-assessment/attempts/${expiredAttempt._id}/submit`, {
          method: 'POST',
          token: tokStudentA,
          body: { answers: [{ questionId: 'q-exp-1', selectedIndex: 0 }] },
        });
        assert.equal(expSubmit.status, 409);
        assert.equal(expSubmit.json.code, 'ASSESSMENT_EXPIRED');

        // 8b. Attempt within 15s grace window remains fetchable (not marked EXPIRED by getAttempt)
        const graceAttempt = await AiAssessmentAttempt.create({
          student: new mongoose.Types.ObjectId('6ae1057a9886cbf97d4f9d59'),
          course: testCourseId,
          blueprintId: goodApprove.json.data.blueprint._id,
          blueprintVersion: 1,
          attemptNumber: 3,
          passingThresholdSnapshot: 70,
          status: 'IN_PROGRESS',
          startedAt: new Date(Date.now() - 18 * 60 * 1000),
          expiresAt: new Date(Date.now() - 5000), // 5 seconds past expiry -> inside 15s grace
          timeLimitMinutes: 15,
          questions: [
            {
              questionId: 'q-grace-1',
              type: 'MCQ',
              competencyKey: 'kepler',
              competencyName: 'Keplerian Orbits',
              topic: 'Two-Body Dynamics',
              difficulty: 'Easy',
              prompt: 'Grace window test question?',
              options: ['A', 'B', 'C'],
              maxPoints: 1,
              correctOptionIndex: 0,
            },
          ],
        });
        createdAttemptIds.push(graceAttempt._id);
        const graceRead = await apiCall(`/api/ai-assessment/attempts/${graceAttempt._id}`, { token: tokStudentA });
        assert.equal(graceRead.status, 200);
        assert.equal(graceRead.json.data.status, 'IN_PROGRESS');
        assert.equal(graceRead.json.data.expiryGraceMs, 15000);
        assert.ok(graceRead.json.data.serverNow);

        // 9. Rate-limiter enforcement test (429 AI_RATE_LIMIT_EXCEEDED)
        const rlApp = express();
        rlApp.use(express.json());
        rlApp.use('/api/ai-assessment', createStudentRouter({ forceRateLimit: true, maxStartRequests: 2, windowMs: 60000 }));
        const rlServer = http.createServer(rlApp);
        await new Promise((res) => rlServer.listen(0, '127.0.0.1', res));
        const rlBase = `http://127.0.0.1:${rlServer.address().port}`;
        try {
          const prevDisabled = process.env.RATE_LIMIT_DISABLED;
          delete process.env.RATE_LIMIT_DISABLED;
          for (let i = 0; i < 2; i++) {
            await originalFetch(`${rlBase}/api/ai-assessment/start`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokStudentA}` },
              body: JSON.stringify({ courseId: 'bad-id' }), // trips validator after limiter counts request
            });
          }
          const rl3 = await originalFetch(`${rlBase}/api/ai-assessment/start`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokStudentA}` },
            body: JSON.stringify({ courseId: 'bad-id' }),
          });
          assert.equal(rl3.status, 429);
          const rl3Json = await rl3.json();
          assert.equal(rl3Json.code, 'AI_RATE_LIMIT_EXCEEDED');
          if (prevDisabled !== undefined) process.env.RATE_LIMIT_DISABLED = prevDisabled;
        } finally {
          await new Promise((res) => rlServer.close(res));
        }
      } finally {
        if (originalFetch) globalThis.fetch = originalFetch;
        if (createdAttemptIds.length) {
          await AiAssessmentAttempt.deleteMany({ _id: { $in: createdAttemptIds } });
          await AiGenerationLog.deleteMany({ attemptId: { $in: createdAttemptIds } });
        }
        await AiGenerationLog.deleteMany({ courseId: testCourseId });
        if (!hadExistingProfile && testCourseId) {
          await AiAssessmentQuestion.deleteMany({ course: testCourseId });
          await AiAssessmentBlueprintSnapshot.deleteMany({ course: testCourseId });
          await AiAssessmentBlueprint.deleteOne({ course: testCourseId });
          await CourseCompetencyProfile.deleteOne({ course: testCourseId });
          await AuditLog.deleteMany({
            action: {
              $in: [
                'AI_BLUEPRINT_DRAFT_UPDATED',
                'AI_BLUEPRINT_APPROVED',
                'AI_POOL_BATCH_GENERATED',
                'AI_QUESTION_EDITED',
                'AI_QUESTION_STATUS_CHANGED',
                'AI_QUESTION_REPLACED',
              ],
            },
            'after.courseId': testCourseId,
          });
        }
        if (server) await new Promise((res) => server.close(res));
      }
    });
  });

  describe('7. Step 5 Pilot Initialization Safeguards (Zero DB Mutation)', () => {
    it('restricts allowlist strictly to the 3 UNIVERSITY courses and excludes CrossFit / others', () => {
      assert.deepEqual(PILOT_COURSE_TITLES, [
        'Satellite Systems Fundamentals',
        'CubeSat Telemetry & Ground Stations',
        'Advanced Satellite EPS',
      ]);

      assert.throws(
        () =>
          buildPilotDraftForCourse({
            _id: new mongoose.Types.ObjectId(),
            title: 'CrossFit & Functional Fitness Program',
            division: 'UNIVERSITY',
            modules: [{ title: 'Cardio', focus: 'Fitness', activities: ['Run'] }],
          }),
        /outside the approved 3-course UNIVERSITY pilot allowlist/i
      );

      assert.throws(
        () =>
          buildPilotDraftForCourse({
            _id: new mongoose.Types.ObjectId(),
            title: 'CanSat Junior Rocketry',
            division: 'PRE_UNIVERSITY',
            modules: [{ title: 'CanSat', focus: 'Payload', activities: ['Build'] }],
          }),
        /outside the approved 3-course UNIVERSITY pilot allowlist/i
      );
    });

    it('builds DRAFT_AUTO records strictly from catalog modules & prerequisites without inventing ADMIN_VERIFIED', () => {
      const satId = new mongoose.Types.ObjectId();
      const cubId = new mongoose.Types.ObjectId();

      const draft = buildPilotDraftForCourse({
        _id: cubId,
        title: 'CubeSat Telemetry & Ground Stations',
        category: 'Space Technologies',
        levelTier: 2,
        division: 'UNIVERSITY',
        learningObjectives: [],
        recommendedPreviousCourses: [satId],
        mandatoryPrerequisites: [],
        modules: [
          {
            title: 'Satellite Telemetry Fundamentals & Frequency Spectrum',
            focus: 'RF Architecture',
            activities: ['Link budget formulation', 'Atmospheric loss calculations'],
          },
          {
            title: 'AX.25 Telemetry Framing & Packet Decoding',
            focus: 'Data Protocols',
            activities: ['Packet parsing'],
          },
        ],
      });

      assert.equal(draft.profileFields.blueprintStatus, 'DRAFT_AUTO');
      assert.equal(draft.profileFields.needsAdminReview, true);
      assert.equal(draft.profileFields.approvedByAdminId, null);
      assert.equal(draft.profileFields.approvedAt, null);
      assert.deepEqual(draft.profileFields.approvalChecklist, {
        competenciesReviewed: false,
        learningObjectivesReviewed: false,
        questionBlueprintReviewed: false,
        prerequisitesReviewed: false,
      });
      assert.equal(draft.profileFields.requiredCompetencies.length, 2);
      assert.equal(draft.profileFields.prerequisiteCourses.length, 1);
      assert.equal(String(draft.profileFields.prerequisiteCourses[0].course), String(satId));
      assert.equal(draft.profileFields.prerequisiteCourses[0].relationType, 'RECOMMENDED');
      assert.equal(draft.profileFields.prerequisiteCourses[0].source, 'CATALOG');
    });

    it('preserves existing and ADMIN_VERIFIED records without overwriting on re-run', async () => {
      const id1 = new mongoose.Types.ObjectId();
      const id2 = new mongoose.Types.ObjectId();
      const id3 = new mongoose.Types.ObjectId();

      const fakeCourses = [
        {
          _id: id1,
          title: 'Satellite Systems Fundamentals',
          category: 'Space Technologies',
          levelTier: 1,
          division: 'UNIVERSITY',
          modules: [{ title: 'Orbits', focus: 'Astrodynamics', activities: ['Kepler laws'] }],
          mandatoryPrerequisites: [],
          recommendedPreviousCourses: [],
        },
        {
          _id: id2,
          title: 'CubeSat Telemetry & Ground Stations',
          category: 'Space Technologies',
          levelTier: 2,
          division: 'UNIVERSITY',
          modules: [{ title: 'SDR', focus: 'RF', activities: ['Demodulation'] }],
          mandatoryPrerequisites: [],
          recommendedPreviousCourses: [id1],
        },
        {
          _id: id3,
          title: 'Advanced Satellite EPS',
          category: 'Electronics & Technology Manufacturing',
          levelTier: 4,
          division: 'UNIVERSITY',
          modules: [{ title: 'MPPT', focus: 'Power', activities: ['Converter sizing'] }],
          mandatoryPrerequisites: [id2],
          recommendedPreviousCourses: [],
        },
      ];

      const storedProfiles = new Map([
        [
          String(id1),
          {
            _id: new mongoose.Types.ObjectId(),
            course: id1,
            blueprintStatus: 'ADMIN_VERIFIED',
            needsAdminReview: false,
            reviewNotes: 'Manually reviewed by academic committee',
          },
        ],
      ]);
      const storedBlueprints = new Map([
        [String(id1), { _id: new mongoose.Types.ObjectId(), course: id1, passingThreshold: 75 }],
      ]);

      const mockCourseModel = {
        find: (q) => ({
          lean: async () => fakeCourses.filter((c) => q.title.$in.includes(c.title)),
        }),
      };
      const mockProfileModel = {
        findOne: ({ course }) => ({
          lean: async () => storedProfiles.get(String(course)) || null,
        }),
        create: async (doc) => {
          const created = { _id: new mongoose.Types.ObjectId(), ...doc };
          storedProfiles.set(String(doc.course), created);
          return created;
        },
      };
      const mockBlueprintModel = {
        findOne: ({ course }) => ({
          lean: async () => storedBlueprints.get(String(course)) || null,
        }),
        create: async (doc) => {
          const created = { _id: new mongoose.Types.ObjectId(), ...doc };
          storedBlueprints.set(String(doc.course), created);
          return created;
        },
      };

      const run1 = await initializePilotBlueprints({
        CourseModel: mockCourseModel,
        ProfileModel: mockProfileModel,
        BlueprintModel: mockBlueprintModel,
      });

      assert.equal(run1.skippedExisting.length, 1);
      assert.equal(run1.created.length, 2);
      assert.equal(storedProfiles.get(String(id1)).blueprintStatus, 'ADMIN_VERIFIED');
      assert.equal(storedProfiles.get(String(id1)).reviewNotes, 'Manually reviewed by academic committee');
      assert.equal(storedProfiles.get(String(id2)).blueprintStatus, 'DRAFT_AUTO');
      assert.equal(storedProfiles.get(String(id3)).blueprintStatus, 'DRAFT_AUTO');

      // Re-running must be completely idempotent and create 0 duplicates
      const run2 = await initializePilotBlueprints({
        CourseModel: mockCourseModel,
        ProfileModel: mockProfileModel,
        BlueprintModel: mockBlueprintModel,
      });
      assert.equal(run2.created.length, 0);
      assert.equal(run2.skippedExisting.length, 3);
    });
  });

  describe('8. Phase 2B Question Pool, Exact Feasibility & Snapshot Publication Safeguards', () => {
    it('validateQuestionCandidate rejects SHORT_ANSWER, "All of the above", duplicates, and computes promptHash', () => {
      const profile = {
        requiredCompetencies: [
          { key: 'kepler', name: 'Keplerian Orbits', weight: 1, minimumMastery: 60 },
        ],
        learningObjectives: ['Explain Kepler laws'],
        topicsCovered: ['Two-Body Dynamics'],
      };
      const existing = [
        {
          prompt: 'Which geometric curve describes a bound two-body planetary orbit around a star?',
        },
      ];

      assert.throws(
        () =>
          validateQuestionCandidate(
            {
              type: 'SHORT_ANSWER',
              competencyKey: 'kepler',
              difficulty: 'Easy',
              prompt: 'Explain Kepler laws in orbital mechanics.',
            },
            { profile, existingQuestions: existing }
          ),
        (err) => err instanceof QuestionPoolError && err.code === 'SHORT_ANSWER_GENERATION_DISABLED'
      );

      assert.throws(
        () =>
          validateQuestionCandidate(
            {
              type: 'MCQ',
              competencyKey: 'kepler',
              difficulty: 'Easy',
              prompt: 'Which classical law governs bound planetary motion around a star?',
              options: ['Law 1', 'Law 2', 'Law 3', 'All of the above'],
              correctOptionIndex: 3,
              explanation: 'Kepler formulated three orbital motion laws.',
            },
            { profile, existingQuestions: existing }
          ),
        (err) => err instanceof QuestionPoolError && err.code === 'INVALID_MCQ_OPTIONS'
      );

      assert.throws(
        () =>
          validateQuestionCandidate(
            {
              type: 'MCQ',
              competencyKey: 'kepler',
              difficulty: 'Easy',
              prompt: 'Which geometric curve describes a bound two-body planetary orbit around a central star?',
              options: ['Ellipse', 'Parabola', 'Hyperbola', 'Line'],
              correctOptionIndex: 0,
              explanation: 'Closed two-body gravitational orbits follow ellipses.',
            },
            { profile, existingQuestions: existing }
          ),
        (err) => err instanceof QuestionPoolError && err.code === 'NEAR_DUPLICATE_QUESTION'
      );

      const okRes = validateQuestionCandidate(
        {
          type: 'MCQ',
          competencyKey: 'kepler',
          difficulty: 'Easy',
          prompt: 'What quantity stays constant along any Keplerian orbit without external thrust?',
          options: ['Specific angular momentum', 'Altitude', 'True anomaly', 'Flight path angle'],
          correctOptionIndex: 0,
          explanation: 'Central gravity exerts zero torque so specific angular momentum is conserved.',
        },
        { profile, existingQuestions: existing }
      );
      assert.ok(okRes.normalizedPromptHash);
      assert.equal(okRes.explanation.length >= 15, true);
    });

    it('evaluatePoolFeasibility distinguishes proven FEASIBLE, cross-constraint INFEASIBLE, and solver timeout UNKNOWN', () => {
      const blueprint = {
        questionCount: 2,
        typeDistribution: { mcq: 1, multiSelect: 0, trueFalse: 1, shortAnswer: 0 },
        difficultyDistribution: { easy: 1, medium: 1, hard: 0 },
      };
      const profile = {
        requiredCompetencies: [
          { key: 'c1', name: 'C1', weight: 1 },
          { key: 'c2', name: 'C2', weight: 1 },
        ],
      };

      // Balanced marginals (2 c1, 2 c2, 2 Easy, 2 Medium, 2 MCQ, 2 TRUE_FALSE), yet 0 valid 2-question combinations exist!
      const infeasibleQuestions = [
        { status: 'APPROVED', competencyKey: 'c1', difficulty: 'Easy', type: 'MCQ' },
        { status: 'APPROVED', competencyKey: 'c1', difficulty: 'Medium', type: 'TRUE_FALSE' },
        { status: 'APPROVED', competencyKey: 'c2', difficulty: 'Easy', type: 'TRUE_FALSE' },
        { status: 'APPROVED', competencyKey: 'c2', difficulty: 'Medium', type: 'MCQ' },
      ];
      const infRes = evaluatePoolFeasibility({ allQuestions: infeasibleQuestions, blueprint, profile });
      assert.equal(infRes.feasibilityStatus, 'INFEASIBLE');
      assert.equal(infRes.canAssembleValidSet, false);

      // Adding one (c2, Medium, TRUE_FALSE) makes (c1, Easy, MCQ) + (c2, Medium, TRUE_FALSE) valid
      const feasibleQuestions = [
        ...infeasibleQuestions,
        { status: 'APPROVED', competencyKey: 'c2', difficulty: 'Medium', type: 'TRUE_FALSE' },
      ];
      const feasRes = evaluatePoolFeasibility({ allQuestions: feasibleQuestions, blueprint, profile });
      assert.equal(feasRes.feasibilityStatus, 'FEASIBLE');
      assert.equal(feasRes.canAssembleValidSet, true);

      // Budget exhaustion reports UNKNOWN rather than INSUFFICIENT_APPROVED_QUESTIONS
      const unkRes = evaluatePoolFeasibility({
        allQuestions: feasibleQuestions,
        blueprint,
        profile,
        maxNodes: 1,
      });
      assert.equal(unkRes.feasibilityStatus, 'UNKNOWN');
      assert.equal(unkRes.canAssembleValidSet, false);
    });

    it('approveCourseBlueprint supports idempotent replay, STAGING recovery, and rollback on activation failure', async () => {
      // Reuse Orbital Mechanics course (has no profile) without touching Pilot/production data; cleaned in finally
      const cId = new mongoose.Types.ObjectId('6ad68d5c553bc1845e0386a0');
      const adminId = new mongoose.Types.ObjectId();
      await initDatabases();
      const origProfileSave = CourseCompetencyProfile.prototype.save;
      try {
        const prof = await CourseCompetencyProfile.create({
          course: cId,
          category: 'Space Technologies',
          levelTier: 1,
          blueprintStatus: 'DRAFT_AUTO',
          needsAdminReview: true,
          requiredCompetencies: [{ key: 'k1', name: 'Comp 1', weight: 1, minimumMastery: 60 }],
          learningObjectives: ['Obj 1'],
          topicsCovered: ['Topic 1'],
          isPilotEnabled: true,
        });
        const bp = await AiAssessmentBlueprint.create({
          course: cId,
          competencyProfile: prof._id,
          assessmentTopic: 'Topic 1',
          questionCount: 5,
          timeLimitMinutes: 10,
          typeDistribution: { mcq: 5, multiSelect: 0, trueFalse: 0, shortAnswer: 0 },
          difficultyDistribution: { easy: 5, medium: 0, hard: 0 },
          passingThreshold: 70,
          version: 1,
        });
        const createdQs = [];
        for (let i = 1; i <= 5; i += 1) {
          const doc = await AiAssessmentQuestion.create({
            course: cId,
            blueprintId: bp._id,
            blueprintVersion: 1,
            status: 'APPROVED',
            type: 'MCQ',
            competencyKey: 'k1',
            competencyName: 'Comp 1',
            topic: 'Topic 1',
            difficulty: 'Easy',
            prompt: `Rollback verification orbital question number ${i}?`,
            normalizedPromptHash: `rollback-test-hash-${i}`,
            options: ['Option A', 'Option B', 'Option C', 'Option D'],
            correctOptionIndex: 0,
            explanation: 'Option A is the validated answer.',
            approvedByAdminId: adminId,
            approvedAt: new Date(),
          });
          createdQs.push(doc);
        }
        const q1 = createdQs[0];

        // Pre-existing STAGING snapshot left by a crashed attempt should be replaced cleanly
        await AiAssessmentBlueprintSnapshot.create({
          course: cId,
          blueprintId: bp._id,
          version: 1,
          publicationStatus: 'STAGING',
          blueprintSnapshot: {
            questionCount: 5,
            timeLimitMinutes: 10,
            typeDistribution: { mcq: 5, multiSelect: 0, trueFalse: 0, shortAnswer: 0 },
            difficultyDistribution: { easy: 5, medium: 0, hard: 0 },
            passingThreshold: 70,
            readinessBands: { stronglyPreparedMin: 85, preparedMin: 70, needsImprovementMin: 50 },
          },
          approvedQuestionIds: createdQs.map((q) => q._id),
          approvedByAdminId: adminId,
          approvedAt: new Date(),
        });

        const checklist = {
          competenciesReviewed: true,
          learningObjectivesReviewed: true,
          questionBlueprintReviewed: true,
          prerequisitesReviewed: true,
        };

        const firstApprove = await approveCourseBlueprint({
          courseId: cId,
          adminId,
          approvalChecklist: checklist,
          reviewNotes: 'First approval',
        });
        assert.equal(firstApprove.snapshot.publicationStatus, 'ACTIVE');
        assert.equal(firstApprove.idempotentReplay, undefined);

        // Idempotent replay when already ADMIN_VERIFIED at matching snapshot returns same ACTIVE snapshot
        const replay = await approveCourseBlueprint({
          courseId: cId,
          adminId,
          approvalChecklist: checklist,
        });
        assert.equal(replay.idempotentReplay, true);
        assert.equal(String(replay.snapshot._id), String(firstApprove.snapshot._id));

        // Rollback test: bump blueprint version to 2 while v1 is ACTIVE, fail during profile.save() -> must revert v2 to STAGING and restore v1 back to ACTIVE
        await AiAssessmentBlueprint.findByIdAndUpdate(bp._id, { version: 2 });
        let shouldFailOnce = true;
        CourseCompetencyProfile.prototype.save = function mockedSave(...args) {
          if (shouldFailOnce) {
            shouldFailOnce = false;
            return Promise.reject(new Error('SIMULATED_PROFILE_SAVE_FAILURE'));
          }
          return origProfileSave.apply(this, args);
        };
        try {
          await assert.rejects(
            () => approveCourseBlueprint({ courseId: cId, adminId, approvalChecklist: checklist }),
            /SIMULATED_PROFILE_SAVE_FAILURE/
          );
        } finally {
          CourseCompetencyProfile.prototype.save = origProfileSave;
        }
        const v1AfterRollback = await AiAssessmentBlueprintSnapshot.findById(firstApprove.snapshot._id).lean();
        assert.equal(v1AfterRollback.publicationStatus, 'ACTIVE');
        assert.equal(v1AfterRollback.isLatestApproved, true);
        const v2Staged = await AiAssessmentBlueprintSnapshot.findOne({ course: cId, version: 2 }).lean();
        assert.equal(v2Staged.publicationStatus, 'STAGING');
        assert.equal(v2Staged.isLatestApproved, false);

        // Retry approval now succeeds cleanly, replaces STAGING v2 and activates v2 while superseding v1
        const retryApprove = await approveCourseBlueprint({
          courseId: cId,
          adminId,
          approvalChecklist: checklist,
          reviewNotes: 'Retry after crash recovery',
        });
        assert.equal(retryApprove.snapshot.publicationStatus, 'ACTIVE');
        assert.equal(retryApprove.snapshot.version, 2);
        const v1Final = await AiAssessmentBlueprintSnapshot.findById(firstApprove.snapshot._id).lean();
        assert.equal(v1Final.publicationStatus, 'SUPERSEDED');

        // Re-running generateQuestionPoolBatch preserves APPROVED & isManuallyEdited questions untouched
        await AiAssessmentQuestion.findByIdAndUpdate(q1._id, {
          explanation: 'Updated manual explanation preserved across generation.',
          isManuallyEdited: true,
        });
        const origFetch = globalThis.fetch;
        process.env.AI_PROVIDER = 'ollama';
        process.env.OLLAMA_BASE_URL = 'http://127.0.0.1:11434';
        process.env.OLLAMA_MODEL = 'qwen2.5:3b';
        globalThis.fetch = async (url) => {
          if (String(url).includes('/api/tags')) {
            return { ok: true, json: async () => ({ models: [{ name: 'qwen2.5:3b' }] }) };
          }
          return {
            ok: true,
            json: async () => ({
              message: {
                content: JSON.stringify({
                  questions: [
                    {
                      type: 'MCQ',
                      competencyKey: 'k1',
                      difficulty: 'Easy',
                      prompt: 'What orbital parameter equals zero for a strictly circular trajectory?',
                      options: ['Eccentricity', 'Semi-major axis', 'Inclination', 'Period'],
                      correctOptionIndex: 0,
                      explanation: 'Circular orbits have zero eccentricity.',
                    },
                  ],
                }),
              },
            }),
          };
        };
        try {
          const loadedCourse = { _id: cId, title: 'Orbital Mechanics' };
          const loadedProfile = await CourseCompetencyProfile.findOne({ course: cId }).lean();
          const loadedBp = await AiAssessmentBlueprint.findOne({ course: cId }).lean();
          const genRes = await generateQuestionPoolBatch({
            course: loadedCourse,
            profile: loadedProfile,
            blueprint: loadedBp,
            adminId,
            batchSize: 1,
          });
          assert.equal(genRes.created.length, 1);
        } finally {
          globalThis.fetch = origFetch;
        }
        const untouchedQ1 = await AiAssessmentQuestion.findById(q1._id).lean();
        assert.equal(untouchedQ1.status, 'APPROVED');
        assert.equal(untouchedQ1.isManuallyEdited, true);
        assert.equal(untouchedQ1.explanation, 'Updated manual explanation preserved across generation.');
      } finally {
        CourseCompetencyProfile.prototype.save = origProfileSave;
        await AiAssessmentBlueprintSnapshot.deleteMany({ course: cId });
        await AiAssessmentQuestion.deleteMany({ course: cId });
        await AiAssessmentBlueprint.deleteMany({ course: cId });
        await CourseCompetencyProfile.deleteMany({ course: cId });
        await AuditLog.deleteMany({ 'after.courseId': cId });
      }
    });
  });

  describe('9. Phase 2C Batch 1 — Published Snapshot Preservation & Snapshot-Only Selection', () => {
    it('saving a draft preserves existing ACTIVE snapshot and stale approvedQuestionIds block eligibility without mutating snapshot', async () => {
      const cId = new mongoose.Types.ObjectId('6ad68d5c553bc1845e0386a0');
      const adminId = new mongoose.Types.ObjectId();
      await initDatabases();
      try {
        const prof = await CourseCompetencyProfile.create({
          course: cId,
          category: 'Space Technologies',
          levelTier: 1,
          blueprintStatus: 'DRAFT_AUTO',
          needsAdminReview: true,
          requiredCompetencies: [{ key: 'k1', name: 'Comp 1', weight: 1, minimumMastery: 60 }],
          learningObjectives: ['Obj 1'],
          topicsCovered: ['Topic 1'],
          isPilotEnabled: true,
        });
        const bp = await AiAssessmentBlueprint.create({
          course: cId,
          competencyProfile: prof._id,
          assessmentTopic: 'Orbits v1',
          questionCount: 5,
          timeLimitMinutes: 15,
          typeDistribution: { mcq: 5, multiSelect: 0, trueFalse: 0, shortAnswer: 0 },
          difficultyDistribution: { easy: 5, medium: 0, hard: 0 },
          passingThreshold: 70,
          version: 1,
        });

        const qs = [];
        for (let i = 1; i <= 5; i += 1) {
          qs.push(
            await AiAssessmentQuestion.create({
              course: cId,
              blueprintId: bp._id,
              blueprintVersion: 1,
              status: 'APPROVED',
              type: 'MCQ',
              competencyKey: 'k1',
              competencyName: 'Comp 1',
              topic: 'Orbits',
              difficulty: 'Easy',
              prompt: `Snapshot preservation unit question #${i} about orbital motion?`,
              normalizedPromptHash: `batch1-snap-hash-${i}`,
              options: ['Opt 1', 'Opt 2', 'Opt 3', 'Opt 4'],
              correctOptionIndex: 0,
              explanation: 'Opt 1 explains the orbital mechanics concept.',
              approvedByAdminId: adminId,
              approvedAt: new Date(),
            })
          );
        }

        const approveRes = await approveCourseBlueprint({
          courseId: cId,
          adminId,
          approvalChecklist: {
            competenciesReviewed: true,
            learningObjectivesReviewed: true,
            questionBlueprintReviewed: true,
            prerequisitesReviewed: true,
          },
          reviewNotes: 'Initial v1 approval',
        });
        assert.equal(approveRes.snapshot.publicationStatus, 'ACTIVE');

        // Saving a draft update must NOT supersede the ACTIVE snapshot
        await saveDraftProfileAndBlueprint({
          courseId: cId,
          profileData: { requiredCompetencies: prof.requiredCompetencies, learningObjectives: ['Obj 1', 'Obj 2'] },
          blueprintData: { assessmentTopic: 'Orbits v2 Draft', passingThreshold: 80 },
          adminId,
        });

        const snapAfterDraft = await AiAssessmentBlueprintSnapshot.findById(approveRes.snapshot._id).lean();
        assert.equal(snapAfterDraft.publicationStatus, 'ACTIVE');
        assert.equal(snapAfterDraft.isLatestApproved, true);

        const activeResolved = await getActivePublishedSnapshotForCourse(cId);
        assert.equal(String(activeResolved.snapshot._id), String(approveRes.snapshot._id));
        assert.equal(activeResolved.blueprint.passingThreshold, 70);

        const { listEligibleCourses } = require('../src/modules/aiAssessment/controllers/studentAiAssessmentController');
        const makeMockRes = () => ({
          payload: null,
          json(data) {
            this.payload = data;
            return this;
          },
        });
        const resBeforeStale = makeMockRes();
        await listEligibleCourses({ user: {} }, resBeforeStale, (e) => {
          throw e;
        });
        assert.equal(
          resBeforeStale.payload.data.some((c) => String(c.courseId) === String(cId)),
          true
        );

        // Stale referenced question (archived without updating snapshot) must fail validation WITHOUT mutating snapshot
        await AiAssessmentQuestion.findByIdAndUpdate(qs[0]._id, { status: 'ARCHIVED' });
        await assert.rejects(
          () => getActivePublishedSnapshotForCourse(cId),
          (err) => err instanceof BlueprintServiceError && err.code === 'SNAPSHOT_STALE_QUESTIONS'
        );
        const resAfterStale = makeMockRes();
        await listEligibleCourses({ user: {} }, resAfterStale, (e) => {
          throw e;
        });
        assert.equal(
          resAfterStale.payload.data.some((c) => String(c.courseId) === String(cId)),
          false
        );
        const snapUnmutated = await AiAssessmentBlueprintSnapshot.findById(approveRes.snapshot._id).lean();
        assert.equal(snapUnmutated.publicationStatus, 'ACTIVE');
        assert.equal(snapUnmutated.approvedQuestions.length, 5);
      } finally {
        await AiAssessmentBlueprintSnapshot.deleteMany({ course: cId });
        await AiAssessmentQuestion.deleteMany({ course: cId });
        await AiAssessmentBlueprint.deleteMany({ course: cId });
        await CourseCompetencyProfile.deleteMany({ course: cId });
      }
    });

    it('selectQuestionSetFromSnapshot uses only snapshot questions, computes canonical signature, and distinguishes INFEASIBLE vs UNKNOWN', async () => {
      const qIds = [
        new mongoose.Types.ObjectId(),
        new mongoose.Types.ObjectId(),
        new mongoose.Types.ObjectId(),
        new mongoose.Types.ObjectId(),
        new mongoose.Types.ObjectId(),
      ];
      const sigA = computeQuestionSetSignature([qIds[2], qIds[0], qIds[1]]);
      const sigB = computeQuestionSetSignature([qIds[0], qIds[1], qIds[2]]);
      assert.equal(sigA, sigB);
      assert.notEqual(sigA, computeQuestionSetSignature([qIds[0], qIds[1], qIds[3]]));

      // Feasible snapshot selection with ZERO Ollama calls (verify globalThis.fetch is never touched)
      const origFetch = globalThis.fetch;
      let fetchCalled = false;
      globalThis.fetch = async () => {
        fetchCalled = true;
        throw new Error('Must not call network/Ollama');
      };

      try {
        const snapshot = {
          _id: new mongoose.Types.ObjectId(),
          course: new mongoose.Types.ObjectId(),
          version: 1,
          profileSnapshot: {
            requiredCompetencies: [
              { key: 'c1', name: 'Comp 1', weight: 1 },
              { key: 'c2', name: 'Comp 2', weight: 1 },
            ],
            learningObjectives: ['Obj 1'],
          },
          blueprintSnapshot: {
            questionCount: 2,
            competencyDistribution: [
              { competencyKey: 'c1', count: 1 },
              { competencyKey: 'c2', count: 1 },
            ],
            typeDistribution: { mcq: 1, multiSelect: 0, trueFalse: 1, shortAnswer: 0 },
            difficultyDistribution: { easy: 1, medium: 1, hard: 0 },
          },
          approvedQuestions: [
            { sourceQuestionId: qIds[0], competencyKey: 'c1', competencyName: 'Comp 1', topic: 'T1', difficulty: 'Easy', type: 'MCQ', prompt: 'Q1 prompt text long enough?', options: ['A', 'B', 'C', 'D'], correctOptionIndex: 0, maxPoints: 1, explanation: 'Explanation 1' },
            { sourceQuestionId: qIds[1], competencyKey: 'c2', competencyName: 'Comp 2', topic: 'T2', difficulty: 'Medium', type: 'TRUE_FALSE', prompt: 'Q2 prompt text long enough?', options: ['True', 'False'], correctBoolean: true, maxPoints: 1, explanation: 'Explanation 2' },
            { sourceQuestionId: qIds[2], competencyKey: 'c1', competencyName: 'Comp 1', topic: 'T1', difficulty: 'Easy', type: 'MCQ', prompt: 'Q3 prompt text long enough?', options: ['A', 'B', 'C', 'D'], correctOptionIndex: 1, maxPoints: 1, explanation: 'Explanation 3' },
          ],
        };

        const picked = await selectQuestionSetFromSnapshot({
          snapshot,
          previousStudentAttempts: [{ questionSourceIds: [qIds[0]], questions: [] }],
          usedSignatures: new Set([computeQuestionSetSignature([qIds[0], qIds[1]])]),
          peerUsageById: new Map(),
        });
        assert.equal(fetchCalled, false);
        assert.equal(picked.questions.length, 2);
        // Should avoid seen qIds[0] and pick unseen qIds[2] + qIds[1]
        assert.equal(picked.questionSourceIds.some((id) => String(id) === String(qIds[2])), true);
        assert.equal(picked.questionSourceIds.some((id) => String(id) === String(qIds[0])), false);
        assert.equal(picked.selectionMeta.seenCount, 0);

        // Proven INFEASIBLE despite matching marginals
        const infeasibleSnapshot = {
          ...snapshot,
          approvedQuestions: [
            { sourceQuestionId: qIds[0], competencyKey: 'c1', competencyName: 'Comp 1', topic: 'T1', difficulty: 'Easy', type: 'MCQ', prompt: 'P1?', options: ['A', 'B', 'C', 'D'], maxPoints: 1 },
            { sourceQuestionId: qIds[1], competencyKey: 'c1', competencyName: 'Comp 1', topic: 'T1', difficulty: 'Medium', type: 'TRUE_FALSE', prompt: 'P2?', options: ['True', 'False'], maxPoints: 1 },
            { sourceQuestionId: qIds[2], competencyKey: 'c2', competencyName: 'Comp 2', topic: 'T2', difficulty: 'Easy', type: 'TRUE_FALSE', prompt: 'P3?', options: ['True', 'False'], maxPoints: 1 },
            { sourceQuestionId: qIds[3], competencyKey: 'c2', competencyName: 'Comp 2', topic: 'T2', difficulty: 'Medium', type: 'MCQ', prompt: 'P4?', options: ['A', 'B', 'C', 'D'], maxPoints: 1 },
          ],
        };
        await assert.rejects(
          () => selectQuestionSetFromSnapshot({ snapshot: infeasibleSnapshot, previousStudentAttempts: [], usedSignatures: new Set(), peerUsageById: new Map() }),
          (err) => err instanceof QuestionPoolError && err.code === 'INSUFFICIENT_APPROVED_QUESTIONS' && err.statusCode === 409
        );

        // Budget exhaustion -> UNKNOWN (503 POOL_FEASIBILITY_TIMEOUT), NOT INSUFFICIENT_APPROVED_QUESTIONS
        await assert.rejects(
          () => selectQuestionSetFromSnapshot({ snapshot, previousStudentAttempts: [], usedSignatures: new Set(), peerUsageById: new Map(), maxNodes: 1 }),
          (err) => err instanceof QuestionPoolError && err.code === 'POOL_FEASIBILITY_TIMEOUT' && err.statusCode === 503
        );
      } finally {
        globalThis.fetch = origFetch;
      }
    });
  });

  describe('10. Phase 2C Batch 2 — Duplicate Active Attempt Prevention, Migration Gate & Concurrency', () => {
    it('verifies index creation, partial uniqueness preserving SUBMITTED/EXPIRED, and refuses online standalone rebuild', async () => {
      await initDatabases();
      const sConn = mongoose.connections.find((c) => c.name === 'egsa_academy') || AiAssessmentAttempt.db;
      const suffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
      const tempAttemptSchema = new mongoose.Schema(AiAssessmentAttempt.schema.obj, { collection: `tmp_att_${suffix}` });
      const TempAttempt = sConn.model(`TmpAtt_${suffix}`, tempAttemptSchema);
      const fakeDbConn = {
        db: {
          admin: () => ({ command: async () => ({ msg: null, setName: null }) }), // standalone
          collection: () => sConn.db.collection(`tmp_gate_${suffix}`),
        },
      };

      try {
        const beforeCheck = await AiAssessmentAttempt.verifyActiveAttemptIndexReady({
          Model: TempAttempt,
          dbConn: fakeDbConn,
        });
        assert.equal(beforeCheck.ready, false);
        assert.equal(beforeCheck.indexExists, false);

        const rollout = await AiAssessmentAttempt.ensureActiveAttemptUniqueIndex({
          Model: TempAttempt,
          dbConn: fakeDbConn,
        });
        assert.equal(rollout.status, 'CREATED');
        assert.equal(rollout.indexCreated, true);

        const afterCheck = await AiAssessmentAttempt.verifyActiveAttemptIndexReady({
          Model: TempAttempt,
          dbConn: fakeDbConn,
        });
        assert.equal(afterCheck.ready, true);
        assert.equal(afterCheck.indexExists, true);
        assert.equal(afterCheck.gateStatus, 'READY');

        // Re-running rebuild without offline confirmation MUST be refused on standalone
        await assert.rejects(
          () =>
            AiAssessmentAttempt.ensureActiveAttemptUniqueIndex({
              Model: TempAttempt,
              dbConn: fakeDbConn,
              mode: 'rebuild',
            }),
          (err) => err.code === 'OFFLINE_CONFIRMATION_REQUIRED'
        );
        const parsed = parseMigrationArgs(['--mode=rebuild', '--offline-app-stopped', '--confirm-no-http-traffic']);
        assert.deepEqual(parsed, {
          mode: 'rebuild',
          allowOfflineDropRebuild: true,
          confirmAppStopped: true,
          expireOverdueConflicts: false,
          verifyOnly: false,
        });

        // Partial unique index preserves multiple SUBMITTED & EXPIRED attempts, while blocking 2nd IN_PROGRESS
        const sId = new mongoose.Types.ObjectId();
        const cId = new mongoose.Types.ObjectId();
        const bpId = new mongoose.Types.ObjectId();
        const baseDoc = {
          student: sId,
          course: cId,
          blueprintId: bpId,
          blueprintVersion: 1,
          passingThresholdSnapshot: 70,
          expiresAt: new Date(Date.now() + 600000),
          timeLimitMinutes: 15,
        };
        await TempAttempt.create({ ...baseDoc, attemptNumber: 1, status: 'SUBMITTED' });
        await TempAttempt.create({ ...baseDoc, attemptNumber: 2, status: 'SUBMITTED' });
        await TempAttempt.create({ ...baseDoc, attemptNumber: 3, status: 'EXPIRED' });
        await TempAttempt.create({ ...baseDoc, attemptNumber: 4, status: 'EXPIRED' });
        await TempAttempt.create({ ...baseDoc, attemptNumber: 5, status: 'IN_PROGRESS' });

        await assert.rejects(
          () => TempAttempt.create({ ...baseDoc, attemptNumber: 6, status: 'IN_PROGRESS' }),
          (err) => err.code === 11000
        );
        assert.equal(await TempAttempt.countDocuments({ student: sId, course: cId }), 5);
      } finally {
        delete sConn.models[`TmpAtt_${suffix}`];
        await sConn.db.collection(`tmp_att_${suffix}`).drop().catch(() => {});
        await sConn.db.collection(`tmp_gate_${suffix}`).drop().catch(() => {});
      }
    });

    it('detects existing active duplicates without deleting or altering valid records, and supports conservative overdue expiry', async () => {
      await initDatabases();
      const sConn = AiAssessmentAttempt.db;
      const suffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
      const tempAttemptSchema = new mongoose.Schema(AiAssessmentAttempt.schema.obj, { collection: `tmp_dup_${suffix}` });
      const TempAttempt = sConn.model(`TmpDup_${suffix}`, tempAttemptSchema);
      const fakeDbConn = {
        db: {
          admin: () => ({ command: async () => ({ msg: null, setName: null }) }),
          collection: () => sConn.db.collection(`tmp_dupgate_${suffix}`),
        },
      };

      try {
        const sId = new mongoose.Types.ObjectId();
        const cId = new mongoose.Types.ObjectId();
        const bpId = new mongoose.Types.ObjectId();

        // Seed 2 unexpired IN_PROGRESS attempts before unique index exists
        const a1 = await TempAttempt.create({
          student: sId,
          course: cId,
          blueprintId: bpId,
          blueprintVersion: 1,
          attemptNumber: 1,
          passingThresholdSnapshot: 70,
          status: 'IN_PROGRESS',
          expiresAt: new Date(Date.now() + 600000),
          timeLimitMinutes: 15,
        });
        const a2 = await TempAttempt.create({
          student: sId,
          course: cId,
          blueprintId: bpId,
          blueprintVersion: 1,
          attemptNumber: 2,
          passingThresholdSnapshot: 70,
          status: 'IN_PROGRESS',
          expiresAt: new Date(Date.now() + 600000),
          timeLimitMinutes: 15,
        });

        const blocked = await AiAssessmentAttempt.ensureActiveAttemptUniqueIndex({
          Model: TempAttempt,
          dbConn: fakeDbConn,
        });
        assert.equal(blocked.status, 'BLOCKED_UNRESOLVED_DUPLICATES');
        assert.equal(blocked.indexCreated, false);
        assert.equal(blocked.conflicts.length, 1);
        assert.equal(blocked.conflicts[0].count, 2);

        // Zero deletions and zero mutations on valid conflicting records
        assert.equal(await TempAttempt.countDocuments({ _id: { $in: [a1._id, a2._id] }, status: 'IN_PROGRESS' }), 2);

        // If a1 is made genuinely overdue and overdue opt-in is passed, ONLY a1 transitions to EXPIRED (never deleted)
        await TempAttempt.updateOne({ _id: a1._id }, { $set: { expiresAt: new Date(Date.now() - 60000) } });
        const resolved = await AiAssessmentAttempt.ensureActiveAttemptUniqueIndex({
          Model: TempAttempt,
          dbConn: fakeDbConn,
          expireOverdueConflicts: true,
        });
        assert.equal(resolved.status, 'CREATED');
        assert.equal(resolved.expiredOverdueCount, 1);
        assert.equal(await TempAttempt.countDocuments({ _id: { $in: [a1._id, a2._id] } }), 2);
        const a1Post = await TempAttempt.findById(a1._id).lean();
        const a2Post = await TempAttempt.findById(a2._id).lean();
        assert.equal(a1Post.status, 'EXPIRED');
        assert.equal(a2Post.status, 'IN_PROGRESS');
      } finally {
        delete sConn.models[`TmpDup_${suffix}`];
        await sConn.db.collection(`tmp_dup_${suffix}`).drop().catch(() => {});
        await sConn.db.collection(`tmp_dupgate_${suffix}`).drop().catch(() => {});
      }
    });

    it('enforces migration lease expiry, fencing epoch, stale owner rejection, and FAILED error recovery', async () => {
      await initDatabases();
      const sConn = AiAssessmentAttempt.db;
      const suffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;
      const gateColl = sConn.db.collection(`tmp_fencegate_${suffix}`);
      const fakeDbConn = {
        db: {
          admin: () => ({ command: async () => ({ msg: null, setName: null }) }),
          collection: () => gateColl,
        },
      };

      const failingModel = {
        aggregate: async () => [],
        collection: {
          indexes: async () => [],
          createIndex: async () => {
            throw new Error('SIMULATED_DDL_FAILURE');
          },
        },
      };

      try {
        // Unexpected failure moves gate MIGRATING -> FAILED so it is never left stuck
        await assert.rejects(
          () =>
            AiAssessmentAttempt.ensureActiveAttemptUniqueIndex({
              Model: failingModel,
              dbConn: fakeDbConn,
              heartbeatMs: 0,
            }),
          /SIMULATED_DDL_FAILURE/
        );
        const failedGate = await gateColl.findOne({ _id: AiAssessmentAttempt.MIGRATION_GATE_ID });
        assert.equal(failedGate.status, 'FAILED');
        assert.equal(failedGate.ownerToken, null);

        // Stale owner whose lease expired cannot mark gate READY after Process B acquires epoch N+1
        let createdCalls = 0;
        const okModel = {
          aggregate: async () => [],
          collection: {
            indexes: async () =>
              createdCalls > 0
                ? [
                    {
                      name: AiAssessmentAttempt.ACTIVE_ATTEMPT_INDEX_NAME,
                      unique: true,
                      key: { student: 1, course: 1 },
                      partialFilterExpression: { status: 'IN_PROGRESS' },
                    },
                  ]
                : [],
            createIndex: async () => {
              createdCalls += 1;
            },
          },
        };

        let staleFinished = false;
        await assert.rejects(
          () =>
            AiAssessmentAttempt.ensureActiveAttemptUniqueIndex({
              Model: okModel,
              dbConn: fakeDbConn,
              leaseTtlMs: 25,
              heartbeatMs: 0,
              ownerToken: 'owner-stale',
              beforeCreateIndexHook: async () => {
                // Wait past 25ms TTL so Process B steals ownership at higher fencingEpoch
                await new Promise((r) => setTimeout(r, 45));
                const bRes = await AiAssessmentAttempt.ensureActiveAttemptUniqueIndex({
                  Model: okModel,
                  dbConn: fakeDbConn,
                  leaseTtlMs: 5000,
                  heartbeatMs: 0,
                  ownerToken: 'owner-fresh',
                });
                assert.equal(bRes.status, 'CREATED');
                assert.equal(bRes.fencingEpoch > 1, true);
              },
            }),
          (err) => {
            staleFinished = err.code === 'LEASE_OWNERSHIP_LOST';
            return staleFinished;
          }
        );
        assert.equal(staleFinished, true);

        const finalGate = await gateColl.findOne({ _id: AiAssessmentAttempt.MIGRATION_GATE_ID });
        assert.equal(finalGate.status, 'READY');
        assert.equal(finalGate.ownerToken, null);
        assert.equal(finalGate.fencingEpoch > 1, true);
      } finally {
        await gateColl.drop().catch(() => {});
      }
    });

    it('production startup performs read-only verification while dev initializes locally, and runtime readiness failure returns 503', async () => {
      let ensureCalls = 0;
      const mockAttemptModel = {
        verifyActiveAttemptIndexReady: async () => ({
          ready: false,
          reason: 'INDEX_MISSING',
          indexExists: false,
          gateStatus: 'ABSENT',
        }),
        ensureActiveAttemptUniqueIndex: async () => {
          ensureCalls += 1;
          return { status: 'CREATED', indexCreated: true };
        },
      };

      const prodRes = await verifyAiAssessmentAttemptIndexAtStartup({
        isProduction: true,
        AttemptModel: mockAttemptModel,
      });
      assert.equal(prodRes.mode, 'read-only');
      assert.equal(prodRes.readiness.ready, false);
      assert.equal(ensureCalls, 0, 'Production startup must remain strictly read-only');

      const devRes = await verifyAiAssessmentAttemptIndexAtStartup({
        isProduction: false,
        AttemptModel: mockAttemptModel,
      });
      assert.equal(devRes.mode, 'local-init');
      assert.equal(ensureCalls, 1);

      // Runtime readiness failure returns clean 503 on POST /api/ai-assessment/start
      await initDatabases();
      const server = app.listen(0);
      await new Promise((res) => server.once('listening', res));
      const baseUrl = `http://127.0.0.1:${server.address().port}`;
      const origVerify = AiAssessmentAttempt.verifyActiveAttemptIndexReady;
      try {
        const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'demo.student@egsa.invalid', password: 'EgsaDemoStudent2026!' }),
        });
        assert.equal(loginRes.status, 200);
        const loginJson = await loginRes.json();
        const tok = loginJson?.data?.accessToken || loginJson?.data?.token;

        AiAssessmentAttempt.verifyActiveAttemptIndexReady = async () => ({
          ready: false,
          reason: 'GATE_MIGRATING',
          indexExists: true,
          gateStatus: 'MIGRATING',
        });
        const blockedStart = await fetch(`${baseUrl}/api/ai-assessment/start`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
          body: JSON.stringify({ courseId: '6ad68d5c553bc1845e0386a0' }),
        });
        assert.equal(blockedStart.status, 503);
        const blockedJson = await blockedStart.json();
        assert.equal(blockedJson.code, 'AI_ATTEMPT_INDEX_UNAVAILABLE');
      } finally {
        AiAssessmentAttempt.verifyActiveAttemptIndexReady = origVerify;
        await new Promise((res) => server.close(res));
      }
    });

    it('handles standalone vs replica-set transactions with retries and prevents retake/concurrent races from returning EXPIRED', async () => {
      await initDatabases();
      const cId = new mongoose.Types.ObjectId('6ad68d5c553bc1845e0386a0');
      const adminId = new mongoose.Types.ObjectId();
      const server = app.listen(0);
      await new Promise((res) => server.once('listening', res));
      const baseUrl = `http://127.0.0.1:${server.address().port}`;

      const origDetect = AiAssessmentAttempt.detectTransactionSupport;
      const origStartSession = AiAssessmentAttempt.startSession;
      const createdIds = [];

      try {
        await AiAssessmentAttempt.ensureActiveAttemptUniqueIndex();

        const prof = await CourseCompetencyProfile.create({
          course: cId,
          category: 'Space Technologies',
          levelTier: 1,
          blueprintStatus: 'DRAFT_AUTO',
          needsAdminReview: true,
          requiredCompetencies: [{ key: 'k1', name: 'Comp 1', weight: 1, minimumMastery: 60 }],
          learningObjectives: ['Obj 1'],
          topicsCovered: ['Topic 1'],
          isPilotEnabled: true,
        });
        const bp = await AiAssessmentBlueprint.create({
          course: cId,
          competencyProfile: prof._id,
          assessmentTopic: 'Concurrency Orbits',
          questionCount: 5,
          timeLimitMinutes: 15,
          typeDistribution: { mcq: 5, multiSelect: 0, trueFalse: 0, shortAnswer: 0 },
          difficultyDistribution: { easy: 5, medium: 0, hard: 0 },
          passingThreshold: 70,
          version: 1,
        });
        for (let i = 1; i <= 5; i += 1) {
          await AiAssessmentQuestion.create({
            course: cId,
            blueprintId: bp._id,
            blueprintVersion: 1,
            status: 'APPROVED',
            type: 'MCQ',
            competencyKey: 'k1',
            competencyName: 'Comp 1',
            topic: 'Concurrency Orbits',
            difficulty: 'Easy',
            prompt: `Concurrency orbital question #${i} testing race safety?`,
            normalizedPromptHash: `batch2-race-hash-${i}`,
            options: ['Opt A', 'Opt B', 'Opt C', 'Opt D'],
            correctOptionIndex: 0,
            explanation: 'Opt A explains the orbital answer clearly.',
            approvedByAdminId: adminId,
            approvedAt: new Date(),
          });
        }
        await approveCourseBlueprint({
          courseId: cId,
          adminId,
          approvalChecklist: {
            competenciesReviewed: true,
            learningObjectivesReviewed: true,
            questionBlueprintReviewed: true,
            prerequisitesReviewed: true,
          },
          reviewNotes: 'Approved for concurrency test',
        });

        const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: 'demo.student@egsa.invalid', password: 'EgsaDemoStudent2026!' }),
        });
        assert.equal(loginRes.status, 200);
        const loginJson = await loginRes.json();
        const tok = loginJson?.data?.accessToken || loginJson?.data?.token;
        const callStart = (retake) =>
          fetch(`${baseUrl}/api/ai-assessment/start`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
            body: JSON.stringify({ courseId: String(cId), retake }),
          }).then(async (r) => ({ status: r.status, json: await r.json() }));

        // 1) Standalone path: never calls startSession
        let startSessionCalls = 0;
        AiAssessmentAttempt.detectTransactionSupport = async () => ({ supportsTransactions: false, setName: null, msg: null });
        AiAssessmentAttempt.startSession = async (...args) => {
          startSessionCalls += 1;
          return origStartSession.apply(AiAssessmentAttempt, args);
        };

        // Parallel concurrent retake: false + retake: true race
        const parallelResults = await Promise.all([
          callStart(false),
          callStart(false),
          callStart(true),
          callStart(false),
        ]);
        assert.equal(startSessionCalls, 0, 'Standalone topology must never call startSession');

        for (const r of parallelResults) {
          assert.equal([200, 201, 409].includes(r.status), true, `Unexpected status ${r.status}`);
          if (r.status === 200 || r.status === 201) {
            assert.equal(r.json.data.status, 'IN_PROGRESS', 'Must NEVER return an EXPIRED attempt');
            assert.equal(new Date(r.json.data.expiresAt).getTime() > Date.now(), true);
            createdIds.push(r.json.data.attemptId);
          } else {
            assert.equal(r.json.code, 'CONCURRENT_START_CONFLICT');
          }
        }
        const activeInDb = await AiAssessmentAttempt.countDocuments({
          course: cId,
          status: 'IN_PROGRESS',
        });
        assert.equal(activeInDb <= 1, true, 'At most one IN_PROGRESS attempt per student/course');

        // 2) Replica-set transaction retry test on WriteConflict (code 112)
        await AiAssessmentAttempt.updateMany({ course: cId, status: 'IN_PROGRESS' }, { $set: { status: 'EXPIRED' } });
        AiAssessmentAttempt.detectTransactionSupport = async () => ({
          supportsTransactions: true,
          setName: 'rs0',
          msg: null,
        });
        let txInvocations = 0;
        const origDbCollection = AiAssessmentAttempt.db.collection.bind(AiAssessmentAttempt.db);
        const origCollSpy = AiAssessmentAttempt.db.collection;
        AiAssessmentAttempt.db.collection = (name) => {
          const coll = origDbCollection(name);
          if (name === AiAssessmentAttempt.MIGRATION_GATE_COLLECTION) {
            const origFindOneAndUpdate = coll.findOneAndUpdate.bind(coll);
            return new Proxy(coll, {
              get(target, prop) {
                if (prop === 'findOneAndUpdate') {
                  return async (filter, update, opts) => {
                    if (opts && 'session' in opts) {
                      return { _id: AiAssessmentAttempt.MIGRATION_GATE_ID, status: 'READY', commitSeq: 1 };
                    }
                    return origFindOneAndUpdate(filter, update, opts);
                  };
                }
                return typeof target[prop] === 'function' ? target[prop].bind(target) : target[prop];
              },
            });
          }
          return coll;
        };

        const origCreate = AiAssessmentAttempt.create;
        const origFindOne = AiAssessmentAttempt.findOne;
        const origUpdateMany = AiAssessmentAttempt.updateMany;
        AiAssessmentAttempt.startSession = async () => ({
          withTransaction: async (fn) => {
            txInvocations += 1;
            if (txInvocations === 1) {
              const conflictErr = new Error('WriteConflict');
              conflictErr.code = 112;
              conflictErr.errorLabels = ['TransientTransactionError'];
              throw conflictErr;
            }
            await fn();
          },
          endSession: async () => {},
        });
        AiAssessmentAttempt.create = async (docs) => {
          const list = Array.isArray(docs) ? docs : [docs];
          return origCreate.call(AiAssessmentAttempt, list);
        };
        AiAssessmentAttempt.updateMany = (filter, update) =>
          origUpdateMany.call(AiAssessmentAttempt, filter, update);
        AiAssessmentAttempt.findOne = new Proxy(origFindOne.bind(AiAssessmentAttempt), {
          apply(target, thisArg, argArray) {
            const q = target(...argArray);
            q.session = () => q;
            return q;
          },
        });

        try {
          const rsStart = await callStart(true);
          assert.equal(rsStart.status, 201);
          assert.equal(txInvocations, 2, 'Should retry once after TransientTransactionError WriteConflict');
          assert.equal(rsStart.json.data.status, 'IN_PROGRESS');
          createdIds.push(rsStart.json.data.attemptId);
        } finally {
          AiAssessmentAttempt.db.collection = origCollSpy;
          AiAssessmentAttempt.create = origCreate;
          AiAssessmentAttempt.updateMany = origUpdateMany;
          AiAssessmentAttempt.findOne = origFindOne;
        }
      } finally {
        AiAssessmentAttempt.detectTransactionSupport = origDetect;
        AiAssessmentAttempt.startSession = origStartSession;
        await AiAssessmentAttempt.deleteMany({ course: cId });
        await AiAssessmentBlueprintSnapshot.deleteMany({ course: cId });
        await AiAssessmentQuestion.deleteMany({ course: cId });
        await AiAssessmentBlueprint.deleteMany({ course: cId });
        await CourseCompetencyProfile.deleteMany({ course: cId });
        await AuditLog.deleteMany({ 'after.courseId': cId });
        await new Promise((res) => server.close(res));
      }
    });
  });

  describe('11. Phase 2C Batch 3 — Backend-Authoritative Answer Saving & CAS Recovery', () => {
    it('supports partial updates preserving prior answers, monotonic CAS revisions, 409 conflicts, reload recovery, and security rejection', async () => {
      await initDatabases();
      const cId = new mongoose.Types.ObjectId('6ad68d5c553bc1845e0386a0');
      const adminId = new mongoose.Types.ObjectId();
      const server = app.listen(0);
      await new Promise((res) => server.once('listening', res));
      const baseUrl = `http://127.0.0.1:${server.address().port}`;

      try {
        await AiAssessmentAttempt.ensureActiveAttemptUniqueIndex();

        const prof = await CourseCompetencyProfile.create({
          course: cId,
          category: 'Space Technologies',
          levelTier: 1,
          blueprintStatus: 'DRAFT_AUTO',
          needsAdminReview: true,
          requiredCompetencies: [{ key: 'k1', name: 'Comp 1', weight: 1, minimumMastery: 60 }],
          learningObjectives: ['Obj 1'],
          topicsCovered: ['Topic 1'],
          isPilotEnabled: true,
        });
        const bp = await AiAssessmentBlueprint.create({
          course: cId,
          competencyProfile: prof._id,
          assessmentTopic: 'CAS Recovery Topic',
          questionCount: 5,
          timeLimitMinutes: 15,
          typeDistribution: { mcq: 4, multiSelect: 1, trueFalse: 0, shortAnswer: 0 },
          difficultyDistribution: { easy: 4, medium: 1, hard: 0 },
          passingThreshold: 70,
          version: 1,
        });
        for (let i = 1; i <= 4; i += 1) {
          await AiAssessmentQuestion.create({
            course: cId,
            blueprintId: bp._id,
            blueprintVersion: 1,
            status: 'APPROVED',
            type: 'MCQ',
            competencyKey: 'k1',
            competencyName: 'Comp 1',
            topic: 'CAS Recovery Topic',
            difficulty: 'Easy',
            prompt: `CAS recovery MCQ question #${i} testing backend persistence?`,
            normalizedPromptHash: `batch3-cas-hash-${i}`,
            options: ['Opt 0', 'Opt 1', 'Opt 2', 'Opt 3'],
            correctOptionIndex: 0,
            explanation: 'Opt 0 is validated for CAS test.',
            approvedByAdminId: adminId,
            approvedAt: new Date(),
          });
        }
        await AiAssessmentQuestion.create({
          course: cId,
          blueprintId: bp._id,
          blueprintVersion: 1,
          status: 'APPROVED',
          type: 'MULTI_SELECT',
          competencyKey: 'k1',
          competencyName: 'Comp 1',
          topic: 'CAS Recovery Topic',
          difficulty: 'Medium',
          prompt: 'CAS recovery MULTI_SELECT question testing array answer persistence?',
          normalizedPromptHash: 'batch3-cas-hash-ms',
          options: ['Choice A', 'Choice B', 'Choice C', 'Choice D'],
          correctOptionIndices: [0, 1],
          explanation: 'Choices A and B are validated.',
          approvedByAdminId: adminId,
          approvedAt: new Date(),
        });
        await approveCourseBlueprint({
          courseId: cId,
          adminId,
          approvalChecklist: {
            competenciesReviewed: true,
            learningObjectivesReviewed: true,
            questionBlueprintReviewed: true,
            prerequisitesReviewed: true,
          },
          reviewNotes: 'Approved for Batch 3 CAS test',
        });

        const loginFn = async (email, password) => {
          const r = await fetch(`${baseUrl}/api/auth/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email, password }),
          });
          assert.equal(r.status, 200);
          const j = await r.json();
          return j?.data?.accessToken || j?.data?.token;
        };

        const tokA = await loginFn('demo.student@egsa.invalid', 'EgsaDemoStudent2026!');
        const tokB = await loginFn('sara.demo@egsa-academy.example', 'Password123!');

        const patchAnswers = async (attemptId, tok, body) => {
          const r = await fetch(`${baseUrl}/api/ai-assessment/attempts/${attemptId}/answers`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}` },
            body: JSON.stringify(body),
          });
          return { status: r.status, json: await r.json() };
        };

        const startRes = await fetch(`${baseUrl}/api/ai-assessment/start`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokA}` },
          body: JSON.stringify({ courseId: String(cId) }),
        });
        const startJson = await startRes.json();
        assert.equal(startRes.status, 201);
        assert.equal(startJson.data.answerRevision, 0);
        const attemptId = startJson.data.attemptId;
        const qs = startJson.data.questions;
        const qMcq = qs.find((q) => q.type === 'MCQ');
        const qMs = qs.find((q) => q.type === 'MULTI_SELECT');

        // 1) Save MCQ first -> revision increments 0 -> 1
        const save1 = await patchAnswers(attemptId, tokA, {
          expectedRevision: 0,
          answers: [{ questionId: qMcq.questionId, selectedIndex: 2 }],
        });
        assert.equal(save1.status, 200);
        assert.equal(save1.json.data.answerRevision, 1);
        assert.ok(save1.json.data.lastSavedAt);
        assert.equal(save1.json.data.answers.find((a) => a.questionId === qMcq.questionId)?.selectedIndex, 2);

        // 2) Partial update saving ONLY qMs with expectedRevision: 1 -> preserves qMcq answer and bumps rev -> 2
        const save2 = await patchAnswers(attemptId, tokA, {
          expectedRevision: 1,
          answers: [{ questionId: qMs.questionId, selectedIndices: [0, 3] }],
        });
        assert.equal(save2.status, 200);
        assert.equal(save2.json.data.answerRevision, 2);
        assert.equal(save2.json.data.answers.find((a) => a.questionId === qMcq.questionId)?.selectedIndex, 2);
        assert.deepEqual(save2.json.data.answers.find((a) => a.questionId === qMs.questionId)?.selectedIndices, [0, 3]);

        // 3) Reload / another tab GET /attempts/:attemptId recovers latest backend answers & answerRevision === 2
        const reloadRes = await fetch(`${baseUrl}/api/ai-assessment/attempts/${attemptId}`, {
          headers: { Authorization: `Bearer ${tokA}` },
        });
        const reloadJson = await reloadRes.json();
        assert.equal(reloadRes.status, 200);
        assert.equal(reloadJson.data.answerRevision, 2);
        assert.equal(reloadJson.data.answers.find((a) => a.questionId === qMcq.questionId)?.selectedIndex, 2);
        assert.deepEqual(reloadJson.data.answers.find((a) => a.questionId === qMs.questionId)?.selectedIndices, [0, 3]);

        // 4) Stale expectedRevision (1) returns 409 DRAFT_REVISION_CONFLICT with current server state without overwriting
        const staleSave = await patchAnswers(attemptId, tokA, {
          expectedRevision: 1,
          answers: [{ questionId: qMcq.questionId, selectedIndex: 0 }],
        });
        assert.equal(staleSave.status, 409);
        assert.equal(staleSave.json.code, 'DRAFT_REVISION_CONFLICT');
        assert.equal(staleSave.json.data.answerRevision, 2);
        assert.equal(staleSave.json.data.answers.find((a) => a.questionId === qMcq.questionId)?.selectedIndex, 2);

        // 5) Malicious grading fields, invalid questionIds, invalid answer shapes, and cross-student writes rejected
        const mal1 = await patchAnswers(attemptId, tokA, {
          expectedRevision: 2,
          evaluation: { percentage: 100 },
          answers: [{ questionId: qMcq.questionId, selectedIndex: 1 }],
        });
        assert.equal(mal1.status, 400);
        assert.equal(mal1.json.code, 'MALICIOUS_GRADING_FIELDS');

        const mal2 = await patchAnswers(attemptId, tokA, {
          expectedRevision: 2,
          answers: [{ questionId: qMcq.questionId, selectedIndex: 1, earnedPoints: 5 }],
        });
        assert.equal(mal2.status, 400);
        assert.equal(mal2.json.code, 'MALICIOUS_GRADING_FIELDS');

        const badQ = await patchAnswers(attemptId, tokA, {
          expectedRevision: 2,
          answers: [{ questionId: 'nonexistent-qid', selectedIndex: 0 }],
        });
        assert.equal(badQ.status, 400);
        assert.equal(badQ.json.code, 'INVALID_QUESTION_ID');

        const badShape = await patchAnswers(attemptId, tokA, {
          expectedRevision: 2,
          answers: [{ questionId: qMcq.questionId, booleanAnswer: true }],
        });
        assert.equal(badShape.status, 400);
        assert.equal(badShape.json.code, 'INVALID_ANSWER_SHAPE');

        const otherStudent = await patchAnswers(attemptId, tokB, {
          expectedRevision: 2,
          answers: [{ questionId: qMcq.questionId, selectedIndex: 1 }],
        });
        assert.equal(otherStudent.status, 404);

        // 6) Concurrent overlapping PATCH requests with same expectedRevision: only 1 succeeds (200 -> rev 3), other gets 409 conflict
        const [conc1, conc2] = await Promise.all([
          patchAnswers(attemptId, tokA, {
            expectedRevision: 2,
            answers: [{ questionId: qMcq.questionId, selectedIndex: 1 }],
          }),
          patchAnswers(attemptId, tokA, {
            expectedRevision: 2,
            answers: [{ questionId: qMcq.questionId, selectedIndex: 3 }],
          }),
        ]);
        const statuses = [conc1.status, conc2.status].sort();
        assert.deepEqual(statuses, [200, 409]);

        // 7) After submission -> PATCH rejected with 409 ASSESSMENT_ALREADY_SUBMITTED; after expiry -> 409 ASSESSMENT_EXPIRED
        await AiAssessmentAttempt.findByIdAndUpdate(attemptId, { $set: { status: 'SUBMITTED', submittedAt: new Date() } });
        const afterSubmit = await patchAnswers(attemptId, tokA, {
          expectedRevision: 3,
          answers: [{ questionId: qMcq.questionId, selectedIndex: 0 }],
        });
        assert.equal(afterSubmit.status, 409);
        assert.equal(afterSubmit.json.code, 'ASSESSMENT_ALREADY_SUBMITTED');

        await AiAssessmentAttempt.findByIdAndUpdate(attemptId, {
          $set: { status: 'EXPIRED', expiresAt: new Date(Date.now() - 60000) },
        });
        const afterExpire = await patchAnswers(attemptId, tokA, {
          expectedRevision: 3,
          answers: [{ questionId: qMcq.questionId, selectedIndex: 0 }],
        });
        assert.equal(afterExpire.status, 409);
        assert.equal(afterExpire.json.code, 'ASSESSMENT_EXPIRED');
      } finally {
        await AiAssessmentAttempt.deleteMany({ course: cId });
        await AiAssessmentBlueprintSnapshot.deleteMany({ course: cId });
        await AiAssessmentQuestion.deleteMany({ course: cId });
        await AiAssessmentBlueprint.deleteMany({ course: cId });
        await CourseCompetencyProfile.deleteMany({ course: cId });
        await AuditLog.deleteMany({ 'after.courseId': cId });
        await new Promise((res) => server.close(res));
      }
    });
  });

  describe('12. Phase 2C Batch 4 — Deterministic Grading, Non-Blocking Fallback & Learning Objective Grounding', () => {
    it('completes deterministic grading when Ollama is unavailable, times out, or returns invalid/empty JSON and tracks explanationStatus', async () => {
      const {
        EXPLANATION_STATUS,
        buildQuestionFallbackExplanation,
      } = require('../src/modules/aiAssessment/services/gradingService');
      const { buildGapAnalysisPrompt } = require('../src/modules/aiAssessment/prompts/assessmentPrompts');

      const cId = new mongoose.Types.ObjectId();
      const verifiedProfile = makeSampleProfile(cId, {
        learningObjectives: [
          'Calculate free-space path loss in satellite RF downlinks',
          'Interpret CCSDS telemetry frame headers accurately',
        ],
      });
      const blueprint = makeSampleBlueprint({ course: cId });
      const questions = validateGeneratedQuestions(makeValidAiQuestionsPayload(), {
        blueprint,
        profile: verifiedProfile,
      }).filter((q) => q.type !== 'SHORT_ANSWER');

      // Ensure at least one question has explicit verified learningObjective + explanation, and test missing explanation fallback
      questions[0].learningObjective = 'Calculate free-space path loss in satellite RF downlinks';
      questions[0].explanation = 'Free-space path loss depends on distance and carrier frequency.';
      const missingExpQ = { ...questions[0], explanation: '' };
      const qFallback = buildQuestionFallbackExplanation(missingExpQ, verifiedProfile.learningObjectives);
      assert.equal(qFallback.status, EXPLANATION_STATUS.FALLBACK);
      assert.match(qFallback.text, /Calculate free-space path loss in satellite RF downlinks/);

      const qPresent = buildQuestionFallbackExplanation(questions[0], verifiedProfile.learningObjectives);
      assert.equal(qPresent.status, EXPLANATION_STATUS.COMPLETED);

      // Prompt builder must include verified learning objectives & guard against invention
      const promptBuilt = buildGapAnalysisPrompt({
        course: { title: 'CubeSat RF', level: 'Core Skills', levelTier: 2, category: 'Space Technologies' },
        percentage: 50,
        readinessLevel: 'NEEDS_IMPROVEMENT',
        passingThreshold: 70,
        skillBreakdown: [{ competencyKey: 'rf_link', competencyName: 'RF Link Budget', earnedPoints: 0, maxPoints: 1, percentage: 0, status: 'GAP' }],
        missingCompetencies: ['RF Link Budget'],
        candidateRecommendations: [],
        learningObjectives: verifiedProfile.learningObjectives,
        questionObjectives: [{ competencyName: 'RF Link Budget', learningObjective: questions[0].learningObjective, isCorrect: false }],
      });
      assert.match(promptBuilt.userPrompt, /Calculate free-space path loss in satellite RF downlinks/);
      assert.match(promptBuilt.systemInstruction, /Never invent new competencies/i);

      const attempt = {
        _id: new mongoose.Types.ObjectId(),
        course: cId,
        questions,
        passingThresholdSnapshot: 70,
        readinessBandsSnapshot: blueprint.readinessBands,
        aiMetadata: { provider: 'snapshot_pool', model: '' },
      };

      const submittedAnswers = questions.map((q) => {
        if (q.type === 'MCQ') return { questionId: q.questionId, selectedIndex: q.correctOptionIndex };
        if (q.type === 'MULTI_SELECT') return { questionId: q.questionId, selectedIndices: [0] }; // 1 of 2 correct => partial 1/2
        if (q.type === 'TRUE_FALSE') return { questionId: q.questionId, booleanAnswer: false }; // wrong
        return { questionId: q.questionId };
      });

      const failureModes = [
        async () => {
          const e = new Error('Timed out');
          e.name = 'AbortError';
          e.code = 'AI_PROVIDER_TIMEOUT';
          throw e;
        },
        async () => ({ ok: false, status: 503, json: async () => ({ error: 'Ollama down' }) }),
        async () => ({
          ok: true,
          json: async () => ({ message: { content: '{"explanation": "", "detailedGapAnalysis": ""}' } }),
        }),
      ];

      let expectedScore = null;
      for (const failFetch of failureModes) {
        process.env.AI_PROVIDER = 'ollama';
        process.env.OLLAMA_BASE_URL = 'http://localhost:11434';
        process.env.OLLAMA_MODEL = 'qwen2.5:3b';
        process.env.AI_MAX_RETRIES = '0';

        const evalRes = await evaluateAttempt({
          attempt,
          course: { _id: cId, title: 'CubeSat RF', category: 'Space Technologies', level: 'Core Skills', levelTier: 2 },
          profile: verifiedProfile,
          submittedAnswers,
          recommendFn: async () => [],
          fetchImpl: async (url) => {
            if (String(url).endsWith('/api/tags')) {
              return { ok: true, json: async () => ({ models: [{ name: 'qwen2.5:3b' }] }) };
            }
            return failFetch(url);
          },
          logWriter: async () => {},
        });

        assert.equal(evalRes.evaluation.explanationStatus, EXPLANATION_STATUS.FALLBACK);
        assert.equal(evalRes.gradingMetadata.gradingPromptVersion, '');
        assert.ok(evalRes.evaluation.explanation.length > 20);
        assert.match(evalRes.evaluation.detailedGapAnalysis, /Calculate free-space path loss/i);
        if (expectedScore === null) expectedScore = evalRes.evaluation.totalScore;
        assert.equal(evalRes.evaluation.totalScore, expectedScore);
      }

      // Pre-submit sanitizer hides explanations and learningObjective; post-submit exposes them safely without answer keys
      const inProgressSanitized = sanitizeAttemptForStudent(
        {
          ...attempt,
          status: 'IN_PROGRESS',
          answers: [],
        },
        { includeResults: true, verifiedObjectives: verifiedProfile.learningObjectives }
      );
      for (const sq of inProgressSanitized.questions) {
        assert.equal(sq.explanation, undefined);
        assert.equal(sq.learningObjective, undefined);
        assert.equal(sq.correctOptionIndex, undefined);
      }

      const submittedSanitized = sanitizeAttemptForStudent(
        {
          ...attempt,
          status: 'SUBMITTED',
          answers: [],
          evaluation: { percentage: 60, explanation: 'Fallback text', explanationStatus: 'FALLBACK' },
          aiMetadata: { gradingPromptVersion: '' },
        },
        { includeResults: true, verifiedObjectives: verifiedProfile.learningObjectives }
      );
      assert.equal(submittedSanitized.evaluation.explanationStatus, 'FALLBACK');
      assert.equal(submittedSanitized.questions[0].learningObjective, questions[0].learningObjective);
      assert.equal(submittedSanitized.questions[0].explanationStatus, 'COMPLETED');
      assert.equal(submittedSanitized.questions[0].correctOptionIndex, undefined);
    });

    it('loads frozen snapshot.profileSnapshot during submission, completes on Ollama timeout, and keeps legacy history readable', async () => {
      await initDatabases();

      const cId = new mongoose.Types.ObjectId('6ad68d5c553bc1845e0386a0');
      const adminId = new mongoose.Types.ObjectId('6ae1057a9886cbf97d4f9a01');
      const originalFetch = globalThis.fetch;
      const originalEnv = { ...process.env };
      const server = http.createServer(app);
      await new Promise((res) => server.listen(0, '127.0.0.1', res));
      const baseUrl = `http://127.0.0.1:${server.address().port}`;

      const callApi = async (urlPath, { method = 'GET', token = null, body = null } = {}) => {
        const r = await originalFetch(`${baseUrl}${urlPath}`, {
          method,
          headers: {
            ...(body !== null ? { 'Content-Type': 'application/json' } : {}),
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          ...(body !== null ? { body: JSON.stringify(body) } : {}),
        });
        return { status: r.status, json: await r.json().catch(() => ({})) };
      };

      const loginRes = await callApi('/api/auth/login', {
        method: 'POST',
        body: { email: 'demo.student@egsa.invalid', password: 'EgsaDemoStudent2026!' },
      });
      assert.equal(loginRes.status, 200);
      const tokStudent = loginRes.json.data?.accessToken || loginRes.json.data?.token;
      const studentId = new mongoose.Types.ObjectId(loginRes.json.data?.user?._id || '6ae1057a9886cbf97d4f9d59');

      try {
        await AiAssessmentAttempt.ensureActiveAttemptUniqueIndex();

        const prof = await CourseCompetencyProfile.create({
          course: cId,
          category: 'Space Technologies',
          levelTier: 2,
          blueprintStatus: 'ADMIN_VERIFIED',
          approvalChecklist: {
            competenciesReviewed: true,
            learningObjectivesReviewed: true,
            questionBlueprintReviewed: true,
            prerequisitesReviewed: true,
          },
          approvedByAdminId: adminId,
          approvedAt: new Date(),
          needsAdminReview: false,
          requiredCompetencies: [{ key: 'orb_vel', name: 'Orbital Velocity', weight: 1, minimumMastery: 70 }],
          learningObjectives: [
            'Derive circular orbital velocity from gravitational parameter',
            'Relate orbital altitude to orbital speed',
          ],
          topicsCovered: ['Astrodynamics'],
          isPilotEnabled: true,
        });

        const bpDoc = await AiAssessmentBlueprint.create({
          course: cId,
          competencyProfile: prof._id,
          assessmentTopic: 'Orbital Velocity Check',
          purpose: 'Verify frozen profileSnapshot grading.',
          instructions: 'Select the best option.',
          targetDifficulty: 'Beginner',
          questionCount: 5,
          timeLimitMinutes: 15,
          passingThreshold: 70,
          typeDistribution: { mcq: 5, multiSelect: 0, trueFalse: 0, shortAnswer: 0 },
          difficultyDistribution: { easy: 5, medium: 0, hard: 0 },
          competencyDistribution: [{ competencyKey: 'orb_vel', count: 5 }],
          isActive: true,
          version: 1,
        });

        const seededSpecs = [
          {
            prompt: 'Which physical law governs circular orbital velocity around Earth?',
            learningObjective: 'Derive circular orbital velocity from gravitational parameter',
            options: ['Newton gravitation', 'Boyle law', 'Ohm law', 'Snell law'],
            correctOptionIndex: 0,
            explanation: 'Centripetal acceleration equals gravitational acceleration from GM/r^2.',
          },
          {
            prompt: 'How does circular orbital speed change when altitude increases?',
            learningObjective: 'Relate orbital altitude to orbital speed',
            options: ['Increases', 'Decreases', 'Remains constant', 'Becomes zero'],
            correctOptionIndex: 1,
            explanation: 'By v = sqrt(GM/r), increasing radius r lowers circular orbital speed.',
            snapshotExplanationOverride: '', // Intentionally empty on snapshot copy -> verifies per-question objective-grounded FALLBACK post-submit
          },
          {
            prompt: 'Which parameter increases centripetal acceleration for a given radius?',
            learningObjective: 'Derive circular orbital velocity from gravitational parameter',
            options: ['Higher tangential velocity', 'Lower mass density', 'Shorter solar panel', 'Darker thermal paint'],
            correctOptionIndex: 0,
            explanation: 'Centripetal acceleration scales with v^2/r.',
          },
          {
            prompt: 'What happens to orbital period as semi-major axis increases?',
            learningObjective: 'Relate orbital altitude to orbital speed',
            options: ['Period decreases', 'Period increases', 'Period vanishes', 'Period becomes negative'],
            correctOptionIndex: 1,
            explanation: 'By Kepler third law, period squared scales with semi-major axis cubed.',
          },
          {
            prompt: 'Which quantity in GM/r stays constant for a circular orbit?',
            learningObjective: 'Derive circular orbital velocity from gravitational parameter',
            options: ['Orbital radius r', 'Atmosphere drag', 'Solar flux', 'Magnetic tilt'],
            correctOptionIndex: 0,
            explanation: 'A circular orbit maintains constant radial distance from the central body.',
          },
        ];

        const seededQs = await AiAssessmentQuestion.insertMany(
          seededSpecs.map((spec, idx) => ({
            course: cId,
            blueprintId: bpDoc._id,
            blueprintVersion: 1,
            competencyKey: 'orb_vel',
            competencyName: 'Orbital Velocity',
            learningObjective: spec.learningObjective,
            topic: 'Astrodynamics',
            difficulty: 'Easy',
            type: 'MCQ',
            prompt: spec.prompt,
            normalizedPromptHash: `batch4-hash-${idx}-${Date.now()}`,
            options: spec.options,
            correctOptionIndex: spec.correctOptionIndex,
            maxPoints: 1,
            explanation: spec.explanation,
            status: 'APPROVED',
            approvedByAdminId: adminId,
            approvedAt: new Date(),
          }))
        );

        await AiAssessmentBlueprintSnapshot.create({
          course: cId,
          blueprintId: bpDoc._id,
          version: 1,
          isLatestApproved: true,
          publicationStatus: 'ACTIVE',
          profileSnapshot: {
            requiredCompetencies: [
              { key: 'orb_vel', name: 'Orbital Velocity', weight: 1, minimumMastery: 70 },
            ],
            learningObjectives: [
              'Derive circular orbital velocity from gravitational parameter',
              'Relate orbital altitude to orbital speed',
            ],
            topicsCovered: ['Astrodynamics'],
            prerequisiteCourses: [],
          },
          blueprintSnapshot: {
            assessmentTopic: 'Orbital Velocity Check',
            purpose: 'Verify frozen profileSnapshot grading.',
            instructions: 'Select the best option.',
            targetDifficulty: 'Easy',
            questionCount: 5,
            timeLimitMinutes: 15,
            typeDistribution: { mcq: 5, multiSelect: 0, trueFalse: 0, shortAnswer: 0 },
            difficultyDistribution: { easy: 5, medium: 0, hard: 0 },
            competencyDistribution: [{ competencyKey: 'orb_vel', count: 5 }],
            passingThreshold: 70,
            readinessBands: { stronglyPreparedMin: 85, preparedMin: 70, needsImprovementMin: 50 },
          },
          approvedQuestions: seededQs.map((q, idx) => ({
            sourceQuestionId: q._id,
            type: q.type,
            competencyKey: q.competencyKey,
            competencyName: q.competencyName,
            topic: q.topic,
            difficulty: q.difficulty,
            prompt: q.prompt,
            options: q.options,
            maxPoints: q.maxPoints,
            correctOptionIndex: q.correctOptionIndex,
            explanation:
              seededSpecs[idx]?.snapshotExplanationOverride !== undefined
                ? seededSpecs[idx].snapshotExplanationOverride
                : q.explanation,
          })),
          approvedQuestionIds: seededQs.map((q) => q._id),
          approvedByAdminId: adminId,
          approvedAt: new Date(),
        });

        // Modify live draft profile while Snapshot v1 stays ACTIVE -> submission MUST grade against FROZEN snapshot.profileSnapshot
        await CourseCompetencyProfile.updateOne(
          { course: cId },
          {
            $set: {
              requiredCompetencies: [{ key: 'orb_vel', name: 'LIVE DRAFT CHANGED', weight: 1, minimumMastery: 90 }],
              learningObjectives: ['Unpublished draft objective that must NOT appear in v1 grading'],
              blueprintStatus: 'DRAFT_AUTO',
            },
          }
        );

        const startRes = await callApi('/api/ai-assessment/start', {
          method: 'POST',
          token: tokStudent,
          body: { courseId: String(cId) },
        });
        assert.equal(startRes.status, 201);
        const attemptId = startRes.json.data.attemptId;

        // Before submission: explanations, learningObjective, and answer keys MUST NOT be present
        for (const q of startRes.json.data.questions) {
          assert.equal(q.explanation, undefined);
          assert.equal(q.learningObjective, undefined);
          assert.equal(q.correctOptionIndex, undefined);
        }

        // Submit while Ollama /api/chat times out -> must succeed deterministically with FALLBACK
        process.env.AI_PROVIDER = 'ollama';
        process.env.OLLAMA_BASE_URL = 'http://127.0.0.1:11434';
        process.env.OLLAMA_MODEL = 'qwen2.5:3b';
        process.env.AI_MAX_RETRIES = '0';

        let capturedGapPrompt = '';
        globalThis.fetch = async (url, init) => {
          if (String(url).startsWith('http://127.0.0.1:11434/api/tags')) {
            return { ok: true, json: async () => ({ models: [{ name: 'qwen2.5:3b' }] }) };
          }
          if (String(url).startsWith('http://127.0.0.1:11434/api/chat')) {
            capturedGapPrompt = String(init?.body || '');
            const abortErr = new Error('Ollama timeout');
            abortErr.name = 'AbortError';
            throw abortErr;
          }
          return originalFetch(url, init);
        };

        // Select the exact option texts that were at index 0 before safe option shuffling -> 3 correct out of 5 = 60% (< 70% => GAP)
        const originalFirstChoices = new Set([
          'Newton gravitation',
          'Increases',
          'Higher tangential velocity',
          'Period decreases',
          'Orbital radius r',
        ]);
        const submitAnswers = startRes.json.data.questions.map((q) => ({
          questionId: q.questionId,
          selectedIndex: Math.max(0, q.options.findIndex((o) => originalFirstChoices.has(o))),
        }));
        const submitRes = await callApi(`/api/ai-assessment/attempts/${attemptId}/submit`, {
          method: 'POST',
          token: tokStudent,
          body: { answers: submitAnswers },
        });

        assert.equal(submitRes.status, 200);
        assert.equal(submitRes.json.data.status, 'SUBMITTED');
        assert.equal(submitRes.json.data.evaluation.totalScore, 3);
        assert.equal(submitRes.json.data.evaluation.percentage, 60);
        assert.equal(submitRes.json.data.evaluation.explanationStatus, 'FALLBACK');
        assert.equal(submitRes.json.data.evaluation.skillBreakdown[0].competencyName, 'Orbital Velocity');
        // Prompt context & fallback MUST use frozen snapshot objectives, NOT unpublished draft
        assert.match(capturedGapPrompt, /Derive circular orbital velocity/);
        assert.doesNotMatch(capturedGapPrompt, /Unpublished draft objective/);
        assert.match(submitRes.json.data.evaluation.detailedGapAnalysis, /Derive circular orbital velocity/);

        // Verify dedicated MongoDB field evaluation.explanationStatus persisted independently of gradingPromptVersion
        const storedAttempt = await AiAssessmentAttempt.findById(attemptId).lean();
        assert.equal(storedAttempt.evaluation.explanationStatus, 'FALLBACK');
        assert.equal(storedAttempt.aiMetadata?.gradingPromptVersion, '');

        // Reload via GET /result -> preserves FALLBACK status & per-question AI vs Fallback explanations
        const resReload = await callApi(`/api/ai-assessment/attempts/${attemptId}/result`, { token: tokStudent });
        assert.equal(resReload.status, 200);
        assert.equal(resReload.json.data.evaluation.explanationStatus, 'FALLBACK');
        const qByPrompt = new Map(resReload.json.data.questions.map((q) => [q.prompt, q]));
        const qExplained = Array.from(qByPrompt.values()).find((q) => q.prompt.includes('physical law'));
        const qUnexplained = Array.from(qByPrompt.values()).find((q) => q.prompt.includes('altitude'));
        assert.equal(qExplained.explanationStatus, 'COMPLETED');
        assert.match(qExplained.explanation, /Centripetal acceleration/);
        assert.equal(qUnexplained.explanationStatus, 'FALLBACK');
        assert.match(qUnexplained.explanation, /Relate orbital altitude to orbital speed/);

        // Historical attempt lacking snapshotId & profileSnapshot remains readable on /result & /history
        const legacyDoc = await AiAssessmentAttempt.create({
          student: studentId,
          course: cId,
          blueprintId: bpDoc._id,
          snapshotId: null,
          blueprintVersion: 1,
          attemptNumber: 99,
          passingThresholdSnapshot: 70,
          status: 'SUBMITTED',
          startedAt: new Date(Date.now() - 3600000),
          expiresAt: new Date(Date.now() - 3000000),
          submittedAt: new Date(Date.now() - 3200000),
          timeLimitMinutes: 15,
          questions: [],
          answers: [],
          evaluation: {
            totalScore: 8,
            maxScore: 10,
            percentage: 80,
            correctCount: 8,
            incorrectCount: 2,
            readinessLevel: 'PREPARED',
            isPrepared: true,
            skillBreakdown: [],
            explanation: '',
          },
        });

        const legRes = await callApi(`/api/ai-assessment/attempts/${legacyDoc._id}/result`, { token: tokStudent });
        assert.equal(legRes.status, 200);
        assert.equal(legRes.json.data.evaluation.percentage, 80);
        assert.equal(legRes.json.data.evaluation.explanationStatus, null);

        const histRes = await callApi(`/api/ai-assessment/history?courseId=${String(cId)}`, { token: tokStudent });
        assert.equal(histRes.status, 200);
        assert.equal(histRes.json.data.length >= 2, true);
        const histSubmitted = histRes.json.data.find((h) => String(h.attemptId) === String(attemptId));
        const histLegacy = histRes.json.data.find((h) => String(h.attemptId) === String(legacyDoc._id));
        assert.equal(histSubmitted.evaluation.explanationStatus, 'FALLBACK');
        assert.equal(histLegacy.evaluation.explanationStatus, null);
      } finally {
        globalThis.fetch = originalFetch;
        process.env = originalEnv;
        await AiAssessmentAttempt.deleteMany({ course: cId });
        await AiAssessmentBlueprintSnapshot.deleteMany({ course: cId });
        await AiAssessmentQuestion.deleteMany({ course: cId });
        await AiAssessmentBlueprint.deleteMany({ course: cId });
        await CourseCompetencyProfile.deleteMany({ course: cId });
        await new Promise((res) => server.close(res));
      }
    });
  });

  describe('13. Automated AI Pool Generation, Validation & Failure Resume', () => {
    it('rejects invented objectives, unverified topics, blank-fills, and semantic duplicates while normalizing Beginner/Intermediate/Advanced', () => {
      const {
        normalizeDifficultyLabel,
      } = require('../src/modules/aiAssessment/services/questionGenService');

      assert.equal(normalizeDifficultyLabel('Beginner'), 'Easy');
      assert.equal(normalizeDifficultyLabel('Intermediate'), 'Medium');
      assert.equal(normalizeDifficultyLabel('Advanced'), 'Hard');

      const profile = {
        requiredCompetencies: [{ key: 'orb', name: 'Orbital Dynamics', weight: 1 }],
        topicConfigs: [
          {
            topicName: 'Two-Body Orbits',
            learningObjectives: ['Explain Kepler laws of planetary motion'],
            competencyKeys: ['orb'],
          },
        ],
        topicsCovered: ['Two-Body Orbits'],
        learningObjectives: ['Explain Kepler laws of planetary motion'],
      };

      // Reject invented learning objective when requireVerifiedObjective=true
      assert.throws(
        () =>
          validateQuestionCandidate(
            {
              type: 'MCQ',
              competencyKey: 'orb',
              difficulty: 'Beginner',
              topic: 'Two-Body Orbits',
              learningObjective: 'Derive general relativity field tensor',
              prompt: 'Which law describes equal orbital areas swept in equal times?',
              options: ['Kepler second law', 'Ohm law', 'Snell law', 'Boyle law'],
              correctOptionIndex: 0,
              explanation: 'Kepler second law reflects conservation of angular momentum.',
            },
            { profile, existingQuestions: [], requireVerifiedObjective: true, requireVerifiedTopic: true }
          ),
        (err) => err instanceof QuestionPoolError && err.code === 'UNVERIFIED_LEARNING_OBJECTIVE'
      );

      // Reject unverified topic when requireVerifiedTopic=true
      assert.throws(
        () =>
          validateQuestionCandidate(
            {
              type: 'MCQ',
              competencyKey: 'orb',
              difficulty: 'Beginner',
              topic: 'Quantum Chromodynamics',
              learningObjective: 'Explain Kepler laws of planetary motion',
              prompt: 'Which law describes equal orbital areas swept in equal times?',
              options: ['Kepler second law', 'Ohm law', 'Snell law', 'Boyle law'],
              correctOptionIndex: 0,
              explanation: 'Kepler second law reflects conservation of angular momentum.',
            },
            { profile, existingQuestions: [], requireVerifiedObjective: true, requireVerifiedTopic: true }
          ),
        (err) => err instanceof QuestionPoolError && err.code === 'UNVERIFIED_TOPIC'
      );

      // Accept valid Beginner-labeled question mapped to verified topic & objective
      const accepted = validateQuestionCandidate(
        {
          type: 'MCQ',
          competencyKey: 'orb',
          difficulty: 'Beginner',
          topic: 'Two-Body Orbits',
          learningObjective: 'Explain Kepler laws of planetary motion',
          prompt: 'Which empirical law states that bound planetary orbits follow ellipses around a central focus?',
          options: ['Kepler first law', 'Kepler third law', 'Pascal principle', 'Charles law'],
          correctOptionIndex: 0,
          explanation: 'Kepler first law establishes elliptical trajectories with the central body at one focus.',
        },
        { profile, existingQuestions: [], requireVerifiedObjective: true, requireVerifiedTopic: true }
      );
      assert.equal(accepted.difficulty, 'Easy');
      assert.equal(accepted.topic, 'Two-Body Orbits');
      assert.equal(accepted.learningObjective, 'Explain Kepler laws of planetary motion');

      // Reject semantic paraphrase duplicate
      assert.throws(
        () =>
          validateQuestionCandidate(
            {
              type: 'MCQ',
              competencyKey: 'orb',
              difficulty: 'Beginner',
              topic: 'Two-Body Orbits',
              learningObjective: 'Explain Kepler laws of planetary motion',
              prompt: 'What empirical law says bound planetary orbits trace ellipses with one central focus?',
              options: ['Kepler first law', 'Hooke law', 'Lenz law', 'Graham law'],
              correctOptionIndex: 0,
              explanation: 'Closed two-body trajectories are ellipses per Kepler first law.',
            },
            { profile, existingQuestions: [accepted], requireVerifiedObjective: true, requireVerifiedTopic: true }
          ),
        (err) => err instanceof QuestionPoolError && err.code === 'NEAR_DUPLICATE_QUESTION'
      );
    });

    it('generates validated pool as DRAFT_AUTO, preserves accepted questions on mid-run failure, and resumes cleanly without duplicates', async () => {
      await initDatabases();
      const {
        generateValidatedQuestionPool,
      } = require('../src/modules/aiAssessment/services/questionGenService');

      const cId = new mongoose.Types.ObjectId('6ad68d5c553bc1845e0386a0');
      const adminId = new mongoose.Types.ObjectId('6ae1057a9886cbf97d4f9a01');
      const origFetch = globalThis.fetch;
      const origEnv = { ...process.env };

      try {
        await AiAssessmentQuestion.deleteMany({ course: cId });
        await AiAssessmentBlueprint.deleteMany({ course: cId });
        await CourseCompetencyProfile.deleteMany({ course: cId });

        const prof = await CourseCompetencyProfile.create({
          course: cId,
          category: 'Space Technologies',
          levelTier: 1,
          blueprintStatus: 'DRAFT_AUTO',
          requiredCompetencies: [
            { key: 'c_orb', name: 'Orbits', weight: 1, minimumMastery: 60 },
          ],
          topicConfigs: [
            {
              topicName: 'Kepler Orbits',
              learningObjectives: ['Explain elliptical orbital paths and velocity conservation'],
              competencyKeys: ['c_orb'],
            },
          ],
          topicsCovered: ['Kepler Orbits'],
          learningObjectives: ['Explain elliptical orbital paths and velocity conservation'],
          isPilotEnabled: true,
        });

        const bp = await AiAssessmentBlueprint.create({
          course: cId,
          competencyProfile: prof._id,
          assessmentTopic: 'Orbital Mechanics Auto Pool',
          questionCount: 5,
          timeLimitMinutes: 15,
          typeDistribution: { mcq: 5, multiSelect: 0, trueFalse: 0, shortAnswer: 0 },
          difficultyDistribution: { easy: 3, medium: 2, hard: 0 },
          passingThreshold: 70,
          version: 1,
        });

        process.env.AI_PROVIDER = 'ollama';
        process.env.OLLAMA_BASE_URL = 'http://127.0.0.1:11434';
        process.env.OLLAMA_MODEL = 'qwen2.5:3b';
        process.env.AI_MAX_RETRIES = '0';

        // Phase A: Batch 1 returns 3 valid + 1 invalid (invented objective) + 1 exact duplicate -> Batch 2 fails with Ollama timeout
        let chatCall = 0;
        const makeQ = (idx, promptText, opts = {}) => ({
          type: 'MCQ',
          competencyKey: 'c_orb',
          difficulty: idx % 2 === 0 ? 'Beginner' : 'Intermediate',
          topic: 'Kepler Orbits',
          learningObjective: 'Explain elliptical orbital paths and velocity conservation',
          prompt: promptText,
          options: [`Correct mechanism ${idx}`, `Distractor A${idx}`, `Distractor B${idx}`, `Distractor C${idx}`],
          correctOptionIndex: 0,
          explanation: `Verified technical explanation number ${idx} detailing orbital behavior.`,
          ...opts,
        });

        globalThis.fetch = async (url) => {
          if (String(url).endsWith('/api/tags')) {
            return { ok: true, json: async () => ({ models: [{ name: 'qwen2.5:3b' }] }) };
          }
          chatCall += 1;
          if (chatCall === 1) {
            return {
              ok: true,
              json: async () => ({
                message: {
                  content: JSON.stringify({
                    questions: [
                      makeQ(1, 'Why do elliptical Earth orbits accelerate noticeably when passing through perigee?'),
                      makeQ(2, 'What quantity determines the semi-major axis period of a closed satellite trajectory?'),
                      makeQ(3, 'How does total specific mechanical energy behave along an unperturbed Keplerian path?'),
                      makeQ(4, 'Which unsupported hypothesis claims Jupiter alters Earth atmosphere pressure directly?', {
                        learningObjective: 'Invented unsupported objective',
                      }),
                      makeQ(5, 'Why do elliptical Earth orbits accelerate noticeably when passing through perigee?'), // duplicate of #1
                    ],
                  }),
                },
              }),
            };
          }
          const err = new Error('Ollama timed out');
          err.name = 'AbortError';
          throw err;
        };

        const run1 = await generateValidatedQuestionPool({
          course: { _id: cId, title: 'Orbital Mechanics', category: 'Space Technologies', level: 'Core Skills', levelTier: 2 },
          profile: prof.toObject(),
          blueprint: bp.toObject(),
          adminId,
          targetMultiplier: 2, // targetPoolSize = 10
          batchSize: 5,
          maxBatches: 4,
          logWriter: async () => {},
        });

        assert.equal(run1.status, 'FAILED');
        assert.equal(run1.acceptedCount, 3);
        assert.equal(run1.rejectedCount, 1);
        assert.equal(run1.duplicateCount, 1);
        assert.match(run1.lastError, /timed out|timeout/i);

        // Verify all 3 accepted questions were persisted immediately as DRAFT_AUTO (never auto-approved)
        const savedAfterFail = await AiAssessmentQuestion.find({ course: cId, status: 'DRAFT_AUTO' }).lean();
        assert.equal(savedAfterFail.length, 3);
        const autoApprovedCount = await AiAssessmentQuestion.countDocuments({
          course: cId,
          status: { $in: ['ADMIN_VERIFIED', 'APPROVED'] },
        });
        assert.equal(autoApprovedCount, 0);

        // Phase B: Resume failed job -> Ollama supplies remaining unique validated questions until targetPoolSize (10) & READY
        const uniqueTopics = [
          'Which conservation principle governs equal radial sector areas swept per orbital second?',
          'At which orbital location does a spacecraft experience its slowest tangential inertial velocity?',
          'What eccentricity value distinguishes a parabola escape boundary from a closed circular orbit?',
          'How does increasing apoapsis altitude affect the total orbital period around a planet?',
          'Which vector remains perpendicular to the orbital plane throughout ideal two-body motion?',
          'Why is propellant efficiency highest when firing prograde impulses near periapsis?',
          'How does gravitational parameter mu control circular speed at any fixed orbital altitude?',
        ];
        let uIdx = 0;
        const freshBp = await AiAssessmentBlueprint.findById(bp._id).lean();
        globalThis.fetch = async (url) => {
          if (String(url).endsWith('/api/tags')) {
            return { ok: true, json: async () => ({ models: [{ name: 'qwen2.5:3b' }] }) };
          }
          const batchQs = [];
          for (let k = 0; k < 4 && uIdx < uniqueTopics.length; k += 1) {
            const pText = uniqueTopics[uIdx];
            const diff = uIdx % 2 === 0 ? 'Easy' : 'Medium';
            uIdx += 1;
            batchQs.push(makeQ(10 + uIdx, pText, { difficulty: diff }));
          }
          return {
            ok: true,
            json: async () => ({ message: { content: JSON.stringify({ questions: batchQs }) } }),
          };
        };

        const run2 = await generateValidatedQuestionPool({
          course: { _id: cId, title: 'Orbital Mechanics', category: 'Space Technologies', level: 'Core Skills', levelTier: 2 },
          profile: prof.toObject(),
          blueprint: freshBp,
          adminId,
          targetMultiplier: 2,
          batchSize: 4,
          maxBatches: 5,
          logWriter: async () => {},
        });

        assert.equal(run2.status, 'READY');
        assert.equal(run2.acceptedCount >= 10, true);
        assert.equal(run2.draftCount >= 10, true);
        assert.equal(run2.verifiedCount, 0);
        assert.equal(run2.poolSummary.canAssembleValidSet, false, 'Unapproved DRAFT_AUTO questions must not be student-eligible yet');
        assert.ok(run2.poolSummary.byTopic['Kepler Orbits']?.draft >= 10);
        assert.ok(run2.poolSummary.byDifficultyDisplay.Beginner.draft >= 3);

        const persistedBp = await AiAssessmentBlueprint.findById(bp._id).lean();
        assert.equal(persistedBp.poolGeneration.status, 'READY');
        assert.equal(persistedBp.poolGeneration.acceptedCount, run2.acceptedCount);
      } finally {
        globalThis.fetch = origFetch;
        process.env = origEnv;
        await AiAssessmentQuestion.deleteMany({ course: cId });
        await AiAssessmentBlueprint.deleteMany({ course: cId });
        await CourseCompetencyProfile.deleteMany({ course: cId });
      }
    });

    it('Admin APIs: topicConfigs draft save, POST /generate-pool (202), GET /pool-status, and POST /publish gating', async () => {
      const Course = require('../src/modules/student/models/Course');
      const { validate } = require('../src/modules/student/middleware/validate');
      const adminCtrl = require('../src/modules/aiAssessment/controllers/adminAiAssessmentController');
      const {
        courseIdParamValidator,
        adminDraftBlueprintValidator,
        triggerPoolGenerationValidator,
        adminPublishBlueprintValidator,
      } = require('../src/modules/aiAssessment/validators/aiAssessmentValidators');

      const adminId = new mongoose.Types.ObjectId();
      const origFetch = globalThis.fetch;
      const origEnv = { ...process.env };
      process.env.AI_PROVIDER = 'ollama';
      process.env.OLLAMA_BASE_URL = 'http://127.0.0.1:11434';
      process.env.OLLAMA_MODEL = 'qwen2.5:3b';

      let courseDoc = null;
      let server = null;
      try {
        courseDoc = await Course.create({
          title: 'Automated Pool Test Course',
          slug: `auto-pool-test-${Date.now()}`,
          division: 'UNIVERSITY',
          level: 'Core Skills',
          levelTier: 2,
          category: 'Space Technologies',
        });
        const cId = courseDoc._id;

        const testAdminApp = express();
        testAdminApp.use(express.json());
        testAdminApp.use((req, _res, next) => {
          req.user = { _id: adminId, role: 'SUPER_ADMIN', email: 'admin@test.local' };
          req.scopeDivision = 'all';
          next();
        });
        testAdminApp.put('/blueprints/:courseId', validate(adminDraftBlueprintValidator), adminCtrl.upsertDraftBlueprint);
        testAdminApp.post('/blueprints/:courseId/generate-pool', validate(triggerPoolGenerationValidator), adminCtrl.triggerPoolGeneration);
        testAdminApp.get('/blueprints/:courseId/pool-status', validate(courseIdParamValidator), adminCtrl.getPoolGenerationStatus);
        testAdminApp.post('/blueprints/:courseId/questions/approve', adminCtrl.approvePoolQuestions);
        testAdminApp.post('/blueprints/:courseId/publish', validate(adminPublishBlueprintValidator), adminCtrl.publishBlueprint);
        testAdminApp.use((err, _req, res, _next) => {
          res.status(err.statusCode || 500).json({ success: false, code: err.code, message: err.message });
        });

        await new Promise((resolve) => {
          server = testAdminApp.listen(0, '127.0.0.1', resolve);
        });
        const baseUrl = `http://127.0.0.1:${server.address().port}`;
        const jsonHeaders = { 'Content-Type': 'application/json' };

        // 1. PUT topicConfigs + Beginner/Intermediate/Advanced distribution
        const putRes = await origFetch(`${baseUrl}/blueprints/${cId}`, {
          method: 'PUT',
          headers: jsonHeaders,
          body: JSON.stringify({
            profile: {
              requiredCompetencies: [{ key: 'comms', name: 'Telemetry Links', weight: 1, minimumMastery: 60 }],
              topicConfigs: [
                {
                  topicName: 'RF Link Budget',
                  learningObjectives: ['Calculate free-space path loss in decibels'],
                  competencyKeys: ['comms'],
                },
                {
                  topicName: 'Modulation Basics',
                  learningObjectives: ['Distinguish BPSK and QPSK bit error performance'],
                  competencyKeys: ['comms'],
                },
              ],
            },
            blueprint: {
              assessmentTopic: 'Satellite Comms Readiness',
              purpose: 'Measure RF link readiness',
              instructions: 'Answer all objective questions.',
              questionCount: 5,
              timeLimitMinutes: 15,
              passingThreshold: 70,
              typeDistribution: { mcq: 4, multiSelect: 0, trueFalse: 1, shortAnswer: 0 },
              difficultyDistribution: { beginner: 2, intermediate: 2, advanced: 1 },
              readinessBands: { stronglyPreparedMin: 85, preparedMin: 70, needsImprovementMin: 50 },
              targetPoolMultiplier: 2,
            },
          }),
        });
        assert.equal(putRes.status, 200);
        const putBody = await putRes.json();
        assert.equal(putBody.data.blueprint.difficultyDistribution.easy, 2);
        assert.equal(putBody.data.blueprint.difficultyDistribution.medium, 2);
        assert.equal(putBody.data.blueprint.difficultyDistribution.hard, 1);
        assert.deepEqual(putBody.data.profile.topicsCovered, ['RF Link Budget', 'Modulation Basics']);

        // 2. Legacy POOL publish BEFORE pool generation must be blocked (409 POOL_NOT_READY)
        const prePubRes = await origFetch(`${baseUrl}/blueprints/${cId}/publish`, {
          method: 'POST',
          headers: jsonHeaders,
          body: JSON.stringify({ generationMode: 'POOL' }),
        });
        assert.equal(prePubRes.status, 409);
        const prePubBody = await prePubRes.json();
        assert.equal(prePubBody.code, 'POOL_NOT_READY');

        // 3. Mock Ollama for background automated pool generation & validation
        let qSeq = 0;
        const promptsPool = [
          'What happens to free-space path loss when carrier frequency doubles at constant orbital range?',
          'Which decibel adjustment corresponds to doubling transmitter antenna gain in an RF link budget?',
          'Why do deep-space downlink engineers compare antenna aperture against thermal noise temperature?',
          'How does atmospheric rain fade at Ka-band differ from attenuation observed at S-band frequencies?',
          'Increasing link margin improves reception reliability during unexpected spacecraft attitude disturbances.',
          'How many orthogonal carrier phases are utilized in QPSK compared with binary phase-shift keying?',
          'Under matched-filter AWGN reception, how do BPSK and QPSK compare in energy per bit efficiency?',
          'Why does raising symbol constellation density require greater received signal-to-noise ratio in orbits?',
          'When transmitter power doubles by 3 dB, how does Eb/N0 respond assuming constant bandwidth and bitrate?',
          'Doubling symbol constellation alphabet size without power growth preserves identical bit error rates.',
          'Which term in the Friis transmission formula accounts for spreading losses across spherical geometry?',
          'What effect does raising ground-station receiver noise figure have on overall system link margin?',
        ];
        globalThis.fetch = async (url, opts) => {
          if (String(url).startsWith(baseUrl)) {
            return origFetch(url, opts);
          }
          if (String(url).endsWith('/api/tags')) {
            return { ok: true, json: async () => ({ models: [{ name: 'qwen2.5:3b' }] }) };
          }
          const bodyObj = JSON.parse(opts.body);
          const userPrompt = bodyObj.messages?.[1]?.content || '';
          const matchCount = userPrompt.match(/Generate (\d+) distinct/);
          const n = matchCount ? Number(matchCount[1]) : 4;
          const outQs = [];
          for (let i = 0; i < n && qSeq < promptsPool.length; i += 1) {
            const stem = promptsPool[qSeq];
            const slotIdx = qSeq % 5;
            const isTF = slotIdx === 4;
            const diff = slotIdx < 2 ? 'Easy' : slotIdx < 4 ? 'Medium' : 'Hard';
            const topic = qSeq < 5 ? 'RF Link Budget' : 'Modulation Basics';
            const lo =
              topic === 'RF Link Budget'
                ? 'Calculate free-space path loss in decibels'
                : 'Distinguish BPSK and QPSK bit error performance';
            qSeq += 1;
            outQs.push(
              isTF
                ? {
                    type: 'TRUE_FALSE',
                    difficulty: diff,
                    competencyKey: 'comms',
                    topic,
                    learningObjective: lo,
                    prompt: stem,
                    options: ['True', 'False'],
                    correctBoolean: qSeq === 5,
                    explanation: 'Grounded in telemetry link equations.',
                  }
                : {
                    type: 'MCQ',
                    difficulty: diff,
                    competencyKey: 'comms',
                    topic,
                    learningObjective: lo,
                    prompt: stem,
                    options: [
                      'It follows the inverse-square link relation',
                      'It becomes zero in vacuum conditions',
                      'It eliminates thermal receiver noise',
                      'It bypasses antenna polarization loss',
                    ],
                    correctOptionIndex: 0,
                    explanation: 'Derived from the RF link equation and bit error analysis.',
                  }
            );
          }
          return {
            ok: true,
            json: async () => ({ message: { content: JSON.stringify({ questions: outQs }) } }),
          };
        };

        // 4. POST /generate-pool returns 202
        const genRes = await origFetch(`${baseUrl}/blueprints/${cId}/generate-pool`, {
          method: 'POST',
          headers: jsonHeaders,
          body: JSON.stringify({ targetMultiplier: 2, batchSize: 4, maxBatches: 6 }),
        });
        assert.equal(genRes.status, 202);

        // 5. Poll GET /pool-status until READY
        let pollBody = null;
        for (let t = 0; t < 40; t += 1) {
          const stRes = await origFetch(`${baseUrl}/blueprints/${cId}/pool-status`);
          assert.equal(stRes.status, 200);
          pollBody = await stRes.json();
          const st = pollBody.data?.poolGeneration?.status;
          if (st === 'READY' || st === 'FAILED') break;
          await new Promise((r) => setTimeout(r, 40));
        }
        assert.equal(pollBody.data.poolGeneration.status, 'READY');
        assert.equal(pollBody.data.poolSummary.draftCount >= 10, true);
        assert.equal(pollBody.data.poolSummary.acceptedCount, 0);
        assert.equal(pollBody.data.poolSummary.poolReadiness, 'NOT_READY');
        assert.ok(pollBody.data.poolSummary.byTopic['RF Link Budget']?.draft >= 4);

        // 5b. Legacy POOL publish BEFORE admin approves DRAFT_AUTO questions must still be blocked (409 POOL_NOT_READY)
        const unapprovedPubRes = await origFetch(`${baseUrl}/blueprints/${cId}/publish`, {
          method: 'POST',
          headers: jsonHeaders,
          body: JSON.stringify({ generationMode: 'POOL' }),
        });
        assert.equal(unapprovedPubRes.status, 409);
        assert.equal((await unapprovedPubRes.json()).code, 'POOL_NOT_READY');

        // 5c. Admin approves all DRAFT_AUTO questions -> ADMIN_VERIFIED
        const approveQsRes = await origFetch(`${baseUrl}/blueprints/${cId}/questions/approve`, {
          method: 'POST',
          headers: jsonHeaders,
          body: JSON.stringify({ approveAllDrafts: true }),
        });
        assert.equal(approveQsRes.status, 200);
        const approveQsBody = await approveQsRes.json();
        assert.equal(approveQsBody.data.approvedCount >= 10, true);
        assert.equal(approveQsBody.data.poolSummary.poolReadiness, 'READY');
        assert.equal(approveQsBody.data.poolSummary.canAssembleValidSet, true);

        // 6. Legacy POOL POST /publish now succeeds & promotes blueprint/snapshot to ADMIN_VERIFIED
        const pubRes = await origFetch(`${baseUrl}/blueprints/${cId}/publish`, {
          method: 'POST',
          headers: jsonHeaders,
          body: JSON.stringify({
            generationMode: 'POOL',
            reviewNotes: 'Published after Admin verification of DRAFT_AUTO pool',
          }),
        });
        assert.equal(pubRes.status, 200);
        const pubBody = await pubRes.json();
        assert.equal(pubBody.data.profile.blueprintStatus, 'ADMIN_VERIFIED');
        assert.equal(pubBody.data.snapshot.publicationStatus, 'ACTIVE');
        assert.ok(pubBody.data.snapshot.approvedQuestionIds.length >= 10);
      } finally {
        if (server) {
          await new Promise((resolve) => server.close(resolve));
        }
        globalThis.fetch = origFetch;
        process.env = origEnv;
        if (courseDoc?._id) {
          await AiAssessmentBlueprintSnapshot.deleteMany({ course: courseDoc._id });
          await AiAssessmentQuestion.deleteMany({ course: courseDoc._id });
          await AiAssessmentBlueprint.deleteMany({ course: courseDoc._id });
          await CourseCompetencyProfile.deleteMany({ course: courseDoc._id });
          await AuditLog.deleteMany({ resourceId: courseDoc._id });
          await Course.deleteOne({ _id: courseDoc._id });
        }
      }
    });
  });

  describe('14. Student Diversity, Safe Option Shuffling & Automated Background Expansion', () => {
    it('shuffleQuestionOptionsSafely permutes MCQ/MULTI_SELECT options while keeping deterministic grading 100% accurate', () => {
      const { shuffleQuestionOptionsSafely } = require('../src/modules/aiAssessment/services/questionGenService');

      const mcq = {
        questionId: 'q-mcq-1',
        type: 'MCQ',
        options: ['Alpha correct', 'Beta wrong', 'Gamma wrong', 'Delta wrong'],
        correctOptionIndex: 0,
        maxPoints: 2,
      };
      for (let i = 0; i < 15; i += 1) {
        const res = shuffleQuestionOptionsSafely(mcq);
        assert.equal(res.options.length, 4);
        assert.equal(res.options[res.correctOptionIndex], 'Alpha correct');
        const gRight = gradeObjectiveQuestion(
          { ...mcq, options: res.options, correctOptionIndex: res.correctOptionIndex },
          { selectedIndex: res.correctOptionIndex }
        );
        assert.equal(gRight.isCorrect, true);
        assert.equal(gRight.earnedPoints, 2);
      }

      const ms = {
        questionId: 'q-ms-1',
        type: 'MULTI_SELECT',
        options: ['Req A', 'Wrong B', 'Req C', 'Wrong D'],
        correctOptionIndices: [0, 2],
        maxPoints: 2,
      };
      for (let i = 0; i < 15; i += 1) {
        const res = shuffleQuestionOptionsSafely(ms);
        assert.deepEqual(
          res.correctOptionIndices.map((idx) => res.options[idx]).sort(),
          ['Req A', 'Req C']
        );
        const gRight = gradeObjectiveQuestion(
          { ...ms, options: res.options, correctOptionIndices: res.correctOptionIndices },
          { selectedIndices: res.correctOptionIndices }
        );
        assert.equal(gRight.isCorrect, true);
      }

      const tf = {
        questionId: 'q-tf-1',
        type: 'TRUE_FALSE',
        options: ['True', 'False'],
        correctBoolean: false,
        maxPoints: 1,
      };
      const tfShuffled = shuffleQuestionOptionsSafely(tf);
      assert.deepEqual(tfShuffled.options, ['True', 'False']);
    });

    it('gives students varied frozen question sets, blocks duplicate in-attempt questions, never blocks startup when pool is low, triggers non-blocking DRAFT_AUTO background replenishment, and preserves historical immutability', async () => {
      await initDatabases();
      const ready = await AiAssessmentAttempt.verifyActiveAttemptIndexReady();
      if (!ready.ready) {
        await AiAssessmentAttempt.ensureActiveAttemptUniqueIndex({ allowStandaloneOnline: true });
      }

      const Course = require('../src/modules/student/models/Course');
      const { validate } = require('../src/modules/student/middleware/validate');
      const adminCtrl = require('../src/modules/aiAssessment/controllers/adminAiAssessmentController');
      const studentCtrl = require('../src/modules/aiAssessment/controllers/studentAiAssessmentController');
      const {
        courseIdParamValidator,
        adminDraftBlueprintValidator,
        triggerPoolGenerationValidator,
        adminPublishBlueprintValidator,
        startAssessmentValidator,
        saveDraftAnswersValidator,
        submitAssessmentValidator,
      } = require('../src/modules/aiAssessment/validators/aiAssessmentValidators');

      const adminId = new mongoose.Types.ObjectId();
      const studentAId = new mongoose.Types.ObjectId();
      const studentBId = new mongoose.Types.ObjectId();
      const origFetch = globalThis.fetch;
      const origEnv = { ...process.env };
      process.env.AI_PROVIDER = 'ollama';
      process.env.OLLAMA_BASE_URL = 'http://127.0.0.1:11434';
      process.env.OLLAMA_MODEL = 'qwen2.5:3b';

      let courseDoc = null;
      let server = null;
      try {
        courseDoc = await Course.create({
          title: 'Spacecraft Thermal & Attitude Systems',
          slug: `thermal-diversity-e2e-${Date.now()}`,
          division: 'UNIVERSITY',
          level: 'Core Skills',
          levelTier: 2,
          category: 'Spacecraft Engineering',
          status: 'Open',
          published: true,
          isActive: true,
        });
        const cId = courseDoc._id;

        const testApp = express();
        testApp.use(express.json());
        // Mount admin & student sub-apps cleanly using header identity
        const adminRouter = express.Router();
        adminRouter.use((req, _res, next) => {
          req.user = { _id: adminId, role: 'SUPER_ADMIN', email: 'admin@test.local' };
          req.scopeDivision = 'all';
          next();
        });
        adminRouter.put('/blueprints/:courseId', validate(adminDraftBlueprintValidator), adminCtrl.upsertDraftBlueprint);
        adminRouter.post('/blueprints/:courseId/generate-pool', validate(triggerPoolGenerationValidator), adminCtrl.triggerPoolGeneration);
        adminRouter.get('/blueprints/:courseId/pool-status', validate(courseIdParamValidator), adminCtrl.getPoolGenerationStatus);
        adminRouter.post('/blueprints/:courseId/questions/approve', adminCtrl.approvePoolQuestions);
        adminRouter.post('/blueprints/:courseId/publish', validate(adminPublishBlueprintValidator), adminCtrl.publishBlueprint);

        const studentRouter = express.Router();
        studentRouter.use((req, _res, next) => {
          const sid = req.headers['x-test-student'] || String(studentAId);
          req.user = { _id: new mongoose.Types.ObjectId(sid), role: 'student' };
          next();
        });
        studentRouter.get('/courses/:courseId/blueprint', validate(courseIdParamValidator), studentCtrl.getCourseBlueprint);
        studentRouter.post('/start', validate(startAssessmentValidator), studentCtrl.startAssessment);
        studentRouter.patch('/attempts/:attemptId/answers', validate(saveDraftAnswersValidator), studentCtrl.saveAttemptAnswers);
        studentRouter.post('/attempts/:attemptId/submit', validate(submitAssessmentValidator), studentCtrl.submitAssessment);
        studentRouter.get('/attempts/:attemptId/result', studentCtrl.getAttemptResult);

        testApp.use('/admin', adminRouter);
        testApp.use('/student', studentRouter);
        testApp.use((err, _req, res, _next) => {
          res.status(err.statusCode || 500).json({ success: false, code: err.code, message: err.message });
        });

        await new Promise((resolve) => {
          server = testApp.listen(0, '127.0.0.1', resolve);
        });
        const baseUrl = `http://127.0.0.1:${server.address().port}`;
        const jsonHeaders = { 'Content-Type': 'application/json' };

        // 1. Admin saves 2 topics + 5 questions per assessment + 2x target pool (10 questions)
        const draftRes = await origFetch(`${baseUrl}/admin/blueprints/${cId}`, {
          method: 'PUT',
          headers: jsonHeaders,
          body: JSON.stringify({
            profile: {
              requiredCompetencies: [{ key: 'thermal', name: 'Thermal Control', weight: 1, minimumMastery: 60 }],
              topicConfigs: [
                {
                  topicName: 'Radiative Equilibrium',
                  learningObjectives: ['Compute steady-state spacecraft equilibrium temperature using absorptivity and emissivity'],
                  competencyKeys: ['thermal'],
                },
                {
                  topicName: 'Multi-Layer Insulation',
                  learningObjectives: ['Analyze how MLI blankets suppress conductive and radiative heat leakage'],
                  competencyKeys: ['thermal'],
                },
              ],
            },
            blueprint: {
              assessmentTopic: 'Thermal Readiness Exam',
              purpose: 'Validate thermal fundamentals',
              instructions: 'Select the best answer for each question.',
              questionCount: 5,
              timeLimitMinutes: 15,
              passingThreshold: 70,
              typeDistribution: { mcq: 5, multiSelect: 0, trueFalse: 0, shortAnswer: 0 },
              difficultyDistribution: { beginner: 3, intermediate: 2, advanced: 0 },
              readinessBands: { stronglyPreparedMin: 85, preparedMin: 70, needsImprovementMin: 50 },
              targetPoolMultiplier: 2,
            },
          }),
        });
        assert.equal(draftRes.status, 200);

        // Mock Ollama returning distinct unique questions up to 24 stems so pool can expand cleanly
        const thermalStems = [
          'How does surface solar absorptivity over infrared emissivity ratio shift spacecraft radiative equilibrium temperature in orbit?',
          'Why do outer radiator panels employ low absorptivity white coatings during continuous orbital sunlight exposure?',
          'What physical effect dominates radiative heat rejection from geostationary spacecraft panels into deep space?',
          'How does lowering radiator infrared emissivity at fixed internal dissipation alter equilibrium component temperature?',
          'Why are goldized kapton outer layers utilized across multi-layer thermal insulation blankets on satellites?',
          'What happens inside a multi-layer insulation blanket if aluminized spacers become tightly compressed during launch?',
          'Why must multi-layer insulation assemblies include small venting perforations during rocket ascent profiles?',
          'How does increasing internal payload electrical dissipation impact required nadir radiator area on a satellite bus?',
          'When spacecraft enters Earth eclipse shadow, which heat transfer path governs exterior panel cooling rate?',
          'Why do cryogenic focal planes require dedicated cold shields separated from warm avionics electronics boxes?',
          'What happens to radiative equilibrium temperature if albedo heating rises abruptly above sunlit planetary clouds?',
          'Why do heat pipes transfer thermal loads efficiently between shaded avionics bays and sunlit satellite radiators?',
          'How does interstitial gas conduction degrade vacuum multi-layer insulation performance at higher residual pressures?',
          'Why are gold-plated interior shield faces favored in high-vacuum multi-layer spacecraft insulation stacks?',
          'What happens to eclipse battery temperature stability when resistive survival heaters receive thermostatic control?',
          'How does doubling orbital radiator surface area change steady-state temperature at constant heat load?',
          'Why must dissimilar aluminum and composite structural brackets incorporate low-conductivity G10 thermal standoffs?',
          'What role do louver blades play when mounted across high-power spacecraft electronics radiator faces?',
        ];
        let genCursor = 0;
        let failGapAnalysisExplanation = false;
        globalThis.fetch = async (url, opts) => {
          if (String(url).startsWith(baseUrl)) return origFetch(url, opts);
          if (String(url).endsWith('/api/tags')) {
            return { ok: true, json: async () => ({ models: [{ name: 'qwen2.5:3b' }] }) };
          }
          if (failGapAnalysisExplanation) {
            throw new Error('ECONNREFUSED');
          }
          const parsedBody = JSON.parse(opts.body);
          const promptTxt = parsedBody.messages?.[1]?.content || '';
          const matchCnt = promptTxt.match(/Generate (\d+) distinct/);
          const wanted = matchCnt ? Number(matchCnt[1]) : 4;
          const batch = [];
          for (let i = 0; i < wanted && genCursor < thermalStems.length; i += 1) {
            const idx = genCursor++;
            const isTopicB = idx % 2 === 1;
            const diff = idx % 5 < 3 ? 'Easy' : 'Medium';
            batch.push({
              type: 'MCQ',
              difficulty: diff,
              competencyKey: 'thermal',
              topic: isTopicB ? 'Multi-Layer Insulation' : 'Radiative Equilibrium',
              learningObjective: isTopicB
                ? 'Analyze how MLI blankets suppress conductive and radiative heat leakage'
                : 'Compute steady-state spacecraft equilibrium temperature using absorptivity and emissivity',
              prompt: thermalStems[idx],
              options: [
                `Verified correct physical answer ${idx + 1}`,
                `Incorrect assumption ${idx + 1}A`,
                `Incorrect assumption ${idx + 1}B`,
                `Incorrect assumption ${idx + 1}C`,
              ],
              correctOptionIndex: 0,
              explanation: `Thermal ground explanation for item ${idx + 1}.`,
            });
          }
          return {
            ok: true,
            json: async () => ({ message: { content: JSON.stringify({ questions: batch }) } }),
          };
        };

        // 2. Admin triggers Generate Question Pool -> polls until READY -> approves DRAFT_AUTO questions -> publishes Snapshot v1
        const genRes = await origFetch(`${baseUrl}/admin/blueprints/${cId}/generate-pool`, {
          method: 'POST',
          headers: jsonHeaders,
          body: JSON.stringify({ targetMultiplier: 2, batchSize: 3, maxBatches: 8 }),
        });
        assert.equal(genRes.status, 202);
        for (let t = 0; t < 40; t += 1) {
          const stRes = await origFetch(`${baseUrl}/admin/blueprints/${cId}/pool-status`);
          const stBody = await stRes.json();
          if (stBody.data?.poolGeneration?.status === 'READY' || stBody.data?.poolGeneration?.status === 'FAILED') {
            assert.equal(stBody.data.poolGeneration.status, 'READY');
            break;
          }
          await new Promise((r) => setTimeout(r, 30));
        }
        const appQsRes = await origFetch(`${baseUrl}/admin/blueprints/${cId}/questions/approve`, {
          method: 'POST',
          headers: jsonHeaders,
          body: JSON.stringify({ approveAllDrafts: true }),
        });
        assert.equal(appQsRes.status, 200);
        const pubRes = await origFetch(`${baseUrl}/admin/blueprints/${cId}/publish`, {
          method: 'POST',
          headers: jsonHeaders,
          body: JSON.stringify({ generationMode: 'POOL' }),
        });
        assert.equal(pubRes.status, 200);
        const snapV1Id = (await pubRes.json()).data.snapshot._id;

        // 3. Student intro loads safe topicConfigs & no answer keys
        const bpRes = await origFetch(`${baseUrl}/student/courses/${cId}/blueprint`, {
          headers: { 'x-test-student': String(studentAId) },
        });
        assert.equal(bpRes.status, 200);
        const bpBody = await bpRes.json();
        assert.equal(bpBody.data.blueprint.topicConfigs.length, 2);
        assert.equal(bpBody.data.blueprint.questions, undefined);

        // 4. Student A starts Attempt 1 & Student B starts Attempt 1 -> different signatures + zero answer keys
        const startA1 = await origFetch(`${baseUrl}/student/start`, {
          method: 'POST',
          headers: { ...jsonHeaders, 'x-test-student': String(studentAId) },
          body: JSON.stringify({ courseId: String(cId), retake: false }),
        });
        assert.equal(startA1.status, 201);
        const a1Data = (await startA1.json()).data;
        assert.equal(a1Data.questions.length, 5);
        for (const q of a1Data.questions) {
          assert.equal('correctOptionIndex' in q, false);
          assert.equal('explanation' in q, false);
        }

        const startB1 = await origFetch(`${baseUrl}/student/start`, {
          method: 'POST',
          headers: { ...jsonHeaders, 'x-test-student': String(studentBId) },
          body: JSON.stringify({ courseId: String(cId), retake: false }),
        });
        assert.equal(startB1.status, 201);
        const b1Data = (await startB1.json()).data;
        assert.equal(b1Data.questions.length, 5);
        assert.equal(a1Data.questionSetSignature, undefined, 'Internal signature must not leak to student response');
        const [a1Db, b1Db] = await Promise.all([
          AiAssessmentAttempt.findById(a1Data.attemptId).select('questionSetSignature questionSourceIds').lean(),
          AiAssessmentAttempt.findById(b1Data.attemptId).select('questionSetSignature questionSourceIds').lean(),
        ]);
        assert.ok(a1Db?.questionSetSignature);
        assert.ok(b1Db?.questionSetSignature);
        assert.notEqual(a1Db.questionSetSignature, b1Db.questionSetSignature);

        // Student A submits Attempt 1 (test deterministic scoring even with Ollama gap explanation disabled)
        failGapAnalysisExplanation = true;
        const ansPayloadA1 = a1Data.questions.map((q) => ({
          questionId: q.questionId,
          selectedIndex: q.options.findIndex((o) => String(o).startsWith('Verified correct physical answer')),
        }));
        const saveA1 = await origFetch(`${baseUrl}/student/attempts/${a1Data.attemptId}/answers`, {
          method: 'PATCH',
          headers: { ...jsonHeaders, 'x-test-student': String(studentAId) },
          body: JSON.stringify({ expectedRevision: 0, answers: ansPayloadA1 }),
        });
        assert.equal(saveA1.status, 200);

        const subA1 = await origFetch(`${baseUrl}/student/attempts/${a1Data.attemptId}/submit`, {
          method: 'POST',
          headers: { ...jsonHeaders, 'x-test-student': String(studentAId) },
          body: JSON.stringify({ answers: ansPayloadA1 }),
        });
        assert.equal(subA1.status, 200);
        const subA1Body = await subA1.json();
        assert.equal(subA1Body.data.evaluation.percentage, 100);
        assert.equal(subA1Body.data.evaluation.explanationStatus, 'FALLBACK');
        failGapAnalysisExplanation = false;

        // 5. Student A takes Attempt 2 (picks remaining unseen 5 questions from v1 pool)
        const startA2 = await origFetch(`${baseUrl}/student/start`, {
          method: 'POST',
          headers: { ...jsonHeaders, 'x-test-student': String(studentAId) },
          body: JSON.stringify({ courseId: String(cId), retake: true }),
        });
        assert.equal(startA2.status, 201);
        const a2Data = (await startA2.json()).data;
        const a2Db = await AiAssessmentAttempt.findById(a2Data.attemptId).select('questionSetSignature').lean();
        assert.ok(a2Db?.questionSetSignature);
        assert.notEqual(a2Db.questionSetSignature, a1Db.questionSetSignature);
        const a1Prompts = new Set(a1Data.questions.map((q) => q.prompt));
        assert.equal(
          a2Data.questions.every((q) => !a1Prompts.has(q.prompt)),
          true,
          'Retake Attempt 2 should use completely unseen questions from the 10-question pool'
        );

        // 6. Now Student A requests Attempt 3 -> all 10 questions in v1 were seen!
        // Backend MUST NOT block startup with 202: immediately returns 201 from Snapshot v1
        // while triggering non-blocking background replenishment into DRAFT_AUTO!
        const startA3Immediate = await origFetch(`${baseUrl}/student/start`, {
          method: 'POST',
          headers: { ...jsonHeaders, 'x-test-student': String(studentAId) },
          body: JSON.stringify({ courseId: String(cId), retake: true }),
        });
        assert.equal(startA3Immediate.status, 201);
        const a3Body = await startA3Immediate.json();
        assert.equal(a3Body.data.questions.length, 5);

        // Wait briefly for non-blocking background replenishment job to complete into DRAFT_AUTO
        let expPollBody = null;
        for (let t = 0; t < 40; t += 1) {
          const stRes = await origFetch(`${baseUrl}/admin/blueprints/${cId}/pool-status`);
          expPollBody = await stRes.json();
          const st = expPollBody.data?.poolGeneration?.status;
          const trig = expPollBody.data?.poolGeneration?.trigger;
          if (trig === 'AUTO_REPLENISHMENT' && (st === 'READY' || st === 'FAILED')) {
            break;
          }
          await new Promise((r) => setTimeout(r, 35));
        }
        assert.equal(expPollBody?.data?.poolGeneration?.trigger, 'AUTO_REPLENISHMENT');
        assert.equal(expPollBody?.data?.poolGeneration?.status, 'READY');

        // Verify newly replenished questions are saved strictly as DRAFT_AUTO (NOT auto-approved)
        // and Snapshot v1 remains ACTIVE & undisturbed until admin reviews & approves them!
        const draftReplenished = await AiAssessmentQuestion.countDocuments({
          course: cId,
          status: 'DRAFT_AUTO',
        });
        assert.ok(draftReplenished > 0, 'Background replenishment must create DRAFT_AUTO questions');
        const v1SnapStillActive = await AiAssessmentBlueprintSnapshot.findById(snapV1Id).lean();
        assert.equal(v1SnapStillActive.publicationStatus, 'ACTIVE');
        assert.equal(v1SnapStillActive.isLatestApproved, true);

        // Historical Attempt 1 remains immutable and readable against Snapshot v1!
        const histRes1 = await origFetch(`${baseUrl}/student/attempts/${a1Data.attemptId}/result`, {
          headers: { 'x-test-student': String(studentAId) },
        });
        assert.equal(histRes1.status, 200);
        assert.equal((await histRes1.json()).data.evaluation.percentage, 100);
      } finally {
        if (server) {
          await new Promise((resolve) => server.close(resolve));
        }
        globalThis.fetch = origFetch;
        process.env = origEnv;
        if (courseDoc?._id) {
          await AiAssessmentAttempt.deleteMany({ course: courseDoc._id });
          await AiAssessmentBlueprintSnapshot.deleteMany({ course: courseDoc._id });
          await AiAssessmentQuestion.deleteMany({ course: courseDoc._id });
          await AiAssessmentBlueprint.deleteMany({ course: courseDoc._id });
          await AiGenerationJob.deleteMany({ course: courseDoc._id }).catch(() => {});
          await CourseCompetencyProfile.deleteMany({ course: courseDoc._id });
          await AuditLog.deleteMany({ resourceId: courseDoc._id });
          await Course.deleteOne({ _id: courseDoc._id });
        }
      }
    });
  });

  describe('15. Stage 1 Core Repair — Backward Compatibility, Pagination, Admin Pool Ops & Job Tracking', () => {
    it('keeps shortAnswer=0 defaults, recovers wrapped JSON, and rejects truncated JSON', () => {
      const { resolveDraftDistributions } = require('../src/modules/aiAssessment/scripts/initPilotBlueprints');
      for (const tier of [1, 2, 3, 4]) {
        const d = resolveDraftDistributions(tier);
        assert.equal(d.typeDistribution.shortAnswer, 0);
        assert.equal(
          d.typeDistribution.mcq + d.typeDistribution.multiSelect + d.typeDistribution.trueFalse,
          d.questionCount
        );
      }

      const wrapped = parseStrictJson('Here is the JSON:\n{"questions":[{"type":"MCQ"}]}\nDone.');
      assert.equal(wrapped.questions.length, 1);

      assert.throws(
        () => parseStrictJson('{"questions":[{"type":"MCQ"'),
        (err) => err instanceof AiProviderError && err.code === 'AI_MALFORMED_RESPONSE'
      );
    });

    it('preserves legacy APPROVED/DRAFT_AI compatibility, supports paginated review, delete, batch regenerate, and AiGenerationJob tracking', async () => {
      await initDatabases();
      const ready = await AiAssessmentAttempt.verifyActiveAttemptIndexReady();
      if (!ready.ready) {
        await AiAssessmentAttempt.ensureActiveAttemptUniqueIndex({ allowStandaloneOnline: true });
      }

      const Course = require('../src/modules/student/models/Course');
      const { validate } = require('../src/modules/student/middleware/validate');
      const adminCtrl = require('../src/modules/aiAssessment/controllers/adminAiAssessmentController');
      const studentCtrl = require('../src/modules/aiAssessment/controllers/studentAiAssessmentController');
      const {
        courseIdParamValidator,
        poolQueryValidator,
        updatePoolQuestionValidator,
        deletePoolQuestionValidator,
        approvePoolQuestionsValidator,
        regeneratePoolQuestionsValidator,
        startAssessmentValidator,
      } = require('../src/modules/aiAssessment/validators/aiAssessmentValidators');

      const adminId = new mongoose.Types.ObjectId();
      const studentId = new mongoose.Types.ObjectId();
      const origFetch = globalThis.fetch;
      const origEnv = { ...process.env };
      process.env.AI_PROVIDER = 'ollama';
      process.env.OLLAMA_BASE_URL = 'http://127.0.0.1:11434';
      process.env.OLLAMA_MODEL = 'qwen2.5:3b';

      let courseDoc = null;
      let server = null;
      try {
        courseDoc = await Course.create({
          title: 'Stage 1 Legacy Compat Course',
          slug: `stage1-compat-${Date.now()}`,
          division: 'UNIVERSITY',
          level: 'Core Skills',
          levelTier: 2,
          category: 'Space Technologies',
          status: 'Open',
          published: true,
          isActive: true,
        });
        const cId = courseDoc._id;

        const profile = await CourseCompetencyProfile.create({
          course: cId,
          category: 'Space Technologies',
          levelTier: 2,
          blueprintStatus: 'ADMIN_VERIFIED',
          needsAdminReview: false,
          approvalChecklist: {
            competenciesReviewed: true,
            learningObjectivesReviewed: true,
            questionBlueprintReviewed: true,
            prerequisitesReviewed: true,
          },
          approvedByAdminId: adminId,
          approvedAt: new Date(),
          requiredCompetencies: [{ key: 'propulsion', name: 'Spacecraft Propulsion', weight: 1, minimumMastery: 60 }],
          topicsCovered: ['Rocket Equation'],
          learningObjectives: ['Relate delta-v to specific impulse and propellant mass ratio'],
        });

        const blueprint = await AiAssessmentBlueprint.create({
          course: cId,
          competencyProfile: profile._id,
          assessmentTopic: 'Propulsion Readiness',
          subtopics: ['Tsiolkovsky Equation', 'Specific Impulse'],
          questionCount: 5,
          timeLimitMinutes: 15,
          typeDistribution: { mcq: 5, multiSelect: 0, trueFalse: 0, shortAnswer: 0 },
          difficultyDistribution: { easy: 3, medium: 2, hard: 0 },
          passingThreshold: 70,
          version: 1,
        });

        // Seed 5 legacy APPROVED questions + 1 legacy DRAFT_AI question + 1 ACTIVE snapshot
        const legacyApprovedDocs = [];
        for (let i = 0; i < 5; i += 1) {
          const promptText = `Legacy propulsion approved question number ${i + 1} testing Tsiolkovsky delta-v scaling?`;
          const doc = await AiAssessmentQuestion.create({
            course: cId,
            blueprintId: blueprint._id,
            blueprintVersion: 1,
            competencyKey: 'propulsion',
            competencyName: 'Spacecraft Propulsion',
            topic: 'Rocket Equation',
            learningObjective: 'Relate delta-v to specific impulse and propellant mass ratio',
            type: 'MCQ',
            difficulty: i < 3 ? 'Easy' : 'Medium',
            prompt: promptText,
            normalizedPromptHash: computePromptHash(promptText),
            promptBigrams: computePromptBigrams(promptText),
            options: [`Legacy correct ${i}`, `Wrong A${i}`, `Wrong B${i}`, `Wrong C${i}`],
            correctOptionIndex: 0,
            explanation: `Legacy verified explanation for propulsion item ${i + 1}.`,
            status: 'APPROVED',
            approvedByAdminId: adminId,
            approvedAt: new Date(),
          });
          legacyApprovedDocs.push(doc);
        }

        const draftAiPrompt = 'Legacy DRAFT_AI propulsion question evaluating specific impulse in vacuum?';
        const draftAiDoc = await AiAssessmentQuestion.create({
          course: cId,
          blueprintId: blueprint._id,
          blueprintVersion: 1,
          competencyKey: 'propulsion',
          competencyName: 'Spacecraft Propulsion',
          topic: 'Rocket Equation',
          learningObjective: 'Relate delta-v to specific impulse and propellant mass ratio',
          type: 'MCQ',
          difficulty: 'Easy',
          prompt: draftAiPrompt,
          normalizedPromptHash: computePromptHash(draftAiPrompt),
          promptBigrams: computePromptBigrams(draftAiPrompt),
          options: ['Exhaust velocity divided by g0', 'Chamber pressure only', 'Nozzle mass', 'Tank volume'],
          correctOptionIndex: 0,
          explanation: 'Specific impulse equals effective exhaust velocity divided by standard gravity.',
          status: 'DRAFT_AI',
        });

        await AiAssessmentBlueprintSnapshot.create({
          course: cId,
          blueprintId: blueprint._id,
          version: 1,
          isLatestApproved: true,
          publicationStatus: 'ACTIVE',
          profileSnapshot: {
            requiredCompetencies: profile.requiredCompetencies,
            learningObjectives: profile.learningObjectives,
            topicsCovered: profile.topicsCovered,
            prerequisiteCourses: [],
          },
          blueprintSnapshot: {
            assessmentTopic: blueprint.assessmentTopic,
            questionCount: 5,
            timeLimitMinutes: 15,
            typeDistribution: { mcq: 5, multiSelect: 0, trueFalse: 0, shortAnswer: 0 },
            difficultyDistribution: { easy: 3, medium: 2, hard: 0 },
            competencyDistribution: [{ competencyKey: 'propulsion', count: 5 }],
            passingThreshold: 70,
            readinessBands: { stronglyPreparedMin: 85, preparedMin: 70, needsImprovementMin: 50 },
          },
          approvedQuestions: legacyApprovedDocs.map((q) => ({
            sourceQuestionId: q._id,
            type: q.type,
            competencyKey: q.competencyKey,
            competencyName: q.competencyName,
            topic: q.topic,
            difficulty: q.difficulty,
            prompt: q.prompt,
            options: q.options,
            maxPoints: 1,
            correctOptionIndex: q.correctOptionIndex,
            explanation: q.explanation,
          })),
          approvedQuestionIds: legacyApprovedDocs.map((q) => q._id),
          approvedByAdminId: adminId,
          approvedAt: new Date(),
        });

        const testApp = express();
        testApp.use(express.json());
        const adminRouter = express.Router();
        adminRouter.use((req, _res, next) => {
          req.user = { _id: adminId, role: 'SUPER_ADMIN', fullName: 'Test Admin' };
          req.scopeDivision = 'all';
          next();
        });
        adminRouter.get('/blueprints/:courseId/questions', validate(poolQueryValidator), adminCtrl.listPoolQuestions);
        adminRouter.post('/blueprints/:courseId/questions/approve', validate(approvePoolQuestionsValidator), adminCtrl.approvePoolQuestions);
        adminRouter.post('/blueprints/:courseId/questions/regenerate', validate(regeneratePoolQuestionsValidator), adminCtrl.regenerateSelectedQuestions);
        adminRouter.patch('/blueprints/:courseId/questions/:questionId', validate(updatePoolQuestionValidator), adminCtrl.updatePoolQuestion);
        adminRouter.delete('/blueprints/:courseId/questions/:questionId', validate(deletePoolQuestionValidator), adminCtrl.deletePoolQuestion);
        adminRouter.get('/blueprints/:courseId/pool-status', validate(courseIdParamValidator), adminCtrl.getPoolGenerationStatus);

        const studentRouter = express.Router();
        studentRouter.use((req, _res, next) => {
          req.user = { _id: studentId, role: 'student' };
          next();
        });
        studentRouter.get('/eligible-courses', studentCtrl.listEligibleCourses);
        studentRouter.post('/start', validate(startAssessmentValidator), studentCtrl.startAssessment);

        testApp.use('/admin', adminRouter);
        testApp.use('/student', studentRouter);
        testApp.use((err, _req, res, _next) => {
          res.status(err.statusCode || 500).json({ success: false, code: err.code, message: err.message });
        });

        await new Promise((resolve) => {
          server = testApp.listen(0, '127.0.0.1', resolve);
        });
        const baseUrl = `http://127.0.0.1:${server.address().port}`;
        const jsonHeaders = { 'Content-Type': 'application/json' };

        let seq = 0;
        const propPrompts = [
          'How does doubling effective exhaust velocity affect total spacecraft delta-v at fixed mass ratio?',
          'Why do upper-stage vacuum engines utilize larger nozzle expansion ratios than sea-level boosters?',
          'What happens to thrust-to-weight ratio as a liquid rocket consumes propellant during ascent?',
          'How does increasing chamber temperature at constant molecular weight change specific impulse?',
          'Why does staging improve payload mass fraction for high delta-v orbital missions?',
          'Which physical parameter limits maximum exhaust velocity in chemical bipropellant thrusters?',
        ];
        globalThis.fetch = async (url, opts) => {
          if (String(url).startsWith(baseUrl)) return origFetch(url, opts);
          if (String(url).endsWith('/api/tags')) {
            return { ok: true, json: async () => ({ models: [{ name: 'qwen2.5:3b' }] }) };
          }
          const idx = seq++;
          const stem = propPrompts[idx % propPrompts.length] + (idx >= propPrompts.length ? ` (scenario ${idx})` : '');
          return {
            ok: true,
            json: async () => ({
              message: {
                content: JSON.stringify({
                  questions: [
                    {
                      type: 'MCQ',
                      competencyKey: 'propulsion',
                      difficulty: 'Easy',
                      topic: 'Rocket Equation',
                      learningObjective: 'Relate delta-v to specific impulse and propellant mass ratio',
                      prompt: stem,
                      options: ['Correct propulsion relation ' + idx, 'Incorrect A' + idx, 'Incorrect B' + idx, 'Incorrect C' + idx],
                      correctOptionIndex: 0,
                      explanation: `By rocket propulsion principles, item ${idx} follows the Tsiolkovsky relation.`,
                    },
                  ],
                }),
              },
            }),
          };
        };

        // 1. Legacy APPROVED snapshot is eligible and student can start immediately without Ollama
        const eligRes = await origFetch(`${baseUrl}/student/eligible-courses`);
        assert.equal(eligRes.status, 200);
        const eligBody = await eligRes.json();
        assert.equal(eligBody.data.some((c) => String(c.courseId) === String(cId)), true);

        const startRes = await origFetch(`${baseUrl}/student/start`, {
          method: 'POST',
          headers: jsonHeaders,
          body: JSON.stringify({ courseId: String(cId) }),
        });
        assert.equal(startRes.status, 201);
        const startBody = await startRes.json();
        assert.equal(startBody.data.questions.length, 5);
        // Ensure DRAFT_AI question was NOT served to student
        assert.equal(
          startBody.data.questions.some((q) => q.prompt === draftAiPrompt),
          false
        );

        // 2. Paginated listPoolQuestions maps ADMIN_VERIFIED->legacy APPROVED and DRAFT_AUTO->legacy DRAFT_AI
        const page1Res = await origFetch(`${baseUrl}/admin/blueprints/${cId}/questions?status=ADMIN_VERIFIED&page=1&limit=2`);
        assert.equal(page1Res.status, 200);
        const page1Body = await page1Res.json();
        assert.equal(page1Body.data.questions.length, 2);
        assert.equal(page1Body.data.pagination.total, 5);
        assert.equal(page1Body.data.pagination.totalPages, 3);

        const draftFilterRes = await origFetch(`${baseUrl}/admin/blueprints/${cId}/questions?status=DRAFT_AUTO`);
        const draftFilterBody = await draftFilterRes.json();
        assert.equal(draftFilterBody.data.questions.length >= 1, true);
        assert.equal(draftFilterBody.data.questions.some((q) => String(q._id) === String(draftAiDoc._id)), true);

        // 3. Batch regenerate selected draft question -> creates DRAFT_AUTO replacement & archives draftAiDoc
        const regenRes = await origFetch(`${baseUrl}/admin/blueprints/${cId}/questions/regenerate`, {
          method: 'POST',
          headers: jsonHeaders,
          body: JSON.stringify({ questionIds: [String(draftAiDoc._id)], reason: 'Replace legacy draft' }),
        });
        const regenBody = await regenRes.json();
        assert.equal(regenRes.status, 201, `Regenerate failed: ${JSON.stringify(regenBody)}`);
        assert.equal(regenBody.data.replaced.length, 1);
        assert.equal(regenBody.data.replaced[0].replacement.status, 'DRAFT_AUTO');
        const newDraftId = regenBody.data.replaced[0].replacement._id;

        // 4. Admin approves selected DRAFT_AUTO question -> ADMIN_VERIFIED
        const approveRes = await origFetch(`${baseUrl}/admin/blueprints/${cId}/questions/approve`, {
          method: 'POST',
          headers: jsonHeaders,
          body: JSON.stringify({ questionIds: [String(newDraftId)] }),
        });
        assert.equal(approveRes.status, 200);
        const approveBody = await approveRes.json();
        assert.equal(approveBody.data.approvedCount, 1);
        const updatedNewDoc = await AiAssessmentQuestion.findById(newDraftId).lean();
        assert.equal(updatedNewDoc.status, 'ADMIN_VERIFIED');

        // 5. Stage 2.1: Edit protection (manual PATCH w/o status -> DRAFT_AUTO, Save Changes -> DRAFT_AUTO,
        // Save & Verify -> validates + records admin/timestamp + AuditLog, and Batch Approval validation)
        // 5a. Manual PATCH with content edit & NO status on ADMIN_VERIFIED must auto-demote to DRAFT_AUTO
        const manualPatchNoStatus = await origFetch(`${baseUrl}/admin/blueprints/${cId}/questions/${newDraftId}`, {
          method: 'PATCH',
          headers: jsonHeaders,
          body: JSON.stringify({
            prompt: 'Updated verified propulsion question text without explicit status parameter.',
            explanation: 'Updated explanation explaining the rocket nozzle expansion principle clearly.',
          }),
        });
        assert.equal(manualPatchNoStatus.status, 200);
        const manualPatchBody = await manualPatchNoStatus.json();
        assert.equal(manualPatchBody.data.question.status, 'DRAFT_AUTO');
        assert.equal(manualPatchBody.data.question.approvedByAdminId, null);
        assert.equal(manualPatchBody.data.question.approvedAt, null);
        assert.equal(manualPatchBody.data.blueprintInvalidated, true);

        // 5b. Explicit Save & Verify (status: ADMIN_VERIFIED) validates & rejects invalid edit, succeeds on valid edit
        const badVerifyPatch = await origFetch(`${baseUrl}/admin/blueprints/${cId}/questions/${newDraftId}`, {
          method: 'PATCH',
          headers: jsonHeaders,
          body: JSON.stringify({
            options: ['All of the above', 'Wrong B', 'Wrong C', 'Wrong D'],
            status: 'ADMIN_VERIFIED',
          }),
        });
        assert.equal(badVerifyPatch.status, 400);

        const goodVerifyPatch = await origFetch(`${baseUrl}/admin/blueprints/${cId}/questions/${newDraftId}`, {
          method: 'PATCH',
          headers: jsonHeaders,
          body: JSON.stringify({
            prompt: 'Explicitly verified propulsion question text meeting clarity standards cleanly.',
            options: ['Higher chamber pressure improves thrust', 'Zero ambient pressure drops Isp', 'Nozzle mass drops delta-v', 'Fuel density fixes burn time'],
            correctOptionIndex: 0,
            explanation: 'Higher chamber pressure increases exhaust velocity and overall thrust efficiency.',
            status: 'ADMIN_VERIFIED',
          }),
        });
        assert.equal(goodVerifyPatch.status, 200);
        const goodVerifyBody = await goodVerifyPatch.json();
        assert.equal(goodVerifyBody.data.question.status, 'ADMIN_VERIFIED');
        assert.ok(goodVerifyBody.data.question.approvedByAdminId);
        assert.ok(goodVerifyBody.data.question.approvedAt);

        const verifyAudit = await AuditLog.findOne({
          resource: 'AiAssessmentQuestion',
          resourceId: newDraftId,
          action: 'AI_QUESTION_EDITED',
        })
          .sort({ _id: -1 })
          .lean();
        assert.ok(verifyAudit, 'AuditLog must record explicit re-verification edit');
        assert.equal(verifyAudit.after?.status, 'ADMIN_VERIFIED');
        assert.ok(verifyAudit.user);
        assert.ok(verifyAudit.timestamp);
        assert.ok(verifyAudit.after?.approvedByAdminId);
        assert.ok(verifyAudit.after?.approvedAt);

        // 5b-ii. Editing an ADMIN_VERIFIED question with Save Changes (status: DRAFT_AUTO) returns it to DRAFT_AUTO
        const saveChangesDraftPatch = await origFetch(`${baseUrl}/admin/blueprints/${cId}/questions/${newDraftId}`, {
          method: 'PATCH',
          headers: jsonHeaders,
          body: JSON.stringify({
            prompt: 'Edited verified propulsion question saved explicitly as draft via Save Changes.',
            status: 'DRAFT_AUTO',
          }),
        });
        assert.equal(saveChangesDraftPatch.status, 200);
        const saveChangesDraftBody = await saveChangesDraftPatch.json();
        assert.equal(saveChangesDraftBody.data.question.status, 'DRAFT_AUTO');
        assert.equal(saveChangesDraftBody.data.question.approvedByAdminId, null);

        // Re-verify newDraftId before testing duplicate rejection in batch approval & final archive test
        const reVerifyRes = await origFetch(`${baseUrl}/admin/blueprints/${cId}/questions/${newDraftId}`, {
          method: 'PATCH',
          headers: jsonHeaders,
          body: JSON.stringify({
            prompt: 'Explicitly verified propulsion question text meeting clarity standards cleanly.',
            status: 'ADMIN_VERIFIED',
          }),
        });
        assert.equal(reVerifyRes.status, 200);

        // 5c. Legacy APPROVED question edited WITHOUT status must also lose APPROVED -> DRAFT_AUTO
        const legacyVerifiedDoc = legacyApprovedDocs[0];
        const legacyPatchNoStatus = await origFetch(
          `${baseUrl}/admin/blueprints/${cId}/questions/${legacyVerifiedDoc._id}`,
          {
            method: 'PATCH',
            headers: jsonHeaders,
            body: JSON.stringify({
              prompt: 'Edited legacy approved propulsion prompt without status must revert to DRAFT_AUTO.',
            }),
          }
        );
        assert.equal(legacyPatchNoStatus.status, 200);
        const legacyPatchBody = await legacyPatchNoStatus.json();
        assert.equal(legacyPatchBody.data.question.status, 'DRAFT_AUTO');
        assert.equal(legacyPatchBody.data.question.approvedByAdminId, null);

        // 5d. Batch Approval (approveAllDrafts): rejects invalid/duplicate drafts, approves valid drafts, leaves ARCHIVED/REJECTED untouched
        const validBatchDraft = await AiAssessmentQuestion.create({
          course: cId,
          blueprintId: blueprint._id,
          blueprintVersion: blueprint.version || 1,
          competencyKey: 'propulsion',
          competencyName: 'Propulsion',
          topic: 'Rocket Equation',
          learningObjective: 'Relate delta-v to specific impulse and propellant mass ratio',
          type: 'MCQ',
          difficulty: 'Easy',
          prompt: 'Unique valid draft question about specific impulse efficiency in vacuum nozzles.',
          normalizedPromptHash: 'unique-valid-draft-vacuum-nozzles',
          promptBigrams: ['un', 'iq'],
          options: ['Longer expansion bell raises Isp', 'Lower exit speed raises thrust', 'Zero fuel raises burn time', 'Heavy nozzle raises mass ratio'],
          correctOptionIndex: 0,
          explanation: 'A larger expansion ratio in vacuum recovers additional thermal energy into kinetic exhaust.',
          status: 'DRAFT_AUTO',
        });
        const dupDraft = await AiAssessmentQuestion.create({
          course: cId,
          blueprintId: blueprint._id,
          blueprintVersion: blueprint.version || 1,
          competencyKey: 'propulsion',
          competencyName: 'Propulsion',
          topic: 'Rocket Equation',
          learningObjective: 'Relate delta-v to specific impulse and propellant mass ratio',
          type: 'MCQ',
          difficulty: 'Easy',
          prompt: 'Explicitly verified propulsion question text meeting clarity standards cleanly.',
          normalizedPromptHash: 'dup-of-verified-question',
          promptBigrams: ['ex', 'pl'],
          options: ['Opt 1', 'Opt 2', 'Opt 3', 'Opt 4'],
          correctOptionIndex: 0,
          explanation: 'Valid explanation length for duplicate check test in batch approval.',
          status: 'DRAFT_AUTO',
        });
        const archivedSentinel = await AiAssessmentQuestion.create({
          course: cId,
          blueprintId: blueprint._id,
          blueprintVersion: blueprint.version || 1,
          competencyKey: 'propulsion',
          competencyName: 'Propulsion',
          topic: 'Rocket Equation',
          type: 'MCQ',
          difficulty: 'Easy',
          prompt: 'Archived question sentinel that batch approval must never alter.',
          normalizedPromptHash: 'archived-sentinel-question',
          promptBigrams: ['ar', 'ch'],
          options: ['A1', 'B1', 'C1', 'D1'],
          correctOptionIndex: 0,
          explanation: 'Archived sentinel explanation.',
          status: 'ARCHIVED',
        });

        const batchApproveRes = await origFetch(`${baseUrl}/admin/blueprints/${cId}/questions/approve`, {
          method: 'POST',
          headers: jsonHeaders,
          body: JSON.stringify({ approveAllDrafts: true }),
        });
        assert.equal(batchApproveRes.status, 200);
        const batchApproveBody = await batchApproveRes.json();
        assert.equal(batchApproveBody.data.approvedIds.map(String).includes(String(validBatchDraft._id)), true);
        assert.equal(
          batchApproveBody.data.failed.some((f) => String(f.questionId) === String(dupDraft._id)),
          true
        );
        const [reloadedValidDraft, reloadedDupDraft, reloadedArchived] = await Promise.all([
          AiAssessmentQuestion.findById(validBatchDraft._id).lean(),
          AiAssessmentQuestion.findById(dupDraft._id).lean(),
          AiAssessmentQuestion.findById(archivedSentinel._id).lean(),
        ]);
        assert.equal(reloadedValidDraft.status, 'ADMIN_VERIFIED');
        assert.equal(reloadedDupDraft.status, 'DRAFT_AUTO');
        assert.equal(reloadedArchived.status, 'ARCHIVED');

        // 6. Admin soft-deletes an approved question -> ARCHIVED & active snapshot invalidated
        await CourseCompetencyProfile.updateOne(
          { course: cId },
          { $set: { blueprintStatus: 'ADMIN_VERIFIED' } }
        );
        const delRes = await origFetch(`${baseUrl}/admin/blueprints/${cId}/questions/${newDraftId}`, {
          method: 'DELETE',
          headers: jsonHeaders,
          body: JSON.stringify({ reason: 'Remove redundant item' }),
        });
        assert.equal(delRes.status, 200);
        const delBody = await delRes.json();
        assert.equal(delBody.data.question.status, 'ARCHIVED');
        assert.equal(delBody.data.blueprintInvalidated, true);

        const poolStatusRes = await origFetch(`${baseUrl}/admin/blueprints/${cId}/pool-status`);
        assert.equal(poolStatusRes.status, 200);
        const poolStatusBody = await poolStatusRes.json();
        assert.ok(Array.isArray(poolStatusBody.data.recentJobs));
      } finally {
        if (server) {
          await new Promise((resolve) => server.close(resolve));
        }
        globalThis.fetch = origFetch;
        process.env = origEnv;
        if (courseDoc?._id) {
          await AiAssessmentAttempt.deleteMany({ course: courseDoc._id });
          await AiAssessmentBlueprintSnapshot.deleteMany({ course: courseDoc._id });
          await AiAssessmentQuestion.deleteMany({ course: courseDoc._id });
          await AiAssessmentBlueprint.deleteMany({ course: courseDoc._id });
          await AiGenerationJob.deleteMany({ course: courseDoc._id }).catch(() => {});
          await CourseCompetencyProfile.deleteMany({ course: courseDoc._id });
          await AuditLog.deleteMany({ 'after.courseId': courseDoc._id });
          await Course.deleteOne({ _id: courseDoc._id });
        }
      }
    });
  });

  describe('16. Stage 3 — Student Eligibility, Non-Blocking Snapshot Selection, Immutability & Cross-Version History', () => {
    it('enforces ACTIVE snapshots, avoids synchronous Ollama on start, isolates drafts, and keeps in-progress/historical attempts immutable across v2 publish', async () => {
      await initDatabases();
      const ready = await AiAssessmentAttempt.verifyActiveAttemptIndexReady();
      if (!ready.ready) {
        await AiAssessmentAttempt.ensureActiveAttemptUniqueIndex({ allowStandaloneOnline: true });
      }

      const Course = require('../src/modules/student/models/Course');
      const { validate } = require('../src/modules/student/middleware/validate');
      const studentCtrl = require('../src/modules/aiAssessment/controllers/studentAiAssessmentController');
      const {
        courseIdParamValidator,
        attemptIdParamValidator,
        startAssessmentValidator,
        submitAssessmentValidator,
        historyQueryValidator,
      } = require('../src/modules/aiAssessment/validators/aiAssessmentValidators');

      const adminId = new mongoose.Types.ObjectId();
      const studentAId = new mongoose.Types.ObjectId();
      const studentBId = new mongoose.Types.ObjectId();
      const origFetch = globalThis.fetch;

      let unpubCourse = null;
      let pubCourse = null;
      let server = null;

      try {
        unpubCourse = await Course.create({
          title: 'Stage 3 Unpublished Assessment Course',
          slug: `stage3-unpub-${Date.now()}`,
          level: 'Core Skills',
          levelTier: 2,
          category: 'Space Technologies',
          duration: 5,
          price: 2000,
          published: true,
          isActive: true,
          status: 'Open',
          division: 'UNIVERSITY',
        });

        pubCourse = await Course.create({
          title: 'Stage 3 Published Assessment Course',
          slug: `stage3-pub-${Date.now()}`,
          level: 'Core Skills',
          levelTier: 2,
          category: 'Space Technologies',
          duration: 5,
          price: 2500,
          published: true,
          isActive: true,
          status: 'Open',
          division: 'UNIVERSITY',
        });

        const profile = await CourseCompetencyProfile.create({
          course: pubCourse._id,
          category: 'Space Technologies',
          levelTier: 2,
          blueprintStatus: 'ADMIN_VERIFIED',
          needsAdminReview: false,
          approvalChecklist: {
            competenciesReviewed: true,
            learningObjectivesReviewed: true,
            questionBlueprintReviewed: true,
            prerequisitesReviewed: true,
          },
          requiredCompetencies: [
            { key: 'telemetry', name: 'Telemetry Frames', weight: 1, minimumMastery: 60 },
            { key: 'uplink', name: 'Command Uplink', weight: 1, minimumMastery: 60 },
          ],
          learningObjectives: ['Decode CCSDS frames', 'Verify uplink CRC'],
          topicsCovered: ['CCSDS Frames', 'Command Uplink'],
          approvedByAdminId: adminId,
          approvedAt: new Date(),
        });

        const blueprint = await AiAssessmentBlueprint.create({
          course: pubCourse._id,
          competencyProfile: profile._id,
          version: 1,
          assessmentTopic: 'TT&C Operations Readiness',
          questionCount: 5,
          timeLimitMinutes: 15,
          passingThreshold: 70,
          typeDistribution: { mcq: 5, multiSelect: 0, trueFalse: 0, shortAnswer: 0 },
          difficultyDistribution: { easy: 2, medium: 2, hard: 1 },
          competencyDistribution: [
            { competencyKey: 'telemetry', count: 3 },
            { competencyKey: 'uplink', count: 2 },
          ],
          isActive: true,
        });

        // Create 10 ADMIN_VERIFIED questions (2 complete disjoint sets matching telemetry:3/uplink:2 & easy:2/medium:2/hard:1)
        // plus 2 unverified DRAFT_AUTO questions that must NEVER reach students
        const qSpecs = [
          { comp: 'telemetry', name: 'Telemetry Frames', diff: 'Easy', n: 1 },
          { comp: 'telemetry', name: 'Telemetry Frames', diff: 'Easy', n: 2 },
          { comp: 'telemetry', name: 'Telemetry Frames', diff: 'Medium', n: 3 },
          { comp: 'telemetry', name: 'Telemetry Frames', diff: 'Medium', n: 4 },
          { comp: 'telemetry', name: 'Telemetry Frames', diff: 'Hard', n: 5 },
          { comp: 'telemetry', name: 'Telemetry Frames', diff: 'Hard', n: 6 },
          { comp: 'uplink', name: 'Command Uplink', diff: 'Easy', n: 7 },
          { comp: 'uplink', name: 'Command Uplink', diff: 'Easy', n: 8 },
          { comp: 'uplink', name: 'Command Uplink', diff: 'Medium', n: 9 },
          { comp: 'uplink', name: 'Command Uplink', diff: 'Medium', n: 10 },
        ];
        const verifiedDocs = await AiAssessmentQuestion.insertMany(
          qSpecs.map((s) => ({
            course: pubCourse._id,
            blueprintId: blueprint._id,
            blueprintVersion: 1,
            competencyKey: s.comp,
            competencyName: s.name,
            topic: s.comp === 'telemetry' ? 'CCSDS Frames' : 'Command Uplink',
            learningObjective: s.comp === 'telemetry' ? 'Decode CCSDS frames' : 'Verify uplink CRC',
            type: 'MCQ',
            difficulty: s.diff,
            prompt: `Stage 3 Verified ${s.comp} ${s.diff} question #${s.n} for spacecraft operations?`,
            normalizedPromptHash: `s3-ver-${s.n}-${pubCourse._id}`,
            promptBigrams: ['s3', String(s.n)],
            options: [`Correct ${s.n}`, `Wrong A ${s.n}`, `Wrong B ${s.n}`, `Wrong C ${s.n}`],
            correctOptionIndex: 0,
            explanation: `Verified technical explanation #${s.n} for TT&C readiness.`,
            status: 'ADMIN_VERIFIED',
            approvedByAdminId: adminId,
            approvedAt: new Date(),
          }))
        );

        const draftDoc = await AiAssessmentQuestion.create({
          course: pubCourse._id,
          blueprintId: blueprint._id,
          blueprintVersion: 1,
          competencyKey: 'telemetry',
          competencyName: 'Telemetry Frames',
          topic: 'CCSDS Frames',
          learningObjective: 'Decode CCSDS frames',
          type: 'MCQ',
          difficulty: 'Easy',
          prompt: 'SECRET UNVERIFIED DRAFT_AUTO QUESTION MUST NEVER REACH STUDENT',
          normalizedPromptHash: `s3-draft-${pubCourse._id}`,
          promptBigrams: ['dr', 'ft'],
          options: ['Correct draft', 'Wrong 1', 'Wrong 2', 'Wrong 3'],
          correctOptionIndex: 0,
          explanation: 'Draft explanation that students cannot see yet.',
          status: 'DRAFT_AUTO',
        });

        const snapV1 = await AiAssessmentBlueprintSnapshot.create({
          course: pubCourse._id,
          blueprintId: blueprint._id,
          version: 1,
          isLatestApproved: true,
          publicationStatus: 'ACTIVE',
          profileSnapshot: {
            requiredCompetencies: profile.requiredCompetencies,
            learningObjectives: profile.learningObjectives,
            topicsCovered: profile.topicsCovered,
            prerequisiteCourses: [],
          },
          blueprintSnapshot: {
            assessmentTopic: blueprint.assessmentTopic,
            questionCount: 5,
            timeLimitMinutes: 15,
            typeDistribution: blueprint.typeDistribution,
            difficultyDistribution: blueprint.difficultyDistribution,
            competencyDistribution: blueprint.competencyDistribution,
            passingThreshold: 70,
            readinessBands: { stronglyPreparedMin: 85, preparedMin: 70, needsImprovementMin: 50 },
          },
          approvedQuestions: verifiedDocs.map((q) => ({
            sourceQuestionId: q._id,
            type: q.type,
            competencyKey: q.competencyKey,
            competencyName: q.competencyName,
            topic: q.topic,
            difficulty: q.difficulty,
            prompt: q.prompt,
            options: q.options,
            maxPoints: 1,
            correctOptionIndex: q.correctOptionIndex,
            explanation: q.explanation,
          })),
          approvedQuestionIds: verifiedDocs.map((q) => q._id),
          approvedByAdminId: adminId,
          approvedAt: new Date(),
        });

        const testApp = express();
        testApp.use(express.json());
        const studentRouter = express.Router();
        studentRouter.use((req, _res, next) => {
          req.user = { _id: new mongoose.Types.ObjectId(req.headers['x-test-student'] || studentAId), role: 'student' };
          next();
        });
        studentRouter.get('/eligible-courses', studentCtrl.listEligibleCourses);
        studentRouter.get('/courses/:courseId/blueprint', validate(courseIdParamValidator), studentCtrl.getCourseBlueprint);
        studentRouter.post('/start', validate(startAssessmentValidator), studentCtrl.startAssessment);
        studentRouter.get('/attempts/:attemptId', validate(attemptIdParamValidator), studentCtrl.getAttempt);
        studentRouter.post('/attempts/:attemptId/submit', validate(submitAssessmentValidator), studentCtrl.submitAssessment);
        studentRouter.get('/history', validate(historyQueryValidator), studentCtrl.getAssessmentHistory);
        testApp.use('/student', studentRouter);
        testApp.use((err, _req, res, _next) => {
          res.status(err.statusCode || 500).json({ success: false, code: err.code, message: err.message });
        });

        await new Promise((resolve) => {
          server = testApp.listen(0, '127.0.0.1', resolve);
        });
        const baseUrl = `http://127.0.0.1:${server.address().port}`;
        const headersA = { 'Content-Type': 'application/json', 'x-test-student': String(studentAId) };
        const headersB = { 'Content-Type': 'application/json', 'x-test-student': String(studentBId) };

        // Make any unexpected outbound Ollama HTTP call FAIL immediately on /start
        let ollamaCalled = false;
        globalThis.fetch = async (url) => {
          if (String(url).includes('127.0.0.1:') && String(url).startsWith(baseUrl)) {
            return origFetch(url);
          }
          ollamaCalled = true;
          throw new Error(`Unexpected synchronous Ollama HTTP call during student start: ${url}`);
        };

        // 1. Unpublished course is excluded from eligible-courses & fails cleanly on /blueprint & /start
        const eligRes = await origFetch(`${baseUrl}/student/eligible-courses`, { headers: headersA });
        assert.equal(eligRes.status, 200);
        const eligIds = (await eligRes.json()).data.map((c) => String(c.courseId));
        assert.equal(eligIds.includes(String(pubCourse._id)), true);
        assert.equal(eligIds.includes(String(unpubCourse._id)), false);

        const unpubBpRes = await origFetch(`${baseUrl}/student/courses/${unpubCourse._id}/blueprint`, { headers: headersA });
        assert.equal(unpubBpRes.status, 404);
        const unpubStartRes = await origFetch(`${baseUrl}/student/start`, {
          method: 'POST',
          headers: headersA,
          body: JSON.stringify({ courseId: String(unpubCourse._id) }),
        });
        assert.equal(unpubStartRes.status, 404);

        // 2. Start Attempt 1 for Student A and Attempt 1 for Student B with zero synchronous Ollama calls
        const startA1 = await origFetch(`${baseUrl}/student/start`, {
          method: 'POST',
          headers: headersA,
          body: JSON.stringify({ courseId: String(pubCourse._id) }),
        });
        assert.equal(startA1.status, 201);
        assert.equal(ollamaCalled, false);
        const a1Data = (await startA1.json()).data;
        assert.equal(a1Data.questions.length, 5);
        // No duplicates within one attempt + no draft leakage + no answer keys
        const a1Ids = a1Data.questions.map((q) => String(q.questionId));
        assert.equal(new Set(a1Ids).size, 5);
        assert.equal(a1Data.questions.some((q) => q.prompt.includes('SECRET UNVERIFIED')), false);
        assert.equal(a1Data.questions.every((q) => q.correctOptionIndex === undefined), true);
        // Competency & Difficulty distributions respected (3 telemetry, 2 uplink; 2 Easy, 2 Medium, 1 Hard)
        assert.equal(a1Data.questions.filter((q) => q.competencyKey === 'telemetry').length, 3);
        assert.equal(a1Data.questions.filter((q) => q.competencyKey === 'uplink').length, 2);
        assert.equal(a1Data.questions.filter((q) => q.difficulty === 'Easy').length, 2);
        assert.equal(a1Data.questions.filter((q) => q.difficulty === 'Medium').length, 2);
        assert.equal(a1Data.questions.filter((q) => q.difficulty === 'Hard').length, 1);

        const startB1 = await origFetch(`${baseUrl}/student/start`, {
          method: 'POST',
          headers: headersB,
          body: JSON.stringify({ courseId: String(pubCourse._id) }),
        });
        assert.equal(startB1.status, 201);
        assert.equal(ollamaCalled, false);
        const b1Data = (await startB1.json()).data;
        assert.equal(b1Data.questions.length, 5);

        // Submit Student A Attempt 1 with zero score (deterministic 0%)
        // Note: fetch restored to fail Ollama gracefully during submit -> deterministic fallback explanation
        globalThis.fetch = async () => {
          throw new Error('Ollama temporarily offline during grading');
        };
        const wrongAnswersA1 = a1Data.questions.map((q) => {
          const wrongIdx = q.options.findIndex((o) => o.startsWith('Wrong'));
          return { questionId: q.questionId, selectedIndex: wrongIdx >= 0 ? wrongIdx : 1 };
        });
        const subA1 = await origFetch(`${baseUrl}/student/attempts/${a1Data.attemptId}/submit`, {
          method: 'POST',
          headers: headersA,
          body: JSON.stringify({ answers: wrongAnswersA1 }),
        });
        assert.equal(subA1.status, 200);
        const subA1Body = await subA1.json();
        assert.equal(subA1Body.data.evaluation.percentage, 0);
        assert.equal(subA1Body.data.evaluation.isPrepared, false);
        assert.equal(subA1Body.data.evaluation.explanationStatus, 'FALLBACK');

        // 3. Student A starts Attempt 2 -> avoids Attempt 1 prompts (picks remaining 4 unseen questions!)
        const startA2 = await origFetch(`${baseUrl}/student/start`, {
          method: 'POST',
          headers: headersA,
          body: JSON.stringify({ courseId: String(pubCourse._id), retake: true }),
        });
        assert.equal(startA2.status, 201);
        const a2Data = (await startA2.json()).data;
        const a1Prompts = new Set(a1Data.questions.map((q) => q.prompt));
        assert.equal(
          a2Data.questions.every((q) => !a1Prompts.has(q.prompt)),
          true,
          'Attempt 2 must avoid previously answered questions when unseen verified pool questions exist'
        );

        // 4. While Attempt 2 is IN_PROGRESS on Snapshot v1, Admin edits DRAFT_AUTO question & publishes Snapshot v2
        await AiAssessmentQuestion.updateOne(
          { _id: draftDoc._id },
          { $set: { prompt: 'Updated draft text while student attempt is active' } }
        );
        await AiAssessmentBlueprintSnapshot.updateOne({ _id: snapV1._id }, { $set: { publicationStatus: 'SUPERSEDED', isLatestApproved: false } });
        await AiAssessmentBlueprintSnapshot.create({
          course: pubCourse._id,
          blueprintId: blueprint._id,
          version: 2,
          isLatestApproved: true,
          publicationStatus: 'ACTIVE',
          profileSnapshot: snapV1.profileSnapshot,
          blueprintSnapshot: { ...snapV1.blueprintSnapshot, assessmentTopic: 'TT&C v2 Updated' },
          approvedQuestions: snapV1.approvedQuestions,
          approvedQuestionIds: snapV1.approvedQuestionIds,
          approvedByAdminId: adminId,
          approvedAt: new Date(),
        });

        // Existing IN_PROGRESS Attempt 2 remains intact and submittable cleanly against Snapshot v1!
        const getA2 = await origFetch(`${baseUrl}/student/attempts/${a2Data.attemptId}`, { headers: headersA });
        assert.equal(getA2.status, 200);
        const getA2Body = await getA2.json();
        assert.equal(getA2Body.data.questions.length, 5);
        assert.equal(getA2Body.data.questions.map((q) => q.prompt).every((p) => !p.includes('Updated draft text')), true);

        const rightAnswersA2 = a2Data.questions.map((q) => {
          const okIdx = q.options.findIndex((o) => o.startsWith('Correct'));
          return { questionId: q.questionId, selectedIndex: okIdx >= 0 ? okIdx : 0 };
        });
        const subA2 = await origFetch(`${baseUrl}/student/attempts/${a2Data.attemptId}/submit`, {
          method: 'POST',
          headers: headersA,
          body: JSON.stringify({ answers: rightAnswersA2 }),
        });
        assert.equal(subA2.status, 200);
        assert.equal((await subA2.json()).data.evaluation.percentage, 100);

        // History preserves both attempts & Snapshot v1 version
        const histRes = await origFetch(`${baseUrl}/student/history?courseId=${pubCourse._id}`, { headers: headersA });
        assert.equal(histRes.status, 200);
        const histItems = (await histRes.json()).data;
        assert.equal(histItems.length, 2);
        assert.equal(histItems.every((h) => h.blueprintVersion === 1), true);
      } finally {
        if (server) {
          await new Promise((resolve) => server.close(resolve));
        }
        globalThis.fetch = origFetch;
        for (const c of [unpubCourse, pubCourse]) {
          if (c?._id) {
            await AiAssessmentAttempt.deleteMany({ course: c._id });
            await AiAssessmentBlueprintSnapshot.deleteMany({ course: c._id });
            await AiAssessmentQuestion.deleteMany({ course: c._id });
            await AiAssessmentBlueprint.deleteMany({ course: c._id });
            await CourseCompetencyProfile.deleteMany({ course: c._id });
            await Course.deleteOne({ _id: c._id });
          }
        }
      }
    });
  });

  describe('Per-Attempt Generation Engine (Stage 2)', () => {
    it('buildExactAttemptSlotPlan matches exact competency, difficulty, and type totals with seed variation', () => {
      const { buildExactAttemptSlotPlan } = require('../src/modules/aiAssessment/services/questionGenService');
      const profile = {
        requiredCompetencies: [
          { key: 'orbit_basics', name: 'Orbital Basics', weight: 1 },
          { key: 'power_budget', name: 'Power Budget', weight: 1 },
        ],
        topicConfigs: [
          {
            topicName: 'Orbital Mechanics',
            learningObjectives: ['Explain Keplerian orbits'],
            competencyKeys: ['orbit_basics'],
          },
          {
            topicName: 'Electrical Power',
            learningObjectives: ['Compute solar array power'],
            competencyKeys: ['power_budget'],
          },
        ],
      };
      const blueprint = {
        questionCount: 6,
        subtopics: ['LEO', 'EPS'],
        typeDistribution: { mcq: 3, multiSelect: 2, trueFalse: 1, shortAnswer: 0 },
        difficultyDistribution: { easy: 3, medium: 2, hard: 1 },
        competencyDistribution: [
          { competencyKey: 'orbit_basics', count: 3 },
          { competencyKey: 'power_budget', count: 3 },
        ],
      };

      const plan1 = buildExactAttemptSlotPlan({ profile, blueprint, seed: 101 });
      const plan2 = buildExactAttemptSlotPlan({ profile, blueprint, seed: 202 });
      assert.equal(plan1.slots.length, 6);
      assert.equal(plan2.slots.length, 6);

      const countBy = (arr, fn) =>
        arr.reduce((acc, x) => {
          const k = fn(x);
          acc[k] = (acc[k] || 0) + 1;
          return acc;
        }, {});

      assert.deepEqual(countBy(plan1.slots, (s) => s.difficulty), { Easy: 3, Medium: 2, Hard: 1 });
      assert.deepEqual(countBy(plan1.slots, (s) => s.type), { MCQ: 3, MULTI_SELECT: 2, TRUE_FALSE: 1 });
      assert.deepEqual(countBy(plan1.slots, (s) => s.competencyKey), { orbit_basics: 3, power_budget: 3 });

      const sig1 = plan1.slots.map((s) => `${s.competencyKey}:${s.difficulty}:${s.type}`).join('|');
      const sig2 = plan2.slots.map((s) => `${s.competencyKey}:${s.difficulty}:${s.type}`).join('|');
      assert.notEqual(sig1, sig2, 'Distinct seeds should produce distinct slot pairings');
    });

    it('generateQuestionSetForAttempt creates distinct sets, retries only missing slots, and blocks duplicates', async () => {
      const { generateQuestionSetForAttempt } = require('../src/modules/aiAssessment/services/questionGenService');
      const course = { _id: new mongoose.Types.ObjectId(), title: 'Attitude Determination & Control' };
      const profile = {
        requiredCompetencies: [
          { key: 'adcs_sensors', name: 'ADCS Sensors', weight: 1 },
          { key: 'adcs_actuators', name: 'ADCS Actuators', weight: 1 },
        ],
        topicConfigs: [
          {
            topicName: 'Attitude Sensors',
            learningObjectives: ['Compare star trackers and sun sensors'],
            competencyKeys: ['adcs_sensors'],
          },
          {
            topicName: 'Reaction Wheels',
            learningObjectives: ['Explain momentum exchange in reaction wheels'],
            competencyKeys: ['adcs_actuators'],
          },
        ],
      };
      const blueprint = {
        _id: new mongoose.Types.ObjectId(),
        assessmentTopic: 'ADCS Fundamentals',
        questionCount: 4,
        typeDistribution: { mcq: 2, multiSelect: 1, trueFalse: 1, shortAnswer: 0 },
        difficultyDistribution: { easy: 2, medium: 1, hard: 1 },
        competencyDistribution: [
          { competencyKey: 'adcs_sensors', count: 2 },
          { competencyKey: 'adcs_actuators', count: 2 },
        ],
      };

      const seenSeeds = [];
      let callSeq = 0;
      const makeMockLlm = (variantTag) => async ({ userPrompt, seed, maxRetries }) => {
        seenSeeds.push(seed);
        assert.equal(maxRetries, 1);
        const match = userPrompt.match(/<requested_slots_json>\s*([\s\S]*?)\s*<\/requested_slots_json>/);
        const slots = JSON.parse(match[1]);
        callSeq += 1;

        const questions = slots.map((s, idx) => {
          // On very first call of variantTag==='A', return 1 invalid duplicate/short prompt for last slot so missing-slot retry runs
          if (variantTag === 'A' && callSeq === 1 && idx === slots.length - 1) {
            return {
              type: s.type,
              competencyKey: s.competencyKey,
              topic: s.topic,
              learningObjective: s.learningObjective,
              difficulty: s.difficulty,
              prompt: 'Too short?',
              options: ['A', 'B', 'C', 'D'],
              correctOptionIndex: 0,
              explanation: 'Short',
            };
          }
          const uid = `${variantTag}-${callSeq}-${idx}-${seed}`;
          const scenarioStems = [
            `During sunlit nadir pointing at 550 km altitude, how does gyroscope drift calibration interact with optical measurements (${uid})?`,
            `When a thruster desaturation maneuver fires during eclipse transition, which torque imbalance limits continuous attitude lock (${uid})?`,
            `Under rapid thermal cycling across terminator crossings, why must magnetometer readings be compensated against solar array currents (${uid})?`,
            `If one redundant spinning rotor stalls mid-pass, what control law adjustment preserves three-axis pointing stability (${uid})?`,
            `While tracking a polar Earth observation target, which sensor noise threshold governs autonomous slew completion (${uid})?`,
            `During initial detumbling right after launch vehicle separation, how do magnetic torquer coils reduce residual body rates (${uid})?`,
            `In a geostationary transfer orbit apogee burn, what Euler kinematic singularity impacts quaternion feedback loops (${uid})?`,
            `When bright planetary albedo enters the coarse Earth sensor field of view, which filtering step stabilizes pitch estimates (${uid})?`,
            `During momentum wheel zero-crossing friction events, what deadband compensation minimizes fine-pointing jitter (${uid})?`,
            `While executing a gravity-gradient passive capture maneuver, which inertia ratio stabilizes yaw orientation (${uid})?`,
            `When thruster valve response lags during pulsing mode, what limit-cycle amplitude grows inside the deadband (${uid})?`,
            `Under solar radiation pressure torque on asymmetric CubeSat deployables, how much secular angular momentum accumulates per orbit (${uid})?`,
            `During horizon crossing with an infrared bolometer array, what atmospheric radiance gradient shifts roll bias (${uid})?`,
            `If telemetry downlink interrupts star tracker centroiding packets, how does Kalman propagation bound attitude covariance (${uid})?`,
          ];
          const stem = scenarioStems[(callSeq * 2 + idx) % scenarioStems.length];
          if (s.type === 'TRUE_FALSE') {
            return {
              type: 'TRUE_FALSE',
              competencyKey: s.competencyKey,
              topic: s.topic,
              learningObjective: s.learningObjective,
              difficulty: s.difficulty,
              prompt: `True or false for ${s.topic}: ${stem}`,
              options: ['True', 'False'],
              correctBoolean: true,
              explanation: `Technical justification for true/false scenario ${uid} regarding angular momentum conservation.`,
            };
          }
          if (s.type === 'MULTI_SELECT') {
            return {
              type: 'MULTI_SELECT',
              competencyKey: s.competencyKey,
              topic: s.topic,
              learningObjective: s.learningObjective,
              difficulty: s.difficulty,
              prompt: `Select all valid statements for ${s.topic}: ${stem}`,
              options: [
                `Valid characteristic alpha ${uid}`,
                `Valid characteristic beta ${uid}`,
                `Incorrect distractor gamma ${uid}`,
                `Incorrect distractor delta ${uid}`,
              ],
              correctOptionIndices: [0, 1],
              explanation: `Alpha and beta hold true for ${s.topic} while gamma and delta contradict sensor physics.`,
            };
          }
          return {
            type: 'MCQ',
            competencyKey: s.competencyKey,
            topic: s.topic,
            learningObjective: s.learningObjective,
            difficulty: s.difficulty,
            prompt: `Identify the best choice for ${s.competencyName}: ${stem}`,
            options: [
              `Correct physical answer ${uid}`,
              `Plausible distractor X ${uid}`,
              `Plausible distractor Y ${uid}`,
              `Plausible distractor Z ${uid}`,
            ],
            correctOptionIndex: 0,
            explanation: `The correct answer follows directly from ${s.learningObjective} in context ${uid}.`,
          };
        });

        return {
          data: questions,
          metadata: {
            provider: 'ollama',
            model: 'qwen2.5:3b',
            promptVersion: 'v3.0.0-attempt-qwen',
            latencyMs: 12,
            tokenUsage: { promptTokens: 100, outputTokens: 80, totalTokens: 180 },
          },
        };
      };

      const resA = await generateQuestionSetForAttempt({
        studentId: new mongoose.Types.ObjectId(),
        course,
        profile,
        blueprint,
        attemptSeed: 11111,
        previousPrompts: [],
        batchSize: 2,
        llmCall: makeMockLlm('A'),
      });
      const resB = await generateQuestionSetForAttempt({
        studentId: new mongoose.Types.ObjectId(),
        course,
        profile,
        blueprint,
        attemptSeed: 22222,
        previousPrompts: resA.questions.map((q) => q.prompt),
        batchSize: 2,
        llmCall: makeMockLlm('B'),
      });

      assert.equal(resA.questions.length, 4);
      assert.equal(resB.questions.length, 4);
      assert.ok(resA.stats.rejectedCount >= 1, 'Invalid slot question should be rejected and retried');
      assert.notEqual(resA.questionSetSignature, resB.questionSetSignature);
      assert.ok(seenSeeds.every((s) => Number.isInteger(s) && s > 0));
    });

    it('generateQuestionSetForAttempt enforces bounded retries, timeout, and cancellation', async () => {
      const { generateQuestionSetForAttempt } = require('../src/modules/aiAssessment/services/questionGenService');
      const { AiProviderError } = require('../src/modules/aiAssessment/services/llmProviderService');
      const course = { _id: new mongoose.Types.ObjectId(), title: 'Thermal Control' };
      const profile = {
        requiredCompetencies: [{ key: 'thermal_rad', name: 'Thermal Radiation', weight: 1 }],
        topicConfigs: [{ topicName: 'MLI & Radiators', learningObjectives: ['Analyze radiative heat rejection'], competencyKeys: ['thermal_rad'] }],
      };
      const blueprint = {
        _id: new mongoose.Types.ObjectId(),
        questionCount: 5,
        typeDistribution: { mcq: 5, multiSelect: 0, trueFalse: 0, shortAnswer: 0 },
        difficultyDistribution: { easy: 3, medium: 2, hard: 0 },
      };

      // 1. Duplicate-only LLM stops at bounded consecutiveZeroBatches limit (never infinite)
      let calls = 0;
      await assert.rejects(
        () =>
          generateQuestionSetForAttempt({
            course,
            profile,
            blueprint,
            attemptSeed: 333,
            previousPrompts: ['Repeated identical radiative thermal prompt for bounded retry check.'],
            batchSize: 2,
            llmCall: async () => {
              calls += 1;
              return {
                data: [
                  {
                    type: 'MCQ',
                    competencyKey: 'thermal_rad',
                    topic: 'MLI & Radiators',
                    learningObjective: 'Analyze radiative heat rejection',
                    difficulty: 'Easy',
                    prompt: 'Repeated identical radiative thermal prompt for bounded retry check.',
                    options: ['A1', 'B1', 'C1', 'D1'],
                    correctOptionIndex: 0,
                    explanation: 'Valid length explanation text here.',
                  },
                ],
                metadata: { provider: 'ollama', model: 'qwen2.5:3b', promptVersion: 'v3.0.0-attempt-qwen', latencyMs: 5 },
              };
            },
          }),
        (err) => err.code === 'ATTEMPT_GENERATION_INCOMPLETE'
      );
      assert.equal(calls, 3, 'Should halt after 3 consecutive zero-accepted duplicate batches');

      // 2. Cancellation aborts queued/in-flight generation cleanly
      const cancelController = new AbortController();
      cancelController.abort('USER_CANCELLED');
      await assert.rejects(
        () =>
          generateQuestionSetForAttempt({
            course,
            profile,
            blueprint,
            attemptSeed: 444,
            previousPrompts: [],
            signal: cancelController.signal,
            llmCall: async () => {
              throw new Error('Should not invoke LLM after abort signal');
            },
          }),
        (err) => err instanceof AiProviderError && err.code === 'AI_GENERATION_CANCELLED'
      );
    });
  });

  describe('Async Student Generation API (Stage 3)', () => {
    it('supports PER_ATTEMPT eligibility, idempotent double-click Start (202), job polling, cancellation, failure retry, and zero key/Ollama leakage', async () => {
      const Course = require('../src/modules/student/models/Course');
      const studentCtrl = require('../src/modules/aiAssessment/controllers/studentAiAssessmentController');
      const { validate } = require('../src/modules/student/middleware/validate');
      const {
        courseIdParamValidator,
        jobIdParamValidator,
        startAssessmentValidator,
        attemptIdParamValidator,
        submitAssessmentValidator,
      } = require('../src/modules/aiAssessment/validators/aiAssessmentValidators');

      await AiAssessmentAttempt.ensureActiveAttemptUniqueIndex();
      await AiGenerationJob.createIndexes();

      const origFetch = globalThis.fetch;
      const studentAId = new mongoose.Types.ObjectId();
      const studentBId = new mongoose.Types.ObjectId();
      let perAttemptCourse = null;
      let server = null;

      try {
        const ts = Date.now();
        perAttemptCourse = await Course.create({
          title: `Per Attempt Async Course ${ts}`,
          slug: `per-attempt-async-course-${ts}`,
          description: 'Async per-attempt readiness evaluation test course.',
          category: 'Space Technologies',
          division: 'UNIVERSITY',
          level: 'Core Skills',
          levelTier: 2,
          isActive: true,
          published: true,
          status: 'Open',
          price: 1200,
          currency: 'EGP',
          duration: 5,
          durationUnit: 'Days',
        });

        await CourseCompetencyProfile.create({
          course: perAttemptCourse._id,
          levelTier: 2,
          category: perAttemptCourse.category,
          division: perAttemptCourse.division,
          requiredCompetencies: [
            { key: 'prop_delta_v', name: 'Rocket Equation & Delta-V', description: 'Tsiolkovsky impulse', weight: 1, minimumMastery: 60 },
            { key: 'prop_isp', name: 'Specific Impulse', description: 'Exhaust velocity basics', weight: 1, minimumMastery: 60 },
          ],
          learningObjectives: [
            'Apply rocket equation scaling conceptually.',
            'Compare specific impulse across propulsion regimes.',
          ],
          topicsCovered: ['Orbital Maneuvers', 'Propulsion Efficiency'],
          topicConfigs: [
            {
              topicName: 'Orbital Maneuvers',
              learningObjectives: ['Apply rocket equation scaling conceptually.'],
              competencyKeys: ['prop_delta_v'],
            },
            {
              topicName: 'Propulsion Efficiency',
              learningObjectives: ['Compare specific impulse across propulsion regimes.'],
              competencyKeys: ['prop_isp'],
            },
          ],
          blueprintStatus: 'ADMIN_VERIFIED',
          approvalChecklist: {
            competenciesReviewed: true,
            learningObjectivesReviewed: true,
            questionBlueprintReviewed: true,
            prerequisitesReviewed: true,
          },
          approvedByAdminId: new mongoose.Types.ObjectId(),
          approvedAt: new Date(),
        });

        const bpDoc = await AiAssessmentBlueprint.create({
          course: perAttemptCourse._id,
          competencyProfile: (await CourseCompetencyProfile.findOne({ course: perAttemptCourse._id }))._id,
          version: 1,
          assessmentTopic: 'Spacecraft Propulsion Fundamentals',
          subtopics: ['Delta-V', 'ISP'],
          questionCount: 5,
          timeLimitMinutes: 15,
          passingThreshold: 70,
          typeDistribution: { mcq: 5, multiSelect: 0, trueFalse: 0, shortAnswer: 0 },
          difficultyDistribution: { easy: 3, medium: 2, hard: 0 },
          isActive: true,
        });

        // Published PER_ATTEMPT snapshot with empty approvedQuestions (NO shared pool!)
        await AiAssessmentBlueprintSnapshot.create({
          course: perAttemptCourse._id,
          blueprintId: bpDoc._id,
          version: 1,
          isLatestApproved: true,
          publicationStatus: 'ACTIVE',
          generationMode: 'PER_ATTEMPT',
          profileSnapshot: {
            requiredCompetencies: [
              { key: 'prop_delta_v', name: 'Rocket Equation & Delta-V', weight: 1, minimumMastery: 60 },
              { key: 'prop_isp', name: 'Specific Impulse', weight: 1, minimumMastery: 60 },
            ],
            learningObjectives: [
              'Apply rocket equation scaling conceptually.',
              'Compare specific impulse across propulsion regimes.',
            ],
            topicsCovered: ['Orbital Maneuvers', 'Propulsion Efficiency'],
            topicConfigs: [
              {
                topicName: 'Orbital Maneuvers',
                learningObjectives: ['Apply rocket equation scaling conceptually.'],
                competencyKeys: ['prop_delta_v'],
              },
              {
                topicName: 'Propulsion Efficiency',
                learningObjectives: ['Compare specific impulse across propulsion regimes.'],
                competencyKeys: ['prop_isp'],
              },
            ],
            prerequisiteCourses: [],
          },
          blueprintSnapshot: {
            assessmentTopic: 'Spacecraft Propulsion Fundamentals',
            subtopics: ['Delta-V', 'ISP'],
            questionCount: 5,
            timeLimitMinutes: 15,
            typeDistribution: { mcq: 5, multiSelect: 0, trueFalse: 0, shortAnswer: 0 },
            difficultyDistribution: { easy: 3, medium: 2, hard: 0 },
            competencyDistribution: [
              { competencyKey: 'prop_delta_v', count: 3 },
              { competencyKey: 'prop_isp', count: 2 },
            ],
            passingThreshold: 70,
            readinessBands: { stronglyPreparedMin: 85, preparedMin: 70, needsImprovementMin: 50 },
          },
          approvedQuestions: [],
          approvedQuestionIds: [],
          approvedByAdminId: new mongoose.Types.ObjectId(),
          approvedAt: new Date(),
        });

        let ollamaDelayMs = 60;
        let forceOllamaError = false;
        let stemIdx = 0;
        const propStems = [
          'How does staging drop dry mass overhead across multi-burn LEO insertion trajectories?',
          'Why does raising exhaust gas temperature lower molecular weight benefits chemical nozzles?',
          'During deep-space spiral orbit transfers, how do ion thrusters trade thrust magnitude for mass efficiency?',
          'When propellant tank pressure drops late in blowdown operation, how does mixture ratio shift thrust stability?',
          'Compared to monopropellant hydrazine thrusters, why do Hall-effect thrusters operate at orders-of-magnitude higher exhaust velocity?',
          'When sizing propellant margins for inclination plane changes, why does velocity increment scale steeply with angle?',
          'During bipropellant regenerative cooling, how does fuel channel flow protect combustion chamber walls?',
          'Why does high expansion-ratio bell geometry optimize vacuum specific impulse over sea-level ambient pressure?',
          'In cold-gas attitude reaction control systems, why is nitrogen chosen despite modest vacuum specific impulse?',
          'During electric orbit raising through Van Allen belts, why must radiation exposure duration constrain power selection?',
        ];

        globalThis.fetch = async (url, opts) => {
          if (!String(url).includes('11434')) {
            return origFetch(url, opts);
          }
          if (String(url).endsWith('/api/tags')) {
            return { ok: true, json: async () => ({ models: [{ name: 'qwen2.5:3b' }] }) };
          }
          if (forceOllamaError) {
            throw new Error('Simulated local AI downtime');
          }
          await new Promise((resolve, reject) => {
            const t = setTimeout(resolve, ollamaDelayMs);
            if (opts?.signal) {
              opts.signal.addEventListener(
                'abort',
                () => {
                  clearTimeout(t);
                  const e = new Error('Aborted');
                  e.name = 'AbortError';
                  reject(e);
                },
                { once: true }
              );
            }
          });
          const bodyObj = JSON.parse(opts.body);
          const userPrompt = bodyObj.messages?.[1]?.content || '';
          const match = userPrompt.match(/<requested_slots_json>\s*([\s\S]*?)\s*<\/requested_slots_json>/);
          const slots = JSON.parse(match[1]);
          const outQs = slots.map((s) => {
            stemIdx += 1;
            const stem = propStems[stemIdx % propStems.length];
            return {
              type: 'MCQ',
              competencyKey: s.competencyKey,
              topic: s.topic,
              learningObjective: s.learningObjective,
              difficulty: s.difficulty,
              prompt: `Scenario ${stemIdx}: ${stem}`,
              options: [
                `Correct propulsion option ${stemIdx}`,
                `Distractor alpha ${stemIdx}`,
                `Distractor beta ${stemIdx}`,
                `Distractor gamma ${stemIdx}`,
              ],
              correctOptionIndex: 0,
              explanation: `Propulsion analysis ${stemIdx} aligns with ${s.learningObjective}.`,
            };
          });
          return {
            ok: true,
            json: async () => ({ message: { content: JSON.stringify({ questions: outQs }) } }),
          };
        };

        const testApp = express();
        testApp.use(express.json());
        testApp.use((req, _res, next) => {
          const sid = req.headers['x-test-student'] || String(studentAId);
          req.user = { _id: new mongoose.Types.ObjectId(sid), role: 'student' };
          next();
        });
        testApp.get('/student/eligible-courses', studentCtrl.listEligibleCourses);
        testApp.get('/student/courses/:courseId/blueprint', validate(courseIdParamValidator), studentCtrl.getCourseBlueprint);
        testApp.post('/student/start', validate(startAssessmentValidator), studentCtrl.startAssessment);
        testApp.get('/student/jobs/:jobId', validate(jobIdParamValidator), studentCtrl.getGenerationJobStatus);
        testApp.post('/student/jobs/:jobId/cancel', validate(jobIdParamValidator), studentCtrl.cancelGenerationJob);
        testApp.get('/student/attempts/:attemptId', validate(attemptIdParamValidator), studentCtrl.getAttempt);
        testApp.post('/student/attempts/:attemptId/submit', validate(submitAssessmentValidator), studentCtrl.submitAssessment);

        server = http.createServer(testApp);
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        const baseUrl = `http://127.0.0.1:${server.address().port}`;
        const hdrA = { 'Content-Type': 'application/json', 'x-test-student': String(studentAId) };
        const hdrB = { 'Content-Type': 'application/json', 'x-test-student': String(studentBId) };

        // 1. Eligible courses includes PER_ATTEMPT course with 0 AiAssessmentQuestion docs
        const eligRes = await origFetch(`${baseUrl}/student/eligible-courses`, { headers: hdrA });
        assert.equal(eligRes.status, 200);
        const eligItems = (await eligRes.json()).data;
        assert.ok(eligItems.some((c) => String(c.courseId) === String(perAttemptCourse._id)));

        // 2. Concurrent double-click Start returns identical 202 jobId without duplicate jobs
        const [start1, start2] = await Promise.all([
          origFetch(`${baseUrl}/student/start`, {
            method: 'POST',
            headers: hdrA,
            body: JSON.stringify({ courseId: String(perAttemptCourse._id), retake: false }),
          }),
          origFetch(`${baseUrl}/student/start`, {
            method: 'POST',
            headers: hdrA,
            body: JSON.stringify({ courseId: String(perAttemptCourse._id), retake: false }),
          }),
        ]);
        assert.equal(start1.status, 202);
        assert.equal(start2.status, 202);
        const body1 = await start1.json();
        const body2 = await start2.json();
        assert.equal(body1.data.status, 'GENERATING');
        assert.equal(body1.data.jobId, body2.data.jobId, 'Double-click must return identical jobId');
        const activeJobsCount = await AiGenerationJob.countDocuments({
          student: studentAId,
          course: perAttemptCourse._id,
          trigger: 'STUDENT_ATTEMPT',
        });
        assert.equal(activeJobsCount, 1);

        // Ownership isolation: Student B cannot inspect or cancel Student A's job
        const crossPoll = await origFetch(`${baseUrl}/student/jobs/${body1.data.jobId}`, { headers: hdrB });
        assert.equal(crossPoll.status, 404);

        // 3. Poll job until READY -> fetch attempt cleanly (zero answer keys & zero Ollama leakage)
        let finalJobPayload = null;
        for (let t = 0; t < 40; t += 1) {
          const jRes = await origFetch(`${baseUrl}/student/jobs/${body1.data.jobId}`, { headers: hdrA });
          assert.equal(jRes.status, 200);
          const jJson = await jRes.json();
          const rawText = JSON.stringify(jJson).toLowerCase();
          assert.doesNotMatch(rawText, /ollama|qwen|11434|correctoption/);
          finalJobPayload = jJson.data;
          if (finalJobPayload.status === 'READY' || finalJobPayload.status === 'FAILED') break;
          await new Promise((r) => setTimeout(r, 40));
        }
        assert.equal(finalJobPayload.status, 'READY');
        assert.ok(finalJobPayload.attemptId);

        const attRes = await origFetch(`${baseUrl}/student/attempts/${finalJobPayload.attemptId}`, { headers: hdrA });
        assert.equal(attRes.status, 200);
        const attBody = await attRes.json();
        assert.equal(attBody.data.questions.length, 5);
        assert.equal('correctOptionIndex' in attBody.data.questions[0], false);

        // 4. Student B cancels an active job mid-generation cleanly
        ollamaDelayMs = 250;
        const startB = await origFetch(`${baseUrl}/student/start`, {
          method: 'POST',
          headers: hdrB,
          body: JSON.stringify({ courseId: String(perAttemptCourse._id), retake: false }),
        });
        assert.equal(startB.status, 202);
        const bJobId = (await startB.json()).data.jobId;
        const cancelB = await origFetch(`${baseUrl}/student/jobs/${bJobId}/cancel`, {
          method: 'POST',
          headers: hdrB,
        });
        assert.equal(cancelB.status, 200);
        assert.equal((await cancelB.json()).data.status, 'CANCELLED');

        // 5. Failed Ollama job -> FAILED status with neutral student message + safe retry afterwards
        ollamaDelayMs = 15;
        forceOllamaError = true;
        const failStart = await origFetch(`${baseUrl}/student/start`, {
          method: 'POST',
          headers: hdrB,
          body: JSON.stringify({ courseId: String(perAttemptCourse._id), retake: false }),
        });
        assert.equal(failStart.status, 202);
        const failJobId = (await failStart.json()).data.jobId;
        let failJobData = null;
        for (let t = 0; t < 40; t += 1) {
          const p = await origFetch(`${baseUrl}/student/jobs/${failJobId}`, { headers: hdrB });
          failJobData = (await p.json()).data;
          if (failJobData.status === 'FAILED' || failJobData.status === 'READY') break;
          await new Promise((r) => setTimeout(r, 30));
        }
        assert.equal(failJobData.status, 'FAILED');
        assert.equal(failJobData.canRetry, true);
        assert.doesNotMatch(JSON.stringify(failJobData).toLowerCase(), /ollama|qwen|11434/);

        // Retry succeeds cleanly once provider recovers!
        forceOllamaError = false;
        const retryStart = await origFetch(`${baseUrl}/student/start`, {
          method: 'POST',
          headers: hdrB,
          body: JSON.stringify({ courseId: String(perAttemptCourse._id), retake: false }),
        });
        assert.equal(retryStart.status, 202);
        const retryJobId = (await retryStart.json()).data.jobId;
        assert.notEqual(retryJobId, failJobId);
        let retryData = null;
        for (let t = 0; t < 40; t += 1) {
          const p = await origFetch(`${baseUrl}/student/jobs/${retryJobId}`, { headers: hdrB });
          retryData = (await p.json()).data;
          if (retryData.status === 'READY' || retryData.status === 'FAILED') break;
          await new Promise((r) => setTimeout(r, 40));
        }
        assert.equal(retryData.status, 'READY');
        assert.ok(retryData.attemptId);
      } finally {
        if (server) {
          await new Promise((resolve) => server.close(resolve));
        }
        globalThis.fetch = origFetch;
        if (perAttemptCourse?._id) {
          await AiGenerationJob.deleteMany({ course: perAttemptCourse._id });
          await AiAssessmentAttempt.deleteMany({ course: perAttemptCourse._id });
          await AiAssessmentBlueprintSnapshot.deleteMany({ course: perAttemptCourse._id });
          await AiAssessmentBlueprint.deleteMany({ course: perAttemptCourse._id });
          await CourseCompetencyProfile.deleteMany({ course: perAttemptCourse._id });
          await Course.deleteOne({ _id: perAttemptCourse._id });
        }
      }
    });
  });

  describe('Admin PER_ATTEMPT Publishing, Versioning & Monitoring (Stage 4)', () => {
    it('publishes PER_ATTEMPT config without a pre-generated pool, bumps versions, and exposes generation monitoring', async () => {
      const Course = require('../src/modules/student/models/Course');
      const adminCtrl = require('../src/modules/aiAssessment/controllers/adminAiAssessmentController');
      const { validate } = require('../src/modules/student/middleware/validate');
      const {
        courseIdParamValidator,
        adminDraftBlueprintValidator,
        adminPublishBlueprintValidator,
      } = require('../src/modules/aiAssessment/validators/aiAssessmentValidators');

      let testCourse = null;
      let server = null;
      const adminId = new mongoose.Types.ObjectId();

      try {
        const ts = Date.now();
        testCourse = await Course.create({
          title: `Stage4 PerAttempt Course ${ts}`,
          slug: `stage4-per-attempt-course-${ts}`,
          description: 'Testing direct PER_ATTEMPT admin publishing without shared pool.',
          category: 'Space Technologies',
          division: 'UNIVERSITY',
          level: 'Core Skills',
          levelTier: 2,
          isActive: true,
          published: true,
          status: 'Open',
          price: 900,
          currency: 'EGP',
          duration: 4,
          durationUnit: 'Days',
        });

        const adminApp = express();
        adminApp.use(express.json());
        adminApp.use((req, _res, next) => {
          req.user = { _id: adminId, role: 'SUPER_ADMIN' };
          req.scopeDivision = 'all';
          next();
        });
        adminApp.put('/blueprints/:courseId', validate(adminDraftBlueprintValidator), adminCtrl.upsertDraftBlueprint);
        adminApp.post('/blueprints/:courseId/publish', validate(adminPublishBlueprintValidator), adminCtrl.publishBlueprint);
        adminApp.get('/blueprints/:courseId', validate(courseIdParamValidator), adminCtrl.getBlueprintDetail);

        server = http.createServer(adminApp);
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        const baseUrl = `http://127.0.0.1:${server.address().port}`;
        const hdr = { 'Content-Type': 'application/json' };

        // 1. Admin configures assessment ONCE
        const putRes = await fetch(`${baseUrl}/blueprints/${testCourse._id}`, {
          method: 'PUT',
          headers: hdr,
          body: JSON.stringify({
            profile: {
              requiredCompetencies: [
                { key: 'orbit_nav', name: 'Orbit Navigation', weight: 1, minimumMastery: 60 },
              ],
              topicConfigs: [
                {
                  topicName: 'Two-Body Orbits',
                  learningObjectives: ['Explain eccentricity and orbital energy conservation'],
                  competencyKeys: ['orbit_nav'],
                },
              ],
            },
            blueprint: {
              assessmentTopic: 'Orbit Navigation Assessment',
              subtopics: ['Eccentricity', 'Vis-Viva'],
              questionCount: 5,
              timeLimitMinutes: 15,
              passingThreshold: 70,
              typeDistribution: { mcq: 5, multiSelect: 0, trueFalse: 0, shortAnswer: 0 },
              difficultyDistribution: { easy: 3, medium: 2, hard: 0 },
              readinessBands: { stronglyPreparedMin: 85, preparedMin: 70, needsImprovementMin: 50 },
            },
          }),
        });
        assert.equal(putRes.status, 200);

        // 2. Publish directly WITHOUT generating any shared AiAssessmentQuestion pool
        const pubRes = await fetch(`${baseUrl}/blueprints/${testCourse._id}/publish`, {
          method: 'POST',
          headers: hdr,
          body: JSON.stringify({ reviewNotes: 'Published v1 in PER_ATTEMPT mode' }),
        });
        assert.equal(pubRes.status, 200);
        const pubBody = await pubRes.json();
        assert.equal(pubBody.data.snapshot.generationMode, 'PER_ATTEMPT');
        assert.equal(pubBody.data.snapshot.publicationStatus, 'ACTIVE');
        assert.equal(pubBody.data.snapshot.version, 1);
        assert.equal(pubBody.data.snapshot.approvedQuestions.length, 0);
        assert.equal(await AiAssessmentQuestion.countDocuments({ course: testCourse._id }), 0);

        // 3. Seed one READY & one FAILED student generation job and verify getBlueprintDetail monitoring & versioning
        const bpDoc = await AiAssessmentBlueprint.findOne({ course: testCourse._id }).lean();
        await AiGenerationJob.create([
          {
            jobId: `s4-ready-${ts}`,
            course: testCourse._id,
            blueprintId: bpDoc._id,
            snapshotVersion: 1,
            student: new mongoose.Types.ObjectId(),
            trigger: 'STUDENT_ATTEMPT',
            generationMode: 'PER_ATTEMPT',
            status: 'READY',
            targetCount: 5,
            acceptedCount: 5,
            durationMs: 4200,
          },
          {
            jobId: `s4-fail-${ts}`,
            course: testCourse._id,
            blueprintId: bpDoc._id,
            snapshotVersion: 1,
            student: new mongoose.Types.ObjectId(),
            trigger: 'STUDENT_ATTEMPT',
            generationMode: 'PER_ATTEMPT',
            status: 'FAILED',
            targetCount: 5,
            acceptedCount: 0,
            lastError: 'Simulated timeout',
          },
        ]);

        // Update draft & publish v2 -> v1 becomes SUPERSEDED, v2 becomes ACTIVE
        await fetch(`${baseUrl}/blueprints/${testCourse._id}`, {
          method: 'PUT',
          headers: hdr,
          body: JSON.stringify({
            blueprint: { questionCount: 6, typeDistribution: { mcq: 6, multiSelect: 0, trueFalse: 0, shortAnswer: 0 }, difficultyDistribution: { easy: 3, medium: 3, hard: 0 } },
          }),
        });
        const pubV2 = await fetch(`${baseUrl}/blueprints/${testCourse._id}/publish`, {
          method: 'POST',
          headers: hdr,
          body: JSON.stringify({}),
        });
        assert.equal(pubV2.status, 200);
        assert.equal((await pubV2.json()).data.snapshot.version, 2);

        const detailRes = await fetch(`${baseUrl}/blueprints/${testCourse._id}`);
        assert.equal(detailRes.status, 200);
        const detailData = (await detailRes.json()).data;
        assert.equal(detailData.latestSnapshot.version, 2);
        assert.equal(detailData.latestSnapshot.generationMode, 'PER_ATTEMPT');
        assert.equal(detailData.snapshotHistory.length, 2);
        assert.equal(detailData.generationMonitoring.stats.totalAttemptJobs, 2);
        assert.equal(detailData.generationMonitoring.stats.readyCount, 1);
        assert.equal(detailData.generationMonitoring.stats.failedCount, 1);
      } finally {
        if (server) {
          await new Promise((resolve) => server.close(resolve));
        }
        if (testCourse?._id) {
          await AiGenerationJob.deleteMany({ course: testCourse._id });
          await AiAssessmentBlueprintSnapshot.deleteMany({ course: testCourse._id });
          await AiAssessmentBlueprint.deleteMany({ course: testCourse._id });
          await CourseCompetencyProfile.deleteMany({ course: testCourse._id });
          await Course.deleteOne({ _id: testCourse._id });
        }
      }
    });
  });

  describe('Scientific Accuracy, Q4-Q10 Regressions, Evaluation & Advisor Consistency', () => {
    const sciProfile = {
      requiredCompetencies: [
        { key: 'intro_engineering_system_concepts', name: 'Introductory Engineering & Satellite System Concepts', minimumMastery: 60 },
        { key: 'basic_dc_circuits_power', name: 'Basic DC Circuits & Electrical Power Fundamentals', minimumMastery: 60 },
        { key: 'intro_orbital_space_physics', name: 'Introductory Orbital & Space Physics Basics', minimumMastery: 60 },
        { key: 'signals_waves_telemetry_basics', name: 'Signals, Waves & Telemetry Basics', minimumMastery: 60 },
      ],
      learningObjectives: [
        'Identify spacecraft bus subsystems and mission payload functions',
        'Calculate DC electrical power using P = V * I and Ohm laws',
        'Distinguish circular and elliptical orbital mechanics and inverse-square gravity',
        'Differentiate RF carrier frequency, wavelength, and telemetry bandwidth requirements',
      ],
      topicsCovered: [
        'Spacecraft Block Diagrams',
        'DC Power Fundamentals',
        'Orbital Physics Basics',
        'Signals & Telemetry',
      ],
    };

    it('Q4-Q10 Regressions: rejects ambiguous Q4, mismatched Q5, Kepler-inverted Q6, incomplete Q8, under-determined Q9, and misconception Q10', () => {
      // Q4: Ambiguous satellite block diagram excluding Mission Payload without scoping to bus-only
      assert.throws(
        () =>
          validateQuestionCandidate(
            {
              type: 'MULTI_SELECT',
              competencyKey: 'intro_engineering_system_concepts',
              topic: 'Spacecraft Block Diagrams',
              learningObjective: 'Identify spacecraft bus subsystems and mission payload functions',
              difficulty: 'Easy',
              prompt: "Which of the following subsystems are typically found in a satellite's block diagram? Select all that apply.",
              options: [
                'Mission Payload (e.g., scientific instruments)',
                'Power Supply Unit (PSU)',
                'Communications System',
                'Thermal Control System',
              ],
              correctOptionIndices: [1, 2, 3],
              explanation:
                'Power Supply Unit (PSU) and Communications System are core support subsystems, while Thermal Control System and Mission Payload are mission-specific.',
            },
            { profile: sciProfile }
          ),
        (err) => err instanceof QuestionPoolError && err.code === 'AMBIGUOUS_QUESTION'
      );

      // Q4 Valid: Unambiguous bus-vs-payload scope with invalid distractor
      const q4Valid = validateQuestionCandidate(
        {
          type: 'MULTI_SELECT',
          competencyKey: 'intro_engineering_system_concepts',
          topic: 'Spacecraft Block Diagrams',
          learningObjective: 'Identify spacecraft bus subsystems and mission payload functions',
          difficulty: 'Easy',
          prompt: 'Which subsystems are included in a complete satellite system block diagram (bus support plus mission payload)?',
          options: [
            'Mission Payload (scientific instruments)',
            'Electrical Power Subsystem (EPS)',
            'Thermal Control System (TCS)',
            'Ground Station Diesel Backup Generator',
          ],
          correctOptionIndices: [0, 1, 2],
          explanation:
            'A complete satellite diagram includes core bus support (EPS and TCS) alongside the mission payload; ground diesel generators stay on Earth.',
        },
        { profile: sciProfile }
      );
      assert.deepEqual(q4Valid.correctOptionIndices, [0, 1, 2]);

      // Q5 Broken: Omitting given voltage "The voltage is 5V", marking wrong 20W, or fragile "options 0 and 1"
      assert.throws(
        () =>
          validateQuestionCandidate(
            {
              type: 'MULTI_SELECT',
              competencyKey: 'basic_dc_circuits_power',
              topic: 'DC Power Fundamentals',
              learningObjective: 'Calculate DC electrical power using P = V * I and Ohm laws',
              difficulty: 'Easy',
              prompt: 'Which of the following statements are true for a 5V power supply providing 2A of current?',
              options: [
                'The voltage is 5V',
                'The current is 2A',
                'The power output is 20W',
                'The power output is 10W',
              ],
              correctOptionIndices: [1, 3],
              explanation:
                'Power equals V * I = 5V * 2A = 10W. Voltage and current are given directly in the prompt.',
            },
            { profile: sciProfile }
          ),
        (err) => err instanceof QuestionPoolError && err.code === 'ANSWER_EXPLANATION_MISMATCH'
      );

      assert.throws(
        () =>
          validateQuestionCandidate(
            {
              type: 'MULTI_SELECT',
              competencyKey: 'basic_dc_circuits_power',
              topic: 'DC Power Fundamentals',
              learningObjective: 'Calculate DC electrical power using P = V * I and Ohm laws',
              difficulty: 'Easy',
              prompt: 'Which statements are true for a 5V power supply providing 2A of current?',
              options: [
                'The voltage is 5V',
                'The current is 2A',
                'The power output is 20W',
                'The power output is 10W',
              ],
              correctOptionIndices: [0, 1, 3],
              explanation: 'By P = V * I = 5V * 2A = 10W, options 0 and 1 are given and 10W is true.',
            },
            { profile: sciProfile }
          ),
        (err) => err instanceof QuestionPoolError && err.code === 'ANSWER_EXPLANATION_MISMATCH'
      );

      const q5Valid = validateQuestionCandidate(
        {
          type: 'MULTI_SELECT',
          competencyKey: 'basic_dc_circuits_power',
          topic: 'DC Power Fundamentals',
          learningObjective: 'Calculate DC electrical power using P = V * I and Ohm laws',
          difficulty: 'Easy',
          prompt: 'Which statements are true for a 5V supply providing 2A of current?',
          options: [
            'The voltage is 5V',
            'The current is 2A',
            'The power output is 20W',
            'The power output is 10W',
          ],
          correctOptionIndices: [0, 1, 3],
          explanation:
            'Using P = V * I, a 5V supply at 2A delivers 10W (not 20W), so voltage 5V, current 2A, and power output 10W are all true.',
        },
        { profile: sciProfile }
      );
      assert.deepEqual(q5Valid.correctOptionIndices, [0, 1, 3]);

      // Q6 Broken: Kepler 2nd law inversion & explanation mismatch
      assert.throws(
        () =>
          validateQuestionCandidate(
            {
              type: 'MCQ',
              competencyKey: 'intro_orbital_space_physics',
              topic: 'Orbital Physics Basics',
              learningObjective: 'Distinguish circular and elliptical orbital mechanics and inverse-square gravity',
              difficulty: 'Easy',
              prompt: 'Which scenario correctly illustrates the difference between a circular and elliptical orbit around Earth?',
              options: [
                'A satellite in an elliptical orbit always maintains identical speed everywhere.',
                'A satellite in an elliptical orbit spends more time closer to Earth than at the farthest point.',
                'A satellite in a circular orbit has constant speed and altitude.',
                'A satellite in a circular orbit experiences varying gravitational pull along its path.',
              ],
              correctOptionIndex: 1,
              explanation:
                'An elliptical orbit changes speed while an ideal circular orbit maintains constant speed and altitude.',
            },
            { profile: sciProfile }
          ),
        (err) => err instanceof QuestionPoolError && err.code === 'SCIENTIFIC_VALIDATION_FAILED'
      );

      // Q8 Broken: Incomplete True/False open prompt & "other options" text
      assert.throws(
        () =>
          validateQuestionCandidate(
            {
              type: 'TRUE_FALSE',
              competencyKey: 'basic_dc_circuits_power',
              topic: 'DC Power Fundamentals',
              learningObjective: 'Calculate DC electrical power using P = V * I and Ohm laws',
              difficulty: 'Easy',
              prompt: 'Which of the following statements is true for a 12 Volts (V) power supply providing 3 Amperes (A) of current?',
              options: ['True', 'False'],
              correctBoolean: true,
              explanation: 'Using P = V * I = 36W; the other options mix up electrical units.',
            },
            { profile: sciProfile }
          ),
        (err) => err instanceof QuestionPoolError && err.code === 'INCOMPLETE_TRUE_FALSE'
      );

      // Q8 Valid: Complete declarative statement with verified P = V * I = 36W
      const q8Valid = validateQuestionCandidate(
        {
          type: 'TRUE_FALSE',
          competencyKey: 'basic_dc_circuits_power',
          topic: 'DC Power Fundamentals',
          learningObjective: 'Calculate DC electrical power using P = V * I and Ohm laws',
          difficulty: 'Easy',
          prompt: 'A 12V power supply providing 3A of current has a power output of 36W.',
          options: ['True', 'False'],
          correctBoolean: true,
          explanation: 'True. Applying P = V * I gives 12V * 3A = 36 Watts.',
        },
        { profile: sciProfile }
      );
      assert.equal(q8Valid.correctBoolean, true);

      // Q9 Broken: Under-determined RF carrier frequency vs bandwidth
      assert.throws(
        () =>
          validateQuestionCandidate(
            {
              type: 'MCQ',
              competencyKey: 'signals_waves_telemetry_basics',
              topic: 'Signals & Telemetry',
              learningObjective: 'Differentiate RF carrier frequency, wavelength, and telemetry bandwidth requirements',
              difficulty: 'Medium',
              prompt: 'In a digital telemetry system, if a frequency of 10 MHz is used and line-of-sight distance is 100 km, what is the maximum bandwidth required?',
              options: ['1 MHz', '1000 MHz', '100 MHz', '10 MHz'],
              correctOptionIndex: 3,
              explanation: 'Bandwidth is typically the same as carrier frequency regardless of distance.',
            },
            { profile: sciProfile }
          ),
        (err) => err instanceof QuestionPoolError && err.code === 'UNDERDETERMINED_QUESTION'
      );

      // Q9-wavelength Sibling Broken: 10 GHz wavelength = 3 cm, NOT 1.00 m
      assert.throws(
        () =>
          validateQuestionCandidate(
            {
              type: 'MCQ',
              competencyKey: 'signals_waves_telemetry_basics',
              topic: 'Signals & Telemetry',
              learningObjective: 'Differentiate RF carrier frequency, wavelength, and telemetry bandwidth requirements',
              difficulty: 'Medium',
              prompt: 'A satellite communication system operates at a frequency of 10 GHz in free space. What is its wavelength?',
              options: ['1.00 meters', '1.00 millimeters', '10.00 centimeters', '3.00 centimeters'],
              correctOptionIndex: 0,
              explanation: 'Using lambda = c / f produces 1.00 meters in free space.',
            },
            { profile: sciProfile }
          ),
        (err) => err instanceof QuestionPoolError && err.code === 'SCIENTIFIC_VALIDATION_FAILED'
      );

      // Q10 Broken: Altitude increases eccentricity misconception + inverted higher-altitude stronger gravity
      assert.throws(
        () =>
          validateQuestionCandidate(
            {
              type: 'MULTI_SELECT',
              competencyKey: 'intro_orbital_space_physics',
              topic: 'Orbital Physics Basics',
              learningObjective: 'Distinguish circular and elliptical orbital mechanics and inverse-square gravity',
              difficulty: 'Medium',
              prompt: 'Which statements describe gravity and orbital altitude correctly?',
              options: [
                'Circular orbits must always remain below 500 km altitude.',
                'As altitude increases, gravitational attraction decreases and orbits become more elliptical.',
                'At higher altitudes, gravitational force is weaker, leading to slower circular orbital speeds.',
                'At lower altitudes, gravitational force is stronger, leading to faster circular orbital speeds.',
              ],
              correctOptionIndices: [1, 2, 3],
              explanation:
                'Higher altitude lowers gravity and makes orbits elliptical while lower altitude increases speed.',
            },
            { profile: sciProfile }
          ),
        (err) => err instanceof QuestionPoolError && err.code === 'SCIENTIFIC_VALIDATION_FAILED'
      );

      // Negation & myth-debunking: valid explanations debunking misconceptions MUST be accepted
      const debunkingValid = validateQuestionCandidate(
        {
          type: 'MCQ',
          competencyKey: 'intro_orbital_space_physics',
          topic: 'Orbital Physics Basics',
          learningObjective: 'Distinguish circular and elliptical orbital mechanics and inverse-square gravity',
          difficulty: 'Medium',
          prompt: 'How do orbital altitude, gravity, and eccentricity relate for Earth-orbiting spacecraft?',
          options: [
            'Gravity weakens with higher altitude, while eccentricity depends on velocity rather than altitude alone.',
            'Circular orbits accelerate continuously at every point along the trajectory.',
            'Earth gravity vanishes completely above low Earth orbit.',
            'Orbital altitude alone dictates whether an orbit is parabolic.',
          ],
          correctOptionIndex: 0,
          explanation:
            'Gravity weakens with higher altitude; it is a common myth that higher altitude makes an orbit more elliptical or creates stronger gravitational attraction, and velocity depends on radius rather than altitude causing eccentricity.',
        },
        { profile: sciProfile }
      );
      assert.equal(debunkingValid.correctOptionIndex, 0);

      // Sentence-level strictness: unrelated negation in sentence 1 must NOT excuse falsehood in sentence 2
      assert.throws(
        () =>
          validateQuestionCandidate(
            {
              type: 'MCQ',
              competencyKey: 'intro_orbital_space_physics',
              topic: 'Orbital Physics Basics',
              learningObjective: 'Distinguish circular and elliptical orbital mechanics and inverse-square gravity',
              difficulty: 'Medium',
              prompt: 'What happens to orbital eccentricity and gravity as spacecraft altitude rises?',
              options: [
                'Gravity weakens while orbital eccentricity remains determined by launch velocity.',
                'Higher orbits freeze orbital speed at zero.',
                'Low orbits always escape Earth gravity immediately.',
                'Satellites gain mass at higher orbital altitude.',
              ],
              correctOptionIndex: 0,
              explanation:
                'Confusing orbital radius is wrong. As altitude increases, gravitational attraction decreases and orbits become more elliptical.',
            },
            { profile: sciProfile }
          ),
        (err) => err instanceof QuestionPoolError && err.code === 'SCIENTIFIC_VALIDATION_FAILED'
      );
    });

    it('Grading normalization, partial scoring bounds, quality flagging without false GAP, and Advisor non-contradiction', async () => {
      // 1. Answer format normalization + strict explicit selectedIndex checks + MULTI_SELECT partial scoring cap
      const mcqQ = {
        questionId: 'norm-mcq',
        type: 'MCQ',
        options: ['48 Watts (W)', '48 Joules (J)', '24 Watts (W)', '12 Watts (W)'],
        correctOptionIndex: 0,
        maxPoints: 1,
      };
      assert.equal(gradeObjectiveQuestion(mcqQ, { selectedIndex: '0' }).isCorrect, true);
      assert.equal(gradeObjectiveQuestion(mcqQ, { answerText: ' 48 watts (w) ' }).earnedPoints, 1);

      // Explicit invalid/out-of-range/null selectedIndex MUST return null and MUST NOT fall through to textAnswer
      for (const badSub of [
        { selectedIndex: 99, textAnswer: '48 Watts (W)' },
        { selectedIndex: -1, answerText: '48 Watts (W)' },
        { selectedIndex: 'abc', selectedText: '48 Watts (W)' },
        { selectedIndex: null, textAnswer: '48 Watts (W)' },
      ]) {
        const res = gradeObjectiveQuestion(mcqQ, badSub);
        assert.equal(res.selectedIndex, null);
        assert.equal(res.isCorrect, false);
        assert.equal(res.earnedPoints, 0);
      }

      // Ambiguous duplicate text options must return null when selectedIndex is omitted
      const dupTextQ = {
        questionId: 'dup-txt',
        type: 'MCQ',
        options: ['48W', '48w', '24W', '12W'],
        correctOptionIndex: 0,
        maxPoints: 1,
      };
      assert.equal(gradeObjectiveQuestion(dupTextQ, { answerText: '48W' }).selectedIndex, null);

      const tfQ = {
        questionId: 'norm-tf',
        type: 'TRUE_FALSE',
        options: ['True', 'False'],
        correctBoolean: false,
        maxPoints: 1,
      };
      assert.equal(gradeObjectiveQuestion(tfQ, { booleanAnswer: 'FALSE' }).isCorrect, true);

      const msQ = {
        questionId: 'norm-ms',
        type: 'MULTI_SELECT',
        options: ['Opt A', 'Opt B', 'Opt C', 'Wrong D'],
        correctOptionIndices: [0, 1, 2],
        maxPoints: 2,
      };
      // Selecting all correct + one wrong -> strictly penalized, never full credit
      const wrongMixed = gradeObjectiveQuestion(msQ, { selectedIndices: [0, 1, 2, 3] });
      assert.equal(wrongMixed.isCorrect, false);
      assert.equal(wrongMixed.earnedPoints, 1.33);
      assert.ok(wrongMixed.earnedPoints < 2);

      // 2. Advisor rejects contradicting 67% ADEQUATE competency and falls back deterministically
      const skillBreakdownSample = [
        {
          competencyKey: 'basic_dc_circuits_power',
          competencyName: 'Basic DC Circuits & Electrical Power Fundamentals',
          earnedPoints: 2,
          maxPoints: 3,
          percentage: 67,
          minimumMastery: 60,
          status: 'ADEQUATE',
        },
        {
          competencyKey: 'intro_orbital_space_physics',
          competencyName: 'Introductory Orbital & Space Physics Basics',
          earnedPoints: 0,
          maxPoints: 3,
          percentage: 0,
          minimumMastery: 60,
          status: 'GAP',
        },
      ];
      assert.throws(
        () =>
          validateGapAnalysisResponse(
            {
              strengths: ['Good start'],
              weaknesses: ['Basic DC Circuits & Electrical Power Fundamentals is below threshold'],
              explanation: 'Score is 33%.',
              detailedGapAnalysis:
                'Similarly, Basic DC Circuits & Electrical Power Fundamentals is at 67%, which is also below the threshold and is a knowledge gap.',
              recommendationReasons: [],
            },
            new Set(),
            { skillBreakdown: skillBreakdownSample, missingCompetencies: ['Introductory Orbital & Space Physics Basics'] }
          ),
        (err) => err.code === 'AI_SCHEMA_VALIDATION_FAILED'
      );

      // 3. Full evaluateAttempt: Q6 circular orbit marked correct (1/1), 67% ADEQUATE not labeled gap,
      // AND quality-flagged orbital item never labels competency weak solely from bad question
      const testAttempt = {
        _id: new mongoose.Types.ObjectId(),
        passingThresholdSnapshot: 70,
        readinessBandsSnapshot: { stronglyPreparedMin: 85, preparedMin: 70, needsImprovementMin: 50 },
        questions: [
          {
            questionId: 'q-cir',
            type: 'MCQ',
            competencyKey: 'intro_orbital_space_physics',
            competencyName: 'Introductory Orbital & Space Physics Basics',
            learningObjective: sciProfile.learningObjectives[2],
            topic: 'Orbital Physics Basics',
            difficulty: 'Easy',
            prompt: 'Which statement accurately describes an ideal circular Earth orbit?',
            options: [
              'A satellite in a circular orbit maintains constant speed and altitude.',
              'A satellite in a circular orbit accelerates rapidly at every pole.',
              'A circular orbit has eccentricity greater than 1.',
              'A circular orbit reverses direction halfway.',
            ],
            correctOptionIndex: 0,
            explanation: 'An ideal circular orbit keeps constant radius (altitude) and constant orbital speed.',
            maxPoints: 1,
          },
          {
            questionId: 'q-flagged',
            type: 'TRUE_FALSE',
            competencyKey: 'signals_waves_telemetry_basics',
            competencyName: 'Signals, Waves & Telemetry Basics',
            learningObjective: sciProfile.learningObjectives[3],
            topic: 'Signals & Telemetry',
            difficulty: 'Easy',
            prompt: 'Which of the following statements about 10 MHz telemetry bandwidth is correct?',
            options: ['True', 'False'],
            correctBoolean: true,
            explanation: 'For digital telemetry, bandwidth is typically equal to carrier frequency.',
            maxPoints: 1,
          },
          {
            questionId: 'q-dc-ok',
            type: 'MULTI_SELECT',
            competencyKey: 'basic_dc_circuits_power',
            competencyName: 'Basic DC Circuits & Electrical Power Fundamentals',
            learningObjective: sciProfile.learningObjectives[1],
            topic: 'DC Power Fundamentals',
            difficulty: 'Easy',
            prompt: 'Which statements are true for a 5V supply providing 2A of current?',
            options: ['The voltage is 5V', 'The current is 2A', 'The power output is 20W', 'The power output is 10W'],
            correctOptionIndices: [0, 1, 3],
            explanation: 'P = V * I = 10W, while 5V and 2A are given.',
            maxPoints: 2,
          },
        ],
      };

      const evalRes = await evaluateAttempt({
        attempt: testAttempt,
        course: { _id: new mongoose.Types.ObjectId(), title: 'Satellite Systems Fundamentals', level: 'Beginner', levelTier: 1, category: 'Space' },
        profile: sciProfile,
        submittedAnswers: [
          { questionId: 'q-cir', selectedIndex: 0 }, // 1/1
          { questionId: 'q-flagged', booleanAnswer: false }, // 0/1 on broken flagged item -> should NOT mark Signals as GAP
          { questionId: 'q-dc-ok', selectedIndices: [0, 1] }, // partial: 2/3 * 2 = 1.33 / 2 = 67% ADEQUATE
        ],
        recommendFn: async () => [],
        llmCall: async ({ validateSchema }) => {
          // Simulate Ollama contradicting 67% ADEQUATE competency -> validateSchema throws AI_SCHEMA_VALIDATION_FAILED -> safe deterministic fallback
          const raw = {
            strengths: ['Strong orbital geometry'],
            weaknesses: ['Basic DC Circuits & Electrical Power Fundamentals is below the threshold'],
            explanation: 'You scored 58%.',
            detailedGapAnalysis: 'Basic DC Circuits & Electrical Power Fundamentals is below threshold and a gap.',
            recommendationReasons: [],
          };
          const validated = validateSchema ? validateSchema(raw) : raw;
          return {
            data: validated,
            metadata: { provider: 'ollama', model: 'qwen2.5:3b', promptVersion: 'v1.2.0', tokenUsage: { promptTokens: 10, outputTokens: 10, totalTokens: 20 } },
          };
        },
        logWriter: async () => {},
      });

      assert.equal(evalRes.answers[0].isCorrect, true);
      assert.equal(evalRes.answers[0].earnedPoints, 1);
      assert.equal(evalRes.evaluation.totalScore, 2.33);
      assert.equal(evalRes.evaluation.maxScore, 4);
      assert.equal(evalRes.evaluation.percentage, 58);

      // Signals (0/1 on flagged broken question) was flagged, NOT misclassified as student GAP
      const signalsSkill = evalRes.evaluation.skillBreakdown.find((s) => s.competencyKey === 'signals_waves_telemetry_basics');
      assert.equal(signalsSkill.status, 'ADEQUATE');
      assert.equal(signalsSkill.flaggedQuestionCount, 1);
      assert.ok(evalRes.evaluation.qualityNotices.length >= 1);

      // Basic DC Circuits (67% >= 60%) is ADEQUATE, NOT in missingCompetencies
      const dcSkill = evalRes.evaluation.skillBreakdown.find((s) => s.competencyKey === 'basic_dc_circuits_power');
      assert.equal(dcSkill.percentage, 67);
      assert.equal(dcSkill.status, 'ADEQUATE');
      assert.equal(evalRes.evaluation.missingCompetencies.length, 0);

      // Contradictory LLM advisor rejected -> safe deterministic fallback used
      assert.equal(evalRes.evaluation.explanationStatus, 'FALLBACK');
      assert.ok(evalRes.evaluation.weaknesses.length === 0);
      assert.ok(evalRes.evaluation.detailedGapAnalysis.includes('Flagged items are separated'));
    });

    it('Per-Attempt generation preserves learningObjective, rejects incomplete TF on retry, and succeeds cleanly', async () => {
      const { generateQuestionSetForAttempt: genPerAttempt } = require('../src/modules/aiAssessment/services/questionGenService');
      const course = { _id: new mongoose.Types.ObjectId(), title: 'Satellite Systems Fundamentals', category: 'Space', level: 'Beginner', levelTier: 1 };
      const bp = {
        _id: new mongoose.Types.ObjectId(),
        questionCount: 2,
        passingThreshold: 70,
        typeDistribution: { mcq: 1, multiSelect: 0, trueFalse: 1, shortAnswer: 0 },
        difficultyDistribution: { easy: 2, medium: 0, hard: 0 },
      };

      let callNum = 0;
      let rejectedTfOnce = false;
      const res = await genPerAttempt({
        course,
        profile: sciProfile,
        blueprint: bp,
        attemptSeed: 4242,
        batchSize: 2,
        previousPrompts: [],
        llmCall: async ({ userPrompt, validateSchema }) => {
          callNum += 1;
          const m = String(userPrompt).match(/<requested_slots_json>\s*([\s\S]*?)\s*<\/requested_slots_json>/);
          const slots = m ? JSON.parse(m[1]) : [];
          const questions = slots.map((slot, sIdx) => {
            if (slot.type === 'TRUE_FALSE' && !rejectedTfOnce) {
              rejectedTfOnce = true;
              return {
                type: 'TRUE_FALSE',
                competencyKey: slot.competencyKey,
                topic: slot.topic || 'DC Power Fundamentals',
                learningObjective: slot.learningObjective || sciProfile.learningObjectives[1],
                difficulty: slot.difficulty,
                prompt: 'Which of the following statements is true for a 12V supply providing 3A?',
                options: ['True', 'False'],
                correctBoolean: true,
                explanation: 'The power output is 36W.',
              };
            }
            if (slot.type === 'TRUE_FALSE') {
              return {
                type: 'TRUE_FALSE',
                competencyKey: slot.competencyKey,
                topic: slot.topic || 'DC Power Fundamentals',
                learningObjective: slot.learningObjective || sciProfile.learningObjectives[1],
                difficulty: slot.difficulty,
                prompt: 'A 12V spacecraft bus supplying 3A delivers 36W of electrical power.',
                options: ['True', 'False'],
                correctBoolean: true,
                explanation: 'True. Electrical power equals voltage times current: 12V * 3A = 36W.',
              };
            }
            return {
              type: 'MCQ',
              competencyKey: slot.competencyKey,
              topic: slot.topic || 'Orbital Physics Basics',
              learningObjective: slot.learningObjective || sciProfile.learningObjectives[2],
              difficulty: slot.difficulty,
              prompt: `What happens to Earth gravitational pull as a spacecraft climbs to altitude step ${callNum}-${sIdx}?`,
              options: [
                'Gravitational attraction decreases proportionally to the inverse square of distance.',
                'Gravitational attraction increases linearly with orbital altitude.',
                'Gravitational attraction vanishes completely above 100 km.',
                'Gravitational attraction makes circular orbits automatically elliptical.',
              ],
              correctOptionIndex: 0,
              explanation: 'By Newton law of universal gravitation, gravity decreases proportionally to 1/r^2 as altitude increases.',
            };
          });
          return {
            data: validateSchema({ questions }),
            metadata: { provider: 'ollama', model: 'qwen2.5:3b', promptVersion: 'v3.1.0-attempt-qwen', tokenUsage: { promptTokens: 50, outputTokens: 50, totalTokens: 100 } },
          };
        },
        logWriter: async () => {},
      });

      assert.equal(rejectedTfOnce, true);
      assert.equal(callNum, 2, 'Expected incomplete TRUE_FALSE to trigger bounded retry for remaining slot');
      assert.equal(res.questions.length, 2);
      for (const q of res.questions) {
        assert.ok(q.learningObjective && q.learningObjective.length > 0, 'Expected PER_ATTEMPT question to retain learningObjective');
      }
    });
  });

  after(async () => {
    await closeDatabases();
  });
});
