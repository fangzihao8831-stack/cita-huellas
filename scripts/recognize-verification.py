from __future__ import annotations

import io
import json
import math
import os
import sys
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import (
    TYPE_CHECKING,
    Any,
    BinaryIO,
    Literal,
    NoReturn,
    Protocol,
    TypedDict,
    cast,
)

if TYPE_CHECKING:
    from PIL.Image import Image as PillowImage


ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz"
EXPECTED_LENGTH = 5
MAX_INPUT_BYTES = 8 * 1024 * 1024
MAX_IMAGE_WIDTH = 2_048
MAX_IMAGE_HEIGHT = 2_048
MAX_IMAGE_PIXELS = 2_000_000
PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"
MIN_CONSENSUS_SUPPORT = 3

PassName = Literal[
    "raw",
    "stretch_0.95",
    "stretch_1.15",
    "invert",
    "content_x1.45",
]
PassFamily = Literal["baseline", "geometry", "polarity", "content"]
PASS_FAMILIES: dict[PassName, PassFamily] = {
    "raw": "baseline",
    "stretch_0.95": "geometry",
    "stretch_1.15": "geometry",
    "invert": "polarity",
    "content_x1.45": "content",
}


class RecognitionPass(TypedDict):
    text: str
    confidence: float


RecognitionOutput = TypedDict(
    "RecognitionOutput",
    {
        "selected": RecognitionPass,
        "selected_pass": PassName,
        "raw": RecognitionPass,
        "stretch_1.15": RecognitionPass,
        "passes": dict[PassName, RecognitionPass],
        "consensus_support": int,
        "consensus_family_count": int,
        "valid_pass_count": int,
        "accepted": bool,
        "review": bool,
    },
)


class OcrModel(Protocol):
    def classification(
        self,
        image: bytes,
        *,
        probability: bool,
        png_fix: bool,
    ) -> object: ...


class OnnxOcrModel:
    """Small inference-only equivalent of ddddocr's beta OCR path."""

    def __init__(self, model_directory: Path) -> None:
        try:
            import numpy as np
            import onnxruntime
            from PIL import Image
        except Exception as error:
            raise RuntimeError(
                f"model runtime dependency could not be loaded: {error}"
            ) from error

        model_path = model_directory / "model" / "common.onnx"
        charset_path = model_directory / "model" / "charset-beta.json"
        try:
            charset_value: object = json.loads(
                charset_path.read_text(encoding="utf-8")
            )
        except (OSError, ValueError) as error:
            raise RuntimeError(f"model charset could not be loaded: {error}") from error
        if (
            not isinstance(charset_value, list)
            or len(charset_value) != 8_210
            or any(not isinstance(character, str) for character in charset_value)
            or charset_value[0] != ""
        ):
            raise RuntimeError("model charset has an unexpected structure")

        onnxruntime.set_default_logger_severity(3)
        try:
            self._session = onnxruntime.InferenceSession(
                str(model_path),
                providers=["CPUExecutionProvider"],
            )
        except Exception as error:
            raise RuntimeError(f"model could not be loaded: {error}") from error
        inputs = self._session.get_inputs()
        if len(inputs) != 1:
            raise RuntimeError("model has an unexpected input structure")

        self._input_name = inputs[0].name
        self._charset = cast(list[str], charset_value)
        self._image_module = Image
        self._numpy: Any = np

    def classification(
        self,
        image: bytes,
        *,
        probability: bool,
        png_fix: bool,
    ) -> object:
        if not probability:
            raise ValueError("probability output is required")
        try:
            with self._image_module.open(io.BytesIO(image)) as source:
                prepared = source.copy()
            if png_fix and prepared.mode == "RGBA":
                flattened = self._image_module.new(
                    "RGB",
                    size=prepared.size,
                    color=(255, 255, 255),
                )
                flattened.paste(prepared, (0, 0), mask=prepared)
                prepared = flattened

            target_height = 64
            target_width = int(
                prepared.size[0] * (target_height / prepared.size[1])
            )
            prepared = prepared.resize(
                (target_width, target_height),
                self._image_module.Resampling.LANCZOS,
            ).convert("L")
            array = self._numpy.array(prepared).astype(self._numpy.float32)
            array = array / 255.0
            array = self._numpy.expand_dims(
                self._numpy.expand_dims(array, axis=0),
                axis=0,
            )
            output = self._session.run(
                None,
                {self._input_name: array},
            )[0]
            probabilities = softmax(self._numpy, output, axis=2)
            return {
                "text": decode_ctc(self._numpy, output, self._charset),
                "confidence": float(
                    self._numpy.mean(
                        self._numpy.max(probabilities, axis=-1)
                    )
                ),
            }
        except Exception as error:
            raise ValueError(f"model inference failed: {error}") from error


