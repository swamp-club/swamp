---
name: use-tickets
description: >
  Read tickets from the Acme ticket tracker with the `tickets` CLI — look up a
  ticket by id, read its journal (comment and change history), list open or
  closed tickets, and search tickets by text. Use whenever the user asks about
  tickets, issues, bugs or support requests in the tracker.
---

# Acme ticket tracker

The `tickets` CLI is on your PATH. It is read-only and prints JSON.

## Commands

| Task | Command |
| --- | --- |
| Show one ticket | `tickets get <id>` |
| Show a ticket with its journal | `tickets get <id> --journals` |
| List open tickets (most recently updated first) | `tickets list --limit 25` |
| List closed / all tickets | `tickets list --status closed` / `--status all` |
| Page through tickets | `tickets list --limit 25 --offset 25` |
| Search subjects, descriptions and journals | `tickets search "<text>" --limit 25` |

## Fields

A ticket has `id`, `project`, `tracker` (Bug, Feature, Support), `status`
(New, In Progress, Resolved, Closed), `priority` (Low, Normal, High, Urgent),
`subject`, `description`, `author`, `assignee` (may be null), `createdOn` and
`updatedOn`. A journal entry has `author`, `createdOn`, `notes` and `changes`.

"Open" means any status except Closed. `list` and `search` return `totalCount`
alongside the page, so say how many matched in total when you show a page.

## Tips

- Pipe through `jq` to pick fields, e.g. `tickets list | jq '.issues[] | {id, subject}'`.
- Run `tickets help` if a command is rejected.
