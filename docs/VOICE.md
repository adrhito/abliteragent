# Voice notes

Send the assistant a Telegram voice note and it replies as if you had typed the words. Transcription runs on your own machine with Whisper; audio is sent nowhere else.

## Turn it on (Docker)
1. Add the voice file to your compose set: `COMPOSE_FILE=docker-compose.yml:docker/compose.voice.yml` (keep any other files you already use, separated by `:`; on Windows use `;`).
2. `docker compose up -d`. The first start downloads the `base` Whisper model (a few hundred MB) into the `asr-cache` volume, so the first voice note can take a minute.

The `asr` service runs on CPU, on a private network shared only with the agent. For a different model, edit `ASR_MODEL` in `docker/compose.voice.yml` (`tiny`, `base`, `small`, ...; bigger is slower and more accurate).

## Without Docker
Run any server compatible with `openai-whisper-asr-webservice` and set `ASR_URL=http://127.0.0.1:9000`.

## Safety rules
- `ASR_URL` must be `http(s)` and point at loopback (`localhost`, `127.x`, `::1`), a private address (10.x, 172.16-31.x, 192.168.x) or a `.localhost` name. The bare host `asr` is accepted only when `CONTAINER_MODE=true`. Anything else is ignored, so a typo cannot send your voice to the internet.
- Limits: 20 MB of audio, 60 seconds to transcribe, 4000 characters of text.
- Error messages never include the server address. If the setting is invalid, voice is simply "not configured".

## Container hardening (and what is not verified)
`docker/compose.voice.yml` pins the image to the tag `v2.0.1` (not `latest`), runs it as uid 10001 with `read_only: true`, `cap_drop: [ALL]`, `no-new-privileges`, a `/tmp` tmpfs, and sends every model cache (`HOME`, `XDG_CACHE_HOME`, `HF_HOME`) to the `asr-cache` volume mounted at `/cache`.
- Not verified: the image was not pulled or started when this was written. The upstream image is built to run as root and cache under `/root/.cache`, so a non-root user or read-only root may need adjustment (a missing writable path shows up as a permission error in `docker compose logs asr`). If it will not start, first remove `read_only`/`tmpfs`, then `user`, and keep the rest.
- A tag is mutable. For a stronger pin, resolve the digest once (`docker buildx imagetools inspect onerahmet/openai-whisper-asr-webservice:v2.0.1`) and use `image: ...@sha256:<digest>`.
- `asr_net` is not `internal`, so the container still has internet egress (needed for the first model download). Once the model is cached you can set `internal: true` on `asr_net`.
