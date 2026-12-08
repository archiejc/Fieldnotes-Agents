"""Pure stdlib unit tests for services/pp-structure/app.py helper functions."""

from __future__ import annotations

import unittest

import app as pp_app


class TestHtmlTableToMarkdown(unittest.TestCase):
    def test_converts_html_table_preserving_headers_and_numbers(self) -> None:
        raw_html = (
            "<table>"
            "<thead><tr><th>Model</th><th>NMI</th><th>ARI</th><th>F1 (%)</th></tr></thead>"
            "<tbody>"
            "<tr><td>GCN</td><td>0.712</td><td>0.648</td><td>73.5</td></tr>"
            "<tr><td>RA-HGNN</td><td>0.842</td><td>0.791</td><td>86.4</td></tr>"
            "</tbody>"
            "</table>"
        )
        md = pp_app.html_table_to_markdown(raw_html)
        self.assertIn("| Model | NMI | ARI | F1 (%) |", md)
        self.assertIn("| --- | --- | --- | --- |", md)
        self.assertIn("| RA-HGNN | 0.842 | 0.791 | 86.4 |", md)
        self.assertNotIn("Extracted Table Region", md)

    def test_handles_colspan_rowspan_and_html_entities(self) -> None:
        raw_html = (
            "<table>"
            "<tr><th rowspan='2'>Site</th><th colspan='2'>Illuminance &amp; Flow</th></tr>"
            "<tr><td>Lux</td><td>Ped/hr</td></tr>"
            "<tr><td>Lamp&nbsp;#07</td><td>1.8</td><td>9</td></tr>"
            "</table>"
        )
        md = pp_app.html_table_to_markdown(raw_html)
        lines = md.splitlines()
        self.assertEqual(len(lines), 4)
        self.assertIn("Illuminance & Flow", lines[0])
        self.assertIn("| Lamp #07 | 1.8 | 9 |", lines[3])
        self.assertNotIn("Extracted Table Region", md)

    def test_preserves_existing_markdown_pipe_table(self) -> None:
        existing = "| Metric | Value |\n| --- | --- |\n| Precision | 0.92 |"
        self.assertEqual(pp_app.html_table_to_markdown(existing), existing)

    def test_empty_input_never_emits_stub(self) -> None:
        self.assertEqual(pp_app.html_table_to_markdown("   "), "")
        self.assertNotIn("Extracted Table Region", pp_app.html_table_to_markdown(""))


class TestIsValidFormula(unittest.TestCase):
    def test_accepts_real_latex_and_equations(self) -> None:
        valid_cases = [
            r"E(d) = \frac{I_0 \cos(\theta)}{d^2}",
            r"$$h_i^{(l+1)} = \sigma\left(\sum_{r \in \mathcal{R}} W_r h_j^{(l)}\right)$$",
            "NDVI = (NIR - R) / (NIR + R) (2)",
            r"\mathcal{L} = -\sum_{i=1}^{N} y_i \log(\hat{y}_i)",
            r"\alpha + \beta = 1",
            "y = ax + b",
        ]
        for expr in valid_cases:
            with self.subTest(expr=expr):
                self.assertTrue(pp_app.is_valid_formula(expr))

    def test_rejects_prose_sentences_falsely_tagged_as_formulas(self) -> None:
        prose_cases = [
            "Urban morphology regionalization captures how individual building footprints assemble into districts.",
            "In this section, we compare our state-of-the-art model against baseline methods (1)",
            "The proposed architecture outperforms prior multi-scale approaches on all benchmarks.",
            "Table 1: Quantitative comparison of regionalization metrics across study blocks.",
            "Figure 2: Spatial illuminance distribution along East Alley.",
            "https://doi.org/10.1016/j.compenvurbsys.2024.102123",
            "我们提出了一种基于异构图神经网络的城市形态分区方法，显著提升了空间划分精度。",
            "",
        ]
        for sentence in prose_cases:
            with self.subTest(sentence=sentence):
                self.assertFalse(pp_app.is_valid_formula(sentence))


