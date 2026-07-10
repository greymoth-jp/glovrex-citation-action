// Glovrex citation-check action -- self-verification (no test framework,
// Node stdlib only). Runs three checks:
//
//   A. Each fixture/pr-event-*.json driven through the REAL entry point
//      (`node index.mjs`, spawned as a subprocess with GITHUB_EVENT_PATH /
//      GITHUB_OUTPUT / GITHUB_WORKSPACE set exactly as the Actions runner
//      would) -- proves dry-run mode, live arXiv fetch, MATCH/MISMATCH/
//      no-false-positive detection, output-var writing, and the signed
//      verdict artifact (default ephemeral key mode) all work end to end.
//      Includes fixture/pr-event-edgecase.json: a URL-form citation with a
//      version suffix (arxiv.org/abs/1810.04805v2) whose claimed title is a
//      genuine truncation of the real one, proving the containment match
//      rule on a real record, not just the synthetic match/mismatch pair.
//   A2. Re-runs one fixture with the `signing-key` input set to the demo
//      private key under fixture/demo-keys/, proving provided-mode signing
//      end to end, plus a keyMode-forgery check: flipping a signed
//      artifact's top-level `keyMode` after the fact must break
//      verification, proving keyMode is inside the signed bytes.
//   B. listChangedMarkdownAdditions / addedLinesFromPatch / postPrComment
//      against a mocked fetch -- proves the "changed .md/docs" diff-scan
//      and comment-post code paths without needing a live PR to query.
//   C. Independently re-verifies the Ed25519 signature on every verdict
//      artifact A produced, using verifyVerdict from lib/sign.mjs (not
//      just trusting index.mjs's own "signed" log line).
//   D. index.mjs's postCommentOrPrint against a mocked postPrComment that
//      always returns 403 (what a fork PR on a plain pull_request event
//      gets, since GITHUB_TOKEN is read-only there) -- proves the failure
//      is swallowed (no throw), the comment gets printed instead, and the
//      run does not fail over it.
//
//   node scripts/verify.mjs

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { listChangedMarkdownAdditions, addedLinesFromPatch, postPrComment } from '../lib/githubApi.mjs';
import { extractCitations } from '../lib/citationChecker.mjs';
import { verifyVerdict } from '../lib/sign.mjs';
import { postCommentOrPrint } from '../index.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(HERE, '..');

let failures = 0;
function report(label, cond, detail) {
  if (cond) {
    console.log(`  OK   ${label}`);
  } else {
    failures++;
    console.log(`  FAIL ${label}${detail ? ' -- ' + detail : ''}`);
  }
}

// ── A. end-to-end fixture runs through the real entry point ────────────────
function runFixture(fixtureName, extraEnv = {}) {
  const eventPath = path.join(ROOT, 'fixture', fixtureName);
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'glovrex-citation-action-verify-'));
  const outputFile = path.join(workDir, 'github_output.txt');
  fs.writeFileSync(outputFile, '');

  const result = spawnSync(process.execPath, [path.join(ROOT, 'index.mjs')], {
    cwd: ROOT,
    encoding: 'utf8',
    env: {
      ...process.env,
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_OUTPUT: outputFile,
      GITHUB_WORKSPACE: workDir,
      // no INPUT_GITHUB-TOKEN set -> dry-run (matches "token 無しなら dry-run")
      ...extraEnv,
    },
  });

  // parse the heredoc-style GITHUB_OUTPUT format (name<<marker\nvalue\nmarker)
  const outputs = {};
  const raw = fs.readFileSync(outputFile, 'utf8');
  for (const b of raw.matchAll(/^([a-z-]+)<<(glovrex_\w+)\n([\s\S]*?)\n\2$/gm)) outputs[b[1]] = b[3];

  const verdictPath = path.join(workDir, 'glovrex-citation-verdict.json');
  const verdict = fs.existsSync(verdictPath) ? JSON.parse(fs.readFileSync(verdictPath, 'utf8')) : null;

  return { fixtureName, exitCode: result.status, stdout: result.stdout, stderr: result.stderr, outputs, verdict, verdictPath, workDir };
}

