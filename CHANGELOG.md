# Changelog

All notable changes to Operant are documented here.
Format inspired by [Keep a Changelog](https://keepachangelog.com).

## [0.7.1] - 2026-12-29

### CI
- publish the OpenClaw gateway image for ARM too (cded0d0)


### Fixed
- stop plugin installs cleanly when the gateway stops (c300231)
- do not start a gateway without its required plugins (b30de57)

## [0.7.0] - 2026-12-29

### Added
- run approved app actions once and report back (39d77c8)
- upgrade the runtime to 2026.12.22 (dcdaffc)
- stop new runs at a monthly budget (6708cf1)
- default new workspaces to GPT-6.2 Sol (b44cc80)
- let people schedule tasks from chat (1bb8965)
- let people confirm changes in their own apps (c099553)


### Changed
- give approval decisions one shared path (e59e4a8)
- give permissions, plugin auth and chat tasks one path each (60dedf2)
- return private entries only when asked for (211264a)
- keep confirmation rules in one place (a36fc1d)


### Chore
- bump version to 0.7.0 (cd4054a)


### Documentation
- bring the docs up to date for 0.7.0 (6faf2cc)


### Fixed
- deliver scheduled results to the chosen chat (17ec0f5)
- let the agent find apps and send connect links (939b01f)
- give each person their own direct-message session (8b47110)
- leave Microsoft Teams out until its config is valid (a17aca5)
- let any OpenClaw model provider work (2db8197)
- stop scheduled jobs after a workspace wipe (906698e)
- make commands wait for approval in OpenClaw (4262c8c)
- offer only one-time command approvals (048706d)
- skip the personal assistant onboarding (dcbf9fd)
- keep private memories out of channel answers (aa3e1d9)
- search apps at the current Connect address (1bc719e)
- keep the approval card when a click is refused (b6013d6)
- write approval messages in plain words (05e3477)
- say when a request was already answered (ba4d5ec)
- install plugins on a new stack (b754615)
- support connected apps in the one-command install (17a6f96)


### Other
- Merge origin/main (v0.6.0) into feat/assistant-parity (7588299)


### Tests
- expect new channels to be open to everyone in them (1a40cf6)

## [0.6.0] - 2026-06-24

### Added
- official multi-arch container images and one-command installer (8a9b441)


### Documentation
- document container images, one-command install, and release publishing (347e96c)


### Fixed
- point Helm and deploy checks at the published control-plane image (27a01a8)

## [0.5.3] - 2026-06-24

### Documentation
- position Operant as the self-hosted alternative to Claude Tag (5bbfcc1)


### Fixed
- close approval, RBAC, rate-limit, redaction, and retention-wipe gaps (8f92835)

## [0.5.2] - 2026-05-31

### Documentation
- reflect source-scrubbing, boot-only seeding, and workflow locking invariants (ebc050c)


### Fixed
- workflow apply/delete locking, intent-based reconcile, boot-only seeding, strict secret-key parsing (23a5b9e)

## [0.5.1] - 2026-05-31

### Documentation
- sharpen the README for OSS, document scheduled workflows, and correct API/contributor docs (7f0b11a)


### Fixed
- harden redaction, gateway-output scrubbing, fetch timeouts, and workflow materialization (3fd83c5)

## [0.5.0] - 2026-05-31

### Added
- governed scheduled workflows (2ef16ba)


### Documentation
- document governed scheduled workflows (v0.5.0) (8cc929d)

## [0.4.0] - 2026-05-30

### Added
- governed team memory + skills store (20e0e6c)


### Documentation
- document governed memory + skills (v0.4.0) (942711f)


### Fixed
- upgrade the Operant plugin in place on reused state volumes (8d5a49b)

## [0.3.1] - 2026-05-30

### Documentation
- reflect dual-identity Pipedream policy and Teams audit attribution (9537456)


### Fixed
- enforce per-user Pipedream policy by principal and attribute Teams actors correctly (4661dfc)

## [0.3.0] - 2026-05-30

### Added
- Add login rate limiting to blunt admin-token brute-force (62bb715)
- Add per-user cost attribution and daily trend to the FinOps dashboard (a5d85e9)
- Add Teams dual-identity schema (migrations 009-011) + widen channel-policy upsert (a405fe8)
- Add Teams identifier schemas and optional dual-identity record fields (df38b17)
- Add Microsoft Teams as a dual-identity chat platform (control plane) (ff0559b)
- Add Teams to the dashboard (login, setup, policy, people) (7da7912)


### Chore
- add GitHub community health files (46a828a)


### Documentation
- Document the Pipedream sub-processor boundary and audit semantics (0e36957)
- Document Teams in the API reference and project guidance (3e2decc)
- align the README, docs, and project guidance with the Teams release (e0a5556)


### Fixed
- Fix Pipedream connect-token mint to project-scoped path (54f17b8)
- Fix dashboard E2E Pipedream stub to project-scoped connect-token path (bd5f3f5)
- close redaction gaps, bound the plugin's control-plane fetch, and harden Teams user upsert (2c0ec52)


### Other
- Update agent guidance (293e34e)
- Close verified Pipedream governance gaps (connect authz + wipe revocation) (5caf6b6)
- Record the Slack chat principal on Pipedream audit rows (72b1bac)
- Disclose Pipedream as a sub-processor at connect time (08a082c)
- Make the policy engine dual-identity (Slack + Teams) (b7013d6)
- Wire Teams into deploy, scripts, env, and docs (b94f8b5)
- Make Teams first-class in the README marketing; drop em-dashes (a86aef6)

## [0.2.0] - 2026-05-22

### Added
- Add one-click Slack app creation link (f0cd007)
- Add real-workspace screenshot to README (1fcf6bd)
- Add Unreleased section, strip dead commit hashes (5e92b64)
- Add self-serve Pipedream marketplace (4f578b3)


### Fixed
- Fix CI: let pnpm/action-setup pick version from packageManager (dccfa15)


### Other
- Rewrite README from first principles for accuracy and clarity (c723fb4)
- Polish for public-release flip (a272cde)
- Smooth the first-time install path (edc62d5)
- Reposition as 'self-hosted agents in Slack' (fc70e9a)
- Close quickstart gap after compose:up (a1c9b8e)
- Release v0.2.0 (14685cd)

## [0.1.0] - 2026-05-19

### Other
- Initial commit (49064d5)


