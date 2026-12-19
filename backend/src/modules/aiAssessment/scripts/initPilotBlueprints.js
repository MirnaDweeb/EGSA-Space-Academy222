const { initDatabases, closeDatabases } = require('../../../config/database');
const Course = require('../../student/models/Course');
const CourseCompetencyProfile = require('../models/CourseCompetencyProfile');
const AiAssessmentBlueprint = require('../models/AiAssessmentBlueprint');

// Strictly restricted to the 3 approved UNIVERSITY pilot courses.
const PILOT_COURSE_TITLES = Object.freeze([
  'Satellite Systems Fundamentals',
  'CubeSat Telemetry & Ground Stations',
  'Advanced Satellite EPS',
]);

function slugifyKey(text, fallbackIndex = 1) {
  const slug = String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
  return slug || `competency_${fallbackIndex}`;
}

function resolveDraftDistributions(levelTier = 1) {
  if (levelTier >= 4) {
    return {
      questionCount: 12,
      timeLimitMinutes: 20,
      passingThreshold: 70,
      typeDistribution: { mcq: 10, multiSelect: 0, trueFalse: 2, shortAnswer: 0 },
      difficultyDistribution: { easy: 3, medium: 6, hard: 3 },
    };
  }
  if (levelTier === 2) {
    return {
      questionCount: 12,
      timeLimitMinutes: 18,
      passingThreshold: 70,
      typeDistribution: { mcq: 10, multiSelect: 0, trueFalse: 2, shortAnswer: 0 },
      difficultyDistribution: { easy: 4, medium: 6, hard: 2 },
    };
  }
  return {
    questionCount: 12,
    timeLimitMinutes: 18,
    passingThreshold: 70,
    typeDistribution: { mcq: 10, multiSelect: 0, trueFalse: 2, shortAnswer: 0 },
    difficultyDistribution: { easy: 6, medium: 5, hard: 1 },
  };
}

/**
 * Builds a DRAFT_AUTO competency profile & blueprint strictly from documented
 * catalog fields on `course`. Never invents objectives, competencies, or prerequisites,
 * and never marks any draft ADMIN_VERIFIED.
 */
function buildPilotDraftForCourse(course) {
  if (!course || !PILOT_COURSE_TITLES.includes(course.title)) {
    throw new Error(`Course "${course?.title || 'unknown'}" is outside the approved 3-course UNIVERSITY pilot allowlist.`);
  }
  if (/crossfit/i.test(course.title)) {
    throw new Error('CrossFit courses are explicitly excluded from the AI assessment pilot.');
  }
  if (course.division !== 'UNIVERSITY') {
    throw new Error(`Course "${course.title}" must belong to UNIVERSITY division (got "${course.division}").`);
  }

  const modules = Array.isArray(course.modules) ? course.modules : [];
  const usedKeys = new Set();
  const requiredCompetencies = [];

  for (let i = 0; i < modules.length; i += 1) {
    const mod = modules[i] || {};
    const title = String(mod.title || '').trim();
    const focus = String(mod.focus || '').trim();
    const activities = Array.isArray(mod.activities)
      ? mod.activities.map((a) => String(a || '').trim()).filter(Boolean)
      : [];

    if (!title && !focus) continue;

    let key = slugifyKey(focus || title, i + 1);
    if (usedKeys.has(key)) {
      key = `${key}_${i + 1}`;
    }
    usedKeys.add(key);

    requiredCompetencies.push({
      key,
      name: title || focus,
      description: activities.length > 0
        ? `${focus ? `[${focus}] ` : ''}${activities.join('; ')}`
        : focus || title,
      weight: 1,
      minimumMastery: 60,
    });
  }

  const reviewReasons = [];
  let learningObjectives = Array.isArray(course.learningObjectives)
    ? course.learningObjectives.map((o) => String(o || '').trim()).filter(Boolean)
    : [];

  if (learningObjectives.length === 0) {
    learningObjectives = modules
      .map((m) => {
        const t = String(m?.title || '').trim();
        const acts = Array.isArray(m?.activities)
          ? m.activities.map((a) => String(a || '').trim()).filter(Boolean)
          : [];
        if (!t) return '';
        return acts.length > 0 ? `${t}: ${acts.join('; ')}` : t;
      })
      .filter(Boolean);
    reviewReasons.push(
      'Catalog learningObjectives[] is empty; draft objectives were derived strictly from documented Course.modules and require Admin review.'
    );
  }

  if (requiredCompetencies.length === 0 || learningObjectives.length === 0) {
    throw new Error(
      `Course "${course.title}" lacks documented modules/objectives in catalog; refusing to invent missing metadata.`
    );
  }

  const topicsCovered = Array.from(
    new Set(modules.map((m) => String(m?.focus || m?.title || '').trim()).filter(Boolean))
  );

  // Map ONLY prerequisites explicitly present on the authoritative Course document.
  const prerequisiteCourses = [];
  const seenPrereqs = new Set();
  for (const rawId of course.mandatoryPrerequisites || []) {
    const id = String(rawId?._id || rawId);
    if (!id || id === String(course._id) || seenPrereqs.has(id)) continue;
    seenPrereqs.add(id);
    prerequisiteCourses.push({
      course: rawId?._id || rawId,
      relationType: 'FOUNDATIONAL',
      coversCompetencies: [],
      rationale: 'Imported directly from Course.mandatoryPrerequisites in catalog.',
      source: 'CATALOG',
    });
  }
  for (const rawId of course.recommendedPreviousCourses || []) {
    const id = String(rawId?._id || rawId);
    if (!id || id === String(course._id) || seenPrereqs.has(id)) continue;
    seenPrereqs.add(id);
    prerequisiteCourses.push({
      course: rawId?._id || rawId,
      relationType: 'RECOMMENDED',
      coversCompetencies: [],
      rationale: 'Imported directly from Course.recommendedPreviousCourses in catalog.',
      source: 'CATALOG',
    });
  }

  if (prerequisiteCourses.length > 0) {
    reviewReasons.push(
      'Prerequisite edges imported directly from catalog Course fields; Admin must verify covered competencies before approval.'
    );
  } else if ((course.levelTier || 1) > 1) {
    reviewReasons.push(
      'Course has no prerequisite links documented in catalog; Admin should confirm prerequisite mapping.'
    );
  }

  reviewReasons.push('Initial DRAFT_AUTO blueprint requires explicit 4-point Admin verification before student access.');

  const dist = resolveDraftDistributions(course.levelTier || 1);

  return {
    profileFields: {
      course: course._id,
      levelTier: course.levelTier || 1,
      category: course.category || 'Space Technologies',
      division: 'UNIVERSITY',
      requiredCompetencies,
      learningObjectives,
      topicsCovered,
      prerequisiteCourses,
      needsAdminReview: true,
      reviewReasons,
      blueprintStatus: 'DRAFT_AUTO',
      approvalChecklist: {
        competenciesReviewed: false,
        learningObjectivesReviewed: false,
        questionBlueprintReviewed: false,
        prerequisitesReviewed: false,
      },
      approvedByAdminId: null,
      approvedAt: null,
      reviewNotes: '',
      isPilotEnabled: true,
    },
    blueprintFields: {
      course: course._id,
      version: 1,
      questionCount: dist.questionCount,
      timeLimitMinutes: dist.timeLimitMinutes,
      typeDistribution: dist.typeDistribution,
      difficultyDistribution: dist.difficultyDistribution,
      passingThreshold: dist.passingThreshold,
      readinessBands: {
        stronglyPreparedMin: 85,
        preparedMin: 70,
        needsImprovementMin: 50,
      },
      shortAnswerRubrics: [],
      isActive: true,
      updatedByAdminId: null,
    },
  };
}

