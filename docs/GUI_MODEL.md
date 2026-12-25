# Local GUI / vision model for screen work

The main model is a small text-only model. For screen work it calls `gui_do({goal})`, and `src/connectors/gui.js` runs a loop against a separate local vision model: screenshot -> model -> one action -> repeat. Nothing is hosted; the model runs in the operator's own Ollama.

Research date: 2026-12-18, from the Ollama library pages and Hugging Face / GitHub model cards named below. Anything marked **UNVERIFIED** could not be confirmed from a page and should be tested on the machine before it is relied on. No model was downloaded or pulled while writing this.

## Candidates

Sizes are what the Ollama page states (download size; quantization is mostly not stated on the page). Fit assumes the dev PC: RTX 4060 laptop, 8 GB VRAM, and the main 4B text model already using about 3 GB (`docs/MODEL_BENCHMARK.md`).

| Model | Ollama name | Size | Image input in Ollama today | Action output | License | 8 GB fit |
|---|---|---|---|---|---|---|
| Qwen3-VL 4B / 8B (official) | `qwen3-vl:4b` 3.3 GB, `qwen3-vl:8b` 6.2 GB, `qwen3-vl:2b` 1.9 GB | listed | Yes, "Text, Image"; needs Ollama 0.12.7+ | Generic Qwen tool-call JSON (see below); GUI training claimed by the Qwen team, not benchmarked here | Not stated on the Ollama page (Qwen3-VL is Apache-2.0 on its model cards, **UNVERIFIED** here) | 4b yes; 8b only if the main model is unloaded and context is small |
| UI-TARS-1.5-7B (ByteDance) | `0000/ui-tars-1.5-7b` (15 GB, F16-sized, listed "Text" input, no readme), `0000/ui-tars-1.5-7b-q8_0`, `avil/UI-TARS` (3.6 GB, "Text" input, no readme, 1 year old) | see left | **Not shown.** Both community uploads list text input only. **UNVERIFIED** whether any of them carries the vision projector | `Thought: ...` / `Action: click(point='<point>x y</point>')` | Apache-2.0 (Hugging Face card) | Official weights are 8B in F32 on HF; a Q4 GGUF is the only practical fit. 14 community quantizations are linked from the HF card (names not checked) |
| Holo2-4B / 8B (H Company) | none found | 4B BF16 on HF | **UNVERIFIED**; HF card says quantized builds exist for llama.cpp / Ollama / LM Studio | Not stated on the card (points to the `hcompai/hai-cookbook`) | Apache-2.0 for 4B (fine-tuned from Qwen3-VL-4B-Thinking); the 30B-A3B is research-only | 4B fits |
| Holo1.5-7B / 3B | none found | | **UNVERIFIED**, no GGUF found | not checked | 7B Apache-2.0 (per search excerpt); 3B tied to Qwen's license | 7B Q4 would fit |
| MAI-UI (Alibaba Tongyi, on Qwen3-VL) | `ahmadwaqar/mai-ui` (`latest`/`2b` ~4 GB, `8b` ~18 GB) | listed | Yes, "Text, Image", 256K | JSON with `bbox_2d: [x1,y1,x2,y2]` and a `label`; coordinate range not stated | Apache-2.0 | 2b yes. These are un-quantized-looking sizes (2B at ~4 GB is F16); the 8b is too big |
| GUI-Owl, UI-Voyager | `ahmadwaqar/gui-owl`, `xuonglun123/ui-voyager` (Q8_0) | not listed | not checked | not checked | not checked | **UNVERIFIED** |
| ShowUI-2B | none found | ~2B | No (needs its own Qwen2-VL-based code path) | grounding: `[x, y]` in 0-1; navigation: `{'action':..., 'value':..., 'position':[x,y]}` | MIT | fits easily, but no Ollama route found |
| Qwen2.5-VL 3B / 7B (generic) | `qwen2.5vl:3b` 3.2 GB, `qwen2.5vl:7b` 6.0 GB | listed | Yes; needs Ollama 0.7.0+ | Absolute pixel coordinates in a resized image (GUI-agent prompts are community-made) | Not stated on the Ollama page | 3b yes |
| OS-Atlas | none checked | | | | | **UNVERIFIED**, not researched beyond name |

### Abliterated / uncensored fine-tunes

