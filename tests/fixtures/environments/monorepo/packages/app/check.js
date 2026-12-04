// The fixture's whole test suite: it needs the locked dependency, says which check ran and where, and fails on request.
// Each check appends one line to .sequence in the directory it runs in, which is how the integration test sees the order.
const { appendFileSync } = require('node:fs');
const { basename } = require('node:path');
const step = process.argv[2];
if (require('localdep').VALUE !== 42) {
  console.error('localdep is not the package the lockfile pins');
  process.exit(1);
}
appendFileSync('.sequence', `check:${step}@${basename(process.cwd())}\n`);
if (step === 'fail') process.exit(3);