function sectionA() {
  console.log('\nA. fixture runs through the real entry point (node index.mjs, dry-run):');

  const match = runFixture('pr-event-match.json');
  console.log(`  -- pr-event-match.json --\n${indent(match.stdout)}`);
  if (match.stderr.trim()) console.log(`  [stderr]\n${indent(match.stderr)}`);
  report('match fixture: exit 0', match.exitCode === 0, `exit=${match.exitCode}`);
  report('match fixture: match-count output == 1', match.outputs['match-count'] === '1', JSON.stringify(match.outputs));
  report('match fixture: mismatch-count output == 0', match.outputs['mismatch-count'] === '0');
  report('match fixture: stdout contains dry-run comment block', match.stdout.includes('BEGIN PR COMMENT'));
  report('match fixture: verdict artifact written', !!match.verdict);
  if (match.verdict) {
    const r0 = match.verdict.results[0];
    console.log(`    resolved title (live arXiv fetch): "${r0?.resolvedTitle}"`);
    report('match fixture: verdict result[0].verdict == "match"', r0?.verdict === 'match');
    report('match fixture: verdict.keyMode == "ephemeral" (no signing-key input)', match.verdict.keyMode === 'ephemeral', match.verdict.keyMode);
  }

  const mismatch = runFixture('pr-event-mismatch.json');
  console.log(`  -- pr-event-mismatch.json --\n${indent(mismatch.stdout)}`);
  if (mismatch.stderr.trim()) console.log(`  [stderr]\n${indent(mismatch.stderr)}`);
  report('mismatch fixture: exit 0 (fail-on-mismatch defaults false)', mismatch.exitCode === 0, `exit=${mismatch.exitCode}`);
  report('mismatch fixture: mismatch-count output == 1', mismatch.outputs['mismatch-count'] === '1', JSON.stringify(mismatch.outputs));
  report('mismatch fixture: comment flags "Possible fabricated citation"', mismatch.stdout.includes('Possible fabricated citation'));
  if (mismatch.verdict) {
    const r0 = mismatch.verdict.results[0];
    console.log(`    resolved title (live arXiv fetch): "${r0?.resolvedTitle}"`);
    report('mismatch fixture: verdict result[0].verdict == "mismatch"', r0?.verdict === 'mismatch');
    report('mismatch fixture: verdict.keyMode == "ephemeral" (no signing-key input)', mismatch.verdict.keyMode === 'ephemeral', mismatch.verdict.keyMode);
  }

  const clean = runFixture('pr-event-clean.json');
  console.log(`  -- pr-event-clean.json --\n${indent(clean.stdout)}`);
  if (clean.stderr.trim()) console.log(`  [stderr]\n${indent(clean.stderr)}`);
  report('clean fixture: exit 0', clean.exitCode === 0, `exit=${clean.exitCode}`);
  report('clean fixture: 0 citations extracted (no false positive on version/issue numbers)', clean.stdout.includes('found 0 unique citation(s)'));
  report('clean fixture: comment skipped', clean.stdout.includes('skipping PR comment'));
  report('clean fixture: match-count output == 0', clean.outputs['match-count'] === '0');
  report('clean fixture: verdict.keyMode == "ephemeral" (no signing-key input)', clean.verdict?.keyMode === 'ephemeral', clean.verdict?.keyMode);

  const edgecase = runFixture('pr-event-edgecase.json');
  console.log(`  -- pr-event-edgecase.json --\n${indent(edgecase.stdout)}`);
  if (edgecase.stderr.trim()) console.log(`  [stderr]\n${indent(edgecase.stderr)}`);
  report('edgecase fixture: exit 0', edgecase.exitCode === 0, `exit=${edgecase.exitCode}`);
  report('edgecase fixture: match-count output == 1', edgecase.outputs['match-count'] === '1', JSON.stringify(edgecase.outputs));
  report('edgecase fixture: verdict artifact written', !!edgecase.verdict);
  if (edgecase.verdict) {
    const r0 = edgecase.verdict.results[0];
    console.log(`    claimed title (truncated, from PR body): "${r0?.claimedTitle}"`);
    console.log(`    resolved title (live arXiv fetch, full): "${r0?.resolvedTitle}"`);
    report('edgecase fixture: verdict result[0].verdict == "match" (URL form + version suffix, containment)', r0?.verdict === 'match');
    report(
      'edgecase fixture: claimedTitle is the truncated PR-body title',
      r0?.claimedTitle === 'BERT: Pre-training of Deep Bidirectional Transformers',
      r0?.claimedTitle,
    );
    report(
      'edgecase fixture: resolvedTitle is the full real title, longer than the claimed one',
      typeof r0?.resolvedTitle === 'string' && r0.resolvedTitle.length > (r0?.claimedTitle?.length ?? 0) && r0.resolvedTitle.includes('Language Understanding'),
      r0?.resolvedTitle,
    );
    report('edgecase fixture: verdict.keyMode == "ephemeral" (no signing-key input)', edgecase.verdict.keyMode === 'ephemeral', edgecase.verdict.keyMode);
  }

  // cleanup temp workspaces
  for (const r of [match, mismatch, clean, edgecase]) fs.rmSync(r.workDir, { recursive: true, force: true });

  return { match, mismatch, clean, edgecase };
}

