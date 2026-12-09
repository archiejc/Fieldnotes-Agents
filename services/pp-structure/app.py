"""Turnkey CPU/GPU PaddleOCR PP-StructureV3 HTTP microservice for FieldNotes.

Pure helper functions use ONLY Python standard library modules so unit tests can
import and verify them cleanly without requiring PaddlePaddle, PyMuPDF, Pillow,
or FastAPI to be installed. Runtime dependencies are lazily imported inside
loader functions and FastAPI endpoint handlers.
"""

from __future__ import annotations

import base64
import hmac
import html
from html.parser import HTMLParser
import io
import logging
import os
import re
import tempfile
import threading
from typing import Any, Dict, List, Mapping, Optional, Sequence, Tuple

try:
    from fastapi import FastAPI, HTTPException, Request  # type: ignore[import-not-found]
except ImportError:
    FastAPI = None  # type: ignore[assignment,misc]
    HTTPException = None  # type: ignore[assignment,misc]
    Request = Any  # type: ignore[assignment,misc]


SERVICE_NAME = "fieldnotes-pp-structure-v3"
SERVICE_VERSION = "3.0.0-docker"
PROVENANCE_TAG = "pp_structure_v3_docker"

_PUBLISHER_LOGO_RE = re.compile(
    r"(?:\b(?:elsevier|sciencedirect|springer|ieee|acm|wiley|nature\s+portfolio|"
    r"taylor\s*&\s*francis|sage\s+publications|oxford\s+university\s+press|"
    r"cambridge\s+university\s+press|mdpi|frontiers\s+in|crossmark|"
    r"check\s+for\s+updates|open\s+access|creative\s+commons|cc\s+by|orcid|"
    r"journal\s+cover|journal\s+logo|publisher\s+logo|contents\s+lists\s+available|"
    r"journal\s+homepage)\b)",
    re.IGNORECASE,
)

_EXPLICIT_FIGURE_CAPTION_RE = re.compile(
    r"^(?:fig(?:ure)?\.?|chart|scheme|plate|图)\s*[0-9IVX]+",
    re.IGNORECASE,
)

_TABLE_OR_FIG_CAPTION_RE = re.compile(
    r"^(?:table|tab\.|fig(?:ure)?\.?|chart|scheme|plate|表|图)\s*[0-9IVX]+",
    re.IGNORECASE,
)

_LATEX_CMD_RE = re.compile(r"\\[a-zA-Z]{2,}")

_STRONG_LATEX_CMD_RE = re.compile(
    r"\\(?:frac|dfrac|tfrac|sum|prod|int|iint|oint|sqrt|alpha|beta|gamma|delta|"
    r"epsilon|varepsilon|theta|lambda|mu|nu|xi|pi|rho|sigma|tau|phi|varphi|psi|omega|"
    r"Gamma|Delta|Theta|Lambda|Pi|Sigma|Phi|Psi|Omega|cdot|times|div|pm|mp|leq|geq|"
    r"neq|approx|equiv|sim|propto|in|notin|subset|subseteq|cup|cap|partial|nabla|"
    r"infty|lim|arg|min|max|mathbf|mathcal|mathbb|mathrm|boldsymbol|hat|bar|tilde|"
    r"vec|overline|underline|left|right|begin|end|to|rightarrow|leftarrow|forall|exists)\b"
)

_UNICODE_MATH_RE = re.compile(
    r"[∑∏∫√±×÷∈∉⊂⊆∪∩≈≠≤≥∞∂∇⊕⊗⊤⊥⟨⟩α-ωΑ-Ω→←↔∀∃]"
)

_MATH_IDENT_WORDS = frozenset(
    {
        "sin",
        "cos",
        "tan",
        "cot",
        "sec",
        "csc",
        "arcsin",
        "arccos",
        "arctan",
        "sinh",
        "cosh",
        "tanh",
        "log",
        "ln",
        "exp",
        "lim",
        "min",
        "max",
        "arg",
        "argmin",
        "argmax",
        "sup",
        "inf",
        "det",
        "dim",
        "mod",
        "var",
        "cov",
        "std",
        "sum",
        "prod",
        "erf",
        "sgn",
        "abs",
        "ndvi",
        "nir",
        "rgb",
        "iou",
        "mse",
        "mae",
        "rmse",
        "relu",
        "softmax",
        "sigmoid",
        "theta",
        "alpha",
        "beta",
        "gamma",
        "delta",
        "sigma",
        "lambda",
        "omega",
        "phi",
        "psi",
        "eps",
        "where",
        "and",
        "for",
        "with",
        "subject",
        "otherwise",
        "if",
        "else",
        "let",
    }
)


