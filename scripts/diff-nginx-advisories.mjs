#!/usr/bin/env node
// Compares two versions of src/lib/nginx-cve/advisories.ts, ignoring ADVISORIES_UPDATED.
// Used by .github/workflows/update-nginx-advisories.yml to decide whether a refresh
// is worth a PR, and to write the PR body.
//
// Usage: node scripts/diff-nginx-advisories.mjs <old.ts> <new.ts> [body.md]
// Prints "changed=true|false" and "automerge=true|false" (append to $GITHUB_OUTPUT) and writes
// the PR body to body.md. automerge is false when something in the refresh needs a human look.

import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export function parseGenerated(src) {
  const str = (name) => src.match(new RegExp(`export const ${name} = ("[^"]*");`))?.[1];
  const list = src.match(/export const ADVISORIES: Advisory\[\] = (\[[\s\S]*\]);\s*$/)?.[1];
  const mainline = str('LATEST_MAINLINE_VERSION');
  const stable = str('LATEST_STABLE_VERSION');
  if (!mainline || !stable || !list) throw new Error('Unrecognised advisories.ts layout');
  return {
    updated: JSON.parse(str('ADVISORIES_UPDATED') ?? '""'),
    mainline: JSON.parse(mainline),
    stable: JSON.parse(stable),
    advisories: JSON.parse(list),
  };
}

export function diffGenerated(oldSrc, newSrc) {
  const a = parseGenerated(oldSrc);
  const b = parseGenerated(newSrc);
  const before = new Map(a.advisories.map((x) => [x.id, JSON.stringify(x)]));
  const after = new Map(b.advisories.map((x) => [x.id, JSON.stringify(x)]));
  const added = b.advisories.filter((x) => !before.has(x.id));
  const removed = a.advisories.filter((x) => !after.has(x.id));
  const modified = b.advisories.filter((x) => before.has(x.id) && before.get(x.id) !== after.get(x.id));
  const changed = added.length > 0 || removed.length > 0 || modified.length > 0
    || JSON.stringify(a.advisories.map((x) => x.id)) !== JSON.stringify(b.advisories.map((x) => x.id))
    || a.mainline !== b.mainline || a.stable !== b.stable;
  return { old: a, new: b, added, removed, modified, changed };
}

const newer = (a, b) => {
  const x = a.split('.').map(Number);
  const y = b.split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  return false;
};

/**
 * Reasons a refresh must not be merged without review. Empty means it is safe to auto-merge.
 * featureFor(advisory) is the checker's title → feature mapping (cveAnalyzer.ts).
 */
export function reviewReasons(d, featureFor) {
  const reasons = [];
  if (d.removed.length) reasons.push(`${d.removed.length} advisories disappeared from nginx.org: ${d.removed.map((x) => x.id).join(', ')}`);
  if (d.new.advisories.length < d.old.advisories.length) reasons.push(`advisory count dropped (${d.old.advisories.length} → ${d.new.advisories.length})`);
  if (newer(d.old.mainline, d.new.mainline)) reasons.push(`mainline went backwards (${d.old.mainline} → ${d.new.mainline})`);
  if (newer(d.old.stable, d.new.stable)) reasons.push(`stable went backwards (${d.old.stable} → ${d.new.stable})`);
  const oldById = new Map(d.old.advisories.map((x) => [x.id, x]));
  const resevered = d.modified.filter((x) => oldById.get(x.id).severity !== x.severity);
  if (resevered.length) reasons.push(`severity changed on ${resevered.length} existing advisories: ${resevered.map((x) => `${x.id} ${oldById.get(x.id).severity}→${x.severity}`).join(', ')}`);
  const unmapped = d.added.filter((x) => !x.windowsOnly && !featureFor(x));
  if (unmapped.length) reasons.push(`new advisories with no feature rule (they will show as "applies to every build"): ${unmapped.map((x) => `${x.id} "${x.title}"`).join('; ')}. Add a FEATURES rule in cveAnalyzer.ts, or merge as is if it really affects every build`);
  return reasons;
}

export function prBody(d, reasons = []) {
  const row = (x) => `| ${x.id} | ${x.severity} | ${x.title.replace(/\|/g, '\\|')} |`;
  const table = (xs) => ['| ID | Severity | Title |', '| --- | --- | --- |', ...xs.map(row)].join('\n');
  const ver = (label, from, to) => `| ${label} | ${from} | ${to}${from === to ? '' : ' ⬆'} |`;
  const out = [
    'Automated refresh of the NGINX CVE checker data from nginx.org (`npm run update:nginx-advisories`).',
    '',
    '## Latest versions',
    '',
    '| Branch | Before | After |',
    '| --- | --- | --- |',
    ver('Mainline', d.old.mainline, d.new.mainline),
    ver('Stable', d.old.stable, d.new.stable),
    '',
    `## Advisories (${d.old.advisories.length} → ${d.new.advisories.length})`,
    '',
  ];
  if (d.added.length) out.push(`### New (${d.added.length})`, '', table(d.added), '');
  if (d.modified.length) out.push(`### Changed (${d.modified.length})`, '', table(d.modified), '');
  if (d.removed.length) out.push(`### Removed (${d.removed.length})`, '', table(d.removed), '');
  if (!d.added.length && !d.modified.length && !d.removed.length) out.push('No advisory changes — version bump only.', '');
  if (reasons.length) out.push('## Needs review (not auto-merged)', '', ...reasons.map((r) => `- ${r}`), '');
  out.push(
    reasons.length
      ? '`npm test` passed in the workflow run. Review the points above, then merge to deploy.'
      : '`npm test` passed in the workflow run and nothing needs review, so the workflow merges this PR itself.',
    '',
    '_Opened by `.github/workflows/update-nginx-advisories.yml`. Run it manually from the Actions tab (**Update NGINX advisories → Run workflow**) or with `gh workflow run update-nginx-advisories.yml`._',
  );
  return out.join('\n') + '\n';
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [oldPath, newPath, bodyPath] = process.argv.slice(2);
  if (!oldPath || !newPath) {
    console.error('Usage: node scripts/diff-nginx-advisories.mjs <old.ts> <new.ts> [body.md]');
    process.exit(2);
  }
  const d = diffGenerated(readFileSync(oldPath, 'utf8'), readFileSync(newPath, 'utf8'));
  // Loads the checker's mapping from the working tree (needs Node 22.18+ for .ts imports).
  const { featureFor } = await import('../src/lib/nginx-cve/cveAnalyzer.ts');
  const reasons = reviewReasons(d, featureFor);
  if (bodyPath) writeFileSync(bodyPath, prBody(d, reasons));
  for (const r of reasons) console.error(`needs review: ${r}`);
  console.error(`added=${d.added.length} modified=${d.modified.length} removed=${d.removed.length} `
    + `mainline ${d.old.mainline}→${d.new.mainline} stable ${d.old.stable}→${d.new.stable}`);
  console.log(`changed=${d.changed}`);
  console.log(`automerge=${d.changed && reasons.length === 0}`);
}
