import test from 'node:test';
import assert from 'node:assert/strict';
import {normalizeObservedStructure, fillStructuredControl} from '../autoapply/field_structure.mjs';

const form = () => ({title: 'Controlled editor', fields: [
  {id: 'co0', type: 'radio', label: 'Work status', options: ['Fresher'], required: true},
  {id: 'co1', type: 'radio', label: 'Work status', options: ['Experienced'], required: false},
  {id: 'co2', type: 'radio', label: 'Current location', options: ['India']},
  {id: 'co3', type: 'radio', label: 'Current location', options: ['Outside India']},
  {id: 'co4', type: 'text', label: 'Current location', value: 'PRIVATE VALUE'},
]});
const metadata = () => ({radio_members: [
  {group_index: 0, field_id: 'co0', option_label: 'Fresher', same_form: true},
  {group_index: 0, field_id: 'co1', option_label: 'Experienced', same_form: true},
  {group_index: 1, field_id: 'co2', option_label: 'India', same_form: true},
  {group_index: 1, field_id: 'co3', option_label: 'Outside India', same_form: true},
], inputs: [{field_id: 'co4', kind: 'unqualified_autocomplete', related_groups: [1]}]});

test('only proven explicit groups normalize; same-label suggestor remains a separate blocked control', () => {
  const original = form();
  const result = normalizeObservedStructure(original, metadata());
  assert.equal(result.fields.length, 3);
  assert.deepEqual(result.fields[0].options, ['Fresher', 'Experienced']);
  assert.equal(result.fields[0].required, true);
  assert.deepEqual(result.fields[1].structure.members, [{id: 'co2', option: 'India'}, {id: 'co3', option: 'Outside India'}]);
  assert.deepEqual(result.fields[1].structure.distinct_label_peer_ids, ['co4']);
  assert.deepEqual(result.fields[2].structure.distinct_label_peer_ids, ['sg:co2']);
  assert.equal(result.fields[2].structure.kind, 'unqualified_autocomplete');
  assert.ok(result.fields.every(field => !Object.hasOwn(field, 'value')));
  assert.equal(original.fields.length, 5);
});

test('same labels in different structural groups do not merge', () => {
  const observed = metadata();
  observed.radio_members[1].group_index = 2;
  const result = normalizeObservedStructure(form(), observed);
  assert.equal(result.fields.filter(field => field.label === 'Work status').length, 2);
});

test('different form ownership, missing members and repeated options block normalization', () => {
  for (const mutate of [
    observed => { observed.radio_members[0].same_form = false; },
    observed => { observed.radio_members[1].field_id = 'missing'; },
    observed => { observed.radio_members[1].option_label = 'Fresher'; },
  ]) {
    const observed = metadata();
    mutate(observed);
    const result = normalizeObservedStructure(form(), observed);
    assert.equal(result.fields.filter(field => field.label === 'Work status').length, 2);
  }
});

test('an unrelated same-label text section does not receive distinct-label permission', () => {
  const observed = metadata();
  observed.inputs[0].related_groups = [];
  const result = normalizeObservedStructure(form(), observed);
  assert.equal(result.fields[1].structure.distinct_label_peer_ids, undefined);
  assert.equal(result.fields[2].structure.distinct_label_peer_ids, undefined);
});

test('extra repeated text or multiple related groups remain ambiguous', () => {
  const original = form();
  original.fields.push({id: 'co5', label: 'Current location', type: 'text'});
  const observed = metadata();
  observed.inputs[0].related_groups = [0, 1];
  const result = normalizeObservedStructure(original, observed);
  assert.ok(result.fields.every(field => !field.structure?.distinct_label_peer_ids));
});

test('structured writes refuse real origins before inspecting or choosing an option', async () => {
  await assert.rejects(fillStructuredControl({url: () => 'https://www.naukri.com/mnjuser/profile'}, {}, 'India'), /loopback/);
});

 test('structured timeout bounds reject before page interaction', async () => {
  for (const timeout of [0, -1, 10001, 1.5]) {
   await assert.rejects(fillStructuredControl({url: () => 'http://127.0.0.1'}, {}, 'Pune', {timeout}), /timeout/);
  }
 });
