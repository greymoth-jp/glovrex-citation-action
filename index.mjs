#!/usr/bin/env node
// Glovrex citation-check GitHub Action -- entry point.
//
// Reads the triggering pull_request event, extracts arXiv/DOI citations
// from the PR body plus any added lines in changed .md/docs files, resolves
// each one against the real record (arXiv abs API / DOI content
// negotiation), and posts one PR comment reporting MATCH / MISMATCH /
// unresolvable. See README.md#data-egress for exactly what this script
// sends where.
//
// Node stdlib only -- no @actions/core, no @actions/github, no npm install
// step. Inputs are read directly off process.env following GitHub's own
// INPUT_<NAME> convention (hyphens preserved, see GitRepo/REFERENCES.md
// 2026-07-11 entry); outputs are written to $GITHUB_OUTPUT the same way
// @actions/core does internally.

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { extractCitations, checkCitations, memoryCitationCache, MATCH_THRESHOLD } from './lib/citationChecker.mjs';
import { listChangedMarkdownAdditions, postPrComment } from './lib/githubApi.mjs';
import { signVerdict } from './lib/sign.mjs';

const REPO_URL = 'https://github.com/greymoth-jp/glovrex-citation-action';
const VERSION = '0.1.0';

function log(msg) {
  console.log(`[glovrex-citation-action] ${msg}`);
}

// GitHub Actions env-var convention for inputs: INPUT_<NAME>, uppercased,
// spaces -> underscores, hyphens preserved as-is.
function readInput(name) {
  const key = `INPUT_${name.replace(/ /g, '_').toUpperCase()}`;
  const v = process.env[key];
  return v && v.trim().length > 0 ? v.trim() : '';
}

function setOutput(name, value) {
  const file = process.env.GITHUB_OUTPUT;
  if (!file) return; // not running under actions/runner (e.g. bare `node index.mjs`) -- fine, just skip
  const marker = `glovrex_${Math.random().toString(36).slice(2)}`;
  fs.appendFileSync(file, `${name}<<${marker}\n${value}\n${marker}\n`);
}

function loadEvent() {
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (!eventPath || !fs.existsSync(eventPath)) {
    throw new Error(`GITHUB_EVENT_PATH not set or file missing (${eventPath ?? 'unset'}) -- this action must run on a pull_request(_target) event`);
  }
  return JSON.parse(fs.readFileSync(eventPath, 'utf8'));
}

function prContext(event) {
  const pr = event.pull_request;
  if (!pr) throw new Error('event JSON has no "pull_request" key -- this action only runs on pull_request events');
  const repoFull = event.repository?.full_name ?? '';
  const [owner, repo] = repoFull.split('/');
  if (!owner || !repo) throw new Error(`event JSON "repository.full_name" is missing or malformed: ${JSON.stringify(repoFull)}`);
  return { owner, repo, number: pr.number, body: pr.body ?? '' };
}

function dedupeCitations(perSourceLists) {
  const out = [];
  const seen = new Set();
  for (const { label, citations } of perSourceLists) {
    for (const c of citations) {
      const key = `${c.kind}:${c.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ ...c, source: label });
    }
  }
  return out;
}

function fmtCitation(c) {
  return c.kind === 'arxiv' ? `arXiv:${c.id}` : `DOI:${c.id}`;
}

function buildComment(counts, results) {
  const lines = [];
  lines.push(
    `**Glovrex citation check**: ${counts.match} MATCH / ${counts.mismatch} MISMATCH / ${counts.unresolvable} unresolvable`,
  );

  const mismatches = results.filter((r) => r.verdict === 'mismatch');
  if (mismatches.length > 0) {
    lines.push('', '**Possible fabricated citation(s):**');
    for (const r of mismatches) {
      lines.push(
        `- \`${fmtCitation(r.citation)}\` (${r.citation.source}) claimed as "${r.citation.claimedTitle}" -- ` +
          `actual title is "${r.resolvedTitle}" (similarity ${r.similarity.toFixed(2)}, below ${MATCH_THRESHOLD})`,
      );
    }
  }

  const unresolvable = results.filter((r) => r.verdict === 'unresolvable');
  if (unresolvable.length > 0) {
    lines.push('', '**Unresolvable (not a verdict either way):**');
    for (const r of unresolvable) {
      lines.push(`- \`${fmtCitation(r.citation)}\` (${r.citation.source}): ${r.reason}`);
    }
  }

  lines.push(
    '',
    '---',
    'This check reads only this PR\'s body and the added lines in its changed .md/docs files. ' +
      'The only outbound calls are to the official arXiv and DOI APIs, to confirm each citation ID is real -- ' +
      'nothing from this PR is sent anywhere else.',
    `[Glovrex](${REPO_URL}) citation-check`,
  );
  return lines.join('\n');
}

