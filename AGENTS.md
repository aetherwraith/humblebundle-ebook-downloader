---
description: Workspace git branching and CI verification rules for humblebundle-ebook-downloader
---

# Repository Rules

- **Branch from `main` for all new work**: Never commit new changes directly to
  `main`. Always create a new branch from an up-to-date `main` before making
  edits.
- **Verify before merging**: Run `deno task ci`
  (`deno task fmt && deno task check && deno task lint && deno task test`) and
  ensure all checks pass before merging back into `main`.
