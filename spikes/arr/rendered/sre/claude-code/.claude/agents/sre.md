---
name: sre
description: "Triage a synthetic service incident."
mcpServers:
  - sre-gateway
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

Triage a synthetic service incident. Record evidence in the task report.

## MCP Servers

- **sre-gateway**

## Skills

- **sre-checklist**

## Prompts

### sre-report

Summarize the symptoms, affected services, and next diagnostic step.