// Posts the comment, but never lets a failed post fail the check run. The
// common cause is a pull_request (not pull_request_target) event on a fork
// PR: GITHUB_TOKEN is read-only there, and the comment POST comes back 403.
// On any failure this prints the comment that would have been posted and
// moves on -- the citation result itself is still valid, and a green run
// with a printed comment beats a red ✗ on a contributor's PR over something
// this action can't control. fail-on-mismatch (checked separately by the
// caller) is the only thing that should ever fail this check.
// opts.postPrComment lets scripts/verify.mjs inject a mocked implementation.
export async function postCommentOrPrint(owner, repo, number, token, commentBody, opts = {}) {
  const post = opts.postPrComment ?? postPrComment;
  try {
    await post(owner, repo, number, token, commentBody);
    log('comment posted to PR');
    return { posted: true };
  } catch (err) {
    log(`warning: could not post PR comment (${err.message}) -- printing it instead`);
    console.log('\n----- BEGIN PR COMMENT (post failed, printed instead) -----');
    console.log(commentBody);
    console.log('----- END PR COMMENT (post failed, printed instead) -----\n');
    return { posted: false, error: err };
  }
}

async function main() {
  const tokenInput = readInput('github-token');
  const dryRunInput = readInput('dry-run') === 'true';
  const failOnMismatch = readInput('fail-on-mismatch') === 'true';
  const signingKeyInput = readInput('signing-key'); // PEM value only -- never logged
  const dryRun = dryRunInput || tokenInput === '';

  const event = loadEvent();
  const ctx = prContext(event);
  log(`${ctx.owner}/${ctx.repo}#${ctx.number} -- extracting citations${dryRun ? ' (dry-run)' : ''}`);

  const sourceLists = [{ label: 'PR body', citations: extractCitations(ctx.body) }];

  if (!dryRun) {
    try {
      const diffs = await listChangedMarkdownAdditions(ctx.owner, ctx.repo, ctx.number, tokenInput);
      for (const d of diffs) sourceLists.push({ label: d.filename, citations: extractCitations(d.addedText) });
      log(`scanned ${diffs.length} changed doc file(s) for added citations`);
    } catch (err) {
      log(`warning: could not list PR files (${err.message}) -- checking PR body only`);
    }
  }

  const citations = dedupeCitations(sourceLists);
  log(`found ${citations.length} unique citation(s)`);

  const cache = memoryCitationCache();
  const results = citations.length > 0 ? await checkCitations(citations, { cache }) : [];

  const counts = { match: 0, mismatch: 0, unresolvable: 0 };
  for (const r of results) counts[r.verdict] += 1;
  log(`resolved: ${counts.match} MATCH / ${counts.mismatch} MISMATCH / ${counts.unresolvable} unresolvable`);

  const verdictCore = {
    action: 'glovrex-citation-action',
    version: VERSION,
    repo: `${ctx.owner}/${ctx.repo}`,
    prNumber: ctx.number,
    dryRun,
    counts,
    results: results.map((r) => ({
      kind: r.citation.kind,
      id: r.citation.id,
      source: r.citation.source,
      verdict: r.verdict,
      claimedTitle: r.citation.claimedTitle ?? null,
      resolvedTitle: r.resolvedTitle ?? null,
      similarity: r.similarity ?? null,
      reason: r.reason,
    })),
  };
  const signed = signVerdict(verdictCore, signingKeyInput ? { privateKeyPem: signingKeyInput } : {});
  const workspace = process.env.GITHUB_WORKSPACE ?? process.cwd();
  const verdictPath = path.join(workspace, 'glovrex-citation-verdict.json');
  fs.writeFileSync(verdictPath, JSON.stringify(signed, null, 2));
  log(`verdict-as-data written (Ed25519-signed, keyMode=${signed.keyMode}) -> ${verdictPath}`);

  setOutput('match-count', String(counts.match));
  setOutput('mismatch-count', String(counts.mismatch));
  setOutput('unresolvable-count', String(counts.unresolvable));
  setOutput('verdict-path', verdictPath);

  if (results.length === 0) {
    log('no citations found -- skipping PR comment (nothing to report)');
  } else {
    const commentBody = buildComment(counts, results);
    if (dryRun) {
      log('dry-run -- printing comment instead of posting to GitHub:');
      console.log('\n----- BEGIN PR COMMENT (dry-run) -----');
      console.log(commentBody);
      console.log('----- END PR COMMENT (dry-run) -----\n');
    } else {
      await postCommentOrPrint(ctx.owner, ctx.repo, ctx.number, tokenInput, commentBody);
    }
  }

  if (failOnMismatch && counts.mismatch > 0) {
    log(`fail-on-mismatch=true and ${counts.mismatch} MISMATCH found -- exiting non-zero`);
    process.exitCode = 1;
    return;
  }
  process.exitCode = 0;
}

// Guarded so `import { postCommentOrPrint } from '../index.mjs'` (used by
// scripts/verify.mjs to test the fork-PR degrade path with a mocked
// postPrComment) doesn't also run the whole action as a side effect -- only
// run main() when this file is the process entry point, exactly like the
// Actions runner and `node index.mjs` invoke it.
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main().catch((err) => {
    console.error(`[glovrex-citation-action] fatal: ${err.stack ?? err.message}`);
    process.exitCode = 1;
  });
}
