"""Ask an LLM (Claude vision via an OpenAI-compatible endpoint) to pick trace settings.

The LLM does NOT trace — it only classifies the image and recommends mode + params.
The numpy pipeline does the actual tracing.
"""
import base64
import io
import json
import urllib.request

from PIL import Image

PROMPT = """You configure a PEN PLOTTER image tracer. Look at the image and pick the best
settings to draw it on paper with a single black pen. Reply with ONLY a JSON object, no prose.

Modes:
- "sketch": centerline single strokes. Best for line-art, logos, manga, drawings.
- "outline": draws the boundary/contours of shapes. Best for solid silhouettes and
  bold designs (clean line drawing).
- "hatch": crosshatch shading, denser where darker. Best for photos and silhouettes you
  want filled with tone.

Options you may set:
  mode: "sketch"|"outline"|"hatch"
  black: true if the subject is BLACK line/shape on a COLORED or non-white background
         (separates black by color so colored fills are ignored). e.g. a red emblem with
         black design -> true.
  blackThr: 60..120 (black detection threshold; lower = stricter black)
  edges: true for photographs in sketch mode (edge detection instead of ink threshold)
  invert: true if the art is light strokes on a dark background
  adaptive: true for photos/scans with uneven lighting (sketch/outline)
  threshold: 40..200 (ink/dark threshold)
  spacing: 5..14 (hatch line spacing; bigger = fewer strokes)
  simplify: 0.5..2, smooth: 0..3

Examples:
- black emblem on red bg -> {"mode":"outline","black":true,"blackThr":90,"smooth":1}
- portrait photo -> {"mode":"hatch","spacing":8}
- black-and-white line drawing / logo -> {"mode":"sketch","threshold":128}
- solid black silhouette -> {"mode":"outline","threshold":128}

Return the JSON now."""


def _shrink(data_url, dim=320):
    if "," in data_url:
        data_url = data_url.split(",", 1)[1]
    im = Image.open(io.BytesIO(base64.b64decode(data_url))).convert("RGB")
    im.thumbnail((dim, dim))
    buf = io.BytesIO()
    im.save(buf, "JPEG", quality=80)
    return "data:image/jpeg;base64," + base64.b64encode(buf.getvalue()).decode()


def suggest_settings(llm, data_url, mode=None):
    base = llm.get("base_url", "").rstrip("/")
    key = llm.get("api_key", "")
    model = llm.get("model", "claude-sonnet-4-6")
    if not base or not key:
        raise RuntimeError("LLM not configured (server/secrets.yaml)")
    img = _shrink(data_url)
    prompt = PROMPT
    if mode:
        prompt += ("\n\nIMPORTANT: the user has already chosen mode=\"%s\". KEEP that mode "
                   "exactly. Only choose the OTHER parameters best for this image in that "
                   "mode (do not switch modes)." % mode)
    body = {
        "model": model,
        "max_tokens": 300,
        "messages": [{
            "role": "user",
            "content": [
                {"type": "text", "text": prompt},
                {"type": "image_url", "image_url": {"url": img}},
            ],
        }],
    }
    req = urllib.request.Request(
        base + "/chat/completions",
        data=json.dumps(body).encode(),
        headers={
            "Content-Type": "application/json",
            "Authorization": "Bearer " + key,
            "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
        },
    )
    with urllib.request.urlopen(req, timeout=60) as r:
        resp = json.loads(r.read().decode())
    text = resp["choices"][0]["message"]["content"]
    # strip code fences / extract JSON
    if "```" in text:
        text = text.split("```")[1].lstrip("json").strip()
    a = text.find("{"); b = text.rfind("}")
    out = json.loads(text[a:b + 1])
    if mode:
        out["mode"] = mode  # enforce the user's chosen mode
    return out