class _HtmlTableParser(HTMLParser):
    """Stdlib HTML table parser preserving headers, rows, and colspan/rowspan."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.rows: List[List[Tuple[str, int, int]]] = []
        self._in_row = False
        self._in_cell = False
        self._cell_buf: List[str] = []
        self._cell_colspan = 1
        self._cell_rowspan = 1
        self._current_row: List[Tuple[str, int, int]] = []

    def handle_starttag(self, tag: str, attrs: List[Tuple[str, Optional[str]]]) -> None:
        t = tag.lower()
        if t == "tr":
            self._in_row = True
            self._current_row = []
        elif t in ("td", "th"):
            if not self._in_row:
                self._in_row = True
                self._current_row = []
            self._in_cell = True
            self._cell_buf = []
            attr_map = {k.lower(): (v or "") for k, v in attrs}
            self._cell_colspan = _parse_span(attr_map.get("colspan", "1"))
            self._cell_rowspan = _parse_span(attr_map.get("rowspan", "1"))
        elif t == "br" and self._in_cell:
            self._cell_buf.append(" ")

    def handle_endtag(self, tag: str) -> None:
        t = tag.lower()
        if t in ("td", "th") and self._in_cell:
            text = _clean_cell_text("".join(self._cell_buf))
            self._current_row.append((text, self._cell_colspan, self._cell_rowspan))
            self._in_cell = False
            self._cell_buf = []
        elif t == "tr" and self._in_row:
            if self._in_cell:
                text = _clean_cell_text("".join(self._cell_buf))
                self._current_row.append((text, self._cell_colspan, self._cell_rowspan))
                self._in_cell = False
                self._cell_buf = []
            if self._current_row:
                self.rows.append(self._current_row)
            self._current_row = []
            self._in_row = False

    def handle_data(self, data: str) -> None:
        if self._in_cell:
            self._cell_buf.append(data)


def _parse_span(raw: str) -> int:
    try:
        val = int(re.sub(r"[^\d]", "", raw) or "1")
        return max(1, min(16, val))
    except ValueError:
        return 1


def _clean_cell_text(raw: str) -> str:
    unescaped = html.unescape(raw).replace("\xa0", " ")
    collapsed = re.sub(r"\s+", " ", unescaped).strip()
    return collapsed.replace("|", r"\|")


def _expand_html_grid(rows: List[List[Tuple[str, int, int]]]) -> List[List[str]]:
    """Expands colspan and rowspan cells into a rectangular 2D string grid."""
    grid: List[List[Optional[str]]] = []
    for r_idx, row in enumerate(rows):
        while len(grid) <= r_idx:
            grid.append([])
        col_idx = 0
        for text, colspan, rowspan in row:
            while col_idx < len(grid[r_idx]) and grid[r_idx][col_idx] is not None:
                col_idx += 1
            for dr in range(rowspan):
                target_r = r_idx + dr
                while len(grid) <= target_r:
                    grid.append([])
                while len(grid[target_r]) < col_idx + colspan:
                    grid[target_r].append(None)
                for dc in range(colspan):
                    if grid[target_r][col_idx + dc] is None:
                        grid[target_r][col_idx + dc] = text if (dr == 0 and dc == 0) else ""
            col_idx += colspan

    max_cols = max((len(r) for r in grid), default=0)
    normalized: List[List[str]] = []
    for r in grid:
        out_row = [cell if cell is not None else "" for cell in r]
        while len(out_row) < max_cols:
            out_row.append("")
        if any(c.strip() for c in out_row):
            normalized.append(out_row)
    return normalized


def html_table_to_markdown(html_or_md: str) -> str:
    """Converts HTML <table> markup or tabular text into a GFM Markdown pipe table.

    Preserves real headers, rows, and numeric values. NEVER emits the stub string
    "Extracted Table Region".
    """
    if not html_or_md or not html_or_md.strip():
        return ""

    trimmed = html_or_md.strip()

    # Already a Markdown pipe table
    if trimmed.startswith("|") and "|" in trimmed:
        lines = [ln.strip() for ln in trimmed.splitlines() if ln.strip()]
        if len(lines) >= 2 and re.match(r"^\|\s*[:\-| ]+\|$", lines[1]):
            return "\n".join(lines)

    # HTML table path
    if re.search(r"<(?:table|tr|td|th)\b", trimmed, re.IGNORECASE):
        parser = _HtmlTableParser()
        parser.feed(trimmed)
        parser.close()
        grid = _expand_html_grid(parser.rows)
        if not grid or not grid[0]:
            stripped = re.sub(r"<[^>]+>", " ", trimmed)
            stripped = re.sub(r"\s+", " ", html.unescape(stripped)).strip()
            return stripped

        col_count = len(grid[0])
        header_cells = [
            cell if cell.strip() else f"Col {idx + 1}"
            for idx, cell in enumerate(grid[0])
        ]
        header_line = "| " + " | ".join(header_cells) + " |"
        sep_line = "| " + " | ".join(["---"] * col_count) + " |"
        body_lines = [
            "| " + " | ".join(c if c.strip() else "—" for c in row) + " |"
            for row in grid[1:]
        ]
        return "\n".join([header_line, sep_line, *body_lines])

    # Multi-line whitespace/tab-separated tabular text fallback
    raw_lines = [ln.strip() for ln in trimmed.splitlines() if ln.strip()]
    split_rows = [
        [_clean_cell_text(part) for part in re.split(r"\t+|\s{2,}", ln) if part.strip()]
        for ln in raw_lines
    ]
    multi_col_rows = [r for r in split_rows if len(r) >= 2]
    if len(multi_col_rows) >= 2:
        col_count = max(len(r) for r in multi_col_rows)
        norm_rows = [r + [""] * (col_count - len(r)) for r in multi_col_rows]
        header_cells = [
            cell if cell.strip() else f"Col {idx + 1}"
            for idx, cell in enumerate(norm_rows[0])
        ]
        header_line = "| " + " | ".join(header_cells) + " |"
        sep_line = "| " + " | ".join(["---"] * col_count) + " |"
        body_lines = [
            "| " + " | ".join(c if c.strip() else "—" for c in row) + " |"
            for row in norm_rows[1:]
        ]
        return "\n".join([header_line, sep_line, *body_lines])

    return trimmed


def is_valid_formula(text: str) -> bool:
    """Returns True for genuine LaTeX / mathematical equations and False for prose sentences."""
    if not text or not isinstance(text, str):
        return False

    cleaned = text.strip()
    # Strip outer math delimiters
    cleaned = re.sub(r"^(?:\$\$|\$|\\\[|\\\()\s*", "", cleaned)
    cleaned = re.sub(r"\s*(?:\$\$|\$|\\\]|\\\))$", "", cleaned)
    # Strip trailing equation number like "(1)" or "(2a)"
    cleaned = re.sub(r"\s*\(\d{1,3}[a-z]?\)\s*$", "", cleaned).strip()

    if len(cleaned) < 2 or len(cleaned) > 600:
        return False

    # Reject URLs, DOIs, and explicit Figure/Table captions
    if re.search(r"(?:https?://|doi\.org|mailto:)", cleaned, re.IGNORECASE):
        return False
    if _TABLE_OR_FIG_CAPTION_RE.match(cleaned):
        return False

    # Check LaTeX & Unicode math indicators
    has_strong_latex = bool(_STRONG_LATEX_CMD_RE.search(cleaned))
    latex_cmds = _LATEX_CMD_RE.findall(cleaned)
    has_any_latex = len(latex_cmds) > 0
    unicode_math_hits = len(_UNICODE_MATH_RE.findall(cleaned))
    has_relation = bool(re.search(r"[=≈≠≤≥<>∈∉⊂⊆∝≡∼]", cleaned))
    has_sub_or_sup = bool(re.search(r"(?:[_^]\{|[A-Za-z0-9)][_^][A-Za-z0-9(])", cleaned))
    # Arithmetic operator between math tokens (not hyphenated words like "state-of-the-art")
    has_math_arith = bool(
        re.search(
            r"(?:[A-Za-z0-9)\]}]\s*[+*/÷×±]\s*[A-Za-z0-9(\[{])|"
            r"(?:[A-Za-z0-9)\]}]\s+-\s+[A-Za-z0-9(\[{])",
            cleaned,
        )
    )

    # Remove LaTeX commands before counting natural-language prose words
    without_latex = _LATEX_CMD_RE.sub(" ", cleaned)
    raw_words = re.findall(r"\b[A-Za-z]{3,}\b", without_latex)
    prose_words = [w for w in raw_words if w.lower() not in _MATH_IDENT_WORDS]
    cjk_chars = len(re.findall(r"[\u4e00-\u9fff]", without_latex))

    # Reject CJK prose sentences falsely tagged as formulas
    if cjk_chars >= 6 and not has_strong_latex and not has_relation:
        return False
    if cjk_chars >= 12 and not has_strong_latex:
        return False

    # Reject English prose sentences falsely tagged as formulas
    ends_with_sentence_punct = bool(re.search(r"[.!?。！？]$", cleaned))
    if ends_with_sentence_punct and len(prose_words) >= 4 and not has_strong_latex:
        return False
    if len(prose_words) >= 6 and not has_strong_latex:
        return False
    if len(prose_words) >= 4 and not (has_relation or has_any_latex or unicode_math_hits >= 2):
        return False

    # Must have at least one genuine mathematical signal
    if has_strong_latex or has_relation or unicode_math_hits >= 1 or has_sub_or_sup or has_math_arith:
        return True
    if has_any_latex and len(prose_words) <= 2:
        return True

    return False


def _extract_bbox_pct(bbox_pct: Any) -> Optional[Tuple[float, float, float, float]]:
    if bbox_pct is None:
        return None
    if isinstance(bbox_pct, dict):
        try:
            x = float(bbox_pct["x"])
            y = float(bbox_pct["y"])
            w = float(bbox_pct["w"])
            h = float(bbox_pct["h"])
            return (x, y, w, h)
        except (KeyError, TypeError, ValueError):
            return None
    if isinstance(bbox_pct, (list, tuple)) and len(bbox_pct) >= 4:
        try:
            x, y, w, h = (float(bbox_pct[0]), float(bbox_pct[1]), float(bbox_pct[2]), float(bbox_pct[3]))
            return (x, y, w, h)
        except (TypeError, ValueError):
            return None
    return None


def is_page1_cover_or_logo(
    page_no: int,
    bbox_pct: Any,
    caption_text: str = "",
    has_caption: bool = False,
) -> bool:
    """Filters Page 1 journal cover thumbnails, publisher logos, and small header/footer badges.

    Preserves captioned figures and substantial mid-page figures (such as an uncaptioned
    diagram at `{x: 64, y: 60, w: 28, h: 18}`).
    """
    if int(page_no) != 1:
        return False

    caption = (caption_text or "").strip()
    has_explicit_fig_num = bool(_EXPLICIT_FIGURE_CAPTION_RE.match(caption))
    if caption and _PUBLISHER_LOGO_RE.search(caption) and not has_explicit_fig_num:
        return True

    box = _extract_bbox_pct(bbox_pct)
    if has_caption or has_explicit_fig_num:
        if box is not None and (box[2] * box[3]) < 150.0:
            return True
        return False

    if box is None:
        return False

    x, y, w, h = box
    area_pct_sq = w * h  # out of 10,000 (= 100% * 100%); 3.2% of page = 320

    # Top header / cover thumbnail band
    if y < 26.0:
        return True
    # Bottom footer badge / open-access icon band
    if y >= 88.0 and h < 12.0:
        return True
    # Narrow corner badge (publisher tree logo / journal cover thumbnail)
    if w < 24.0 and h < 24.0 and (x < 18.0 or (x + w) > 82.0):
        return True
    # Tiny icons (< 3.2% of total page area)
    if area_pct_sq < 320.0:
        return True

    return False


def _block_box_pct(block: Dict[str, Any]) -> Tuple[float, float, float, float]:
    """Extracts normalized [0..100] (x, y, w, h) from a layout block dict."""
    if "bbox_pct" in block and block["bbox_pct"] is not None:
        parsed = _extract_bbox_pct(block["bbox_pct"])
        if parsed is not None:
            return parsed
    if "bbox" in block and isinstance(block["bbox"], dict):
        parsed = _extract_bbox_pct(block["bbox"])
        if parsed is not None:
            return parsed

    raw = block.get("block_bbox") or block.get("bbox")
    if isinstance(raw, (list, tuple)) and len(raw) >= 4:
        x1, y1, x2, y2 = float(raw[0]), float(raw[1]), float(raw[2]), float(raw[3])
        pw = float(block.get("page_width") or 100.0)
        ph = float(block.get("page_height") or 100.0)
        if pw <= 0:
            pw = 100.0
        if ph <= 0:
            ph = 100.0
        # Handle [x1, y1, x2, y2] in pixel or 0..100 space
        x = (x1 / pw) * 100.0
        y = (y1 / ph) * 100.0
        w = max(0.0, ((x2 - x1) / pw) * 100.0)
        h = max(0.0, ((y2 - y1) / ph) * 100.0)
        return (x, y, w, h)

    return (0.0, 50.0, 100.0, 1.0)


def order_blocks_reading_order(blocks: Sequence[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Orders blocks in natural reading order: full-width blocks split vertical bands;
    two-column bands read Left Column (top->bottom) then Right Column (top->bottom).
    """
    if not blocks:
        return []

    indexed: List[Tuple[Tuple[float, float, float, float], int, Dict[str, Any]]] = [
        (_block_box_pct(blk), i, blk) for i, blk in enumerate(blocks)
    ]
    indexed.sort(key=lambda item: (round(item[0][1], 2), round(item[0][0], 2), item[1]))

    def is_full_width(box: Tuple[float, float, float, float]) -> bool:
        x, _y, w, _h = box
        right = x + w
        if w >= 54.0:
            return True
        if x < 44.0 and right > 56.0 and w >= 26.0:
            return True
        return False

    ordered: List[Dict[str, Any]] = []
    pending_band: List[Tuple[Tuple[float, float, float, float], int, Dict[str, Any]]] = []

    def flush_band() -> None:
        if not pending_band:
            return
        left_col = [item for item in pending_band if item[0][0] + item[0][2] <= 53.5 and item[0][0] < 46.0]
        right_col = [item for item in pending_band if item[0][0] >= 46.5]
        assigned_ids = {id(it) for it in left_col} | {id(it) for it in right_col}
        ambiguous = [item for item in pending_band if id(item) not in assigned_ids]

        if left_col and right_col:
            for item in ambiguous:
                center_x = item[0][0] + item[0][2] / 2.0
                if center_x < 50.0:
                    left_col.append(item)
                else:
                    right_col.append(item)
            left_col.sort(key=lambda it: (it[0][1], it[0][0], it[1]))
            right_col.sort(key=lambda it: (it[0][1], it[0][0], it[1]))
            ordered.extend(it[2] for it in left_col)
            ordered.extend(it[2] for it in right_col)
        else:
            band_sorted = sorted(pending_band, key=lambda it: (round(it[0][1], 2), it[0][0], it[1]))
            ordered.extend(it[2] for it in band_sorted)
        pending_band.clear()

    for item in indexed:
        if is_full_width(item[0]):
            flush_band()
            ordered.append(item[2])
        else:
            pending_band.append(item)
    flush_band()

    return ordered


