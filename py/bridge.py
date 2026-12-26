"""刺繍データの読み込みと変換。

ブラウザ内の Python (Pyodide) と、この PC の通常の Python (tools/test_bridge.py) の両方で同じコードが動く。
ファイルはパスで受け渡す。ブラウザではメモリ上の仮想ファイルになる。
座標の単位は 0.1 mm、y は下向き (pyembroidery と同じ)。
"""
from __future__ import annotations

import array
import json
import os

import pyembroidery as pe

MASK = pe.COMMAND_MASK
_BREAKS = (pe.COLOR_CHANGE, pe.COLOR_BREAK, pe.NEEDLE_SET)

# 糸色を持たない形式 (DST、EXP など) を開いたときに割り当てる仮の色。
# pyembroidery は足りない糸を乱数で埋めるので、開くたびに色が変わらないよう固定の並びを使う。
_PLACEHOLDER_COLORS = [
    0x1F77B4, 0xD62728, 0x2CA02C, 0xFF7F0E, 0x9467BD, 0x8C564B,
    0xE377C2, 0x17BECF, 0xBCBD22, 0x7F7F7F, 0x111111, 0xF2C200,
]


def _extensions(fmt: dict) -> tuple[str, ...]:
    ext = fmt.get("extensions") or (fmt["extension"],)
    return (ext,) if isinstance(ext, str) else tuple(ext)


def _brand(fmt: dict) -> str:
    return fmt.get("description", "").replace(" Embroidery Format", "").strip()


# 拡張子 -> (読み込みモジュール, メーカー名)。G コードや CSV などの刺繍機以外の形式は扱わない。
READERS: dict[str, tuple[object, str]] = {}
# 拡張子 -> メーカー名。書き出せる形式。
WRITERS: dict[str, str] = {}
for _fmt in pe.supported_formats():
    if _fmt.get("category") != "embroidery" or _fmt["extension"] == "gcode":
        continue
    if _fmt.get("reader"):
        for _ext in _extensions(_fmt):
            READERS[_ext.lower()] = (_fmt["reader"], _brand(_fmt))
    if _fmt.get("writer"):
        WRITERS[_fmt["extension"]] = _brand(_fmt)


class DesignError(Exception):
    """利用者に見せる失敗。code を画面側で文言に変える。"""

    def __init__(self, code: str, detail: str = ""):
        super().__init__(f"{code}: {detail}" if detail else code)
        self.code = code
        self.detail = detail


def formats_json() -> str:
    return json.dumps(
        {
            "readable": [{"ext": e, "brand": b} for e, (_, b) in sorted(READERS.items())],
            "writable": [{"ext": e, "brand": b} for e, b in WRITERS.items()],
        }
    )


def _ext_of(path: str) -> str:
    return os.path.splitext(path)[1][1:].lower()


def _threads_needed(pattern: pe.EmbPattern) -> int:
    """縫い目が実際に使う糸の本数。pyembroidery の fix_color_count と同じ数え方。"""
    count = 0
    fresh = True
    for _, _, cmd in pattern.stitches:
        flag = cmd & MASK
        if flag == pe.STITCH:
            if fresh:
                count += 1
                fresh = False
        elif flag in _BREAKS:
            fresh = True
    return count


def read_pattern(path: str) -> tuple[pe.EmbPattern, bool]:
    """ファイルを読む。戻り値は (データ, 糸色が仮の色かどうか)。"""
    ext = _ext_of(path)
    if ext not in READERS:
        raise DesignError("unsupported", ext)
    try:
        pattern = pe.EmbPattern.read_embroidery(READERS[ext][0], path)
    except Exception as e:  # 読み込みモジュールは壊れたファイルで様々な例外を出す
        raise DesignError("unreadable", f"{type(e).__name__}: {e}") from e
    if pattern is None or not any((s[2] & MASK) == pe.STITCH for s in pattern.stitches):
        raise DesignError("empty")

    needed = _threads_needed(pattern)
    assumed = len(pattern.threadlist) < needed
    while len(pattern.threadlist) < needed:
        i = len(pattern.threadlist)
        thread = pe.EmbThread()
        thread.color = _PLACEHOLDER_COLORS[i % len(_PLACEHOLDER_COLORS)]
        thread.description = f"Color {i + 1}"
        pattern.add_thread(thread)
    return pattern, assumed


