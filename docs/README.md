# Documentation

## Getting started

- [Quickstart: about 10 minutes on Windows](QUICKSTART.md)
- [Local setup](SETUP.md)
- [Run it in its own Linux machine (clone and go)](VM.md)
- [Running on your device, Colab or AWS](CLOUD.md)
- [Operations](OPERATIONS.md)

## Texting it

- [Telegram channel (long polling)](TELEGRAM.md)
- [iMessage](IMESSAGE.md)
- [Text messages through Telnyx](TELNYX.md)
- [SMS through your own Android phone (SMSGate)](SMS_ANDROID.md)
- [SMS setup and costs](sms-costs.md)
- [Voice notes](VOICE.md)

## Mail, calendar and other services

- [Mail and calendar without OAuth](MAIL_CALENDAR.md)
- [Connecting Gmail and Calendar (Google OAuth)](GOOGLE_OAUTH.md)
- [Connectors](connectors.md)
- [Browser connector](connectors-browser.md)
- [GitHub connector](connectors-github.md)
- [Optional Notion connector](connectors-notion.md)
- [Slack connector](connectors-slack.md)
- [Remote worker connector](connectors-remote.md)

## What it does

- [What it can do, compared with personal agents](FEATURES.md)
- [Approvals](APPROVALS.md)
- [Proactive mode: the agent messages you first](PROACTIVE.md)
- [Goals and background tasks](GOALS.md)
- [Reminder scheduler (`src/scheduler.js`)](scheduler.md)
- [Searchable memory and history summarization](memory.md)
- [Persona (text-message style)](PERSONA.md)
- [Orders: operator-set spending guard](ORDERS.md)

## Models

- [Bring-your-own-key models](MODELS.md)
- [Local model tool-quality benchmark](MODEL_BENCHMARK.md)
- [Local GUI / vision model for screen work](GUI_MODEL.md)

## Security and internals

- [Secrets and logging in without the model seeing passwords](SECRETS.md)
- [Sentinel: optional egress filter for the sandbox](SENTINEL.md)
- [Running the remote worker in a disposable VM](REMOTE_WORKER.md)
- [Remote worker API contract (shared by all remote-worker modules)](REMOTE_API.md)
- [Reconciling interrupted SMS jobs](RECONCILIATION.md)