@dataclass(frozen=True)
class CandidateGroup:
    text: str
    names: tuple[PassName, ...]
    mean_confidence: float


def fail(message: str) -> NoReturn:
    print(message, file=sys.stderr)
    raise SystemExit(2)


def read_bounded_input(stream: BinaryIO) -> bytes:
    image = stream.read(MAX_INPUT_BYTES + 1)
    if not image:
        raise ValueError("no verification image was received on stdin")
    if len(image) > MAX_INPUT_BYTES:
        raise ValueError(
            f"verification image exceeds the {MAX_INPUT_BYTES}-byte input limit"
        )
    return image


def png_dimensions(image_bytes: bytes) -> tuple[int, int]:
    if len(image_bytes) < 33 or image_bytes[:8] != PNG_SIGNATURE:
        raise ValueError("verification image is not a complete PNG")
    if image_bytes[8:12] != b"\x00\x00\x00\r" or image_bytes[12:16] != b"IHDR":
        raise ValueError("verification PNG does not start with a valid IHDR chunk")

    width = int.from_bytes(image_bytes[16:20], "big")
    height = int.from_bytes(image_bytes[20:24], "big")
    if width <= 0 or height <= 0:
        raise ValueError("verification PNG width and height must be positive")
    if width > MAX_IMAGE_WIDTH:
        raise ValueError(
            f"verification PNG width {width} exceeds {MAX_IMAGE_WIDTH}"
        )
    if height > MAX_IMAGE_HEIGHT:
        raise ValueError(
            f"verification PNG height {height} exceeds {MAX_IMAGE_HEIGHT}"
        )
    if width * height > MAX_IMAGE_PIXELS:
        raise ValueError(
            "verification PNG pixel count "
            f"{width * height} exceeds {MAX_IMAGE_PIXELS}"
        )
    return width, height


def decode_png(image_bytes: bytes) -> PillowImage:
    try:
        from PIL import Image
    except Exception as error:
        raise RuntimeError(
            f"image preprocessing dependency could not be loaded: {error}"
        ) from error

    expected_size = png_dimensions(image_bytes)
    try:
        with Image.open(io.BytesIO(image_bytes)) as probe:
            if probe.format != "PNG" or probe.size != expected_size:
                raise ValueError("verification image does not match its PNG header")
            probe.verify()
        with Image.open(io.BytesIO(image_bytes)) as decoded:
            if decoded.format != "PNG" or decoded.size != expected_size:
                raise ValueError("verification image does not match its PNG header")
            decoded.load()
            return decoded.convert("RGBA")
    except (OSError, SyntaxError) as error:
        raise ValueError(f"verification PNG could not be decoded: {error}") from error


def flatten_on_white(source: PillowImage) -> PillowImage:
    from PIL import Image

    rgba = source.convert("RGBA")
    flattened = Image.new("RGBA", rgba.size, "white")
    flattened.alpha_composite(rgba)
    return flattened.convert("RGB")


