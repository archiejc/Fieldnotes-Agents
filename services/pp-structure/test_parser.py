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

        with patch.dict("os.environ", {"PP_STRUCTURE_V3_TOKEN": "", "FIELDNOTES_PP_STRUCTURE_TOKEN": ""}, clear=False):
            with patch.object(pp_app, "_render_and_parse_bytes", return_value=mock_payload) as mock_parse:
                for endpoint in ("/layout-parsing", "/parse"):
                    status, data = asyncio.run(call_asgi_post(endpoint, req_body))
                    self.assertEqual(status, 200, f"Expected 200 (not 422) on {endpoint}, got {status}: {data}")
                    self.assertTrue(data.get("ok"))
                    self.assertEqual(data.get("totalPages"), 1)
                self.assertEqual(mock_parse.call_count, 2)


def _make_mock_paddle(
    compiled_cuda: bool = True,
    device_count: int = 1,
    gpu_name: str | None = "NVIDIA Tesla T4",
) -> object:
    from types import SimpleNamespace

    cuda_ns = SimpleNamespace(
        device_count=lambda: device_count,
        get_device_name=lambda idx=0: gpu_name,
    )
    device_ns = SimpleNamespace(
        is_compiled_with_cuda=lambda: compiled_cuda,
        cuda=cuda_ns,
    )
    return SimpleNamespace(
        is_compiled_with_cuda=lambda: compiled_cuda,
        device=device_ns,
    )


