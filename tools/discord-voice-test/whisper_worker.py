"""In-memory PCM -> local Faster-Whisper small, CPU/INT8. No SOW imports."""
import argparse
from contextlib import redirect_stdout
import json
import os
from pathlib import Path
import sys

MAX_PCM_BYTES = 20 * 48000 * 2 * 2


def find_model(explicit_path=None):
    if explicit_path:
        candidates = [Path(explicit_path)]
    else:
        project = Path(__file__).resolve().parents[2]
        hubs = [project / ".runtime-cache/huggingface/hub"]
        if os.environ.get("HF_HOME"):
            hubs.append(Path(os.environ["HF_HOME"]) / "hub")
        hubs.append(Path.home() / ".cache/huggingface/hub")
        candidates = []
        for hub in hubs:
            repo = hub / "models--Systran--faster-whisper-small"
            reference = repo / "refs/main"
            if reference.is_file():
                candidates.append(repo / "snapshots" / reference.read_text().strip())
            candidates.extend(sorted((repo / "snapshots").glob("*"), reverse=True))
    for candidate in candidates:
        if (candidate / "model.bin").is_file() and (candidate / "config.json").is_file():
            json.loads((candidate / "config.json").read_text(encoding="utf-8"))
            return candidate.resolve()
    raise FileNotFoundError("Cached Faster-Whisper small not found. Pass --model-path to its local snapshot directory.")


def pcm_to_audio(pcm):
    import numpy as np
    from scipy.signal import resample_poly

    if not pcm or len(pcm) % 4 or len(pcm) > MAX_PCM_BYTES:
        raise ValueError("Invalid 48 kHz stereo PCM16 length")
    stereo = np.frombuffer(pcm, dtype="<i2").reshape(-1, 2)
    mono = stereo.astype(np.float32).mean(axis=1) / 32768.0
    return resample_poly(mono, 1, 3).astype(np.float32)  # 48 kHz -> 16 kHz


def emit(message):
    print(json.dumps(message, ensure_ascii=False), flush=True)


def read_exact(stream, size):
    chunks = bytearray()
    while len(chunks) < size:
        chunk = stream.read(size - len(chunks))
        if not chunk:
            raise EOFError("Incomplete PCM frame")
        chunks.extend(chunk)
    return chunks


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--model-path")
    parser.add_argument("--language", default=None)
    args = parser.parse_args()
    sys.stdout.reconfigure(encoding="utf-8", line_buffering=True)
    sys.stderr.reconfigure(encoding="utf-8", line_buffering=True)

    with redirect_stdout(sys.stderr):
        from faster_whisper import WhisperModel
        model_path = find_model(args.model_path)
        model = WhisperModel(
            str(model_path), device="cpu", compute_type="int8",
            cpu_threads=min(os.cpu_count() or 4, 8), num_workers=1, local_files_only=True,
        )
    emit({"type": "ready", "model": "small", "device": model.model.device,
          "compute_type": model.model.compute_type, "model_path": str(model_path)})

    source = sys.stdin.buffer
    while True:
        line = source.readline(4097)
        if not line:
            return
        if len(line) > 4096 or not line.endswith(b"\n"):
            raise ValueError("Invalid frame header")
        header = json.loads(line)
        size = header.get("pcm_bytes")
        if type(size) is not int or size <= 0 or size > MAX_PCM_BYTES or size % 4:
            raise ValueError("Invalid PCM frame size")
        pcm = read_exact(source, size)
        try:
            with redirect_stdout(sys.stderr):
                audio = pcm_to_audio(pcm)
                segments, _ = model.transcribe(
                    audio, language=args.language, beam_size=5, temperature=0,
                    vad_filter=True, vad_parameters={"min_silence_duration_ms": 400},
                    condition_on_previous_text=False,
                )
                text = " ".join(segment.text.strip() for segment in segments).strip()
            emit({"type": "result", "id": header["id"], "user_id": header["user_id"], "text": text})
        except Exception as error:
            emit({"type": "error", "id": header["id"], "user_id": header["user_id"], "message": str(error)})
        finally:
            del pcm


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print(f"Whisper worker: {error}", file=sys.stderr)
        sys.exit(1)
