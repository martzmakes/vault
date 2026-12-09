# Security

Vault is multi-tenant software that stores private notes, so reports are welcome and
taken seriously.

## Reporting a vulnerability

Please do not open a public issue for a security problem. Use GitHub's private
vulnerability reporting on this repository (Security tab, "Report a vulnerability").
Include what you found, how to reproduce it, and what an attacker could reach.

You should get a first reply within a week. This is a one-person project, so fixes
are made as quickly as one person can make them; you will be told what is happening.

## What is in scope

- Reading or writing another tenant's notes, vectors, attachments or metadata.
- Bypassing sign-in, the email allow-list, token audience or issuer checks.
- Path handling that escapes a vault's prefix.
- Server-side request forgery through webhook delivery or client metadata fetches.
- Anything that lets an unauthenticated caller spend the operator's AWS money.

The isolation model and its known limits are described in
[`docs/security-multitenancy.md`](docs/security-multitenancy.md).

## What is not a vulnerability here

- Prompt injection through note content. A note is untrusted input to whatever model
  reads it; the server cannot make a client safe against text the user stored. The
  security document covers what the server does and does not do about it.
- The absence of end-to-end encryption. The server indexes notes and needs to read
  them. This is stated in the README.

## For operators

Never commit `.env`, `cdk-outputs.json`, `cdk.context.json` or anything from a real
vault. `npm run guard` checks the Git index for the common mistakes; screenshots must
come from `npm run screenshots`, which only ever shows the synthetic sample vault.
