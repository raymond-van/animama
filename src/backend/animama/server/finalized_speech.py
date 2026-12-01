"""Audio framing for finalized speech (Gemini and audio.cpp).

Gemini speaks each segment's text as written and reads numbers and symbols
itself, as 24 kHz 16-bit little-endian PCM; its small chunks are coalesced into
frames of at least 0.2 s (``pop_pcm_audio_frame``). An audio.cpp model speaks at
its own rate, in mono or stereo, which is downmixed and cut into frames of
exactly 0.2 s, the last of a segment shorter (``pop_exact_pcm_frames``), so a
segment spoken as one WAV still arrives as many frames. Neither is resampled.
"""

from __future__ import annotations

import sys
from array import array
from collections.abc import Iterator

FINALIZED_TTS_FRAME_SECONDS = 0.2
FINALIZED_TTS_PCM_FRAME_BYTES = 9600
"""0.2 s of 24 kHz 16-bit mono PCM; smaller provider chunks are coalesced to this size."""
FINALIZED_TTS_OUTPUT_FORMAT = "pcm_24000"


def pcm_output_format(rate: int) -> str:
    """The ``output_format`` of 16-bit mono PCM at ``rate``, such as ``pcm_44100``."""

    return f"pcm_{rate}"


def pcm_frame_bytes(rate: int) -> int:
    """0.2 s of 16-bit mono PCM at ``rate``."""

    return max(2, round(rate * FINALIZED_TTS_FRAME_SECONDS) * 2)


def pop_pcm_audio_frame(
    audio_buffer: bytearray, *, force: bool = False, frame_bytes: int = FINALIZED_TTS_PCM_FRAME_BYTES
) -> bytes | None:
    """Take whole samples from ``audio_buffer`` once a frame's worth is buffered, or all when ``force``."""

    if not force and len(audio_buffer) < frame_bytes:
        return None
    flushable_length = len(audio_buffer) - (len(audio_buffer) % 2)
    if flushable_length <= 0:
        return None
    frame = bytes(audio_buffer[:flushable_length])
    del audio_buffer[:flushable_length]
    return frame


def pop_exact_pcm_frames(audio_buffer: bytearray, frame_bytes: int, *, force: bool = False) -> Iterator[bytes]:
    """Take frames of exactly ``frame_bytes`` from ``audio_buffer``; with ``force``, also the whole samples left."""

    while len(audio_buffer) >= frame_bytes:
        frame = bytes(audio_buffer[:frame_bytes])
        del audio_buffer[:frame_bytes]
        yield frame
    rest = len(audio_buffer) - len(audio_buffer) % 2
    if force and rest > 0:
        frame = bytes(audio_buffer[:rest])
        del audio_buffer[:rest]
        yield frame


def mono_pcm16(pcm: bytes, channels: int) -> bytes:
    """Little-endian 16-bit PCM downmixed to mono; ``pcm`` holds whole frames of ``channels`` samples.

    Stereo is averaged per frame. Mono passes through unchanged.
    """

    if channels == 1:
        return pcm
    if channels != 2:
        raise ValueError("finalized speech is mono or stereo")
    samples = array("h")
    samples.frombytes(pcm[: len(pcm) - len(pcm) % 4])
    if sys.byteorder != "little":
        samples.byteswap()
    mixed = array("h", ((left + right) >> 1 for left, right in zip(samples[0::2], samples[1::2], strict=True)))
    if sys.byteorder != "little":
        mixed.byteswap()
    return mixed.tobytes()


__all__ = [
    "FINALIZED_TTS_FRAME_SECONDS",
    "FINALIZED_TTS_OUTPUT_FORMAT",
    "FINALIZED_TTS_PCM_FRAME_BYTES",
    "mono_pcm16",
    "pcm_frame_bytes",
    "pcm_output_format",
    "pop_exact_pcm_frames",
    "pop_pcm_audio_frame",
]