def parse_page_range(
    total_pages: int,
    start_page: Optional[int] = None,
    end_page: Optional[int] = None,
) -> Tuple[int, int]:
    """Computes validated 1-based inclusive (start_page, end_page) batch bounds."""
    total = int(total_pages)
    if total <= 0:
        return (0, 0)

    start = 1 if start_page is None else max(1, int(start_page))
    end = total if end_page is None else min(total, int(end_page))

    if start > total:
        return (total + 1, total)
    if end < start:
        raise ValueError(f"Invalid page range: start_page ({start}) > end_page ({end})")
    return (start, end)


# ---------------------------------------------------------------------------
# Runtime Device Telemetry, Bearer Auth & Lazy Pipeline Loaders
# ---------------------------------------------------------------------------

_GPU_DEVICE_RE = re.compile(r"^(?:gpu|cuda)(?::(\d+))?$", re.IGNORECASE)
_SAFE_DEVICE_LABEL_RE = re.compile(r"^[a-zA-Z0-9_.:-]{1,24}$")
UNAUTHORIZED_DETAIL = "Unauthorized: valid Bearer token required."

_pipeline_lock = threading.Lock()
_pipeline_instance: Any = None
_pipeline_error: Optional[str] = None


def _parse_bool_env(name: str, default: bool = False) -> bool:
    raw = os.getenv(name)
    if raw is None or not raw.strip():
        return default
    val = raw.strip().lower()
    if val in ("1", "true", "yes", "on"):
        return True
    if val in ("0", "false", "no", "off"):
        return False
    return default


