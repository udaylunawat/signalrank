import test from 'node:test';
import assert from 'node:assert/strict';
import { knownFact, propose, resolveValue, fingerprint, fillVerified } from '../autoapply/generic_autofill.mjs';

const region = () => ({ id: 'sg:co2', label: 'Current location', type: 'radio', required: true,
  options: ['India', 'Outside India'], structure: { kind: 'explicit_radio_group', group_index: 1,
    members: [{ id: 'co2', option: 'India' }, { id: 'co3', option: 'Outside India' }], distinct_label_peer_ids: ['co4'] } });
const city = () => ({ id: 'co4', label: 'Current location', type: 'text', required: true,
  structure: { kind: 'unqualified_autocomplete', distinct_label_peer_ids: ['sg:co2'] } });

test('residence-region selection never comes from a city or citizenship inference', () => {
  assert.equal(knownFact(region()), 'residence_region');
  const missing = propose({ fields: [region(), city()] }, { city: 'Pune' });
  assert.equal(missing[0].reason, 'unknown_fact');
  const explicit = propose({ fields: [region(), city()] }, { city: 'Pune', residence_region: 'India' });
  assert.equal(explicit[0].value, 'India');
  assert.equal(explicit[1].reason, 'unqualified_autocomplete');
});
test('work status requires its own explicit fact', () => {
  const field = { id: 'sg:co0', type: 'radio', label: 'Work status', options: ['Fresher', 'Experienced'],
    structure: { kind: 'explicit_radio_group' } };
  assert.equal(propose({ fields: [field] }, { experience: 9 })[0].reason, 'unknown_fact');
  assert.equal(propose({ fields: [field] }, { work_status: 'Experienced' })[0].value, 'Experienced');
});
test('duplicate labels require reciprocal structural evidence for every peer', () => {
  const first = region(), second = city();
  delete second.structure.distinct_label_peer_ids;
  assert.ok(propose({ fields: [first, second] }, { residence_region: 'India', city: 'Pune' })
    .every(result => result.reason === 'ambiguous_label'));
  const unrelated = { ...city(), id: 'co9' };
  assert.equal(propose({ fields: [region(), city(), unrelated] }, { residence_region: 'India', city: 'Pune' })[0].reason, 'ambiguous_label');
});
test('unqualified suggestors cannot fall through to ordinary text filling', () => {
  assert.equal(resolveValue(city(), 'city', 'Pune'), null);
});
test('linked autocomplete is resolved after dynamic options load, not as an empty native select', () => {
  const field = { type: 'select', combobox: true, options: [], maxLength: 10, structure: { kind: 'linked_autocomplete' } };
  assert.equal(resolveValue(field, 'city', 'Pune'), 'Pune');
  assert.equal(resolveValue(field, 'city', 9), null);
  assert.equal(resolveValue(field, 'city', 'Longer than allowed'), null);
  assert.equal(resolveValue({ type: 'select', options: [] }, 'city', 'Pune'), null);
});
test('structural association changes invalidate a proposal fingerprint without capturing values', () => {
  const field = region();
  const original = fingerprint({ fields: [field] });
  field.value = 'PRIVATE_SENTINEL';
  assert.equal(fingerprint({ fields: [field] }), original);
  field.structure.members[1].id = 'co99';
  assert.notEqual(fingerprint({ fields: [field] }), original);
});
test('integrated structured filler still refuses real-origin writes', async () => {
  await assert.rejects(fillVerified({ url: () => 'https://www.naukri.com/mnjuser/profile' }, {}, []), /loopback/);
});
