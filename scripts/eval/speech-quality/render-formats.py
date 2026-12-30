#!/usr/bin/env python3
"""Render corpus-formats.json with a local Kokoro model (sherpa-onnx, CPU).

  python render-formats.py --model-dir <kokoro-multi-lang-v1_0> --out <eval-audio>

Needs `sherpa_onnx` and `ffmpeg`; writes 16 kHz mono s16le WAV files to
<out>/formats/. No network, no cost. The audio is synthetic: it says how a
recogniser writes clean speech, not how it copes with a real speaker.
"""
import argparse, json, pathlib, subprocess
import sherpa_onnx

# Speaker ids from the kokoro-multi-lang-v1_0 speaker table.
SID = {"af_heart": 3, "am_michael": 16, "bf_emma": 21, "zf_xiaobei": 45, "zf_xiaoyi": 48, "zm_yunjian": 49}

ap = argparse.ArgumentParser()
ap.add_argument("--model-dir", required=True)
ap.add_argument("--out", required=True)
a = ap.parse_args()
m = pathlib.Path(a.model_dir)
out = pathlib.Path(a.out) / "formats"
out.mkdir(parents=True, exist_ok=True)
tts = sherpa_onnx.OfflineTts(sherpa_onnx.OfflineTtsConfig(
    model=sherpa_onnx.OfflineTtsModelConfig(
        kokoro=sherpa_onnx.OfflineTtsKokoroModelConfig(
            model=str(m / "model.onnx"), voices=str(m / "voices.bin"), tokens=str(m / "tokens.txt"),
            data_dir=str(m / "espeak-ng-data"), dict_dir=str(m / "dict"),
            lexicon=f"{m / 'lexicon-us-en.txt'},{m / 'lexicon-zh.txt'}"),
        num_threads=4, provider="cpu")))
corpus = json.loads((pathlib.Path(__file__).parent / "corpus-formats.json").read_text("utf8"))
for it in corpus["items"]:
    au = tts.generate(it["speak_text"], sid=SID[it["voice"]], speed=1.0)
    raw = b"".join(int(max(-1, min(1, x)) * 32767).to_bytes(2, "little", signed=True) for x in au.samples)
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "s16le", "-ar", str(au.sample_rate), "-ac", "1", "-i", "-",
                    "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", "-map_metadata", "-1", "-fflags", "+bitexact",
                    str(out / f"{it['id']}.wav")], input=raw, check=True)
    print(it["id"], round(len(au.samples) / au.sample_rate, 2))