def _parse_int_env(
    env_map: Mapping[str, str],
    name: str,
    default: int,
    min_val: int = 1,
    max_val: int = 64,
) -> int:
    raw = env_map.get(name)
    if raw is None or not str(raw).strip():
        return default
    try:
        parsed = int(str(raw).strip())
        return max(min_val, min(max_val, parsed))
    except (TypeError, ValueError):
        return default


def get_configured_auth_token(env: Optional[Mapping[str, str]] = None) -> Optional[str]:
    """Resolves optional Bearer auth token from PP_STRUCTURE_V3_TOKEN or FIELDNOTES_PP_STRUCTURE_TOKEN."""
    env_map: Mapping[str, str] = os.environ if env is None else env
    primary = (env_map.get("PP_STRUCTURE_V3_TOKEN") or "").strip()
    if primary:
        return primary
    fallback = (env_map.get("FIELDNOTES_PP_STRUCTURE_TOKEN") or "").strip()
    if fallback:
        return fallback
    return None


def verify_bearer_token(auth_header: Optional[str], expected_token: Optional[str]) -> bool:
    """Verifies optional Bearer/token Authorization header in constant time.

    When expected_token is None or empty, authentication is disabled (zero-config local Docker).
    NEVER logs or exposes token contents.
    """
    expected = (expected_token or "").strip()
    if not expected:
        return True
    if not auth_header or not isinstance(auth_header, str):
        return False

    parts = auth_header.strip().split(None, 1)
    if len(parts) != 2:
        return False
    scheme, candidate = parts[0].lower(), parts[1].strip()
    if scheme not in ("bearer", "token") or not candidate:
        return False

    return hmac.compare_digest(candidate.encode("utf-8"), expected.encode("utf-8"))


