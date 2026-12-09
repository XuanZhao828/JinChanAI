import { readFileSync } from 'node:fs';

const invalid = () => { throw new Error('REPORT_TEMPLATE_INVALID'); };
const nonempty = value => typeof value === 'string' && Boolean(value.trim());
export function validateReportTemplate(value) {
  if (!value || value.id !== 'weekly-report' || value.version !== 1
    || !Array.isArray(value.sections) || !value.sections.length || !nonempty(value.emptySectionText)) invalid();
  const keys = new Set();
  const sections = value.sections.map(section => {
    if (!section || typeof section.key !== 'string' || !/^[a-z][a-z0-9_]*$/.test(section.key)
      || ['constructor', 'prototype'].includes(section.key) || keys.has(section.key)
      || !nonempty(section.title) || !nonempty(section.description)) invalid();
    keys.add(section.key);
    return Object.freeze({ key: section.key, title: section.title, description: section.description });
  });
  const limits = {};
  for (const key of ['maxItemsPerSection', 'maxItemChars', 'targetDisplayChars', 'maxDisplayChars', 'maxJsonChars']) {
    const limit = value.limits?.[key];
    if (!Number.isSafeInteger(limit) || limit <= 0) invalid();
    limits[key] = limit;
  }
  if (limits.targetDisplayChars > limits.maxDisplayChars || limits.maxDisplayChars > limits.maxJsonChars) invalid();
  return Object.freeze({ id: value.id, version: value.version, sections: Object.freeze(sections),
    limits: Object.freeze(limits), emptySectionText: value.emptySectionText });
}

export function loadReportTemplate(path = new URL('../templates/weekly-report.json', import.meta.url)) {
  let value;
  try { value = JSON.parse(readFileSync(path, 'utf8')); } catch { invalid(); }
  return validateReportTemplate(value);
}

// One immutable snapshot is shared by drafting, validation and display until restart.
export const weeklyReportTemplate = loadReportTemplate();