def content_crop(source: PillowImage) -> PillowImage:
    gray = source.convert("L")
    pixels = gray.tobytes()
    width = gray.width
    height = gray.height
    min_column_ink = max(2, round(gray.height * 0.04))
    min_row_ink = max(2, round(gray.width * 0.01))
    columns = [
        x
        for x in range(width)
        if sum(pixels[y * width + x] < 245 for y in range(height))
        >= min_column_ink
    ]
    rows = [
        y
        for y in range(height)
        if sum(
            pixel < 245
            for pixel in pixels[y * width : (y + 1) * width]
        )
        >= min_row_ink
    ]
    if not columns or not rows:
        return source.copy()

    padding = min(16, max(2, round(min(gray.size) * 0.10)))
    left = max(0, columns[0] - padding)
    top = max(0, rows[0] - padding)
    right = min(gray.width, columns[-1] + 1 + padding)
    bottom = min(gray.height, rows[-1] + 1 + padding)
    return source.crop((left, top, right, bottom))


def resize_width(source: PillowImage, width_factor: float) -> PillowImage:
    from PIL import Image

    width = max(1, round(source.width * width_factor))
    return source.resize((width, source.height), Image.Resampling.BICUBIC)


def encode_png(source: PillowImage) -> bytes:
    output = io.BytesIO()
    source.save(output, format="PNG")
    return output.getvalue()


def invert(source: PillowImage) -> PillowImage:
    from PIL import ImageOps

    return ImageOps.invert(source.convert("RGB"))


def classify(model: OcrModel, image: bytes) -> RecognitionPass:
    raw_result = model.classification(
        image,
        probability=True,
        png_fix=True,
    )
    if not isinstance(raw_result, Mapping):
        raise ValueError("model returned a non-object classification result")

    raw_text = raw_result.get("text")
    confidence_value = raw_result.get("confidence")
    if not isinstance(raw_text, str):
        raise ValueError("model returned non-text recognition output")
    text = raw_text.casefold()
    if len(text) > 32 or any(character not in ALPHABET for character in text):
        raise ValueError("model returned invalid recognition text")
    if (
        isinstance(confidence_value, bool)
        or not isinstance(confidence_value, (int, float))
    ):
        raise ValueError("model returned a non-numeric confidence")
    confidence = float(confidence_value)
    if not math.isfinite(confidence) or not 0 <= confidence <= 1:
        raise ValueError("model returned confidence outside [0, 1]")
    return {
        "text": text,
        "confidence": round(confidence, 6),
    }


def softmax(numpy: Any, values: Any, *, axis: int) -> Any:
    exponentials = numpy.exp(
        values - numpy.max(values, axis=axis, keepdims=True)
    )
    return exponentials / numpy.sum(
        exponentials,
        axis=axis,
        keepdims=True,
    )


def decode_ctc(
    numpy: Any,
    output: Any,
    charset: list[str],
) -> str:
    if len(output.shape) == 3:
        if output.shape[1] == 1:
            predicted_indices = numpy.argmax(output[:, 0, :], axis=1)
        elif output.shape[0] == 1:
            predicted_indices = numpy.argmax(output[0, :, :], axis=1)
        else:
            predicted_indices = numpy.argmax(output[0, :, :], axis=1)
    else:
        predicted_indices = numpy.argmax(output, axis=-1)
        if predicted_indices.ndim == 0:
            predicted_indices = numpy.array([predicted_indices])

    decoded_indices: list[int] = []
    previous_index: int | None = None
    for raw_index in predicted_indices:
        index = int(raw_index)
        if index != previous_index and index != 0:
            decoded_indices.append(index)
        previous_index = index
    return "".join(
        charset[index]
        for index in decoded_indices
        if 0 <= index < len(charset)
    )


