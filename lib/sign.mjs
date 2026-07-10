// Glovrex citation-check action -- Ed25519 signing for the verdict-as-data
// artifact.
//
// Two key modes, both handled here:
//   - provided: caller passes opts.privateKeyPem (from the `signing-key`
//     action input, meant to be a repo secret). The verdict is signed with
//     that identity; the public key is derived from it (never a separate
//     input) so a run can never claim a public key that doesn't match the
//     private key it actually signed with.
//   - ephemeral (default, opts.privateKeyPem absent): a fresh Ed25519
//     keypair is generated for THIS run only, used to sign, and then
//     dropped -- nothing under this repo persists a private key anymore.
//     This still proves the artifact wasn't altered after signing, but
//     proves nothing about who produced it: anyone can generate their own
//     ephemeral key, build a different verdict, and sign that instead. The
//     public key travels inside the artifact only so a verifier can check
//     "not tampered with", not "signed by someone in particular".
//
// `keyMode` is folded into the object that actually gets signed (not into
// the `signature` block, which sits outside the signed bytes) specifically
// so it can't be swapped after the fact: flip a signed artifact's keyMode
// from 'ephemeral' to 'provided' (or vice versa) and verifyVerdict() below
// fails, because that field was part of what got hashed and signed.

import { createHash, createPublicKey, generateKeyPairSync, sign as cryptoSign, verify as cryptoVerify } from 'node:crypto';

// Canonical JSON (sorted keys, no whitespace) so the same object always
// signs/hashes to the same bytes regardless of key insertion order.
export function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function sha256Hex(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

// Sign a verdict object (verdict-as-data). Returns the same object plus:
//   - `keyMode`: 'provided' | 'ephemeral' -- merged in BEFORE signing (see
//     module comment above), so it's covered by the signature.
//   - `signature`: { algorithm, publicKeyPem, publicKeyFingerprint, value }.
//     `value` is an Ed25519 signature (base64) over the canonical JSON of
//     everything EXCEPT `signature` itself (i.e. core + keyMode), so a
//     verifier reconstructs the exact bytes that were signed.
//     `publicKeyFingerprint` (sha256 hex of the PEM) is advisory only -- a
//     verifier can always recompute it from publicKeyPem; it exists so a
//     human skimming the JSON doesn't have to hash a PEM block by eye to
//     compare it against a known key.
//
// opts.privateKeyPem, when given, selects 'provided' mode: the matching
// public key is derived from it with crypto.createPublicKey (never taken
// from a separate input), so the artifact can never advertise a public key
// that doesn't correspond to the private key it was actually signed with.
// The private key value itself is never returned, logged, or written
// anywhere by this function.
export function signVerdict(core, opts = {}) {
  let privateKey;
  let publicKey;
  let keyMode;

  if (opts.privateKeyPem) {
    privateKey = opts.privateKeyPem;
    publicKey = createPublicKey(privateKey).export({ type: 'spki', format: 'pem' }).toString();
    keyMode = 'provided';
  } else {
    const generated = generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    privateKey = generated.privateKey;
    publicKey = generated.publicKey;
    keyMode = 'ephemeral'; // generated for this run only -- privateKey goes out of scope when this function returns
  }

  const signedCore = { ...core, keyMode };
  const canonical = stableStringify(signedCore);
  const signature = cryptoSign(null, Buffer.from(canonical, 'utf8'), privateKey);
  return {
    ...signedCore,
    signature: {
      algorithm: 'Ed25519',
      publicKeyPem: publicKey,
      publicKeyFingerprint: sha256Hex(publicKey),
      value: signature.toString('base64'),
    },
  };
}

export function verifyVerdict(signed) {
  const { signature, ...core } = signed;
  if (!signature?.value || !signature?.publicKeyPem) return false;
  const canonical = stableStringify(core);
  return cryptoVerify(null, Buffer.from(canonical, 'utf8'), signature.publicKeyPem, Buffer.from(signature.value, 'base64'));
}
