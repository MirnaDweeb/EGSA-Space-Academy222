const { describe, it, beforeEach, afterEach, after } = require('node:test');
const assert = require('node:assert/strict');
const { closeDatabases } = require('../src/config/database');

const {
  generateFeedbackInsights,
  generateDeterministicInsight,
  computeFeedbackStats,
  buildBoundedFeedbackSamples,
  validateFeedbackSummarySchema,
  anonymizeText,
} = require('../src/modules/admin/services/feedbackInsightService');
const {
  createBoundedFifoQueue,
} = require('../src/modules/aiAssessment/services/llmProviderService');
const Feedback = require('../src/modules/admin/models/Feedback');
const { ROLES } = require('../src/modules/admin/constants/roles');
const feedbackService = require('../src/modules/admin/services/feedbackService');
const { getFeedbackSummaryAdminController } = require('../src/modules/admin/controllers/feedbackController');

function createJsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    async json() {
      return body;
    },
  };
}

function makeSampleFeedback(count = 5) {
  return Array.from({ length: count }, (_, idx) => {
    const rating = idx % 5 === 0 ? 2 : idx % 3 === 0 ? 3 : 5;
    const sentiment = rating >= 4 ? 'POSITIVE' : rating === 3 ? 'NEUTRAL' : 'NEGATIVE';
    return {
      rating,
      feedbackType: idx % 2 === 0 ? 'COURSE_CONTENT' : 'INSTRUCTOR',
      sentiment,
      comments: `Module ${idx + 1} lab training was helpful. Contact student${idx}@example.com or 010-1234-567${idx % 10}.`,
      strengths: `Clear satellite telemetry explanation #${idx + 1}`,
      improvements: idx % 2 === 0 ? 'More time on CubeSat lab schedule' : 'Share slides earlier',
      submittedAt: new Date(Date.now() - idx * 3600 * 1000),
    };
  });
}

function assertExactSummarySchema(summary) {
  const expectedKeys = [
    'provider',
    'isAiGenerated',
    'analyzedCount',
    'totalAnalyzed',
    'averageRating',
    'sentimentBreakdown',
    'sentimentDistribution',
    'keyThemes',
    'mostMentionedStrengths',
    'mostMentionedIssues',
    'commonSuggestions',
    'importantSignals',
    'representativeFeedback',
    'generatedAt',
  ];
  for (const key of expectedKeys) {
    assert.ok(Object.prototype.hasOwnProperty.call(summary, key), `Missing schema field: ${key}`);
  }
  assert.equal(typeof summary.provider, 'string');
  assert.equal(typeof summary.isAiGenerated, 'boolean');
  assert.equal(typeof summary.analyzedCount, 'number');
  assert.equal(typeof summary.totalAnalyzed, 'number');
  assert.equal(typeof summary.averageRating, 'number');
  assert.deepEqual(Object.keys(summary.sentimentBreakdown).sort(), ['NEGATIVE', 'NEUTRAL', 'POSITIVE']);
  assert.deepEqual(Object.keys(summary.sentimentDistribution).sort(), ['negative', 'neutral', 'positive']);
  assert.ok(Array.isArray(summary.keyThemes));
  assert.ok(Array.isArray(summary.mostMentionedStrengths));
  assert.ok(Array.isArray(summary.mostMentionedIssues));
  assert.ok(Array.isArray(summary.commonSuggestions));
  assert.ok(Array.isArray(summary.importantSignals));
  assert.ok(Array.isArray(summary.representativeFeedback));
  assert.ok(summary.generatedAt instanceof Date);
}