class TestIsPage1CoverOrLogo(unittest.TestCase):
    def test_filters_page1_cover_thumbnails_and_publisher_logos(self) -> None:
        # Top-left Elsevier tree logo
        self.assertTrue(
            pp_app.is_page1_cover_or_logo(1, {"x": 6, "y": 4, "w": 12, "h": 12}, "", False)
        )
        # Top-right journal cover thumbnail
        self.assertTrue(
            pp_app.is_page1_cover_or_logo(1, {"x": 78, "y": 5, "w": 15, "h": 19}, "", False)
        )
        # Top-band ScienceDirect banner
        self.assertTrue(
            pp_app.is_page1_cover_or_logo(1, {"x": 20, "y": 8, "w": 55, "h": 10}, "ScienceDirect", False)
        )
        # Publisher logo text anywhere on page 1 without explicit Figure N
        self.assertTrue(
            pp_app.is_page1_cover_or_logo(1, {"x": 30, "y": 40, "w": 30, "h": 20}, "Elsevier Journal Cover", False)
        )
        # Tiny icon (< 3.2% of page area = 320)
        self.assertTrue(
            pp_app.is_page1_cover_or_logo(1, {"x": 40, "y": 50, "w": 12, "h": 10}, "", False)
        )
        # Footer badge
        self.assertTrue(
            pp_app.is_page1_cover_or_logo(1, {"x": 80, "y": 91, "w": 14, "h": 6}, "", False)
        )

    def test_preserves_captioned_figures_and_substantial_midpage_figures(self) -> None:
        # Substantial uncaptioned mid-page diagram (matches pdfCurationUpgrade.test.ts Test 1)
        self.assertFalse(
            pp_app.is_page1_cover_or_logo(1, {"x": 64, "y": 60, "w": 28, "h": 18}, "", False)
        )
        # Explicitly captioned Figure 1 even near top of page 1
        self.assertFalse(
            pp_app.is_page1_cover_or_logo(
                1,
                {"x": 12, "y": 20, "w": 68, "h": 24},
                "Figure 1: Multi-stage heterogeneous urban graph encoder architecture.",
                True,
            )
        )
        # Never filters page 2+ logos/figures
        self.assertFalse(
            pp_app.is_page1_cover_or_logo(2, {"x": 6, "y": 4, "w": 12, "h": 12}, "", False)
        )


class TestOrderBlocksReadingOrder(unittest.TestCase):
    def test_full_width_splits_two_column_bands(self) -> None:
        blocks = [
            {"id": "title", "bbox_pct": {"x": 10, "y": 5, "w": 80, "h": 6}},
            {"id": "right_1", "bbox_pct": {"x": 54, "y": 18, "w": 38, "h": 10}},
            {"id": "left_1", "bbox_pct": {"x": 8, "y": 18, "w": 38, "h": 10}},
            {"id": "right_2", "bbox_pct": {"x": 54, "y": 32, "w": 38, "h": 10}},
            {"id": "left_2", "bbox_pct": {"x": 8, "y": 32, "w": 38, "h": 10}},
            {"id": "wide_table", "bbox_pct": {"x": 10, "y": 50, "w": 80, "h": 15}},
            {"id": "right_3", "bbox_pct": {"x": 54, "y": 70, "w": 38, "h": 10}},
            {"id": "left_3", "bbox_pct": {"x": 8, "y": 70, "w": 38, "h": 10}},
        ]
        ordered = pp_app.order_blocks_reading_order(blocks)
        ids = [b["id"] for b in ordered]
        self.assertEqual(
            ids,
            ["title", "left_1", "left_2", "right_1", "right_2", "wide_table", "left_3", "right_3"],
        )


class TestParsePageRange(unittest.TestCase):
    def test_valid_and_clamped_ranges(self) -> None:
        self.assertEqual(pp_app.parse_page_range(12, None, None), (1, 12))
        self.assertEqual(pp_app.parse_page_range(12, 1, 6), (1, 6))
        self.assertEqual(pp_app.parse_page_range(12, 7, 20), (7, 12))
        self.assertEqual(pp_app.parse_page_range(12, 0, 4), (1, 4))
        self.assertEqual(pp_app.parse_page_range(5, 6, 10), (6, 5))
        self.assertEqual(pp_app.parse_page_range(0, 1, 5), (0, 0))

    def test_invalid_inverted_range_raises(self) -> None:
        with self.assertRaises(ValueError):
            pp_app.parse_page_range(10, 8, 3)


