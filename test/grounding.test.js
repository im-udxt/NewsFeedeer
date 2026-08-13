import test from 'node:test';
import assert from 'node:assert/strict';
import { checkGrounding, filterFalsePositiveClaims } from '../dist/llm/grounding.js';

const SOURCE = `NVIDIA today announced the Rubin architecture at its GTC conference.
The company said Rubin delivers 3.4x the inference throughput of Blackwell and ships with 288 GB of HBM4 memory.
Jensen Huang said the first systems will reach customers in the fourth quarter.
Pricing was not disclosed.`;

test('a faithful summary scores fully grounded', () => {
  const summary =
    'NVIDIA announced the Rubin architecture at GTC. Rubin delivers 3.4x the inference throughput of Blackwell and includes 288 GB of HBM4 memory. Jensen Huang said first systems reach customers in the fourth quarter.';
  const report = checkGrounding(summary, SOURCE);
  assert.equal(report.score, 1, `unsupported: ${report.unsupported.join(', ')}`);
});

test('a fabricated number is caught', () => {
  const summary = 'NVIDIA said Rubin delivers 9.7x the inference throughput of Blackwell.';
  const report = checkGrounding(summary, SOURCE);
  assert.ok(report.unsupported.includes('number:9.7'), JSON.stringify(report));
  assert.ok(report.score < 1);
});

test('a fabricated price is caught', () => {
  const summary = 'NVIDIA priced Rubin at 45000 dollars per unit.';
  const report = checkGrounding(summary, SOURCE);
  assert.ok(report.unsupported.some((entry) => entry.startsWith('number:45000')));
});

test('a fabricated entity is caught', () => {
  const summary = 'NVIDIA announced Rubin alongside a partnership with Cerebras and Groq.';
  const report = checkGrounding(summary, SOURCE);
  assert.ok(report.unsupported.includes('entity:Cerebras'));
  assert.ok(report.unsupported.includes('entity:Groq'));
});

test('a fabricated quote is caught', () => {
  const summary = 'Huang said "this is the biggest leap in computing history" during the keynote.';
  const report = checkGrounding(summary, SOURCE);
  assert.ok(report.unsupported.some((entry) => entry.startsWith('quote:')));
});

test('thousands separators do not create false positives', () => {
  const source = 'The cluster contains 25000 accelerators.';
  const report = checkGrounding('The cluster contains 25,000 accelerators.', source);
  assert.equal(report.score, 1, JSON.stringify(report.unsupported));
});

test('trailing punctuation on numbers does not create false positives', () => {
  const source = 'Released in 2025, the model shipped widely.';
  const report = checkGrounding('It was released in 2025, then shipped.', source);
  assert.equal(report.score, 1, JSON.stringify(report.unsupported));
});

test('empty claim set scores as grounded', () => {
  const report = checkGrounding('Something happened somewhere.', SOURCE);
  assert.equal(report.score, 1);
  assert.equal(report.checked, 0);
});

test('filterFalsePositiveClaims discards paraphrases that are present in the source', () => {
  const briefing = 'Rubin delivers 3.4x the inference throughput of Blackwell.';
  const claims = ['The briefing states Rubin delivers 3.4x inference throughput of Blackwell'];
  const genuine = filterFalsePositiveClaims(claims, SOURCE, briefing);
  assert.equal(genuine.length, 0);
});

test('filterFalsePositiveClaims keeps claims genuinely absent from the source', () => {
  const briefing = 'NVIDIA also announced a partnership with Cerebras for wafer scale integration.';
  const claims = ['NVIDIA announced a partnership with Cerebras for wafer scale integration'];
  const genuine = filterFalsePositiveClaims(claims, SOURCE, briefing);
  assert.equal(genuine.length, 1);
});

test('filterFalsePositiveClaims ignores claims not actually present in the briefing', () => {
  const briefing = 'Rubin ships with 288 GB of HBM4 memory.';
  const claims = ['Something about quantum teleportation and dolphins in Antarctica'];
  const genuine = filterFalsePositiveClaims(claims, SOURCE, briefing);
  assert.equal(genuine.length, 0);
});

test('filterFalsePositiveClaims tolerates malformed input', () => {
  assert.deepEqual(filterFalsePositiveClaims([null, 3, '', 'ab'], SOURCE, 'x'), []);
});
