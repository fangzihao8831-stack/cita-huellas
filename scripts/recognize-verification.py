from __future__ import annotations

import json
import os
import sys
from pathlib import Path


def fail(message: str) -> None:
    print(message, file=sys.stderr)
    raise SystemExit(2)


def main() -> None:
    configured_dir = os.environ.get("CAPTCHA_MODEL_EVAL_DIR", "").strip()
    if not configured_dir:
        fail("CAPTCHA_MODEL_EVAL_DIR is not configured")

    model_dir = Path(configured_dir).expanduser().resolve()
    model_interface = model_dir / "solve_preprocessed.py"
    if not model_dir.is_dir() or not model_interface.is_file():
        fail(
            "CAPTCHA_MODEL_EVAL_DIR does not contain solve_preprocessed.py: "
            f"{model_dir}"
        )

    # Import the already evaluated model adapter instead of duplicating or
    # changing its recognition/preprocessing rules here.
    sys.path.insert(0, str(model_dir))
    try:
        import ddddocr
        from solve_preprocessed import (
            ALPHABET,
            classify,
            flatten_and_stretch,
        )
    except Exception as error:
        fail(f"model interface could not be loaded: {error}")

    image = sys.stdin.buffer.read()
    if not image:
        fail("no verification image was received on stdin")
    print(
        f"[verification-model] received_png_bytes={len(image)}",
        file=sys.stderr,
    )

    try:
        model = ddddocr.DdddOcr(beta=True, show_ad=False)
        model.set_ranges(ALPHABET)
        raw = classify(model, image)
        stretched = classify(model, flatten_and_stretch(image))
    except Exception as error:
        fail(f"model recognition failed: {error}")

    # These are the same selection/review rules used by
    # captcha_model_eval/solve_preprocessed.py.
    expected_length = 5
    raw_valid = len(raw["text"]) == expected_length
    stretched_valid = len(stretched["text"]) == expected_length
    if not raw_valid and stretched_valid:
        selected = stretched
        selected_pass = "stretch_1.15"
    else:
        selected = raw
        selected_pass = "raw"

    review = (
        raw["text"] != stretched["text"]
        or len(selected["text"]) != expected_length
    )
    result = {
        "selected": selected,
        "selected_pass": selected_pass,
        "raw": raw,
        "stretch_1.15": stretched,
        "accepted": not review,
        "review": review,
    }
    print(json.dumps(result, ensure_ascii=False, separators=(",", ":")))


if __name__ == "__main__":
    main()
