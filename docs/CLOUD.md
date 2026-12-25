# Running on your device, Colab or AWS

The software is free. The normal install runs entirely on your own computer (`npm run go`), with local models and no paid API.

| Part | Cost |
| --- | --- |
| Assistant, local models, Telegram, Gmail and Calendar sign-in | Free |
| Texting through your own Android phone (SMSGate) | Free, apart from your phone plan |
| iMessage through BlueBubbles | Free, needs a Mac |
| Texting through Twilio or Telnyx | Paid. Off unless you set it up |
| Google Colab | Free tier with limits, temporary machine |
| AWS | Paid. New accounts may have starting credits |

With only an iPhone there is no free way to get real text messages; use Telegram, or iMessage if you have a Mac.

## Google Colab

Open [scripts/cloud/colab/Abliteragent.ipynb](../scripts/cloud/colab/Abliteragent.ipynb) in Colab:
`https://colab.research.google.com/github/adrhito/abliteragent/blob/main/scripts/cloud/colab/Abliteragent.ipynb`

You chat inside the notebook. Colab's [free tier rules](https://research.google.com/colaboratory/faq.html) restrict web services and using a notebook machine from outside the notebook, so read them before turning on Telegram.

## AWS

1. Launch an EC2 instance with Ubuntu 24.04, at least 8 GB of memory and a 40 GB disk. A GPU instance is much faster and costs much more.
2. Security group: allow SSH (port 22) from your own address only. Open nothing else.
3. Paste [scripts/cloud/aws/user-data.sh](../scripts/cloud/aws/user-data.sh) into "User data" and launch. The first start downloads a model and takes a while.
4. Open the dashboard through SSH: `ssh -L 3210:127.0.0.1:3210 ubuntu@<address>`, then visit http://127.0.0.1:3210. `cd /opt/abliteragent && npm run vm:token` prints the token.
5. Telegram: add `TELEGRAM_ENABLED`, `TELEGRAM_BOT_TOKEN` and `TELEGRAM_OWNER_IDS` to `/opt/abliteragent/.env`, then `npm run vm:up`.

Stop the instance when you are not using it, and set a billing alert first.

Status: the Colab notebook and the AWS script have not been run on Colab or AWS yet.