def detect_runtime_device(
    env: Optional[Mapping[str, str]] = None,
    paddle_module: Any = None,
) -> Dict[str, Any]:
    """Detects effective GPU/CPU runtime device and throughput recommendations safely.

    If PP_STRUCTURE_DEVICE requests GPU ('gpu', 'gpu:0', 'cuda', 'cuda:0') when CUDA is not
    available, logs a warning and gracefully downgrades effective device to 'cpu' without crashing.
    """
    env_map: Mapping[str, str] = os.environ if env is None else env
    raw_requested = str(env_map.get("PP_STRUCTURE_DEVICE") or "cpu").strip() or "cpu"
    gpu_match = _GPU_DEVICE_RE.match(raw_requested)
    wants_gpu = gpu_match is not None
    gpu_index = int(gpu_match.group(1)) if (gpu_match and gpu_match.group(1) is not None) else 0
    safe_requested = (
        raw_requested
        if _SAFE_DEVICE_LABEL_RE.match(raw_requested)
        else ("gpu" if wants_gpu else "cpu")
    )

    paddle_mod = paddle_module
    if paddle_mod is None:
        try:
            import paddle as _imported_paddle  # type: ignore[import-not-found]

            paddle_mod = _imported_paddle
        except Exception:
            paddle_mod = None
    elif paddle_mod is False:
        paddle_mod = None

    cuda_available = False
    gpu_name: Optional[str] = None
    device_count = 0

    if paddle_mod is not None:
        try:
            compiled_cuda = False
            device_ns = getattr(paddle_mod, "device", None)
            if device_ns is not None and callable(getattr(device_ns, "is_compiled_with_cuda", None)):
                compiled_cuda = bool(device_ns.is_compiled_with_cuda())
            elif callable(getattr(paddle_mod, "is_compiled_with_cuda", None)):
                compiled_cuda = bool(paddle_mod.is_compiled_with_cuda())

            cuda_ns = getattr(device_ns, "cuda", None) if device_ns is not None else None
            if compiled_cuda:
                if cuda_ns is not None and callable(getattr(cuda_ns, "device_count", None)):
                    device_count = int(cuda_ns.device_count())
                    cuda_available = device_count > 0
                else:
                    device_count = 1
                    cuda_available = True

            if cuda_available and cuda_ns is not None and callable(getattr(cuda_ns, "get_device_name", None)):
                query_idx = gpu_index if (device_count <= 0 or gpu_index < device_count) else 0
                raw_name = cuda_ns.get_device_name(query_idx)
                if isinstance(raw_name, str) and raw_name.strip():
                    gpu_name = raw_name.strip()
        except Exception:
            cuda_available = False
            gpu_name = None
            device_count = 0

    if wants_gpu and cuda_available:
        effective_device = "gpu"
        target_idx = gpu_index if (device_count <= 0 or gpu_index < device_count) else 0
        paddle_device = f"gpu:{target_idx}"
        resolved_gpu_name: Optional[str] = gpu_name or "CUDA GPU"
        recommended_batch_size = _parse_int_env(env_map, "PP_STRUCTURE_RECOMMENDED_BATCH_SIZE", 6)
        max_concurrency = _parse_int_env(env_map, "PP_STRUCTURE_MAX_CONCURRENCY", 2, max_val=32)
        fallback_warning: Optional[str] = None
    elif wants_gpu and not cuda_available:
        effective_device = "cpu"
        paddle_device = "cpu"
        resolved_gpu_name = None
        recommended_batch_size = 2
        max_concurrency = 1
        fallback_warning = (
            f"PP_STRUCTURE_DEVICE='{safe_requested}' requested GPU acceleration, "
            "but CUDA is unavailable; falling back to CPU."
        )
        logging.warning("%s", fallback_warning)
    else:
        effective_device = "cpu"
        paddle_device = "cpu"
        resolved_gpu_name = (gpu_name or "CUDA GPU") if cuda_available else None
        recommended_batch_size = _parse_int_env(env_map, "PP_STRUCTURE_RECOMMENDED_BATCH_SIZE", 2)
        max_concurrency = _parse_int_env(env_map, "PP_STRUCTURE_MAX_CONCURRENCY", 1, max_val=32)
        fallback_warning = None

    return {
        "device": effective_device,
        "paddleDevice": paddle_device,
        "requestedDevice": safe_requested,
        "gpuAvailable": cuda_available,
        "gpuName": resolved_gpu_name,
        "recommendedBatchSize": recommended_batch_size,
        "maxConcurrency": max_concurrency,
        "fallbackWarning": fallback_warning,
    }


