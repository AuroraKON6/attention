# Security Policy

## Reporting a vulnerability

Please report suspected security vulnerabilities privately through GitHub's
"Report a vulnerability" advisory flow for
[AuroraKON6/attention](https://github.com/AuroraKON6/attention/security/advisories/new).
Do not open a public issue with exploit details.

Include the affected version or commit, reproduction steps, and the impact you
expect. We aim to acknowledge reports within a few business days and will
coordinate disclosure after a fix is available.

## Supported versions

Security fixes target the latest v1.4.x release on the `main` branch.

## Deployment guidance

- Production deployments must set `LUMINA_JWT_SECRET` and a strong, unique
  `ATTENTION_AUTH_SECRET`; never ship default or example secrets.
- Keep `.env`, authentication databases, private libraries, signing keys
  (`*.pem`, `*.key`), and backups out of version control.
- Test-account seeding is disabled by default. Enable
  `ATTENTION_AUTH_SEED_TEST_ACCOUNTS=true` only in isolated development or
  end-to-end test environments.
- Configure `ATTENTION_DEFAULT_AUTH_SERVER` (and client server settings)
  explicitly for self-hosted deployments; use HTTPS origins.
- Desktop release signing keys (`ATTENTION_RELEASE_SIGNING_KEY_PEM`) belong in
  GitHub Actions secrets only and are scoped to the signing steps.
