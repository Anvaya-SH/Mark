"""Headless non-TUI stub for colors."""

class _NoColor:
    RESET = ""
    BOLD = ""
    DIM = ""
    RED = ""
    GREEN = ""
    YELLOW = ""
    BLUE = ""
    MAGENTA = ""
    CYAN = ""
    WHITE = ""
    GRAY = ""

Colors = _NoColor()

def strip_ansi(text: str) -> str:
    return text

def colorize(text: str, *_args, **_kwargs) -> str:
    return text

color = colorize