def build_health_payload(
    env: Optional[Mapping[str, str]] = None,
    paddle_module: Any = None,
    pipeline_loaded: Optional[bool] = None,
) -> Dict[str, Any]:
    """Builds the /health JSON telemetry payload without leaking authentication tokens."""
    telemetry = detect_runtime_device(env=env, paddle_module=paddle_module)
    auth_required = get_configured_auth_token(env=env) is not None
    loaded = (_pipeline_instance is not None) if pipeline_loaded is None else bool(pipeline_loaded)
    return {
        "ok": True,
        "status": "ready",
        "ready": True,
        "pipelineLoaded": loaded,
        "service": SERVICE_NAME,
        "version": SERVICE_VERSION,
        "serviceVersion": SERVICE_VERSION,
        "device": telemetry["device"],
        "requestedDevice": telemetry["requestedDevice"],
        "gpuAvailable": telemetry["gpuAvailable"],
        "gpuName": telemetry["gpuName"],
        "recommendedBatchSize": telemetry["recommendedBatchSize"],
        "maxConcurrency": telemetry["maxConcurrency"],
        "authRequired": auth_required,
        "fallbackWarning": telemetry["fallbackWarning"],
        "provenance": PROVENANCE_TAG,
        "capabilities": {
            "layout": True,
            "tableMarkdown": True,
            "formulaLatex": True,
            "figureCrop": True,
            "page1CoverFilter": True,
        },
    }


def _init_pp_structure_pipeline(pp_cls: Any, target_device: str, use_chart_recognition: bool) -> Any:
    try:
        return pp_cls(
            device=target_device,
            use_doc_orientation_classify=True,
            use_doc_unwarping=False,
            use_textline_orientation=True,
            use_table_recognition=True,
            use_formula_recognition=True,
            use_chart_recognition=use_chart_recognition,
        )
    except TypeError:
        return pp_cls(device=target_device)


def _get_pipeline() -> Any:
    global _pipeline_instance, _pipeline_error
    if _pipeline_instance is not None:
        return _pipeline_instance
    with _pipeline_lock:
        if _pipeline_instance is not None:
            return _pipeline_instance
        from paddleocr import PPStructureV3  # type: ignore[import-not-found]

        runtime_info = detect_runtime_device()
        target_device = runtime_info["paddleDevice"]
        use_chart_recognition = _parse_bool_env("PP_STRUCTURE_USE_CHART_RECOGNITION", False)
        try:
            _pipeline_instance = _init_pp_structure_pipeline(
                PPStructureV3,
                target_device,
                use_chart_recognition,
            )
        except Exception as exc:
            if target_device != "cpu":
                logging.warning(
                    "PPStructureV3 initialization failed on %s (%s); falling back to CPU.",
                    target_device,
                    exc.__class__.__name__,
                )
                _pipeline_instance = _init_pp_structure_pipeline(
                    PPStructureV3,
                    "cpu",
                    use_chart_recognition,
                )
            else:
                raise
        _pipeline_error = None
        return _pipeline_instance


def _crop_region_to_data_uri(pil_img: Any, bbox_px: Sequence[float]) -> Optional[str]:
    """Crops a verified figure bbox from a PIL RGB image to a PNG/JPEG base64 data URI."""
    try:
        img_w, img_h = pil_img.size
        pad = 4
        x1 = max(0, int(bbox_px[0]) - pad)
        y1 = max(0, int(bbox_px[1]) - pad)
        x2 = min(img_w, int(bbox_px[2]) + pad)
        y2 = min(img_h, int(bbox_px[3]) + pad)
        if x2 - x1 < 8 or y2 - y1 < 8:
            return None

        crop = pil_img.crop((x1, y1, x2, y2))
        buf = io.BytesIO()
        # Use PNG for crisp diagrams/charts; switch to JPEG if > 450 KB
        crop.save(buf, format="PNG", optimize=True)
        raw = buf.getvalue()
        mime = "image/png"
        if len(raw) > 450_000:
            buf = io.BytesIO()
            crop.convert("RGB").save(buf, format="JPEG", quality=86, optimize=True)
            raw = buf.getvalue()
            mime = "image/jpeg"
        b64 = base64.b64encode(raw).decode("ascii")
        return f"data:{mime};base64,{b64}"
    except Exception:
        return None


def _extract_raw_blocks_from_prediction(pred: Any) -> List[Dict[str, Any]]:
    """Normalizes PaddleOCR 3.x PPStructureV3 prediction output into uniform block dicts."""
    data: Dict[str, Any] = {}
    if isinstance(pred, dict):
        data = pred
    elif hasattr(pred, "json") and isinstance(pred.json, dict):
        res_section = pred.json.get("res")
        data = res_section if isinstance(res_section, dict) else pred.json
    elif hasattr(pred, "res") and isinstance(pred.res, dict):
        data = pred.res

    raw_list = data.get("parsing_res_list")
    if not isinstance(raw_list, list):
        raw_list = data.get("layout_det_res", {}).get("boxes", []) if isinstance(data.get("layout_det_res"), dict) else []

    out: List[Dict[str, Any]] = []
    for idx, item in enumerate(raw_list):
        if isinstance(item, dict):
            label = str(item.get("block_label") or item.get("label") or "text").strip().lower()
            content = str(item.get("block_content") or item.get("content") or item.get("text") or "").strip()
            bbox = item.get("block_bbox") or item.get("coordinate") or item.get("bbox")
            order = item.get("block_order", idx)
        else:
            label = str(getattr(item, "label", None) or getattr(item, "block_label", None) or "text").strip().lower()
            content = str(getattr(item, "content", None) or getattr(item, "block_content", None) or "").strip()
            bbox = getattr(item, "bbox", None) or getattr(item, "block_bbox", None)
            order = getattr(item, "order", idx)

        if bbox is not None and hasattr(bbox, "tolist"):
            bbox = bbox.tolist()
        if not isinstance(bbox, (list, tuple)) or len(bbox) < 4:
            bbox = [0.0, 0.0, 0.0, 0.0]
        else:
            bbox = [float(bbox[0]), float(bbox[1]), float(bbox[2]), float(bbox[3])]

        out.append(
            {
                "block_label": label,
                "block_content": content,
                "block_bbox": bbox,
                "block_order": order,
            }
        )
    return out