class TestRuntimeDeviceAndHealthTelemetry(unittest.TestCase):
    def test_cpu_mode_telemetry_and_health_payload(self) -> None:
        cpu_paddle = _make_mock_paddle(compiled_cuda=False, device_count=0, gpu_name=None)
        info = pp_app.detect_runtime_device(
            env={"PP_STRUCTURE_DEVICE": "cpu"},
            paddle_module=cpu_paddle,
        )
        self.assertEqual(info["device"], "cpu")
        self.assertEqual(info["paddleDevice"], "cpu")
        self.assertEqual(info["requestedDevice"], "cpu")
        self.assertFalse(info["gpuAvailable"])
        self.assertIsNone(info["gpuName"])
        self.assertEqual(info["recommendedBatchSize"], 2)
        self.assertEqual(info["maxConcurrency"], 1)
        self.assertIsNone(info["fallbackWarning"])

        health = pp_app.build_health_payload(
            env={"PP_STRUCTURE_DEVICE": "cpu"},
            paddle_module=cpu_paddle,
            pipeline_loaded=False,
        )
        self.assertTrue(health["ok"])
        self.assertEqual(health["status"], "ready")
        self.assertTrue(health["ready"])
        self.assertFalse(health["pipelineLoaded"])
        self.assertEqual(health["service"], pp_app.SERVICE_NAME)
        self.assertEqual(health["version"], pp_app.SERVICE_VERSION)
        self.assertEqual(health["serviceVersion"], pp_app.SERVICE_VERSION)
        self.assertEqual(health["device"], "cpu")
        self.assertEqual(health["requestedDevice"], "cpu")
        self.assertFalse(health["gpuAvailable"])
        self.assertIsNone(health["gpuName"])
        self.assertEqual(health["recommendedBatchSize"], 2)
        self.assertEqual(health["maxConcurrency"], 1)
        self.assertFalse(health["authRequired"])
        self.assertEqual(health["provenance"], pp_app.PROVENANCE_TAG)
        self.assertEqual(
            health["capabilities"],
            {
                "layout": True,
                "tableMarkdown": True,
                "formulaLatex": True,
                "figureCrop": True,
                "page1CoverFilter": True,
            },
        )

    def test_gpu_mode_telemetry_and_health_payload_variants(self) -> None:
        gpu_paddle = _make_mock_paddle(
            compiled_cuda=True,
            device_count=2,
            gpu_name="NVIDIA L4",
        )
        for req_dev, expected_paddle_dev in (
            ("gpu", "gpu:0"),
            ("gpu:0", "gpu:0"),
            ("cuda", "gpu:0"),
            ("cuda:0", "gpu:0"),
            ("gpu:1", "gpu:1"),
        ):
            with self.subTest(requested=req_dev):
                health = pp_app.build_health_payload(
                    env={"PP_STRUCTURE_DEVICE": req_dev},
                    paddle_module=gpu_paddle,
                    pipeline_loaded=True,
                )
                self.assertEqual(health["device"], "gpu")
                self.assertEqual(health["requestedDevice"], req_dev)
                self.assertTrue(health["gpuAvailable"])
                self.assertEqual(health["gpuName"], "NVIDIA L4")
                self.assertEqual(health["recommendedBatchSize"], 6)
                self.assertEqual(health["maxConcurrency"], 2)
                self.assertTrue(health["pipelineLoaded"])
                self.assertIsNone(health["fallbackWarning"])

                info = pp_app.detect_runtime_device(
                    env={"PP_STRUCTURE_DEVICE": req_dev},
                    paddle_module=gpu_paddle,
                )
                self.assertEqual(info["paddleDevice"], expected_paddle_dev)

        # Custom throughput overrides and default GPU name fallback
        nameless_gpu_paddle = _make_mock_paddle(compiled_cuda=True, device_count=1, gpu_name="")
        custom_health = pp_app.build_health_payload(
            env={
                "PP_STRUCTURE_DEVICE": "gpu",
                "PP_STRUCTURE_RECOMMENDED_BATCH_SIZE": "10",
                "PP_STRUCTURE_MAX_CONCURRENCY": "4",
                "PP_STRUCTURE_V3_TOKEN": "ephemeral_token_check",
            },
            paddle_module=nameless_gpu_paddle,
            pipeline_loaded=True,
        )
        self.assertEqual(custom_health["device"], "gpu")
        self.assertEqual(custom_health["gpuName"], "CUDA GPU")
        self.assertEqual(custom_health["recommendedBatchSize"], 10)
        self.assertEqual(custom_health["maxConcurrency"], 4)
        self.assertTrue(custom_health["authRequired"])

    def test_gpu_requested_without_cuda_logs_warning_and_downgrades_to_cpu(self) -> None:
        import sys
        from unittest.mock import patch

        # Case 1: Paddle installed without CUDA support
        no_cuda_paddle = _make_mock_paddle(compiled_cuda=False, device_count=0, gpu_name=None)
        with self.assertLogs(level="WARNING") as captured_no_cuda:
            info1 = pp_app.detect_runtime_device(
                env={
                    "PP_STRUCTURE_DEVICE": "gpu",
                    "PP_STRUCTURE_RECOMMENDED_BATCH_SIZE": "8",
                },
                paddle_module=no_cuda_paddle,
            )
        self.assertEqual(info1["device"], "cpu")
        self.assertEqual(info1["paddleDevice"], "cpu")
        self.assertEqual(info1["requestedDevice"], "gpu")
        self.assertFalse(info1["gpuAvailable"])
        self.assertIsNone(info1["gpuName"])
        self.assertEqual(info1["recommendedBatchSize"], 2)
        self.assertEqual(info1["maxConcurrency"], 1)
        self.assertTrue(bool(info1["fallbackWarning"]))
        self.assertTrue(any("falling back to CPU" in msg for msg in captured_no_cuda.output))

        # Case 2: CUDA wheel installed, but 0 visible NVIDIA devices in container
        zero_dev_paddle = _make_mock_paddle(compiled_cuda=True, device_count=0, gpu_name=None)
        with self.assertLogs(level="WARNING") as captured_zero_dev:
            info2 = pp_app.detect_runtime_device(
                env={"PP_STRUCTURE_DEVICE": "cuda:0"},
                paddle_module=zero_dev_paddle,
            )
        self.assertEqual(info2["device"], "cpu")
        self.assertEqual(info2["paddleDevice"], "cpu")
        self.assertFalse(info2["gpuAvailable"])
        self.assertTrue(any("falling back to CPU" in msg for msg in captured_zero_dev.output))

        # Case 3: Paddle module not installed at all (ImportError / ModuleNotFoundError)
        with patch.dict(sys.modules, {"paddle": None}):
            with self.assertLogs(level="WARNING") as captured_import_err:
                info3 = pp_app.detect_runtime_device(
                    env={"PP_STRUCTURE_DEVICE": "gpu"},
                    paddle_module=None,
                )
        self.assertEqual(info3["device"], "cpu")
        self.assertEqual(info3["paddleDevice"], "cpu")
        self.assertFalse(info3["gpuAvailable"])
        self.assertIsNone(info3["gpuName"])
        self.assertEqual(info3["recommendedBatchSize"], 2)
        self.assertEqual(info3["maxConcurrency"], 1)
        self.assertTrue(any("falling back to CPU" in msg for msg in captured_import_err.output))

    def test_get_pipeline_uses_resolved_device_and_recovers_from_gpu_init_error(self) -> None:
        import os
        import sys
        from types import SimpleNamespace
        from unittest.mock import patch

        recorded_devices: list[str] = []

        class FakePPStructureV3:
            def __init__(self, **kwargs: object) -> None:
                dev = str(kwargs.get("device", ""))
                recorded_devices.append(dev)
                if dev.startswith("gpu") and os.environ.get("_SIMULATE_GPU_INIT_FAIL") == "1":
                    raise RuntimeError("Simulated cuDNN runtime mismatch")
                self.device = dev

        fake_paddleocr = SimpleNamespace(PPStructureV3=FakePPStructureV3)
        gpu_paddle = _make_mock_paddle(compiled_cuda=True, device_count=1, gpu_name="Tesla T4")

        # 1. Successful GPU initialization passes device="gpu:0"
        with patch.object(pp_app, "_pipeline_instance", None):
            with patch.dict(sys.modules, {"paddle": gpu_paddle, "paddleocr": fake_paddleocr}):
                with patch.dict(os.environ, {"PP_STRUCTURE_DEVICE": "gpu", "_SIMULATE_GPU_INIT_FAIL": "0"}):
                    inst = pp_app._get_pipeline()
                    self.assertEqual(inst.device, "gpu:0")
                    self.assertEqual(recorded_devices[-1], "gpu:0")

        # 2. GPU requested when CUDA unavailable passes device="cpu" directly
        recorded_devices.clear()
        with patch.object(pp_app, "_pipeline_instance", None):
            with patch.dict(sys.modules, {"paddle": None, "paddleocr": fake_paddleocr}):
                with patch.dict(os.environ, {"PP_STRUCTURE_DEVICE": "gpu"}):
                    with self.assertLogs(level="WARNING"):
                        inst_cpu = pp_app._get_pipeline()
                    self.assertEqual(inst_cpu.device, "cpu")
                    self.assertEqual(recorded_devices, ["cpu"])

        # 3. Unexpected GPU init failure retries cleanly on CPU
        recorded_devices.clear()
        with patch.object(pp_app, "_pipeline_instance", None):
            with patch.dict(sys.modules, {"paddle": gpu_paddle, "paddleocr": fake_paddleocr}):
                with patch.dict(os.environ, {"PP_STRUCTURE_DEVICE": "gpu", "_SIMULATE_GPU_INIT_FAIL": "1"}):
                    with self.assertLogs(level="WARNING"):
                        inst_recovered = pp_app._get_pipeline()
                    self.assertEqual(inst_recovered.device, "cpu")
                    self.assertEqual(recorded_devices, ["gpu:0", "cpu"])