function indent(text) {
  return text
    .trimEnd()
    .split('\n')
    .map((l) => '    ' + l)
    .join('\n');
}

// ── A2. signing-key input (provided mode) + keyMode-forgery protection ─────
function sectionKeySigning(fixtureRuns) {
  console.log('\nA2. signing-key input (provided mode) and keyMode-forgery protection:');

  const demoKeysDir = path.join(ROOT, 'fixture', 'demo-keys');
  const privateKeyPem = fs.readFileSync(path.join(demoKeysDir, 'ed25519-private.pem'), 'utf8');
  const publicKeyPem = fs.readFileSync(path.join(demoKeysDir, 'ed25519-public.pem'), 'utf8');

  const provided = runFixture('pr-event-match.json', { 'INPUT_SIGNING-KEY': privateKeyPem });
  report('provided-mode run: exit 0', provided.exitCode === 0, `exit=${provided.exitCode}`);
  report('provided-mode run: verdict artifact written', !!provided.verdict);
  if (provided.verdict) {
    report('provided-mode run: verdict.keyMode == "provided"', provided.verdict.keyMode === 'provided', provided.verdict.keyMode);
    report(
      'provided-mode run: signature.publicKeyPem matches fixture/demo-keys/ed25519-public.pem',
      provided.verdict.signature?.publicKeyPem === publicKeyPem,
    );
    report('provided-mode run: signature verifies (verifyVerdict)', verifyVerdict(provided.verdict) === true);

    const tamperedCount = { ...provided.verdict, counts: { ...provided.verdict.counts, match: provided.verdict.counts.match + 1 } };
    report('provided-mode run: tampered counts fails verification', verifyVerdict(tamperedCount) === false);

    // keyMode is folded into the SIGNED core (lib/sign.mjs), not the
    // signature block sitting outside it -- flipping it after the fact
    // must break verification, proving a verifier can't be fooled into
    // trusting a re-labelled ephemeral verdict as "provided" (or vice
    // versa) without also forging a new signature.
    const forgedToEphemeral = { ...provided.verdict, keyMode: 'ephemeral' };
    report('keyMode forgery: "provided" -> "ephemeral" post-hoc fails verification', verifyVerdict(forgedToEphemeral) === false);
  }
  fs.rmSync(provided.workDir, { recursive: true, force: true });

  const ephemeral = fixtureRuns.match.verdict;
  if (ephemeral) {
    const forgedToProvided = { ...ephemeral, keyMode: 'provided' };
    report('keyMode forgery: "ephemeral" -> "provided" post-hoc fails verification', verifyVerdict(forgedToProvided) === false);
  }
}

