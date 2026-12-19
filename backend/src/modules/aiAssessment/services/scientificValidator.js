/**
 * scientificValidator.js
 *
 * Pure, deterministic scientific, mathematical, completeness, and consistency checks
 * for AI-generated & admin-verified EGSA Space Academy assessment questions.
 *
 * Contains zero database or provider dependencies so it can be shared safely by
 * questionGenService (hard rejection before persistence/attempt creation) and
 * gradingService (non-destructive quality flagging during evaluation).
 */

const EMBEDDED_CHOICE_BLOCK_PATTERN = /(?:^|\s)[Aa]\)\s+\S.{2,160}\s+[Bb]\)\s+\S/;
const FRAGILE_POSITIONAL_OPTION_REF_PATTERN =
  /\b(?:options?|choices?)\s*(?:[0-4]|[A-D])\b|\b(?:first|second|third|fourth|fifth|last)\s+(?:option|choice)\b/i;
const INCOMPLETE_TF_START_PATTERN =
  /^(?:true\s+or\s+false\s*[:\-]\s*)?(?:which\s+of\s+the\s+following|which\s+statements?\s+(?:is|are)|choose\s+(?:the|all)|select\s+(?:the|all)|pick\s+(?:the|all)|identify\s+which|what\s+(?:is|are)\s+the\s+following)\b/i;
const INTERROGATIVE_OPEN_TF_PATTERN = /^(?:true\s+or\s+false\s*[:\-]\s*)?(?:which|what|who|how\s+many|how\s+much)\b.*\?\s*$/i;
const TF_OTHER_OPTIONS_PATTERN = /\b(?:the\s+other\s+options?|other\s+choices?)\b/i;
const DEBUNK_OR_NEGATION_PATTERN =
  /\b(?:not|no|never|neither|nor|cannot|can't|doesn't|does\s+not|do\s+not|don't|isn't|is\s+not|aren't|are\s+not|won't|will\s+not|false|incorrect|wrong|erroneous|invalid|untrue|misconception|myth|fallacy|flawed|mistaken|contrary\s+to|rather\s+than|instead\s+of|disproves?|refutes?)\b/i;

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'which', 'what', 'when', 'where',
  'from', 'into', 'does', 'are', 'was', 'were', 'how', 'why', 'can', 'not',
  'between', 'about', 'following', 'true', 'false', 'select', 'choose',
]);