class TestBearerTokenAuthentication(unittest.TestCase):
    def test_verify_bearer_token_and_env_resolution(self) -> None:
        self.assertIsNone(pp_app.get_configured_auth_token({}))
        self.assertIsNone(pp_app.get_configured_auth_token({"PP_STRUCTURE_V3_TOKEN": "   "}))
        self.assertEqual(
            pp_app.get_configured_auth_token({"PP_STRUCTURE_V3_TOKEN": "  tok_primary  "}),
            "tok_primary",
        )
        self.assertEqual(
            pp_app.get_configured_auth_token(
                {"PP_STRUCTURE_V3_TOKEN": "", "FIELDNOTES_PP_STRUCTURE_TOKEN": " tok_fallback "}
            ),
            "tok_fallback",
        )

        # Unset token -> auth disabled (zero-config local Docker default)
        self.assertTrue(pp_app.verify_bearer_token(None, None))
        self.assertTrue(pp_app.verify_bearer_token("", ""))
        self.assertTrue(pp_app.verify_bearer_token("Bearer anything", None))

        # Configured token -> constant-time Bearer / token validation
        sentinel = "fn_secret_runtime_tok_987654321"
        self.assertFalse(pp_app.verify_bearer_token(None, sentinel))
        self.assertFalse(pp_app.verify_bearer_token("", sentinel))
        self.assertFalse(pp_app.verify_bearer_token(sentinel, sentinel))
        self.assertFalse(pp_app.verify_bearer_token(f"Basic {sentinel}", sentinel))
        self.assertFalse(pp_app.verify_bearer_token("Bearer ", sentinel))
        self.assertFalse(pp_app.verify_bearer_token("Bearer wrong_token", sentinel))
        self.assertFalse(pp_app.verify_bearer_token("Bearer 非ASCII错误令牌", sentinel))

        self.assertTrue(pp_app.verify_bearer_token(f"Bearer {sentinel}", sentinel))
        self.assertTrue(pp_app.verify_bearer_token(f"bearer {sentinel}", sentinel))
        self.assertTrue(pp_app.verify_bearer_token(f"token {sentinel}", sentinel))
        self.assertTrue(pp_app.verify_bearer_token(f"  Bearer   {sentinel}  ", sentinel))

    def test_token_never_leaks_in_health_payload_or_logs(self) -> None:
        import json

        sentinel = "DO_NOT_LEAK_THIS_RUNTIME_SECRET_991122"
        cpu_paddle = _make_mock_paddle(compiled_cuda=False, device_count=0, gpu_name=None)

        with self.assertLogs(level="WARNING") as captured:
            health = pp_app.build_health_payload(
                env={
                    "PP_STRUCTURE_DEVICE": "gpu",
                    "PP_STRUCTURE_V3_TOKEN": sentinel,
                },
                paddle_module=cpu_paddle,
                pipeline_loaded=False,
            )

        self.assertTrue(health["authRequired"])
        serialized = json.dumps(health)
        self.assertNotIn(sentinel, serialized)
        for log_entry in captured.output:
            self.assertNotIn(sentinel, log_entry)
        self.assertNotIn(sentinel, pp_app.UNAUTHORIZED_DETAIL)

    def test_fastapi_routes_enforce_bearer_auth_on_health_layout_parsing_and_parse(self) -> None:
        if pp_app.FastAPI is None:
            self.skipTest("fastapi is not installed in this Python environment")

        import asyncio
        import base64
        import json
        import os
        from unittest.mock import patch

        fastapi_app = pp_app.create_app()
        sentinel = "COLAB_TUNNEL_SECRET_TOKEN_778899"

        mock_parse_payload = {
            "ok": True,
            "totalPages": 1,
            "parsedPages": [1],
            "provenance": pp_app.PROVENANCE_TAG,
            "result": {"layoutParsingResults": [{"pageNo": 1, "blocks": []}]},
        }
        req_body = json.dumps(
            {
                "file": base64.b64encode(b"%PDF-1.4\n%%EOF").decode("ascii"),
                "fileType": 0,
            }
        ).encode("utf-8")

        async def call_asgi(
            method: str,
            route_path: str,
            body_bytes: bytes = b"",
            auth_header: str | None = None,
        ) -> tuple[int, str, dict]:
            sent = False
            status_code = 0
            chunks: list[bytes] = []

            async def receive() -> dict:
                nonlocal sent
                if sent:
                    return {"type": "http.disconnect"}
                sent = True
                return {"type": "http.request", "body": body_bytes, "more_body": False}

            async def send(message: dict) -> None:
                nonlocal status_code
                if message["type"] == "http.response.start":
                    status_code = int(message["status"])
                elif message["type"] == "http.response.body":
                    chunk = message.get("body", b"")
                    if chunk:
                        chunks.append(chunk)

            headers = [(b"host", b"127.0.0.1:8080")]
            if body_bytes:
                headers.append((b"content-type", b"application/json"))
                headers.append((b"content-length", str(len(body_bytes)).encode("ascii")))
            if auth_header is not None:
                headers.append((b"authorization", auth_header.encode("utf-8")))

            scope = {
                "type": "http",
                "asgi": {"version": "3.0"},
                "http_version": "1.1",
                "method": method,
                "scheme": "http",
                "path": route_path,
                "raw_path": route_path.encode("ascii"),
                "query_string": b"",
                "headers": headers,
            }
            await fastapi_app(scope, receive, send)
            raw_text = b"".join(chunks).decode("utf-8")
            return status_code, raw_text, json.loads(raw_text)

        # 1. Unset token -> 200 without Authorization header
        with patch.dict(os.environ, {"PP_STRUCTURE_V3_TOKEN": "", "FIELDNOTES_PP_STRUCTURE_TOKEN": ""}, clear=False):
            status_h, raw_h, data_h = asyncio.run(call_asgi("GET", "/health"))
            self.assertEqual(status_h, 200)
            self.assertFalse(data_h["authRequired"])

        # 2. Token configured -> 401 when missing/invalid, 200 with Bearer or token scheme, zero token leak
        with patch.dict(os.environ, {"PP_STRUCTURE_V3_TOKEN": sentinel}, clear=False):
            with patch.object(pp_app, "_render_and_parse_bytes", return_value=mock_parse_payload):
                for method, path, payload in (
                    ("GET", "/health", b""),
                    ("POST", "/layout-parsing", req_body),
                    ("POST", "/parse", req_body),
                ):
                    st_missing, raw_missing, body_missing = asyncio.run(
                        call_asgi(method, path, payload, auth_header=None)
                    )
                    self.assertEqual(st_missing, 401, f"Expected 401 on {path} when auth missing")
                    self.assertEqual(body_missing.get("detail"), pp_app.UNAUTHORIZED_DETAIL)
                    self.assertNotIn(sentinel, raw_missing)

                    st_wrong, raw_wrong, _ = asyncio.run(
                        call_asgi(method, path, payload, auth_header="Bearer wrong_secret")
                    )
                    self.assertEqual(st_wrong, 401, f"Expected 401 on {path} when auth wrong")
                    self.assertNotIn(sentinel, raw_wrong)

                    st_bearer, raw_bearer, body_bearer = asyncio.run(
                        call_asgi(method, path, payload, auth_header=f"Bearer {sentinel}")
                    )
                    self.assertEqual(st_bearer, 200, f"Expected 200 on {path} with valid Bearer token")
                    self.assertTrue(body_bearer.get("ok"))
                    self.assertNotIn(sentinel, raw_bearer)

                st_tok_scheme, raw_tok_scheme, body_tok_scheme = asyncio.run(
                    call_asgi("GET", "/health", b"", auth_header=f"token {sentinel}")
                )
                self.assertEqual(st_tok_scheme, 200)
                self.assertTrue(body_tok_scheme["authRequired"])
                self.assertNotIn(sentinel, raw_tok_scheme)


