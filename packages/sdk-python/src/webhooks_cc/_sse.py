"""Server-sent events, as the request stream sends them."""

from __future__ import annotations

from collections.abc import Iterable, Iterator
from dataclasses import dataclass


@dataclass(frozen=True)
class SSEFrame:
    event: str
    data: str


def sse_lines(chunks: Iterable[bytes]) -> Iterator[str]:
    """The lines of an event stream, without their endings.

    Only a newline ends a line. ``str.splitlines`` (and so httpx's
    ``iter_lines``) also splits at U+2028, U+2029 and U+0085, which the
    server's JSON carries as they are, and would cut an event in two.
    """
    parts: list[bytes] = []
    for chunk in chunks:
        first, *rest = chunk.split(b"\n")
        parts.append(first)
        for part in rest:
            yield b"".join(parts).removesuffix(b"\r").decode("utf-8", "replace")
            parts = [part]
    if last := b"".join(parts):
        yield last.decode("utf-8", "replace")


def parse_sse(lines: Iterable[str]) -> Iterator[SSEFrame]:
    """Frames from the lines of an event stream (line endings already removed).

    ``data:`` lines join with newlines, a blank line ends a frame, and a
    comment (``: ...``) is yielded as a frame with event ``"comment"``, which
    is how the server's keepalives show up. Other fields are ignored.
    """
    event = "message"
    data: list[str] = []
    for line in lines:
        if line == "":
            if data:
                yield SSEFrame(event, "\n".join(data))
            data = []
            event = "message"
            continue
        if line.startswith(":"):
            comment = line[1:]
            yield SSEFrame("comment", comment[1:] if comment.startswith(" ") else comment)
            continue
        name, colon, value = line.partition(":")
        if not colon:
            continue
        if value.startswith(" "):
            value = value[1:]
        if name == "event":
            event = value
        elif name == "data":
            data.append(value)
    if data:
        yield SSEFrame(event, "\n".join(data))
