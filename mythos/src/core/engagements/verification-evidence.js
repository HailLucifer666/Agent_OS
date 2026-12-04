'use strict';

const { createHash } = require('node:crypto');

function planRevision(record) {
  return createHash('sha256').update(JSON.stringify(record.plan)).digest('hex');
}

function canComplete(stages, checks) {
  return stages.length > 0 && checks.length === stages.length && stages.every((stage, index) => {
    const check = checks[index];
    return check.stageId === stage.id && (check.outcome === 'passed' ||
      (check.outcome === 'skipped-optional' && stage.verification?.required === false));
  });
}

function verificationSummary(record, checks) {
  // Every outcome is counted. `repaired` is the lifetime repair spend, not a
  // per-sweep figure, so a completion summary that omitted skips could read
  // "0 passed, 0 failed, 2 repaired" after two optional skips (reviewer
  // finding, 2026-12-04).
  return {
    passed: checks.filter(check => check.outcome === 'passed').length,
    failed: checks.filter(check => check.outcome === 'failed').length,
    skipped: checks.filter(check => check.outcome === 'skipped-optional').length,
    repaired: record.execution.repairBudget?.used || 0
  };
}

module.exports = { planRevision, canComplete, verificationSummary };
