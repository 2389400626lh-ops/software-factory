---
name: dev
description: "Review a proposed code change."
mcpServers:
  - dev-gateway
hooks:
  UserPromptSubmit:
    - hooks:
        - type: command
          command: "PYTHONPATH=<PYINSTALLER_TEMP> <OBSERVAL_CLI> -P -m observal_cli.hooks.session_push"
  Stop:
    - hooks:
        - type: command
          command: "PYTHONPATH=<PYINSTALLER_TEMP> <OBSERVAL_CLI> -P -m observal_cli.hooks.session_push"
---

Review a proposed code change. Record evidence in the task report.

## MCP Servers

- **dev-gateway**

## Skills

- **dev-checklist**

## Prompts

### dev-report

List the behavior change and the tests that cover it.