describe('Admin Feedback Insights — Ollama Migration & Guardrails', () => {
  const savedEnv = {};
  const envKeys = ['AI_PROVIDER', 'OLLAMA_BASE_URL', 'OLLAMA_MODEL', 'GEMINI_API_KEY'];
  const originalFeedbackFind = Feedback.find;

  beforeEach(() => {
    for (const key of envKeys) {
      savedEnv[key] = process.env[key];
    }
    process.env.AI_PROVIDER = 'ollama';
    process.env.OLLAMA_BASE_URL = 'http://localhost:11434';
    process.env.OLLAMA_MODEL = 'qwen2.5:3b';
    delete process.env.GEMINI_API_KEY;
  });

  afterEach(() => {
    Feedback.find = originalFeedbackFind;
    for (const key of envKeys) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
  });

  after(async () => {
    await closeDatabases();
  });

  it('returns deterministic empty summary without calling Ollama when feedback list is empty', async () => {
    let fetchCalls = 0;
    const summary = await generateFeedbackInsights([], {
      fetchImpl: async () => {
        fetchCalls++;
        throw new Error('Should not call fetch on empty list');
      },
    });

    assert.equal(fetchCalls, 0);
    assertExactSummarySchema(summary);
    assert.equal(summary.isAiGenerated, false);
    assert.equal(summary.analyzedCount, 0);
    assert.equal(summary.provider, 'Institutional Feedback Thematic Analysis');
  });

  it('calls local Ollama (qwen2.5:3b) with anonymized bounded data and preserves exact schema & local numeric stats', async () => {
    const feedbackList = makeSampleFeedback(25);
    const seenUrls = [];
    let chatPayload = null;
    const capturedLogs = [];

    const mockFetch = async (url, init = {}) => {
      seenUrls.push(url);
      if (url.endsWith('/api/tags')) {
        return createJsonResponse(200, {
          models: [{ name: 'qwen2.5:3b' }],
        });
      }
      if (url.endsWith('/api/chat')) {
        chatPayload = JSON.parse(init.body);
        return createJsonResponse(200, {
          message: {
            content: JSON.stringify({
              keyThemes: ['CubeSat Lab Training', 'Satellite Telemetry'],
              mostMentionedStrengths: ['Clear telemetry walkthroughs'],
              mostMentionedIssues: ['Weekend schedule pacing'],
              commonSuggestions: ['More lab time and email test@example.com should be stripped'],
              importantSignals: ['High interest in hardware labs'],
              representativeFeedback: [
                {
                  quote: 'Module lab was helpful — reach me at student1@example.com',
                  rating: 5,
                  type: 'COURSE_CONTENT',
                },
              ],
            }),
          },
          prompt_eval_count: 620,
          eval_count: 140,
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const summary = await generateFeedbackInsights(feedbackList, {
      fetchImpl: mockFetch,
      queue: createBoundedFifoQueue(),
      logWriter: async (entry) => capturedLogs.push(entry),
    });

    assertExactSummarySchema(summary);
    assert.equal(summary.isAiGenerated, true);
    assert.equal(summary.provider, 'Local Ollama (qwen2.5:3b)');

    // Numeric stats calculated deterministically across all 25 items, not the bounded prompt slice
    const expectedStats = computeFeedbackStats(feedbackList);
    assert.equal(summary.analyzedCount, 25);
    assert.equal(summary.totalAnalyzed, 25);
    assert.equal(summary.averageRating, expectedStats.averageRating);
    assert.deepEqual(summary.sentimentBreakdown, expectedStats.sentimentBreakdown);
    assert.deepEqual(summary.sentimentDistribution, expectedStats.sentimentDistribution);

    // Ollama endpoint & model verified; zero Gemini requests
    assert.ok(seenUrls.some((u) => u === 'http://localhost:11434/api/tags'));
    assert.ok(seenUrls.some((u) => u === 'http://localhost:11434/api/chat'));
    assert.ok(seenUrls.every((u) => !u.includes('generativelanguage.googleapis.com')));
    assert.equal(chatPayload.model, 'qwen2.5:3b');
    assert.equal(chatPayload.format, 'json');
    assert.equal(chatPayload.stream, false);

    // PII scrubbed both in outgoing prompt and returned insights
    const userMessage = chatPayload.messages.find((m) => m.role === 'user')?.content || '';
    assert.ok(!userMessage.includes('@example.com'));
    assert.ok(!userMessage.includes('010-1234-567'));
    assert.ok(userMessage.includes('[STUDENT_EMAIL]'));
    assert.ok(!summary.commonSuggestions[0].includes('test@example.com'));
    assert.ok(summary.commonSuggestions[0].includes('[STUDENT_EMAIL]'));
    assert.ok(!summary.representativeFeedback[0].quote.includes('student1@example.com'));

    // Compatible custom logWriter captured SUCCESS without needing AiGenerationLog enum change
    assert.equal(capturedLogs.length, 1);
    assert.equal(capturedLogs[0].operation, 'FEEDBACK_SUMMARY');
    assert.equal(capturedLogs[0].status, 'SUCCESS');
  });

  it('caps sample size and character length so prompts safely fit inside 4096-token Ollama context', () => {
    const hugeFeedback = Array.from({ length: 40 }, (_, i) => ({
      rating: 4,
      feedbackType: 'COURSE_CONTENT',
      sentiment: 'POSITIVE',
      comments: `C${i} ` + 'x'.repeat(1000),
      strengths: `S${i} ` + 'y'.repeat(1000),
      improvements: `I${i} ` + 'z'.repeat(1000),
    }));

    const bounded = buildBoundedFeedbackSamples(hugeFeedback);
    assert.ok(bounded.length <= 18, `Expected <= 18 items, got ${bounded.length}`);
    assert.ok(JSON.stringify(bounded).length <= 7500, 'Serialized samples exceeded 7500 char budget');
    for (const item of bounded) {
      assert.ok((item.comments || '').length <= 240);
      assert.ok((item.strengths || '').length <= 240);
      assert.ok((item.improvements || '').length <= 240);
    }
  });

  it('falls back seamlessly to deterministic NLP when Ollama returns malformed JSON', async () => {
    const feedbackList = makeSampleFeedback(6);
    let chatCalls = 0;

    const mockFetch = async (url) => {
      if (url.endsWith('/api/tags')) {
        return createJsonResponse(200, { models: [{ name: 'qwen2.5:3b' }] });
      }
      chatCalls++;
      return createJsonResponse(200, {
        message: { content: 'not valid json {{{ broken' },
      });
    };

    const summary = await generateFeedbackInsights(feedbackList, {
      fetchImpl: mockFetch,
      queue: createBoundedFifoQueue(),
      maxRetries: 1,
      logWriter: async () => {},
    });

    assert.equal(chatCalls, 2); // 1 initial + 1 bounded retry
    assertExactSummarySchema(summary);
    assert.equal(summary.isAiGenerated, false);
    assert.equal(summary.provider, 'Institutional Feedback Thematic Analysis');
    assert.equal(summary.analyzedCount, 6);
  });

  it('falls back to deterministic NLP when Ollama returns structurally empty JSON', async () => {
    const feedbackList = makeSampleFeedback(4);

    assert.throws(() => validateFeedbackSummarySchema(null));
    assert.throws(() => validateFeedbackSummarySchema([]));
    assert.throws(() =>
      validateFeedbackSummarySchema({
        keyThemes: [],
        mostMentionedStrengths: [],
        mostMentionedIssues: [],
        commonSuggestions: [],
        importantSignals: [],
        representativeFeedback: [],
      })
    );

    const mockFetch = async (url) => {
      if (url.endsWith('/api/tags')) {
        return createJsonResponse(200, { models: [{ name: 'qwen2.5:3b' }] });
      }
      return createJsonResponse(200, {
        message: {
          content: JSON.stringify({
            keyThemes: [],
            mostMentionedStrengths: [],
            mostMentionedIssues: [],
            commonSuggestions: [],
            importantSignals: [],
            representativeFeedback: [],
          }),
        },
      });
    };

    const summary = await generateFeedbackInsights(feedbackList, {
      fetchImpl: mockFetch,
      queue: createBoundedFifoQueue(),
      maxRetries: 0,
      logWriter: async () => {},
    });

    assertExactSummarySchema(summary);
    assert.equal(summary.isAiGenerated, false);
    assert.equal(summary.provider, 'Institutional Feedback Thematic Analysis');
  });

  it('falls back to deterministic NLP when Ollama service is unreachable or times out', async () => {
    const feedbackList = makeSampleFeedback(5);

    const offlineSummary = await generateFeedbackInsights(feedbackList, {
      fetchImpl: async () => {
        throw new Error('ECONNREFUSED');
      },
      queue: createBoundedFifoQueue(),
      logWriter: async () => {},
    });

    assertExactSummarySchema(offlineSummary);
    assert.equal(offlineSummary.isAiGenerated, false);
    assert.equal(offlineSummary.provider, 'Institutional Feedback Thematic Analysis');

    const abortErr = new Error('Timed out');
    abortErr.name = 'AbortError';
    const timeoutSummary = await generateFeedbackInsights(feedbackList, {
      fetchImpl: async () => {
        throw abortErr;
      },
      queue: createBoundedFifoQueue(),
      logWriter: async () => {},
    });

    assertExactSummarySchema(timeoutSummary);
    assert.equal(timeoutSummary.isAiGenerated, false);
    assert.equal(timeoutSummary.provider, 'Institutional Feedback Thematic Analysis');
  });

  it('protects Student AI Assessment queue priority by immediately falling back when queue is busy or full', async () => {
    const feedbackList = makeSampleFeedback(5);
    let fetchCalls = 0;

    const busyQueue = {
      getStats() {
        return { active: 1, waiting: 0 };
      },
      async enqueue() {
        throw new Error('Queue enqueue must not be called when student job is active');
      },
    };

    const summaryWhenBusy = await generateFeedbackInsights(feedbackList, {
      fetchImpl: async () => {
        fetchCalls++;
        return createJsonResponse(200, {});
      },
      queue: busyQueue,
    });

    assert.equal(fetchCalls, 0);
    assertExactSummarySchema(summaryWhenBusy);
    assert.equal(summaryWhenBusy.isAiGenerated, false);

    // Also handles AI_PROVIDER disabled without touching network
    process.env.AI_PROVIDER = 'none';
    const summaryWhenDisabled = await generateFeedbackInsights(feedbackList, {
      fetchImpl: async () => {
        fetchCalls++;
        return createJsonResponse(200, {});
      },
      queue: createBoundedFifoQueue(),
    });

    assert.equal(fetchCalls, 0);
    assertExactSummarySchema(summaryWhenDisabled);
    assert.equal(summaryWhenDisabled.isAiGenerated, false);
  });

  it('preserves getFeedbackSummaryAdmin & controller contract with GEMINI_API_KEY unset', async () => {
    const feedbackList = makeSampleFeedback(3);
    Feedback.find = () => ({
      populate() { return this; },
      sort() { return this; },
      limit: async () => feedbackList,
    });

    // Simulate queue already serving student assessment or deterministic fallback cleanly
    process.env.AI_PROVIDER = 'none';
    const result = await feedbackService.getFeedbackSummaryAdmin({
      user: { role: ROLES.SUPER_ADMIN },
      division: 'ALL',
    });

    assert.ok(result.summary);
    assertExactSummarySchema(result.summary);
    assert.deepEqual(result.scope, { division: 'ALL', program: null, cohort: null });

    let jsonBody = null;
    await getFeedbackSummaryAdminController(
      {
        query: {},
        user: { role: ROLES.SUPER_ADMIN },
      },
      {
        json(payload) {
          jsonBody = payload;
        },
      },
      (err) => {
        throw err;
      }
    );

    assert.equal(jsonBody.success, true);
    assertExactSummarySchema(jsonBody.data.summary);
    assert.equal(anonymizeText('Call 010-1234-5678 or a@b.com'), 'Call [PHONE_NUMBER] or [STUDENT_EMAIL]');
  });
});
