# 验证码识别运行环境

正式流程默认使用本目录，不需要设置 `CAPTCHA_MODEL_EVAL_DIR`。
`scripts/recognize-verification.py` 包含图片预处理、识别和结果选择逻辑。

TypeScript 调用端先检查字节数、PNG 签名、IHDR 宽高和像素数；Python 进程
重复这些限制，再用 Pillow 校验并完整解码 PNG：

- stdin 最多 `8388608` 字节；
- 宽、高分别最多 `2048` 像素；
- 总像素最多 `2000000`。

识别直接使用固定的 ONNX Runtime 模型，不加载 ddddocr 的检测、滑块或 OpenCV
运行路径。预处理、CTC 解码和置信度计算与原 beta OCR 路径保持一致。识别时不在
模型内部过滤字符；模型输出先统一为小写，避免大写字母被静默丢失。
固定 pass 包括原图、`stretch_0.95`、`stretch_1.15`、反色图，以及按列墨迹
密度裁掉单像素干扰尾部后的 `content_x1.45`。只有五字符候选形成至少 3 票、
覆盖至少 3 类预处理、严格领先第二名且占有效候选多数时，结果才会标记为
`accepted=true`。相邻缩放只算同一类预处理，不会被当成多份独立证据。

本目录保留：

- `.venv`：本机 Python 虚拟环境，不提交到 Git。
- `requirements.txt`：固定的最小运行依赖版本。
- `model/common.onnx`：实际使用的 beta OCR 模型。
- `model/charset-beta.json`：与模型完全对应的字符集。
- `model/manifest.json`：模型来源、字节数和 SHA-256。
- `README.md`：环境重建说明。

正式运行不需要 ddddocr、OpenCV、pip 或 setuptools。`npm run package:lite`
会创建不带 pip 的最小 Python 环境，并逐项验证模型哈希和标注样本输出。

测试图片保存在 `tests/fixtures/verification/`，不放在正式运行环境中。
目前仓库只有一个带人工标签的样本 `3rp8n.png`。它只用于防止该样本回归，
不能据此宣称对其他验证码具有泛化准确率；增加准确率结论前必须扩充独立标注集。

源码安装会自动处理本目录。先安装 Python 3.11，并确认以下命令返回精确的 3.11 版本：

```powershell
py -3.11 --version
npm install
```

也可以单独运行：

```powershell
npm run captcha:setup
```

安装脚本会核对 Python 版本、锁定依赖版本、模型和字符集的字节数与 SHA-256，以及固定样本的完整识别结果。健康的 `.venv` 会直接复用；缺失或损坏时先在同级临时目录重建，全部验证通过后才替换正式目录。失败会返回非零退出码并保留原有环境。

重建后仍可运行仓库中的固定样本检查：

```powershell
npx vitest run tests/interaction/verification-text-recognizer.test.ts
```

只有临时改用另一套同结构环境时，才设置：

```powershell
$env:CAPTCHA_MODEL_EVAL_DIR = "C:\path\to\captcha-model"
```
