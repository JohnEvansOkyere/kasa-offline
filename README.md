# Offline Transcriber

**Try it: https://tinyasr-phone.vercel.app**

A small installable phone app around [TinyASR](https://github.com/dkaraush/tinyasr). Speech becomes text on the phone;
no audio is uploaded. The first launch needs internet to download the model (about 40 MB). After that it works offline.

Static files, no build step. It must be served over HTTPS for the microphone to work, with the headers in `vercel.json`
for multi-threading.

Engine files come from https://huggingface.co/spaces/mrfakename/tinyasr (GPL-3.0). `worker.js` has small additions:
a `preload` message, start-up progress, and English loaded from `models/` instead of Hugging Face. The model files are
from https://huggingface.co/TelegramMessenger/TinyASR (Apache-2.0). This app is GPL-3.0 too, see `LICENSE`. After changing any file, bump `SHELL` in `sw.js`.
