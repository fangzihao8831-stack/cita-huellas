"""Run OnnxTR's INT8 MobileNetV3-Small + CTC recognizer on saved samples."""

from pathlib import Path
from time import perf_counter

import cv2
from onnxtr.models import recognition_predictor


ROOT = Path(__file__).resolve().parents[2]
SAMPLES = ROOT / "reports" / "verification-samples"


def main() -> None:
    paths = sorted(SAMPLES.glob("*.png"), key=lambda path: path.stat().st_mtime)
    if not paths:
        raise SystemExit(f"No PNG samples found in {SAMPLES}")

    # OnnxTR downloads/caches the static INT8 ONNX weights on first use.
    model = recognition_predictor(
        arch="crnn_mobilenet_v3_small",
        load_in_8_bit=True,
        symmetric_pad=True,
        batch_size=1,
    )

    path = paths[-1]
    image = cv2.imread(str(path), cv2.IMREAD_COLOR)
    if image is None:
        raise SystemExit(f"Could not read {path}")

    started = perf_counter()
    prediction = model([image])[0]
    elapsed_ms = (perf_counter() - started) * 1000

    print(f"sample: {path.name}")
    print(f"result: {prediction[0]}")
    print(f"confidence: {prediction[1]:.6f}")
    print(f"inference_ms: {elapsed_ms:.2f}")


if __name__ == "__main__":
    main()
