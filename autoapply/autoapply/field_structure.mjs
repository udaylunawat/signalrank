import {describeSplitRadioGroups} from './radio_group_inspection.mjs';

const norm = value => String(value ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
const selector = id => `[data-co-field=${JSON.stringify(id)}]`;

export async function inspectFieldStructure(page) {
  return page.evaluate(() => {
    const visible = node => node.getClientRects().length > 0 && getComputedStyle(node).visibility !== 'hidden';
    const clean = value => String(value ?? '').replace(/\s+/g, ' ').trim();
    const groups = [...document.querySelectorAll('[role="radiogroup"]')];
    const radio_members = groups.flatMap((group, group_index) =>
      [...group.querySelectorAll('input[type="radio"]')]
        .filter(input => input.closest('[role="radiogroup"]') === group)
        .map(input => ({
          group_index, group_label: clean(group.getAttribute('aria-label') || (group.getAttribute('aria-labelledby') || '').split(/\s+/).map(id => document.getElementById(id)?.textContent || '').join(' ') || group.querySelector('legend')?.textContent), field_id: input.getAttribute('data-co-field'),
          option_label: input.getAttribute('data-co-option'),
          same_form: [...group.querySelectorAll('input[type="radio"]')].every(peer => peer.form === input.form),
        })));
    const inputs = [...document.querySelectorAll('input[data-co-field],textarea[data-co-field]')]
      .filter(input => !['radio', 'checkbox', 'file', 'password', 'hidden'].includes(input.type))
      .map(input => {
        const references = [...new Set(`${input.getAttribute('aria-controls') || ''} ${input.getAttribute('aria-owns') || ''}`.trim().split(/\s+/).filter(Boolean))];
        const linked = references.map(id => document.getElementById(id)).filter(node => node?.getAttribute('role') === 'listbox');
        const ancestors = [];
        for (let node = input; node && ancestors.length < 5; node = node.parentElement) ancestors.push(node);
        const hint = ancestors.some(node => /suggest|autocomplete|typeahead|sugcomp|suginp/i.test(node.className || '')) || /suggestor/i.test(input.name || '');
        const declared = input.getAttribute('role') === 'combobox' || input.hasAttribute('aria-autocomplete') || references.length > 0;
        const listbox = linked.length === 1 && references.length === 1 ? linked[0] : null;
        let kind = 'native_text';
        if (declared || hint) kind = listbox ? 'linked_autocomplete' : 'unqualified_autocomplete';
        const related_groups = [];
        for (let group_index = 0; group_index < groups.length; group_index++) {
          const group = groups[group_index];
          let ancestor = group.parentElement;
          while (ancestor && !ancestor.contains(input)) ancestor = ancestor.parentElement;
          if (!ancestor || ['BODY', 'HTML', 'FORM'].includes(ancestor.tagName)) continue;
          const textControls = [...ancestor.querySelectorAll('input,textarea,select')].filter(node =>
            !['radio', 'checkbox', 'hidden', 'submit', 'button'].includes(node.type) && visible(node));
          const normalizeLabel = text => clean(text).replace(/\s*\*$/, '').toLowerCase();
          const explicitGroupLabel = normalizeLabel(group.getAttribute('aria-label'));
          const explicitInputLabel = normalizeLabel(input.getAttribute('aria-label'));
          const containedGroups = [...ancestor.querySelectorAll('[role="radiogroup"]')];
          const matchingGroups = containedGroups.filter(peer => explicitGroupLabel && normalizeLabel(peer.getAttribute('aria-label')) === explicitGroupLabel);
          const groupInputs = [...group.querySelectorAll('input[type="radio"]')];
          const sameOwner = input.form && groupInputs.length > 0 && groupInputs.every(peer => peer.form === input.form);
          const singleQuestion = containedGroups.length === 1 || (
            explicitGroupLabel && explicitInputLabel === explicitGroupLabel && matchingGroups.length === 1
          );
          if (sameOwner && singleQuestion && textControls.length === 1 && textControls[0] === input) related_groups.push(group_index);
        }
        return {
          field_id: input.getAttribute('data-co-field'), kind,
          role: input.getAttribute('role'), autocomplete: input.getAttribute('aria-autocomplete'),
          expanded: input.getAttribute('aria-expanded'), active_descendant: input.getAttribute('aria-activedescendant'),
          disabled: input.disabled || input.getAttribute('aria-disabled') === 'true',
          references, related_groups,
          listbox_id: listbox?.id ?? null,
          options: listbox ? [...listbox.querySelectorAll('[role="option"]')].map(option => ({
            label: clean(option.textContent),
            disabled: option.getAttribute('aria-disabled') === 'true' || option.hasAttribute('disabled'),
            selected: option.getAttribute('aria-selected') === 'true',
          })) : [],
        };
      });
    return {radio_members, inputs};
  });
}

export function normalizeObservedStructure(rawForm, observed) {
  const fields = rawForm.fields.map(({value, ...field}) => ({...field}));
  const inputById = new Map((observed.inputs ?? []).map(input => [input.field_id, input]));
  for (const field of fields) {
    const input = inputById.get(field.id);
    if (input) field.structure = {kind: input.kind, ...input};
  }
  const descriptions = describeSplitRadioGroups(fields, observed.radio_members ?? []);
  const replacements = new Map();
  const consumed = new Set();
  for (const description of descriptions) {
    const rows = observed.radio_members.filter(row => row.group_index === description.group_index);
    if (rows.some(row => row.same_form !== true)) continue;
    const members = description.member_ids.map((id, index) => ({id, option: description.options[index]}));
    const originals = members.map(member => fields.find(field => field.id === member.id));
    const group = {
      ...originals[0], id: `sg:${originals[0].id}`, options: [...description.options],
      required: originals.some(field => field.required),
      structure: {kind: 'explicit_radio_group', identity: `radiogroup:${description.group_index}`, group_index: description.group_index, members},
    };
    const siblings = description.same_label_other_controls.map(id => fields.find(field => field.id === id));
    if (siblings.length === 1) {
      const sibling = siblings[0];
      const input = inputById.get(sibling.id);
      const allWithLabel = fields.filter(field => norm(field.label) === norm(group.label));
      if (input?.related_groups?.length === 1 && input.related_groups[0] === description.group_index && allWithLabel.length === members.length + 1) {
        group.structure.distinct_label_peer_ids = [sibling.id];
        sibling.structure.distinct_label_peer_ids = [group.id];
      }
    }
    replacements.set(originals[0].id, group);
    members.forEach(member => consumed.add(member.id));
  }
  return {
    ...rawForm,
    fields: fields.flatMap(field => replacements.has(field.id) ? [replacements.get(field.id)] : consumed.has(field.id) ? [] : [field]),
  };
}

export async function normalizeFormStructure(page, rawForm) {
  return normalizeObservedStructure(rawForm, await inspectFieldStructure(page));
}

function loopback(page) {
  const url = new URL(page.url());
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) throw Error('Structured filling requires controlled loopback origin');
}

