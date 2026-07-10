# Demo signing key

This is a demo Ed25519 keypair, checked into this repo on purpose, for one
job only: letting `scripts/verify.mjs` exercise the `signing-key` (provided)
key mode in `lib/sign.mjs` end to end, without a real secret.

Anyone with a copy of this repo has this private key. A verdict signed with
it proves nothing about who produced it. Do not treat a verdict signed with
this key as coming from anyone in particular, and do not point a real
workflow's `signing-key` input at it.

Public key fingerprint (sha256 hex of `ed25519-public.pem`):
`3b2372cc86df2cd4d2171e97d5c57481befe27879a243c7cf4038fcaadae7f56`
