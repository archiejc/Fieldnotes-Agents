# Remote & Google Colab GPU PP-StructureV3 Guide / 远程与 Colab GPU 加速指南

FieldNotes Studio supports **GPU-accelerated PaddleOCR PP-StructureV3** document layout, GFM table, LaTeX formula, and figure extraction via two turnkey GPU paths:

- **Channel A — Local / Self-Hosted NVIDIA GPU Docker (`docker-compose.gpu.yml`)**
- **Channel B — Free Google Colab GPU (T4 / L4) or Remote GPU Host (`scripts/colab_pp_structure_server.py` + `docs/colab/pp_structure_v3_gpu_server.ipynb`)**

---

## 1. Google Colab Free GPU Quickstart (English)

1. Open [`docs/colab/pp_structure_v3_gpu_server.ipynb`](./pp_structure_v3_gpu_server.ipynb) in Google Colab.
2. Select **Runtime -> Change runtime type -> T4 GPU** (or L4 / A100).
3. Run Steps 1–4 in order:
   - Verifies NVIDIA GPU via `nvidia-smi`.
   - Clones `Fieldnotes-Agents` and installs `paddlepaddle-gpu==3.2.2`, `services/pp-structure/requirements.txt`, and `cloudflared`.
   - Launches `python3 scripts/colab_pp_structure_server.py --port 8080 --tunnel cloudflared`, automatically generating a 256-bit ephemeral Bearer token (`secrets.token_urlsafe(32)`).
4. Copy the printed `export` block into your **local terminal** before running `npm run dev`:

```bash
export FIELDNOTES_PP_STRUCTURE_URL="https://<tunnel-id>.trycloudflare.com"
export PP_STRUCTURE_V3_TOKEN="<generated-runtime-token>"
export FIELDNOTES_PARSER_ACCELERATOR="pp_structure_remote"

# Verify authenticated GPU /health telemetry:
curl -fsS -H "Authorization: Bearer $PP_STRUCTURE_V3_TOKEN" "$FIELDNOTES_PP_STRUCTURE_URL/health"

npm run dev
```

### Self-Hosted Remote or Local NVIDIA GPU Docker (Channel A)

On any Linux workstation or cloud VM with an NVIDIA GPU and [NVIDIA Container Toolkit](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html):

```bash
# Local NVIDIA workstation (loopback 127.0.0.1:8080, zero-config auth optional):
docker compose -f docker-compose.gpu.yml up -d --build pp-structure

# Remote GPU server (enable Bearer auth before exposing via reverse proxy / tunnel):
export PP_STRUCTURE_V3_TOKEN="$(python3 -c 'import secrets; print(secrets.token_urlsafe(32))')"
docker compose -f docker-compose.gpu.yml up -d --build pp-structure
```

If CUDA is unavailable at container startup, `services/pp-structure/app.py` logs a warning and gracefully falls back to CPU (`device: "cpu"`, `recommendedBatchSize: 2`, `maxConcurrency: 1`) without crashing.

---

## 2. Google Colab 免费 GPU 与远程 GPU 部署指南（中文）

当本地电脑（如轻薄本或无独显设备）使用 CPU 解析多页双栏学术 PDF 较慢时，可使用 **Google Colab 免费 T4 / L4 GPU** 或自有远程 GPU 服务器运行 PP-StructureV3 微服务。

### 方式一：Google Colab 免费 GPU（推荐零成本方案）

1. 在 Google Colab 中打开本目录下的 [`pp_structure_v3_gpu_server.ipynb`](./pp_structure_v3_gpu_server.ipynb)。
2. 点击顶部菜单 **代码执行程序 (Runtime) -> 更改运行时类型 (Change runtime type)**，将硬件加速器设为 **T4 GPU**（或 L4 / A100）。
3. 依次运行 Notebook 的第 1～4 步单元格：
   - 自动安装 CUDA 12 版 `paddlepaddle-gpu==3.2.2`、`requirements.txt` 与 `cloudflared` 隧道工具；
   - 自动通过 `secrets.token_urlsafe(32)` 生成高强度随机一次性 `PP_STRUCTURE_V3_TOKEN`；
   - 启动 `uvicorn` 服务并创建 HTTPS `trycloudflare.com` 公网加密隧道（可选通过 Colab Secrets 配置 `NGROK_AUTHTOKEN` 切换 `--tunnel ngrok`，严禁硬编码任何密钥）。
4. 将第 4 步输出的环境变量粘贴到**本地电脑终端**，随后启动 FieldNotes Studio：

```bash
export FIELDNOTES_PP_STRUCTURE_URL="https://<随机隧道域名>.trycloudflare.com"
export PP_STRUCTURE_V3_TOKEN="<终端打印的随机运行时令牌>"
export FIELDNOTES_PARSER_ACCELERATOR="pp_structure_remote"

# 验证远程 GPU 健康状态与鉴权（返回 device="gpu", recommendedBatchSize=6）：
curl -fsS -H "Authorization: Bearer $PP_STRUCTURE_V3_TOKEN" "$FIELDNOTES_PP_STRUCTURE_URL/health"

npm run dev
```

### 方式二：自有 NVIDIA GPU 服务器 / 本地独显主机（Docker Compose）

在已安装 NVIDIA 驱动与 `nvidia-container-toolkit` 的 Linux 主机上：

```bash
# 本地独显直连（默认绑定 127.0.0.1:8080，无需配置 Token）：
docker compose -f docker-compose.gpu.yml up -d --build pp-structure

# 远程服务器（启用 Bearer Token 鉴权保护 /health、/layout-parsing 与 /parse）：
export PP_STRUCTURE_V3_TOKEN="$(python3 -c 'import secrets; print(secrets.token_urlsafe(32))')"
docker compose -f docker-compose.gpu.yml up -d --build pp-structure
```

---

## 3. Security & Telemetry Notes / 安全与遥测说明

- **Constant-Time Auth (`hmac.compare_digest`)**: When `PP_STRUCTURE_V3_TOKEN` (or `FIELDNOTES_PP_STRUCTURE_TOKEN`) is set, `/health`, `/layout-parsing`, and `/parse` all require `Authorization: Bearer <token>` (or `token <token>`). Missing or invalid tokens receive `HTTP 401`.
- **Zero Secret Leakage**: Tokens are never written to repository files, logs, error responses, or `/health` payloads.
- **Adaptive Throughput**: GPU mode reports `device: "gpu"`, `gpuAvailable: true`, `gpuName`, `recommendedBatchSize: 6`, and `maxConcurrency: 2` so FieldNotes can batch PDF pages faster automatically.
