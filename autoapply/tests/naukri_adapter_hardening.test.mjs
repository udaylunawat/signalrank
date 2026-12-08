import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from '../autoapply/browser_runtime.mjs';
import { browserOptions } from '../autoapply/browser_config.mjs';
import {
  resolveOptionSelection,
  tryHandleChatbot,
} from '../autoapply/pilot_adapters/naukri.mjs';

let sharedBrowser;
before(async () => {
  sharedBrowser = await chromium.launch(browserOptions({ headless: true }));
});
after(async () => {
  if (sharedBrowser) await sharedBrowser.close();
});

test('P0-10: resolveOptionSelection never fabricates Yes for background check, WFO, hybrid, shift, or full-time', () => {
  const facts = {
    willing_to_relocate: 'Yes',
    relocation_cities: ['Bengaluru', 'Pune'],
    city: 'Pune',
  };

  assert.equal(
    resolveOptionSelection('Are you okay with a background verification check?', ['Yes', 'No'], facts),
    null,
  );
  assert.equal(
    resolveOptionSelection('Are you comfortable with work from office 5 days a week?', ['Yes', 'No'], facts),
    null,
  );
  assert.equal(
    resolveOptionSelection('Are you open to a hybrid work model?', ['Yes', 'No'], facts),
    null,
  );
  assert.equal(
    resolveOptionSelection('Are you willing to work rotational night shift?', ['Yes', 'No'], facts),
    null,
  );
  assert.equal(
    resolveOptionSelection('Are you looking for a full-time role?', ['Yes', 'No'], facts),
    null,
  );
});

test('P0-10: resolveOptionSelection requires positive skill years and respects experience thresholds', () => {
  const facts = {
    skill_experience_years: {
      Playwright: 4,
      Go: 0,
    },
  };

  assert.equal(
    resolveOptionSelection('Do you have experience with Go?', ['Yes', 'No'], facts),
    null,
  );
  assert.equal(
    resolveOptionSelection('Do you have 10+ years of experience in Playwright?', ['Yes', 'No'], facts),
    null,
  );
  assert.equal(
    resolveOptionSelection('Do you have more than 4 years of experience in Playwright?', ['Yes', 'No'], facts),
    null,
  );
  assert.deepEqual(
    resolveOptionSelection('Do you have 3+ years of experience in Playwright?', ['Yes', 'No'], facts),
    ['Yes'],
  );
  assert.deepEqual(
    resolveOptionSelection('Do you have hands-on experience in Playwright?', ['Yes', 'No'], facts),
    ['Yes'],
  );
});

test('P0-10: resolveOptionSelection blocks unlisted relocation city ("relocate to Chennai") and guards "currently residing"', () => {
  const facts = {
    willing_to_relocate: 'Yes',
    city: 'Pune',
    relocation_cities: ['Bengaluru', 'Pune'],
  };

  // Unlisted city in both 2-option and multi-variant prompts
  assert.equal(
    resolveOptionSelection('Are you willing to relocate to Chennai?', ['Yes', 'No'], facts),
    null,
  );
  assert.equal(
    resolveOptionSelection(
      'Are you willing to relocate to Chennai?',
      ['Yes, currently residing', 'Yes, willing to relocate', 'No'],
      facts,
    ),
    null,
  );

  // Allowed city that is NOT current city -> must pick willing to relocate, not currently residing
  assert.deepEqual(
    resolveOptionSelection(
      'Are you willing to relocate to Bengaluru?',
      ['Yes, currently residing', 'Yes, willing to relocate', 'No'],
      facts,
    ),
    ['Yes, willing to relocate'],
  );

  // Allowed city that IS current city -> may pick currently residing
  assert.deepEqual(
    resolveOptionSelection(
      'Are you willing to work in Pune?',
      ['Yes, currently residing', 'Yes, willing to relocate', 'No'],
      facts,
    ),
    ['Yes, currently residing'],
  );
});

