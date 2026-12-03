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
  return {
    passed: checks.filter(check => check.outcome === 'passed').length,
    failed: checks.filter(check => check.outcome === 'failed').length,
    repaired: record.execution.repairBudget?.used || 0
  };
}

module.exports = { planRevision, canComplete, verificationSummary };