/**
 * Idempotently creates DRAFT_AUTO profiles and blueprints ONLY for the 3 approved
 * UNIVERSITY pilot courses. Never overwrites existing or manually reviewed records,
 * and never sets ADMIN_VERIFIED automatically.
 */
async function initializePilotBlueprints({
  CourseModel = Course,
  ProfileModel = CourseCompetencyProfile,
  BlueprintModel = AiAssessmentBlueprint,
} = {}) {
  const courses = await CourseModel.find({
    title: { $in: PILOT_COURSE_TITLES },
    division: 'UNIVERSITY',
    isActive: true,
    published: true,
    status: 'Open',
  }).lean();

  const summary = {
    created: [],
    skippedExisting: [],
    missingFromCatalog: [],
  };

  const foundTitles = new Set(courses.map((c) => c.title));
  for (const title of PILOT_COURSE_TITLES) {
    if (!foundTitles.has(title)) {
      summary.missingFromCatalog.push(title);
    }
  }

  for (const course of courses) {
    const existingProfile = await ProfileModel.findOne({ course: course._id }).lean();
    const existingBlueprint = await BlueprintModel.findOne({ course: course._id }).lean();

    if (existingProfile || existingBlueprint) {
      summary.skippedExisting.push({
        courseId: String(course._id),
        title: course.title,
        blueprintStatus: existingProfile?.blueprintStatus || 'UNKNOWN',
        needsAdminReview: existingProfile?.needsAdminReview ?? true,
      });
      continue;
    }

    const { profileFields, blueprintFields } = buildPilotDraftForCourse(course);
    const createdProfile = await ProfileModel.create(profileFields);
    const createdBlueprint = await BlueprintModel.create({
      ...blueprintFields,
      competencyProfile: createdProfile._id,
    });

    summary.created.push({
      courseId: String(course._id),
      title: course.title,
      profileId: String(createdProfile._id),
      blueprintId: String(createdBlueprint._id),
      blueprintStatus: createdProfile.blueprintStatus,
      competencyCount: createdProfile.requiredCompetencies.length,
      prerequisiteCount: createdProfile.prerequisiteCourses.length,
    });
  }

  return summary;
}

if (require.main === module) {
  (async () => {
    try {
      await initDatabases();
      const summary = await initializePilotBlueprints();
      console.log('[AI PILOT INIT] Result (DRAFT_AUTO only):', JSON.stringify(summary, null, 2));
      await closeDatabases();
      process.exit(0);
    } catch (err) {
      console.error('[AI PILOT INIT] Failed:', err.message);
      await closeDatabases().catch(() => {});
      process.exit(1);
    }
  })();
}

module.exports = {
  PILOT_COURSE_TITLES,
  slugifyKey,
  resolveDraftDistributions,
  buildPilotDraftForCourse,
  initializePilotBlueprints,
};
