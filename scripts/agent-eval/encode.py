"""Optional offline reference encoder for the vector ablation. No model downloads."""
import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
from time import perf_counter

os.environ["HF_HUB_OFFLINE"] = "1"
os.environ["USE_TF"] = "0"
import numpy as np
import torch
from transformers import AutoModel, AutoTokenizer


@torch.inference_mode()
def encode(path, tokenizer, model):
    raw = path.read_bytes()
    texts = json.loads(raw)
    started = perf_counter()
    # Group similar lengths to reduce padding, then restore the original order.
    order = sorted(range(len(texts)), key=lambda i: len(texts[i]))
    out = np.empty((len(texts), model.config.hidden_size), dtype="<f4")
    for offset in range(0, len(order), 32):
        ids = order[offset:offset + 32]
        batch = tokenizer([texts[i] for i in ids], padding=True, truncation=True,
                          max_length=512, return_tensors="pt").to(model.device)
        hidden = model(**batch).last_hidden_state.float()
        mask = batch.attention_mask.unsqueeze(-1)
        mean = (hidden * mask).sum(1) / mask.sum(1)
        out[ids] = torch.nn.functional.normalize(mean, p=2, dim=1).cpu().numpy()
    assert np.isfinite(out).all()
    data = out.tobytes()
    report = dict(rows=len(out), dimensions=out.shape[1], seconds=round(perf_counter() - started, 2),
                  device=str(model.device), dtype=str(model.dtype), model=Path(model.name_or_path).name,
                  inputHash=sha256(raw).hexdigest(), vectorHash=sha256(data).hexdigest())
    path.with_suffix(".f32").write_bytes(data)
    path.with_suffix(".meta.json").write_text(json.dumps(report), encoding="utf8")
    print(path, report, flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("model_dir", type=Path)
    parser.add_argument("inputs", type=Path, nargs="+")
    args = parser.parse_args()
    tokenizer = AutoTokenizer.from_pretrained(args.model_dir, local_files_only=True)
    model = AutoModel.from_pretrained(args.model_dir, local_files_only=True, use_safetensors=True).eval()
    if torch.cuda.is_available():
        model = model.half().cuda()
    for path in args.inputs:
        encode(path, tokenizer, model)
