# SSRS documentation

**New here? Read [system-guide.md](system-guide.md) first.** Then use this page to find the detail.

## Start with your task

| You are…                       | Read, in this order                                                                                                   |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| Taking over the project        | [system-guide.md](system-guide.md), the [main README](../README.md), [backlog.md](backlog.md)                         |
| A developer changing code      | [system-guide.md](system-guide.md), [architecture.md](architecture.md), [decisions.md](decisions.md) for that feature |
| Looking after the server       | [operations.md](operations.md), [runbook.md](runbook.md), [deployment.md](deployment.md)                              |
| The SITS team                  | [integration/sits-student-sync.md](integration/sits-student-sync.md). Nothing else is needed                          |
| Staff preparing a Google Sheet | [google-sheets-template.md](google-sheets-template.md)                                                                |
| An AI agent                    | [CLAUDE.md](../CLAUDE.md), then [For AI agents](#for-ai-agents) below                                                 |

## All documents

**Understand the system**

| Document                                     | Answers                                              |
| -------------------------------------------- | ---------------------------------------------------- |
| [system-guide.md](system-guide.md)           | What is it, how does it work, how do I take it over? |
| [requirements.md](requirements.md)           | What must it do? Glossary of terms                   |
| [architecture.md](architecture.md)           | How do the parts work inside?                        |
| [database-design.md](database-design.md)     | Which tables, rules and database roles exist?        |
| [api-specification.md](api-specification.md) | Which API routes exist, and who may call them?       |
| [security.md](security.md)                   | How are accounts and student data protected?         |

**Use and connect**

| Document                                                             | Answers                                                |
| -------------------------------------------------------------------- | ------------------------------------------------------ |
| [google-sheets-template.md](google-sheets-template.md)               | How must a term's sheet look, and what do errors mean? |
| [verifying-term-workbooks.md](verifying-term-workbooks.md)           | How do I check a sheet before connecting it?           |
| [integration/sits-student-sync.md](integration/sits-student-sync.md) | How does SITS copy student records?                    |

**Run the server**

| Document                               | Answers                                               |
| -------------------------------------- | ----------------------------------------------------- |
| [operations.md](operations.md)         | What do I check each day and week?                    |
| [runbook.md](runbook.md)               | How do I deploy, roll back, restore or fix a problem? |
| [deployment.md](deployment.md)         | How is the server set up?                             |
| [beta-checklist.md](beta-checklist.md) | How do I set up a new server?                         |

**Decisions and work**

| Document                                                             | Answers                                                   |
| -------------------------------------------------------------------- | --------------------------------------------------------- |
| [decisions.md](decisions.md)                                         | Why does it work this way? The rules in force             |
| [delivery-plan-2027.md](delivery-plan-2027.md)                       | The first decisions, D1–D38, and the term-workbook design |
| [plan-student-followup.md](plan-student-followup.md)                 | How was Follow-up designed, and in which phases?          |
| [plan-transcript-export.md](plan-transcript-export.md)               | How do transcripts work?                                  |
| [plan-group-chat-notifications.md](plan-group-chat-notifications.md) | How do Telegram notices work?                             |
| [backlog.md](backlog.md)                                             | What is left to do?                                       |
| [progress.md](progress.md)                                           | What was built and tested, by date?                       |

**History only.** [archive/](archive/README.md) (finished or replaced documents) and `qa/` (dated test
reports). Do not use them to learn how the system works today.

## When two documents disagree

The first in this list wins:

1. The code and the database migrations
2. [decisions.md](decisions.md), the newest decision first
3. [delivery-plan-2027.md](delivery-plan-2027.md) (D1–D38)
4. The other documents above
5. `archive/` and `qa/`, never

Then correct the document that is wrong.

## Decision codes

Code comments and documents point to decisions by a short code.

| Codes          | About                                                             | Where                                              |
| -------------- | ----------------------------------------------------------------- | -------------------------------------------------- |
| D              | First decisions, sheets and sync                                  | [delivery-plan-2027.md](delivery-plan-2027.md)     |
| K, G, SS, RP   | Workbook identity, grades, single-student sync, sheet replacement | [decisions.md](decisions.md)                       |
| GL             | Generations, and deleting them                                    | [decisions.md](decisions.md)                       |
| RO             | Roles and permissions                                             | [decisions.md](decisions.md)                       |
| FC, FL, LB, AA | Follow-up cards, files, labels and comments, automatic add        | [decisions.md](decisions.md)                       |
| FU             | Integration by API key                                            | [decisions.md](decisions.md)                       |
| AR             | Audit log retention                                               | [decisions.md](decisions.md)                       |
| TG, TR, SF     | Telegram, transcripts, Follow-up plan                             | [decisions.md](decisions.md) and the matching plan |

## For AI agents

- [CLAUDE.md](../CLAUDE.md) holds the binding rules: databases, privacy, tests, work modes. Read it first.
- Path-specific rules: [.claude/rules/sync.md](../.claude/rules/sync.md) and
  [.claude/rules/frontend.md](../.claude/rules/frontend.md).
- Find a feature's page, API folder, worker code and decisions in
  [system-guide.md, section 4](system-guide.md#4-features-and-where-the-code-is). Then open only those.
- Search `decisions.md` by code (for example `RO12`) instead of reading it whole.
- Machine-readable sources: `packages/database/prisma/schema.prisma`,
  [integration/sits-student-sync.yaml](integration/sits-student-sync.yaml), and Swagger at `/api/docs`
  when `SWAGGER_ENABLED=true`.
- Check a statement against the code before you rely on it. A date at the top of a document says when it
  was last checked.
- Never write to a real database, and never put student names or secrets in any output.

## Keeping the documents right

| When you change…           | Update                                                                  |
| -------------------------- | ----------------------------------------------------------------------- |
| A rule or behaviour        | [decisions.md](decisions.md), with the next free number of its code     |
| An API route               | [api-specification.md](api-specification.md)                            |
| The SITS calls or fields   | Both files in `integration/`, and tell the SITS team first              |
| A table or column          | [database-design.md](database-design.md)                                |
| A setting                  | `.env.example`, `deploy/.env.beta.example`                              |
| A server step              | [runbook.md](runbook.md)                                                |
| A feature, role or service | [system-guide.md](system-guide.md)                                      |
| Anything finished          | [progress.md](progress.md), and remove it from [backlog.md](backlog.md) |

Write each fact in one place and link to it. Use short sentences and plain words. Move a replaced
document to `archive/` instead of leaving it among the current ones.