class ScientificValidationError extends Error {
  constructor(code, message, statusCode = 400) {
    super(message);
    this.name = 'ScientificValidationError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

function normalizeText(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function computeContentTokens(text) {
  const norm = normalizeText(text);
  if (!norm) return [];
  return Array.from(
    new Set(
      norm
        .split(' ')
        .map((w) => (w.length > 4 && w.endsWith('s') && !w.endsWith('ss') && !w.endsWith('us') ? w.slice(0, -1) : w))
        .filter((w) => w.length >= 3 && !STOP_WORDS.has(w))
    )
  );
}

function stripChoiceLabelPrefix(text) {
  return String(text || '')
    .trim()
    .replace(/^(?:[A-Da-d][\)\.]\s+|[1-5][\)\.]\s+)/, '')
    .trim();
}

function canonicalizeSimpleEquation(optText) {
  const clean = stripChoiceLabelPrefix(optText).replace(/\s+/g, '');
  const eqMatch = clean.match(/^([A-Za-z][A-Za-z0-9_]*)=([A-Za-z0-9_.*/+-]+)$/);
  if (!eqMatch) return '';
  const lhs = eqMatch[1].toUpperCase();
  const rhs = eqMatch[2].toUpperCase();
  if (rhs.includes('*') && !rhs.includes('/') && !rhs.includes('+') && !rhs.includes('-')) {
    const factors = rhs.split('*').filter(Boolean).sort();
    return `${lhs}=${factors.join('*')}`;
  }
  return `${lhs}=${rhs}`;
}

function parseLengthInMeters(text) {
  const m = String(text || '').match(
    /(-?\d+(?:\.\d+)?)\s*(km|kilometers?|cm|centimeters?|mm|millimeters?|m|meters?)\b/i
  );
  if (!m) return null;
  const val = Number(m[1]);
  if (!Number.isFinite(val) || val <= 0) return null;
  const unit = m[2].toLowerCase();
  if (unit.startsWith('km') || unit.startsWith('kilometer')) return val * 1000;
  if (unit.startsWith('cm') || unit.startsWith('centimeter')) return val * 0.01;
  if (unit.startsWith('mm') || unit.startsWith('millimeter')) return val * 0.001;
  return val;
}

function parseFrequencyInHz(text) {
  const m = String(text || '').match(/(\d+(?:\.\d+)?)\s*(GHz|MHz|kHz|Hz)\b/i);
  if (!m) return null;
  const val = Number(m[1]);
  if (!Number.isFinite(val) || val <= 0) return null;
  const unit = m[2].toLowerCase();
  if (unit === 'ghz') return val * 1e9;
  if (unit === 'mhz') return val * 1e6;
  if (unit === 'khz') return val * 1e3;
  return val;
}

function parseDCParams(promptText) {
  const p = String(promptText || '');
  const vMatch = p.match(/(\d+(?:\.\d+)?)\s*(?:V|Volts?)\b/i);
  const iMatch = p.match(/(\d+(?:\.\d+)?)\s*(?:A|Amps?|Amperes?)\b/i);
  const rMatch = p.match(/(\d+(?:\.\d+)?)\s*(?:Ω|ohms?)\b/i);
  return {
    volts: vMatch ? Number(vMatch[1]) : null,
    amps: iMatch ? Number(iMatch[1]) : null,
    ohms: rMatch ? Number(rMatch[1]) : null,
  };
}

function getSelectedOptionSet(type, correctOptionIndex = null, correctOptionIndices = []) {
  if (type === 'MCQ' && Number.isInteger(correctOptionIndex)) {
    return new Set([correctOptionIndex]);
  }
  if (type === 'MULTI_SELECT' && Array.isArray(correctOptionIndices)) {
    return new Set(correctOptionIndices.filter(Number.isInteger));
  }
  return new Set();
}

/**
 * Validates question completeness, mathematical formulas, physical relationships,
 * option formatting, and answer-key <-> explanation consistency.
 * Throws ScientificValidationError on any deterministic violation.
 */
function assertQuestionScientificallyValid(
  {
    type,
    prompt,
    options = [],
    correctOptionIndex = null,
    correctOptionIndices = [],
    correctBoolean = null,
    explanation = '',
  },
  { checkExplanation = true } = {}
) {
  const p = String(prompt || '').trim();
  const exp = String(explanation || '').trim();
  const pLower = p.toLowerCase();
  const expLower = exp.toLowerCase();

  // 1. Embedded inline option block inside prompt (corrupts option shuffling)
  if (EMBEDDED_CHOICE_BLOCK_PATTERN.test(p)) {
    throw new ScientificValidationError(
      'QUESTION_CLARITY_FAILED',
      'Question prompt must not embed A) B) C) D) options inline.'
    );
  }

  // 2. Fragile positional references in explanation ("option 0", "choice C") break after option shuffling
  if (checkExplanation && FRAGILE_POSITIONAL_OPTION_REF_PATTERN.test(exp)) {
    throw new ScientificValidationError(
      'ANSWER_EXPLANATION_MISMATCH',
      'Explanation must reference answer concepts or values rather than option positions ("option 0", "choice A").'
    );
  }

  // 3. TRUE_FALSE completeness & polarity agreement (e.g. Q8 incomplete prompt rejection)
  if (type === 'TRUE_FALSE') {
    if (
      INCOMPLETE_TF_START_PATTERN.test(p) ||
      INTERROGATIVE_OPEN_TF_PATTERN.test(p) ||
      /\b(?:select|choose)\s+all\s+that\s+apply\b/i.test(p)
    ) {
      throw new ScientificValidationError(
        'INCOMPLETE_TRUE_FALSE',
        'TRUE_FALSE prompt must be a complete declarative statement rather than an open MCQ-style prompt.'
      );
    }
    if (checkExplanation && TF_OTHER_OPTIONS_PATTERN.test(exp)) {
      throw new ScientificValidationError(
        'ANSWER_EXPLANATION_MISMATCH',
        'TRUE_FALSE explanation cannot reference "other options".'
      );
    }
    if (checkExplanation && exp) {
      const startsFalse =
        /^\s*(?:false|incorrect|wrong)\b[.,:\s-]/i.test(exp) && !/not\s+false/i.test(exp.slice(0, 30));
      const startsTrue =
        /^\s*(?:true|correct)\b[.,:\s-]/i.test(exp) && !/not\s+true/i.test(exp.slice(0, 30));
      if ((startsFalse && correctBoolean === true) || (startsTrue && correctBoolean === false)) {
        throw new ScientificValidationError(
          'ANSWER_EXPLANATION_MISMATCH',
          'TRUE_FALSE explanation opening verdict contradicts correctBoolean.'
        );
      }
      if (
        (/\bstatement\s+is\s+(?:false|incorrect)\b/i.test(exp) && correctBoolean === true) ||
        (/\bstatement\s+is\s+(?:true|correct)\b/i.test(exp) && correctBoolean === false)
      ) {
        throw new ScientificValidationError(
          'ANSWER_EXPLANATION_MISMATCH',
          'TRUE_FALSE explanation verdict contradicts correctBoolean.'
        );
      }
    }
  }

  // 4. Algebraically identical/commutative equation distractors in MCQ / MULTI_SELECT
  if (type === 'MCQ' || type === 'MULTI_SELECT') {
    const eqMap = new Map();
    for (const opt of options) {
      const canon = canonicalizeSimpleEquation(opt);
      if (canon && eqMap.has(canon)) {
        throw new ScientificValidationError(
          'AMBIGUOUS_OPTIONS',
          `Options "${eqMap.get(canon)}" and "${opt}" are algebraically identical equations.`
        );
      }
      if (canon) eqMap.set(canon, opt);
    }
  }

  const selectedSet = getSelectedOptionSet(type, correctOptionIndex, correctOptionIndices);
  const selectedTexts = options.filter((_, idx) => selectedSet.has(idx));

  // 5. DC Circuits & Electrical Power deterministic formula verification (P = V * I, I = V / R)
  const dc = parseDCParams(p);
  if (Number.isFinite(dc.volts) && (Number.isFinite(dc.amps) || (Number.isFinite(dc.ohms) && dc.ohms > 0))) {
    const expectedAmps = Number.isFinite(dc.amps) ? dc.amps : dc.volts / dc.ohms;
    const expectedWatts = Math.round(dc.volts * expectedAmps * 1000) / 1000;

    if (type === 'MCQ' || type === 'MULTI_SELECT') {
      for (let idx = 0; idx < options.length; idx += 1) {
        const opt = options[idx];
        const optLower = opt.toLowerCase();
        const isNegated = /\bnot\b/i.test(optLower);
        const isSelected = selectedSet.has(idx);

        if (isSelected && /\bpower\b/i.test(optLower) && /\bjoules?\b|\d\s*j\b/i.test(optLower)) {
          throw new ScientificValidationError(
            'SCIENTIFIC_VALIDATION_FAILED',
            'Power must be expressed in Watts (W), not Joules (J).'
          );
        }

        const wattMatch =
          opt.match(/\bpower(?:\s+output|\s+consumed|\s+supplied)?\s+(?:is|equals|=)\s*(?:not\s+)?(\d+(?:\.\d+)?)\s*(?:W|Watts?)\b/i) ||
          opt.match(/^\s*(\d+(?:\.\d+)?)\s*(?:W|Watts?)\s*$/i);
        if (wattMatch) {
          const optWatts = Number(wattMatch[1]);
          const matchesPower = Math.abs(optWatts - expectedWatts) <= Math.max(0.05, expectedWatts * 0.01);
          const stmtTrue = isNegated ? !matchesPower : matchesPower;
          if (isSelected && !stmtTrue) {
            throw new ScientificValidationError(
              'SCIENTIFIC_VALIDATION_FAILED',
              `Incorrect power calculation marked correct: expected ${expectedWatts}W from P = V * I, got option "${opt}".`
            );
          }
          if (type === 'MULTI_SELECT' && !isSelected && stmtTrue) {
            throw new ScientificValidationError(
              'ANSWER_EXPLANATION_MISMATCH',
              `True electrical statement "${opt}" was omitted from correctOptionIndices.`
            );
          }
        }

        if (type === 'MULTI_SELECT' && !isNegated) {
          const vOpt = opt.match(/\bvoltage\s+(?:is|equals|=)\s*(\d+(?:\.\d+)?)\s*(?:V|Volts?)\b/i);
          if (vOpt && Math.abs(Number(vOpt[1]) - dc.volts) < 0.01 && !isSelected) {
            throw new ScientificValidationError(
              'ANSWER_EXPLANATION_MISMATCH',
              `Prompt-given voltage statement "${opt}" must be included in correctOptionIndices.`
            );
          }
          const aOpt = opt.match(/\bcurrent\s+(?:is|equals|=)\s*(\d+(?:\.\d+)?)\s*(?:A|Amps?|Amperes?)\b/i);
          if (aOpt && Math.abs(Number(aOpt[1]) - expectedAmps) < 0.01 && !isSelected) {
            throw new ScientificValidationError(
              'ANSWER_EXPLANATION_MISMATCH',
              `Prompt-given current statement "${opt}" must be included in correctOptionIndices.`
            );
          }
        }
      }
    } else if (type === 'TRUE_FALSE') {
      const tfPower = p.match(
        /\bpower(?:\s+output|\s+consumed|\s+supplied)?\s+(?:is|equals|=|of)\s*(\d+(?:\.\d+)?)\s*(?:W|Watts?)\b/i
      );
      if (tfPower) {
        const claimedWatts = Number(tfPower[1]);
        const shouldBeTrue = Math.abs(claimedWatts - expectedWatts) <= Math.max(0.05, expectedWatts * 0.01);
        if (correctBoolean !== shouldBeTrue) {
          throw new ScientificValidationError(
            'SCIENTIFIC_VALIDATION_FAILED',
            `TRUE_FALSE power truth value disagrees with P = V * I (${expectedWatts}W).`
          );
        }
      }
    }
  }

  // 6. Electromagnetic wavelength verification (lambda = c / f, c = 3e8 m/s)
  if (/\bwavelength\b/i.test(pLower) && /\bfrequency\b|\bghz\b|\bmhz\b|\bkhz\b/i.test(pLower)) {
    const fHz = parseFrequencyInHz(p);
    if (fHz && type === 'MCQ') {
      const expectedLambdaM = 3e8 / fHz;
      const chosenM = parseLengthInMeters(options[correctOptionIndex] || '');
      if (chosenM !== null && Math.abs(chosenM - expectedLambdaM) / expectedLambdaM > 0.05) {
        throw new ScientificValidationError(
          'SCIENTIFIC_VALIDATION_FAILED',
          `Wavelength answer "${options[correctOptionIndex]}" disagrees with lambda = c / f (${expectedLambdaM} m).`
        );
      }
    }
  }

  // 7. RF Carrier Frequency vs Bandwidth under-determination & misconception guard (Q9)
  const asksBandwidth =
    /\b(?:maximum|minimum|required|needed|what\s+is\s+the)\s+bandwidth\b/i.test(pLower) ||
    (/\bbandwidth\s+required\b/i.test(pLower) && /\bfrequency\b/i.test(pLower));
  const hasBandwidthDeterminant =
    /\b(?:data\s*rate|bit\s*rate|bps|kbps|mbps|gbps|baud|symbol\s*rate|sampling\s*rate|modulation|nyquist|shannon|channel\s*width|passband)\b/i.test(
      pLower
    );
  if (asksBandwidth && parseFrequencyInHz(p) && !hasBandwidthDeterminant) {
    throw new ScientificValidationError(
      'UNDERDETERMINED_QUESTION',
      'Bandwidth cannot be determined solely from carrier frequency and line-of-sight distance without data/symbol rate or modulation.'
    );
  }
  if (checkExplanation && exp) {
    const expSentences = exp
      .split(/(?<=[.!?])\s+/)
      .map((s) => s.trim())
      .filter(Boolean);
    for (const sentence of expSentences) {
      if (
        /\bbandwidth\s+(?:is\s+)?(?:typically\s+|usually\s+|generally\s+|often\s+|always\s+)?(?:the\s+same\s+as|equal\s+to)\s+(?:the\s+)?(?:carrier\s+)?frequency\b/i.test(
          sentence
        ) &&
        !DEBUNK_OR_NEGATION_PATTERN.test(sentence)
      ) {
        throw new ScientificValidationError(
          'SCIENTIFIC_VALIDATION_FAILED',
          'Scientifically invalid claim: carrier frequency is not equal to signal bandwidth.'
        );
      }
    }
  }

  // 8. Orbital mechanics & gravity physics checks (Q6, Q10 & sibling orbital inaccuracies)
  const checkSingleSentenceClaim = (sentence, contextLabel) => {
    const t = String(sentence || '').toLowerCase();
    const isDebunked = DEBUNK_OR_NEGATION_PATTERN.test(t);

    if (
      /\bspends?\s+more\s+time\s+(?:closer|near(?:er)?)\s+to\s+(?:earth|the\s+earth|periapsis|perigee)\b/i.test(t) &&
      !isDebunked
    ) {
      throw new ScientificValidationError(
        'SCIENTIFIC_VALIDATION_FAILED',
        `${contextLabel} violates Kepler's Second Law (a satellite moves fastest at periapsis and spends more time near apoapsis).`
      );
    }
    if (
      (/\bhigher\s+altitude.{0,65}\bstronger\s+gravitation/i.test(t) ||
        /\bfarther\s+from\s+(?:earth|the\s+center).{0,65}\bstronger\s+gravitation/i.test(t)) &&
      !isDebunked
    ) {
      throw new ScientificValidationError(
        'SCIENTIFIC_VALIDATION_FAILED',
        `${contextLabel} violates Newton's law of gravitation (gravitational attraction weakens with increasing altitude).`
      );
    }
    if (
      (/\baltitude\s+increases?.{0,70}(?:more\s+elliptical|eccentricity\s+increases?)/i.test(t) ||
        /\bmake(?:s)?\s+(?:an\s+|the\s+)?orbit\s+more\s+elliptical\b/i.test(t)) &&
      !isDebunked
    ) {
      throw new ScientificValidationError(
        'SCIENTIFIC_VALIDATION_FAILED',
        `${contextLabel} falsely claims increasing altitude automatically makes an orbit more elliptical.`
      );
    }
    if (
      /\bescape\s+velocity\s+is\s+(?:twice|two\s+times|half|four\s+times)\s+(?:the\s+)?speed\s+of\b/i.test(t) &&
      !isDebunked &&
      !/\bsqrt|\u221a|1\.41/i.test(t)
    ) {
      throw new ScientificValidationError(
        'SCIENTIFIC_VALIDATION_FAILED',
        `${contextLabel} states an incorrect escape-to-circular velocity ratio (exact ratio is sqrt(2)).`
      );
    }
  };

  const checkClaimStatement = (text, contextLabel, perSentence = false) => {
    if (!perSentence) {
      checkSingleSentenceClaim(text, contextLabel);
      return;
    }
    const sentences = String(text || '')
      .split(/(?<=[.!?])\s+/)
      .map((s) => s.trim())
      .filter(Boolean);
    for (const sentence of sentences) {
      checkSingleSentenceClaim(sentence, contextLabel);
    }
  };

  for (const sText of selectedTexts) {
    checkClaimStatement(sText, 'Selected correct answer', false);
  }
  if (type === 'TRUE_FALSE' && correctBoolean === true) {
    checkClaimStatement(p, 'TRUE_FALSE true statement', false);
  }
  if (checkExplanation && exp) {
    checkClaimStatement(exp, 'Explanation', true);
    const expSentences = exp
      .split(/(?<=[.!?])\s+/)
      .map((s) => s.trim())
      .filter(Boolean);
    for (const sentence of expSentences) {
      if (
        /\bfree-space\s+path\s+loss\s+is\s+inversely\s+proportional\s+to\s+(?:the\s+square\s+of\s+)?(?:the\s+)?(?:carrier\s+)?frequency\b/i.test(
          sentence
        ) &&
        !DEBUNK_OR_NEGATION_PATTERN.test(sentence)
      ) {
        throw new ScientificValidationError(
          'SCIENTIFIC_VALIDATION_FAILED',
          'Explanation misstates Free-Space Path Loss scaling (FSPL increases with frequency squared and distance squared).'
        );
      }
    }
  }

  // 9. Satellite block-diagram taxonomy ambiguity check (Q4)
  if (
    type === 'MULTI_SELECT' &&
    /\bsatellite'?s?\s+block\s+diagram\b/i.test(pLower) &&
    !/\b(?:bus[\s-]+only|support[\s-]+only|exclud(?:e|ing)\s+payload)\b/i.test(pLower)
  ) {
    const payloadIdx = options.findIndex((o) => /\bmission\s+payload\b/i.test(o));
    const thermalIdx = options.findIndex((o) => /\bthermal\s+control\b/i.test(o));
    if (payloadIdx !== -1 && !selectedSet.has(payloadIdx)) {
      throw new ScientificValidationError(
        'AMBIGUOUS_QUESTION',
        'Satellite block diagram questions must either include Mission Payload or explicitly scope to bus support subsystems only.'
      );
    }
    if (
      checkExplanation &&
      thermalIdx !== -1 &&
      selectedSet.has(thermalIdx) &&
      /\bthermal\s+control\b[^.]{0,60}\bmission-specific\b/i.test(expLower)
    ) {
      throw new ScientificValidationError(
        'ANSWER_EXPLANATION_MISMATCH',
        'Thermal Control explanation contradicts selected correctOptionIndices.'
      );
    }
  }

  // 10. MCQ explanation-to-correct-option grounding check (catches Q6-style inverted index keys)
  if (checkExplanation && exp && type === 'MCQ' && Number.isInteger(correctOptionIndex) && options[correctOptionIndex]) {
    const chosenTokens = computeContentTokens(options[correctOptionIndex]);
    const expTokenSet = new Set(computeContentTokens(exp));
    const chosenHits = chosenTokens.filter((t) => expTokenSet.has(t)).length;
    const chosenRatio = chosenTokens.length > 0 ? chosenHits / chosenTokens.length : 1;

    if (chosenTokens.length >= 4 && chosenRatio < 0.35) {
      let bestOtherRatio = 0;
      for (let i = 0; i < options.length; i += 1) {
        if (i === correctOptionIndex) continue;
        const otherTokens = computeContentTokens(options[i]);
        if (otherTokens.length < 4) continue;
        const otherHits = otherTokens.filter((t) => expTokenSet.has(t)).length;
        const ratio = otherHits / otherTokens.length;
        if (ratio > bestOtherRatio) bestOtherRatio = ratio;
      }
      if (bestOtherRatio >= 0.65 && bestOtherRatio >= chosenRatio + 0.3) {
        throw new ScientificValidationError(
          'ANSWER_EXPLANATION_MISMATCH',
          'Explanation strongly supports a different option than correctOptionIndex.'
        );
      }
    }
  }
}

/**
 * Non-throwing wrapper for evaluation-time quality flagging without mutating stored answer keys.
 */
function inspectQuestionQualityIssue(question) {
  if (!question || typeof question !== 'object') return null;
  if (question.type === 'SHORT_ANSWER') return null;
  try {
    assertQuestionScientificallyValid(question, { checkExplanation: Boolean(String(question.explanation || '').trim()) });
    return null;
  } catch (err) {
    return {
      code: err.code || 'QUESTION_QUALITY_FLAGGED',
      message: err.message || 'Question failed consistency check.',
    };
  }
}

module.exports = {
  ScientificValidationError,
  stripChoiceLabelPrefix,
  canonicalizeSimpleEquation,
  parseLengthInMeters,
  parseFrequencyInHz,
  parseDCParams,
  assertQuestionScientificallyValid,
  inspectQuestionQualityIssue,
};
