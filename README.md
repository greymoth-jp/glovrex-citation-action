# Glovrex Citation Check

A GitHub Action that reads a pull request, finds the arXiv IDs and DOIs it cites, and checks each one against the real record. It posts one comment: how many citations matched, how many didn't, and the detail on anything that looks fabricated.

## What it checks

It extracts citations from two places: the PR body, and the added lines in any changed `.md`/`.mdx` file or anything under `docs/`. For each `arXiv:NNNN.NNNNN` (bare or inside a URL) or `10.XXXX/...` DOI it finds, it fetches the real title (arXiv's abstract API, or DOI content negotiation) and compares it against whatever title the PR claims nearby.

A claimed title that's a truncated prefix of the real one still counts as a match (real titles often carry a colon-subtitle a paraphrase drops). The comparison is containment, not exact string equality: every word in the claimed title has to actually be in the real one.

A citation with no network record, an API timeout, or no claimed title to compare against is reported `unresolvable`. Never a silent match. A down network never turns into a false MATCH.

## What it gets wrong

Four conditions this action deliberately does not handle, all verifiable straight from `lib/citationChecker.mjs`:

- Old-style arXiv IDs (`math/0211159`, pre-2007) are never detected. Both extraction regexes only match the post-2007 `NNNN.NNNNN` shape.
- The title comparison is containment, not equality: a claimed title whose every word happens to appear in the real title's word set counts as MATCH, even if that's a coincidence rather than an honest citation.
- A claimed title in a different language, or paraphrased enough to share few tokens with the real one, comes back MISMATCH -- even when the citation is legitimate. There's no translation step and no semantic comparison, only token overlap.
- A bare `NNNN.NNNNN`-shaped number is ignored unless the word "arxiv" appears in the 30 characters right before it. Ordinary version numbers and decimals collide with that shape too often to treat as a citation on their own.

## data-egress

This action reads two things: this PR's body, and the added lines in this PR's changed markdown/docs files (fetched via the GitHub API using the token you give it). It writes one PR comment and one local JSON artifact.

The only outbound calls it makes are to `export.arxiv.org` and `doi.org`, the official arXiv and DOI resolvers, and only to confirm a citation ID it already found in the PR is real. Nothing from the PR body or diff goes anywhere else: no third-party logging, no analytics, no storage beyond the signed verdict file this run writes into your own workspace.

## Install

Recommended, so PRs from forks get a comment too:

```yaml
# .github/workflows/citation-check.yml
name: citation-check
on:
  pull_request_target:
    types: [opened, synchronize, reopened, edited]

permissions:
  pull-requests: write

jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: greymoth-jp/glovrex-citation-action@v0
        with:
          github-token: ${{ github.token }}
```

`pull_request_target` runs with a token that can write a comment even on a fork PR, which a plain `pull_request` event's token can't do. `pull_request_target` is usually flagged as risky because it can check out and run a fork's code with that elevated token -- this action never does either, it only reads the PR body and diff through the GitHub API and calls `export.arxiv.org` / `doi.org`, so that specific risk doesn't apply here.

If you'd rather stay conservative, the plain `pull_request` event works too, with one tradeoff: on a fork PR, `GITHUB_TOKEN` is read-only there, so the comment POST comes back 403. The action degrades gracefully when that happens -- it still runs the full check, prints the comment to the workflow log instead of posting it, and the run stays green.

```yaml
on:
  pull_request:
    types: [opened, synchronize, reopened, edited]
```

Leave out `github-token` entirely (or run somewhere no token is available) and the action always runs this way regardless of which event you pick: full extraction and resolution, comment printed to the log instead of posted.

## Inputs

| input | default | |
|---|---|---|
| `github-token` | `${{ github.token }}` | reads the PR's changed files, posts the comment |
| `dry-run` | `false` | forces dry-run even when a token is present |
| `fail-on-mismatch` | `false` | exit non-zero if any citation resolves to MISMATCH |
| `signing-key` | unset | PEM Ed25519 private key to sign the verdict with (repo secret) -- see verdict-as-data below |

## Outputs

`match-count`, `mismatch-count`, `unresolvable-count`, and `verdict-path` (the signed JSON artifact this run wrote).

## verdict-as-data

Every run writes `glovrex-citation-verdict.json` into the workspace: the full per-citation result, Ed25519-signed over its canonical JSON (`lib/sign.mjs`). Anyone can re-verify the signature offline with `verifyVerdict()`. It's a signature over the actual result, not a claim about the result -- and the artifact records which of three key modes produced it (`keyMode`, itself part of the signed bytes, so it can't be relabelled after the fact):

- **provided** -- you passed `signing-key` (a repo secret). The verdict is signed with your key, and the artifact carries your public key. Anyone who already trusts that public key can confirm a given verdict really came from you.
- **ephemeral** (default) -- no `signing-key` was given, so the action generates a fresh Ed25519 keypair for this run only, signs with it, and never persists the private half. This still proves the artifact wasn't altered after signing. It proves nothing about who signed it: anyone can generate their own key, build a different verdict, and sign that instead. Treat an ephemeral-mode signature as tamper-evidence, not as an identity claim.
- **demo** -- `fixture/demo-keys/` holds a keypair checked into this repo on purpose, used only by `scripts/verify.mjs` to exercise provided-mode end to end. That private key is public. Never trust a verdict signed with it.

## Local dev

No install step (`node` stdlib only). `node scripts/verify.mjs` runs the four fixtures under `fixture/` through the real entry point, re-runs one of them with `signing-key` set to the demo key at `fixture/demo-keys/` to exercise provided mode, checks the diff-scan and comment-post paths against a mocked GitHub API, and independently re-verifies every signed artifact it produced.

## Provenance

The extraction and title-comparison logic here is ported from this org's `education-os` repo (`lib/triage/citationChecker.ts`, dialysis #8, 2026-07-10). Our own prior work, re-packaged as a zero-dependency Action with no coupling back to that repo.

Seeded first on greymoth-jp's own OSS repos.

MIT.