def _match_caption_to_figure(
    fig_box: Sequence[float],
    caption_candidates: List[Dict[str, Any]],
    img_h: int,
) -> Optional[Dict[str, Any]]:
    """Finds the closest unused figure caption block above or below a visual figure box."""
    best_cand: Optional[Dict[str, Any]] = None
    best_dist = float("inf")
    fx1, fy1, fx2, fy2 = fig_box
    max_vgap = img_h * 0.14

    for cand in caption_candidates:
        if cand.get("_used"):
            continue
        cx1, cy1, cx2, cy2 = cand["block_bbox"]
        horiz_overlap = min(fx2, cx2) - max(fx1, cx1)
        if horiz_overlap < -0.15 * max(fx2 - fx1, 1.0):
            continue
        gap_below = cy1 - fy2
        gap_above = fy1 - cy2
        if -12.0 <= gap_below <= max_vgap:
            dist = max(0.0, gap_below)
        elif -12.0 <= gap_above <= max_vgap * 0.75:
            dist = max(0.0, gap_above) + 20.0
        else:
            continue
        if dist < best_dist:
            best_dist = dist
            best_cand = cand
    if best_cand is not None:
        best_cand["_used"] = True
    return best_cand


def _parse_single_page(pipeline: Any, page_no: int, pil_img: Any) -> Dict[str, Any]:
    img_w, img_h = pil_img.size
    with tempfile.NamedTemporaryFile(suffix=".png", delete=True) as tmp:
        pil_img.save(tmp.name, format="PNG")
        preds = list(pipeline.predict(tmp.name))

    raw_blocks: List[Dict[str, Any]] = []
    for pred in preds:
        raw_blocks.extend(_extract_raw_blocks_from_prediction(pred))

    for blk in raw_blocks:
        x1, y1, x2, y2 = blk["block_bbox"]
        blk["page_width"] = img_w
        blk["page_height"] = img_h
        blk["bbox_pct"] = {
            "x": round((x1 / max(1, img_w)) * 100.0, 2),
            "y": round((y1 / max(1, img_h)) * 100.0, 2),
            "w": round(max(0.0, (x2 - x1) / max(1, img_w)) * 100.0, 2),
            "h": round(max(0.0, (y2 - y1) / max(1, img_h)) * 100.0, 2),
        }

    ordered_blocks = order_blocks_reading_order(raw_blocks)

    caption_candidates = [
        b
        for b in ordered_blocks
        if b["block_label"] in ("figure_title", "chart_title", "image_caption")
        or (b["block_label"] == "text" and bool(_EXPLICIT_FIGURE_CAPTION_RE.match(b["block_content"])))
    ]

    final_blocks: List[Dict[str, Any]] = []
    for blk in ordered_blocks:
        if blk.get("_used"):
            continue

        label = blk["block_label"]
        content = blk["block_content"]
        bbox_px = blk["block_bbox"]
        bbox_pct = blk["bbox_pct"]

        if label in ("header", "footer", "number", "page_number"):
            continue

        if label in ("table",) or (label == "chart" and ("<table" in content.lower() or "|" in content)):
            md_table = html_table_to_markdown(content)
            if not md_table:
                continue
            final_blocks.append(
                {
                    "block_label": "table",
                    "block_content": md_table,
                    "markdown_table": md_table,
                    "block_bbox": bbox_px,
                    "block_order": len(final_blocks),
                }
            )
            continue

        if "formula" in label:
            if not is_valid_formula(content):
                if content and len(content) >= 24:
                    final_blocks.append(
                        {
                            "block_label": "text",
                            "block_content": content,
                            "block_bbox": bbox_px,
                            "block_order": len(final_blocks),
                        }
                    )
                continue
            clean_latex = re.sub(r"^(?:\$\$|\$)|(?:\$\$|\$)$", "", content).strip()
            final_blocks.append(
                {
                    "block_label": "formula",
                    "block_content": clean_latex,
                    "latex": clean_latex,
                    "block_bbox": bbox_px,
                    "block_order": len(final_blocks),
                }
            )
            continue

        if label in ("image", "figure", "chart", "seal"):
            matched_cap = _match_caption_to_figure(bbox_px, caption_candidates, img_h)
            caption_text = (matched_cap["block_content"] if matched_cap else content).strip()
            has_caption = bool(matched_cap) or bool(_EXPLICIT_FIGURE_CAPTION_RE.match(caption_text))

            if is_page1_cover_or_logo(page_no, bbox_pct, caption_text, has_caption):
                continue

            crop_uri = _crop_region_to_data_uri(pil_img, bbox_px)
            entry: Dict[str, Any] = {
                "block_label": "figure" if label == "image" else label,
                "block_content": caption_text or f"Figure on Page {page_no}",
                "figure_caption": caption_text or f"Figure on Page {page_no}",
                "block_bbox": bbox_px,
                "block_order": len(final_blocks),
            }
            if crop_uri:
                entry["crop_uri"] = crop_uri
            final_blocks.append(entry)
            continue

        if label in ("figure_title", "chart_title", "image_caption"):
            if is_page1_cover_or_logo(page_no, bbox_pct, content, True):
                continue
            final_blocks.append(
                {
                    "block_label": label,
                    "block_content": content,
                    "figure_caption": content,
                    "block_bbox": bbox_px,
                    "block_order": len(final_blocks),
                }
            )
            continue

        if not content:
            continue

        final_blocks.append(
            {
                "block_label": label,
                "block_content": content,
                "block_bbox": bbox_px,
                "block_order": len(final_blocks),
            }
        )

    return {
        "pageNo": page_no,
        "prunedResult": {
            "width": img_w,
            "height": img_h,
            "parsing_res_list": final_blocks,
        },
    }