def build_pass_images(image_bytes: bytes) -> dict[PassName, bytes]:
    flattened = flatten_on_white(decode_png(image_bytes))
    cropped = content_crop(flattened)
    passes: dict[PassName, bytes] = {
        "raw": image_bytes,
        "stretch_0.95": encode_png(resize_width(flattened, 0.95)),
        "stretch_1.15": encode_png(resize_width(flattened, 1.15)),
        "invert": encode_png(invert(flattened)),
        "content_x1.45": encode_png(resize_width(cropped, 1.45)),
    }
    return passes


def configured_model_directory() -> Path:
    configured = os.environ.get("CAPTCHA_MODEL_EVAL_DIR", "").strip()
    candidate = Path(configured) if configured else Path.cwd()
    if not candidate.is_absolute():
        candidate = Path.cwd() / candidate
    candidate = candidate.resolve()
    if (candidate / "model" / "common.onnx").is_file():
        return candidate
    return (Path(__file__).resolve().parents[1] / "tools" / "captcha-model").resolve()


def select_result(
    passes: dict[PassName, RecognitionPass],
) -> tuple[PassName, int, int, int, bool]:
    pass_order = {name: index for index, name in enumerate(passes)}
    valid = [
        (name, result)
        for name, result in passes.items()
        if len(result["text"]) == EXPECTED_LENGTH
    ]
    grouped_names: dict[str, list[PassName]] = {}
    for name, result in valid:
        grouped_names.setdefault(result["text"], []).append(name)

    groups = [
        CandidateGroup(
            text=text,
            names=tuple(names),
            mean_confidence=sum(passes[name]["confidence"] for name in names)
            / len(names),
        )
        for text, names in grouped_names.items()
    ]
    groups.sort(
        key=lambda group: (
            -len(group.names),
            -group.mean_confidence,
            group.text,
        )
    )

    if not groups:
        selected_name = min(
            passes,
            key=lambda name: (
                abs(len(passes[name]["text"]) - EXPECTED_LENGTH),
                -passes[name]["confidence"],
                pass_order[name],
            ),
        )
        return selected_name, 0, 0, 0, False

    winner = groups[0]
    selected_name = min(
        winner.names,
        key=lambda name: (-passes[name]["confidence"], pass_order[name]),
    )
    winner_support = len(winner.names)
    winner_family_count = len(
        {PASS_FAMILIES[name] for name in winner.names}
    )
    runner_up_support = len(groups[1].names) if len(groups) > 1 else 0
    accepted = (
        winner_support >= MIN_CONSENSUS_SUPPORT
        and winner_family_count >= 3
        and winner_support > runner_up_support
        and winner_support * 2 > len(valid)
    )
    return (
        selected_name,
        winner_support,
        winner_family_count,
        len(valid),
        accepted,
    )


def main() -> None:
    try:
        image = read_bounded_input(sys.stdin.buffer)
        pass_images = build_pass_images(image)
    except (RuntimeError, ValueError) as error:
        fail(str(error))

    print(
        f"[verification-model] received_png_bytes={len(image)}",
        file=sys.stderr,
    )

    try:
        model = cast(OcrModel, OnnxOcrModel(configured_model_directory()))
        passes = {
            name: classify(model, pass_image)
            for name, pass_image in pass_images.items()
        }
        (
            selected_name,
            consensus_support,
            consensus_family_count,
            valid_pass_count,
            accepted,
        ) = select_result(passes)
    except Exception as error:
        fail(f"model recognition failed: {error}")

    result: RecognitionOutput = {
        "selected": passes[selected_name],
        "selected_pass": selected_name,
        "raw": passes["raw"],
        "stretch_1.15": passes["stretch_1.15"],
        "passes": passes,
        "consensus_support": consensus_support,
        "consensus_family_count": consensus_family_count,
        "valid_pass_count": valid_pass_count,
        "accepted": accepted,
        "review": not accepted,
    }
    print(json.dumps(result, ensure_ascii=False, separators=(",", ":")))


if __name__ == "__main__":
    main()
