const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');
const env = require('../../../config/env');
const AiGenerationLog = require('../models/AiGenerationLog');

const BACKEND_ENV_PATH = path.resolve(__dirname, '../../../../.env');

class AiProviderError extends Error {
  constructor(code, message, statusCode = 503, details = null) {
    super(message);
    this.name = 'AiProviderError';
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

const DEFAULT_OLLAMA_BASE_URL = 'http://localhost:11434';
const DEFAULT_OLLAMA_MODEL = 'qwen2.5:3b';

function isLocalhostUrl(rawUrl) {
  try {
    const parsed = new URL(String(rawUrl || '').trim());
    const host = parsed.hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  } catch (_) {
    return false;
  }
}

function readEnvFileFallback(envFilePath = BACKEND_ENV_PATH) {
  try {
    if (!envFilePath || !fs.existsSync(envFilePath)) return {};
    return dotenv.parse(fs.readFileSync(envFilePath));
  } catch (_) {
    return {};
  }
}

function isTestEnvironment() {
  return (
    process.env.NODE_ENV === 'test' ||
    Boolean(process.env.NODE_TEST_CONTEXT) ||
    (Array.isArray(process.argv) && process.argv.some((arg) => /\.test\.[cm]?js$/i.test(String(arg))))
  );
}

/**
 * Resolves backend-only Ollama provider configuration:
 * - Reads AI_PROVIDER (defaults to 'ollama'; rejects external providers with zero fallback).
 * - In development/test, OLLAMA_BASE_URL defaults to http://localhost:11434.
 * - In production, requires an explicit private OLLAMA_BASE_URL (localhost rejected unless
 *   OLLAMA_ALLOW_LOCALHOST_IN_PROD=true for single-host co-located deployments).
 * - Never logs, serializes, or exposes OLLAMA_AUTH_TOKEN or env values.
 */
function resolveProviderConfig(options = {}) {
  const allowDotenvFallback =
    options.allowDotenvReload !== undefined ? Boolean(options.allowDotenvReload) : !isTestEnvironment();
  const envFilePath = options.envFilePath || BACKEND_ENV_PATH;

  let fileEnv = null;
  const getFileEnv = () => {
    if (!allowDotenvFallback) return {};
    if (fileEnv === null) fileEnv = readEnvFileFallback(envFilePath);
    return fileEnv;
  };

  const getSetting = (key) => {
    const inMem = (process.env[key] || '').trim();
    if (inMem) return inMem;
    const fromFile = (getFileEnv()[key] || '').trim();
    return fromFile;
  };

  const fallbackEnv = allowDotenvFallback ? (env.ai || {}) : {};
  const nodeEnv = (getSetting('NODE_ENV') || (allowDotenvFallback ? env.nodeEnv : '') || 'development').toLowerCase();
  const isProduction = nodeEnv === 'production';
  const provider = (getSetting('AI_PROVIDER') || fallbackEnv.provider || 'ollama').toLowerCase();
  const model = getSetting('OLLAMA_MODEL') || fallbackEnv.model || DEFAULT_OLLAMA_MODEL;

  const explicitBaseUrl = getSetting('OLLAMA_BASE_URL');
  const baseUrl = explicitBaseUrl || (isProduction ? '' : (fallbackEnv.baseUrl || DEFAULT_OLLAMA_BASE_URL));

  const rawTimeout = getSetting('OLLAMA_TIMEOUT_MS') || getSetting('AI_TIMEOUT_MS');
  const timeoutMs = Math.max(100, Number(rawTimeout || fallbackEnv.timeoutMs) || 60000);

  const rawMaxTokens = getSetting('OLLAMA_MAX_TOKENS') || getSetting('AI_MAX_TOKENS');
  const maxTokens = Math.max(256, Number(rawMaxTokens || fallbackEnv.maxTokens) || 2048);

  const rawRetries = getSetting('AI_MAX_RETRIES');
  const maxRetries = Math.min(
    3,
    Math.max(0, Number(rawRetries !== '' ? rawRetries : (fallbackEnv.maxRetries ?? 2)))
  );

  const rawConcurrency = getSetting('OLLAMA_MAX_CONCURRENCY');
  const maxConcurrency = Math.max(1, Number(rawConcurrency || fallbackEnv.maxConcurrency) || 1);

  const rawQueue = getSetting('OLLAMA_MAX_QUEUE');
  const maxQueue = Math.max(
    0,
    Number(rawQueue !== '' ? rawQueue : (fallbackEnv.maxQueue ?? 8))
  );

  const rawNumCtx = getSetting('OLLAMA_NUM_CTX');
  const numCtx = Math.max(512, Number(rawNumCtx || fallbackEnv.numCtx) || 4096);

  const authToken = getSetting('OLLAMA_AUTH_TOKEN') || fallbackEnv.authToken || '';
  const allowLocalhostRaw = getSetting('OLLAMA_ALLOW_LOCALHOST_IN_PROD');
  const allowLocalhostInProd =
    allowLocalhostRaw !== '' ? allowLocalhostRaw.toLowerCase() === 'true' : Boolean(fallbackEnv.allowLocalhostInProd);

  return {
    nodeEnv,
    isProduction,
    provider,
    model,
    baseUrl,
    timeoutMs,
    maxTokens,
    maxRetries,
    maxConcurrency,
    maxQueue,
    numCtx,
    authToken,
    allowLocalhostInProd,
  };
}

function stripJsonCodeFences(rawText) {
  const trimmed = String(rawText || '').trim();
  if (trimmed.startsWith('```')) {
    return trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  }
  return trimmed;
}

function parseStrictJson(rawText) {
  const cleaned = stripJsonCodeFences(rawText);
  if (!cleaned) {
    throw new AiProviderError('AI_MALFORMED_RESPONSE', 'AI provider returned an empty response.', 502);
  }
  try {
    return JSON.parse(cleaned);
  } catch (_) {
    // Recover only if valid complete JSON object is wrapped by stray commentary
    const firstBrace = cleaned.indexOf('{');
    const lastBrace = cleaned.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      const candidate = cleaned.slice(firstBrace, lastBrace + 1);
      try {
        return JSON.parse(candidate);
      } catch (_innerErr) {
        // Fall through to strict error
      }
    }
    throw new AiProviderError('AI_MALFORMED_RESPONSE', 'AI provider returned invalid JSON.', 502);
  }
}

/**
 * Bounded FIFO concurrency queue to protect 4GB VRAM GPUs (e.g. RTX 3050) from
 * parallel model execution and OOM/CPU spillovers.
 */
function createBoundedFifoQueue() {
  let active = 0;
  const waiting = [];

  const drain = (maxConcurrency) => {
    while (active < maxConcurrency && waiting.length > 0) {
      const next = waiting.shift();
      if (next.cleanupAbort) next.cleanupAbort();
      if (next.signal?.aborted) {
        next.reject(
          new AiProviderError('AI_GENERATION_CANCELLED', 'Question generation was cancelled.', 499)
        );
        continue;
      }
      active += 1;
      Promise.resolve()
        .then(() => next.taskFn())
        .then(
          (res) => {
            active -= 1;
            drain(next.maxConcurrency);
            next.resolve(res);
          },
          (err) => {
            active -= 1;
            drain(next.maxConcurrency);
            next.reject(err);
          }
        );
    }
  };

  const enqueue = (taskFn, { maxConcurrency = 1, maxQueue = 8, signal = null } = {}) => {
    if (signal?.aborted) {
      return Promise.reject(
        new AiProviderError('AI_GENERATION_CANCELLED', 'Question generation was cancelled.', 499)
      );
    }
    if (active < maxConcurrency && waiting.length === 0) {
      active += 1;
      return Promise.resolve()
        .then(() => taskFn())
        .then(
          (res) => {
            active -= 1;
            drain(maxConcurrency);
            return res;
          },
          (err) => {
            active -= 1;
            drain(maxConcurrency);
            throw err;
          }
        );
    }

    if (waiting.length >= maxQueue) {
      return Promise.reject(
        new AiProviderError(
          'AI_QUEUE_FULL',
          'Local AI service is busy handling other assessment requests. Please retry shortly.',
          503
        )
      );
    }

    return new Promise((resolve, reject) => {
      const entry = { taskFn, resolve, reject, maxConcurrency, signal, cleanupAbort: null };
      if (signal && typeof signal.addEventListener === 'function') {
        const onAbort = () => {
          const idx = waiting.indexOf(entry);
          if (idx !== -1) {
            waiting.splice(idx, 1);
          }
          if (entry.cleanupAbort) entry.cleanupAbort();
          reject(new AiProviderError('AI_GENERATION_CANCELLED', 'Question generation was cancelled.', 499));
        };
        entry.cleanupAbort = () => {
          try {
            signal.removeEventListener('abort', onAbort);
          } catch (_) {}
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }
      waiting.push(entry);
    });
  };

  const getStats = () => ({ active, waiting: waiting.length });

  const reset = () => {
    active = 0;
    while (waiting.length > 0) {
      const dropped = waiting.shift();
      dropped.reject(new AiProviderError('AI_QUEUE_RESET', 'AI queue was reset.', 503));
    }
  };

  return { enqueue, getStats, reset };
}

const defaultOllamaQueue = createBoundedFifoQueue();

function modelMatchesTag(installedName, targetModel) {
  const installed = String(installedName || '').trim().toLowerCase();
  const target = String(targetModel || '').trim().toLowerCase();
  if (!installed || !target) return false;
  if (installed === target) return true;
  if (!target.includes(':') && installed === `${target}:latest`) return true;
  return false;
}

function buildOllamaHeaders(config) {
  const headers = { 'Content-Type': 'application/json' };
  if (config.authToken) {
    headers.Authorization = `Bearer ${config.authToken}`;
  }
  return headers;
}

async function ensureOllamaModelAvailable({ config, fetchImpl, signal }) {
  const rootUrl = config.baseUrl.replace(/\/$/, '');
  const tagsEndpoint = `${rootUrl}/api/tags`;
  const headers = config.authToken ? { Authorization: `Bearer ${config.authToken}` } : undefined;

  let response;
  try {
    response = await fetchImpl(tagsEndpoint, {
      method: 'GET',
      ...(headers ? { headers } : {}),
      signal,
    });
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw new AiProviderError('AI_PROVIDER_TIMEOUT', `Ollama request timed out after ${config.timeoutMs}ms.`, 504);
    }
    throw new AiProviderError('AI_PROVIDER_UNAVAILABLE', 'Unable to reach Ollama service.', 503);
  }

  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw new AiProviderError('AI_PROVIDER_AUTH_ERROR', 'Private Ollama endpoint authentication failed.', 502);
    }
    throw new AiProviderError('AI_PROVIDER_UNAVAILABLE', `Ollama tags endpoint responded with HTTP ${response.status}.`, 503);
  }

  let tagsPayload;
  try {
    tagsPayload = await response.json();
  } catch (_) {
    throw new AiProviderError('AI_PROVIDER_UNAVAILABLE', 'Ollama returned an unreadable model inventory.', 503);
  }

  const models = Array.isArray(tagsPayload?.models) ? tagsPayload.models : [];
  const found = models.some((m) => modelMatchesTag(m?.name || m?.model, config.model));
  if (!found) {
    throw new AiProviderError(
      'AI_MODEL_UNAVAILABLE',
      `Configured Ollama model "${config.model}" is not available on the Ollama server.`,
      503
    );
  }
}

