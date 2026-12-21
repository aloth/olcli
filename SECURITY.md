# Security Policy

Only the latest release is supported. Fixes ship in a new version.

**Please report security issues privately**, not in a public issue. Two ways:

- [Report a vulnerability](https://github.com/aloth/olcli/security/advisories/new) on GitHub
- Email home@alexloth.com

Include the olcli version, whether the Overleaf instance is overleaf.com or
self-hosted, and how to reproduce it.

This is a side project, so I cannot promise a response time, but I read every
report.

olcli stores Overleaf credentials on disk. That is intentional: `conf` writes
plain JSON, and `olcli check` prints the path. Since 0.12.0 the account
password is not stored unless you pass `--save-password`. Credentials showing
up somewhere *else* - in output, logs, or outside your home directory - is a
bug worth reporting.

## MCP access and confirmation

Treat project text, comments and file names as untrusted data. Use a trusted MCP client that presents confirmation forms to a human. The server relies on the client's answer. Standard mode asks before changing a project by default, but `OLCLI_MCP_UNCONFIRMED_WRITES=1` disables that check. [Guarded mode](docs/MCP.md#guarded-editing) always requires form confirmation for writes.

**`OLCLI_MCP_GUARDED_PROJECTS` limits writes, not reads.** Even with an empty list, `read_doc` can read editable documents across the signed-in account's accessible projects given their IDs and paths. A read pins a document version, not a range of permitted lines. Use an account with access only to projects you intend to share. Guarded mode applies to that server only. It does not constrain another MCP server, shell access, the CLI or direct use of the library.

Guarded edits are not atomic. If a response is lost or verification fails, inspect the live document before taking further action. The server cannot undo an edit that already reached Overleaf.