- `huihui_ai/qwen3-vl-abliterated` (tags 2b, 4b, 8b, 30b, 32b; needs Ollama 0.12.7+) and `huihui_ai/qwen2.5-vl-abliterated` (3b, 7b, 32b) exist. The 8B Instruct model card says only the text part was processed, not the image part, and gives **no refusal numbers**. It warns that safety filtering is significantly reduced.
- No abliterated build of UI-TARS, Holo, MAI-UI or ShowUI was found.
- Whether abliteration helps or hurts GUI grounding accuracy is **UNVERIFIED**; no benchmark was found. A vision model asked only to locate a button rarely needs it. Start with the plain model and switch only if it refuses real tasks.

## Ranked recommendation

1. **`qwen3-vl:4b`** (default start). It is the only option that is official, small (3.3 GB), served with image input by Ollama today, and has a documented tool-call style. Use `qwen3-vl:8b` if there is VRAM headroom or a second GPU. Grounding accuracy on this machine is **UNVERIFIED**: measure it.
2. **UI-TARS-1.5-7B**. Purpose-built for GUI use with a well-documented output format, and probably the most accurate if it can be served. The blocker is serving: the Ollama uploads found show text input only. A route that should work, **UNVERIFIED**: a Q4_K_M GGUF plus its `mmproj` file through a Modelfile (or llama.cpp's server). Treat as phase 2.
3. **Holo2-4B** once a vision-capable GGUF is confirmed; same base family as option 1 with GUI tuning, but its output format is not documented on its card.
4. `ahmadwaqar/mai-ui:2b` for a very small footprint; community upload, output format needs a parser (not shipped).
5. Qwen2.5-VL-7B/3B as a fallback if Qwen3-VL misbehaves.

Caveats that matter on 8 GB:
- **Two models do not fit together** (3 GB main + 6 GB GUI). Ollama will unload one to load the other, which adds seconds of load time per switch. 4B vision alongside the 4B main model (about 6.5 GB) is the comfortable pairing.
- **Screenshots cost context.** `scripts/start-local.ps1` sets `OLLAMA_CONTEXT_LENGTH=4096`. A 1080p screenshot is thousands of image tokens. The connector sends `num_ctx` 8192 per request (`guiNumCtx`), which makes Ollama reload the model at that context. Prefer a VM resolution near 1280x720.
- Models, especially the "thinking" variants, can spend the token budget reasoning. `guiMaxTokens` defaults to 1024; `<think>` blocks are stripped.
- Small GUI models mis-click. The loop reports what was done, never claims success on its own, and the lead should treat `finalNote` as a claim to verify (for example with `remote_desktop_ui_tree`).

## Output formats and the shipped parsers

Two parsers ship; choose with `guiParser` (`auto` by default: names containing `ui-tars` use `uitars`, everything else uses `qwen`).

- **`qwen`** (Qwen3-VL, Qwen2.5-VL, Holo-style JSON, MAI-UI-style JSON). The connector's own system prompt asks for `<tool_call>{"name":"computer_use","arguments":{"action":"left_click","coordinate":[x,y]}}</tool_call>` with actions `left_click, double_click, right_click, type, key, scroll, wait, terminate`. The parser takes the first JSON object in the reply (inside tags, code fences or prose), accepts aliases (`click`, `hotkey`, `finished`, ...), accepts `coordinate`, `point`, `position`, `bbox_2d` (centre) or `x`/`y`. The prompt tells the model the coordinate grid is 0-1000, so scaling is self-consistent even though the real native range of Qwen3-VL is **UNVERIFIED** (sources disagreed between 0-999, 0-1000 and pixels). Set `guiCoordSpace` to `pixels` or `relative1` if a model behaves differently.
- **`uitars`**. Reply is `Thought: ...` then `Action: name(args)`. Action space taken from ByteDance's `codes/ui_tars/prompt.py`: `click(point='<point>x1 y1</point>')`, `left_double`, `right_single`, `drag`, `hotkey(key='ctrl c')`, `type(content='...')`, `scroll(point=..., direction=...)`, `wait()`, `finished(content='...')`. The older `start_box='(x,y)'` and `<|box_start|>` forms are also parsed (a 4-number box becomes its centre). Coordinates are pixels of the model's resized image, so they are mapped back with the documented `smart_resize` (factor 28) from `README_coordinates.md`. **Caveat:** if Ollama/llama.cpp resizes the image differently from `smart_resize`, clicks drift proportionally; check with one known-position click first. `drag`, `long_press`, mobile actions and left/right scroll are not supported and are reported as unsupported.

ShowUI and others are not parsed; add a parser object `{name, prompt(), parse()}` and pass it as `config.guiParserImpl` for another family.

## Connector

`createGui({ config, fetchImpl, worker })` returns `{ definitions(), execute(name, args, ctx), status(), probe() }`. Tool: `gui_do({ goal, maxSteps? })`.

Result: `{ success, steps: [{action, note}], finalNote, untrusted: true, source: 'gui_model' }`. Typed text is never echoed back (only its length). Everything in the result derives from screen content and model output, so it is untrusted data.

Config keys:

| Key | Default | Meaning |
|---|---|---|
| `guiModel` | empty | Ollama model name; empty = unconfigured, no tool offered |
| `guiBaseUrl` | `http://127.0.0.1:11434` | Must be loopback unless `guiAllowNonLoopback: true` |
| `guiMaxSteps` | 12 | Default step cap, clamped 1..30 (the tool arg `maxSteps` is also capped at 30) |
| `guiStepTimeoutMs` | 120000 | Per screenshot / model call / desktop action |
| `guiTotalTimeoutMs` | 600000 | Absolute time limit for the whole run |
| `guiSettleMs` | 500 | Pause after each action so the screen can update |
| `guiNumCtx` / `guiMaxTokens` | 8192 / 1024 | Sent to Ollama as `num_ctx` / `num_predict` |
| `guiParser` / `guiCoordSpace` | `auto` / parser default | See above |

Loop rules: one action per step; `done`/`fail` from the model end the run; coordinates outside the screenshot are rejected (never sent to the worker) and count as an invalid reply; 3 invalid replies in a row abort; the third identical consecutive action is aborted unexecuted (so a legitimate triple scroll must vary its position); one `gui_do` at a time; errors from Ollama or the worker end the run with `success:false` and the steps so far.

`status()` is synchronous and never touches the network. States: `unconfigured` (no `guiModel`), `misconfigured` (non-loopback URL), `unverified` (not yet probed; `reachable: null`), `unreachable`, `model_missing`, `no_worker`, `ready`. `await gui.probe()` does `GET /api/tags` and updates it; `ready` requires the probe to have succeeded and the model to be in the list (exact name, or name + `:latest`).

## What the lead must wire

1. Add to config: `guiModel`, `guiBaseUrl`, `guiMaxSteps`, `guiStepTimeoutMs` (optional extras above), and register `createGui({ config, fetchImpl, worker })` in `src/connectors/index.js`.
2. Provide the `worker` adapter over `src/connectors/remote.js`. Required methods, all async, matching `docs/REMOTE_API.md`:
   - `screenshotDesktop()` -> `{ base64 | bytes, width?, height? }` or `{ path, width, height }` plus `fetchScreenshotFile(path) -> { base64 }` (the current `/v1/desktop/screenshot` returns a path on the VM, so the worker needs a way to read it, for example `/v1/fs/read` is text-only and 1 MiB capped, so a binary-safe file route or inline base64 is needed; this is the one gap in the current API). Width/height are read from PNG/JPEG headers if absent. Keep screenshots under 12 MiB.
   - `click({x, y, button?, double?})`, `type({text})`, `key({keys})`, `scroll({x, y, dy})` (dy > 0 = down).
3. Call `gui.probe()` at startup and before reporting connector status.
4. Raise the tool timeout for `gui_do` (a run can last minutes; the agent default is 180000 ms, while `guiTotalTimeoutMs` defaults to 600000).
5. Before running with a real model: pull the chosen model yourself (`ollama pull qwen3-vl:4b`), then do one known-position click to confirm coordinate scaling.

## Sources

- https://ollama.com/library/qwen3-vl, https://ollama.com/library/qwen2.5vl
- https://ollama.com/0000/ui-tars-1.5-7b, https://ollama.com/avil/UI-TARS, https://ollama.com/search?q=ui-tars
- https://ollama.com/ahmadwaqar/mai-ui
- https://huggingface.co/ByteDance-Seed/UI-TARS-1.5-7B; https://github.com/bytedance/UI-TARS (`codes/ui_tars/prompt.py`, `README_coordinates.md`)
- https://huggingface.co/Hcompany/Holo2-4B; https://huggingface.co/Hcompany/Holo1.5-3B
- https://huggingface.co/showlab/ShowUI-2B
- https://huggingface.co/huihui-ai/Huihui-Qwen3-VL-8B-Instruct-abliterated; https://ollama.com/huihui_ai/qwen3-vl-abliterated