test('P1-17: tryHandleChatbot ignores hidden chatbot_Drawer, avoids "No" matching "Noida", and supports [role="radio"]', async t => {
  const ctx = await sharedBrowser.newContext();
  t.after(() => ctx.close());
  const page = await ctx.newPage();

  // Hidden drawer should not be treated as visible
  await page.setContent(`
    <div class="chatbot_Drawer" style="display:none">
      <div class="botMsg">Hidden question?</div>
      <input type="text" />
    </div>
  `);
  const hiddenTrace = [];
  const hiddenRes = await tryHandleChatbot(page, {}, hiddenTrace, {});
  assert.equal(hiddenRes, null);

  // Word-bounded option matching: "No" must NOT match "Noida"
  await page.setContent(`
    <div class="chatbot_Drawer">
      <div class="botMsg">Select preferred location</div>
      <input type="radio" id="r_noida" name="loc" /><label for="r_noida">Noida</label>
      <input type="radio" id="r_delhi" name="loc" /><label for="r_delhi">Delhi</label>
      <button type="button" id="saveBtn">Save</button>
    </div>
  `);
  const noidaTrace = [];
  const noidaRes = await tryHandleChatbot(page, {}, noidaTrace, {
    savedAnswers: [{
      id: 'qa-no',
      question: 'Select preferred location',
      values: ['No'],
      site: 'naukri',
      controlType: 'radio',
    }],
  });
  assert.equal(noidaRes, 'unverified_questionnaire');
  assert.equal(await page.locator('#r_noida').isChecked(), false);

  // [role="radio"] support
  await page.setContent(`
    <div class="chatbot_Drawer">
      <div class="botMsg">Do you have hands-on experience in Playwright?</div>
      <div role="radiogroup">
        <div role="radio" id="rr_yes" aria-checked="false" onclick="this.setAttribute('aria-checked','true')">Yes</div>
        <div role="radio" id="rr_no" aria-checked="false" onclick="this.setAttribute('aria-checked','true')">No</div>
      </div>
      <button type="button" id="saveBtn" onclick="document.body.innerHTML='<p>You have successfully applied</p>'">Save</button>
    </div>
  `);
  const roleRadioTrace = [];
  const roleRadioRes = await tryHandleChatbot(page, { skill_experience_years: { Playwright: 4 } }, roleRadioTrace, {});
  assert.equal(roleRadioRes, 'confirmed_text');
});

test('batched Naukri chatbot completes 5 mixed rounds (text, contenteditable, radio, chip) well under 2000ms', async t => {
  const ctx = await sharedBrowser.newContext();
  t.after(() => ctx.close());
  const page = await ctx.newPage();

  await page.setContent(`
    <div class="chatbot_Drawer">
      <div class="botMsg">What is your total work experience in years?</div>
      <input type="text" id="chatInput" />
      <button id="sendBtn" class="sendMsg">Save</button>
    </div>
    <script>
      const drawer = document.querySelector('.chatbot_Drawer');
      let step = 0;
      function bindSave(btnId, validator) {
        document.getElementById(btnId).addEventListener('click', () => {
          if (validator && !validator()) return;
          step++;
          if (step === 1) {
            drawer.innerHTML = '<div class="botMsg">What is your current CTC in LPA?</div>'
              + '<div id="ce" contenteditable="true"></div>'
              + '<div id="wrap" class="send disabled"><div id="save1" class="sendMsg">Save</div></div>';
            const ce = document.getElementById('ce');
            ce.addEventListener('input', () => {
              if (ce.innerText.trim()) document.getElementById('wrap').classList.remove('disabled');
            });
            bindSave('save1', () => !document.getElementById('wrap').classList.contains('disabled') && ce.innerText.trim() === '24');
          } else if (step === 2) {
            drawer.innerHTML = '<div class="botMsg">Do you have hands-on experience in Playwright?</div>'
              + '<div role="radiogroup"><div role="radio" id="rYes" aria-checked="false" onclick="this.setAttribute(\\'aria-checked\\',\\'true\\')">Yes</div>'
              + '<div role="radio" id="rNo" aria-checked="false" onclick="this.setAttribute(\\'aria-checked\\',\\'true\\')">No</div></div>'
              + '<button id="save2" class="sendMsg">Save</button>';
            bindSave('save2', () => document.getElementById('rYes').getAttribute('aria-checked') === 'true');
          } else if (step === 3) {
            drawer.innerHTML = '<div class="botMsg">What is your notice period?</div>'
              + '<div class="chipInDrawer" id="c15">15 Days</div><div class="chipInDrawer" id="c30">30 Days</div>';
            document.getElementById('c30').addEventListener('click', () => {
              step++;
              drawer.innerHTML = '<div class="botMsg">What is your current city?</div>'
                + '<input type="text" id="cityInput" /><button id="save4" class="sendMsg">Save</button>';
              bindSave('save4', () => document.getElementById('cityInput').value.trim() === 'Pune');
            });
          } else if (step === 5) {
            drawer.innerHTML = '<div class="botMsg">You have successfully applied to "Senior SDET"</div>';
          }
        });
      }
      bindSave('sendBtn', () => document.getElementById('chatInput').value.trim() === '6');
    </script>
  `);

  const facts = {
    experience_years: 6,
    current_ctc_lpa: 24,
    notice_days: 30,
    notice_period_label: '30 days',
    city: 'Pune',
    skill_experience_years: { Playwright: 4 },
  };
  const trace = [];
  const start = Date.now();
  const outcome = await tryHandleChatbot(page, facts, trace);
  const elapsedMs = Date.now() - start;

  assert.equal(outcome, 'confirmed_text');
  assert.equal(trace.filter(entry => entry.resolvedAnswer).length, 5);
  assert.ok(elapsedMs < 2000, `Expected <2000ms for 5 mixed rounds, took ${elapsedMs}ms`);
});
