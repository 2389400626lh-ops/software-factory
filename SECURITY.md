# Security Policy

Software Factory is built around credential isolation, deterministic verification gates, and exact-artifact human approvals. We take security vulnerabilities in those boundaries seriously.

## Supported Versions

Software Factory is in active pre-1.0 development. Security fixes are applied to `main` and the latest `0.2.x` release line.

| Version | Supported |
| --- | --- |
| `0.2.x` / `main` | Yes |
| `< 0.2.0` | No |

## Reporting a Vulnerability

**Please do not open a public GitHub issue for a security vulnerability.**

Report vulnerabilities privately using [GitHub Security Advisories](https://github.com/agentrail-co/software-factory/security/advisories/new) on `agentrail-co/software-factory`.

Please include:

- A clear description of the issue and the security boundary affected (for example: sandbox/egress isolation, credential broker or proxy, approval-to-commit binding, hosted tenant isolation, runner enrollment, or the Mac/mobile apps).
- Reproduction steps, proof-of-concept input, or a failing test case.
- The version or commit SHA you tested.

## Response Expectations

- We aim to acknowledge private reports within **3 business days**.
- We will coordinate a fix, regression test, and disclosure timeline with you before publishing an advisory.

## Out of Scope

- Findings that require an attacker to already hold host root/admin privileges or direct write access to the coordinator's private state directory.
- Deliberately planted test fixtures and fake tokens documented in `.gitleaksignore` or `packages/redteam/`.
