# What it can do, compared with personal agents

Abliteragent is modelled on personal agents like Instinct and Meta Muse. This page says, in plain words, what you get, what you can switch on, and what we chose not to build.

Key: **Have** = works out of the box. **Optional** = you turn it on (the setup wizard, `npm run go`, asks). **Not built** = left out on purpose.

## What you get

| Ability | Status | How it works here |
|---|---|---|
| Chat from your phone | Have | Telegram bot, plus the dashboard. |
| Runs on your own computer | Have | Everything stays in Docker on your machine. |
| Browses the web and uses a sandboxed desktop | Have | A separate worker box does it. |
| Watch it work live | Have | The Live view card on the dashboard. |
| Sends you screenshots and files | Have | Over Telegram. |
| Remembers things, can forget on request | Have | Memory, plus `/forget <key>` on Telegram. |
| Goals and long background jobs | Have | It tells you when a job finishes. |
| Reads your Gmail | Optional | Google sign-in (`/connect gmail`) or a Gmail app password. |
| Sends email for you | Optional | Same app password. Asks you first by default. |
| Reads your calendar | Optional | The calendar's private iCal link (read only). |
| Messages you first (morning briefing, heads-ups) | Optional | Pick balanced, minimal, chatty or off. Arrives on Telegram. |
| Logs into websites for you | Optional | `npm run vm:secret -- set <name>`. The model never sees the password. |
| Asks permission before risky actions | Optional | Ask only before messages, posts and purchases (default), before sensitive things, never, or for everything. |
| Understands voice notes | Optional | Point `ASR_URL` at a speech-to-text service. |
| Limits what the sandbox can reach on the internet | Optional | The opt-in Sentinel proxy. |

## Deliberately not built

| Feature | Why not | Cheapest workaround |
|---|---|---|
| Its own email address | Needs a mail domain and spam handling. Your Gmail works fine. | Make a spare Gmail account for it and use that app password. |
| One-time virtual cards (Stripe Link) | Handing an agent a way to spend money is the riskiest thing here. | Keep permission on "ask first" and pay yourself when it asks. |
| Phone calls | Needs a phone provider and live voice. Costly and fragile. | It can text you, or draft what to say. |
| AI glasses | Needs special hardware. | Use Telegram on your phone. |
| WhatsApp, Signal | No safe official bot access. | Telegram, SMS (see SMS_ANDROID.md), or iMessage through a Mac (see IMESSAGE.md). |
| Phone location, screen or audio context | Needs an always-on phone app and gives away a lot of private data. | Tell it where you are, or send a screenshot or voice note. |