def _render_and_parse_bytes(
    raw_bytes: bytes,
    file_type: Optional[int],
    start_page: Optional[int],
    end_page: Optional[int],
    dpi: int,
) -> Dict[str, Any]:
    from PIL import Image  # type: ignore[import-not-found]

    is_pdf = (file_type == 0) or (file_type is None and raw_bytes[:5] == b"%PDF-")
    pipeline = _get_pipeline()
    clamped_dpi = max(150, min(200, int(dpi or 160)))
    layout_results: List[Dict[str, Any]] = []
    parsed_pages: List[int] = []

    if is_pdf:
        try:
            import pymupdf as fitz  # type: ignore[import-not-found]
        except ImportError:
            import fitz  # type: ignore[import-not-found]

        doc = fitz.open(stream=raw_bytes, filetype="pdf")
        try:
            total_pages = len(doc)
            start_p, end_p = parse_page_range(total_pages, start_page, end_page)
            if total_pages > 0 and start_p <= end_p:
                zoom = clamped_dpi / 72.0
                mat = fitz.Matrix(zoom, zoom)
                for p_no in range(start_p, end_p + 1):
                    page = doc.load_page(p_no - 1)
                    pix = page.get_pixmap(matrix=mat, alpha=False)
                    pil_img = Image.frombytes("RGB", [pix.width, pix.height], pix.samples)
                    layout_results.append(_parse_single_page(pipeline, p_no, pil_img))
                    parsed_pages.append(p_no)
        finally:
            doc.close()
    else:
        total_pages = 1
        pil_img = Image.open(io.BytesIO(raw_bytes)).convert("RGB")
        layout_results.append(_parse_single_page(pipeline, 1, pil_img))
        parsed_pages.append(1)

    return {
        "ok": True,
        "totalPages": total_pages,
        "parsedPages": parsed_pages,
        "provenance": PROVENANCE_TAG,
        "result": {
            "layoutParsingResults": layout_results,
        },
    }


def create_app() -> Any:
    """Builds the FastAPI application using module-level FastAPI symbols."""
    if FastAPI is None or HTTPException is None:
        raise ImportError("fastapi is required to create the PP-StructureV3 HTTP app.")

    fastapi_app = FastAPI(title="FieldNotes PP-StructureV3 Service", version=SERVICE_VERSION)

    def _enforce_request_auth(request: Request) -> None:
        expected_token = get_configured_auth_token()
        auth_header = request.headers.get("authorization")
        if not verify_bearer_token(auth_header, expected_token):
            raise HTTPException(
                status_code=401,
                detail=UNAUTHORIZED_DETAIL,
                headers={"WWW-Authenticate": "Bearer"},
            )

    @fastapi_app.get("/health")
    async def health(request: Request) -> Dict[str, Any]:
        _enforce_request_auth(request)
        return build_health_payload()

    async def _handle_parse_request(request: Request) -> Dict[str, Any]:
        _enforce_request_auth(request)
        content_type = (request.headers.get("content-type") or "").lower()
        raw_bytes: bytes
        file_type: Optional[int] = None
        start_page: Optional[int] = None
        end_page: Optional[int] = None
        dpi = 160

        if "multipart/form-data" in content_type:
            form = await request.form()
            upload = form.get("file")
            if upload is None or not hasattr(upload, "read"):
                raise HTTPException(status_code=400, detail="Missing multipart 'file' field.")
            raw_bytes = await upload.read()
            if form.get("fileType") is not None:
                file_type = int(str(form.get("fileType")))
            if form.get("startPage") is not None:
                start_page = int(str(form.get("startPage")))
            if form.get("endPage") is not None:
                end_page = int(str(form.get("endPage")))
            if form.get("dpi") is not None:
                dpi = int(str(form.get("dpi")))
        else:
            body = await request.json()
            if not isinstance(body, dict) or not body.get("file"):
                raise HTTPException(status_code=400, detail="JSON body must contain base64 'file'.")
            file_b64 = str(body["file"]).strip()
            file_b64 = re.sub(r"^data:[^;]+;base64,", "", file_b64)
            try:
                raw_bytes = base64.b64decode(file_b64)
            except Exception as exc:
                raise HTTPException(status_code=400, detail=f"Invalid base64 'file': {exc}") from exc
            if body.get("fileType") is not None:
                file_type = int(body["fileType"])
            if body.get("startPage") is not None:
                start_page = int(body["startPage"])
            if body.get("endPage") is not None:
                end_page = int(body["endPage"])
            if body.get("dpi") is not None:
                dpi = int(body["dpi"])

        if not raw_bytes:
            raise HTTPException(status_code=400, detail="Uploaded file payload is empty.")

        try:
            return _render_and_parse_bytes(
                raw_bytes=raw_bytes,
                file_type=file_type,
                start_page=start_page,
                end_page=end_page,
                dpi=dpi,
            )
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc)) from exc

    @fastapi_app.post("/layout-parsing")
    async def layout_parsing(request: Request) -> Dict[str, Any]:
        return await _handle_parse_request(request)

    @fastapi_app.post("/parse")
    async def parse_endpoint(request: Request) -> Dict[str, Any]:
        return await _handle_parse_request(request)

    return fastapi_app


try:
    app = create_app()
except ImportError:
    # Allows pure-stdlib test suites to import helper functions without FastAPI installed.
    app = None
