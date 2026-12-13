import assert from 'node:assert/strict';
import test from 'node:test';
import { localizeStudioStateForLocale } from './case04En';
import { STAGED_PRESET_SOURCES } from './data';
import {
  formatCurationNotice,
  formatShortSourceNameForLocale,
  formatSliceSpotForLocale,
} from './i18n';
import {
  applyCurateFilters,
  createInitialStudioState,
  focusAllSources,
  planSidekickThinkingSteps,
  resetCurateFilters,
  toggleSliceFocus,
  toggleSourceInclusion,
} from './workspace';

test('custom sources keep their own titles even when their IDs match Case #04', () => {
  const seed = createInitialStudioState();
  const sources = [...seed.sources, ...STAGED_PRESET_SOURCES.map((p) => p.source)]
    .map((source, i) => ({ ...source, title: i === 0 ? 'RFP' : `Bid · ${i}` }));
  const project = { ...seed, isCase04Seed: false, projectId: 'rfp', sources };
  for (const locale of ['en', 'zh'] as const) {
    const display = localizeStudioStateForLocale(project, locale);
    assert.equal(formatShortSourceNameForLocale('SRC-01', locale, 'RFP'), 'RFP');
    for (const src of display.sources) {
      assert.equal(formatShortSourceNameForLocale(src, locale), src.title);
      assert.equal(formatSliceSpotForLocale('00:18', src, locale), `${src.title} · 00:18`);
    }
    const renamed = localizeStudioStateForLocale({ ...seed, sources }, locale);
    assert.equal(formatShortSourceNameForLocale(renamed.sources[0], locale), 'RFP');
  }
});

test('only the displayed sample uses localized short titles', () => {
  const seed = createInitialStudioState();
  for (const locale of ['en', 'zh'] as const) {
    const sample = localizeStudioStateForLocale(seed, locale).sources[0];
    const label = locale === 'en' ? 'Municipal Repair Log' : '市政维修日志';
    assert.equal(formatShortSourceNameForLocale(sample, locale), label);
    assert.equal(formatSliceSpotForLocale('00:18', sample, locale), `${label} · 00:18`);
    const custom = localizeStudioStateForLocale({ ...seed, isCase04Seed: false }, locale);
    assert.equal(formatShortSourceNameForLocale(custom.sources[0], locale), seed.sources[0].title);
  }
  assert.equal(seed.sources[0].shortTitle, undefined);
});

test('English curation announcements reflect filter and focus changes without changing source text', () => {
  const state = createInitialStudioState();
  const filtered = applyCurateFilters(state, { sourceFilterId: 'SRC-01' });
  assert.equal(formatCurationNotice(filtered.notice, 'en'), '2 of 11 excerpts in scope.');
  assert.equal(formatCurationNotice(filtered.notice, 'zh'), filtered.notice);
  assert.equal(formatCurationNotice(toggleSliceFocus(filtered, 'SLC-01').notice, 'en'),
    'Excerpt 01 is now out of scope.');
  assert.equal(formatCurationNotice(toggleSourceInclusion(filtered, 'SRC-01').notice, 'en'),
    `“${state.sources[0].title}” is now out of scope.`);
  for (const next of [resetCurateFilters(filtered), focusAllSources(filtered, true), focusAllSources(filtered, false)]) {
    assert.doesNotMatch(formatCurationNotice(next.notice, 'en'), /\p{Script=Han}/u);
  }
  assert.equal(formatCurationNotice('投标须知', 'en'), '投标须知');
});

test('Sidekick starts in the UI language and does not look for sample sources in a new project', () => {
  const state = { ...createInitialStudioState(), isCase04Seed: false };
  const prompt = 'Find sensor requirements in 标书';
  assert.match(planSidekickThinkingSteps(state, prompt, 'en')[0], /Searching sources/);
  assert.match(planSidekickThinkingSteps(state, prompt, 'zh')[0], /正在检索/);
});
