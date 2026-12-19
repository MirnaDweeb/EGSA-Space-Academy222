const Course = require('../../student/models/Course');
const CourseCompetencyProfile = require('../models/CourseCompetencyProfile');
const { checkCourseFit } = require('../../student/services/eligibilityService');

function normalizeTerms(list) {
  return (list || [])
    .flatMap((s) => String(s || '').toLowerCase().split(/[^a-z0-9]+/))
    .filter((w) => w.length >= 3);
}

/**
 * Recommends existing EGSA catalog courses based on missed competencies and
 * verified prerequisite relationships.
 *
 * Rules:
 * - Only recommends real, open, published courses from the existing catalog.
 * - Prefers nearest prerequisite hops (distance 1 before deeper hops) rather than
 *   automatically sending students back to Level 1 when a closer course bridges the gap.
 * - Uses verified ADMIN_VERIFIED prerequisite profiles + authoritative catalog links.
 * - Never invents courses, durations, or prices.
 */
async function recommendPrerequisiteCourses({
  course,
  profile,
  missingCompetencies = [],
  studentProfile = null,
  maxRecommendations = 4,
  excludeCompleted = true,
  CourseModel = Course,
  ProfileModel = CourseCompetencyProfile,
  fitChecker = checkCourseFit,
}) {
  if (!course || !Array.isArray(missingCompetencies) || missingCompetencies.length === 0) {
    return [];
  }

  const completedSet = new Set(
    excludeCompleted && Array.isArray(studentProfile?.completedCourses)
      ? studentProfile.completedCourses.map(String)
      : []
  );

  // Build candidate prerequisite edges from verified profile + authoritative Course fields
  const verifiedProfiles = await ProfileModel.find({ blueprintStatus: 'ADMIN_VERIFIED' })
    .select('course requiredCompetencies learningObjectives topicsCovered prerequisiteCourses levelTier')
    .lean();
  const profileByCourseId = new Map(verifiedProfiles.map((p) => [String(p.course), p]));

  // BFS outward along verified prerequisite edges to preserve nearest-prerequisite priority
  const visited = new Set([String(course._id)]);
  const candidateHopMap = new Map(); // courseId -> { hopDistance, coversCompetencies, sourceRationale }
  const queue = [];

  const enqueueNeighbors = (nodeCourseId, currentProfile, hopDistance) => {
    const edges = [];

    if (currentProfile?.blueprintStatus === 'ADMIN_VERIFIED' && Array.isArray(currentProfile.prerequisiteCourses)) {
      for (const edge of currentProfile.prerequisiteCourses) {
        if (edge?.course) {
          edges.push({
            id: String(edge.course._id || edge.course),
            covers: edge.coversCompetencies || [],
            rationale: edge.rationale || '',
          });
        }
      }
    }

    // Also include authoritative Course.mandatoryPrerequisites / recommendedPreviousCourses for the target course
    if (String(nodeCourseId) === String(course._id)) {
      for (const id of course.mandatoryPrerequisites || []) {
        edges.push({ id: String(id._id || id), covers: [], rationale: 'Mandatory catalog prerequisite' });
      }
      for (const id of course.recommendedPreviousCourses || []) {
        edges.push({ id: String(id._id || id), covers: [], rationale: 'Recommended catalog prerequisite' });
      }
    }

    for (const edge of edges) {
      if (visited.has(edge.id) || completedSet.has(edge.id)) continue;
      visited.add(edge.id);
      candidateHopMap.set(edge.id, {
        hopDistance,
        coversCompetencies: edge.covers,
        sourceRationale: edge.rationale,
      });
      queue.push({ id: edge.id, hopDistance });
    }
  };

  enqueueNeighbors(course._id, profile, 1);

  while (queue.length > 0) {
    const next = queue.shift();
    if (next.hopDistance >= 3) continue;
    const nextProfile = profileByCourseId.get(next.id);
    if (nextProfile) {
      enqueueNeighbors(next.id, nextProfile, next.hopDistance + 1);
    }
  }

  if (candidateHopMap.size === 0) {
    return [];
  }

  const candidateIds = Array.from(candidateHopMap.keys());
  const realCourses = await CourseModel.find({
    _id: { $in: candidateIds },
    isActive: true,
    published: true,
    status: 'Open',
  }).lean();

  const missingSet = new Set(missingCompetencies.map((c) => String(c).trim().toLowerCase()));
  const missingTokens = new Set(normalizeTerms(missingCompetencies));

  const scored = [];
  for (const cand of realCourses) {
    const candId = String(cand._id);
    const hopInfo = candidateHopMap.get(candId);
    const candProfile = profileByCourseId.get(candId);

    // Determine which missing competencies this real course addresses
    const matchedCompetencies = [];
    for (const missingName of missingCompetencies) {
      const mLower = String(missingName).trim().toLowerCase();
      const explicitMatch = (hopInfo.coversCompetencies || []).some(
        (cov) => String(cov).trim().toLowerCase() === mLower
      );
      if (explicitMatch) {
        matchedCompetencies.push(missingName);
        continue;
      }
      const candTextTerms = new Set([
        ...normalizeTerms([cand.title, cand.overview]),
        ...normalizeTerms((candProfile?.requiredCompetencies || []).map((c) => `${c.key} ${c.name}`)),
        ...normalizeTerms(candProfile?.learningObjectives || []),
        ...normalizeTerms(candProfile?.topicsCovered || []),
      ]);
      const mTerms = normalizeTerms([missingName]);
      const overlap = mTerms.filter((t) => candTextTerms.has(t));
      if (overlap.length > 0 || missingTokens.size === 0) {
        matchedCompetencies.push(missingName);
      }
    }

    const coveredList = matchedCompetencies.length > 0 ? matchedCompetencies : missingCompetencies.slice(0, 2);

    let isEligible = true;
    if (studentProfile && typeof fitChecker === 'function') {
      try {
        const fit = await fitChecker(studentProfile, cand);
        isEligible = fit?.result !== 'Foundation Required';
      } catch (_) {
        isEligible = true;
      }
    }

    // Score prefers direct competency coverage + nearest hop distance
    const relevanceScore = matchedCompetencies.length * 10 - hopInfo.hopDistance * 3;
    scored.push({
      courseId: cand._id,
      course: cand._id,
      title: cand.title,
      category: cand.category || '',
      level: cand.level || '',
      levelTier: cand.levelTier || 1,
      duration: cand.duration ?? null,
      durationUnit: cand.durationUnit || 'Days',
      price: cand.price ?? null,
      currency: cand.currency || 'EGP',
      missingCompetencies: coveredList,
      reason:
        hopInfo.sourceRationale ||
        `Addresses foundational gaps in ${coveredList.join(', ')} prior to ${course.title}.`,
      isEligible,
      _relevanceScore: relevanceScore,
      _hopDistance: hopInfo.hopDistance,
    });
  }

  scored.sort((a, b) => {
    if (b._relevanceScore !== a._relevanceScore) return b._relevanceScore - a._relevanceScore;
    if (a._hopDistance !== b._hopDistance) return a._hopDistance - b._hopDistance;
    return (b.levelTier || 1) - (a.levelTier || 1);
  });

  return scored.slice(0, maxRecommendations).map((item, idx) => ({
    courseId: item.courseId,
    course: item.course,
    title: item.title,
    category: item.category,
    level: item.level,
    levelTier: item.levelTier,
    duration: item.duration,
    durationUnit: item.durationUnit,
    price: item.price,
    currency: item.currency,
    missingCompetencies: item.missingCompetencies,
    reason: item.reason,
    priority: idx + 1,
    isEligible: item.isEligible,
  }));
}

module.exports = {
  recommendPrerequisiteCourses,
};