class TestFastApiRequestResolution(unittest.TestCase):
    def test_request_symbol_defined_at_module_scope_and_chart_flag_defaults_false(self) -> None:
        import os
        from unittest.mock import patch

        self.assertIn("Request", vars(pp_app))
        self.assertTrue(hasattr(pp_app, "Request"))

        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("PP_STRUCTURE_USE_CHART_RECOGNITION", None)
            self.assertFalse(
                pp_app._parse_bool_env("PP_STRUCTURE_USE_CHART_RECOGNITION", False)
            )
            os.environ["PP_STRUCTURE_USE_CHART_RECOGNITION"] = "false"
            self.assertFalse(
                pp_app._parse_bool_env("PP_STRUCTURE_USE_CHART_RECOGNITION", False)
            )
            os.environ["PP_STRUCTURE_USE_CHART_RECOGNITION"] = "true"
            self.assertTrue(
                pp_app._parse_bool_env("PP_STRUCTURE_USE_CHART_RECOGNITION", False)
            )
            os.environ["PP_STRUCTURE_USE_CHART_RECOGNITION"] = "1"
            self.assertTrue(
                pp_app._parse_bool_env("PP_STRUCTURE_USE_CHART_RECOGNITION", False)
            )

    def test_create_app_routes_resolve_request_body_not_query_param_and_return_200(self) -> None:
        if pp_app.FastAPI is None:
            self.skipTest("fastapi is not installed in this Python environment")

        import asyncio
        import base64
        import json
        from unittest.mock import patch
        import fastapi

        self.assertIs(pp_app.Request, fastapi.Request)
        fastapi_app = pp_app.create_app()

        target_paths = {"/layout-parsing", "/parse"}
        matched_routes = {}
        for route in fastapi_app.routes:
            path = getattr(route, "path", None)
            methods = getattr(route, "methods", set()) or set()
            if path in target_paths and "POST" in methods:
                matched_routes[path] = route
                query_params = list(getattr(getattr(route, "dependant", None), "query_params", []))
                self.assertEqual(
                    query_params,
                    [],
                    f"Route {path} must not treat `request: Request` as query param: {query_params}",
                )

        self.assertEqual(set(matched_routes.keys()), target_paths)

        mock_payload = {
            "ok": True,
            "totalPages": 1,
            "parsedPages": [1],
            "provenance": pp_app.PROVENANCE_TAG,
            "result": {"layoutParsingResults": [{"pageNo": 1, "blocks": []}]},
        }

        async def call_asgi_post(route_path: str, payload_bytes: bytes) -> tuple[int, dict]:
            sent = False
            status_code = 0
            body_chunks: list[bytes] = []

            async def receive() -> dict:
                nonlocal sent
                if sent:
                    return {"type": "http.disconnect"}
                sent = True
                return {"type": "http.request", "body": payload_bytes, "more_body": False}

            async def send(message: dict) -> None:
                nonlocal status_code
                if message["type"] == "http.response.start":
                    status_code = int(message["status"])
                elif message["type"] == "http.response.body":
                    chunk = message.get("body", b"")
                    if chunk:
                        body_chunks.append(chunk)

            scope = {
                "type": "http",
                "asgi": {"version": "3.0"},
                "http_version": "1.1",
                "method": "POST",
                "scheme": "http",
                "path": route_path,
                "raw_path": route_path.encode("ascii"),
                "query_string": b"",
                "headers": [
                    (b"host", b"127.0.0.1:8080"),
                    (b"content-type", b"application/json"),
                    (b"content-length", str(len(payload_bytes)).encode("ascii")),
                ],
            }
            await fastapi_app(scope, receive, send)
            raw = b"".join(body_chunks).decode("utf-8")
            return status_code, json.loads(raw)

        req_body = json.dumps(
            {
                "file": base64.b64encode(b"%PDF-1.4\n%%EOF").decode("ascii"),
                "fileType": 0,
                "startPage": 1,
                "endPage": 1,
            }
        ).encode("utf-8")

        with patch.object(pp_app, "_render_and_parse_bytes", return_value=mock_payload) as mock_parse:
            for endpoint in ("/layout-parsing", "/parse"):
                status, data = asyncio.run(call_asgi_post(endpoint, req_body))
                self.assertEqual(status, 200, f"Expected 200 (not 422) on {endpoint}, got {status}: {data}")
                self.assertTrue(data.get("ok"))
                self.assertEqual(data.get("totalPages"), 1)
            self.assertEqual(mock_parse.call_count, 2)


if __name__ == "__main__":
    unittest.main()
