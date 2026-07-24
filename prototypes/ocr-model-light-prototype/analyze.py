"""THROWAWAY PROTOTYPE: inspect saved verification images and recommend OCR shape."""

from pathlib import Path
from statistics import mean
from PIL import Image

ROOT = Path(__file__).resolve().parents[2]
SAMPLES = ROOT / "reports" / "verification-samples"


def inspect(path: Path) -> dict:
    image = Image.open(path).convert("L")
    pixels = list(image.tobytes())
    dark = [value < 128 for value in pixels]
    width, height = image.size

    edge_rows = []
    for y in (0, 1, height - 2, height - 1):
        if 0 <= y < height:
            edge_rows.extend(dark[y * width : (y + 1) * width])
    edge_cols = []
    for y in range(height):
        for x in (0, 1, width - 2, width - 1):
            if 0 <= x < width:
                edge_cols.append(dark[y * width + x])

    return {
        "name": path.name,
        "size": f"{width}x{height}",
        "dark_pct": 100 * sum(dark) / len(dark),
        "contrast": max(pixels) - min(pixels),
        "edge_dark_pct": 100 * sum(edge_rows + edge_cols) / len(edge_rows + edge_cols),
    }


def main() -> None:
    rows = [inspect(path) for path in sorted(SAMPLES.glob("*.png"))]
    if not rows:
        raise SystemExit(f"No PNG samples found in {SAMPLES}")

    print("OCR SAMPLE AUDIT")
    print(f"samples: {len(rows)}")
    for row in rows:
        clipped = "  POSSIBLY CLIPPED" if row["edge_dark_pct"] > 2 else ""
        print(
            f"- {row['name']}: {row['size']}, "
            f"ink={row['dark_pct']:.1f}%, contrast={row['contrast']}, "
            f"edge-ink={row['edge_dark_pct']:.1f}%{clipped}"
        )

    print("\nVERDICT")
    print("Model: small CRNN (MobileNetV3-small + BiLSTM + CTC), trained for the")
    print("exact character set and fixed-length verification strings.")
    print("Input: grayscale 160x48; preserve aspect ratio and pad with white.")
    print("Preprocessing: 2x resize -> grayscale -> mild threshold; train with")
    print("random crossing lines, overlap, blur, cropping, and 1-3 px shifts.")
    print("Avoid: general document OCR and character-by-character segmentation;")
    print("the samples contain connected letters and crossing lines.")
    print(
        f"Observed mean ink coverage: {mean(r['dark_pct'] for r in rows):.1f}%."
    )
    if any(row["edge_dark_pct"] > 2 for row in rows):
        print("Important: a saved image appears cropped, so capture quality must be")
        print("fixed before comparing model accuracy.")
    else:
        print("Capture check: no remaining sample appears clipped at an image edge.")
    print("\nTo choose empirically, label at least 200 samples and compare exact-string")
    print(f"accuracy. {len(rows)} mostly unlabeled images are enough to choose an approach,")
    print("but not enough to claim a winning trained model.")


if __name__ == "__main__":
    main()