async function radioMembers(page, field) {
  const expected = field.structure.members;
  if (!Array.isArray(expected) || expected.length < 2 || new Set(expected.map(member => member.id)).size !== expected.length) throw Error('Invalid structured radio members');
  const actual = await inspectFieldStructure(page);
  const rows = actual.radio_members.filter(row => row.group_index === field.structure.group_index);
  if (rows.length !== expected.length || rows.some((row, index) => row.same_form !== true || norm(row.group_label) !== norm(field.label) || row.field_id !== expected[index].id || norm(row.option_label) !== norm(expected[index].option))) throw Error('Radio group changed since discovery');
  const members = [];
  for (const member of expected) {
    const locator = page.locator(selector(member.id));
    if (await locator.count() !== 1 || await locator.getAttribute('type') !== 'radio' || !await locator.isEnabled() || await locator.getAttribute('aria-disabled') === 'true') throw Error('Radio member unavailable or ambiguous');
    members.push({member, locator});
  }
  return members;
}

export async function fillStructuredControl(page, field, value, {timeout = 3000} = {}) {
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 10000) throw Error('Invalid structured-control timeout');
  loopback(page);
  if (field.structure?.kind === 'explicit_radio_group') {
    const members = await radioMembers(page, field);
    const matches = members.filter(({member}) => norm(member.option) === norm(value));
    if (matches.length !== 1) throw Error('Structured radio answer needs one exact observed option');
    await matches[0].locator.check();
    const states = await Promise.all(members.map(({locator}) => locator.isChecked()));
    if (states.filter(Boolean).length !== 1 || !await matches[0].locator.isChecked()) throw Error('Radio component did not establish exclusive selection');
    return {filled: true, kind: 'explicit_radio_group', selected_option: matches[0].member.option};
  }
  if (field.structure?.kind !== 'linked_autocomplete') throw Error('Autocomplete selection semantics are unqualified');
  const input = page.locator(selector(field.id));
  if (await input.count() !== 1 || !await input.isEnabled() || !await input.isEditable() || await input.getAttribute('aria-disabled') === 'true') throw Error('Autocomplete input unavailable or ambiguous');
  const before = await inspectFieldStructure(page);
  const descriptor = before.inputs.find(item => item.field_id === field.id);
  if (descriptor?.kind !== 'linked_autocomplete' || descriptor.listbox_id !== field.structure.listbox_id) throw Error('Autocomplete association changed since discovery');
  if (typeof value !== 'string' || !value.trim()) throw Error('Autocomplete needs an exact known answer');
  await input.fill(value);
  const box = page.locator(`[id=${JSON.stringify(descriptor.listbox_id)}][role="listbox"]`);
  try {
    await page.waitForFunction(({input, box}) => {
      if (!input.isConnected || !box.isConnected) return false;
      const refs = `${input.getAttribute('aria-controls') || ''} ${input.getAttribute('aria-owns') || ''}`.trim().split(/\s+/).filter(Boolean);
      return refs.length === 1 && refs[0] === box.id && input.getAttribute('aria-busy') !== 'true' && box.getAttribute('aria-busy') !== 'true' && box.querySelectorAll('[role="option"]').length > 0;
    }, {input: await input.elementHandle(), box: await box.elementHandle()}, {timeout});
    await box.waitFor({state: 'visible', timeout});
  } catch {
    throw Error('Autocomplete options did not become ready within the qualified timeout');
  }
  const fresh = (await inspectFieldStructure(page)).inputs.find(item => item.field_id === field.id);
  if (fresh?.kind !== 'linked_autocomplete' || fresh.listbox_id !== descriptor.listbox_id || fresh.disabled || !await input.isEditable()) throw Error('Autocomplete association changed while loading options');
  const options = box.getByRole('option');
  const matches = [];
  for (const option of await options.all()) {
    if (norm(await option.innerText()) === norm(value) && await option.isEnabled() && await option.getAttribute('aria-disabled') !== 'true' && await option.getAttribute('disabled') === null) matches.push(option);
  }
  if (matches.length !== 1) throw Error('Autocomplete answer needs one exact enabled option');
  const chosen = matches[0];
  const chosenHandle = await chosen.elementHandle();
  const selectedLabel = norm(await chosen.innerText());
  await chosen.click({timeout});
  const proof = await chosenHandle.evaluate(option => ({connected: option.isConnected, selected: option.getAttribute('aria-selected') === 'true', label: option.textContent}));
  const after = (await inspectFieldStructure(page)).inputs.find(item => item.field_id === field.id);
  if (!proof.connected || !proof.selected || norm(proof.label) !== selectedLabel || norm(await input.inputValue()) !== norm(value) || after?.listbox_id !== descriptor.listbox_id || await box.locator('[role="option"][aria-selected="true"]').count() !== 1) throw Error('Autocomplete selection readback is unqualified');
  return {filled: true, kind: 'linked_autocomplete', selected_option: value};
}