async function callOllamaProvider({
  config,
  systemInstruction,
  userPrompt,
  temperature = 0.4,
  maxTokens,
  numCtx,
  seed = null,
  signal = null,
  fetchImpl = globalThis.fetch,
}) {
  if (typeof fetchImpl !== 'function') {
    throw new AiProviderError('AI_RUNTIME_UNSUPPORTED', 'HTTP fetch is unavailable in this Node runtime.', 500);
  }
  if (signal?.aborted) {
    throw new AiProviderError('AI_GENERATION_CANCELLED', 'Question generation was cancelled.', 499);
  }

  const rootUrl = config.baseUrl.replace(/\/$/, '');
  const chatEndpoint = `${rootUrl}/api/chat`;
  const controller = new AbortController();
  let abortedByCaller = false;
  const onCallerAbort = () => {
    abortedByCaller = true;
    controller.abort();
  };
  if (signal && typeof signal.addEventListener === 'function') {
    signal.addEventListener('abort', onCallerAbort, { once: true });
  }
  const timer = setTimeout(() => controller.abort(), config.timeoutMs);

  try {
    await ensureOllamaModelAvailable({ config, fetchImpl, signal: controller.signal });

    const options = {
      temperature,
      num_ctx: numCtx || config.numCtx,
      num_predict: maxTokens || config.maxTokens,
    };
    if (Number.isInteger(seed) && seed >= 0) {
      options.seed = seed;
    }

    const response = await fetchImpl(chatEndpoint, {
      method: 'POST',
      headers: buildOllamaHeaders(config),
      body: JSON.stringify({
        model: config.model,
        stream: false,
        format: 'json',
        keep_alive: '10m',
        messages: [
          ...(systemInstruction ? [{ role: 'system', content: systemInstruction }] : []),
          { role: 'user', content: userPrompt },
        ],
        options,
      }),
      signal: controller.signal,
    });

    if (!response.ok) {
      let errMsg = `Ollama API responded with HTTP ${response.status}`;
      try {
        const errBody = await response.json();
        if (errBody?.error) {
          errMsg = String(errBody.error).slice(0, 300);
        }
      } catch (_) {}

      if (response.status === 404 || /model\s+['"`]?.*not\s+found/i.test(errMsg)) {
        throw new AiProviderError(
          'AI_MODEL_UNAVAILABLE',
          `Configured Ollama model "${config.model}" is not available on the Ollama server.`,
          503
        );
      }
      if (response.status === 401 || response.status === 403) {
        throw new AiProviderError('AI_PROVIDER_AUTH_ERROR', 'Private Ollama endpoint authentication failed.', 502);
      }
      throw new AiProviderError('AI_PROVIDER_UNAVAILABLE', errMsg, 503);
    }

    const json = await response.json();
    const text = json?.message?.content ?? json?.response ?? '';
    const parsed = parseStrictJson(text);

    const promptTokens = Number(json?.prompt_eval_count) || 0;
    const outputTokens = Number(json?.eval_count) || 0;
    return {
      data: parsed,
      tokenUsage: {
        promptTokens,
        outputTokens,
        totalTokens: promptTokens + outputTokens,
      },
    };
  } catch (err) {
    if (abortedByCaller || signal?.aborted) {
      throw new AiProviderError('AI_GENERATION_CANCELLED', 'Question generation was cancelled.', 499);
    }
    if (err instanceof AiProviderError) throw err;
    if (err?.name === 'AbortError') {
      throw new AiProviderError('AI_PROVIDER_TIMEOUT', `Ollama request timed out after ${config.timeoutMs}ms.`, 504);
    }
    throw new AiProviderError('AI_PROVIDER_UNAVAILABLE', 'Unable to reach Ollama service.', 503);
  } finally {
    clearTimeout(timer);
    if (signal && typeof signal.removeEventListener === 'function') {
      try {
        signal.removeEventListener('abort', onCallerAbort);
      } catch (_) {}
    }
  }
}

async function safeWriteLog(logPayload, logWriter) {
  try {
    if (typeof logWriter === 'function') {
      await logWriter(logPayload);
      return;
    }
    if (AiGenerationLog?.db?.readyState === 1) {
      await AiGenerationLog.create(logPayload);
    }
  } catch (_) {
    // Logging must never leak secrets or crash request handling
  }
}

/**
 * Executes a structured JSON LLM call against the isolated backend Ollama runtime
 * with bounded FIFO GPU queueing, schema validation, bounded retries, timeout enforcement,
 * and non-PII traceability logging. Never falls back to external AI providers.
 */
async function generateStructuredJson({
  operation,
  courseId = null,
  attemptId = null,
  promptVersion = 'v1.0.0',
  systemInstruction,
  userPrompt,
  validateSchema,
  temperature = 0.4,
  maxTokens,
  numCtx,
  seed = null,
  signal = null,
  maxRetries = null,
  fetchImpl,
  logWriter,
  queue = defaultOllamaQueue,
}) {
  const config = resolveProviderConfig();

  if (config.provider !== 'ollama') {
    const err = new AiProviderError(
      'AI_UNSUPPORTED_PROVIDER',
      `Unsupported AI_PROVIDER "${config.provider}". Only local/private Ollama is permitted.`,
      500
    );
    await safeWriteLog(
      {
        operation,
        courseId,
        attemptId,
        provider: config.provider,
        model: config.model,
        promptVersion,
        status: 'FAILED',
        attemptCount: 1,
        latencyMs: 0,
        errorCode: err.code,
        errorMessage: err.message,
      },
      logWriter
    );
    throw err;
  }

  if (!config.baseUrl || (config.isProduction && isLocalhostUrl(config.baseUrl) && !config.allowLocalhostInProd)) {
    const err = new AiProviderError(
      'AI_PROVIDER_NOT_CONFIGURED',
      'Ollama endpoint is not configured for this environment. Set OLLAMA_BASE_URL to a private Ollama instance.',
      503
    );
    await safeWriteLog(
      {
        operation,
        courseId,
        attemptId,
        provider: config.provider,
        model: config.model,
        promptVersion,
        status: 'FAILED',
        attemptCount: 1,
        latencyMs: 0,
        errorCode: err.code,
        errorMessage: err.message,
      },
      logWriter
    );
    throw err;
  }

  const runQueuedCall = async () => {
    const effectiveRetries =
      maxRetries !== null && maxRetries !== undefined
        ? Math.min(3, Math.max(0, Number(maxRetries) || 0))
        : config.maxRetries;
    const maxAttempts = 1 + effectiveRetries;
    const startedAt = Date.now();
    let lastErr = null;

    for (let attemptIdx = 1; attemptIdx <= maxAttempts; attemptIdx++) {
      if (signal?.aborted) {
        throw new AiProviderError('AI_GENERATION_CANCELLED', 'Question generation was cancelled.', 499);
      }
      try {
        const providerResult = await callOllamaProvider({
          config,
          systemInstruction,
          userPrompt,
          temperature,
          maxTokens,
          numCtx,
          seed,
          signal,
          fetchImpl,
        });

        const validatedData =
          typeof validateSchema === 'function'
            ? validateSchema(providerResult.data)
            : providerResult.data;

        const latencyMs = Date.now() - startedAt;
        await safeWriteLog(
          {
            operation,
            courseId,
            attemptId,
            provider: config.provider,
            model: config.model,
            promptVersion,
            status: 'SUCCESS',
            attemptCount: attemptIdx,
            latencyMs,
            tokenUsage: providerResult.tokenUsage,
          },
          logWriter
        );

        return {
          data: validatedData,
          metadata: {
            provider: config.provider,
            model: config.model,
            promptVersion,
            latencyMs,
            tokenUsage: providerResult.tokenUsage,
          },
        };
      } catch (err) {
        lastErr =
          err instanceof AiProviderError
            ? err
            : new AiProviderError('AI_SCHEMA_VALIDATION_FAILED', err.message || 'Invalid AI output structure.', 502);

        const isRetryableValidation =
          lastErr.code === 'AI_MALFORMED_RESPONSE' || lastErr.code === 'AI_SCHEMA_VALIDATION_FAILED';

        if (isRetryableValidation && attemptIdx < maxAttempts) {
          await safeWriteLog(
            {
              operation,
              courseId,
              attemptId,
              provider: config.provider,
              model: config.model,
              promptVersion,
              status: 'VALIDATION_RETRY',
              attemptCount: attemptIdx,
              latencyMs: Date.now() - startedAt,
              errorCode: lastErr.code,
              errorMessage: lastErr.message,
            },
            logWriter
          );
          continue;
        }

        await safeWriteLog(
          {
            operation,
            courseId,
            attemptId,
            provider: config.provider,
            model: config.model,
            promptVersion,
            status: 'FAILED',
            attemptCount: attemptIdx,
            latencyMs: Date.now() - startedAt,
            errorCode: lastErr.code,
            errorMessage: lastErr.message,
          },
          logWriter
        );
        throw lastErr;
      }
    }

    throw lastErr;
  };

  try {
    return await queue.enqueue(runQueuedCall, {
      maxConcurrency: config.maxConcurrency,
      maxQueue: config.maxQueue,
      signal,
    });
  } catch (err) {
    if (err instanceof AiProviderError && err.code === 'AI_QUEUE_FULL') {
      await safeWriteLog(
        {
          operation,
          courseId,
          attemptId,
          provider: config.provider,
          model: config.model,
          promptVersion,
          status: 'FAILED',
          attemptCount: 1,
          latencyMs: 0,
          errorCode: err.code,
          errorMessage: err.message,
        },
        logWriter
      );
    }
    throw err;
  }
}

module.exports = {
  AiProviderError,
  resolveProviderConfig,
  isLocalhostUrl,
  createBoundedFifoQueue,
  defaultOllamaQueue,
  parseStrictJson,
  generateStructuredJson,
};