def describe(pattern: pe.EmbPattern, colors_assumed: bool = False) -> tuple[dict, bytes]:
    """画面に描くための情報に直す。

    戻り値の bytes は int32 (リトルエンディアン) の x, y の並び。runs が「どの糸で何点つながっているか」を
    先頭から順に持つ。ジャンプ、糸切り、色替えでつながりが切れる。
    """
    coords = array.array("i")
    runs: list[list[int]] = []
    per_thread: dict[int, int] = {}
    thread_index = -1
    fresh = True
    run_len = 0
    jumps = trims = 0
    min_x = min_y = float("inf")
    max_x = max_y = -float("inf")

    def close_run() -> None:
        nonlocal run_len
        if run_len:
            runs.append([thread_index, run_len])
            run_len = 0

    for x, y, cmd in pattern.stitches:
        flag = cmd & MASK
        if flag == pe.STITCH:
            if fresh:
                close_run()
                thread_index += 1
                fresh = False
            coords.append(round(x))
            coords.append(round(y))
            run_len += 1
            per_thread[thread_index] = per_thread.get(thread_index, 0) + 1
            min_x, max_x = min(min_x, x), max(max_x, x)
            min_y, max_y = min(min_y, y), max(max_y, y)
            continue
        close_run()
        if flag in _BREAKS:
            fresh = True
        elif flag == pe.JUMP:
            jumps += 1
        elif flag == pe.TRIM:
            trims += 1
    close_run()

    threads = []
    for i in range(thread_index + 1):
        t = pattern.threadlist[i]
        threads.append(
            {
                "color": "#%06x" % (t.color & 0xFFFFFF),
                "name": t.description or "",
                "number": t.catalog_number or "",
                "brand": t.brand or "",
                "stitches": per_thread.get(i, 0),
            }
        )

    extras = {
        str(k): v for k, v in (pattern.extras or {}).items() if isinstance(v, (str, int, float)) and str(v).strip()
    }
    meta = {
        "stitches": len(coords) // 2,
        "colorChanges": max(thread_index, 0),
        "jumps": jumps,
        "trims": trims,
        "bounds": [round(min_x), round(min_y), round(max_x), round(max_y)],
        "threads": threads,
        "runs": runs,
        "colorsAssumed": colors_assumed,
        "extras": extras,
    }
    if array.array("i").itemsize != 4:  # 画面側は 4 バイト整数として読む
        raise DesignError("internal", "int size")
    return meta, coords.tobytes()


def set_thread_color(pattern: pe.EmbPattern, index: int, color: str) -> None:
    pattern.threadlist[index].color = int(color.lstrip("#"), 16)


# 形式ごとの書き出し設定。
# PES は既定だと版 1 になり、糸色がブラザーの標準 64 色に丸められ、糸の名前も消える。版 6 は色と名前をそのまま持てる。
_WRITE_SETTINGS = {"pes": {"version": 6}}


def write_pattern(pattern: pe.EmbPattern, path: str) -> None:
    ext = _ext_of(path)
    if ext not in WRITERS:
        raise DesignError("unsupported", ext)
    try:
        pe.write(pattern, path, _WRITE_SETTINGS.get(ext))
    except Exception as e:
        raise DesignError("unwritable", f"{type(e).__name__}: {e}") from e


# ---- ブラウザから呼ぶ入口。表示中のデータを 1 件だけ覚えておく ------------------
_current: pe.EmbPattern | None = None


def _load(path: str, coords_path: str) -> tuple[pe.EmbPattern, dict]:
    pattern, assumed = read_pattern(path)
    meta, coords = describe(pattern, assumed)
    with open(coords_path, "wb") as f:
        f.write(coords)
    return pattern, meta


def open_file(path: str, coords_path: str) -> dict:
    """ファイルを開いて表示中のデータにする。座標は coords_path に書き、残りの情報を返す。"""
    global _current
    _current, meta = _load(path, coords_path)
    return meta


def peek_file(path: str, coords_path: str) -> dict:
    """表示中のデータを入れ替えずに中身だけ読む (一覧の縮小画像用)。"""
    return _load(path, coords_path)[1]


def recolor(index: int, color: str) -> None:
    if _current is None:
        raise DesignError("nothing_open")
    set_thread_color(_current, index, color)


def save_as(path: str) -> None:
    """表示中のデータを、path の拡張子の形式で書き出す。"""
    if _current is None:
        raise DesignError("nothing_open")
    write_pattern(_current, path)


def convert_file(src: str, dst: str) -> None:
    """表示中のデータとは無関係に 1 ファイルを変換する (まとめて変換用)。"""
    pattern, _ = read_pattern(src)
    write_pattern(pattern, dst)


_API = {
    "formats": lambda: json.loads(formats_json()),
    "open_file": open_file,
    "peek_file": peek_file,
    "recolor": recolor,
    "save_as": save_as,
    "convert_file": convert_file,
}


def call(name: str, args_json: str) -> str:
    """画面側からの呼び出し口。成功も失敗も JSON 文字列で返し、Python の例外を画面側に漏らさない。"""
    try:
        return json.dumps({"ok": True, "result": _API[name](*json.loads(args_json))})
    except DesignError as e:
        return json.dumps({"ok": False, "code": e.code, "detail": e.detail})
    except Exception as e:  # 想定外の失敗も画面で報告できる形にする
        return json.dumps({"ok": False, "code": "internal", "detail": f"{type(e).__name__}: {e}"})
