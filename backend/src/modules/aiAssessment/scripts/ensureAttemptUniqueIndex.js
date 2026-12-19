if (process.env.STUDENT_MIGRATION_MONGO_URI) {
  process.env.STUDENT_MONGO_URI = process.env.STUDENT_MIGRATION_MONGO_URI;
}

const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '../../../../.env') });

const { initDatabases, closeDatabases } = require('../../../config/database');
const AiAssessmentAttempt = require('../models/AiAssessmentAttempt');

function parseArgs(argv = process.argv.slice(2)) {
  const args = {
    mode: 'ensure',
    allowOfflineDropRebuild: false,
    confirmAppStopped: false,
    expireOverdueConflicts: false,
    verifyOnly: false,
  };
  for (const token of argv) {
    if (token === '--mode=rebuild') args.mode = 'rebuild';
    else if (token === '--mode=ensure') args.mode = 'ensure';
    else if (token === '--offline-app-stopped') args.allowOfflineDropRebuild = true;
    else if (token === '--confirm-no-http-traffic') args.confirmAppStopped = true;
    else if (token === '--expire-overdue') args.expireOverdueConflicts = true;
    else if (token === '--verify-only') args.verifyOnly = true;
  }
  return args;
}

async function runMigration(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  await initDatabases();
  try {
    const topo = await AiAssessmentAttempt.detectTransactionSupport();
    if (opts.verifyOnly) {
      const readiness = await AiAssessmentAttempt.verifyActiveAttemptIndexReady();
      const duplicates = await AiAssessmentAttempt.findDuplicateActiveAttempts();
      return { topology: topo, verifyOnly: true, readiness, duplicates };
    }

    const result = await AiAssessmentAttempt.ensureActiveAttemptUniqueIndex({
      mode: opts.mode,
      allowOfflineDropRebuild: opts.allowOfflineDropRebuild,
      confirmAppStopped: opts.confirmAppStopped,
      expireOverdueConflicts: opts.expireOverdueConflicts,
    });
    return { topology: topo, verifyOnly: false, result };
  } finally {
    await closeDatabases();
  }
}

if (require.main === module) {
  runMigration()
    .then((summary) => {
      console.log(JSON.stringify(summary, null, 2));
      if (summary.verifyOnly) {
        process.exit(summary.readiness?.ready && summary.duplicates.length === 0 ? 0 : 1);
      }
      const okStatuses = new Set(['CREATED', 'ALREADY_EXISTS']);
      process.exit(okStatuses.has(summary.result?.status) ? 0 : 1);
    })
    .catch((err) => {
      console.error(
        JSON.stringify({
          error: true,
          code: err?.code || 'MIGRATION_FAILED',
          message: err?.message || 'Unknown migration failure.',
        })
      );
      process.exit(1);
    });
}

module.exports = { parseArgs, runMigration };
