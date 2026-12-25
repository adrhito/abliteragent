# iMessage

Apple only lets iMessage run on Apple hardware, so there is no way to receive it on a Windows PC alone. The standard workaround is
[BlueBubbles](https://bluebubbles.app): a small server app on a Mac that is signed in to iMessage. Abliteragent talks to that server.

You need: any Mac that stays on (an old Mac mini or MacBook is fine), the BlueBubbles Server app on it, and the Mac and this PC
on the same network (or a Tailscale network).

1. On the Mac, install BlueBubbles Server, sign in to iMessage in Messages, and set a server password. Note its address, for example `http://192.168.1.20:1234`.
2. In this install's `.env` set:
   ```
   IMESSAGE_ENABLED=true
   IMESSAGE_URL=http://192.168.1.20:1234
   IMESSAGE_PASSWORD=<the BlueBubbles server password>
   IMESSAGE_OWNERS=+15551234567,you@icloud.com
   ```
   `IMESSAGE_OWNERS` is the allowlist: only messages from these phone numbers or Apple IDs can drive the agent.
3. `docker compose up -d agent`. Text the Mac's iMessage account from your phone and the agent answers.

The agent polls the server every 3 seconds, so no webhook or public URL is needed. `/api/status` shows `imessage` health.