// ── B. changed-file diff scan + comment-post, mocked fetch (no live PR) ────
async function sectionB() {
  console.log('\nB. listChangedMarkdownAdditions / postPrComment vs a mocked GitHub API:');

  const files = [
    {
      filename: 'docs/notes.md',
      status: 'modified',
      patch:
        '@@ -1,2 +1,4 @@\n' +
        '-old line\n' +
        '+See prior work: Kernel Language Entropy: Fine-grained Uncertainty Quantification for LLMs from Semantic Similarities (arXiv:2405.20003)\n' +
        '+more context\n' +
        ' unchanged context line\n',
    },
    { filename: 'src/index.ts', status: 'modified', patch: '@@ -1 +1 @@\n-old\n+new' }, // non-doc, must be filtered
    { filename: 'README.md', status: 'added', patch: '@@ -0,0 +1,2 @@\n+# Title\n+intro line' }, // root-level .md, must count
    { filename: 'assets/removed.md', status: 'removed', patch: '@@ -1 +0,0 @@\n-gone' }, // removed file, no additions expected
  ];
  let fetchCalls = 0;
  const mockFetch = async (url) => {
    fetchCalls++;
    if (url.includes('/pulls/') && url.includes('/files')) {
      const page = Number(new URL(url).searchParams.get('page'));
      return { ok: true, status: 200, json: async () => (page === 1 ? files : []) };
    }
    return { ok: false, status: 404, text: async () => 'not mocked' };
  };

  const diffs = await listChangedMarkdownAdditions('acme', 'repo', 7, 'fake-token', { fetchImpl: mockFetch, maxPages: 5 });
  report('non-doc file (src/index.ts) filtered out', !diffs.some((d) => d.filename === 'src/index.ts'));
  report('removed file (assets/removed.md) filtered out', !diffs.some((d) => d.filename === 'assets/removed.md'));
  report('root README.md included', diffs.some((d) => d.filename === 'README.md'));
  const notes = diffs.find((d) => d.filename === 'docs/notes.md');
  report('docs/notes.md included with added-lines-only text', !!notes && notes.addedText.includes('Kernel Language Entropy') && !notes.addedText.includes('old line'));
  report('addedLinesFromPatch strips the "+" prefix and "+++" file-header lines', addedLinesFromPatch('+++ b/x\n+kept\n-dropped') === 'kept');

  if (notes) {
    const cites = extractCitations(notes.addedText);
    report('citation extracted from diff addition (arXiv:2405.20003)', cites.some((c) => c.id === '2405.20003'));
  }

  let posted;
  const mockPostFetch = async (url, init) => {
    posted = { url, method: init.method, body: JSON.parse(init.body) };
    return { ok: true, status: 201, json: async () => ({ id: 1 }) };
  };
  await postPrComment('acme', 'repo', 7, 'fake-token', 'hello from verify.mjs', { fetchImpl: mockPostFetch });
  report('postPrComment hits the issues/comments endpoint with POST', posted?.url === 'https://api.github.com/repos/acme/repo/issues/7/comments' && posted?.method === 'POST');
  report('postPrComment sends the comment body as JSON {body}', posted?.body?.body === 'hello from verify.mjs');
}

// ── C. independent Ed25519 signature re-verification ───────────────────────
function sectionC(fixtureRuns) {
  console.log('\nC. independent Ed25519 signature re-verification (lib/sign.mjs verifyVerdict):');
  for (const [label, run] of Object.entries(fixtureRuns)) {
    if (!run.verdict) {
      report(`${label}: verdict present to verify`, false, 'no verdict artifact was captured');
      continue;
    }
    report(`${label}: signature verifies`, verifyVerdict(run.verdict) === true);
    // tamper check: flipping a count must break verification
    const tampered = { ...run.verdict, counts: { ...run.verdict.counts, match: run.verdict.counts.match + 1 } };
    report(`${label}: tampered copy fails verification`, verifyVerdict(tampered) === false);
  }
}

// ── D. fork-PR graceful degrade: postPrComment mocked to return 403 ────────
async function sectionD() {
  console.log('\nD. postCommentOrPrint vs a postPrComment mocked to return 403 (fork PR on pull_request):');

  const forbidden = async () => {
    const err = new Error('GitHub comment POST 403 for acme/repo#7: Resource not accessible by integration');
    throw err;
  };

  const logs = [];
  const origLog = console.log;
  console.log = (...args) => {
    logs.push(args.join(' '));
  };
  let result;
  let threw = null;
  try {
    result = await postCommentOrPrint('acme', 'repo', 7, 'fake-token', 'hello from verify.mjs section D', {
      postPrComment: forbidden,
    });
  } catch (err) {
    threw = err;
  } finally {
    console.log = origLog;
  }

  report('postCommentOrPrint does not throw when the post is forbidden (run stays exit 0)', threw === null, threw?.message);
  report('postCommentOrPrint reports posted: false', result?.posted === false);
  report('postCommentOrPrint returns the underlying error', result?.error?.message?.includes('403'));
  report('warning log mentions the failure', logs.some((l) => l.includes('warning: could not post PR comment')));
  report('comment body is printed as a fallback', logs.some((l) => l.includes('hello from verify.mjs section D')));
  report('fallback output is bracketed by BEGIN/END markers', logs.some((l) => l.includes('BEGIN PR COMMENT (post failed, printed instead)')));
}

async function main() {
  console.log('glovrex-citation-action self-verification:');
  const fixtureRuns = sectionA();
  sectionKeySigning(fixtureRuns);
  await sectionB();
  sectionC(fixtureRuns);
  await sectionD();

  console.log(`\n${failures === 0 ? 'ALL SECTIONS OK' : failures + ' FAILURE(S)'}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('verify.mjs crashed:', err);
  process.exit(1);
});
