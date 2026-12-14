# Third-Party Notices

This file records third-party components used by the repository or its release
tooling. It is not a replacement for the license text of any dependency.

## PyYAML

- Scope: development and test tooling only.
- Used by: `tools/test/validate_skill.py`.
- Source: the PyYAML package from the Python Package Index.
- Distribution status: PyYAML is not bundled in any client, WorkBuddy, or offline
  release ZIP.
- License: MIT License.
- Version constraint: `requirements-dev.txt`.

## dsh-session-mailbox 0.18.0

- Upstream: [GavinMo1/dsh-session-mailbox](https://github.com/GavinMo1/dsh-session-mailbox), npm `dsh-session-mailbox@0.18.0`.
- Copyright (c) 2026 GavinMo1. [MIT license](vendor/dsh-session-mailbox-0.18.0/LICENSE).
- Source: an independent copy of the local DSH Desktop installation's published package, with [SHA-256 checksums](vendor/dsh-session-mailbox-0.18.0/SHA256SUMS). The checksums establish equality with that installation. They are not registry signatures.
- Review scope: manifest, patch, import and side-effect scan, addressing and message delivery path, file input, receipt persistence and archive behavior. Syntax checks cover every JS file. The package also offers session creation, archiving, renaming, compaction and workspace management. No lifecycle install scripts are declared. This is a focused integration review, not a complete audit.
- MAW uses the optional upstream `list_sessions`, `send_session_message` and `read_session_reply` tools for top-level coordination. Messages can wake peers. Receipt and peer metadata persist locally. The runtime never loads the vendored entry automatically. The archive contains no profile configuration or session state.

## Host services

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 0.2.2-rc.5 supplies Cordis, the tool pipeline, filesystem, skill registry and commands. The host supplies Node's built-in SQLite. Git and Unity are local executables. [ParrelSync](https://github.com/VeriorPies/ParrelSync) is optional. These runtimes are not redistributed in MAW.