class TestColabServerAndGpuArtifacts(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        import importlib.util
        from pathlib import Path
        import sys

        cls.repo_root = Path(__file__).resolve().parents[2]
        script_path = cls.repo_root / "scripts" / "colab_pp_structure_server.py"
        spec = importlib.util.spec_from_file_location("colab_pp_structure_server", script_path)
        assert spec is not None and spec.loader is not None
        module = importlib.util.module_from_spec(spec)
        sys.modules["colab_pp_structure_server"] = module
        spec.loader.exec_module(module)
        cls.colab_mod = module

    def test_colab_script_pure_helpers_and_dry_run_cli(self) -> None:
        import subprocess
        import sys

        tok1 = self.colab_mod.resolve_runtime_token({})
        tok2 = self.colab_mod.resolve_runtime_token({})
        self.assertGreaterEqual(len(tok1), 40)
        self.assertNotEqual(tok1, tok2)
        self.assertEqual(
            self.colab_mod.resolve_runtime_token({"PP_STRUCTURE_V3_TOKEN": "  preset_tok_123  "}),
            "preset_tok_123",
        )

        sample_cf_log = (
            "2026-12-08T20:00:00Z INF Requesting new quick Tunnel on https://api.trycloudflare.com...\n"
            "2026-12-08T20:00:02Z INF |  https://quantum-meadow-7412.trycloudflare.com  |\n"
        )
        self.assertEqual(
            self.colab_mod.extract_cloudflared_url(sample_cf_log),
            "https://quantum-meadow-7412.trycloudflare.com",
        )
        self.assertIsNone(self.colab_mod.extract_cloudflared_url("no tunnel url yet"))

        cmd = self.colab_mod.build_uvicorn_command(
            host="127.0.0.1",
            port=8091,
            app_dir=str(self.repo_root / "services" / "pp-structure"),
            python_executable="/usr/bin/python3",
        )
        self.assertEqual(cmd[:4], ["/usr/bin/python3", "-m", "uvicorn", "app:app"])
        self.assertIn("8091", cmd)

        instructions = self.colab_mod.format_client_env_instructions(
            "https://quantum-meadow-7412.trycloudflare.com/",
            "ephemeral_tok_abc",
        )
        self.assertIn(
            'export FIELDNOTES_PP_STRUCTURE_URL="https://quantum-meadow-7412.trycloudflare.com"',
            instructions,
        )
        self.assertIn('export PP_STRUCTURE_V3_TOKEN="ephemeral_tok_abc"', instructions)
        self.assertIn('export FIELDNOTES_PARSER_ACCELERATOR="pp_structure_remote"', instructions)
        self.assertIn("Authorization: Bearer $PP_STRUCTURE_V3_TOKEN", instructions)

        dry_run = subprocess.run(
            [
                sys.executable,
                str(self.repo_root / "scripts" / "colab_pp_structure_server.py"),
                "--dry-run",
                "--port",
                "8095",
                "--tunnel",
                "cloudflared",
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(dry_run.returncode, 0, dry_run.stderr)
        self.assertIn("[dry-run] PP_STRUCTURE_DEVICE=gpu", dry_run.stdout)
        self.assertIn("export FIELDNOTES_PP_STRUCTURE_URL=", dry_run.stdout)
        self.assertIn('export FIELDNOTES_PARSER_ACCELERATOR="pp_structure_remote"', dry_run.stdout)

    def test_colab_notebook_valid_nbformat_and_bilingual_readme(self) -> None:
        import json

        nb_path = self.repo_root / "docs" / "colab" / "pp_structure_v3_gpu_server.ipynb"
        self.assertTrue(nb_path.is_file(), f"Missing notebook: {nb_path}")
        nb = json.loads(nb_path.read_text(encoding="utf-8"))

        self.assertEqual(nb.get("nbformat"), 4)
        self.assertIsInstance(nb.get("nbformat_minor"), int)
        cells = nb.get("cells")
        self.assertIsInstance(cells, list)
        self.assertGreaterEqual(len(cells), 5)

        joined_sources: list[str] = []
        code_cell_count = 0
        for cell in cells:
            self.assertIn(cell.get("cell_type"), ("markdown", "code"))
            src = cell.get("source")
            self.assertIsInstance(src, list)
            text = "".join(src)
            joined_sources.append(text)
            if cell["cell_type"] == "code":
                code_cell_count += 1
                self.assertIn("outputs", cell)

        self.assertGreaterEqual(code_cell_count, 4)
        full_nb_text = "\n".join(joined_sources)
        for required_marker in (
            "nvidia-smi",
            "paddlepaddle-gpu",
            "requirements.txt",
            "cloudflared",
            "colab_pp_structure_server.py",
            "secrets.token_urlsafe(32)",
            "FIELDNOTES_PP_STRUCTURE_URL",
            "PP_STRUCTURE_V3_TOKEN",
            "FIELDNOTES_PARSER_ACCELERATOR",
        ):
            self.assertIn(required_marker, full_nb_text)

        readme_path = self.repo_root / "docs" / "colab" / "README.md"
        self.assertTrue(readme_path.is_file(), f"Missing Colab README: {readme_path}")
        readme_text = readme_path.read_text(encoding="utf-8")
        self.assertIn("Google Colab", readme_text)
        self.assertIn("docker-compose.gpu.yml", readme_text)
        self.assertIn("远程", readme_text)

    def test_dockerfile_gpu_compose_gpu_and_zero_hardcoded_secrets(self) -> None:
        import re

        dockerfile_gpu = (self.repo_root / "services" / "pp-structure" / "Dockerfile.gpu").read_text(
            encoding="utf-8"
        )
        self.assertIn("FROM nvidia/cuda:", dockerfile_gpu)
        self.assertIn("PP_STRUCTURE_DEVICE=gpu", dockerfile_gpu)
        self.assertIn("PADDLEX_HOME=/models/paddlex", dockerfile_gpu)
        self.assertIn("HOME=/models", dockerfile_gpu)
        self.assertIn("PADDLE_PDX_DISABLE_MODEL_SOURCE_CHECK=True", dockerfile_gpu)
        self.assertIn("paddlepaddle-gpu", dockerfile_gpu)
        self.assertIn("poppler-utils", dockerfile_gpu)
        self.assertIn("libgl1", dockerfile_gpu)
        self.assertIn("EXPOSE 8080", dockerfile_gpu)
        self.assertIn("HEALTHCHECK", dockerfile_gpu)
        self.assertIn("Authorization: Bearer", dockerfile_gpu)

        compose_gpu = (self.repo_root / "docker-compose.gpu.yml").read_text(encoding="utf-8")
        self.assertIn("Dockerfile.gpu", compose_gpu)
        self.assertIn("fieldnotes-pp-structure:v3-gpu", compose_gpu)
        self.assertIn("driver: nvidia", compose_gpu)
        self.assertIn("capabilities: [gpu]", compose_gpu)
        self.assertIn("pp_structure_models:/models", compose_gpu)
        self.assertIn("PP_STRUCTURE_DEVICE: gpu", compose_gpu)
        self.assertIn("PP_STRUCTURE_V3_TOKEN: ${PP_STRUCTURE_V3_TOKEN:-}", compose_gpu)
        self.assertIn('"127.0.0.1:8080:8080"', compose_gpu)
        self.assertIn("healthcheck:", compose_gpu)

        secret_patterns = [
            re.compile(r"\bghp_[A-Za-z0-9]{20,}\b"),
            re.compile(r"\bgithub_pat_[A-Za-z0-9_]{20,}\b"),
            re.compile(r"\bsk-[A-Za-z0-9]{20,}\b"),
            re.compile(r"\bAIza[0-9A-Za-z_-]{30,}\b"),
            re.compile(r'NGROK_AUTHTOKEN\s*=\s*["\'][A-Za-z0-9_]{16,}["\']'),
        ]
        checked_files = [
            self.repo_root / "services" / "pp-structure" / "app.py",
            self.repo_root / "services" / "pp-structure" / "Dockerfile.gpu",
            self.repo_root / "docker-compose.gpu.yml",
            self.repo_root / "scripts" / "colab_pp_structure_server.py",
            self.repo_root / "docs" / "colab" / "pp_structure_v3_gpu_server.ipynb",
            self.repo_root / "docs" / "colab" / "README.md",
        ]
        for path in checked_files:
            content = path.read_text(encoding="utf-8")
            for pat in secret_patterns:
                self.assertIsNone(
                    pat.search(content),
                    f"Potential hardcoded secret matched {pat.pattern} in {path}",
                )


if __name__ == "__main__":
    unittest.main()

